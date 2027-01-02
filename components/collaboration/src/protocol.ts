import { z } from "zod";

import { COLLABORATION_PROTOCOL_VERSION } from "./identity";

const versionSchema = z.literal(COLLABORATION_PROTOCOL_VERSION);
const endpointIdSchema = z.uuid();
const requestIdSchema = z.uuid();
const roomIdSchema = z.uuid();
const messageIdSchema = z.uuid();
const timestampSchema = z.iso.datetime();
const revisionSchema = z.number().int().nonnegative();

export const collaborationOperationSchema = z.enum([
  "room.create",
  "room.end",
  "room.join",
  "room.participants.list",
  "participant.heartbeat",
  "chat.send",
]);

export const collaborationErrorCodeSchema = z.enum([
  "INVALID_REQUEST",
  "ROOM_NOT_FOUND",
  "FORBIDDEN",
  "ALREADY_IN_ROOM",
  "NOT_IN_ROOM",
  "ENDPOINT_ID_CONFLICT",
  "UNSUPPORTED_MIME_TYPE",
  "PAYLOAD_TOO_LARGE",
  "INTERNAL",
]);

export const collaborationParticipantSchema = z
  .object({
    participantId: endpointIdSchema,
    userId: z.string().min(1),
    displayName: z.string(),
    joinedAt: timestampSchema,
    lastHeartbeatAt: timestampSchema,
  })
  .strict();

const roomCreateRequestSchema = z
  .object({
    id: requestIdSchema,
    op: z.literal("room.create"),
  })
  .strict();

const roomEndRequestSchema = z
  .object({
    id: requestIdSchema,
    op: z.literal("room.end"),
    roomId: roomIdSchema,
  })
  .strict();

const roomJoinRequestSchema = z
  .object({
    id: requestIdSchema,
    op: z.literal("room.join"),
    roomId: roomIdSchema,
    displayName: z.string().optional(),
  })
  .strict();

const roomParticipantsListRequestSchema = z
  .object({
    id: requestIdSchema,
    op: z.literal("room.participants.list"),
    roomId: roomIdSchema,
  })
  .strict();

const participantHeartbeatRequestSchema = z
  .object({
    id: requestIdSchema,
    op: z.literal("participant.heartbeat"),
    roomId: roomIdSchema,
  })
  .strict();

const chatSendRequestSchema = z
  .object({
    id: requestIdSchema,
    op: z.literal("chat.send"),
    roomId: roomIdSchema,
    mimeType: z.string(),
    text: z.string(),
  })
  .strict();

export const collaborationRequestSchema = z.discriminatedUnion("op", [
  roomCreateRequestSchema,
  roomEndRequestSchema,
  roomJoinRequestSchema,
  roomParticipantsListRequestSchema,
  participantHeartbeatRequestSchema,
  chatSendRequestSchema,
]);

const createResultSchema = z
  .object({
    roomId: roomIdSchema,
    createdAt: timestampSchema,
  })
  .strict();

const endResultSchema = z
  .object({
    roomId: roomIdSchema,
  })
  .strict();

const joinResultSchema = z
  .object({
    participant: collaborationParticipantSchema,
    heartbeatIntervalMs: z.number().positive(),
    heartbeatTimeoutMs: z.number().positive(),
  })
  .strict();

const listResultSchema = z
  .object({
    revision: revisionSchema,
    participants: z.array(collaborationParticipantSchema),
  })
  .strict();

const heartbeatResultSchema = z
  .object({
    serverTime: timestampSchema,
  })
  .strict();

const chatResultSchema = z
  .object({
    messageId: messageIdSchema,
    sentAt: timestampSchema,
  })
  .strict();

const successResponses = [
  z
    .object({
      id: requestIdSchema,
      op: z.literal("room.create"),
      ok: z.literal(true),
      result: createResultSchema,
    })
    .strict(),
  z
    .object({
      id: requestIdSchema,
      op: z.literal("room.end"),
      ok: z.literal(true),
      result: endResultSchema,
    })
    .strict(),
  z
    .object({
      id: requestIdSchema,
      op: z.literal("room.join"),
      ok: z.literal(true),
      result: joinResultSchema,
    })
    .strict(),
  z
    .object({
      id: requestIdSchema,
      op: z.literal("room.participants.list"),
      ok: z.literal(true),
      result: listResultSchema,
    })
    .strict(),
  z
    .object({
      id: requestIdSchema,
      op: z.literal("participant.heartbeat"),
      ok: z.literal(true),
      result: heartbeatResultSchema,
    })
    .strict(),
  z
    .object({
      id: requestIdSchema,
      op: z.literal("chat.send"),
      ok: z.literal(true),
      result: chatResultSchema,
    })
    .strict(),
] as const;

