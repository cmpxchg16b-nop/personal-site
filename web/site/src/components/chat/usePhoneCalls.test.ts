import { describe, expect, it, vi } from "vitest";

vi.mock("react", () => ({
  useCallback: <T>(fn: T): T => fn,
  useEffect: () => {},
  useMemo: <T>(factory: () => T): T => factory(),
  useRef: <T>(initial: T) => ({ current: initial }),
  useState: <T>(initial: T): [T, () => void] => [initial, () => {}],
}));
vi.mock("@/api/ss/datachannel", () => import("../../api/ss/datachannel"));

import {
  DC_SIP_RESPONSE_OK,
  newSipDCMsg,
  type DCMsg,
} from "../../api/ss/datachannel";
import type { PeerSessions } from "../../api/ss/peersessions";
import type { ChatUser } from "../../api/ss/types";
import { conversationKey, type ConversationRef } from "./types";
import { usePhoneCalls } from "./usePhoneCalls";

const channelId = "main";
const me: ChatUser = {
  id: "self",
  name: "self",
  online: true,
  visible: true,
  channelId,
  subscriberId: "self",
};
const self = me.subscriberId!;

function invite(
  peer: string,
  callId: string,
  timestamp: number,
  incoming = false,
): DCMsg {
  return {
    ...newSipDCMsg(channelId, incoming ? peer : self, incoming ? self : peer, {
      callId,
      method: "INVITE",
      "X-Media": "voice",
      "X-Call-Status": "inviting",
    }),
    creationTimestamp: timestamp,
    echo: !incoming,
  };
}

function accept(
  peer: string,
  callId: string,
  timestamp: number,
  incoming = false,
): DCMsg {
  return {
    ...newSipDCMsg(channelId, incoming ? self : peer, incoming ? peer : self, {
      callId,
      response: DC_SIP_RESPONSE_OK,
    }),
    creationTimestamp: timestamp,
    echo: incoming,
  };
}

function hangup(peer: string, callId: string, timestamp: number): DCMsg {
  return {
    ...newSipDCMsg(channelId, self, peer, { callId, method: "BYE" }),
    creationTimestamp: timestamp,
    echo: true,
  };
}

function deriveCalls(messages: DCMsg[]) {
  // Deliberate direct invocation under the minimal hook runtime above.
  // eslint-disable-next-line react-hooks/rules-of-hooks
  return usePhoneCalls(
    me,
    { [channelId]: { wire: messages } },
    {} as PeerSessions,
    vi.fn(),
    null,
  ).calls;
}

function key(userId: string): string {
  const ref: ConversationRef = { kind: "dm", channelId, userId };
  return conversationKey(ref);
}

describe("usePhoneCalls accepted timestamps", () => {
  it("keeps each member's accepted time on that member's own call", () => {
    const calls = deriveCalls([
      invite("alice", "call-alice", 100),
      accept("alice", "call-alice", 150),
      invite("bob", "call-bob", 200),
      accept("bob", "call-bob", 260),
      invite("carol", "call-carol", 300),
    ]);

    expect(calls[key("alice")]).toMatchObject({
      callId: "call-alice",
      since: 100,
      acceptedAt: 150,
    });
    expect(calls[key("bob")]).toMatchObject({
      callId: "call-bob",
      since: 200,
      acceptedAt: 260,
    });
    expect(calls[key("carol")]).toMatchObject({
      callId: "call-carol",
      since: 300,
      acceptedAt: null,
    });
  });

  it("keeps the earliest 200 OK when a response is repeated", () => {
    const calls = deriveCalls([
      invite("alice", "call-alice", 100),
      accept("alice", "call-alice", 150),
      accept("alice", "call-alice", 180),
    ]);

    expect(calls[key("alice")]?.acceptedAt).toBe(150);
  });

  it.each([
    { direction: "outgoing", incoming: false },
    { direction: "incoming", incoming: true },
  ])(
    "uses the new dialog's accept time for an $direction call after a hangup",
    ({ incoming }) => {
      const peer = incoming ? "incoming-peer" : "outgoing-peer";
      const calls = deriveCalls([
        invite(peer, "old-call", 100, incoming),
        accept(peer, "old-call", 150, incoming),
        hangup(peer, "old-call", 200),
        invite(peer, "new-call", 1000, incoming),
        accept(peer, "new-call", 1100, incoming),
      ]);

      expect(calls[key(peer)]).toMatchObject({
        callId: "new-call",
        status: "accepted",
        incoming,
        since: 1000,
        acceptedAt: 1100,
      });
    },
  );
});
