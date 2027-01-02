import { randomUUID as nodeRandomUUID } from "node:crypto";

import {
  COLLABORATION_CHANNEL_ID,
  COLLABORATION_SERVICE_SUBSCRIBER_ID,
  COLLABORATION_SERVICE_USER_ID,
} from "../identity";
import {
  collaborationNotificationEnvelopeSchema,
  collaborationRequestEnvelopeSchema,
  parseCollaborationOpaque,
  type CollaborationErrorCode,
  type CollaborationEvent,
  type CollaborationOperation,
  type CollaborationRequest,
  type CollaborationResult,
} from "../protocol";
import {
  SignalingConnection,
  sameEPAddr,
  type SignalingEvent,
  type SignalingWebSocketFactory,
} from "../signaling/connection";

export type CollaborationClientErrorCode =
  | CollaborationErrorCode
  | "TIMEOUT"
  | "NOT_CONNECTED"
  | "CONNECTION_CLOSED"
  | "CONNECTION_FAILED";

export class CollaborationError extends Error {
  constructor(
    readonly code: CollaborationClientErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "CollaborationError";
  }
}

export interface CollaborationClientOptions {
  readonly ssUrl: string;
  readonly cookie?: string;
  readonly jwt?: string;
  readonly endpointId?: string;
  readonly requestTimeoutMs?: number;
  readonly registerReplyTimeoutMs?: number;
  readonly keepAliveIntervalMs?: number;
  readonly webSocketFactory?: SignalingWebSocketFactory;
  readonly randomUUID?: () => string;
}

export interface CollaborationChatHistoryOptions {
  readonly cursor?: string;
  readonly limit?: number;
}

