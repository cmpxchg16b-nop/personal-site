import {
  isSSConnectorMessage,
  SS_CONNECTOR_CLOSE_GRACE_MS,
  SS_CONNECTOR_OPEN_TIMEOUT_MS,
  SS_CONNECTOR_PROTOCOL,
  SS_CONNECTOR_QUEUE_LIMIT,
  type SSConnectorConnectMessage,
  type SSConnectorNACKCode,
  type SSConnectorNotification,
  type SSConnectorSendMessage,
} from "./connector_protocol";
import {
  openSSWebSocket,
  SSConnectorInvalidFrameError,
  resolveSSConnectorURLs,
  type SSConnectorOpenWebSocket,
  type SSConnectorOpenWebTransport,
  type SSConnectorPhysicalConnection,
  type SSConnectorPhysicalHandlers,
} from "./connector_transport";

interface PendingSubmission {
  commandId: string;
  frame: string;
  expiresAt: number;
  settled: boolean;
  timer: ReturnType<typeof setTimeout>;
}

export interface SSConnectorCoreEnvironment {
  location?: { href: string };
  secureContext?: boolean;
  now?: () => number;
  openWebSocket?: SSConnectorOpenWebSocket;
  openWebTransport?: SSConnectorOpenWebTransport;
  openTimeoutMs?: number;
  closeGraceMs?: number;
}

export interface SSConnectorCorePort {
  postMessage(message: SSConnectorNotification): void;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type WithoutProtocol<T> = T extends unknown ? Omit<T, "protocol"> : never;

/**
 * One Dedicated Worker owns one physical connection. All mutable queue state is
 * confined to this JS event-loop owner; async transport results report back to
 * it rather than introducing another reconnect or business-protocol owner.
 */
export class SSConnectorCore {
  private readonly port: SSConnectorCorePort;
  private readonly environment: SSConnectorCoreEnvironment;
  private readonly now: () => number;
  private readonly openTimeoutMs: number;
  private readonly closeGraceMs: number;

  private connectionId: string | null = null;
  private state: "idle" | "connecting" | "open" | "closing" | "closed" =
    "idle";
  private connection: SSConnectorPhysicalConnection | null = null;
  private queue: PendingSubmission[] = [];
  private inFlight: PendingSubmission | null = null;
  private pumping = false;
  private closeTimer: ReturnType<typeof setTimeout> | null = null;
  private openAbort: AbortController | null = null;
  private readonly seenCommandIds = new Set<string>();

  constructor(
    port: SSConnectorCorePort,
    environment: SSConnectorCoreEnvironment = {},
  ) {
    this.port = port;
    this.environment = environment;
    this.now = environment.now ?? Date.now;
    this.openTimeoutMs =
      environment.openTimeoutMs ?? SS_CONNECTOR_OPEN_TIMEOUT_MS;
    this.closeGraceMs =
      environment.closeGraceMs ?? SS_CONNECTOR_CLOSE_GRACE_MS;
  }

  receive(value: unknown): void {
    if (!isSSConnectorMessage(value)) return;
    if (this.connectionId === null && value.op !== "connect") {
      // Preserve correlatable NACK/close behavior even if a caller submits
      // before its connect message. Normal WorkerClient uses connect first.
      this.connectionId = value.connectionId;
    }
    if (this.connectionId !== null && value.connectionId !== this.connectionId) {
      return;
    }
    switch (value.op) {
      case "connect":
        this.connect(value);
        return;
      case "send":
        this.submit(value);
        return;
      case "close":
        this.requestClose();
        return;
    }
  }

  private connect(message: SSConnectorConnectMessage): void {
    if (this.state !== "idle") {
      this.post({
        op: "openError",
        connectionId: message.connectionId,
        message: "a Worker cannot connect twice",
      });
      return;
    }
    this.connectionId = message.connectionId;
    this.state = "connecting";
    void this.open(message);
  }

