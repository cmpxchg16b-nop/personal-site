import { describe, expect, it } from "vitest";

import {
  collaborationEnvelopeSchema,
  collaborationEventEnvelopeSchema,
  collaborationResponseEnvelopeSchema,
  parseCollaborationEnvelope,
  parseCollaborationOpaque,
  parseCollaborationRequestEnvelope,
  parseCollaborationRequestOpaque,
  stringifyCollaborationEnvelope,
} from "../src/protocol";
import type {
  CollaborationEventEnvelope,
  CollaborationRequest,
} from "../src/protocol";

const endpointId = "10000000-0000-4000-8000-000000000001";
const requestId = "20000000-0000-4000-8000-000000000001";
const roomId = "30000000-0000-4000-8000-000000000001";
const messageId = "40000000-0000-4000-8000-000000000001";
const timestamp = "2027-01-02T11:00:00.000Z";

function requestEnvelope(request: CollaborationRequest) {
  return { v: 1 as const, endpointId, request };
}

describe("collaboration/v1 protocol", () => {
  it("strictly parses every request operation", () => {
    const requests: CollaborationRequest[] = [
      { id: requestId, op: "room.create" },
      { id: requestId, op: "room.end", roomId },
      { id: requestId, op: "room.join", roomId, displayName: "Alice" },
      { id: requestId, op: "room.join", roomId },
      { id: requestId, op: "room.participants.list", roomId },
      { id: requestId, op: "participant.heartbeat", roomId },
      {
        id: requestId,
        op: "chat.send",
        roomId,
        mimeType: "text/plain",
        text: "hello",
      },
    ];

    for (const request of requests) {
      const envelope = requestEnvelope(request);
      expect(parseCollaborationRequestEnvelope(envelope)).toEqual(envelope);
      expect(parseCollaborationRequestOpaque(JSON.stringify(envelope))).toEqual(
        envelope,
      );
    }
  });

  it("requires exactly one envelope variant and rejects unknown fields", () => {
    const create = requestEnvelope({ id: requestId, op: "room.create" });
    const response = {
      id: requestId,
      op: "room.create",
      ok: true,
      result: { roomId, createdAt: timestamp },
    };

    expect(() =>
      parseCollaborationEnvelope({ ...create, extra: true }),
    ).toThrow();
    expect(() =>
      parseCollaborationEnvelope({
        ...create,
        request: { ...create.request, extra: true },
      }),
    ).toThrow();
    expect(() => parseCollaborationEnvelope({ ...create, response })).toThrow();
    expect(() => parseCollaborationEnvelope({ v: 1, endpointId })).toThrow();
    expect(() => parseCollaborationEnvelope({ ...create, v: 2 })).toThrow();
    expect(() =>
      parseCollaborationEnvelope({ ...create, endpointId: "not-a-uuid" }),
    ).toThrow();
    expect(() =>
      parseCollaborationEnvelope({
        ...create,
        request: { id: requestId, op: "room.unknown" },
      }),
    ).toThrow();
  });

  it("rejects malformed JSON and non-request opaque input at the request boundary", () => {
    expect(() => parseCollaborationRequestOpaque("{")).toThrow(SyntaxError);
    expect(() => parseCollaborationRequestOpaque("null")).toThrow();

    const response = {
      v: 1,
      endpointId,
      response: {
        id: requestId,
        op: "room.end",
        ok: false,
        error: { code: "ROOM_NOT_FOUND", message: "Room does not exist" },
      },
    };
    expect(parseCollaborationOpaque(JSON.stringify(response))).toEqual(
      response,
    );
    expect(() =>
      parseCollaborationRequestOpaque(JSON.stringify(response)),
    ).toThrow();
  });

  it("parses typed success and failure responses without allowing both result and error", () => {
    const success = {
      v: 1,
      endpointId,
      response: {
        id: requestId,
        op: "room.create",
        ok: true,
        result: { roomId, createdAt: timestamp },
      },
    };
    const failure = {
      v: 1,
      endpointId,
      response: {
        id: requestId,
        op: "room.create",
        ok: false,
        error: { code: "FORBIDDEN", message: "Forbidden" },
      },
    };

    expect(collaborationResponseEnvelopeSchema.parse(success)).toEqual(success);
    expect(collaborationResponseEnvelopeSchema.parse(failure)).toEqual(failure);
    expect(() =>
      collaborationResponseEnvelopeSchema.parse({
        ...success,
        response: { ...success.response, error: failure.response.error },
      }),
    ).toThrow();
    expect(() =>
      collaborationResponseEnvelopeSchema.parse({
        ...success,
        response: {
          ...success.response,
          result: { ...success.response.result, extra: true },
        },
      }),
    ).toThrow();
  });

  it("parses participant, chat, and ended events and round-trips envelopes", () => {
    const participant = {
      participantId: endpointId,
      userId: "user-1",
      displayName: "Alice",
      joinedAt: timestamp,
      lastHeartbeatAt: timestamp,
    };
    const envelopes: CollaborationEventEnvelope[] = [
      {
        v: 1,
        endpointId,
        event: {
          type: "room.participants",
          roomId,
          revision: 1,
          reason: "join",
          participants: [participant],
        },
      },
      {
        v: 1,
        endpointId,
        event: {
          type: "chat.message",
          messageId,
          roomId,
          sender: {
            participantId: endpointId,
            userId: "user-1",
            displayName: "Alice",
          },
          mimeType: "text/plain",
          text: "hello",
          sentAt: timestamp,
        },
      },
      {
        v: 1,
        endpointId,
        event: { type: "room.ended", roomId, reason: "deleted" },
      },
    ];

    for (const envelope of envelopes) {
      expect(collaborationEventEnvelopeSchema.parse(envelope)).toEqual(
        envelope,
      );
      expect(
        parseCollaborationOpaque(stringifyCollaborationEnvelope(envelope)),
      ).toEqual(envelope);
    }
    expect(() =>
      collaborationEnvelopeSchema.parse({
        ...envelopes[0],
        event: {
          ...envelopes[0]?.event,
          participants: [{ ...participant, extra: true }],
        },
      }),
    ).toThrow();
  });
});
