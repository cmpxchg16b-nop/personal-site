export interface CollaborationConfig {
  readonly ssUrl: string;
  readonly jwt: string;
  readonly heartbeatTimeoutMs: number;
  readonly sweepIntervalMs: number;
  readonly participantSyncIntervalMs: number;
  readonly keepAliveIntervalMs: number;
  readonly reconnectIntervalMs: number;
  readonly registerReplyTimeoutMs: number;
  readonly maxRooms: number;
  readonly maxChatMessagesPerRoom: number;
}

export const DEFAULT_MAX_ROOMS = 1_024;
export const DEFAULT_MAX_CHAT_MESSAGES_PER_ROOM = 1_000;

export const DEFAULT_COLLABORATION_TIMINGS = {
  heartbeatTimeoutMs: 15_000,
  sweepIntervalMs: 1_000,
  participantSyncIntervalMs: 10_000,
  keepAliveIntervalMs: 5_000,
  reconnectIntervalMs: 2_000,
  registerReplyTimeoutMs: 5_000,
} as const;

type Environment = Readonly<Record<string, string | undefined>>;

function required(env: Environment, name: string): string {
  const value = env[name]?.trim() ?? "";
  if (value === "") throw new Error(`${name} is required`);
  return value;
}

function milliseconds(
  env: Environment,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(
      `${name} must be a positive integer number of milliseconds`,
    );
  }
  return value;
}

function positiveInteger(
  env: Environment,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

export function loadCollaborationConfig(
  env: Environment = process.env,
): CollaborationConfig {
  const ssUrl = required(env, "COLLABORATION_SS_URL");
  let parsed: URL;
  try {
    parsed = new URL(ssUrl);
  } catch {
    throw new Error("COLLABORATION_SS_URL must be a valid WebSocket URL");
  }
  if (parsed.protocol !== "ws:" && parsed.protocol !== "wss:") {
    throw new Error("COLLABORATION_SS_URL must use ws:// or wss://");
  }
  return {
    ssUrl,
    jwt: required(env, "COLLABORATION_JWT"),
    heartbeatTimeoutMs: milliseconds(
      env,
      "COLLABORATION_HEARTBEAT_TIMEOUT_MS",
      DEFAULT_COLLABORATION_TIMINGS.heartbeatTimeoutMs,
    ),
    sweepIntervalMs: milliseconds(
      env,
      "COLLABORATION_SWEEP_INTERVAL_MS",
      DEFAULT_COLLABORATION_TIMINGS.sweepIntervalMs,
    ),
    participantSyncIntervalMs: milliseconds(
      env,
      "COLLABORATION_PARTICIPANT_SYNC_INTERVAL_MS",
      DEFAULT_COLLABORATION_TIMINGS.participantSyncIntervalMs,
    ),
    keepAliveIntervalMs: milliseconds(
      env,
      "COLLABORATION_KEEP_ALIVE_INTERVAL_MS",
      DEFAULT_COLLABORATION_TIMINGS.keepAliveIntervalMs,
    ),
    reconnectIntervalMs: milliseconds(
      env,
      "COLLABORATION_RECONNECT_INTERVAL_MS",
      DEFAULT_COLLABORATION_TIMINGS.reconnectIntervalMs,
    ),
    registerReplyTimeoutMs: milliseconds(
      env,
      "COLLABORATION_REGISTER_REPLY_TIMEOUT_MS",
      DEFAULT_COLLABORATION_TIMINGS.registerReplyTimeoutMs,
    ),
    maxRooms: positiveInteger(
      env,
      "COLLABORATION_MAX_ROOMS",
      DEFAULT_MAX_ROOMS,
    ),
    maxChatMessagesPerRoom: positiveInteger(
      env,
      "COLLABORATION_MAX_CHAT_MESSAGES_PER_ROOM",
      DEFAULT_MAX_CHAT_MESSAGES_PER_ROOM,
    ),
  };
}
