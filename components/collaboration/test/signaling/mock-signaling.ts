import { EventEmitter } from "node:events";

import type { CollaborationConfig } from "../../src/config";
import { COLLABORATION_CHANNEL_ID } from "../../src/identity";
import type {
  EPAddr,
  SignalingEvent,
  SignalingWebSocketFactory,
  SignalingWebSocketOptions,
} from "../../src/signaling/connection";

export const TEST_ENDPOINT_ID = "11111111-1111-4111-8111-111111111111";
export const TEST_ROOM_ID = "22222222-2222-4222-8222-222222222222";
export const TEST_ENDPOINT: EPAddr = {
  userId: "user-1",
  userSessionId: "session-1",
  linkId: "link-1",
};
export const TEST_PROVIDER: EPAddr = {
  serviceId: "signaling-service",
  linkId: "provider-1",
};

export class MockSocket extends EventEmitter {
  readyState = 0;
  readonly sent: SignalingEvent[] = [];
  sendError: Error | undefined;

  send(data: string, callback?: (error?: Error | null) => void): void {
    if (this.sendError !== undefined) {
      callback?.(this.sendError);
      return;
    }
    this.sent.push(JSON.parse(data) as SignalingEvent);
    // Match ws: successful sends invoke the callback with null.
    callback?.(null);
  }

  close(code = 1000, reason = "closed"): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", code, Buffer.from(reason));
  }

  terminate(): void {
    this.close(1006, "terminated");
  }

  open(hello: SignalingEvent = endpointHello()): void {
    this.readyState = 1;
    this.emit("open");
    this.receive(hello);
  }

  receive(event: SignalingEvent, isBinary = false): void {
    this.emit("message", JSON.stringify(event), isBinary);
  }

  lastSent(): SignalingEvent {
    const event = this.sent.at(-1);
    if (event === undefined) throw new Error("no sent event");
    return event;
  }
}

export class MockNetwork {
  readonly sockets: MockSocket[] = [];
  readonly handshakes: Array<{
    url: string;
    options: SignalingWebSocketOptions;
  }> = [];
  readonly factory: SignalingWebSocketFactory = (url, options) => {
    const socket = new MockSocket();
    this.sockets.push(socket);
    this.handshakes.push({ url, options });
    return socket;
  };

  last(): MockSocket {
    const socket = this.sockets.at(-1);
    if (socket === undefined) throw new Error("no WebSocket created");
    return socket;
  }
}

export function endpointHello(
  endpoint: EPAddr = TEST_ENDPOINT,
  provider: EPAddr = TEST_PROVIDER,
): SignalingEvent {
  return {
    from: provider,
    to: endpoint,
    ttl: 64,
    msgId: "hello-1",
    s2CEv: { endpoint },
  };
}

export function registerReply(
  request: SignalingEvent,
  subscriberId: string,
  endpoint: EPAddr = TEST_ENDPOINT,
  provider: EPAddr = TEST_PROVIDER,
): SignalingEvent {
  return {
    from: provider,
    to: endpoint,
    ttl: 63,
    msgId: `reply-${request.msgId}`,
    inReplyTo: request.msgId,
    s2CEv: {
      registerResult: {
        channelId: COLLABORATION_CHANNEL_ID,
        subscriberId,
        visible: false,
      },
    },
  };
}

export function c2cEvent(input: {
  opaque: string;
  fromUserId?: string;
  fromSubscriber?: string;
  toSubscriber: string;
  from?: EPAddr;
  to?: EPAddr;
  ttl?: number;
}): SignalingEvent {
  return {
    from: input.from ?? TEST_PROVIDER,
    to: input.to ?? TEST_ENDPOINT,
    ttl: input.ttl ?? 63,
    msgId: "c2c-1",
    c2CEv: {
      channelId: COLLABORATION_CHANNEL_ID,
      fromUserId: input.fromUserId ?? "user-1",
      fromSubscriber: input.fromSubscriber ?? "subscriber-1",
      toSubscriber: input.toSubscriber,
      opaque: input.opaque,
    },
  };
}

export function testConfig(
  overrides: Partial<CollaborationConfig> = {},
): CollaborationConfig {
  return {
    ssUrl: "ws://127.0.0.1/api/ss/ws",
    jwt: "service-token",
    heartbeatTimeoutMs: 15_000,
    sweepIntervalMs: 1_000,
    participantSyncIntervalMs: 10_000,
    keepAliveIntervalMs: 5_000,
    reconnectIntervalMs: 2_000,
    registerReplyTimeoutMs: 5_000,
    maxRooms: 1_024,
    maxChatMessagesPerRoom: 1_000,
    ...overrides,
  };
}

export async function flushWrites(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

export async function openAndRegister(
  socket: MockSocket,
  subscriberId: string,
): Promise<SignalingEvent> {
  socket.open();
  await flushWrites();
  const request = socket.lastSent();
  socket.receive(registerReply(request, subscriberId));
  await flushWrites();
  return request;
}
