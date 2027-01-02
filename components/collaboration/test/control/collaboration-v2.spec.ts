import { describe, expect, it } from "vitest";

import { CollaborationActor } from "../../src/control/collaboration-actor";
import type {
  CollaborationActorNotification,
  CollaborationActorOptions,
  CollaborationActorRequest,
  CollaborationOutput,
} from "../../src/control/collaboration-actor";
import type {
  CollaborationChatMessage,
  CollaborationParticipant,
  CollaborationRequest,
  CollaborationResponse,
  CollaborationResult,
} from "../../src/protocol";
import { stringifyCollaborationEnvelope } from "../../src/protocol";

const OWNER = "owner-user";
const USER_A = "user-a";
const USER_B = "user-b";
const USER_C = "user-c";
const OUTSIDER = "outsider-user";
const OWNER_ENDPOINT = uuid(0x10000000, 1);
const ENDPOINT_A = uuid(0x10000000, 2);
const ENDPOINT_B = uuid(0x10000000, 3);
const ENDPOINT_C = uuid(0x10000000, 4);
let requestSequence = 0;
let notificationSequence = 0;

type RequestWithoutId = CollaborationRequest extends infer Request
  ? Request extends CollaborationRequest
    ? Omit<Request, "id">
    : never
  : never;

function uuid(prefix: number, sequence: number): string {
  return `${prefix.toString(16).padStart(8, "0")}-0000-4000-8000-${sequence
    .toString(16)
    .padStart(12, "0")}`;
}

function setup(options: CollaborationActorOptions = {}) {
  const wallNow = Date.UTC(2027, 0, 2, 13);
  let idSequence = 0;
  const actor = new CollaborationActor({
    heartbeatTimeoutMs: 10_000,
    sweepIntervalMs: 100,
    participantSyncIntervalMs: 100,
    now: () => wallNow,
    monotonicNow: () => 0,
    randomUUID: () => uuid(0x40000000, ++idSequence),
    ...options,
  });
  return actor;
}

function input(
  endpointId: string,
  fromUserId: string,
  request: RequestWithoutId,
): CollaborationActorRequest {
  return {
    fromUserId,
    fromSubscriber: `subscriber-${endpointId}`,
    envelope: {
      v: 1,
      endpointId,
      request: { ...request, id: uuid(0x20000000, ++requestSequence) },
    },
  };
}

function leaveInput(
  endpointId: string,
  fromUserId: string,
  roomId: string,
): CollaborationActorNotification {
  return {
    fromUserId,
    fromSubscriber: `subscriber-${endpointId}`,
    envelope: {
      v: 1,
      endpointId,
      notification: {
        id: uuid(0x50000000, ++notificationSequence),
        type: "room.leave",
        roomId,
      },
    },
  };
}

function response(outputs: CollaborationOutput[]): CollaborationResponse {
  const responses = outputs.flatMap((output) =>
    "response" in output.envelope ? [output.envelope.response] : [],
  );
  expect(responses).toHaveLength(1);
  if (responses[0] === undefined) throw new Error("Missing response");
  return responses[0];
}

function createRoom(actor: CollaborationActor): string {
  const result = response(
    actor.handleRequest(input(OWNER_ENDPOINT, OWNER, { op: "room.create" })),
  );
  if (!result.ok || result.op !== "room.create") {
    throw new Error("Create failed");
  }
  return result.result.roomId;
}

function join(
  actor: CollaborationActor,
  roomId: string,
  endpointId: string,
  userId: string,
  displayName = endpointId,
): CollaborationParticipant {
  const result = response(
    actor.handleRequest(
      input(endpointId, userId, { op: "room.join", roomId, displayName }),
    ),
  );
  if (!result.ok || result.op !== "room.join") {
    throw new Error("Join failed");
  }
  return result.result.participant;
}

function send(
  actor: CollaborationActor,
  roomId: string,
  endpointId: string,
  userId: string,
  text: string,
): CollaborationChatMessage {
  const result = response(
    actor.handleRequest(
      input(endpointId, userId, {
        op: "chat.send",
        roomId,
        mimeType: "text/plain",
        text,
      }),
    ),
  );
  if (!result.ok || result.op !== "chat.send") {
    throw new Error("Chat failed");
  }
  return result.result.message;
}

