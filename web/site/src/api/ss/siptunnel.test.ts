import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SSProxy } from "./proxy";
import { DirectSSConnector } from "./connector_testkit";
import {
  SipServiceUnavailableError,
  SipTunnel,
  SipTunnelTimeoutError,
  type SipServiceStatus,
  type SipTunnelEnvelope,
  type SipTunnelOptions,
} from "./siptunnel";
import {
  ErrorCode,
  L2_FLOOD_ADDRESS,
  WELLKNOWN_CH_ID_SIP,
  WELLKNOWN_SIP_USER_ID,
  type ClientToClientEv,
  type SignallingEvent,
} from "./types";

// The tunnel is driven through a real SSProxy over a mock WebSocket: what it
// writes is exactly what the signalling server would receive, and what it
// accepts is exactly what the relay would deliver.

const SELF = "alice@example.com";
const ENDPOINT = {
  userId: "u-alice",
  userSessionId: "s-alice",
  linkId: "browser-link",
};
const PROVIDER = { serviceId: "ss", linkId: "provider-link" };
const FAST_TIMINGS = {
  registerReplyTimeoutMs: 200,
  registerRetryIntervalMs: 10,
  helloRetryIntervalMs: 10,
  keepAliveIntervalMs: 1000,
  probeIntervalMs: 20,
  probeTimeoutMs: 40,
  requestTimeoutMs: 60,
};

let ids = 0;
function nextId(prefix = "m"): string {
  return `${prefix}-${++ids}`;
}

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
}

function connect(): { ws: MockWebSocket; proxy: SSProxy } {
  const ws = new MockWebSocket();
  const proxy = new SSProxy(new DirectSSConnector(ws), ENDPOINT, PROVIDER);
  return { ws, proxy };
}

function makeTunnel(
  proxy: SSProxy,
  options: SipTunnelOptions = {},
): SipTunnel {
  const { timings, ...rest } = options;
  return new SipTunnel(proxy, {
    randomUUID: () => nextId("uuid"),
    ...rest,
    timings: { ...FAST_TIMINGS, ...timings },
  });
}

function sent(ws: MockWebSocket): SignallingEvent[] {
  return ws.sent.map((frame) => JSON.parse(frame) as SignallingEvent);
}

function sentEnvelopes(ws: MockWebSocket): SipTunnelEnvelope[] {
  return sent(ws)
    .filter((ev) => ev.c2CEv?.opaque !== undefined)
    .map((ev) => JSON.parse(ev.c2CEv!.opaque!) as SipTunnelEnvelope);
}

async function flush(): Promise<void> {
  for (let index = 0; index < 30; index++) await Promise.resolve();
}

