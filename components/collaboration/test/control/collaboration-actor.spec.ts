import { describe, expect, it } from "vitest";

import {
  CollaborationActor,
  MAX_CHAT_TEXT_BYTES,
  MAX_DISPLAY_NAME_CODE_POINTS,
} from "../../src/control/collaboration-actor";
import type {
  CollaborationActorRequest,
  CollaborationOutput,
} from "../../src/control/collaboration-actor";
import type {
  CollaborationEventEnvelope,
  CollaborationRequest,
  CollaborationResponse,
  CollaborationResponseEnvelope,
} from "../../src/protocol";
import { stringifyCollaborationEnvelope } from "../../src/protocol";

const OWNER = "owner-user";
const USER_A = "user-a";
const USER_B = "user-b";
const OUTSIDER = "outsider-user";
const OWNER_ENDPOINT = uuid(0x10000000, 1);
const OWNER_OTHER_ENDPOINT = uuid(0x10000000, 2);
const ENDPOINT_A = uuid(0x10000000, 3);
const ENDPOINT_B = uuid(0x10000000, 4);
const ENDPOINT_C = uuid(0x10000000, 5);
let requestSequence = 0;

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

class TestClock {
  wallNow = Date.UTC(2027, 0, 2, 11, 0, 0);
  monotonicNow = 0;

  readonly now = (): number => this.wallNow;
  readonly monotonic = (): number => this.monotonicNow;

  advance(milliseconds: number): void {
    this.wallNow += milliseconds;
    this.monotonicNow += milliseconds;
  }
}

function setup(heartbeatTimeoutMs = 100) {
  const clock = new TestClock();
  let idSequence = 0;
  const actor = new CollaborationActor({
    heartbeatTimeoutMs,
    sweepIntervalMs: 20,
    participantSyncIntervalMs: 50,
    now: clock.now,
    monotonicNow: clock.monotonic,
    randomUUID: () => uuid(0x40000000, ++idSequence),
  });
  return { actor, clock };
}

function input(
  endpointId: string,
  fromUserId: string,
  request: RequestWithoutId,
  fromSubscriber = `subscriber-${endpointId}`,
): CollaborationActorRequest {
  return {
    fromUserId,
    fromSubscriber,
    envelope: {
      v: 1,
      endpointId,
      request: { ...request, id: uuid(0x20000000, ++requestSequence) },
    },
  };
}

function isResponse(
  output: CollaborationOutput,
): output is CollaborationOutput & { envelope: CollaborationResponseEnvelope } {
  return "response" in output.envelope;
}

function response(outputs: CollaborationOutput[]): CollaborationResponse {
  const responses = outputs.filter(isResponse);
  expect(responses).toHaveLength(1);
  const result = responses[0];
  if (result === undefined) throw new Error("Missing response");
  return result.envelope.response;
}

function events(outputs: CollaborationOutput[]): CollaborationEventEnvelope[] {
  return outputs.flatMap((output) =>
    "event" in output.envelope ? [output.envelope] : [],
  );
}

function createRoom(actor: CollaborationActor): string {
  const result = response(
    actor.handleRequest(input(OWNER_ENDPOINT, OWNER, { op: "room.create" })),
  );
  if (!result.ok || result.op !== "room.create")
    throw new Error("Create failed");
  return result.result.roomId;
}

function join(
  actor: CollaborationActor,
  roomId: string,
  endpointId: string,
  userId: string,
  displayName?: string,
): CollaborationOutput[] {
  return actor.handleRequest(
    input(endpointId, userId, {
      op: "room.join",
      roomId,
      ...(displayName === undefined ? {} : { displayName }),
    }),
  );
}

function list(
  actor: CollaborationActor,
  roomId: string,
  endpointId = ENDPOINT_C,
  userId = OUTSIDER,
) {
  const result = response(
    actor.handleRequest(
      input(endpointId, userId, { op: "room.participants.list", roomId }),
    ),
  );
  if (!result.ok || result.op !== "room.participants.list") {
    throw new Error("List failed");
  }
  return result.result;
}

