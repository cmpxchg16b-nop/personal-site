import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { CollaborationClient } from "../../src/client/collaboration-client";
import type { CollaborationParticipant } from "../../src/protocol";
import {
  loginVisitor,
  startCollaborationTopology,
  type CollaborationTopology,
} from "./topology";

describe("collaboration headless end-to-end", () => {
  let topology: CollaborationTopology | undefined;
  const clients: CollaborationClient[] = [];

  async function endpoint(): Promise<CollaborationClient> {
    if (topology === undefined) throw new Error("topology is not running");
    const client = new CollaborationClient({
      ssUrl: topology.ssUrl,
      cookie: await loginVisitor(topology.baseUrl),
      requestTimeoutMs: 5_000,
    });
    clients.push(client);
    await client.connect();
    return client;
  }

  beforeAll(async () => {
    topology = await startCollaborationTopology();
  });

  afterAll(async () => {
    await Promise.allSettled(clients.map((client) => client.close()));
    await topology?.stop();
  });

  afterEach(({ task }) => {
    if (task.result?.state === "fail") {
      console.error(
        `collaboration topology logs:\n${topology?.logs() ?? "not running"}`,
      );
    }
  });

  it("runs rooms, membership, heartbeats and text chat through the real relay", async () => {
    const owner = await endpoint();
    const second = await endpoint();
    const third = await endpoint();
    const outsider = await endpoint();

    const { roomId } = await owner.createRoom();
    expect(roomId).toMatch(/^[0-9a-f-]{36}$/);
    expect((await owner.listParticipants(roomId)).participants).toEqual([]);

    await expect(second.endRoom(roomId)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });

    const ownerJoin = await owner.joinRoom(roomId, "owner");
    expect(ownerJoin.participant.displayName).toBe("owner");
    expect(ownerJoin.heartbeatIntervalMs).toBeLessThanOrEqual(
      ownerJoin.heartbeatTimeoutMs,
    );
    const firstList = await owner.waitForEvent(
      "room.participants",
      (event) => event.roomId === roomId && event.participants.length === 1,
    );
    expect(firstList.participants[0]?.participantId).toBe(owner.endpointId);

    await Promise.all([
      second.joinRoom(roomId, "second"),
      third.joinRoom(roomId, "third"),
    ]);
    for (const client of [owner, second, third]) {
      const list = await client.waitForEvent(
        "room.participants",
        (event) => event.roomId === roomId && event.participants.length === 3,
      );
      expect(
        list.participants
          .map(
            (participant: CollaborationParticipant) =>
              participant.participantId,
          )
          .sort(),
      ).toEqual([owner.endpointId, second.endpointId, third.endpointId].sort());
      for (const participant of list.participants) {
        expect(typeof participant.userId).toBe("string");
        expect(typeof participant.displayName).toBe("string");
        expect(typeof participant.joinedAt).toBe("string");
        expect(typeof participant.lastHeartbeatAt).toBe("string");
      }
    }

    const queried = await outsider.listParticipants(roomId);
    expect(queried.participants).toHaveLength(3);
    const periodic = await second.waitForEvent(
      "room.participants",
      (event) =>
        event.roomId === roomId &&
        event.reason === "periodic" &&
        event.participants.length === 3,
    );
    expect(periodic.revision).toBeGreaterThanOrEqual(queried.revision);

    const other = await second.createRoom();
    await expect(second.joinRoom(other.roomId)).rejects.toMatchObject({
      code: "ALREADY_IN_ROOM",
    });
    await second.endRoom(other.roomId);

    await expect(
      outsider.sendChat(roomId, "not a member"),
    ).rejects.toMatchObject({ code: "NOT_IN_ROOM" });
    await expect(
      owner.sendChat(roomId, "{}", "application/json"),
    ).rejects.toMatchObject({ code: "UNSUPPORTED_MIME_TYPE" });
    const sent = await owner.sendChat(roomId, "hello room");
    for (const client of [owner, second, third]) {
      const message = await client.waitForEvent(
        "chat.message",
        (event) => event.messageId === sent.messageId,
      );
      expect(message).toEqual(
        expect.objectContaining({
          roomId,
          mimeType: "text/plain",
          text: "hello room",
        }),
      );
      expect(message.sender.participantId).toBe(owner.endpointId);
    }

    third.stopHeartbeat();
    const afterTimeout = await owner.waitForEvent(
      "room.participants",
      (event) =>
        event.roomId === roomId &&
        event.reason === "timeout" &&
        event.participants.length === 2,
      6_000,
    );
    expect(
      afterTimeout.participants.map((participant) => participant.participantId),
    ).not.toContain(third.endpointId);
    await expect(third.heartbeat(roomId)).rejects.toMatchObject({
      code: "NOT_IN_ROOM",
    });

    await owner.endRoom(roomId);
    for (const client of [owner, second]) {
      const ended = await client.waitForEvent(
        "room.ended",
        (event) => event.roomId === roomId,
      );
      expect(ended.reason).toBe("deleted");
    }
    await expect(owner.listParticipants(roomId)).rejects.toMatchObject({
      code: "ROOM_NOT_FOUND",
    });
  });

  it("keeps a member online after losing one heartbeat request", async () => {
    if (topology === undefined) throw new Error("topology is not running");
    let droppedRequests = 0;
    let forwardedHeartbeats = 0;
    const client = new CollaborationClient({
      ssUrl: topology.ssUrl,
      cookie: await loginVisitor(topology.baseUrl),
      requestTimeoutMs: 5_000,
      webSocketFactory: (url, options) => {
        const socket = new WebSocket(url, { headers: options.headers });
        const send = socket.send.bind(socket);
        socket.send = ((data: string, callback?: (error?: Error) => void) => {
          if (data.includes("participant.heartbeat")) {
            if (droppedRequests === 0) {
              droppedRequests += 1;
              callback?.();
              return;
            }
            forwardedHeartbeats += 1;
          }
          send(data, callback);
        }) as typeof socket.send;
        return socket;
      },
    });
    clients.push(client);
    await client.connect();
    const { roomId } = await client.createRoom();
    await client.joinRoom(roomId, "heartbeat-survivor");

    const deadline = Date.now() + 4_000;
    while (forwardedHeartbeats < 2 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    expect(droppedRequests).toBe(1);
    expect(forwardedHeartbeats).toBeGreaterThanOrEqual(2);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const snapshot = await client.listParticipants(roomId);
    expect(
      snapshot.participants.map((participant) => participant.participantId),
    ).toContain(client.endpointId);
    await client.endRoom(roomId);
  });
});
