import { afterEach, describe, expect, it, vi } from "vitest";

import { SSConnectorCore, type SSConnectorCoreEnvironment } from "./connector_core";
import {
  SS_CONNECTOR_PROTOCOL,
  type SSConnectorMessage,
  type SSConnectorNotification,
} from "./connector_protocol";
import type {
  SSConnectorPhysicalConnection,
  SSConnectorPhysicalHandlers,
} from "./connector_transport";
import { encodeSSWebTransportFrame } from "./connector_transport";

const CONNECTION = "connection-test";

function connect(): SSConnectorMessage {
  return {
    protocol: SS_CONNECTOR_PROTOCOL,
    op: "connect",
    connectionId: CONNECTION,
    url: "wss://site.example/api/ss/ws",
    options: {},
  };
}

function send(commandId: string, frame = `{"msgId":"${commandId}"}`, expiresAt = Date.now() + 5000): SSConnectorMessage {
  return {
    protocol: SS_CONNECTOR_PROTOCOL,
    op: "send",
    connectionId: CONNECTION,
    commandId,
    frame,
    expiresAt,
  };
}

function close(): SSConnectorMessage {
  return {
    protocol: SS_CONNECTOR_PROTOCOL,
    op: "close",
    connectionId: CONNECTION,
  };
}

function physical(
  sendImpl: (frame: string) => void | Promise<void> = () => {},
  transport: "websocket" | "webtransport" = "websocket",
) {
  return {
    transport,
    send: vi.fn(sendImpl),
    close: vi.fn(),
  };
}

function harness(environment: SSConnectorCoreEnvironment = {}) {
  const notifications: SSConnectorNotification[] = [];
  const core = new SSConnectorCore(
    { postMessage: (message) => notifications.push(message) },
    environment,
  );
  return { core, notifications };
}

