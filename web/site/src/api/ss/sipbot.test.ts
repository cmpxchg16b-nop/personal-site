import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/api/profile", () => ({
  fetchProfile: vi.fn(),
  ProfileApiError: class ProfileApiError extends Error {},
}));
vi.mock("./siptunnelProvider", () => ({ useSipTunnel: () => null }));

import { SSProxy } from "./proxy";
import { DirectSSConnector } from "./connector_testkit";
import {
  SIP_BOT_PROTOCOL,
  SIP_BOT_SUBSCRIBER_ID,
  SIP_BOT_USER_ID,
  SipBotControl,
  type SipBotControlOptions,
} from "./sipbot";
import type {
  ExternalSIPDialControl,
  ExternalSIPDialInput,
  UseExternalSIPResult,
} from "./sip";
import { ExternalSIPDialError } from "./sip";
import {
  WELLKNOWN_CH_ID_MAIN,
  WELLKNOWN_CH_ID_SIP,
  type SignallingEvent,
} from "./types";

const ENDPOINT = {
  userId: "browser-user",
  userSessionId: "browser-session",
  linkId: "browser-link",
};
const PROVIDER = { serviceId: "ss", linkId: "provider-link" };
const SELF = "main-1000";
const REQUEST_ID = "10000000-0000-4000-8000-000000000001";
const CALL_ID = "20000000-0000-4000-8000-000000000002";
const CREDENTIAL_ID = "30000000-0000-4000-8000-000000000003";

class MockWebSocket {
  static readonly OPEN = 1;
  readyState = MockWebSocket.OPEN;
  onclose: ((event: { code: number }) => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  readonly sent: string[] = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }

  receive(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) });
  }

  receiveRaw(data: unknown): void {
    this.onmessage?.({ data });
  }
}

function dialEnvelope() {
  return {
    protocol: SIP_BOT_PROTOCOL,
    request: {
      requestId: REQUEST_ID,
      op: "browser.dial",
      call: {
        callId: CALL_ID,
        credentialId: CREDENTIAL_ID,
        target: "sip:1234@example.com",
        kind: "voice",
      },
    },
  };
}

function controlEvent(
  opaque: string,
  overrides: {
    channelId?: string;
    fromSubscriber?: string;
    toSubscriber?: string;
    fromUserId?: string;
    outerUserId?: string;
    providerSource?: boolean;
  } = {},
): SignallingEvent {
  return {
    from: overrides.providerSource
      ? { ...PROVIDER }
      : {
          userId: overrides.outerUserId ?? SIP_BOT_USER_ID,
          userSessionId: "bot-session",
          linkId: "bot-link",
        },
    to: ENDPOINT,
    ttl: 64,
    msgId: "inbound-control",
    c2CEv: {
      channelId: overrides.channelId ?? WELLKNOWN_CH_ID_MAIN,
      fromUserId: overrides.fromUserId ?? SIP_BOT_USER_ID,
      fromSubscriber: overrides.fromSubscriber ?? SIP_BOT_SUBSCRIBER_ID,
      toSubscriber: overrides.toSubscriber ?? SELF,
      opaque,
    },
  };
}

function sentEvents(ws: MockWebSocket): SignallingEvent[] {
  return ws.sent.map((frame) => JSON.parse(frame) as SignallingEvent);
}

function sentEnvelopes(ws: MockWebSocket): Array<Record<string, unknown>> {
  return sentEvents(ws).flatMap((event) => {
    const opaque = event.c2CEv?.opaque;
    // Invalid L3 inputs may legitimately produce an independent ICMP error.
    return opaque === undefined
      ? []
      : [JSON.parse(opaque) as Record<string, unknown>];
  });
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 50; index++) await Promise.resolve();
}

const controls: SipBotControl[] = [];
let uuidSequence = 0;

function nextUUID(): string {
  uuidSequence += 1;
  return `90000000-0000-4000-8000-${String(uuidSequence).padStart(12, "0")}`;
}

