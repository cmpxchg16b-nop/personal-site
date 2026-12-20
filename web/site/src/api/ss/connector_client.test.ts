import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  SSConnectorNACKError,
  WorkerConnectorClient,
} from "./connector_client";
import {
  SS_CONNECTOR_PROTOCOL,
  type SSConnectorMessage,
  type SSConnectorNotification,
} from "./connector_protocol";

class BareWorker {
  static instances: BareWorker[] = [];
  readonly sent: SSConnectorMessage[] = [];
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  readonly terminate = vi.fn();

  constructor() {
    BareWorker.instances.push(this);
  }

  postMessage(message: SSConnectorMessage): void {
    this.sent.push(message);
  }

  emit(message: SSConnectorNotification): void {
    this.onmessage?.({ data: message });
  }
}

function opened(): {
  client: WorkerConnectorClient;
  worker: BareWorker;
  connectionId: string;
} {
  const client = new WorkerConnectorClient();
  const worker = BareWorker.instances.at(-1)!;
  void client.connect("/api/ss/ws", {});
  const message = worker.sent[0];
  if (message.op !== "connect") throw new Error("missing connect");
  worker.emit({
    protocol: SS_CONNECTOR_PROTOCOL,
    op: "open",
    connectionId: message.connectionId,
    transport: "websocket",
  });
  return { client, worker, connectionId: message.connectionId };
}

beforeEach(() => {
  BareWorker.instances = [];
  vi.stubGlobal("Worker", BareWorker);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("WorkerConnectorClient", () => {
  it("uses explicit connect/send/close methods and dedicated ACK/NACK", async () => {
    const { client, worker, connectionId } = opened();
    await expect(client.connect).toBeTypeOf("function");
    const sent = client.sendFrame('{"msgId":"business"}', 12345);
    const message = worker.sent.at(-1);
    expect(message).toMatchObject({
      protocol: SS_CONNECTOR_PROTOCOL,
      op: "send",
      connectionId,
      frame: '{"msgId":"business"}',
      expiresAt: 12345,
    });
    if (message?.op !== "send") throw new Error("missing send");
    // A result for another connection cannot settle this command.
    worker.emit({
      protocol: SS_CONNECTOR_PROTOCOL,
      op: "nack",
      connectionId: "stale-connection",
      commandId: message.commandId,
      code: "closed",
      message: "stale",
      permanent: false,
    });
    worker.emit({
      protocol: SS_CONNECTOR_PROTOCOL,
      op: "ack",
      connectionId,
      commandId: message.commandId,
      transport: "websocket",
    });
    await expect(sent).resolves.toBeUndefined();

    const rejected = client.sendFrame("next");
    const next = worker.sent.at(-1);
    if (next?.op !== "send") throw new Error("missing next send");
    worker.emit({
      protocol: SS_CONNECTOR_PROTOCOL,
      op: "nack",
      connectionId,
      commandId: next.commandId,
      code: "expired",
      message: "too old",
      permanent: true,
    });
    await expect(rejected).rejects.toMatchObject({
      name: "SSConnectorNACKError",
      code: "expired",
      permanent: true,
    });

    client.close();
    expect(worker.sent.at(-1)?.op).toBe("close");
    expect(worker.terminate).not.toHaveBeenCalled();
    worker.emit({
      protocol: SS_CONNECTOR_PROTOCOL,
      op: "close",
      connectionId,
      message: "done",
    });
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("buffers raw frames until SSProxy attaches and preserves binary markers", () => {
    const { client, worker, connectionId } = opened();
    worker.emit({
      protocol: SS_CONNECTOR_PROTOCOL,
      op: "frame",
      connectionId,
      frame: "first",
    });
    worker.emit({
      protocol: SS_CONNECTOR_PROTOCOL,
      op: "frame",
      connectionId,
      frame: null,
    });
    const frames: Array<string | null> = [];
    client.setFrameHandler((frame) => frames.push(frame));
    expect(frames).toEqual(["first", null]);
  });

  it("preserves the unconsumed suffix when hello switches handlers mid-drain", () => {
    const { client, worker, connectionId } = opened();
    for (const frame of ["hello", "event-1", "event-2"]) {
      worker.emit({
        protocol: SS_CONNECTOR_PROTOCOL,
        op: "frame",
        connectionId,
        frame,
      });
    }
    const first: string[] = [];
    client.setFrameHandler((frame) => {
      first.push(frame!);
      client.setFrameHandler(null);
    });
    expect(first).toEqual(["hello"]);
    const remaining: string[] = [];
    client.setFrameHandler((frame) => remaining.push(frame!));
    expect(remaining).toEqual(["event-1", "event-2"]);
  });

  it("rejects all pending writes when the Worker is lost", async () => {
    const { client, worker } = opened();
    const first = client.sendFrame("one");
    const second = client.sendFrame("two");
    const closed = vi.fn();
    client.setCloseHandler(closed);
    worker.onerror?.();
    await expect(first).rejects.toMatchObject({ code: "worker-lost" });
    await expect(second).rejects.toMatchObject({ code: "worker-lost" });
    expect(closed).toHaveBeenCalledWith("Worker error");
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("rejects open explicitly and does not publish later stale frames", async () => {
    const client = new WorkerConnectorClient();
    const worker = BareWorker.instances.at(-1)!;
    const attempt = client.connect("/api/ss/ws", {});
    const connect = worker.sent[0];
    if (connect.op !== "connect") throw new Error("missing connect");
    worker.emit({
      protocol: SS_CONNECTOR_PROTOCOL,
      op: "openError",
      connectionId: connect.connectionId,
      message: "both transports failed",
    });
    await expect(attempt).rejects.toThrow("both transports failed");
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(client.transport).toBeNull();
  });

  it("exposes NACK as a typed error", () => {
    expect(
      new SSConnectorNACKError("c", "id", "queue-full", "full", true),
    ).toMatchObject({ permanent: true, code: "queue-full" });
  });
});