async function flush(): Promise<void> {
  for (let index = 0; index < 20; index++) await Promise.resolve();
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("SSConnectorCore framing and ACK/NACK", () => {
  it("unwraps submissions and ACKs only the original network frame", async () => {
    const connection = physical();
    const { core, notifications } = harness({
      openWebSocket: async () => connection,
    });
    core.receive(connect());
    await flush();
    const frame = JSON.stringify({ from: {}, to: {}, ttl: 64, msgId: "business" });
    core.receive(send("command-1", frame));
    await flush();

    expect(connection.send).toHaveBeenCalledExactlyOnceWith(frame);
    expect(connection.send.mock.calls[0][0]).not.toContain("commandId");
    expect(notifications).toEqual([
      expect.objectContaining({ op: "open", transport: "websocket" }),
      expect.objectContaining({ op: "ack", commandId: "command-1" }),
    ]);
  });

  it("queues before open without a busy pump and sends after open", async () => {
    const connection = physical();
    let open!: (connection: SSConnectorPhysicalConnection) => void;
    const { core, notifications } = harness({
      openWebSocket: () =>
        new Promise<SSConnectorPhysicalConnection>((resolve) => {
          open = resolve;
        }),
    });
    core.receive(connect());
    core.receive(send("waiting"));
    await flush();
    expect(connection.send).not.toHaveBeenCalled();

    open(connection);
    await flush();
    expect(connection.send).toHaveBeenCalledOnce();
    expect(notifications.map((message) => message.op)).toEqual(["open", "ack"]);
  });

  it("keeps a deferred ACK and later writes in strict FIFO", async () => {
    let finishFirst!: () => void;
    const first = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const connection = physical((frame) => {
      if (frame.includes("first")) return first;
    });
    const { core, notifications } = harness({
      openWebSocket: async () => connection,
    });
    core.receive(connect());
    await flush();
    core.receive(send("first", '{"msgId":"first"}'));
    core.receive(send("second", '{"msgId":"second"}'));
    await flush();
    expect(connection.send.mock.calls.map(([frame]) => frame)).toEqual([
      '{"msgId":"first"}',
    ]);
    expect(notifications.filter((message) => message.op === "ack")).toHaveLength(0);

    finishFirst();
    await flush();
    expect(connection.send.mock.calls.map(([frame]) => frame)).toEqual([
      '{"msgId":"first"}',
      '{"msgId":"second"}',
    ]);
    expect(
      notifications.flatMap((message) =>
        message.op === "ack" ? [message.commandId] : [],
      ),
    ).toEqual(["first", "second"]);
  });

  it("NACKs queue overflow without evicting older signalling", async () => {
    vi.useFakeTimers();
    const blocked = new Promise<void>(() => {});
    const connection = physical(() => blocked);
    const { core, notifications } = harness({
      openWebSocket: async () => connection,
    });
    core.receive(connect());
    await flush();
    for (let index = 0; index < 65; index++) core.receive(send(`id-${index}`));
    await flush();

    const overflow = notifications.filter(
      (message) => message.op === "nack" && message.code === "queue-full",
    );
    expect(overflow).toHaveLength(1);
    expect(overflow[0]).toMatchObject({ commandId: "id-64", permanent: true });
    expect(connection.send).toHaveBeenCalledOnce();
    core.receive(close());
    await vi.advanceTimersByTimeAsync(300);
  });

  it("permanently expires a submission while the connection is unavailable", async () => {
    vi.useFakeTimers();
    const { core, notifications } = harness({
      openWebSocket: () => new Promise<SSConnectorPhysicalConnection>(() => {}),
    });
    core.receive(connect());
    core.receive(send("short", "{}", Date.now() + 1000));
    await vi.advanceTimersByTimeAsync(999);
    expect(notifications.some((message) => message.op === "nack")).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(notifications).toContainEqual(
      expect.objectContaining({
        op: "nack",
        commandId: "short",
        code: "expired",
        permanent: true,
      }),
    );
  });

  it("expires an in-flight write and closes instead of overtaking it", async () => {
    vi.useFakeTimers();
    const connection = physical(() => new Promise<void>(() => {}));
    const { core, notifications } = harness({
      openWebSocket: async () => connection,
    });
    core.receive(connect());
    await flush();
    const now = Date.now();
    core.receive(send("head", "{}", now + 1000));
    core.receive(send("later", "{}", now + 2000));
    await vi.advanceTimersByTimeAsync(1000);
    await flush();

    expect(connection.close).toHaveBeenCalledOnce();
    expect(connection.send).toHaveBeenCalledOnce();
    expect(notifications).toContainEqual(
      expect.objectContaining({ op: "nack", commandId: "head", code: "expired" }),
    );
    expect(notifications).toContainEqual(
      expect.objectContaining({ op: "nack", commandId: "later", code: "closed" }),
    );
  });

  it("NACKs a duplicate command without sending it twice", async () => {
    const connection = physical();
    const { core, notifications } = harness({
      openWebSocket: async () => connection,
    });
    core.receive(connect());
    await flush();
    core.receive(send("same"));
    await flush();
    core.receive(send("same"));
    await flush();

    expect(connection.send).toHaveBeenCalledOnce();
    expect(notifications).toContainEqual(
      expect.objectContaining({
        op: "nack",
        commandId: "same",
        code: "duplicate",
        permanent: true,
      }),
    );
  });

  it("NACKs malformed command ids instead of silently dropping them", async () => {
    const connection = physical();
    const { core, notifications } = harness({
      openWebSocket: async () => connection,
    });
    core.receive(connect());
    await flush();
    core.receive({ ...send("empty"), commandId: "" });
    core.receive({ ...send("wrong"), commandId: 42 });
    expect(
      notifications.filter(
        (message) => message.op === "nack" && message.code === "invalid",
      ),
    ).toHaveLength(2);
    expect(connection.send).not.toHaveBeenCalled();
  });

  it("NACKs a failed write and all remaining pending submissions", async () => {
    const connection = physical(() => {
      throw new Error("synthetic write failure");
    });
    const { core, notifications } = harness({
      openWebSocket: async () => connection,
    });
    core.receive(connect());
    await flush();
    core.receive(send("bad"));
    core.receive(send("queued"));
    await flush();

    expect(notifications).toContainEqual(
      expect.objectContaining({ op: "nack", commandId: "bad", code: "write-failed" }),
    );
    expect(notifications).toContainEqual(
      expect.objectContaining({ op: "nack", commandId: "queued", code: "closed" }),
    );
    expect(connection.close).toHaveBeenCalledOnce();
  });

  it("treats an oversized WT frame as permanent without closing the session", async () => {
    const connection = physical((frame) => {
      encodeSSWebTransportFrame(frame);
    }, "webtransport");
    const { core, notifications } = harness({
      secureContext: true,
      openWebTransport: async () => connection,
    });
    core.receive(connect());
    await flush();
    core.receive(send("too-large", "x".repeat(1024 * 1024 + 1)));
    core.receive(send("next", '{"msgId":"next"}'));
    await flush();

    expect(notifications).toContainEqual(
      expect.objectContaining({
        op: "nack",
        commandId: "too-large",
        code: "invalid",
        permanent: true,
      }),
    );
    expect(notifications).toContainEqual(
      expect.objectContaining({ op: "ack", commandId: "next" }),
    );
    expect(connection.close).not.toHaveBeenCalled();
  });

  it("drains an accepted write before an ordinary close", async () => {
    const connection = physical();
    const { core, notifications } = harness({
      openWebSocket: async () => connection,
    });
    core.receive(connect());
    await flush();
    core.receive(send("bye", '{"bye":true}'));
    core.receive(close());
    await flush();

    expect(connection.send).toHaveBeenCalledOnce();
    expect(connection.close).toHaveBeenCalledOnce();
    expect(notifications.map((message) => message.op)).toEqual([
      "open",
      "ack",
      "close",
    ]);
  });

  it("bounds a close behind a stuck write and NACKs the remainder", async () => {
    vi.useFakeTimers();
    const connection = physical(() => new Promise<void>(() => {}));
    const { core, notifications } = harness({
      openWebSocket: async () => connection,
      closeGraceMs: 20,
    });
    core.receive(connect());
    await flush();
    core.receive(send("stuck"));
    core.receive(close());
    await vi.advanceTimersByTimeAsync(20);

    expect(connection.close).toHaveBeenCalledOnce();
    expect(notifications).toContainEqual(
      expect.objectContaining({ op: "nack", commandId: "stuck", code: "closed" }),
    );
    expect(notifications.at(-1)?.op).toBe("close");
  });
});

describe("SSConnectorCore transport selection", () => {
  it("falls back once after initial WebTransport failure", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const connection = physical();
    const openWT = vi.fn(
      async (
        url: string,
        ticket: string,
        options: unknown,
        handlers: SSConnectorPhysicalHandlers,
      ): Promise<SSConnectorPhysicalConnection> => {
        expect(url).toBe("https://site.example:443/api/ss/wt");
        expect(ticket).toBe("https://site.example/api/ss/wt/ticket");
        expect(options).toEqual({});
        expect(handlers).toHaveProperty("onFrame");
        throw new Error("QUIC unavailable");
      },
    );
    const openWS = vi.fn(async () => connection);
    const { core, notifications } = harness({
      secureContext: true,
      openWebTransport: openWT,
      openWebSocket: openWS,
    });
    core.receive(connect());
    await flush();

    expect(openWT).toHaveBeenCalledOnce();
    expect(openWT.mock.calls[0][0]).toBe("https://site.example:443/api/ss/wt");
    expect(openWT.mock.calls[0][1]).toBe("https://site.example/api/ss/wt/ticket");
    expect(openWS).toHaveBeenCalledOnce();
    expect(notifications).toContainEqual(
      expect.objectContaining({ op: "open", transport: "websocket" }),
    );
  });

  it("closes a late WT attempt and ignores its stale callbacks after fallback", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let finishWT!: (connection: SSConnectorPhysicalConnection) => void;
    let wtHandlers!: SSConnectorPhysicalHandlers;
    let wtSignal: AbortSignal | undefined;
    const late = physical(() => {}, "webtransport");
    const fallback = physical();
    const { core, notifications } = harness({
      secureContext: true,
      openTimeoutMs: 20,
      openWebTransport: (
        ...args: [
          string,
          string,
          unknown,
          SSConnectorPhysicalHandlers,
          AbortSignal?,
        ]
      ) => {
        wtHandlers = args[3];
        wtSignal = args[4];
        return new Promise<SSConnectorPhysicalConnection>((resolve) => {
          finishWT = resolve;
        });
      },
      openWebSocket: async () => fallback,
    });
    core.receive(connect());
    await vi.advanceTimersByTimeAsync(20);
    await flush();
    expect(notifications).toContainEqual(
      expect.objectContaining({ op: "open", transport: "websocket" }),
    );

    finishWT(late);
    await flush();
    expect(late.close).toHaveBeenCalledOnce();
    expect(wtSignal?.aborted).toBe(true);
    wtHandlers.onFrame("stale");
    wtHandlers.onClose("stale close");
    expect(
      notifications.some(
        (message) => message.op === "frame" || message.op === "close",
      ),
    ).toBe(false);
  });
});
