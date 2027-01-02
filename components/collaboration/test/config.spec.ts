import { describe, expect, it } from "vitest";
import {
  DEFAULT_COLLABORATION_TIMINGS,
  DEFAULT_MAX_CHAT_MESSAGES_PER_ROOM,
  DEFAULT_MAX_ROOMS,
  loadCollaborationConfig,
} from "../src/config";

const required = {
  COLLABORATION_SS_URL: "ws://127.0.0.1:8080/api/ss/ws",
  COLLABORATION_JWT: "secret",
};

describe("loadCollaborationConfig", () => {
  it("loads defaults and explicit millisecond timings", () => {
    expect(loadCollaborationConfig(required)).toMatchObject(
      DEFAULT_COLLABORATION_TIMINGS,
    );
    expect(
      loadCollaborationConfig({
        ...required,
        COLLABORATION_HEARTBEAT_TIMEOUT_MS: "450",
        COLLABORATION_SWEEP_INTERVAL_MS: "50",
        COLLABORATION_PARTICIPANT_SYNC_INTERVAL_MS: "100",
      }),
    ).toMatchObject({
      heartbeatTimeoutMs: 450,
      sweepIntervalMs: 50,
      participantSyncIntervalMs: 100,
    });
    expect(loadCollaborationConfig(required).maxRooms).toBe(DEFAULT_MAX_ROOMS);
    expect(loadCollaborationConfig(required).maxChatMessagesPerRoom).toBe(
      DEFAULT_MAX_CHAT_MESSAGES_PER_ROOM,
    );
    expect(
      loadCollaborationConfig({ ...required, COLLABORATION_MAX_ROOMS: "7" })
        .maxRooms,
    ).toBe(7);
    expect(
      loadCollaborationConfig({
        ...required,
        COLLABORATION_MAX_CHAT_MESSAGES_PER_ROOM: "5",
      }).maxChatMessagesPerRoom,
    ).toBe(5);
  });

  it.each([
    [{}, "COLLABORATION_SS_URL"],
    [
      { ...required, COLLABORATION_SS_URL: "http://localhost" },
      "ws:// or wss://",
    ],
    [{ ...required, COLLABORATION_JWT: "" }, "COLLABORATION_JWT"],
    [
      { ...required, COLLABORATION_HEARTBEAT_TIMEOUT_MS: "0" },
      "positive integer",
    ],
    [
      { ...required, COLLABORATION_SWEEP_INTERVAL_MS: "1.5" },
      "positive integer",
    ],
    [{ ...required, COLLABORATION_MAX_ROOMS: "0" }, "positive integer"],
    [
      { ...required, COLLABORATION_MAX_CHAT_MESSAGES_PER_ROOM: "0" },
      "positive integer",
    ],
  ])("rejects invalid configuration %#", (env, message) => {
    expect(() => loadCollaborationConfig(env)).toThrow(message);
  });
});
