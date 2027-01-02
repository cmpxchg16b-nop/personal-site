import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { DEFAULT_COLLABORATION_TIMINGS } from "../config";
import { COLLABORATION_PROTOCOL_VERSION } from "../identity";
import type {
  CollaborationChatMessage,
  CollaborationErrorCode,
  CollaborationEventEnvelope,
  CollaborationNotificationEnvelope,
  CollaborationOperation,
  CollaborationParticipant,
  CollaborationRequestEnvelope,
  CollaborationResponseEnvelope,
  CollaborationResult,
} from "../protocol";
import {
  DEFAULT_MAX_CHAT_MESSAGES_PER_ROOM,
  RoomChatStore,
  RoomChatStoreError,
} from "./room-chat-store";

export const MAX_DISPLAY_NAME_CODE_POINTS = 128;
export const MAX_CHAT_TEXT_BYTES = 65_536;
const DEFAULT_MAX_ROOMS = 1_024;

export interface CollaborationActorRequest {
  readonly fromUserId: string;
  readonly fromSubscriber: string;
  readonly envelope: CollaborationRequestEnvelope;
}

export interface CollaborationActorNotification {
  readonly fromUserId: string;
  readonly fromSubscriber: string;
  readonly envelope: CollaborationNotificationEnvelope;
}

export interface CollaborationOutput {
  readonly toSubscriber: string;
  readonly endpointId: string;
  readonly envelope: CollaborationResponseEnvelope | CollaborationEventEnvelope;
}

export interface CollaborationActorOptions {
  readonly heartbeatTimeoutMs?: number;
  readonly sweepIntervalMs?: number;
  readonly participantSyncIntervalMs?: number;
  readonly maxRooms?: number;
  readonly maxChatMessagesPerRoom?: number;
  readonly now?: () => number;
  readonly monotonicNow?: () => number;
  readonly randomUUID?: () => string;
}

interface ParticipantState {
  readonly participantId: string;
  readonly userId: string;
  displayName: string;
  readonly joinedAtMs: number;
  lastHeartbeatAtMs: number;
  lastHeartbeatMonotonicMs: number;
  toSubscriber: string;
}

interface RoomState {
  readonly roomId: string;
  readonly ownerUserId: string;
  revision: number;
  readonly participants: Map<string, ParticipantState>;
  readonly chatStore: RoomChatStore;
}

type ParticipantEventReason = "join" | "leave" | "timeout" | "periodic";

interface AuthenticatedInput {
  readonly fromUserId: string;
  readonly fromSubscriber: string;
  readonly envelope: { readonly endpointId: string };
}

class ActorFailure extends Error {
  constructor(
    readonly code: CollaborationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ActorFailure";
  }
}

function positiveMilliseconds(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      `${name} must be a positive integer number of milliseconds`,
    );
  }
  return value;
}

/**
 * The sole owner of room and membership state. Public operations are fully
 * synchronous, so each state transition commits before another can begin.
 * Adapters consume returned output commands and perform all I/O afterwards.
 */
export class CollaborationActor {
  readonly heartbeatTimeoutMs: number;
  readonly heartbeatIntervalMs: number;
  readonly sweepIntervalMs: number;
  readonly participantSyncIntervalMs: number;
  readonly maxRooms: number;
  readonly maxChatMessagesPerRoom: number;

  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private readonly randomUUID: () => string;
  private readonly rooms = new Map<string, RoomState>();
  private readonly endpointRooms = new Map<string, string>();
  private readonly endpointUsers = new Map<string, string>();
  private readonly operationQueue: Array<() => void> = [];
  private draining = false;