describe("CollaborationActor", () => {
  it("exposes default timings and recommends a heartbeat within one third of timeout", () => {
    const defaults = new CollaborationActor();
    expect(defaults.heartbeatTimeoutMs).toBe(15_000);
    expect(defaults.heartbeatIntervalMs).toBe(5_000);
    expect(defaults.sweepIntervalMs).toBe(1_000);
    expect(defaults.participantSyncIntervalMs).toBe(10_000);
    expect(
      new CollaborationActor({ heartbeatTimeoutMs: 9_000 }).heartbeatIntervalMs,
    ).toBe(3_000);
    expect(
      new CollaborationActor({ heartbeatTimeoutMs: 30_000 })
        .heartbeatIntervalMs,
    ).toBe(5_000);
    expect(
      new CollaborationActor({ heartbeatTimeoutMs: 1_000 }).heartbeatIntervalMs,
    ).toBe(333);
    expect(
      new CollaborationActor({ heartbeatTimeoutMs: 1 }).heartbeatIntervalMs,
    ).toBe(1);
  });

  it("creates rooms without joining the creator and enforces owner-user end permission", () => {
    const { actor } = setup();
    const firstRoomId = createRoom(actor);
    const secondRoomId = createRoom(actor);

    expect(firstRoomId).not.toBe(secondRoomId);
    expect(list(actor, firstRoomId)).toEqual({ revision: 0, participants: [] });
    expect(
      response(
        actor.handleRequest(
          input(ENDPOINT_A, USER_A, { op: "room.end", roomId: firstRoomId }),
        ),
      ),
    ).toMatchObject({ ok: false, error: { code: "FORBIDDEN" } });

    expect(join(actor, firstRoomId, ENDPOINT_A, USER_A, "A")).toHaveLength(2);
    expect(join(actor, firstRoomId, ENDPOINT_B, USER_B, "B")).toHaveLength(3);
    const ended = actor.handleRequest(
      input(OWNER_OTHER_ENDPOINT, OWNER, {
        op: "room.end",
        roomId: firstRoomId,
      }),
    );

    expect(response(ended)).toMatchObject({
      ok: true,
      op: "room.end",
      result: { roomId: firstRoomId },
    });
    expect(isResponse(ended[0] as CollaborationOutput)).toBe(true);
    const endEvents = events(ended);
    expect(endEvents.map((envelope) => envelope.endpointId).sort()).toEqual(
      [ENDPOINT_A, ENDPOINT_B].sort(),
    );
    for (const envelope of endEvents) {
      expect(envelope.event).toEqual({
        type: "room.ended",
        roomId: firstRoomId,
        reason: "deleted",
      });
      expect(() => stringifyCollaborationEnvelope(envelope)).not.toThrow();
    }
    expect(
      response(
        actor.handleRequest(
          input(ENDPOINT_C, OUTSIDER, {
            op: "room.participants.list",
            roomId: firstRoomId,
          }),
        ),
      ),
    ).toMatchObject({ ok: false, error: { code: "ROOM_NOT_FOUND" } });
  });

  it("commits concurrent joins atomically without losing participants", async () => {
    const { actor } = setup(10_000);
    const roomId = createRoom(actor);
    const endpoints = Array.from({ length: 30 }, (_, index) =>
      uuid(0x11000000, index + 1),
    );

    const batches = await Promise.all(
      endpoints.map((endpointId, index) =>
        Promise.resolve().then(() =>
          join(
            actor,
            roomId,
            endpointId,
            `user-${String(index)}`,
            `Participant ${String(index)}`,
          ),
        ),
      ),
    );

    for (const batch of batches) {
      expect(response(batch)).toMatchObject({ ok: true, op: "room.join" });
      expect(isResponse(batch[0] as CollaborationOutput)).toBe(true);
    }
    const snapshot = list(actor, roomId);
    expect(snapshot.revision).toBe(endpoints.length);
    expect(snapshot.participants).toHaveLength(endpoints.length);
    expect(
      new Set(
        snapshot.participants.map((participant) => participant.participantId),
      ),
    ).toEqual(new Set(endpoints));
    expect(
      snapshot.participants.map((participant) => participant.participantId),
    ).toEqual([...endpoints].sort());
  });

  it("keeps empty rooms alive until their owner explicitly ends them", () => {
    const { actor, clock } = setup();
    const roomId = createRoom(actor);

    clock.advance(60_000);
    expect(actor.sweepTimeouts()).toEqual([]);
    expect(actor.syncParticipants()).toEqual([]);
    expect(list(actor, roomId)).toEqual({ revision: 0, participants: [] });
  });

  it("keeps endpoint membership idempotent, single-room, and bound to its first user", () => {
    const { actor, clock } = setup(10_000);
    const firstRoomId = createRoom(actor);
    const secondRoomId = createRoom(actor);
    const firstJoin = response(
      join(actor, firstRoomId, ENDPOINT_A, USER_A, "first"),
    );
    if (!firstJoin.ok || firstJoin.op !== "room.join")
      throw new Error("Join failed");

    clock.advance(10);
    const repeated = response(
      join(actor, firstRoomId, ENDPOINT_A, USER_A, "first"),
    );
    if (!repeated.ok || repeated.op !== "room.join")
      throw new Error("Repeat join failed");
    expect(repeated.result.participant.participantId).toBe(ENDPOINT_A);
    expect(repeated.result.participant.joinedAt).toBe(
      firstJoin.result.participant.joinedAt,
    );
    expect(repeated.result.participant.lastHeartbeatAt).not.toBe(
      firstJoin.result.participant.lastHeartbeatAt,
    );
    expect(list(actor, firstRoomId).revision).toBe(1);

    expect(
      response(join(actor, firstRoomId, ENDPOINT_A, USER_A, "renamed")),
    ).toMatchObject({
      ok: true,
      result: { participant: { displayName: "renamed" } },
    });
    expect(list(actor, firstRoomId).revision).toBe(2);
    expect(
      response(join(actor, secondRoomId, ENDPOINT_A, USER_A)),
    ).toMatchObject({
      ok: false,
      error: { code: "ALREADY_IN_ROOM" },
    });
    expect(
      response(join(actor, firstRoomId, ENDPOINT_A, USER_B)),
    ).toMatchObject({
      ok: false,
      error: { code: "ENDPOINT_ID_CONFLICT" },
    });
    expect(list(actor, firstRoomId).participants).toHaveLength(1);
    expect(list(actor, firstRoomId).participants[0]?.userId).toBe(USER_A);
  });

  it("validates display names by Unicode code point", () => {
    const { actor } = setup();
    const roomId = createRoom(actor);
    const accepted = "🙂".repeat(MAX_DISPLAY_NAME_CODE_POINTS);
    const rejected = "🙂".repeat(MAX_DISPLAY_NAME_CODE_POINTS + 1);

    expect(
      response(join(actor, roomId, ENDPOINT_A, USER_A, accepted)),
    ).toMatchObject({
      ok: true,
      result: { participant: { displayName: accepted } },
    });
    expect(
      response(join(actor, roomId, ENDPOINT_A, USER_A, rejected)),
    ).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    expect(list(actor, roomId).participants[0]?.displayName).toBe(accepted);
  });

  it("releases room membership after end but retains the endpoint-user binding", () => {
    const { actor } = setup(10_000);
    const firstRoomId = createRoom(actor);
    const secondRoomId = createRoom(actor);
    join(actor, firstRoomId, ENDPOINT_A, USER_A, "A");
    actor.handleRequest(
      input(OWNER_ENDPOINT, OWNER, { op: "room.end", roomId: firstRoomId }),
    );

    expect(
      response(join(actor, secondRoomId, ENDPOINT_A, USER_A, "A")),
    ).toMatchObject({
      ok: true,
    });
    actor.handleRequest(
      input(OWNER_ENDPOINT, OWNER, { op: "room.end", roomId: secondRoomId }),
    );
    const thirdRoomId = createRoom(actor);
    expect(
      response(join(actor, thirdRoomId, ENDPOINT_A, USER_B, "impostor")),
    ).toMatchObject({
      ok: false,
      error: { code: "ENDPOINT_ID_CONFLICT" },
    });
  });

  it("refreshes heartbeats without changing revision and removes members at the timeout boundary", () => {
    const { actor, clock } = setup();
    const roomId = createRoom(actor);
    join(actor, roomId, ENDPOINT_A, USER_A, "A");
    join(actor, roomId, ENDPOINT_B, USER_B, "B");
    expect(
      response(
        actor.handleRequest(
          input(ENDPOINT_C, OUTSIDER, { op: "participant.heartbeat", roomId }),
        ),
      ),
    ).toMatchObject({ ok: false, error: { code: "NOT_IN_ROOM" } });

    clock.advance(50);
    expect(
      response(
        actor.handleRequest(
          input(ENDPOINT_A, USER_A, { op: "participant.heartbeat", roomId }),
        ),
      ),
    ).toMatchObject({
      ok: true,
      result: { serverTime: new Date(clock.now()).toISOString() },
    });
    expect(list(actor, roomId).revision).toBe(2);

    clock.advance(49);
    expect(actor.sweepTimeouts()).toEqual([]);
    clock.advance(1);
    const timedOut = actor.sweepTimeouts();
    const timeoutEvents = events(timedOut);
    expect(timeoutEvents).toHaveLength(1);
    expect(timeoutEvents[0]).toMatchObject({
      endpointId: ENDPOINT_A,
      event: {
        type: "room.participants",
        revision: 3,
        reason: "timeout",
        participants: [{ participantId: ENDPOINT_A }],
      },
    });
    expect(
      response(
        actor.handleRequest(
          input(ENDPOINT_B, USER_B, { op: "participant.heartbeat", roomId }),
        ),
      ),
    ).toMatchObject({ ok: false, error: { code: "NOT_IN_ROOM" } });
    expect(response(join(actor, roomId, ENDPOINT_B, USER_B))).toMatchObject({
      ok: true,
    });
  });

  it("sweeps before list queries and emits timeout events before the query response", () => {
    const { actor, clock } = setup();
    const roomId = createRoom(actor);
    join(actor, roomId, ENDPOINT_A, USER_A, "A");
    join(actor, roomId, ENDPOINT_B, USER_B, "B");
    clock.advance(50);
    actor.handleRequest(
      input(ENDPOINT_B, USER_B, { op: "participant.heartbeat", roomId }),
    );
    clock.advance(50);

    const queried = actor.handleRequest(
      input(ENDPOINT_C, OUTSIDER, { op: "room.participants.list", roomId }),
    );
    expect(queried).toHaveLength(2);
    expect(events(queried)[0]).toMatchObject({
      endpointId: ENDPOINT_B,
      event: { reason: "timeout", revision: 3 },
    });
    expect(response(queried)).toMatchObject({
      ok: true,
      result: { revision: 3, participants: [{ participantId: ENDPOINT_B }] },
    });
    expect("response" in (queried[0]?.envelope ?? {})).toBe(false);
    expect("response" in (queried[1]?.envelope ?? {})).toBe(true);
  });

  it("periodically broadcasts independent snapshots without incrementing revision", () => {
    const { actor, clock } = setup(10_000);
    const roomId = createRoom(actor);
    expect(actor.syncParticipants()).toEqual([]);
    join(actor, roomId, ENDPOINT_A, USER_A, "A");
    join(actor, roomId, ENDPOINT_B, USER_B, "B");
    clock.advance(5);
    actor.handleRequest(
      input(ENDPOINT_A, USER_A, { op: "participant.heartbeat", roomId }),
    );

    const synced = actor.syncParticipants();
    const participantEvents = events(synced);
    expect(participantEvents).toHaveLength(2);
    for (const envelope of participantEvents) {
      expect(envelope.event).toMatchObject({
        type: "room.participants",
        reason: "periodic",
        revision: 2,
      });
      expect(() => stringifyCollaborationEnvelope(envelope)).not.toThrow();
    }
    const first = participantEvents[0]?.event;
    const second = participantEvents[1]?.event;
    if (
      first?.type !== "room.participants" ||
      second?.type !== "room.participants"
    ) {
      throw new Error("Missing participant events");
    }
    expect(first.participants).not.toBe(second.participants);
    expect(first.participants[0]).not.toBe(second.participants[0]);
    if (first.participants[0] !== undefined)
      first.participants[0].displayName = "mutated";
    expect(second.participants[0]?.displayName).not.toBe("mutated");
    expect(list(actor, roomId).participants[0]?.displayName).not.toBe(
      "mutated",
    );
  });

  it("returns chat responses before broadcasting the same message to every member including the sender", () => {
    const { actor } = setup(10_000);
    const roomId = createRoom(actor);
    join(actor, roomId, ENDPOINT_A, USER_A, "Alice");
    join(actor, roomId, ENDPOINT_B, USER_B, "Bob");
    const sent = actor.handleRequest(
      input(ENDPOINT_A, USER_A, {
        op: "chat.send",
        roomId,
        mimeType: "text/plain",
        text: "  hello\n🙂  ",
      }),
    );

    expect(sent).toHaveLength(3);
    expect(isResponse(sent[0] as CollaborationOutput)).toBe(true);
    const chatResponse = response(sent);
    if (!chatResponse.ok || chatResponse.op !== "chat.send") {
      throw new Error("Chat failed");
    }
    const chatEvents = events(sent);
    expect(chatResponse.result.message).toMatchObject({
      serialNo: 1,
      roomId,
      senderId: ENDPOINT_A,
      content: { mimeType: "text/plain", text: "  hello\n🙂  " },
    });
    expect(chatResponse.result.message.updatedAt).toBe(
      chatResponse.result.message.createdAt,
    );
    expect(chatEvents.map((envelope) => envelope.endpointId)).toEqual([
      ENDPOINT_A,
      ENDPOINT_B,
    ]);
    for (const envelope of chatEvents) {
      expect(envelope.event).toEqual({
        type: "chat.message",
        message: chatResponse.result.message,
      });
      expect(() => stringifyCollaborationEnvelope(envelope)).not.toThrow();
    }
  });

  it("enforces chat membership, MIME, and UTF-8 size limits", () => {
    const { actor } = setup(10_000);
    const roomId = createRoom(actor);
    join(actor, roomId, ENDPOINT_A, USER_A, "Alice");
    const send = (
      endpointId: string,
      userId: string,
      text: string,
      mimeType = "text/plain",
    ) =>
      response(
        actor.handleRequest(
          input(endpointId, userId, {
            op: "chat.send",
            roomId,
            mimeType,
            text,
          }),
        ),
      );

    expect(send(ENDPOINT_B, USER_B, "hello")).toMatchObject({
      ok: false,
      error: { code: "NOT_IN_ROOM" },
    });
    expect(send(ENDPOINT_A, USER_A, "hello", "text/html")).toMatchObject({
      ok: false,
      error: { code: "UNSUPPORTED_MIME_TYPE" },
    });
    expect(send(ENDPOINT_A, USER_A, "")).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST" },
    });
    const maximum = "🙂".repeat(MAX_CHAT_TEXT_BYTES / 4);
    expect(Buffer.byteLength(maximum, "utf8")).toBe(MAX_CHAT_TEXT_BYTES);
    expect(send(ENDPOINT_A, USER_A, maximum)).toMatchObject({ ok: true });
    expect(send(ENDPOINT_A, USER_A, `${maximum}a`)).toMatchObject({
      ok: false,
      error: { code: "PAYLOAD_TOO_LARGE" },
    });
  });
});