function history(
  actor: CollaborationActor,
  roomId: string,
  endpointId = ENDPOINT_A,
  userId = USER_A,
  cursor?: string,
  limit?: number,
): CollaborationResult<"room.chat.history.list"> {
  const result = response(
    actor.handleRequest(
      input(endpointId, userId, {
        op: "room.chat.history.list",
        roomId,
        ...(cursor === undefined ? {} : { cursor }),
        ...(limit === undefined ? {} : { limit }),
      }),
    ),
  );
  if (!result.ok || result.op !== "room.chat.history.list") {
    throw new Error("History failed");
  }
  return result.result;
}

function participants(actor: CollaborationActor, roomId: string) {
  const result = response(
    actor.handleRequest(
      input(ENDPOINT_C, OUTSIDER, { op: "room.participants.list", roomId }),
    ),
  );
  if (!result.ok || result.op !== "room.participants.list") {
    throw new Error("Participant list failed");
  }
  return result.result;
}

describe("CollaborationActor phase two", () => {
  it("handles leave serially and idempotently without any response", async () => {
    const actor = setup();
    const roomId = createRoom(actor);
    const leaving = join(actor, roomId, ENDPOINT_A, USER_A, "A");
    const remaining = join(actor, roomId, ENDPOINT_B, USER_B, "B");

    const [first, duplicate] = await Promise.all([
      Promise.resolve().then(() =>
        actor.handleNotification(leaveInput(ENDPOINT_A, USER_A, roomId)),
      ),
      Promise.resolve().then(() =>
        actor.handleNotification(leaveInput(ENDPOINT_A, USER_A, roomId)),
      ),
    ]);
    expect(first).toHaveLength(1);
    expect(duplicate).toEqual([]);
    expect(
      actor.handleNotification(leaveInput(ENDPOINT_A, USER_A, roomId)),
    ).toEqual([]);
    expect(
      actor.handleNotification(
        leaveInput(ENDPOINT_A, USER_A, uuid(0x30000000, 99)),
      ),
    ).toEqual([]);

    const output = first[0];
    if (output === undefined || !("event" in output.envelope)) {
      throw new Error("Missing leave event");
    }
    expect(output.endpointId).toBe(ENDPOINT_B);
    expect(output.envelope.event).toEqual({
      type: "room.participants",
      roomId,
      revision: 3,
      reason: "leave",
      leavingParticippant: leaving,
      participants: [remaining],
    });
    expect(() => stringifyCollaborationEnvelope(output.envelope)).not.toThrow();
    expect(participants(actor, roomId).participants).toHaveLength(1);
    expect(
      response(
        actor.handleRequest(
          input(ENDPOINT_A, USER_A, { op: "participant.heartbeat", roomId }),
        ),
      ),
    ).toMatchObject({ ok: false, error: { code: "NOT_IN_ROOM" } });
  });

  it("sweeps timed out members before an active leave and preserves event order", () => {
    let monotonicNow = 0;
    const actor = setup({
      heartbeatTimeoutMs: 100,
      monotonicNow: () => monotonicNow,
    });
    const roomId = createRoom(actor);
    join(actor, roomId, ENDPOINT_A, USER_A, "A");
    join(actor, roomId, ENDPOINT_B, USER_B, "B");
    join(actor, roomId, ENDPOINT_C, USER_C, "C");
    monotonicNow = 50;
    for (const [endpointId, userId] of [
      [ENDPOINT_A, USER_A],
      [ENDPOINT_C, USER_C],
    ] as const) {
      actor.handleRequest(
        input(endpointId, userId, { op: "participant.heartbeat", roomId }),
      );
    }

    // A and C are still live at 99ms; B alone has crossed the 100ms deadline.
    monotonicNow = 149;
    const outputs = actor.handleNotification(
      leaveInput(ENDPOINT_A, USER_A, roomId),
    );
    expect(outputs).toHaveLength(3);
    for (const [index, recipient] of [ENDPOINT_A, ENDPOINT_C].entries()) {
      const output = outputs[index];
      expect(output?.endpointId).toBe(recipient);
      expect(output?.envelope).toMatchObject({
        event: {
          reason: "timeout",
          participants: [
            { participantId: ENDPOINT_A },
            { participantId: ENDPOINT_C },
          ],
        },
      });
    }
    expect(outputs[2]?.endpointId).toBe(ENDPOINT_C);
    expect(outputs[2]?.envelope).toMatchObject({
      event: {
        reason: "leave",
        participants: [{ participantId: ENDPOINT_C }],
        leavingParticippant: { participantId: ENDPOINT_A },
      },
    });
    for (const output of outputs) {
      expect(stringifyCollaborationEnvelope(output.envelope)).not.toContain(
        ENDPOINT_B,
      );
    }
  });

  it("ignores spoofed and last-member leaves while keeping the empty room", () => {
    const actor = setup();
    const roomId = createRoom(actor);
    join(actor, roomId, ENDPOINT_A, USER_A);

    expect(
      actor.handleNotification(leaveInput(ENDPOINT_A, USER_B, roomId)),
    ).toEqual([]);
    expect(participants(actor, roomId).participants).toHaveLength(1);
    expect(
      actor.handleNotification(leaveInput(ENDPOINT_A, USER_A, roomId)),
    ).toEqual([]);
    expect(participants(actor, roomId)).toEqual({
      revision: 2,
      participants: [],
    });
  });

  it("retains history across leave and rejoin, including a last-member leave", () => {
    const actor = setup();
    const roomId = createRoom(actor);
    join(actor, roomId, ENDPOINT_A, USER_A);
    join(actor, roomId, ENDPOINT_B, USER_B);
    send(actor, roomId, ENDPOINT_A, USER_A, "one");
    send(actor, roomId, ENDPOINT_B, USER_B, "two");
    actor.handleNotification(leaveInput(ENDPOINT_A, USER_A, roomId));
    expect(
      actor.handleNotification(leaveInput(ENDPOINT_B, USER_B, roomId)),
    ).toEqual([]);

    expect(
      response(
        actor.handleRequest(
          input(ENDPOINT_C, USER_C, { op: "room.chat.history.list", roomId }),
        ),
      ),
    ).toMatchObject({ ok: false, error: { code: "NOT_IN_ROOM" } });
    join(actor, roomId, ENDPOINT_A, USER_A);
    expect(
      history(actor, roomId).messages.map((message) => message.serialNo),
    ).toEqual([2, 1]);
    expect(send(actor, roomId, ENDPOINT_A, USER_A, "three").serialNo).toBe(3);
  });

  it("serializes multi-user messages with independent per-room serialNo", async () => {
    const actor = setup();
    const firstRoom = createRoom(actor);
    const secondRoom = createRoom(actor);
    join(actor, firstRoom, ENDPOINT_A, USER_A);
    join(actor, firstRoom, ENDPOINT_B, USER_B);
    join(actor, secondRoom, ENDPOINT_C, USER_C);

    const messages = await Promise.all([
      Promise.resolve().then(() =>
        send(actor, firstRoom, ENDPOINT_A, USER_A, "one"),
      ),
      Promise.resolve().then(() =>
        send(actor, firstRoom, ENDPOINT_B, USER_B, "two"),
      ),
      Promise.resolve().then(() =>
        send(actor, firstRoom, ENDPOINT_A, USER_A, "three"),
      ),
    ]);
    expect(messages.map((message) => message.serialNo)).toEqual([1, 2, 3]);
    expect(messages.map((message) => message.senderId)).toEqual([
      ENDPOINT_A,
      ENDPOINT_B,
      ENDPOINT_A,
    ]);
    expect(send(actor, secondRoom, ENDPOINT_C, USER_C, "other").serialNo).toBe(
      1,
    );
    expect(
      history(actor, firstRoom).messages.map((message) => message.content.text),
    ).toEqual(["three", "two", "one"]);
  });

  it("enforces membership and cursor boundaries across stable history pages", () => {
    const actor = setup();
    const roomId = createRoom(actor);
    const otherRoom = createRoom(actor);
    join(actor, roomId, ENDPOINT_A, USER_A);
    for (let index = 1; index <= 5; index += 1) {
      send(actor, roomId, ENDPOINT_A, USER_A, String(index));
    }

    const first = history(actor, roomId, ENDPOINT_A, USER_A, undefined, 2);
    expect(first.messages.map((message) => message.serialNo)).toEqual([5, 4]);
    expect(first.nextCursor).toBeDefined();
    send(actor, roomId, ENDPOINT_A, USER_A, "new");
    const middle = history(
      actor,
      roomId,
      ENDPOINT_A,
      USER_A,
      first.nextCursor,
      2,
    );
    expect(middle.messages.map((message) => message.serialNo)).toEqual([3, 2]);
    const last = history(
      actor,
      roomId,
      ENDPOINT_A,
      USER_A,
      middle.nextCursor,
      2,
    );
    expect(last.messages.map((message) => message.serialNo)).toEqual([1]);
    expect(last.nextCursor).toBeUndefined();

    const crossRoomCursor = Buffer.from(
      JSON.stringify({ roomId: otherRoom, before: 4 }),
      "utf8",
    ).toString("base64url");
    for (const cursor of ["", "damaged", crossRoomCursor]) {
      expect(
        response(
          actor.handleRequest(
            input(ENDPOINT_A, USER_A, {
              op: "room.chat.history.list",
              roomId,
              cursor,
            }),
          ),
        ),
      ).toMatchObject({ ok: false, error: { code: "INVALID_CURSOR" } });
    }
    expect(
      response(
        actor.handleRequest(
          input(ENDPOINT_C, USER_C, { op: "room.chat.history.list", roomId }),
        ),
      ),
    ).toMatchObject({ ok: false, error: { code: "NOT_IN_ROOM" } });
  });

  it("validates maxRooms, rejects overflow, and releases capacity only on end", () => {
    expect(new CollaborationActor().maxRooms).toBe(1_024);
    for (const maxRooms of [
      0,
      -1,
      1.5,
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => new CollaborationActor({ maxRooms })).toThrow(
        "positive safe integer",
      );
    }
    const actor = setup({ maxRooms: 1 });
    const roomId = createRoom(actor);
    join(actor, roomId, ENDPOINT_A, USER_A);
    const create = () =>
      response(
        actor.handleRequest(
          input(OWNER_ENDPOINT, OWNER, { op: "room.create" }),
        ),
      );
    expect(create()).toMatchObject({
      ok: false,
      error: { code: "ROOM_LIMIT_REACHED" },
    });
    expect(
      actor.handleNotification(leaveInput(ENDPOINT_A, USER_A, roomId)),
    ).toEqual([]);
    expect(create()).toMatchObject({
      ok: false,
      error: { code: "ROOM_LIMIT_REACHED" },
    });
    expect(
      response(
        actor.handleRequest(
          input(OWNER_ENDPOINT, OWNER, { op: "room.end", roomId }),
        ),
      ),
    ).toMatchObject({ ok: true });
    expect(create()).toMatchObject({ ok: true, op: "room.create" });
  });

  it("validates maxChatMessagesPerRoom and preserves capped history", () => {
    expect(new CollaborationActor().maxChatMessagesPerRoom).toBe(1_000);
    for (const value of [0, -1, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(
        () => new CollaborationActor({ maxChatMessagesPerRoom: value }),
      ).toThrow("positive safe integer");
    }
    const actor = setup({ maxChatMessagesPerRoom: 2 });
    const roomId = createRoom(actor);
    join(actor, roomId, ENDPOINT_A, USER_A);
    send(actor, roomId, ENDPOINT_A, USER_A, "one");
    send(actor, roomId, ENDPOINT_A, USER_A, "two");

    for (const text of ["three", "four"]) {
      expect(
        response(
          actor.handleRequest(
            input(ENDPOINT_A, USER_A, {
              op: "chat.send",
              roomId,
              mimeType: "text/plain",
              text,
            }),
          ),
        ),
      ).toMatchObject({
        ok: false,
        error: { code: "ROOM_CHAT_LIMIT_REACHED" },
      });
    }
    const result = history(actor, roomId);
    expect(result.messages.map((message) => message.serialNo)).toEqual([2, 1]);
    expect(result.messages.map((message) => message.content.text)).toEqual([
      "two",
      "one",
    ]);
  });

  it("destroys room history on end and starts a replacement store at serialNo one", () => {
    const actor = setup();
    const firstRoom = createRoom(actor);
    join(actor, firstRoom, ENDPOINT_A, USER_A);
    send(actor, firstRoom, ENDPOINT_A, USER_A, "old");
    actor.handleRequest(
      input(OWNER_ENDPOINT, OWNER, { op: "room.end", roomId: firstRoom }),
    );
    expect(
      response(
        actor.handleRequest(
          input(ENDPOINT_A, USER_A, {
            op: "room.chat.history.list",
            roomId: firstRoom,
          }),
        ),
      ),
    ).toMatchObject({ ok: false, error: { code: "ROOM_NOT_FOUND" } });

    const secondRoom = createRoom(actor);
    join(actor, secondRoom, ENDPOINT_A, USER_A);
    expect(history(actor, secondRoom).messages).toEqual([]);
    expect(send(actor, secondRoom, ENDPOINT_A, USER_A, "new").serialNo).toBe(1);
  });
});