async function waitFor(what: string, condition: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

// replyRegistered answers the tunnel's sip-channel registration the way the
// relay does: the subscriber id is the session's stamped identity.
function replyRegistered(ws: MockWebSocket): void {
  const register = sent(ws).find((ev) => ev.c2SEv?.register !== undefined);
  if (register === undefined) throw new Error("no registration was sent");
  ws.receive({
    from: PROVIDER,
    to: ENDPOINT,
    ttl: 64,
    msgId: nextId(),
    inReplyTo: register.msgId,
    s2CEv: {
      registerResult: {
        channelId: WELLKNOWN_CH_ID_SIP,
        subscriberId: SELF,
        visible: false,
      },
    },
  });
}

function reply(ws: MockWebSocket, inReplyTo: string, s2CEv: unknown): void {
  ws.receive({
    from: PROVIDER,
    to: ENDPOINT,
    ttl: 64,
    msgId: nextId(),
    inReplyTo,
    s2CEv,
  });
}

// serviceEvent is a c2c the relay delivers from the service's identity.
function serviceEvent(
  to: string,
  c2c: Partial<ClientToClientEv>,
  from = WELLKNOWN_SIP_USER_ID,
): SignallingEvent {
  return {
    from: PROVIDER,
    to: ENDPOINT,
    ttl: 64,
    msgId: nextId(),
    c2CEv: {
      channelId: WELLKNOWN_CH_ID_SIP,
      fromUserId: WELLKNOWN_SIP_USER_ID,
      fromSubscriber: from,
      toSubscriber: to,
      ...c2c,
    },
  };
}

function opaqueEvent(
  to: string,
  envelope: unknown,
  from = WELLKNOWN_SIP_USER_ID,
): SignallingEvent {
  return serviceEvent(to, { opaque: JSON.stringify(envelope) }, from);
}

async function registeredTunnel(
  options: SipTunnelOptions = {},
): Promise<{ ws: MockWebSocket; proxy: SSProxy; tunnel: SipTunnel }> {
  const { ws, proxy } = connect();
  const tunnel = makeTunnel(proxy, options);
  tunnel.start();
  await flush();
  replyRegistered(ws);
  await flush();
  return { ws, proxy, tunnel };
}

beforeEach(() => {
  ids = 0;
  vi.stubGlobal("WebSocket", MockWebSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sip tunnel registration and presence", () => {
  it("registers in the sip channel, announces its delivery and probes the service", async () => {
    const { ws, proxy } = connect();
    const tunnel = makeTunnel(proxy);
    const statuses: SipServiceStatus[] = [];
    tunnel.subscribeStatus((status) => statuses.push(status));
    tunnel.start();
    await flush();

    expect(sent(ws)[0]?.c2SEv?.register).toEqual({
      subscriberId: "",
      channelId: WELLKNOWN_CH_ID_SIP,
      visible: false,
      username: "",
    });
    expect(tunnel.getStatus()).toEqual({ state: "connecting" });

    replyRegistered(ws);
    await flush();
    expect(sentEnvelopes(ws)[0]).toEqual({
      deliveryId: tunnel.deliveryId,
      hello: {},
    });
    const probe = sent(ws).find((ev) => ev.c2CEv?.ping !== undefined);
    expect(probe?.c2CEv).toMatchObject({
      channelId: WELLKNOWN_CH_ID_SIP,
      fromSubscriber: SELF,
      toSubscriber: WELLKNOWN_SIP_USER_ID,
    });

    // The service's signalling-layer pong proves it is registered and
    // responsive; its helloAck proves it knows this delivery.
    ws.receive(
      serviceEvent(SELF, {
        pong: {
          pingId: probe!.c2CEv!.ping!.pingId,
          sequenceNumber: 0,
          ackSequenceNumber: probe!.c2CEv!.ping!.sequenceNumber + 1,
        },
      }),
    );
    await flush();
    expect(tunnel.getStatus()).toEqual({ state: "available" });
    ws.receive(
      opaqueEvent(SELF, { deliveryId: tunnel.deliveryId, helloAck: true }),
    );
    await flush();
    expect(tunnel.available).toBe(true);
    expect(statuses).toEqual([{ state: "available" }]);
    tunnel.stop();
  });

  it("ignores stale pongs and pongs from another identity", async () => {
    const { ws, tunnel } = await registeredTunnel();
    const probe = sent(ws).find((ev) => ev.c2CEv?.ping !== undefined)!;
    const pong = {
      pingId: probe.c2CEv!.ping!.pingId,
      sequenceNumber: 0,
      ackSequenceNumber: probe.c2CEv!.ping!.sequenceNumber + 1,
    };
    ws.receive(
      serviceEvent(SELF, {
        pong: { ...pong, ackSequenceNumber: pong.ackSequenceNumber + 5 },
      }),
    );
    ws.receive(serviceEvent(SELF, { pong }, "mallory@example.com"));
    await flush();
    expect(tunnel.getStatus()).toEqual({ state: "connecting" });
    tunnel.stop();
  });

  it("answers ARP only for its own sip-channel identity", async () => {
    const { ws, proxy, tunnel } = await registeredTunnel();
    const before = ws.sent.length;
    const request = (channelId: string, subscriberId: string): SignallingEvent => ({
      from: PROVIDER,
      to: L2_FLOOD_ADDRESS,
      ttl: 64,
      msgId: nextId("arp"),
      broadcast: { arp: { operation: "request", channelId, subscriberId } },
    });
    ws.receive(request("f887f5b0-7b78-4ceb-a051-f42879f9d98e", SELF));
    ws.receive(request(WELLKNOWN_CH_ID_SIP, "someone-else@example.com"));
    await flush();
    expect(ws.sent.length).toBe(before);

    const own = request(WELLKNOWN_CH_ID_SIP, SELF);
    ws.receive(own);
    await flush();
    const written = JSON.parse(ws.sent.at(-1) ?? "{}") as SignallingEvent;
    expect(written.inReplyTo).toBe(own.msgId);
    expect(written.to).toEqual(PROVIDER);
    expect(written.broadcast?.arp).toEqual({
      operation: "reply",
      channelId: "",
      subscriberId: "",
      senderChannelId: WELLKNOWN_CH_ID_SIP,
      senderSubscriberId: SELF,
      epAddr: proxy.endpoint,
    });
    tunnel.stop();
  });

  it("accepts a direct service only with both authenticated user bindings", async () => {
    const first = await registeredTunnel();
    const valid = opaqueEvent(SELF, {
      deliveryId: first.tunnel.deliveryId,
      helloAck: true,
    });
    valid.from = {
      userId: WELLKNOWN_SIP_USER_ID,
      userSessionId: "sip-service-session",
      linkId: "sip-service-link",
    };
    first.ws.receive(valid);
    await flush();
    expect(first.tunnel.getStatus()).toEqual({ state: "available" });
    first.tunnel.stop();

    const second = await registeredTunnel();
    const forged = opaqueEvent(SELF, {
      deliveryId: second.tunnel.deliveryId,
      helloAck: true,
    });
    forged.from = {
      userId: "mallory",
      userSessionId: "mallory-session",
      linkId: "mallory-link",
    };
    second.ws.receive(forged);
    await flush();
    expect(second.tunnel.getStatus()).toEqual({ state: "connecting" });
    second.tunnel.stop();
  });

  it("retries a rejected registration and reports the capability unavailable meanwhile", async () => {
    const { ws, proxy } = connect();
    const tunnel = makeTunnel(proxy);
    tunnel.start();
    await flush();
    const first = sent(ws)[0]!;
    reply(ws, first.msgId, {
      err: {
        errorCode: ErrorCode.SubscriberIdIsRegistered,
        errorMsg: "taken",
      },
    });
    await flush();
    expect(tunnel.getStatus()).toEqual({
      state: "unavailable",
      reason: "registration-failed",
    });
    await waitFor(
      "a registration retry",
      () =>
        sent(ws).filter((ev) => ev.c2SEv?.register !== undefined).length === 2,
    );
    tunnel.stop();
  });

  it("reports the capability unavailable when the relay cannot resolve the service", async () => {
    const { ws, tunnel } = await registeredTunnel();
    const probe = sent(ws).find((ev) => ev.c2CEv?.ping !== undefined)!;
    reply(ws, probe.msgId, {
      err: {
        errorCode: ErrorCode.SubscriberNotFound,
        errorMsg: "to subscriber not found in the given channel",
      },
    });
    await flush();
    expect(tunnel.getStatus()).toEqual({
      state: "unavailable",
      reason: "not-registered",
    });
    await expect(
      tunnel.send({ deliveryId: tunnel.deliveryId, sipCall: { callId: "c" } }),
    ).rejects.toBeInstanceOf(SipServiceUnavailableError);
    await expect(tunnel.request({ op: "list" })).rejects.toBeInstanceOf(
      SipServiceUnavailableError,
    );

    // The tunnel keeps announcing itself; the service's ack brings the
    // capability back.
    await waitFor(
      "a hello retry",
      () => sentEnvelopes(ws).filter((env) => env.hello !== undefined).length >= 2,
    );
    ws.receive(
      opaqueEvent(SELF, { deliveryId: tunnel.deliveryId, helloAck: true }),
    );
    await flush();
    expect(tunnel.getStatus()).toEqual({ state: "available" });
    tunnel.stop();
  });

  it("reports the capability unavailable when the service does not answer a probe in time", async () => {
    const { ws, tunnel } = await registeredTunnel();
    await waitFor(
      "the probe deadline",
      () => tunnel.getStatus().state === "unavailable",
    );
    expect(tunnel.getStatus()).toEqual({
      state: "unavailable",
      reason: "no-response",
    });
    // Silence is not proof: writes still go out, so a call in flight is not
    // torn down by one missed pong.
    await expect(
      tunnel.send({ deliveryId: tunnel.deliveryId, sipCall: { callId: "c" } }),
    ).resolves.toBeUndefined();
    void ws;
    tunnel.stop();
  });
});

describe("sip tunnel envelopes", () => {
  it("delivers only the service's envelopes for this delivery and answers delivery pings", async () => {
    const { ws, tunnel } = await registeredTunnel();
    const reader = tunnel.getReadStream().getReader();

    ws.receive(
      opaqueEvent(SELF, { deliveryId: "another-tab", sipCall: { callId: "other" } }),
    );
    ws.receive(
      opaqueEvent("someone-else@example.com", {
        deliveryId: tunnel.deliveryId,
        sipCall: { callId: "wrong-recipient" },
      }),
    );
    ws.receive(
      opaqueEvent(
        SELF,
        { deliveryId: tunnel.deliveryId, sipCall: { callId: "forged" } },
        "mallory@example.com",
      ),
    );
    ws.receive(serviceEvent(SELF, { opaque: "{not json" }));
    ws.receive(serviceEvent(SELF, { opaque: "" }));
    ws.receive({
      from: { userId: "svc", userSessionId: "svc-session", linkId: "svc-link" },
      to: ENDPOINT,
      msgId: nextId(),
      c2CEv: {
        channelId: "f887f5b0-7b78-4ceb-a051-f42879f9d98e",
        fromSubscriber: WELLKNOWN_SIP_USER_ID,
        toSubscriber: SELF,
        opaque: JSON.stringify({
          deliveryId: tunnel.deliveryId,
          sipCall: { callId: "main-channel" },
        }),
      },
    });
    await flush();
    ws.receive(
      opaqueEvent(SELF, {
        deliveryId: tunnel.deliveryId,
        sipCall: { callId: "c1", state: "ringing" },
      }),
    );
    await flush();
    const { value } = await reader.read();
    expect(value?.sipCall?.callId).toBe("c1");

    ws.receive(
      opaqueEvent(SELF, {
        deliveryId: tunnel.deliveryId,
        ping: { pingId: "p1", sequenceNumber: 5 },
      }),
    );
    await flush();
    expect(sentEnvelopes(ws).find((env) => env.pong !== undefined)).toEqual({
      deliveryId: tunnel.deliveryId,
      pong: { pingId: "p1", sequenceNumber: 5, ackSequenceNumber: 6 },
    });
    reader.releaseLock();
    tunnel.stop();
  });

  it("queues writes until the sip-channel registration completes", async () => {
    const { ws, proxy } = connect();
    const tunnel = makeTunnel(proxy);
    tunnel.start();
    await flush();
    const pending = tunnel.send({
      deliveryId: tunnel.deliveryId,
      sipCall: { callId: "c1", action: "dial" },
    });
    await flush();
    expect(sentEnvelopes(ws)).toHaveLength(0);

    replyRegistered(ws);
    await flush();
    await pending;
    const envelopes = sentEnvelopes(ws);
    expect(envelopes[0]?.hello).toEqual({});
    expect(envelopes[1]?.sipCall).toEqual({ callId: "c1", action: "dial" });
    tunnel.stop();
  });

  it("supersedes the previous delivery and retries hello until acknowledged", async () => {
    // A long probe deadline keeps the service "available" for the whole test.
    const { ws, tunnel } = await registeredTunnel({
      replaces: "old-delivery",
      timings: { probeIntervalMs: 100_000, probeTimeoutMs: 100_000 },
    });
    expect(sentEnvelopes(ws)[0]).toEqual({
      deliveryId: tunnel.deliveryId,
      hello: { replaces: "old-delivery" },
    });
    await waitFor(
      "a hello retry",
      () =>
        sentEnvelopes(ws).filter((env) => env.hello !== undefined).length >= 2,
    );
    ws.receive(
      opaqueEvent(SELF, { deliveryId: tunnel.deliveryId, helloAck: true }),
    );
    await flush();
    const acknowledged = sentEnvelopes(ws).filter(
      (env) => env.hello !== undefined,
    ).length;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(
      sentEnvelopes(ws).filter((env) => env.hello !== undefined).length,
    ).toBe(acknowledged);
    tunnel.stop();
  });

  it("correlates credential requests and times unanswered ones out", async () => {
    const { ws, tunnel } = await registeredTunnel();
    const list = tunnel.request({ op: "list" });
    await flush();
    const request = sentEnvelopes(ws).find(
      (env) => env.credentials !== undefined,
    );
    const requestId = request!.credentials!.requestId;
    expect(request!.credentials).toMatchObject({ op: "list" });

    ws.receive(
      opaqueEvent(SELF, {
        deliveryId: tunnel.deliveryId,
        credentialsResult: { requestId: "another", status: 200 },
      }),
    );
    ws.receive(
      opaqueEvent(SELF, {
        deliveryId: tunnel.deliveryId,
        credentialsResult: {
          requestId,
          status: 200,
          credentials: [{ id: "cred-1" }],
        },
      }),
    );
    await expect(list).resolves.toMatchObject({
      status: 200,
      credentials: [{ id: "cred-1" }],
    });

    const update = tunnel.request({
      op: "update",
      id: "cred-1",
      input: { server: "pbx", username: "1001", password: "", transport: "udp" },
    });
    await flush();
    expect(
      sentEnvelopes(ws).filter((env) => env.credentials?.op === "update"),
    ).toHaveLength(1);
    await expect(update).rejects.toBeInstanceOf(SipTunnelTimeoutError);
    tunnel.stop();
  });

  it("says goodbye on stop and rejects later work", async () => {
    const { ws, tunnel } = await registeredTunnel();
    const reader = tunnel.getReadStream().getReader();
    tunnel.stop();
    await flush();
    expect(sentEnvelopes(ws).find((env) => env.bye === true)).toEqual({
      deliveryId: tunnel.deliveryId,
      bye: true,
    });
    await expect(reader.read()).resolves.toEqual({
      done: true,
      value: undefined,
    });
    await expect(
      tunnel.send({ deliveryId: tunnel.deliveryId, sipCall: { callId: "c" } }),
    ).rejects.toThrow("closed");
    await expect(tunnel.request({ op: "list" })).rejects.toThrow("closed");
  });

  it("writes through the stream API and stops when the socket drops", async () => {
    const { ws, tunnel } = await registeredTunnel();
    const writer = tunnel.getWriteStream().getWriter();
    await writer.write({
      deliveryId: tunnel.deliveryId,
      sipMessage: { messageId: "m1", action: "send" },
    });
    writer.releaseLock();
    expect(sentEnvelopes(ws).find((env) => env.sipMessage !== undefined)).toEqual(
      { deliveryId: tunnel.deliveryId, sipMessage: { messageId: "m1", action: "send" } },
    );

    const reader = tunnel.getReadStream().getReader();
    ws.close();
    await flush();
    await expect(reader.read()).resolves.toEqual({
      done: true,
      value: undefined,
    });
    await expect(
      tunnel.send({ deliveryId: tunnel.deliveryId, sipCall: { callId: "c" } }),
    ).rejects.toThrow("closed");
  });
});