interface PendingRequest {
  readonly op: CollaborationOperation;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: CollaborationError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface EventWaiter {
  readonly type: CollaborationEvent["type"];
  readonly predicate: (event: CollaborationEvent) => boolean;
  readonly resolve: (event: CollaborationEvent) => void;
  readonly reject: (error: CollaborationError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

type EventOf<Type extends CollaborationEvent["type"]> = Extract<
  CollaborationEvent,
  { type: Type }
>;

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const DEFAULT_KEEP_ALIVE_INTERVAL_MS = 5_000;
const MAX_HEARTBEAT_IN_FLIGHT = 2;

/** A headless collaboration endpoint. One instance deliberately has no reconnect loop. */
export class CollaborationClient {
  readonly endpointId: string;

  private readonly options: CollaborationClientOptions;
  private readonly requestTimeoutMs: number;
  private readonly registerReplyTimeoutMs: number;
  private readonly keepAliveIntervalMs: number;
  private readonly randomUUID: () => string;
  private readonly headers: Record<string, string>;
  private connection: SignalingConnection | null = null;
  private connectPromise: Promise<void> | null = null;
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private readonly eventWaiters = new Set<EventWaiter>();
  private eventBacklog: CollaborationEvent[] = [];
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private currentRoomId: string | null = null;
  private heartbeatRoomId: string | null = null;
  private heartbeatIntervalMs: number | null = null;
  private heartbeatInFlight = 0;
  private heartbeatGeneration = 0;

  constructor(options: CollaborationClientOptions) {
    if (options.ssUrl.trim() === "") {
      throw new CollaborationError("INVALID_REQUEST", "ssUrl is required");
    }
    const cookie = options.cookie?.trim() ?? "";
    const jwt = options.jwt?.trim() ?? "";
    if (cookie === "" && jwt === "") {
      throw new CollaborationError(
        "INVALID_REQUEST",
        "cookie or jwt is required",
      );
    }
    this.options = options;
    this.randomUUID = options.randomUUID ?? nodeRandomUUID;
    this.endpointId = options.endpointId ?? this.randomUUID();
    this.requestTimeoutMs = this.positiveMilliseconds(
      options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      "requestTimeoutMs",
    );
    this.registerReplyTimeoutMs = this.positiveMilliseconds(
      options.registerReplyTimeoutMs ?? this.requestTimeoutMs,
      "registerReplyTimeoutMs",
    );
    this.keepAliveIntervalMs = this.positiveMilliseconds(
      options.keepAliveIntervalMs ?? DEFAULT_KEEP_ALIVE_INTERVAL_MS,
      "keepAliveIntervalMs",
    );
    this.headers =
      cookie !== "" ? { Cookie: cookie } : { Authorization: `Bearer ${jwt}` };
  }

  get connected(): boolean {
    return this.connection?.registered ?? false;
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    if (this.connectPromise !== null) return this.connectPromise;
    const connection = new SignalingConnection({
      url: this.options.ssUrl,
      headers: this.headers,
      subscriberId: "",
      channelId: COLLABORATION_CHANNEL_ID,
      registerReplyTimeoutMs: this.registerReplyTimeoutMs,
      keepAliveIntervalMs: this.keepAliveIntervalMs,
      ...(this.options.webSocketFactory !== undefined
        ? { webSocketFactory: this.options.webSocketFactory }
        : {}),
      randomUUID: this.randomUUID,
      onEvent: (event) => this.handleEvent(connection, event),
      onDisconnect: (error) => this.handleDisconnect(connection, error),
    });
    this.connection = connection;
    const attempt = connection.connect().then(() => undefined);
    this.connectPromise = attempt;
    try {
      await attempt;
    } catch (error) {
      connection.close();
      throw new CollaborationError(
        "CONNECTION_FAILED",
        "Could not connect and register the collaboration endpoint",
        { cause: error },
      );
    } finally {
      if (this.connectPromise === attempt) this.connectPromise = null;
    }
  }

  createRoom(): Promise<CollaborationResult<"room.create">> {
    return this.request("room.create", {});
  }

  endRoom(roomId: string): Promise<CollaborationResult<"room.end">> {
    return this.request("room.end", { roomId });
  }

  async joinRoom(
    roomId: string,
    displayName?: string,
  ): Promise<CollaborationResult<"room.join">> {
    const result = await this.request("room.join", {
      roomId,
      ...(displayName !== undefined ? { displayName } : {}),
    });
    this.currentRoomId = roomId;
    this.heartbeatIntervalMs = result.heartbeatIntervalMs;
    this.startHeartbeat(roomId, result.heartbeatIntervalMs);
    return result;
  }

  listParticipants(
    roomId: string,
  ): Promise<CollaborationResult<"room.participants.list">> {
    return this.request("room.participants.list", { roomId });
  }

  heartbeat(
    roomId: string,
  ): Promise<CollaborationResult<"participant.heartbeat">> {
    return this.request("participant.heartbeat", { roomId });
  }

  sendChat(
    roomId: string,
    text: string,
    mimeType = "text/plain",
  ): Promise<CollaborationResult<"chat.send">> {
    return this.request("chat.send", { roomId, text, mimeType });
  }

  listChatHistory(
    roomId: string,
    options: CollaborationChatHistoryOptions = {},
  ): Promise<CollaborationResult<"room.chat.history.list">> {
    return this.request("room.chat.history.list", {
      roomId,
      ...(options.cursor !== undefined ? { cursor: options.cursor } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
  }

  async leaveRoom(roomId: string): Promise<void> {
    const connection = this.connection;
    if (connection === null || !connection.registered) {
      throw new CollaborationError(
        "NOT_CONNECTED",
        "collaboration endpoint is not connected",
      );
    }
    let envelope;
    try {
      envelope = collaborationNotificationEnvelopeSchema.parse({
        v: 1,
        endpointId: this.endpointId,
        notification: {
          id: this.randomUUID(),
          type: "room.leave",
          roomId,
        },
      });
    } catch (error) {
      throw new CollaborationError(
        "INVALID_REQUEST",
        "Invalid room.leave notification",
        { cause: error },
      );
    }
    if (this.currentRoomId === roomId) this.currentRoomId = null;
    if (this.heartbeatRoomId === roomId) this.stopHeartbeat();
    try {
      await connection.sendOpaque(
        COLLABORATION_SERVICE_SUBSCRIBER_ID,
        JSON.stringify(envelope),
      );
    } catch (error) {
      throw new CollaborationError(
        "CONNECTION_CLOSED",
        "Could not send room.leave notification",
        { cause: error },
      );
    }
  }

  startHeartbeat(roomId: string, intervalMs?: number): void {
    const interval = intervalMs ?? this.heartbeatIntervalMs;
    if (interval === null) {
      throw new CollaborationError(
        "INVALID_REQUEST",
        "heartbeat interval is unknown; join a room first",
      );
    }
    this.positiveMilliseconds(interval, "heartbeatIntervalMs");
    this.stopHeartbeat();
    this.heartbeatRoomId = roomId;
    this.heartbeatIntervalMs = interval;
    const generation = this.heartbeatGeneration;
    this.heartbeatTimer = setInterval(() => {
      // One lost response must not suppress the next heartbeat until the
      // server's removal deadline. A second slot still bounds consecutive
      // failures and their pending request timers.
      if (this.heartbeatInFlight >= MAX_HEARTBEAT_IN_FLIGHT) return;
      this.heartbeatInFlight += 1;
      void this.heartbeat(roomId)
        .catch((error: unknown) => {
          if (
            generation !== this.heartbeatGeneration ||
            !(error instanceof CollaborationError)
          ) {
            return;
          }
          if (
            error.code === "NOT_IN_ROOM" ||
            error.code === "ROOM_NOT_FOUND" ||
            error.code === "NOT_CONNECTED" ||
            error.code === "CONNECTION_CLOSED"
          ) {
            this.stopHeartbeat();
          }
        })
        .finally(() => {
          if (generation === this.heartbeatGeneration) {
            this.heartbeatInFlight -= 1;
          }
        });
    }, interval);
  }

  stopHeartbeat(): void {
    this.heartbeatGeneration += 1;
    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.heartbeatRoomId = null;
    this.heartbeatInFlight = 0;
  }

  async waitForEvent<Type extends CollaborationEvent["type"]>(
    type: Type,
    predicate: (event: EventOf<Type>) => boolean = () => true,
    timeoutMs = this.requestTimeoutMs,
  ): Promise<EventOf<Type>> {
    this.positiveMilliseconds(timeoutMs, "timeoutMs");
    const matches = (event: CollaborationEvent): boolean =>
      event.type === type && predicate(event as EventOf<Type>);
    for (let index = 0; index < this.eventBacklog.length; index += 1) {
      const event = this.eventBacklog[index];
      if (event === undefined) continue;
      let matched: boolean;
      try {
        matched = matches(event);
      } catch (error) {
        throw new CollaborationError(
          "INVALID_REQUEST",
          "event predicate failed",
          { cause: error },
        );
      }
      if (matched) {
        this.eventBacklog.splice(index, 1);
        return event as EventOf<Type>;
      }
    }
    if (this.connection === null) {
      throw new CollaborationError(
        "NOT_CONNECTED",
        "collaboration endpoint is not connected",
      );
    }
    return new Promise<EventOf<Type>>((resolve, reject) => {
      const waiter: EventWaiter = {
        type,
        predicate: matches,
        resolve: (event) => resolve(event as EventOf<Type>),
        reject,
        timer: setTimeout(() => {
          this.eventWaiters.delete(waiter);
          reject(
            new CollaborationError(
              "TIMEOUT",
              `Timed out waiting for collaboration event ${type}`,
            ),
          );
        }, timeoutMs),
      };
      this.eventWaiters.add(waiter);
    });
  }

  async close(): Promise<void> {
    const connection = this.connection;
    const roomId = this.currentRoomId;
    if (connection !== null && connection.registered && roomId !== null) {
      try {
        await this.leaveRoom(roomId);
      } catch {
        // Closing is best-effort: the server still has heartbeat timeout cleanup.
      }
    }
    if (this.connection === connection) this.connection = null;
    connection?.close();
    this.currentRoomId = null;
    this.stopHeartbeat();
    this.eventBacklog = [];
    const error = new CollaborationError(
      "CONNECTION_CLOSED",
      "collaboration endpoint closed",
    );
    this.rejectPending(error);
  }

  private async request<Op extends CollaborationOperation>(
    op: Op,
    input: Omit<Extract<CollaborationRequest, { op: Op }>, "id" | "op">,
  ): Promise<CollaborationResult<Op>> {
    const connection = this.connection;
    if (connection === null || !connection.registered) {
      throw new CollaborationError(
        "NOT_CONNECTED",
        "collaboration endpoint is not connected",
      );
    }
    const id = this.randomUUID();
    let envelope;
    try {
      envelope = collaborationRequestEnvelopeSchema.parse({
        v: 1,
        endpointId: this.endpointId,
        request: { ...input, id, op },
      });
    } catch (error) {
      throw new CollaborationError("INVALID_REQUEST", `Invalid ${op} request`, {
        cause: error,
      });
    }
    const opaque = JSON.stringify(envelope);
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(id);
        reject(
          new CollaborationError(
            "TIMEOUT",
            `Collaboration request ${op} timed out`,
          ),
        );
      }, this.requestTimeoutMs);
      this.pendingRequests.set(id, {
        op,
        resolve,
        reject,
        timer,
      });
      void connection
        .sendOpaque(COLLABORATION_SERVICE_SUBSCRIBER_ID, opaque)
        .catch((error: unknown) => {
          const pending = this.takePending(id);
          if (pending === undefined) return;
          pending.reject(
            new CollaborationError(
              "CONNECTION_CLOSED",
              `Could not send collaboration request ${op}`,
              { cause: error },
            ),
          );
        });
    }) as Promise<CollaborationResult<Op>>;
  }

  private handleEvent(
    connection: SignalingConnection,
    event: SignalingEvent,
  ): void {
    if (this.connection !== connection || !connection.registered) return;
    const c2c = event.c2CEv;
    if (
      c2c === undefined ||
      c2c.channelId !== COLLABORATION_CHANNEL_ID ||
      c2c.fromSubscriber !== COLLABORATION_SERVICE_SUBSCRIBER_ID ||
      c2c.fromUserId !== COLLABORATION_SERVICE_USER_ID ||
      c2c.toSubscriber !== connection.subscriberId
    ) {
      return;
    }
    const directSource =
      event.from.userId === COLLABORATION_SERVICE_USER_ID &&
      Boolean(event.from.userSessionId);
    if (!sameEPAddr(event.from, connection.provider) && !directSource) return;
    if (typeof c2c.opaque !== "string" || c2c.opaque === "") return;
    let parsed;
    try {
      parsed = parseCollaborationOpaque(c2c.opaque);
    } catch {
      return;
    }
    if (parsed.endpointId !== this.endpointId) return;
    if ("response" in parsed) {
      const response = parsed.response;
      const pending = this.pendingRequests.get(response.id);
      if (pending === undefined || pending.op !== response.op) return;
      this.takePending(response.id);
      if (response.ok) pending.resolve(response.result);
      else {
        pending.reject(
          new CollaborationError(response.error.code, response.error.message),
        );
      }
      return;
    }
    if (!("event" in parsed)) return;
    const collaborationEvent = parsed.event;
    if (collaborationEvent.type === "room.ended") {
      if (collaborationEvent.roomId === this.currentRoomId) {
        this.currentRoomId = null;
      }
      if (collaborationEvent.roomId === this.heartbeatRoomId) {
        this.stopHeartbeat();
      }
    }
    for (const waiter of [...this.eventWaiters]) {
      if (waiter.type !== collaborationEvent.type) continue;
      let matched: boolean;
      try {
        matched = waiter.predicate(collaborationEvent);
      } catch {
        clearTimeout(waiter.timer);
        this.eventWaiters.delete(waiter);
        waiter.reject(
          new CollaborationError("INVALID_REQUEST", "event predicate failed"),
        );
        continue;
      }
      if (!matched) continue;
      clearTimeout(waiter.timer);
      this.eventWaiters.delete(waiter);
      waiter.resolve(collaborationEvent);
      return;
    }
    this.eventBacklog.push(collaborationEvent);
  }

  private handleDisconnect(
    connection: SignalingConnection,
    error: Error,
  ): void {
    if (this.connection !== connection) return;
    this.connection = null;
    this.stopHeartbeat();
    this.rejectPending(
      new CollaborationError(
        "CONNECTION_CLOSED",
        "collaboration signaling connection closed",
        { cause: error },
      ),
    );
  }

  private takePending(id: string): PendingRequest | undefined {
    const pending = this.pendingRequests.get(id);
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      this.pendingRequests.delete(id);
    }
    return pending;
  }

  private rejectPending(error: CollaborationError): void {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pendingRequests.clear();
    for (const waiter of this.eventWaiters) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.eventWaiters.clear();
  }

  private positiveMilliseconds(value: number, name: string): number {
    if (!Number.isSafeInteger(value) || value <= 0) {
      throw new CollaborationError(
        "INVALID_REQUEST",
        `${name} must be a positive integer`,
      );
    }
    return value;
  }
}
