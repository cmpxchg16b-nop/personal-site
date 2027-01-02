import { describe, expect, it } from "vitest";

import {
  DEFAULT_MAX_CHAT_MESSAGES_PER_ROOM,
  RoomChatStore,
  RoomChatStoreError,
} from "../../src/control/room-chat-store";
import type { CollaborationChatMessage } from "../../src/protocol";

const ROOM_A = "30000000-0000-4000-8000-000000000001";
const ROOM_B = "30000000-0000-4000-8000-000000000002";
const SENDER_A = "10000000-0000-4000-8000-000000000001";
const SENDER_B = "10000000-0000-4000-8000-000000000002";
const NOW = Date.UTC(2027, 0, 2, 12);

function uuid(sequence: number): string {
  return `40000000-0000-4000-8000-${sequence.toString(16).padStart(12, "0")}`;
}

function append(
  store: RoomChatStore,
  text: string,
  senderId = SENDER_A,
): CollaborationChatMessage {
  return store.append({
    senderId,
    content: { mimeType: "text/plain", text },
  });
}

function cursor(roomId: string, before: unknown): string {
  return Buffer.from(JSON.stringify({ roomId, before }), "utf8").toString(
    "base64url",
  );
}

function expectStoreError(operation: () => unknown, code: string): void {
  let caught: unknown;
  try {
    operation();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(RoomChatStoreError);
  expect(caught).toMatchObject({ code });
}

describe("RoomChatStore", () => {
  it("assigns serialNo independently per room and returns isolated snapshots", () => {
    let nextId = 0;
    const first = new RoomChatStore(ROOM_A, {
      now: () => NOW,
      randomUUID: () => uuid(++nextId),
    });
    const second = new RoomChatStore(ROOM_B, {
      now: () => NOW,
      randomUUID: () => uuid(++nextId),
    });
    const content = { mimeType: "text/plain" as const, text: "first" };
    const firstMessage = first.append({ senderId: SENDER_A, content });
    content.text = "mutated input";
    const secondMessage = first.append({
      senderId: SENDER_B,
      content: { mimeType: "text/plain", text: "second" },
    });
    const otherRoomMessage = append(second, "other");

    expect(firstMessage).toMatchObject({
      serialNo: 1,
      roomId: ROOM_A,
      senderId: SENDER_A,
      createdAt: new Date(NOW).toISOString(),
      updatedAt: new Date(NOW).toISOString(),
      content: { text: "first" },
    });
    expect(secondMessage.serialNo).toBe(2);
    expect(otherRoomMessage.serialNo).toBe(1);
    expect(otherRoomMessage.roomId).toBe(ROOM_B);

    firstMessage.content.text = "mutated result";
    const history = first.query();
    expect(history.messages.map((message) => message.content.text)).toEqual([
      "second",
      "first",
    ]);
    if (history.messages[0] !== undefined) {
      history.messages[0].content.text = "mutated history";
    }
    expect(first.query().messages[0]?.content.text).toBe("second");
  });

  it("uses independent synchronous queues without calling another room actor", () => {
    let entered = false;
    const second = new RoomChatStore(ROOM_B, { now: () => NOW });
    const first = new RoomChatStore(ROOM_A, {
      now: () => {
        if (!entered) {
          entered = true;
          append(second, "nested independent append", SENDER_B);
        }
        return NOW;
      },
    });

    append(first, "outer append");

    expect(first.query().messages.map((message) => message.serialNo)).toEqual([
      1,
    ]);
    expect(second.query().messages.map((message) => message.serialNo)).toEqual([
      1,
    ]);
  });

  it("paginates newest first with exact first, middle, and last page boundaries", () => {
    const store = new RoomChatStore(ROOM_A, { now: () => NOW });
    for (let index = 1; index <= 125; index += 1) {
      append(store, String(index));
    }

    const first = store.query();
    expect(first.messages).toHaveLength(50);
    expect(first.messages[0]?.serialNo).toBe(125);
    expect(first.messages[49]?.serialNo).toBe(76);
    expect(first.nextCursor).toBe(cursor(ROOM_A, 76));

    const middle = store.query({
      ...(first.nextCursor === undefined ? {} : { cursor: first.nextCursor }),
    });
    expect(middle.messages).toHaveLength(50);
    expect(middle.messages[0]?.serialNo).toBe(75);
    expect(middle.messages[49]?.serialNo).toBe(26);
    expect(middle.nextCursor).toBe(cursor(ROOM_A, 26));

    const last = store.query({
      ...(middle.nextCursor === undefined ? {} : { cursor: middle.nextCursor }),
      limit: 100,
    });
    expect(last.messages).toHaveLength(25);
    expect(last.messages[0]?.serialNo).toBe(25);
    expect(last.messages[24]?.serialNo).toBe(1);
    expect(last.nextCursor).toBeUndefined();
    expect(store.query({ cursor: cursor(ROOM_A, 1) })).toEqual({
      messages: [],
    });
  });

  it("does not shift older pages when new messages arrive between queries", () => {
    const store = new RoomChatStore(ROOM_A, { now: () => NOW });
    for (let index = 1; index <= 4; index += 1) append(store, String(index));
    const first = store.query({ limit: 2 });
    expect(first.messages.map((message) => message.serialNo)).toEqual([4, 3]);

    append(store, "new");
    const second = store.query({
      ...(first.nextCursor === undefined ? {} : { cursor: first.nextCursor }),
      limit: 2,
    });
    expect(second.messages.map((message) => message.serialNo)).toEqual([2, 1]);
    expect(second.nextCursor).toBeUndefined();
  });

  it("rejects damaged, non-canonical, extra-field, and cross-room cursors", () => {
    const store = new RoomChatStore(ROOM_A);
    const malformedPayloads = [
      null,
      [],
      { roomId: ROOM_A },
      { roomId: ROOM_A, before: 0 },
      { roomId: ROOM_A, before: 1.5 },
      { roomId: ROOM_A, before: "1" },
      { roomId: ROOM_A, before: 1, extra: true },
    ];
    for (const payload of malformedPayloads) {
      const value = Buffer.from(JSON.stringify(payload), "utf8").toString(
        "base64url",
      );
      expectStoreError(() => store.query({ cursor: value }), "INVALID_CURSOR");
    }
    for (const value of ["", "not+a+cursor", "%%%", "Zh", "e30="]) {
      expectStoreError(() => store.query({ cursor: value }), "INVALID_CURSOR");
    }
    expectStoreError(
      () => store.query({ cursor: cursor(ROOM_B, 1) }),
      "INVALID_CURSOR",
    );
  });

  it("validates limits and keeps all history readable at the message cap", () => {
    expect(DEFAULT_MAX_CHAT_MESSAGES_PER_ROOM).toBe(1_000);
    for (const maxMessages of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => new RoomChatStore(ROOM_A, { maxMessages })).toThrow(
        "positive safe integer",
      );
    }
    const store = new RoomChatStore(ROOM_A, { maxMessages: 2 });
    for (const limit of [0, -1, 1.5, 101, Number.NaN]) {
      expectStoreError(() => store.query({ limit }), "INVALID_REQUEST");
    }
    append(store, "one");
    append(store, "two");
    expectStoreError(() => append(store, "three"), "ROOM_CHAT_LIMIT_REACHED");
    expect(
      store.query().messages.map((message) => message.content.text),
    ).toEqual(["two", "one"]);
    expect(store.query().messages.map((message) => message.serialNo)).toEqual([
      2, 1,
    ]);
  });

  it("closes and clears all state without allowing further reads or writes", () => {
    const store = new RoomChatStore(ROOM_A);
    append(store, "one");
    store.close();

    expect(store.closed).toBe(true);
    expect(store.size).toBe(0);
    expect(() => store.close()).not.toThrow();
    expect(() => store.query()).toThrow("closed");
    expect(() => append(store, "two")).toThrow("closed");

    const replacement = new RoomChatStore(ROOM_A);
    expect(append(replacement, "new room").serialNo).toBe(1);
  });
});