  constructor(options: CollaborationActorOptions = {}) {
    this.heartbeatTimeoutMs = positiveMilliseconds(
      options.heartbeatTimeoutMs ??
        DEFAULT_COLLABORATION_TIMINGS.heartbeatTimeoutMs,
      "heartbeatTimeoutMs",
    );
    this.sweepIntervalMs = positiveMilliseconds(
      options.sweepIntervalMs ?? DEFAULT_COLLABORATION_TIMINGS.sweepIntervalMs,
      "sweepIntervalMs",
    );
    this.participantSyncIntervalMs = positiveMilliseconds(
      options.participantSyncIntervalMs ??
        DEFAULT_COLLABORATION_TIMINGS.participantSyncIntervalMs,
      "participantSyncIntervalMs",
    );
    this.maxRooms = positiveSafeInteger(
      options.maxRooms ?? DEFAULT_MAX_ROOMS,
      "maxRooms",
    );
    this.maxChatMessagesPerRoom = positiveSafeInteger(
      options.maxChatMessagesPerRoom ?? DEFAULT_MAX_CHAT_MESSAGES_PER_ROOM,
      "maxChatMessagesPerRoom",
    );
    this.heartbeatIntervalMs = Math.min(
      5_000,
      Math.max(1, Math.floor(this.heartbeatTimeoutMs / 3)),
    );
    this.now = options.now ?? Date.now;
    this.monotonicNow = options.monotonicNow ?? (() => performance.now());
    this.randomUUID = options.randomUUID ?? randomUUID;
  }

  handleNotification(
    input: CollaborationActorNotification,
  ): CollaborationOutput[] {
    return this.runSerial(() => {
      const outputs = this.sweepTimedOutParticipants();
      try {
        this.validateAuthenticatedInput(input);
        this.validateEndpointBinding(input);
        outputs.push(...this.leaveRoom(input));
      } catch (error) {
        if (!(error instanceof ActorFailure)) throw error;
      }
      return outputs;
    });
  }

  handleRequest(input: CollaborationActorRequest): CollaborationOutput[] {
    return this.runSerial(() => {
      const outputs = this.sweepTimedOutParticipants();
      try {
        this.validateAuthenticatedInput(input);
        this.validateEndpointBinding(input);
        outputs.push(...this.executeRequest(input));
      } catch (error) {
        const failure =
          error instanceof ActorFailure
            ? error
            : new ActorFailure("INTERNAL", "Internal collaboration error");
        outputs.push(this.failure(input, failure.code, failure.message));
      }
      return outputs;
    });
  }

  /** Called by the adapter at sweepIntervalMs. */
  sweepTimeouts(): CollaborationOutput[] {
    return this.runSerial(() => this.sweepTimedOutParticipants());
  }

  /** Called by the adapter at participantSyncIntervalMs. */
  syncParticipants(): CollaborationOutput[] {
    return this.runSerial(() => {
      const outputs = this.sweepTimedOutParticipants();
      for (const room of this.rooms.values()) {
        if (room.participants.size > 0) {
          outputs.push(...this.participantEvents(room, "periodic"));
        }
      }
      return outputs;
    });
  }

  private runSerial<T>(operation: () => T): T {
    if (this.draining) {
      throw new Error("CollaborationActor operations cannot be re-entered");
    }

    const completion: { value?: T; error?: unknown } = {};
    this.operationQueue.push(() => {
      try {
        completion.value = operation();
      } catch (error) {
        completion.error = error;
      }
    });

    this.draining = true;
    try {
      while (this.operationQueue.length > 0) {
        const next = this.operationQueue.shift();
        next?.();
      }
    } finally {
      this.operationQueue.length = 0;
      this.draining = false;
    }

    if ("error" in completion) throw completion.error;
    return completion.value as T;
  }

  private validateAuthenticatedInput(input: AuthenticatedInput): void {
    if (input.fromUserId.length === 0 || input.fromSubscriber.length === 0) {
      throw new ActorFailure(
        "INVALID_REQUEST",
        "Authenticated user and subscriber are required",
      );
    }
  }

  private validateEndpointBinding(input: AuthenticatedInput): void {
    const boundUserId = this.endpointUsers.get(input.envelope.endpointId);
    if (boundUserId !== undefined && boundUserId !== input.fromUserId) {
      throw new ActorFailure(
        "ENDPOINT_ID_CONFLICT",
        "Endpoint ID is already bound to another user",
      );
    }
  }

  private executeRequest(
    input: CollaborationActorRequest,
  ): CollaborationOutput[] {
    const { request } = input.envelope;
    switch (request.op) {
      case "room.create":
        return [this.createRoom(input)];
      case "room.end":
        return this.endRoom(input);
      case "room.join":
        return this.joinRoom(input);
      case "room.participants.list": {
        const room = this.requireRoom(request.roomId);
        return [
          this.success(input, request.op, {
            revision: room.revision,
            participants: this.participantSnapshot(room),
          }),
        ];
      }
      case "participant.heartbeat":
        return [this.heartbeat(input)];
      case "chat.send":
        return this.chat(input);
      case "room.chat.history.list":
        return [this.chatHistory(input)];
    }
  }

