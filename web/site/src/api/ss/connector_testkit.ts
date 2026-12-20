import type {
  SSConnector,
} from "./connector_client";
import { SSConnectorCore } from "./connector_core";
import type {
  SSConnectorMessage,
  SSConnectorNotification,
} from "./connector_protocol";

export interface DirectFrameSocket {
  readyState: number;
  onclose: ((event: { code: number }) => void) | null;
  onmessage: ((event: { data: unknown }) => void) | null;
  send(frame: string): void;
  close(): void;
}

/** Test-only injection seam for existing raw-frame proxy/adapter tests. */
export class DirectSSConnector implements SSConnector {
  readonly transport = "websocket" as const;
  private frameHandler: ((frame: string | null) => void) | null = null;
  private closeHandler: ((message: string) => void) | null = null;

  constructor(private readonly socket: DirectFrameSocket) {
    socket.onmessage = (event) => {
      this.frameHandler?.(typeof event.data === "string" ? event.data : null);
    };
    socket.onclose = (event) => {
      this.closeHandler?.(`WebSocket closed (code ${event.code})`);
    };
  }

  connect(): Promise<"websocket"> {
    return Promise.reject(new Error("a direct test connector is already open"));
  }

  sendFrame(frame: string): Promise<void> {
    this.socket.send(frame);
    return Promise.resolve();
  }

  setFrameHandler(handler: ((frame: string | null) => void) | null): void {
    this.frameHandler = handler;
  }

  setCloseHandler(handler: ((message: string) => void) | null): void {
    this.closeHandler = handler;
  }

  close(): void {
    this.socket.close();
  }
}

/**
 * Vitest Worker that executes the real connector core synchronously. Its global
 * WebSocket remains the test's mock; browser MCP separately tests real bundling.
 */
export class MockConnectorWorker {
  static instances: MockConnectorWorker[] = [];

  onmessage: ((event: { data: SSConnectorNotification }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessageerror: (() => void) | null = null;
  terminated = false;
  private readonly core: SSConnectorCore;

  constructor() {
    this.core = new SSConnectorCore({
      postMessage: (message) => {
        if (!this.terminated) this.onmessage?.({ data: message });
      },
    });
    MockConnectorWorker.instances.push(this);
  }

  postMessage(message: SSConnectorMessage): void {
    if (!this.terminated) this.core.receive(message);
  }

  terminate(): void {
    this.terminated = true;
  }
}