  private async open(message: SSConnectorConnectMessage): Promise<void> {
    const options = message.options ?? {};
    let urls;
    try {
      urls = resolveSSConnectorURLs(
        message.url,
        options,
        this.environment.location ?? globalThis.location,
        this.environment.secureContext ?? globalThis.isSecureContext === true,
        this.environment.openWebTransport !== undefined,
      );
    } catch (error) {
      this.openFailed(error);
      return;
    }

    const makeHandlers = () => {
      let active = true;
      const handlers: SSConnectorPhysicalHandlers = {
        onFrame: (frame) => {
          if (
            active &&
            (this.state === "connecting" || this.state === "open") &&
            this.connectionId === message.connectionId
          ) {
            this.post({
              op: "frame",
              connectionId: message.connectionId,
              frame,
            });
          }
        },
        onClose: (closeMessage) => {
          if (active) this.physicalClosed(closeMessage);
        },
      };
      return {
        handlers,
        abandon() {
          active = false;
        },
      };
    };

    let connection: SSConnectorPhysicalConnection | null = null;
    if (urls.webTransport !== undefined && urls.ticket !== undefined) {
      const openWT = this.environment.openWebTransport;
      if (openWT !== undefined) {
        const attempt = makeHandlers();
        try {
          connection = await this.boundedOpen(
            (signal) =>
              openWT(
                urls.webTransport!,
                urls.ticket!,
                options,
                attempt.handlers,
                signal,
              ),
          );
        } catch (error) {
          attempt.abandon();
          if (this.state === "closed") return;
          console.warn(
            "SS connector: WebTransport failed; falling back to WebSocket",
            error,
          );
        }
      }
    }
    if (connection === null && this.state === "connecting") {
      const openWS = this.environment.openWebSocket ?? openSSWebSocket;
      const attempt = makeHandlers();
      try {
        connection = await this.boundedOpen(
          (signal) => openWS(urls.webSocket, attempt.handlers, signal),
        );
      } catch (error) {
        attempt.abandon();
        this.openFailed(error);
        return;
      }
    }
    if (connection === null) {
      if (this.state === "closing") this.finishClose("closed during connect");
      return;
    }
    if (this.state === "closed") {
      connection.close();
      return;
    }
    this.connection = connection;
    if (this.state === "connecting") {
      this.state = "open";
      this.post({
        op: "open",
        connectionId: message.connectionId,
        transport: connection.transport,
      });
    }
    // A close requested while connecting lets already accepted writes finish
    // briefly, but never opens a second fallback connection.
    void this.pump();
  }

  private async boundedOpen(
    open: (signal: AbortSignal) => Promise<SSConnectorPhysicalConnection>,
  ): Promise<SSConnectorPhysicalConnection> {
    const controller = new AbortController();
    this.openAbort = controller;
    // Preserve WebSocket's existing synchronous constructor timing. An async
    // function converts an opener's synchronous throw into its returned reject.
    let operation: Promise<SSConnectorPhysicalConnection>;
    try {
      operation = open(controller.signal);
    } catch (error) {
      if (this.openAbort === controller) this.openAbort = null;
      throw error;
    }
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A late connection after timeout is still physically closed; otherwise a
    // timed-out WT attempt could leak into an unexpected parallel connection.
    void operation.then(
      (late) => {
        if (timedOut) late.close();
      },
      () => {},
    );
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(
        () => {
          timedOut = true;
          controller.abort();
          reject(new Error("physical connection open timed out"));
        },
        this.openTimeoutMs,
      );
    });
    try {
      return await Promise.race([operation, timeout]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (this.openAbort === controller) this.openAbort = null;
    }
  }