  private createRoom(input: CollaborationActorRequest): CollaborationOutput {
    if (this.rooms.size >= this.maxRooms) {
      throw new ActorFailure(
        "ROOM_LIMIT_REACHED",
        "Collaboration room limit has been reached",
      );
    }
    let roomId = this.randomUUID();
    while (this.rooms.has(roomId)) roomId = this.randomUUID();
    const createdAt = this.timestamp(this.now());
    this.rooms.set(roomId, {
      roomId,
      ownerUserId: input.fromUserId,
      revision: 0,
      participants: new Map(),
      chatStore: new RoomChatStore(roomId, {
        now: this.now,
        randomUUID: this.randomUUID,
        maxMessages: this.maxChatMessagesPerRoom,
      }),
    });
    return this.success(input, "room.create", { roomId, createdAt });
  }

  private endRoom(input: CollaborationActorRequest): CollaborationOutput[] {
    const { request } = input.envelope;
    if (request.op !== "room.end") {
      throw new ActorFailure("INTERNAL", "Invalid room.end dispatch");
    }
    const room = this.requireRoom(request.roomId);
    if (room.ownerUserId !== input.fromUserId) {
      throw new ActorFailure(
        "FORBIDDEN",
        "Only the room owner can end this room",
      );
    }

    const recipients = this.sortedParticipants(room);
    this.rooms.delete(room.roomId);
    for (const participant of recipients) {
      if (this.endpointRooms.get(participant.participantId) === room.roomId) {
        this.endpointRooms.delete(participant.participantId);
      }
    }
    room.chatStore.close();

    return [
      this.success(input, request.op, { roomId: room.roomId }),
      ...recipients.map((participant): CollaborationOutput => {
        const envelope: CollaborationEventEnvelope = {
          v: COLLABORATION_PROTOCOL_VERSION,
          endpointId: participant.participantId,
          event: {
            type: "room.ended",
            roomId: room.roomId,
            reason: "deleted",
          },
        };
        return {
          toSubscriber: participant.toSubscriber,
          endpointId: participant.participantId,
          envelope,
        };
      }),
    ];
  }

  private joinRoom(input: CollaborationActorRequest): CollaborationOutput[] {
    const { request } = input.envelope;
    if (request.op !== "room.join") {
      throw new ActorFailure("INTERNAL", "Invalid room.join dispatch");
    }
    const endpointId = input.envelope.endpointId;
    const currentRoomId = this.endpointRooms.get(endpointId);
    if (currentRoomId !== undefined && currentRoomId !== request.roomId) {
      throw new ActorFailure(
        "ALREADY_IN_ROOM",
        "Endpoint is already in another room",
      );
    }
    const room = this.requireRoom(request.roomId);
    const displayName = request.displayName ?? endpointId;
    if (Array.from(displayName).length > MAX_DISPLAY_NAME_CODE_POINTS) {
      throw new ActorFailure(
        "INVALID_REQUEST",
        "displayName must contain at most 128 Unicode code points",
      );
    }

    const wallNow = this.now();
    const monotonicNow = this.monotonicNow();
    let participant = room.participants.get(endpointId);
    if (participant === undefined) {
      participant = {
        participantId: endpointId,
        userId: input.fromUserId,
        displayName,
        joinedAtMs: wallNow,
        lastHeartbeatAtMs: wallNow,
        lastHeartbeatMonotonicMs: monotonicNow,
        toSubscriber: input.fromSubscriber,
      };
      room.participants.set(endpointId, participant);
      room.revision += 1;
    } else {
      if (participant.displayName !== displayName) {
        participant.displayName = displayName;
        room.revision += 1;
      }
      participant.lastHeartbeatAtMs = wallNow;
      participant.lastHeartbeatMonotonicMs = monotonicNow;
      participant.toSubscriber = input.fromSubscriber;
    }
    this.endpointRooms.set(endpointId, room.roomId);
    this.endpointUsers.set(endpointId, input.fromUserId);

    return [
      this.success(input, request.op, {
        participant: this.snapshotParticipant(participant),
        heartbeatIntervalMs: this.heartbeatIntervalMs,
        heartbeatTimeoutMs: this.heartbeatTimeoutMs,
      }),
      ...this.participantEvents(room, "join"),
    ];
  }

