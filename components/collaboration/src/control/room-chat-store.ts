import { randomUUID } from "node:crypto";

import type {
  CollaborationChatMessage,
  CollaborationErrorCode,
} from "../protocol";

export const DEFAULT_CHAT_HISTORY_LIMIT = 50;
export const MAX_CHAT_HISTORY_LIMIT = 100;
export const DEFAULT_MAX_CHAT_MESSAGES_PER_ROOM = 1_000;

export interface RoomChatStoreOptions {
  readonly now?: () => number;
  readonly randomUUID?: () => string;
  readonly maxMessages?: number;
}

export interface AppendChatMessageInput {
  readonly senderId: string;
  readonly content: CollaborationChatMessage["content"];
}

export interface ChatHistoryQuery {
  readonly cursor?: string;
  readonly limit?: number;
}

export interface ChatHistoryPage {
  readonly messages: CollaborationChatMessage[];
  readonly nextCursor?: string;
}

type RoomChatStoreErrorCode = Extract<
  CollaborationErrorCode,
  "INVALID_REQUEST" | "INVALID_CURSOR" | "ROOM_CHAT_LIMIT_REACHED"
>;

export class RoomChatStoreError extends Error {
  constructor(
    readonly code: RoomChatStoreErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "RoomChatStoreError";
  }
}

function cloneMessage(
  message: CollaborationChatMessage,
): CollaborationChatMessage {
  return { ...message, content: { ...message.content } };
}

/** Owns all mutable chat state for exactly one room. */
export class RoomChatStore {
  readonly maxMessages: number;

  private readonly now: () => number;
  private readonly randomUUID: () => string;
  private readonly messages: CollaborationChatMessage[] = [];
  private readonly messageIds = new Set<string>();
  private readonly operationQueue: Array<() => void> = [];
  private nextSerialNo = 1;
  private draining = false;
  private closedState = false;

  constructor(
    readonly roomId: string,
    options: RoomChatStoreOptions = {},
  ) {
    const maxMessages =
      options.maxMessages ?? DEFAULT_MAX_CHAT_MESSAGES_PER_ROOM;
    if (!Number.isSafeInteger(maxMessages) || maxMessages <= 0) {
      throw new Error("maxMessages must be a positive safe integer");
    }
    this.maxMessages = maxMessages;
    this.now = options.now ?? Date.now;
    this.randomUUID = options.randomUUID ?? randomUUID;
  }

  get closed(): boolean {
    return this.closedState;
  }

  get size(): number {
    return this.messages.length;
  }

  append(input: AppendChatMessageInput): CollaborationChatMessage {
    return this.runSerial(() => {
      this.ensureOpen();
      if (this.messages.length >= this.maxMessages) {
        throw new RoomChatStoreError(
          "ROOM_CHAT_LIMIT_REACHED",
          "Room chat message limit has been reached",
        );
      }

      let id = this.randomUUID();
      while (this.messageIds.has(id)) id = this.randomUUID();
      const createdAt = new Date(this.now()).toISOString();
      const message: CollaborationChatMessage = {
        id,
        serialNo: this.nextSerialNo,
        roomId: this.roomId,
        senderId: input.senderId,
        createdAt,
        updatedAt: createdAt,
        content: { ...input.content },
      };
      this.nextSerialNo += 1;
      this.messageIds.add(id);
      this.messages.push(message);
      return cloneMessage(message);
    });
  }

  query(query: ChatHistoryQuery = {}): ChatHistoryPage {
    return this.runSerial(() => {
      this.ensureOpen();
      const limit = query.limit ?? DEFAULT_CHAT_HISTORY_LIMIT;
      if (
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > MAX_CHAT_HISTORY_LIMIT
      ) {
        throw new RoomChatStoreError(
          "INVALID_REQUEST",
          "History limit must be an integer between 1 and 100",
        );
      }

      let end = this.messages.length;
      if (query.cursor !== undefined) {
        const before = this.decodeCursor(query.cursor);
        while (end > 0) {
          const message = this.messages[end - 1];
          if (message === undefined || message.serialNo < before) break;
          end -= 1;
        }
      }
      const start = Math.max(0, end - limit);
      const messages = this.messages
        .slice(start, end)
        .reverse()
        .map(cloneMessage);
      if (start === 0) return { messages };

      const oldest = this.messages[start];
      if (oldest === undefined) {
        throw new Error("Missing history page boundary");
      }
      return {
        messages,
        nextCursor: this.encodeCursor(oldest.serialNo),
      };
    });
  }
  close(): void {
    this.runSerial(() => {
      this.closedState = true;
      this.messages.length = 0;
      this.messageIds.clear();
      this.nextSerialNo = 1;
    });
  }

  private runSerial<T>(operation: () => T): T {
    if (this.draining) {
      throw new Error("RoomChatStore operations cannot be re-entered");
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
        this.operationQueue.shift()?.();
      }
    } finally {
      this.operationQueue.length = 0;
      this.draining = false;
    }
    if ("error" in completion) throw completion.error;
    return completion.value as T;
  }

  private ensureOpen(): void {
    if (this.closedState) throw new Error("Room chat store is closed");
  }

  private encodeCursor(before: number): string {
    return Buffer.from(
      JSON.stringify({ roomId: this.roomId, before }),
      "utf8",
    ).toString("base64url");
  }

  private decodeCursor(cursor: string): number {
    try {
      if (!/^[A-Za-z0-9_-]+$/.test(cursor))
        throw new Error("Invalid base64url");
      const decoded = Buffer.from(cursor, "base64url");
      if (decoded.toString("base64url") !== cursor) {
        throw new Error("Non-canonical base64url");
      }
      const value: unknown = JSON.parse(decoded.toString("utf8"));
      if (typeof value !== "object" || value === null || Array.isArray(value)) {
        throw new Error("Invalid cursor object");
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).sort();
      if (
        keys.length !== 2 ||
        keys[0] !== "before" ||
        keys[1] !== "roomId" ||
        record.roomId !== this.roomId ||
        typeof record.before !== "number" ||
        !Number.isSafeInteger(record.before) ||
        record.before < 1
      ) {
        throw new Error("Invalid cursor payload");
      }
      return record.before;
    } catch {
      throw new RoomChatStoreError(
        "INVALID_CURSOR",
        "Chat history cursor is invalid for this room",
      );
    }
  }
}
