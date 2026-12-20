"use client";

import {
  SS_CONNECTOR_CLOSE_GRACE_MS,
  SS_CONNECTOR_PROTOCOL,
  SS_CONNECTOR_SEND_TTL_MS,
  type SSConnectorMessage,
  type SSConnectorNACKCode,
  type SSConnectorNotification,
  type SSConnectorOptions,
  type SSConnectorTransport,
} from "./connector_protocol";

export class SSConnectorNACKError extends Error {
  readonly code: SSConnectorNACKCode;
  readonly permanent: boolean;
  readonly connectionId: string;
  readonly commandId: string;

  constructor(
    connectionId: string,
    commandId: string,
    code: SSConnectorNACKCode,
    message: string,
    permanent: boolean,
  ) {
    super(`SS connector NACK (${code}): ${message}`);
    this.name = "SSConnectorNACKError";
    this.code = code;
    this.permanent = permanent;
    this.connectionId = connectionId;
    this.commandId = commandId;
  }
}

export function isPermanentSSConnectorNACK(
  error: unknown,
): error is SSConnectorNACKError {
  return error instanceof SSConnectorNACKError && error.permanent;
}

/** Main-thread facade. Consumers still see SSProxy, never Worker messages. */
export interface SSConnector {
  readonly transport: SSConnectorTransport | null;
  connect(url: string, options?: SSConnectorOptions): Promise<SSConnectorTransport>;
  sendFrame(frame: string, expiresAt?: number): Promise<void>;
  setFrameHandler(handler: ((frame: string | null) => void) | null): void;
  setCloseHandler(handler: ((message: string) => void) | null): void;
  close(): void;
}

interface PendingCommand {
  resolve: () => void;
  reject: (error: SSConnectorNACKError) => void;
}

function configuredOptions(): SSConnectorOptions {
  const webTransportURL = process.env.NEXT_PUBLIC_SS_WEBTRANSPORT_URL;
  const rawHashes = process.env.NEXT_PUBLIC_SS_WEBTRANSPORT_CERTIFICATE_HASHES;
  if (rawHashes === undefined || rawHashes.trim() === "") {
    return { webTransportURL };
  }
  try {
    const parsed: unknown = JSON.parse(rawHashes);
    if (
      !Array.isArray(parsed) ||
      parsed.some((value) => typeof value !== "string")
    ) {
      throw new Error("not a string array");
    }
    return {
      webTransportURL,
      webTransportCertificateHashes: parsed as string[],
    };
  } catch (error) {
    console.warn(
      "SS connector: ignoring invalid NEXT_PUBLIC_SS_WEBTRANSPORT_CERTIFICATE_HASHES",
      error,
    );
    return { webTransportURL };
  }
}

/** One main-thread client per Worker/physical connection attempt. */
export class WorkerConnectorClient implements SSConnector {
  private readonly worker: Worker;
  private readonly connectionId = crypto.randomUUID();
  private readonly pending = new Map<string, PendingCommand>();
  private frameHandler: ((frame: string | null) => void) | null = null;
  private closeHandler: ((message: string) => void) | null = null;
  private earlyFrames: Array<string | null> = [];
  private openPromise: Promise<SSConnectorTransport> | null = null;
  private openResolve: ((transport: SSConnectorTransport) => void) | null = null;
  private openReject: ((error: Error) => void) | null = null;
  private openSettled = false;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private closing = false;
  private closed = false;
  private closedMessage: string | null = null;
  private currentTransport: SSConnectorTransport | null = null;

  constructor() {
    this.worker = new Worker(new URL("./connector.worker.ts", import.meta.url), {
      type: "module",
      name: "personal-site-signalling-connector",
    });
    this.worker.onmessage = (event: MessageEvent<unknown>) => {
      this.receive(event.data);
    };
    this.worker.onerror = () => this.workerLost("Worker error");
    this.worker.onmessageerror = () => this.workerLost("Worker message error");
  }

  get transport(): SSConnectorTransport | null {
    return this.currentTransport;
  }

  connect(
    url: string,
    options: SSConnectorOptions = configuredOptions(),
  ): Promise<SSConnectorTransport> {
    if (this.openPromise !== null) {
      return Promise.reject(new Error("SS connector is already connecting"));
    }
    this.openPromise = new Promise<SSConnectorTransport>((resolve, reject) => {
      this.openResolve = resolve;
      this.openReject = reject;
    });
    this.post({
      protocol: SS_CONNECTOR_PROTOCOL,
      op: "connect",
      connectionId: this.connectionId,
      url,
      options,
    });
    return this.openPromise;
  }