  private heartbeat(input: CollaborationActorRequest): CollaborationOutput {
    const { request } = input.envelope;
    if (request.op !== "participant.heartbeat") {
      throw new ActorFailure(
        "INTERNAL",
        "Invalid participant.heartbeat dispatch",
      );
    }
    const room = this.requireRoom(request.roomId);
    const participant = this.requireParticipant(
      room,
      input.envelope.endpointId,
    );
    participant.lastHeartbeatAtMs = this.now();
    participant.lastHeartbeatMonotonicMs = this.monotonicNow();
    participant.toSubscriber = input.fromSubscriber;
    return this.success(input, request.op, {
      serverTime: this.timestamp(participant.lastHeartbeatAtMs),
    });
  }

  private chat(input: CollaborationActorRequest): CollaborationOutput[] {
    const { request } = input.envelope;
    if (request.op !== "chat.send") {
      throw new ActorFailure("INTERNAL", "Invalid chat.send dispatch");
    }
    const room = this.requireRoom(request.roomId);
    const sender = this.requireParticipant(room, input.envelope.endpointId);
    if (request.mimeType !== "text/plain") {
      throw new ActorFailure(
        "UNSUPPORTED_MIME_TYPE",
        "Only text/plain chat is supported",
      );
    }
    const textBytes = Buffer.byteLength(request.text, "utf8");
    if (textBytes > MAX_CHAT_TEXT_BYTES) {
      throw new ActorFailure(
        "PAYLOAD_TOO_LARGE",
        "Chat text must contain at most 65536 UTF-8 bytes",
      );
    }
    if (textBytes === 0) {
      throw new ActorFailure("INVALID_REQUEST", "Chat text must not be empty");
    }

    let message: CollaborationChatMessage;
    try {
      message = room.chatStore.append({
        senderId: sender.participantId,
        content: { mimeType: "text/plain", text: request.text },
      });
    } catch (error) {
      if (error instanceof RoomChatStoreError) {
        throw new ActorFailure(error.code, error.message);
      }
      throw error;
    }
    sender.toSubscriber = input.fromSubscriber;
    const recipients = this.sortedParticipants(room);
    return [
      this.success(input, request.op, { message }),
      ...recipients.map((participant): CollaborationOutput => {
        const envelope: CollaborationEventEnvelope = {
          v: COLLABORATION_PROTOCOL_VERSION,
          endpointId: participant.participantId,
          event: {
            type: "chat.message",
            message,
          },
        };
        return {
          toSubscriber: participant.toSubscriber,
          endpointId: participant.participantId,
          envelope,
        };
      }),
    ];
  }

  private chatHistory(input: CollaborationActorRequest): CollaborationOutput {
    const { request } = input.envelope;
    if (request.op !== "room.chat.history.list") {
      throw new ActorFailure("INTERNAL", "Invalid chat history dispatch");
    }
    const room = this.requireRoom(request.roomId);
    this.requireParticipant(room, input.envelope.endpointId);
    try {
      const result = room.chatStore.query({
        ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
        ...(request.limit === undefined ? {} : { limit: request.limit }),
      });
      return this.success(input, request.op, result);
    } catch (error) {
      if (error instanceof RoomChatStoreError) {
        throw new ActorFailure(error.code, error.message);
      }
      throw error;
    }
  }

  private leaveRoom(
    input: CollaborationActorNotification,
  ): CollaborationOutput[] {
    const endpointId = input.envelope.endpointId;
    const room = this.rooms.get(input.envelope.notification.roomId);
    if (room === undefined) return [];
    const participant = room.participants.get(endpointId);
    if (
      participant === undefined ||
      this.endpointRooms.get(endpointId) !== room.roomId
    ) {
      return [];
    }

    const leavingParticippant = this.snapshotParticipant(participant);
    room.participants.delete(endpointId);
    this.endpointRooms.delete(endpointId);
    room.revision += 1;
    return this.participantEvents(room, "leave", leavingParticippant);
  }

  private requireRoom(roomId: string): RoomState {
    const room = this.rooms.get(roomId);
    if (room === undefined) {
      throw new ActorFailure("ROOM_NOT_FOUND", "Room does not exist");
    }
    return room;
  }