function setup(
  dial: UseExternalSIPResult["dial"] = async () => CALL_ID,
  getSubscriberId: () => string | null = () => SELF,
) {
  const ws = new MockWebSocket();
  const proxy = new SSProxy(
    new DirectSSConnector(ws),
    ENDPOINT,
    PROVIDER,
  );
  const options: SipBotControlOptions = {
    proxy,
    getSubscriberId,
    dial,
    randomUUID: nextUUID,
  };
  const control = new SipBotControl(options);
  controls.push(control);
  control.start();
  return { ws, proxy, control };
}

beforeEach(() => {
  uuidSequence = 0;
  vi.stubGlobal("WebSocket", MockWebSocket);
});

afterEach(() => {
  for (const control of controls.splice(0)) control.stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("sip-bot browser control", () => {
  it("uses the fixed call ID and answers on main to sipbot after dialing", async () => {
    const dial = vi.fn<UseExternalSIPResult["dial"]>(async () => CALL_ID);
    const { ws, proxy } = setup(dial);
    const sibling = proxy.getReadStream().getReader();

    ws.receive(controlEvent(JSON.stringify(dialEnvelope())));
    await flushMicrotasks();

    expect(dial).toHaveBeenCalledOnce();
    expect(dial).toHaveBeenCalledWith(
      {
        callId: CALL_ID,
        credentialId: CREDENTIAL_ID,
        target: "sip:1234@example.com",
        kind: "voice",
      },
      { callId: CALL_ID, sendDTMF: expect.any(Function) },
    );
    expect(sentEnvelopes(ws)).toEqual([
      {
        protocol: SIP_BOT_PROTOCOL,
        response: {
          requestId: REQUEST_ID,
          ok: true,
          call: { callId: CALL_ID },
        },
      },
    ]);
    expect(sentEvents(ws)[0]).toMatchObject({ from: {}, ttl: 64, to: PROVIDER });
    // Check the actual wire address independently of the generated message ID.
    expect(sentEvents(ws)[0]?.msgId).toBe("90000000-0000-4000-8000-000000000001");
    expect(sentEvents(ws)[0]?.c2CEv).toMatchObject({
      channelId: WELLKNOWN_CH_ID_MAIN,
      fromSubscriber: SELF,
      toSubscriber: SIP_BOT_SUBSCRIBER_ID,
    });

    // The adapter's reader does not consume another consumer's copy.
    expect((await sibling.read()).value).toMatchObject({
      msgId: "inbound-control",
    });
    await sibling.cancel();
  });

  it("accepts the authenticated bot owner behind a Provider L2 source", async () => {
    const dial = vi.fn<UseExternalSIPResult["dial"]>(async () => CALL_ID);
    const { ws } = setup(dial);

    ws.receive(
      controlEvent(JSON.stringify(dialEnvelope()), { providerSource: true }),
    );
    await flushMicrotasks();

    expect(dial).toHaveBeenCalledOnce();
    expect(sentEnvelopes(ws)).toHaveLength(1);
  });

  it.each([
    ["wrong channel", { channelId: WELLKNOWN_CH_ID_SIP }],
    ["wrong source subscriber", { fromSubscriber: "impersonator" }],
    ["wrong stamped original user", { fromUserId: "browser-user" }],
    ["wrong direct outer user", { outerUserId: "browser-user" }],
    ["another main incarnation", { toSubscriber: "main-1001" }],
  ])("drops a control event with %s", async (_name, overrides) => {
    const dial = vi.fn(async () => CALL_ID);
    const { ws } = setup(dial);

    ws.receive(controlEvent(JSON.stringify(dialEnvelope()), overrides));
    await flushMicrotasks();

    expect(dial).not.toHaveBeenCalled();
    expect(ws.sent).toEqual([]);
  });

  it("drops events while registration is unavailable or addressed to its old incarnation", async () => {
    let self: string | null = null;
    const dial = vi.fn(async () => CALL_ID);
    const { ws } = setup(dial, () => self);

    ws.receive(controlEvent(JSON.stringify(dialEnvelope())));
    self = "main-1001";
    ws.receive(controlEvent(JSON.stringify(dialEnvelope())));
    await flushMicrotasks();
    expect(dial).not.toHaveBeenCalled();

    ws.receive(
      controlEvent(JSON.stringify(dialEnvelope()), { toSubscriber: self }),
    );
    await flushMicrotasks();
    expect(dial).toHaveBeenCalledOnce();
  });

  const invalidPayloads: Array<[string, () => unknown]> = [
    ["a different version", () => ({ ...dialEnvelope(), protocol: "sip-bot/v2" })],
    ["an extra payload slot", () => ({ ...dialEnvelope(), response: {} })],
    ["an unknown top-level field", () => ({ ...dialEnvelope(), extra: true })],
    [
      "an owner delegation",
      () => ({
        ...dialEnvelope(),
        request: { ...dialEnvelope().request, owner: "browser-user" },
      }),
    ],
    [
      "an unknown request field",
      () => ({
        ...dialEnvelope(),
        request: { ...dialEnvelope().request, selector: "other" },
      }),
    ],
    [
      "a non-dial operation",
      () => ({
        ...dialEnvelope(),
        request: { ...dialEnvelope().request, op: "browser.dtmf" },
      }),
    ],
    [
      "a non-UUID request ID",
      () => ({
        ...dialEnvelope(),
        request: { ...dialEnvelope().request, requestId: "request-1" },
      }),
    ],
    [
      "a non-UUID call ID",
      () => ({
        ...dialEnvelope(),
        request: {
          ...dialEnvelope().request,
          call: { ...dialEnvelope().request.call, callId: "call-1" },
        },
      }),
    ],
    [
      "an empty credential ID",
      () => ({
        ...dialEnvelope(),
        request: {
          ...dialEnvelope().request,
          call: { ...dialEnvelope().request.call, credentialId: " " },
        },
      }),
    ],
    [
      "a control character in target",
      () => ({
        ...dialEnvelope(),
        request: {
          ...dialEnvelope().request,
          call: { ...dialEnvelope().request.call, target: "1234\n" },
        },
      }),
    ],
    [
      "an unknown kind",
      () => ({
        ...dialEnvelope(),
        request: {
          ...dialEnvelope().request,
          call: { ...dialEnvelope().request.call, kind: "text" },
        },
      }),
    ],
    [
      "an extra call field",
      () => ({
        ...dialEnvelope(),
        request: {
          ...dialEnvelope().request,
          call: { ...dialEnvelope().request.call, owner: "browser-user" },
        },
      }),
    ],
    ["a response instead of a request", () => ({ protocol: SIP_BOT_PROTOCOL, response: {} })],
    ["an array", () => []],
    ["null", () => null],
  ];

  it.each(invalidPayloads)("rejects %s without dialing or responding", async (_name, make) => {
    const dial = vi.fn(async () => CALL_ID);
    const { ws } = setup(dial);

    ws.receive(controlEvent(JSON.stringify(make())));
    await flushMicrotasks();

    expect(dial).not.toHaveBeenCalled();
    expect(ws.sent).toEqual([]);
  });

  it.each(["{not-json", `${JSON.stringify(dialEnvelope())} {}`])(
    "rejects malformed or trailing JSON",
    async (opaque) => {
      const dial = vi.fn(async () => CALL_ID);
      const { ws } = setup(dial);
      ws.receive(controlEvent(opaque));
      await flushMicrotasks();
      expect(dial).not.toHaveBeenCalled();
      expect(ws.sent).toEqual([]);
    },
  );

  it("rejects an oversized opaque document", async () => {
    const dial = vi.fn(async () => CALL_ID);
    const { ws } = setup(dial);
    const envelope = dialEnvelope();
    envelope.request.call.target = "x".repeat(33 * 1024);

    ws.receive(controlEvent(JSON.stringify(envelope)));
    await flushMicrotasks();

    expect(dial).not.toHaveBeenCalled();
    expect(ws.sent).toEqual([]);
  });

  it("survives malformed c2c payload shapes and handles a later valid request", async () => {
    const dial = vi.fn<UseExternalSIPResult["dial"]>(async () => CALL_ID);
    const { ws } = setup(dial);
    for (const c2CEv of [null, "opaque", []]) {
      ws.receive({
        from: {
          userId: SIP_BOT_USER_ID,
          userSessionId: "bot-session",
          linkId: "bot-link",
        },
        to: ENDPOINT,
        msgId: "malformed-c2c",
        c2CEv,
      });
    }
    await flushMicrotasks();
    expect(dial).not.toHaveBeenCalled();

    ws.receive(controlEvent(JSON.stringify(dialEnvelope())));
    await flushMicrotasks();
    expect(dial).toHaveBeenCalledOnce();
    expect(sentEnvelopes(ws)[0]).toMatchObject({
      response: { requestId: REQUEST_ID, ok: true },
    });
  });

  it("reports offer failure and controlled conflicts with structured responses", async () => {
    const dial = vi
      .fn<UseExternalSIPResult["dial"]>()
      .mockRejectedValueOnce(new Error("offer failed"))
      .mockRejectedValueOnce(
        new ExternalSIPDialError("conflict", "call already exists"),
      );
    const { ws } = setup(dial);

    ws.receive(controlEvent(JSON.stringify(dialEnvelope())));
    await flushMicrotasks();
    const second = dialEnvelope();
    second.request.requestId = "10000000-0000-4000-8000-000000000004";
    ws.receive(controlEvent(JSON.stringify(second)));
    await flushMicrotasks();

    expect(sentEnvelopes(ws)).toEqual([
      {
        protocol: SIP_BOT_PROTOCOL,
        response: {
          requestId: REQUEST_ID,
          ok: false,
          error: { code: "internal", message: "offer failed" },
        },
      },
      {
        protocol: SIP_BOT_PROTOCOL,
        response: {
          requestId: second.request.requestId,
          ok: false,
          error: { code: "conflict", message: "call already exists" },
        },
      },
    ]);
  });

  it("emits one browser.dtmf request per controlled key and drops invalid digits", async () => {
    let sendDTMF: ((digit: string) => void) | undefined;
    const dial = vi.fn(
      async (
        _input: ExternalSIPDialInput,
        control?: ExternalSIPDialControl,
      ) => {
        sendDTMF = control?.sendDTMF;
        return CALL_ID;
      },
    );
    const { ws, control } = setup(dial);
    ws.receive(controlEvent(JSON.stringify(dialEnvelope())));
    await flushMicrotasks();
    if (sendDTMF === undefined) throw new Error("missing controlled DTMF sender");

    sendDTMF("5");
    sendDTMF("A");
    sendDTMF("a");
    sendDTMF("55");
    await flushMicrotasks();

    const envelopes = sentEnvelopes(ws);
    expect(envelopes).toHaveLength(3);
    expect(envelopes[1]).toEqual({
      protocol: SIP_BOT_PROTOCOL,
      request: {
        requestId: "90000000-0000-4000-8000-000000000002",
        op: "browser.dtmf",
        dtmf: { callId: CALL_ID, digit: "5" },
      },
    });
    expect(envelopes[2]).toMatchObject({
      request: { op: "browser.dtmf", dtmf: { callId: CALL_ID, digit: "A" } },
    });
    expect(sentEvents(ws)[1]?.c2CEv).toMatchObject({
      channelId: WELLKNOWN_CH_ID_MAIN,
      fromSubscriber: SELF,
      toSubscriber: SIP_BOT_SUBSCRIBER_ID,
    });

    control.stop();
    sendDTMF("#");
    expect(sentEnvelopes(ws)).toHaveLength(3);
  });

  it("does not dial or answer after its independent reader stops", async () => {
    const dial = vi.fn(async () => CALL_ID);
    const { ws, proxy, control } = setup(dial);
    const sibling = proxy.getReadStream().getReader();
    control.stop();

    ws.receive(controlEvent(JSON.stringify(dialEnvelope())));
    await flushMicrotasks();

    expect(dial).not.toHaveBeenCalled();
    expect(ws.sent).toEqual([]);
    expect((await sibling.read()).done).toBe(false);
    await sibling.cancel();
  });
});
