import { afterEach, describe, expect, it, vi } from "vitest";

import { CollaborationSignalingAdapter } from "../../src/signaling/collaboration-signaling-adapter";
import type { CollaborationControlPlane } from "../../src/signaling/collaboration-signaling-adapter";
import {
  COLLABORATION_CHANNEL_ID,
  COLLABORATION_SERVICE_SUBSCRIBER_ID,
} from "../../src/identity";
import type {
  CollaborationNotificationEnvelope,
  CollaborationRequestEnvelope,
} from "../../src/protocol";
import {
  MockNetwork,
  TEST_ENDPOINT,
  TEST_ENDPOINT_ID,
  TEST_PROVIDER,
  TEST_ROOM_ID,
  c2cEvent,
  flushWrites,
  openAndRegister,
  registerReply,
  testConfig,
} from "./mock-signaling";

function controlPlane(): CollaborationControlPlane {
  return {
    handleNotification: vi.fn(() => []),
    handleRequest: vi.fn(() => []),
    sweepTimeouts: vi.fn(() => []),
    syncParticipants: vi.fn(() => []),
  };
}

function createRequest(): CollaborationRequestEnvelope {
  return {
    v: 1,
    endpointId: TEST_ENDPOINT_ID,
    request: { id: TEST_ROOM_ID, op: "room.create" },
  };
}