  private requireParticipant(
    room: RoomState,
    endpointId: string,
  ): ParticipantState {
    const participant = room.participants.get(endpointId);
    if (
      participant === undefined ||
      this.endpointRooms.get(endpointId) !== room.roomId
    ) {
      throw new ActorFailure(
        "NOT_IN_ROOM",
        "Endpoint is not a member of this room",
      );
    }
    return participant;
  }

  private sweepTimedOutParticipants(): CollaborationOutput[] {
    const monotonicNow = this.monotonicNow();
    const outputs: CollaborationOutput[] = [];
    for (const room of this.rooms.values()) {
      let removed = false;
      for (const participant of this.sortedParticipants(room)) {
        if (
          monotonicNow - participant.lastHeartbeatMonotonicMs >=
          this.heartbeatTimeoutMs
        ) {
          room.participants.delete(participant.participantId);
          if (
            this.endpointRooms.get(participant.participantId) === room.roomId
          ) {
            this.endpointRooms.delete(participant.participantId);
          }
          room.revision += 1;
          removed = true;
        }
      }
      if (removed && room.participants.size > 0) {
        outputs.push(...this.participantEvents(room, "timeout"));
      }
    }
    return outputs;
  }

  private participantEvents(
    room: RoomState,
    reason: ParticipantEventReason,
    leavingParticippant?: CollaborationParticipant,
  ): CollaborationOutput[] {
    return this.sortedParticipants(room).map((recipient) => {
      const envelope: CollaborationEventEnvelope = {
        v: COLLABORATION_PROTOCOL_VERSION,
        endpointId: recipient.participantId,
        event: {
          type: "room.participants",
          roomId: room.roomId,
          revision: room.revision,
          reason,
          participants: this.participantSnapshot(room),
          ...(leavingParticippant === undefined ? {} : { leavingParticippant }),
        },
      };
      return {
        toSubscriber: recipient.toSubscriber,
        endpointId: recipient.participantId,
        envelope,
      };
    });
  }

  private participantSnapshot(room: RoomState): CollaborationParticipant[] {
    return this.sortedParticipants(room).map((participant) =>
      this.snapshotParticipant(participant),
    );
  }

  private snapshotParticipant(
    participant: ParticipantState,
  ): CollaborationParticipant {
    return {
      participantId: participant.participantId,
      userId: participant.userId,
      displayName: participant.displayName,
      joinedAt: this.timestamp(participant.joinedAtMs),
      lastHeartbeatAt: this.timestamp(participant.lastHeartbeatAtMs),
    };
  }

  private sortedParticipants(room: RoomState): ParticipantState[] {
    return [...room.participants.values()].sort(
      (left, right) =>
        left.joinedAtMs - right.joinedAtMs ||
        (left.participantId < right.participantId
          ? -1
          : left.participantId > right.participantId
            ? 1
            : 0),
    );
  }

  private success<Op extends CollaborationOperation>(
    input: CollaborationActorRequest,
    op: Op,
    result: CollaborationResult<Op>,
  ): CollaborationOutput {
    const envelope = {
      v: COLLABORATION_PROTOCOL_VERSION,
      endpointId: input.envelope.endpointId,
      response: {
        id: input.envelope.request.id,
        op,
        ok: true,
        result,
      },
    } as CollaborationResponseEnvelope;
    return {
      toSubscriber: input.fromSubscriber,
      endpointId: input.envelope.endpointId,
      envelope,
    };
  }

  private failure(
    input: CollaborationActorRequest,
    code: CollaborationErrorCode,
    message: string,
  ): CollaborationOutput {
    const envelope: CollaborationResponseEnvelope = {
      v: COLLABORATION_PROTOCOL_VERSION,
      endpointId: input.envelope.endpointId,
      response: {
        id: input.envelope.request.id,
        op: input.envelope.request.op,
        ok: false,
        error: { code, message },
      },
    };
    return {
      toSubscriber: input.fromSubscriber,
      endpointId: input.envelope.endpointId,
      envelope,
    };
  }

  private timestamp(milliseconds: number): string {
    return new Date(milliseconds).toISOString();
  }
}

function positiveSafeInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive safe integer`);
  }
  return value;
}