const failureResponseSchema = z
  .object({
    id: requestIdSchema,
    op: collaborationOperationSchema,
    ok: z.literal(false),
    error: z
      .object({
        code: collaborationErrorCodeSchema,
        message: z.string().min(1),
      })
      .strict(),
  })
  .strict();

export const collaborationResponseSchema = z.union([
  ...successResponses,
  failureResponseSchema,
]);

export const collaborationParticipantsEventSchema = z
  .object({
    type: z.literal("room.participants"),
    roomId: roomIdSchema,
    revision: revisionSchema,
    reason: z.enum(["join", "timeout", "periodic"]),
    participants: z.array(collaborationParticipantSchema),
  })
  .strict();

export const collaborationChatEventSchema = z
  .object({
    type: z.literal("chat.message"),
    messageId: messageIdSchema,
    roomId: roomIdSchema,
    sender: z
      .object({
        participantId: endpointIdSchema,
        userId: z.string().min(1),
        displayName: z.string(),
      })
      .strict(),
    mimeType: z.literal("text/plain"),
    text: z.string(),
    sentAt: timestampSchema,
  })
  .strict();

export const collaborationRoomEndedEventSchema = z
  .object({
    type: z.literal("room.ended"),
    roomId: roomIdSchema,
    reason: z.literal("deleted"),
  })
  .strict();

export const collaborationEventSchema = z.discriminatedUnion("type", [
  collaborationParticipantsEventSchema,
  collaborationChatEventSchema,
  collaborationRoomEndedEventSchema,
]);

const envelopeBase = {
  v: versionSchema,
  endpointId: endpointIdSchema,
};

export const collaborationRequestEnvelopeSchema = z
  .object({
    ...envelopeBase,
    request: collaborationRequestSchema,
  })
  .strict();

export const collaborationResponseEnvelopeSchema = z
  .object({
    ...envelopeBase,
    response: collaborationResponseSchema,
  })
  .strict();

export const collaborationEventEnvelopeSchema = z
  .object({
    ...envelopeBase,
    event: collaborationEventSchema,
  })
  .strict();

export const collaborationEnvelopeSchema = z.union([
  collaborationRequestEnvelopeSchema,
  collaborationResponseEnvelopeSchema,
  collaborationEventEnvelopeSchema,
]);

export type CollaborationOperation = z.infer<
  typeof collaborationOperationSchema
>;
export type CollaborationErrorCode = z.infer<
  typeof collaborationErrorCodeSchema
>;
export type CollaborationParticipant = z.infer<
  typeof collaborationParticipantSchema
>;
export type CollaborationRequest = z.infer<typeof collaborationRequestSchema>;
export type CollaborationResponse = z.infer<typeof collaborationResponseSchema>;
export type CollaborationSuccessResponse = Extract<
  CollaborationResponse,
  { ok: true }
>;
export type CollaborationFailureResponse = Extract<
  CollaborationResponse,
  { ok: false }
>;
export type CollaborationResult<Op extends CollaborationOperation> = Extract<
  CollaborationSuccessResponse,
  { op: Op }
>["result"];
export type CollaborationEvent = z.infer<typeof collaborationEventSchema>;
export type CollaborationRequestEnvelope = z.infer<
  typeof collaborationRequestEnvelopeSchema
>;
export type CollaborationResponseEnvelope = z.infer<
  typeof collaborationResponseEnvelopeSchema
>;
export type CollaborationEventEnvelope = z.infer<
  typeof collaborationEventEnvelopeSchema
>;
export type CollaborationEnvelope = z.infer<typeof collaborationEnvelopeSchema>;

function parseOpaque(opaque: string): unknown {
  return JSON.parse(opaque) as unknown;
}

export function parseCollaborationEnvelope(
  input: unknown,
): CollaborationEnvelope {
  return collaborationEnvelopeSchema.parse(input);
}

export function parseCollaborationRequestEnvelope(
  input: unknown,
): CollaborationRequestEnvelope {
  return collaborationRequestEnvelopeSchema.parse(input);
}

export function parseCollaborationOpaque(
  opaque: string,
): CollaborationEnvelope {
  return parseCollaborationEnvelope(parseOpaque(opaque));
}

export function parseCollaborationRequestOpaque(
  opaque: string,
): CollaborationRequestEnvelope {
  return parseCollaborationRequestEnvelope(parseOpaque(opaque));
}

export function stringifyCollaborationEnvelope(
  envelope: CollaborationEnvelope,
): string {
  return JSON.stringify(collaborationEnvelopeSchema.parse(envelope));
}