  private submit(message: SSConnectorSendMessage): void {
    const commandId = message.commandId;
    if (typeof commandId !== "string" || commandId.length === 0) {
      // A valid client never uses an empty id. It is the explicit correlation
      // sentinel for malformed submissions whose claimed id cannot be used.
      this.nack(
        typeof commandId === "string" ? commandId : "",
        "invalid",
        "command id must be a non-empty string",
        true,
      );
      return;
    }
    if (
      typeof message.frame !== "string" ||
      !Number.isFinite(message.expiresAt)
    ) {
      this.nack(commandId, "invalid", "invalid send submission", true);
      return;
    }
    if (this.seenCommandIds.has(commandId)) {
      this.nack(commandId, "duplicate", "duplicate command id", true);
      return;
    }
    if (this.state === "closing" || this.state === "closed") {
      this.nack(commandId, "closed", "the signalling connector is closed", false);
      return;
    }
    if (this.queue.length >= SS_CONNECTOR_QUEUE_LIMIT) {
      this.nack(commandId, "queue-full", "signalling send queue is full", true);
      return;
    }
    const remaining = message.expiresAt - this.now();
    if (remaining <= 0) {
      this.nack(commandId, "expired", "submission expired before queueing", true);
      return;
    }
    const entry: PendingSubmission = {
      commandId,
      frame: message.frame,
      expiresAt: message.expiresAt,
      settled: false,
      timer: setTimeout(() => this.expire(commandId), remaining),
    };
    this.queue.push(entry);
    this.seenCommandIds.add(commandId);
    // Duplicate detection is bounded; command ids are generated per attempt.
    if (this.seenCommandIds.size > 256) {
      const oldest = this.seenCommandIds.values().next().value;
      if (oldest !== undefined) this.seenCommandIds.delete(oldest);
    }
    void this.pump();
  }

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (this.queue.length > 0) {
        const entry = this.queue[0];
        if (entry.settled) {
          this.queue.shift();
          continue;
        }
        if (this.now() >= entry.expiresAt) {
          this.expire(entry.commandId);
          continue;
        }
        if (
          this.connection === null ||
          (this.state !== "open" && this.state !== "closing")
        ) {
          return;
        }
        this.inFlight = entry;
        const connection = this.connection;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("transport write timed out")),
            Math.max(0, entry.expiresAt - this.now()),
          );
        });
        try {
          await Promise.race([
            Promise.resolve(connection.send(entry.frame)),
            timeout,
          ]);
        } catch (error) {
          if (!entry.settled) {
            const expired = this.now() >= entry.expiresAt;
            const invalid = error instanceof SSConnectorInvalidFrameError;
            this.settleNACK(
              entry,
              expired ? "expired" : invalid ? "invalid" : "write-failed",
              expired
                ? "submission expired before transport write"
                : invalid
                  ? errorMessage(error)
                  : `transport write failed: ${errorMessage(error)}`,
              expired || invalid,
            );
            if (!invalid) {
              // Do not let later events overtake an ambiguous/failed head write.
              this.physicalClosed(
                expired ? "submission expired while writing" : errorMessage(error),
              );
            }
          }
        } finally {
          if (timer !== undefined) clearTimeout(timer);
          if (this.inFlight === entry) this.inFlight = null;
        }
        if (entry.settled) continue;
        this.queue.shift();
        this.settled(entry);
        this.post({
          op: "ack",
          connectionId: this.connectionId!,
          commandId: entry.commandId,
          transport: connection.transport,
        });
      }
    } finally {
      this.pumping = false;
      if (this.state === "closing" && this.queue.length === 0) {
        this.finishClose("client closed");
      }
    }
  }

  private expire(commandId: string): void {
    const entry = this.queue.find((candidate) => candidate.commandId === commandId);
    if (entry === undefined || entry.settled) return;
    this.settleNACK(
      entry,
      "expired",
      "submission expired before transport write",
      true,
    );
    if (this.inFlight === entry) {
      this.physicalClosed("submission expired while writing");
      return;
    }
    void this.pump();
  }

  private settleNACK(
    entry: PendingSubmission,
    code: SSConnectorNACKCode,
    message: string,
    permanent: boolean,
  ): void {
    if (entry.settled) return;
    this.settled(entry);
    this.queue = this.queue.filter((candidate) => candidate !== entry);
    this.nack(entry.commandId, code, message, permanent);
  }

  private settled(entry: PendingSubmission): void {
    entry.settled = true;
    clearTimeout(entry.timer);
  }

  private nack(
    commandId: string,
    code: SSConnectorNACKCode,
    message: string,
    permanent: boolean,
  ): void {
    if (this.connectionId === null) return;
    this.post({
      op: "nack",
      connectionId: this.connectionId,
      commandId,
      code,
      message,
      permanent,
    });
  }

  private failAll(code: SSConnectorNACKCode, message: string): void {
    const pending = this.queue;
    this.queue = [];
    for (const entry of pending) {
      if (!entry.settled) {
        this.settled(entry);
        this.nack(entry.commandId, code, message, false);
      }
    }
  }

  private requestClose(): void {
    if (this.state === "closed" || this.state === "closing") return;
    this.state = "closing";
    this.openAbort?.abort();
    if (this.queue.length === 0) {
      this.finishClose("client closed");
      return;
    }
    this.closeTimer = setTimeout(() => {
      this.failAll("closed", "close grace expired");
      this.finishClose("close grace expired");
    }, this.closeGraceMs);
    void this.pump();
  }

  private openFailed(error: unknown): void {
    if (this.connectionId === null || this.state === "closed") return;
    const message = errorMessage(error);
    this.state = "closed";
    this.connection?.close();
    this.connection = null;
    this.failAll("connecting-failed", message);
    this.post({
      op: "openError",
      connectionId: this.connectionId,
      message,
    });
  }

  private physicalClosed(message: string): void {
    if (this.connectionId === null || this.state === "closed") return;
    if (this.closeTimer !== null) clearTimeout(this.closeTimer);
    this.closeTimer = null;
    this.openAbort?.abort();
    this.openAbort = null;
    this.state = "closed";
    this.connection?.close();
    this.connection = null;
    this.failAll("closed", message);
    this.post({
      op: "close",
      connectionId: this.connectionId,
      message,
    });
  }

  private finishClose(message: string): void {
    if (this.connectionId === null || this.state === "closed") return;
    if (this.closeTimer !== null) clearTimeout(this.closeTimer);
    this.closeTimer = null;
    this.openAbort?.abort();
    this.openAbort = null;
    this.state = "closed";
    this.connection?.close();
    this.connection = null;
    this.failAll("closed", message);
    this.post({
      op: "close",
      connectionId: this.connectionId,
      message,
    });
  }

  private post(message: WithoutProtocol<SSConnectorNotification>): void {
    this.port.postMessage({
      ...message,
      protocol: SS_CONNECTOR_PROTOCOL,
    } as SSConnectorNotification);
  }
}