  sendFrame(
    frame: string,
    expiresAt = Date.now() + SS_CONNECTOR_SEND_TTL_MS,
  ): Promise<void> {
    const commandId = crypto.randomUUID();
    if (this.closed || this.closing) {
      return Promise.reject(
        new SSConnectorNACKError(
          this.connectionId,
          commandId,
          "closed",
          "the signalling connector is closed",
          false,
        ),
      );
    }
    return new Promise<void>((resolve, reject) => {
      this.pending.set(commandId, { resolve, reject });
      try {
        this.post({
          protocol: SS_CONNECTOR_PROTOCOL,
          op: "send",
          connectionId: this.connectionId,
          commandId,
          frame,
          expiresAt,
        });
      } catch (error) {
        this.pending.delete(commandId);
        reject(
          new SSConnectorNACKError(
            this.connectionId,
            commandId,
            "closed",
            error instanceof Error ? error.message : String(error),
            false,
          ),
        );
      }
    });
  }

  setFrameHandler(handler: ((frame: string | null) => void) | null): void {
    this.frameHandler = handler;
    if (handler === null) return;
    const frames = this.earlyFrames;
    this.earlyFrames = [];
    for (let index = 0; index < frames.length; index++) {
      if (this.frameHandler !== handler) {
        // hello validation replaces the handler from inside this drain. Keep
        // every unconsumed suffix in original order ahead of any newer frames.
        this.earlyFrames = frames.slice(index).concat(this.earlyFrames);
        return;
      }
      handler(frames[index]);
    }
  }

  setCloseHandler(handler: ((message: string) => void) | null): void {
    this.closeHandler = handler;
    if (handler !== null && this.closedMessage !== null) {
      const message = this.closedMessage;
      queueMicrotask(() => {
        if (this.closeHandler === handler) handler(message);
      });
    }
  }

  close(): void {
    if (this.closed) {
      this.worker.terminate();
      return;
    }
    if (this.closing) return;
    this.closing = true;
    try {
      this.post({
        protocol: SS_CONNECTOR_PROTOCOL,
        op: "close",
        connectionId: this.connectionId,
      });
    } catch {
      this.workerLost("Worker closed during postMessage");
      return;
    }
    // The Worker drains already accepted writes briefly. This timer covers a
    // crashed worker or a browser stream that never settles.
    this.closeTimer = setTimeout(
      () => this.workerLost("Worker close timed out"),
      SS_CONNECTOR_CLOSE_GRACE_MS * 2,
    );
  }

  private post(message: SSConnectorMessage): void {
    this.worker.postMessage(message);
  }

  private receive(value: unknown): void {
    if (value === null || typeof value !== "object") return;
    const message = value as SSConnectorNotification;
    if (
      message.protocol !== SS_CONNECTOR_PROTOCOL ||
      message.connectionId !== this.connectionId
    ) {
      return;
    }
    switch (message.op) {
      case "open": {
        if (this.closed || this.openSettled) return;
        this.currentTransport = message.transport;
        this.openSettled = true;
        this.openResolve?.(message.transport);
        console.info(
          `SS connector: connected via ${message.transport} (${this.connectionId})`,
        );
        return;
      }
      case "frame":
        if (this.closed) return;
        if (this.frameHandler === null) this.earlyFrames.push(message.frame);
        else this.frameHandler(message.frame);
        return;
      case "ack": {
        const pending = this.pending.get(message.commandId);
        if (pending === undefined) return;
        this.pending.delete(message.commandId);
        pending.resolve();
        return;
      }
      case "nack": {
        const pending = this.pending.get(message.commandId);
        if (pending === undefined) return;
        this.pending.delete(message.commandId);
        pending.reject(
          new SSConnectorNACKError(
            this.connectionId,
            message.commandId,
            message.code,
            message.message,
            message.permanent,
          ),
        );
        return;
      }
      case "openError": {
        if (this.closed) return;
        this.closed = true;
        const error = new Error(`SS connector: open failed: ${message.message}`);
        if (!this.openSettled) {
          this.openSettled = true;
          this.openReject?.(error);
        }
        this.failPending("connecting-failed", message.message);
        this.worker.terminate();
        return;
      }
      case "close": {
        if (this.closed) return;
        this.closed = true;
        this.closing = false;
        this.closedMessage = message.message;
        if (this.closeTimer !== null) clearTimeout(this.closeTimer);
        if (!this.openSettled) {
          this.openSettled = true;
          this.openReject?.(new Error(`SS connector: ${message.message}`));
        }
        this.failPending("closed", message.message);
        this.worker.terminate();
        this.closeHandler?.(message.message);
        return;
      }
    }
  }

  private failPending(code: SSConnectorNACKCode, message: string): void {
    const pending = [...this.pending.entries()];
    this.pending.clear();
    for (const [commandId, command] of pending) {
      command.reject(
        new SSConnectorNACKError(
          this.connectionId,
          commandId,
          code,
          message,
          false,
        ),
      );
    }
  }

  private workerLost(message: string): void {
    if (this.closed) return;
    this.closed = true;
    this.closing = false;
    this.closedMessage = message;
    if (this.closeTimer !== null) clearTimeout(this.closeTimer);
    if (!this.openSettled) {
      this.openSettled = true;
      this.openReject?.(new Error(`SS connector: ${message}`));
    }
    this.failPending("worker-lost", message);
    this.worker.terminate();
    this.closeHandler?.(message);
  }
}
