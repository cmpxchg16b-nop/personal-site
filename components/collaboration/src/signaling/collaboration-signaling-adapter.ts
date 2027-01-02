import type { CollaborationConfig } from "../config";
import type {
  CollaborationActorNotification,
  CollaborationActorRequest,
  CollaborationOutput,
} from "../control/collaboration-actor";
import {
  COLLABORATION_CHANNEL_ID,
  COLLABORATION_SERVICE_SUBSCRIBER_ID,
} from "../identity";
import {
  parseCollaborationOpaque,
  stringifyCollaborationEnvelope,
} from "../protocol";
import {
  SignalingConnection,
  sameEPAddr,
  signalingDebug,
  type SignalingEvent,
  type SignalingWebSocketFactory,
} from "./connection";

export type {
  CollaborationActorNotification,
  CollaborationActorRequest,
  CollaborationOutput,
};

export interface CollaborationControlPlane {
  readonly handleNotification: (
    input: CollaborationActorNotification,
  ) => CollaborationOutput[];
  readonly handleRequest: (
    input: CollaborationActorRequest,
  ) => CollaborationOutput[];
  readonly sweepTimeouts: () => CollaborationOutput[];
  readonly syncParticipants: () => CollaborationOutput[];
}

export interface CollaborationSignalingAdapterOptions {
  readonly webSocketFactory?: SignalingWebSocketFactory;
  readonly randomUUID?: () => string;
}

/** Nest-independent lifecycle adapter; a module can call start/close directly. */
export class CollaborationSignalingAdapter {
  private readonly config: CollaborationConfig;
  private readonly control: CollaborationControlPlane;
  private readonly options: CollaborationSignalingAdapterOptions;
  private connection: SignalingConnection | null = null;
  private connecting = false;
  private started = false;
  private closed = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private sweepTimer: ReturnType<typeof setInterval> | null = null;
  private participantSyncTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    config: CollaborationConfig,
    control: CollaborationControlPlane,
    options: CollaborationSignalingAdapterOptions = {},
  ) {
    this.config = config;
    this.control = control;
    this.options = options;
  }

  /** Starts reconnect and actor timers without waiting for network readiness. */
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.sweepTimer = setInterval(() => {
      this.runControl(() => this.control.sweepTimeouts());
    }, this.config.sweepIntervalMs);
    this.participantSyncTimer = setInterval(() => {
      this.runControl(() => this.control.syncParticipants());
    }, this.config.participantSyncIntervalMs);
    this.openConnection();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.started = false;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    if (this.participantSyncTimer !== null) {
      clearInterval(this.participantSyncTimer);
      this.participantSyncTimer = null;
    }
    this.connection?.close();
    this.connection = null;
    this.connecting = false;
  }

  private openConnection(): void {
    if (
      !this.started ||
      this.closed ||
      this.connecting ||
      this.connection !== null
    ) {
      return;
    }
    this.connecting = true;
    const connection = new SignalingConnection({
      url: this.config.ssUrl,
      headers: { Authorization: `Bearer ${this.config.jwt}` },
      subscriberId: COLLABORATION_SERVICE_SUBSCRIBER_ID,
      expectedSubscriberId: COLLABORATION_SERVICE_SUBSCRIBER_ID,
      channelId: COLLABORATION_CHANNEL_ID,
      registerReplyTimeoutMs: this.config.registerReplyTimeoutMs,
      keepAliveIntervalMs: this.config.keepAliveIntervalMs,
      ...(this.options.webSocketFactory !== undefined
        ? { webSocketFactory: this.options.webSocketFactory }
        : {}),
      ...(this.options.randomUUID !== undefined
        ? { randomUUID: this.options.randomUUID }
        : {}),
      onEvent: (event) => this.handleEvent(connection, event),
      onDisconnect: (error) => this.handleDisconnect(connection, error),
    });
    this.connection = connection;
    void connection
      .connect()
      .then(() => {
        this.connecting = false;
        if (this.closed || this.connection !== connection) {
          connection.close();
          this.scheduleReconnect();
          return;
        }
        signalingDebug("service registered", {
          subscriberId: connection.subscriberId,
        });
      })
      .catch((error: unknown) => {
        signalingDebug("service connect failed", { error: String(error) });
        if (this.connection === connection) this.connection = null;
        connection.close();
        this.connecting = false;
        this.scheduleReconnect();
      });
  }

  private handleDisconnect(
    connection: SignalingConnection,
    error: Error,
  ): void {
    signalingDebug("service disconnected", { error: error.message });
    if (this.connection !== connection) return;
    this.connection = null;
    if (!this.connecting) this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (
      !this.started ||
      this.closed ||
      this.connecting ||
      this.reconnectTimer !== null
    ) {
      return;
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openConnection();
    }, this.config.reconnectIntervalMs);
  }

  private handleEvent(
    connection: SignalingConnection,
    event: SignalingEvent,
  ): void {
    if (this.connection !== connection || !connection.registered) return;
    const c2c = event.c2CEv;
    if (c2c !== undefined) {
      signalingDebug("inbound control", {
        fromUserId: c2c.fromUserId,
        fromSubscriber: c2c.fromSubscriber,
        toSubscriber: c2c.toSubscriber,
        channelId: c2c.channelId,
      });
    }
    if (
      c2c === undefined ||
      c2c.channelId !== COLLABORATION_CHANNEL_ID ||
      c2c.toSubscriber !== connection.subscriberId ||
      c2c.fromUserId === "" ||
      c2c.fromSubscriber === ""
    ) {
      return;
    }
    const directSource =
      event.from.userId === c2c.fromUserId && Boolean(event.from.userSessionId);
    if (!sameEPAddr(event.from, connection.provider) && !directSource) return;
    if (typeof c2c.opaque !== "string" || c2c.opaque === "") return;
    let envelope;
    try {
      envelope = parseCollaborationOpaque(c2c.opaque);
    } catch {
      return;
    }
    if ("request" in envelope) {
      this.runControl(() =>
        this.control.handleRequest({
          fromUserId: c2c.fromUserId,
          fromSubscriber: c2c.fromSubscriber,
          envelope,
        }),
      );
    } else if ("notification" in envelope) {
      this.runControl(() =>
        this.control.handleNotification({
          fromUserId: c2c.fromUserId,
          fromSubscriber: c2c.fromSubscriber,
          envelope,
        }),
      );
    }
  }

  private runControl(operation: () => CollaborationOutput[]): void {
    let outputs: CollaborationOutput[];
    try {
      outputs = operation();
    } catch (error) {
      signalingDebug("control failed", { error: String(error) });
      return;
    }
    signalingDebug("control outputs", { count: outputs.length });
    this.emit(outputs);
  }

  private emit(outputs: readonly CollaborationOutput[]): void {
    const connection = this.connection;
    if (connection === null || !connection.registered) return;
    for (const output of outputs) {
      if (
        output.toSubscriber === "" ||
        output.envelope.endpointId !== output.endpointId ||
        (!("response" in output.envelope) && !("event" in output.envelope))
      ) {
        continue;
      }
      let opaque: string;
      try {
        opaque = stringifyCollaborationEnvelope(output.envelope);
      } catch (error) {
        signalingDebug("emit encode failed", { error: String(error) });
        continue;
      }
      signalingDebug("emit", {
        toSubscriber: output.toSubscriber,
        endpointId: output.endpointId,
      });
      void connection
        .sendOpaque(output.toSubscriber, opaque)
        .catch((error: unknown) => {
          signalingDebug("emit failed", { error: String(error) });
        });
    }
  }
}
