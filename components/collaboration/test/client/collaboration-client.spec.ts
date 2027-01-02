import { afterEach, describe, expect, it, vi } from "vitest";

import { CollaborationClient } from "../../src/client/collaboration-client";
import {
  COLLABORATION_SERVICE_SUBSCRIBER_ID,
  COLLABORATION_SERVICE_USER_ID,
} from "../../src/identity";
import type {
  CollaborationEnvelope,
  CollaborationEvent,
  CollaborationResponse,
} from "../../src/protocol";
import type { SignalingEvent } from "../../src/signaling/connection";
import {
  MockNetwork,
  type MockSocket,
  TEST_ENDPOINT_ID,
  TEST_ROOM_ID,
  c2cEvent,
  flushWrites,
  openAndRegister,
} from "../signaling/mock-signaling";

const MESSAGE_ID = "33333333-3333-4333-8333-333333333333";
type ResponseWithoutId<Response> = Response extends { id: string }
  ? Omit<Response, "id">
  : never;

function clientFor(network: MockNetwork, jwt = false): CollaborationClient {
  return new CollaborationClient({
    ssUrl: "ws://127.0.0.1/api/ss/ws",
    ...(jwt ? { jwt: "user-token" } : { cookie: "jwt=user-cookie" }),
    endpointId: TEST_ENDPOINT_ID,
    requestTimeoutMs: 500,
    registerReplyTimeoutMs: 500,
    keepAliveIntervalMs: 5_000,
    webSocketFactory: network.factory,
  });
}

async function connectedClient(
  network: MockNetwork,
  jwt = false,
): Promise<CollaborationClient> {
  const client = clientFor(network, jwt);
  const connecting = client.connect();
  await openAndRegister(network.last(), "user-1");
  await connecting;
  return client;
}

function opaqueRequest(socket: MockSocket): CollaborationEnvelope {
  return JSON.parse(
    socket.lastSent().c2CEv?.opaque ?? "{}",
  ) as CollaborationEnvelope;
}

function serviceEvent(
  subscriberId: string,
  envelope: CollaborationEnvelope,
): SignalingEvent {
  return c2cEvent({
    opaque: JSON.stringify(envelope),
    fromUserId: COLLABORATION_SERVICE_USER_ID,
    fromSubscriber: COLLABORATION_SERVICE_SUBSCRIBER_ID,
    toSubscriber: subscriberId,
  });
}

async function answerRequest(
  socket: MockSocket,
  response: ResponseWithoutId<CollaborationResponse>,
): Promise<void> {
  await flushWrites();
  const envelope = opaqueRequest(socket);
  if (!("request" in envelope)) throw new Error("last frame is not a request");
  socket.receive(
    serviceEvent("user-1", {
      v: 1,
      endpointId: TEST_ENDPOINT_ID,
      response: { ...response, id: envelope.request.id },
    }),
  );
  await flushWrites();
}

afterEach(() => {
  vi.useRealTimers();
});

