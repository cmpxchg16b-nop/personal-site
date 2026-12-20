import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { EndpointIdentity } from "./identity";
import { SS_IDENTITY_STORAGE_KEY } from "./identity";
import { closeSSProxy, getSSProxy, type SSProxy } from "./proxy";
import { MockConnectorWorker } from "./connector_testkit";
import {
  L2_FLOOD_ADDRESS,
  WELLKNOWN_SVC_ID_SS,
  type EPAddr,
  type SignallingEvent,
} from "./types";

const identity: EndpointIdentity = {
  userId: "user",
  userSessionId: "session",
};
const ENDPOINT: EPAddr = { ...identity, linkId: "browser-link" };
const PROVIDER: EPAddr = {
  serviceId: WELLKNOWN_SVC_ID_SS,
  linkId: "provider-link",
};

class MockWebSocket {
  static readonly OPEN = 1;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readonly sent: string[] = [];
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;

  constructor(url: string | URL) {
    this.url = String(url);
    MockWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  receive(data: unknown): void {
    this.onmessage?.({ data });
  }

  receiveJSON(value: unknown): void {
    this.receive(JSON.stringify(value));
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close = vi.fn((): void => {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  });
}

function stubStorage(initial?: EndpointIdentity) {
  const values = new Map<string, string>();
  if (initial !== undefined) {
    values.set(SS_IDENTITY_STORAGE_KEY, JSON.stringify(initial));
  }
  const getItem = vi.fn((key: string) => values.get(key) ?? null);
  const setItem = vi.fn((key: string, value: string) => values.set(key, value));
  const removeItem = vi.fn((key: string) => values.delete(key));
  vi.stubGlobal("window", {
    localStorage: { getItem, setItem, removeItem },
  });
  return { values, getItem, setItem, removeItem };
}

function hello(
  endpoint: EPAddr = ENDPOINT,
  to: EPAddr = endpoint,
): SignallingEvent {
  return {
    from: PROVIDER,
    to,
    ttl: 64,
    msgId: "hello-message",
    s2CEv: { endpoint },
  };
}

function c2c(to: EPAddr | undefined, msgId: string): unknown {
  return {
    from: { userId: "peer", userSessionId: "peer-session", linkId: "peer-link" },
    to,
    ttl: 64,
    msgId,
    c2CEv: {
      channelId: "channel",
      fromUserId: "peer",
      fromSubscriber: "1001",
      toSubscriber: "1000",
      ping: { pingId: "peer-ping", sequenceNumber: 1, ackSequenceNumber: 0 },
    },
  };
}

function s2c(to: EPAddr | undefined, msgId: string): unknown {
  return {
    from: PROVIDER,
    to,
    ttl: 64,
    msgId,
    s2CEv: {
      pong: { pingId: "ping", sequenceNumber: 1, ackSequenceNumber: 2 },
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

async function readAndAcknowledge(
  proxy: SSProxy,
  reader: ReadableStreamDefaultReader<SignallingEvent>,
): Promise<SignallingEvent> {
  const result = await reader.read();
  if (result.done) throw new Error("unexpected end of signalling stream");
  proxy.acknowledgeEarlyC2C(result.value);
  return result.value;
}

async function openAttempt() {
  const promise = getSSProxy();
  const ws = MockWebSocket.instances.at(-1);
  if (ws === undefined) throw new Error("no WebSocket was constructed");
  ws.open();
  await flushMicrotasks();
  return { promise, ws };
}

async function connect(
  endpoint: EPAddr = ENDPOINT,
  from?: EPAddr,
) {
  const attempt = await openAttempt();
  attempt.ws.receiveJSON(
    from === undefined ? hello(endpoint) : { ...hello(endpoint), from },
  );
  const proxy = await attempt.promise;
  return { ...attempt, proxy };
}

beforeEach(() => {
  MockWebSocket.instances = [];
  MockConnectorWorker.instances = [];
  stubStorage();
  vi.stubGlobal("WebSocket", MockWebSocket);
  vi.stubGlobal("Worker", MockConnectorWorker);
});

afterEach(() => {
  closeSSProxy();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("endpoint hello", () => {
  it("uses the first-frame server identity over the cached hint", async () => {
    const cached = { userId: "cached-user", userSessionId: "cached-session" };
    const storage = stubStorage(cached);
    const server = {
      userId: "server-user",
      userSessionId: "server-session",
      linkId: "server-link",
    };
    const { proxy } = await connect(server);
    const serverIdentity = {
      userId: server.userId,
      userSessionId: server.userSessionId,
    };

    expect(storage.getItem).toHaveBeenCalledWith(SS_IDENTITY_STORAGE_KEY);
    expect(proxy.identity).toEqual(serverIdentity);
    expect(proxy.endpoint).toEqual(server);
    expect(Object.isFrozen(proxy.identity)).toBe(true);
    expect(Object.isFrozen(proxy.endpoint)).toBe(true);
    expect(JSON.parse(storage.values.get(SS_IDENTITY_STORAGE_KEY)!)).toEqual(
      serverIdentity,
    );
  });

  it("shares the in-flight handshake and the validated singleton", async () => {
    const attempt = await openAttempt();
    expect(getSSProxy()).toBe(attempt.promise);
    attempt.ws.receiveJSON(hello());
    const proxy = await attempt.promise;
    expect(await getSSProxy()).toBe(proxy);
  });

  it("accepts a buffered hello and preserves both following business frames", async () => {
    const promise = getSSProxy();
    const ws = MockWebSocket.instances.at(-1);
    if (ws === undefined) throw new Error("no WebSocket was constructed");
    // No microtask between open and these frames: WorkerClient has to retain
    // them until connectSSProxy installs its hello and then proxy handlers.
    ws.open();
    ws.receiveJSON(hello());
    ws.receiveJSON(c2c(ENDPOINT, "buffered-1"));
    ws.receiveJSON(c2c(ENDPOINT, "buffered-2"));

    const proxy = await promise;
    const reader = proxy.getReadStream({ replayEarlyC2C: true }).getReader();
    expect(await readAndAcknowledge(proxy, reader)).toMatchObject({
      msgId: "buffered-1",
    });
    expect(await readAndAcknowledge(proxy, reader)).toMatchObject({
      msgId: "buffered-2",
    });
    await reader.cancel();
  });

  it("accepts a custom provider with a non-empty service id", async () => {
    const { proxy } = await connect(ENDPOINT, {
      serviceId: "custom-provider",
      linkId: "custom-provider-link",
    });

    expect(proxy.identity).toEqual(identity);
    expect(proxy.endpoint).toEqual(ENDPOINT);
    expect(proxy.destroyed).toBe(false);
  });

  it("reports close reasons and reconnects after disconnect and explicit close", async () => {
    const first = await connect();
    const firstDisconnect = vi.fn();
    first.proxy.ondisconnect = firstDisconnect;
    first.proxy.close();
    expect(firstDisconnect).toHaveBeenCalledTimes(1);
    expect(firstDisconnect).toHaveBeenCalledWith("reconnect");
    const second = await connect();
    expect(second.proxy).not.toBe(first.proxy);
    expect(second.ws).not.toBe(first.ws);

    const secondDisconnect = vi.fn();
    second.proxy.ondisconnect = secondDisconnect;
    closeSSProxy();
    expect(secondDisconnect).toHaveBeenCalledTimes(1);
    expect(secondDisconnect).toHaveBeenCalledWith("shutdown");
    expect(second.proxy.destroyed).toBe(true);
    const third = await connect();
    expect(third.proxy).not.toBe(second.proxy);
    expect(third.ws).not.toBe(second.ws);
  });

  it("times out a missing hello and closes the socket", async () => {
    vi.useFakeTimers();
    const attempt = await openAttempt();
    const rejection = expect(attempt.promise).rejects.toThrow(
      "timed out after 5000ms",
    );
    await vi.advanceTimersByTimeAsync(4999);
    expect(attempt.ws.close).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await rejection;
    expect(attempt.ws.close).toHaveBeenCalledTimes(1);
  });

  const invalidHellos: Array<[string, () => unknown]> = [
    ["missing source service", () => ({ ...hello(), from: {} })],
    ["empty source service", () => ({ ...hello(), from: { serviceId: "" } })],
    [
      "missing source link",
      () => ({ ...hello(), from: { serviceId: WELLKNOWN_SVC_ID_SS } }),
    ],
    ["empty message id", () => ({ ...hello(), msgId: "" })],
    ["missing endpoint", () => ({ ...hello(), s2CEv: {} })],
    ["missing endpoint link", () => ({ ...hello(), s2CEv: { endpoint: identity } })],
    [
      "half endpoint",
      () => ({ ...hello(), s2CEv: { endpoint: { userId: "user" } } }),
    ],
    ["half to address", () => hello(ENDPOINT, { userId: "user" })],
    ["missing to link", () => hello(ENDPOINT, identity)],
    [
      "to/payload mismatch",
      () =>
        hello(ENDPOINT, {
          userId: "user",
          userSessionId: "different-session",
          linkId: "different-link",
        }),
    ],
    ["ordinary event before hello", () => s2c(ENDPOINT, "ordinary-first")],
  ];

  it.each(invalidHellos)("rejects and closes on %s", async (_name, make) => {
    const attempt = await openAttempt();
    const rejection = expect(attempt.promise).rejects.toThrow(
      "invalid endpoint hello",
    );
    attempt.ws.receiveJSON(make());
    await rejection;
    expect(attempt.ws.close).toHaveBeenCalledTimes(1);
  });

  it.each(["not-json", new Uint8Array([1, 2, 3])])(
    "rejects a malformed or binary first frame",
    async (frame) => {
      const attempt = await openAttempt();
      const rejection = expect(attempt.promise).rejects.toThrow(
        "first frame is not a valid event",
      );
      attempt.ws.receive(frame);
      await rejection;
      expect(attempt.ws.close).toHaveBeenCalledTimes(1);
    },
  );

  it("does not let a discarded in-flight hello repopulate logout state", async () => {
    const storage = stubStorage(identity);
    const attempt = await openAttempt();
    closeSSProxy();
    storage.values.clear();
    attempt.ws.receiveJSON(hello());
    const proxy = await attempt.promise;
    await flushMicrotasks();

    expect(proxy.destroyed).toBe(true);
    expect(storage.values.has(SS_IDENTITY_STORAGE_KEY)).toBe(false);
  });
});

describe("learned provider routing", () => {
  it("fills empty c2s and c2c destinations with the hello source", async () => {
    const provider = {
      serviceId: "custom-provider",
      linkId: "custom-provider-link",
    };
    const { ws, proxy } = await connect(ENDPOINT, provider);
    const writer = proxy.getWriteStream().getWriter();
    const c2sEvent: SignallingEvent = {
      from: {}, ttl: 64,
      to: {},
      msgId: "c2s",
      c2SEv: {
        ping: { pingId: "ping", sequenceNumber: 1, ackSequenceNumber: 0 },
      },
    };
    const c2cEvent: SignallingEvent = {
      from: {}, ttl: 64,
      to: {},
      msgId: "c2c",
      c2CEv: {
        channelId: "channel",
        fromUserId: "",
        fromSubscriber: "1000",
        toSubscriber: "1001",
      },
    };

    await writer.write(c2sEvent);
    await writer.write(c2cEvent);

    expect(ws.sent.map((frame) => JSON.parse(frame).to)).toEqual([
      provider,
      provider,
    ]);
    expect(c2sEvent.to).toEqual({});
    expect(c2cEvent.to).toEqual({});
    writer.releaseLock();
  });

  it("preserves an explicit destination", async () => {
    const { ws, proxy } = await connect(ENDPOINT, {
      serviceId: "custom-provider",
      linkId: "custom-provider-link",
    });
    const writer = proxy.getWriteStream().getWriter();
    const event: SignallingEvent = {
      from: {}, ttl: 64,
      to: { serviceId: "explicit-provider", linkId: "explicit-provider-link" },
      msgId: "explicit",
      c2SEv: {
        ping: { pingId: "p", sequenceNumber: 1, ackSequenceNumber: 0 },
      },
    };

    await writer.write(event);

    expect(JSON.parse(ws.sent[0])).toEqual(event);
    writer.releaseLock();
  });

  it("applies the origin TTL only at the transport boundary", async () => {
    const { ws, proxy } = await connect();
    const event = {
      from: {},
      to: {},
      msgId: "default-ttl",
      c2SEv: { ping: { pingId: "p", sequenceNumber: 1, ackSequenceNumber: 0 } },
    } as SignallingEvent;
    proxy.sendNow(event);
    expect(JSON.parse(ws.sent[0]).ttl).toBe(64);
    expect(event.ttl).toBeUndefined();
  });
});

describe("recipient filtering and fan-out", () => {
  it("drops foreign, different-link, empty, and half-addressed c2c/s2c events", async () => {
    const { ws, proxy } = await connect();
    const reader = proxy.getReadStream().getReader();
    const foreign: EPAddr = {
      userId: "other",
      userSessionId: "other-session",
      linkId: "foreign-link",
    };
    const otherSession: EPAddr = {
      userId: identity.userId,
      userSessionId: "other-session",
      linkId: "other-session-link",
    };
    const otherLink: EPAddr = { ...ENDPOINT, linkId: "other-link" };

    ws.receiveJSON(c2c(foreign, "foreign-c2c"));
    ws.receiveJSON(s2c(foreign, "foreign-s2c"));
    ws.receiveJSON(c2c(otherSession, "other-session-c2c"));
    ws.receiveJSON(s2c(otherSession, "other-session-s2c"));
    ws.receiveJSON(c2c(otherLink, "other-link-c2c"));
    ws.receiveJSON(s2c(otherLink, "other-link-s2c"));
    ws.receiveJSON(c2c({}, "empty-c2c"));
    ws.receiveJSON(s2c({}, "empty-s2c"));
    ws.receiveJSON(c2c({ userId: identity.userId }, "half-c2c"));
    ws.receiveJSON(s2c({ userSessionId: identity.userSessionId }, "half-s2c"));
    ws.receiveJSON(c2c(undefined, "missing-c2c"));
    ws.receiveJSON(s2c(undefined, "missing-s2c"));
    ws.receiveJSON(
      c2c({ ...ENDPOINT, serviceId: "unexpected" }, "mixed-address"),
    );
    const own = c2c(ENDPOINT, "own-after-foreign");
    ws.receiveJSON(own);

    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value).toEqual(own);
    await reader.cancel();
  });

  it("drops TTL-zero input once and returns a quoted ICMP error", async () => {
    const { ws, proxy } = await connect();
    const first = proxy.getReadStream().getReader();
    const second = proxy.getReadStream().getReader();
    const expired = { ...(c2c(ENDPOINT, "expired") as SignallingEvent), ttl: 0 };

    ws.receiveJSON(expired);

    expect(ws.sent).toHaveLength(1); // shared L3 ingress, not one error per reader
    const report = JSON.parse(ws.sent[0]) as SignallingEvent;
    expect(report).toMatchObject({
      to: expired.from,
      ttl: 64,
      icmp: {
        error: {
          type: 11,
          code: 0,
          message: "time to live exceeded in transit",
          original: {
            msgId: expired.msgId,
            from: expired.from,
            to: expired.to,
            ttl: 0,
          },
        },
      },
    });
    expect(report.msgId).not.toBe(expired.msgId);
    expect(report.inReplyTo).toBeUndefined();
    const live = c2c(ENDPOINT, "live-after-expired");
    ws.receiveJSON(live);
    expect((await first.read()).value).toEqual(live);
    expect((await second.read()).value).toEqual(live);
    await first.cancel();
    await second.cancel();
  });

  it("suppresses ICMP recursion and L2-flood amplification", async () => {
    const { ws, proxy } = await connect();
    const expired = c2c(ENDPOINT, "unused") as SignallingEvent;
    ws.receiveJSON({
      ...expired,
      ttl: 0,
      to: L2_FLOOD_ADDRESS,
    });
    ws.receiveJSON({ ...expired, ttl: 0, icmp: { error: {} } });
    ws.receiveJSON({ ...expired, ttl: 0, from: {} });
    // Missing TTL is not a legacy exception in this wire version.
    const missing = c2c(ENDPOINT, "missing-ttl") as Record<string, unknown>;
    delete missing.ttl;
    ws.receiveJSON(missing);

    expect(ws.sent).toHaveLength(1);
    expect((JSON.parse(ws.sent[0]) as SignallingEvent).icmp?.error?.original.msgId).toBe(
      "missing-ttl",
    );
    await proxy.getReadStream().cancel();
  });

  it("replays early self c2c once to the peer demux reader", async () => {
    const { ws, proxy } = await connect();
    const first = c2c(ENDPOINT, "early-before-readers");
    ws.receiveJSON(
      c2c(
        { userId: "other", userSessionId: "other", linkId: "foreign-link" },
        "foreign",
      ),
    );
    ws.receiveJSON(first);

    // A ping/registration reader does not claim the peer backlog. An event that
    // arrives now is both live to that reader and retained for the peer demux.
    const ordinary = proxy.getReadStream().getReader();
    const second = c2c(ENDPOINT, "early-after-ordinary-reader");
    ws.receiveJSON(second);

    // StrictMode may cancel the first effect's reader before its pending read
    // resolves. The next setup must still see every unacknowledged event.
    const cancelled = proxy.getReadStream({ replayEarlyC2C: true }).getReader();
    const cancelledRead = cancelled.read();
    await cancelled.cancel();
    const cancelledResult = await cancelledRead;
    expect(cancelledResult.done).toBe(false);
    // The queued read may still yield after cancel. Deliberately do not ack it,
    // matching the demux's post-cleanup live=false return before acknowledgement.
    expect(cancelledResult.value).toEqual(first);

    const demux = proxy.getReadStream({ replayEarlyC2C: true }).getReader();
    expect(await readAndAcknowledge(proxy, demux)).toEqual(first);
    expect(await readAndAcknowledge(proxy, demux)).toEqual(second);

    // The backlog is single-consumer and single-use: another demux-style reader
    // sees only subsequent live events, while the original demux keeps fan-out.
    const laterReader = proxy
      .getReadStream({ replayEarlyC2C: true })
      .getReader();
    const live = c2c(ENDPOINT, "live-after-replay");
    ws.receiveJSON(live);
    expect((await demux.read()).value).toEqual(live);
    expect((await laterReader.read()).value).toEqual(live);

    await ordinary.cancel();
    await demux.cancel();
    await laterReader.cancel();
  });

  it("preserves normal c2c/s2c fan-out and ignores malformed/binary frames", async () => {
    const { ws, proxy } = await connect();
    const firstReader = proxy.getReadStream().getReader();
    const secondReader = proxy.getReadStream().getReader();
    ws.receive("not-json");
    ws.receive(new Uint8Array([1, 2, 3]));

    const ownC2C = c2c(ENDPOINT, "own-c2c");
    const ownS2C = s2c(ENDPOINT, "own-s2c");
    ws.receiveJSON(ownC2C);
    ws.receiveJSON(ownS2C);
    for (const expected of [ownC2C, ownS2C]) {
      expect((await firstReader.read()).value).toEqual(expected);
      expect((await secondReader.read()).value).toEqual(expected);
    }

    await firstReader.cancel();
    await secondReader.cancel();
  });
});