function createNotification(): CollaborationNotificationEnvelope {
  return {
    v: 1,
    endpointId: TEST_ENDPOINT_ID,
    notification: {
      id: TEST_ROOM_ID,
      type: "room.leave",
      roomId: TEST_ROOM_ID,
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("CollaborationSignalingAdapter", () => {
  it("registers the fixed service identity and owns keepalive and actor timers", async () => {
    vi.useFakeTimers();
    const network = new MockNetwork();
    const control = controlPlane();
    const adapter = new CollaborationSignalingAdapter(testConfig(), control, {
      webSocketFactory: network.factory,
    });
    adapter.start();
    expect(network.sockets).toHaveLength(1);
    expect(network.handshakes[0]?.options.headers).toEqual({
      Authorization: "Bearer service-token",
    });
    await openAndRegister(network.last(), COLLABORATION_SERVICE_SUBSCRIBER_ID);
    expect(network.last().sent[0]?.c2SEv?.register).toEqual({
      subscriberId: COLLABORATION_SERVICE_SUBSCRIBER_ID,
      channelId: COLLABORATION_CHANNEL_ID,
      visible: false,
      username: "",
    });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(control.sweepTimeouts).toHaveBeenCalledTimes(5);
    expect(network.last().sent.at(-1)?.c2SEv?.channelKeepAlive).toEqual({
      channelId: COLLABORATION_CHANNEL_ID,
      subscriberId: COLLABORATION_SERVICE_SUBSCRIBER_ID,
    });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(control.syncParticipants).toHaveBeenCalledTimes(1);

    adapter.close();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(network.sockets).toHaveLength(1);
    expect(control.sweepTimeouts).toHaveBeenCalledTimes(10);
    expect(control.syncParticipants).toHaveBeenCalledTimes(1);
  });

  it("rejects a non-hello first frame and reconnects after the configured delay", async () => {
    vi.useFakeTimers();
    const network = new MockNetwork();
    const adapter = new CollaborationSignalingAdapter(
      testConfig(),
      controlPlane(),
      { webSocketFactory: network.factory },
    );
    adapter.start();
    network.last().receive(
      c2cEvent({
        opaque: JSON.stringify(createRequest()),
        toSubscriber: COLLABORATION_SERVICE_SUBSCRIBER_ID,
      }),
    );
    await flushWrites();
    expect(network.last().readyState).toBe(3);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(network.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(network.sockets).toHaveLength(2);
    await openAndRegister(network.last(), COLLABORATION_SERVICE_SUBSCRIBER_ID);
    network.last().close(1006, "lost");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(network.sockets).toHaveLength(3);
    adapter.close();
  });

  it("reconnects when the socket drops just after the registration reply", async () => {
    vi.useFakeTimers();
    const network = new MockNetwork();
    const adapter = new CollaborationSignalingAdapter(
      testConfig(),
      controlPlane(),
      { webSocketFactory: network.factory },
    );
    adapter.start();
    const socket = network.last();
    socket.open();
    await flushWrites();
    socket.receive(
      registerReply(socket.lastSent(), COLLABORATION_SERVICE_SUBSCRIBER_ID),
    );
    // Deliberately close before connect().then runs its registration callback.
    socket.close(1006, "lost after registration");
    await flushWrites();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(network.sockets).toHaveLength(2);
    adapter.close();
  });

  it("answers only its own ARP address and reports expired unicast packets", async () => {
    const network = new MockNetwork();
    const control = controlPlane();
    const adapter = new CollaborationSignalingAdapter(testConfig(), control, {
      webSocketFactory: network.factory,
    });
    adapter.start();
    await openAndRegister(network.last(), COLLABORATION_SERVICE_SUBSCRIBER_ID);
    const socket = network.last();
    socket.receive({
      from: TEST_PROVIDER,
      to: {
        serviceId: "ff:ff:ff:ff:ff:ff",
        linkId: "ff:ff:ff:ff:ff:ff",
      },
      ttl: 63,
      msgId: "arp-request",
      broadcast: {
        arp: {
          operation: "request",
          channelId: COLLABORATION_CHANNEL_ID,
          subscriberId: COLLABORATION_SERVICE_SUBSCRIBER_ID,
        },
      },
    });
    await flushWrites();
    expect(socket.lastSent()).toMatchObject({
      to: TEST_PROVIDER,
      inReplyTo: "arp-request",
      broadcast: {
        arp: {
          operation: "reply",
          channelId: "",
          subscriberId: "",
          senderChannelId: COLLABORATION_CHANNEL_ID,
          senderSubscriberId: COLLABORATION_SERVICE_SUBSCRIBER_ID,
          epAddr: TEST_ENDPOINT,
        },
      },
    });

    const before = socket.sent.length;
    socket.receive(
      c2cEvent({
        opaque: JSON.stringify(createRequest()),
        toSubscriber: COLLABORATION_SERVICE_SUBSCRIBER_ID,
        ttl: 0,
      }),
    );
    await flushWrites();
    expect(control.handleRequest).not.toHaveBeenCalled();
    expect(socket.sent).toHaveLength(before + 1);
    expect(socket.lastSent().icmp?.error).toMatchObject({
      type: 11,
      code: 0,
      original: { msgId: "c2c-1", ttl: 0 },
    });
    adapter.close();
  });

  it("validates c2c provenance and emits ordered actor outputs", async () => {
    const network = new MockNetwork();
    const request = createRequest();
    const control = controlPlane();
    vi.mocked(control.handleRequest).mockReturnValue([
      {
        toSubscriber: "subscriber-1",
        endpointId: TEST_ENDPOINT_ID,
        envelope: {
          v: 1,
          endpointId: TEST_ENDPOINT_ID,
          response: {
            id: request.request.id,
            op: "room.create",
            ok: true,
            result: {
              roomId: TEST_ROOM_ID,
              createdAt: "2027-01-02T11:00:00.000Z",
            },
          },
        },
      },
    ]);
    const adapter = new CollaborationSignalingAdapter(testConfig(), control, {
      webSocketFactory: network.factory,
    });
    adapter.start();
    await openAndRegister(network.last(), COLLABORATION_SERVICE_SUBSCRIBER_ID);
    const socket = network.last();
    socket.receive(
      c2cEvent({
        opaque: JSON.stringify(request),
        toSubscriber: COLLABORATION_SERVICE_SUBSCRIBER_ID,
      }),
    );
    await flushWrites();
    expect(control.handleRequest).toHaveBeenCalledWith({
      fromUserId: "user-1",
      fromSubscriber: "subscriber-1",
      envelope: request,
    });
    expect(JSON.parse(socket.lastSent().c2CEv?.opaque ?? "{}")).toMatchObject({
      endpointId: TEST_ENDPOINT_ID,
      response: { id: request.request.id, op: "room.create", ok: true },
    });

    const calls = vi.mocked(control.handleRequest).mock.calls.length;
    socket.receive(
      c2cEvent({
        opaque: JSON.stringify(request),
        toSubscriber: COLLABORATION_SERVICE_SUBSCRIBER_ID,
        from: { userId: "attacker", userSessionId: "session", linkId: "link" },
      }),
    );
    socket.receive(
      c2cEvent({
        opaque: "not-json",
        toSubscriber: COLLABORATION_SERVICE_SUBSCRIBER_ID,
      }),
    );
    socket.receive(
      c2cEvent({
        opaque: JSON.stringify(request),
        toSubscriber: "another-service",
      }),
    );
    await flushWrites();
    expect(control.handleRequest).toHaveBeenCalledTimes(calls);
    adapter.close();
  });

  it("routes notifications to the actor without synthesizing a response", async () => {
    const network = new MockNetwork();
    const control = controlPlane();
    const notification = createNotification();
    const adapter = new CollaborationSignalingAdapter(testConfig(), control, {
      webSocketFactory: network.factory,
    });
    adapter.start();
    await openAndRegister(network.last(), COLLABORATION_SERVICE_SUBSCRIBER_ID);
    const socket = network.last();
    const sentBefore = socket.sent.length;
    socket.receive(
      c2cEvent({
        opaque: JSON.stringify(notification),
        toSubscriber: COLLABORATION_SERVICE_SUBSCRIBER_ID,
      }),
    );
    await flushWrites();
    expect(control.handleNotification).toHaveBeenCalledWith({
      fromUserId: "user-1",
      fromSubscriber: "subscriber-1",
      envelope: notification,
    });
    expect(control.handleRequest).not.toHaveBeenCalled();
    expect(socket.sent).toHaveLength(sentBefore);
    adapter.close();
  });
});
