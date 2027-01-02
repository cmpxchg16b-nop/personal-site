import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { CollaborationClient } from "../../src/client/collaboration-client";
import type {
  CollaborationChatMessage,
  CollaborationParticipant,
} from "../../src/protocol";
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

  async function readAllHistory(
    client: CollaborationClient,
    roomId: string,
  ): Promise<CollaborationChatMessage[]> {
    const messages: CollaborationChatMessage[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listChatHistory(roomId, {
        limit: 2,
        ...(cursor !== undefined ? { cursor } : {}),
      });
      messages.push(...page.messages);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return messages;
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
      const event = await client.waitForEvent(
        "chat.message",
        (event) => event.message.id === sent.message.id,
      );
      expect(event.message).toEqual(sent.message);
      expect(event.message).toEqual(
        expect.objectContaining({
          roomId,
          senderId: owner.endpointId,
          content: { mimeType: "text/plain", text: "hello room" },
        }),
      );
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

  it("paginates concurrent chat and preserves history across leave and rejoin", async () => {
    const owner = await endpoint();
    const second = await endpoint();
    const outsider = await endpoint();
    const { roomId } = await owner.createRoom();
    await owner.joinRoom(roomId, "history-owner");
    const secondJoin = await second.joinRoom(roomId, "history-second");

    await expect(
      outsider.listChatHistory(roomId, { limit: 2 }),
    ).rejects.toMatchObject({ code: "NOT_IN_ROOM" });

    const sent = await Promise.all([
      owner.sendChat(roomId, "owner-1"),
      second.sendChat(roomId, "second-1"),
      owner.sendChat(roomId, "owner-2"),
      second.sendChat(roomId, "second-2"),
      owner.sendChat(roomId, "owner-3"),
    ]);
    const messages = sent.map((result) => result.message);
    expect(
      messages.map((message) => message.serialNo).sort((a, b) => a - b),
    ).toEqual([1, 2, 3, 4, 5]);
    expect(new Set(messages.map((message) => message.id)).size).toBe(5);
    expect(messages.map((message) => message.content.text).sort()).toEqual([
      "owner-1",
      "owner-2",
      "owner-3",
      "second-1",
      "second-2",
    ]);
    for (const client of [owner, second]) {
      for (const message of messages) {
        const event = await client.waitForEvent(
          "chat.message",
          (candidate) => candidate.message.id === message.id,
        );
        expect(event.message).toEqual(message);
      }
    }

    await expect(owner.sendChat(roomId, "over-limit")).rejects.toMatchObject({
      code: "ROOM_CHAT_LIMIT_REACHED",
    });

    const firstPage = await owner.listChatHistory(roomId, { limit: 2 });
    expect(firstPage.messages.map((message) => message.serialNo)).toEqual([
      5, 4,
    ]);
    expect(firstPage.nextCursor).toEqual(expect.any(String));
    const secondPage = await owner.listChatHistory(roomId, {
      limit: 2,
      ...(firstPage.nextCursor !== undefined
        ? { cursor: firstPage.nextCursor }
        : {}),
    });
    expect(secondPage.messages.map((message) => message.serialNo)).toEqual([
      3, 2,
    ]);
    expect(secondPage.nextCursor).toEqual(expect.any(String));
    const lastPage = await owner.listChatHistory(roomId, {
      limit: 2,
      ...(secondPage.nextCursor !== undefined
        ? { cursor: secondPage.nextCursor }
        : {}),
    });
    expect(lastPage.messages.map((message) => message.serialNo)).toEqual([1]);
    expect(lastPage.nextCursor).toBeUndefined();
    const pagedMessages = [
      ...firstPage.messages,
      ...secondPage.messages,
      ...lastPage.messages,
    ];
    expect(pagedMessages.map((message) => message.serialNo)).toEqual([
      5, 4, 3, 2, 1,
    ]);
    expect(new Set(pagedMessages.map((message) => message.id))).toEqual(
      new Set(messages.map((message) => message.id)),
    );

    await second.leaveRoom(roomId);
    const leave = await owner.waitForEvent(
      "room.participants",
      (event) =>
        event.roomId === roomId &&
        event.reason === "leave" &&
        event.participants.length === 1,
    );
    expect(
      leave.participants.map((participant) => participant.participantId),
    ).toEqual([owner.endpointId]);
    expect(leave.leavingParticippant).toEqual(
      expect.objectContaining({
        participantId: second.endpointId,
        userId: secondJoin.participant.userId,
        displayName: "history-second",
        joinedAt: secondJoin.participant.joinedAt,
        lastHeartbeatAt: expect.any(String) as string,
      }),
    );
    await expect(second.listChatHistory(roomId)).rejects.toMatchObject({
      code: "NOT_IN_ROOM",
    });

    await second.joinRoom(roomId, "history-second-returned");
    const afterRejoin = await readAllHistory(second, roomId);
    expect(afterRejoin).toEqual(pagedMessages);
    await owner.endRoom(roomId);
    await second.waitForEvent("room.ended", (event) => event.roomId === roomId);
  });

  it("enforces maxRooms and releases capacity after ending a room", async () => {
    const owner = await endpoint();
    const first = await owner.createRoom();
    const second = await owner.createRoom();
    await expect(owner.createRoom()).rejects.toMatchObject({
      code: "ROOM_LIMIT_REACHED",
    });
    await owner.endRoom(second.roomId);
    const replacement = await owner.createRoom();
    expect(replacement.roomId).not.toBe(second.roomId);
    await owner.endRoom(first.roomId);
    await owner.endRoom(replacement.roomId);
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