describe("CollaborationClient", () => {
  it("connects with cookie or Bearer auth and correlates success and failure responses", async () => {
    const network = new MockNetwork();
    const client = await connectedClient(network);
    expect(network.handshakes[0]?.options.headers).toEqual({
      Cookie: "jwt=user-cookie",
    });
    expect(client.connected).toBe(true);
    expect(client.endpointId).toBe(TEST_ENDPOINT_ID);
    expect(network.last().sent[0]?.c2SEv?.register?.subscriberId).toBe("");

    const created = client.createRoom();
    await answerRequest(network.last(), {
      op: "room.create",
      ok: true,
      result: { roomId: TEST_ROOM_ID, createdAt: "2027-01-02T11:00:00.000Z" },
    });
    await expect(created).resolves.toEqual({
      roomId: TEST_ROOM_ID,
      createdAt: "2027-01-02T11:00:00.000Z",
    });

    const ended = client.endRoom(TEST_ROOM_ID);
    await answerRequest(network.last(), {
      op: "room.end",
      ok: false,
      error: { code: "FORBIDDEN", message: "not the owner" },
    });
    await expect(ended).rejects.toMatchObject({
      name: "CollaborationError",
      code: "FORBIDDEN",
      message: "not the owner",
    });

    const jwtNetwork = new MockNetwork();
    const jwtClient = await connectedClient(jwtNetwork, true);
    expect(jwtNetwork.handshakes[0]?.options.headers).toEqual({
      Authorization: "Bearer user-token",
    });
    await jwtClient.close();
    await client.close();
  });

  it("filters service provenance and endpointId, and keeps an event backlog", async () => {
    const network = new MockNetwork();
    const client = await connectedClient(network);
    const socket = network.last();
    const chatEvent: Extract<CollaborationEvent, { type: "chat.message" }> = {
      type: "chat.message",
      messageId: MESSAGE_ID,
      roomId: TEST_ROOM_ID,
      sender: {
        participantId: TEST_ENDPOINT_ID,
        userId: "user-1",
        displayName: "owner",
      },
      mimeType: "text/plain",
      text: "first",
      sentAt: "2027-01-02T11:00:00.000Z",
    };
    const first: CollaborationEnvelope = {
      v: 1,
      endpointId: TEST_ENDPOINT_ID,
      event: chatEvent,
    };
    socket.receive(serviceEvent("user-1", first));
    socket.receive(
      serviceEvent("user-1", {
        ...first,
        endpointId: "44444444-4444-4444-8444-444444444444",
      }),
    );
    socket.receive(
      c2cEvent({
        opaque: JSON.stringify(first),
        fromUserId: COLLABORATION_SERVICE_USER_ID,
        fromSubscriber: "forged-subscriber",
        toSubscriber: "user-1",
      }),
    );
    const firstResult = await client.waitForEvent("chat.message");
    expect(firstResult.text).toBe("first");

    const second: CollaborationEnvelope = {
      ...first,
      event: { ...chatEvent, text: "second" },
    };
    socket.receive(serviceEvent("user-1", second));
    const pending = client.waitForEvent(
      "chat.message",
      (event) => event.text === "second",
    );
    await expect(pending).resolves.toMatchObject({ text: "second" });
    await client.close();
  });

  it("uses server heartbeat advice, supports stopHeartbeat, and preserves request errors", async () => {
    vi.useFakeTimers();
    const network = new MockNetwork();
    const client = await connectedClient(network);
    const socket = network.last();
    const joined = client.joinRoom(TEST_ROOM_ID, "owner");
    await answerRequest(socket, {
      op: "room.join",
      ok: true,
      result: {
        participant: {
          participantId: TEST_ENDPOINT_ID,
          userId: "user-1",
          displayName: "owner",
          joinedAt: "2027-01-02T11:00:00.000Z",
          lastHeartbeatAt: "2027-01-02T11:00:00.000Z",
        },
        heartbeatIntervalMs: 100,
        heartbeatTimeoutMs: 900,
      },
    });
    await expect(joined).resolves.toMatchObject({ heartbeatIntervalMs: 100 });
    const before = socket.sent.length;
    await vi.advanceTimersByTimeAsync(100);
    expect(socket.sent.length).toBe(before + 1);
    expect(opaqueRequest(socket)).toMatchObject({
      request: { op: "participant.heartbeat", roomId: TEST_ROOM_ID },
    });
    await answerRequest(socket, {
      op: "participant.heartbeat",
      ok: true,
      result: { serverTime: "2027-01-02T11:00:00.100Z" },
    });
    client.stopHeartbeat();
    const stopped = socket.sent.length;
    await vi.advanceTimersByTimeAsync(500);
    expect(socket.sent).toHaveLength(stopped);

    const rejected = client.sendChat(TEST_ROOM_ID, "{}", "application/json");
    await answerRequest(socket, {
      op: "chat.send",
      ok: false,
      error: { code: "UNSUPPORTED_MIME_TYPE", message: "text/plain only" },
    });
    await expect(rejected).rejects.toMatchObject({
      code: "UNSUPPORTED_MIME_TYPE",
    });
    await client.close();
  });

  it("times out requests, rejects pending work on close, and never reconnects automatically", async () => {
    vi.useFakeTimers();
    const network = new MockNetwork();
    const client = await connectedClient(network);
    const timedOut = client.createRoom();
    const timeoutAssertion = expect(timedOut).rejects.toMatchObject({
      code: "TIMEOUT",
    });
    await vi.advanceTimersByTimeAsync(500);
    await timeoutAssertion;

    const pending = client.createRoom();
    const waiting = client.waitForEvent("room.ended");
    const pendingAssertion = expect(pending).rejects.toMatchObject({
      code: "CONNECTION_CLOSED",
    });
    const waitingAssertion = expect(waiting).rejects.toMatchObject({
      code: "CONNECTION_CLOSED",
    });
    await client.close();
    await pendingAssertion;
    await waitingAssertion;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(network.sockets).toHaveLength(1);
    expect(client.connected).toBe(false);
  });
});
