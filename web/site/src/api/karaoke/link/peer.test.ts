import { beforeEach, describe, expect, it, vi } from "vitest";

import { KaraokePeer, type KaraokeSignal } from "./peer";
import {
  FakeDataChannel,
  FakePeerConnection,
  FakeTrack,
} from "../testing/fakeRtc";

const OFFER: RTCSessionDescriptionInit = { type: "offer", sdp: "offer" };
const ANSWER: RTCSessionDescriptionInit = { type: "answer", sdp: "answer" };
const CANDIDATE: RTCIceCandidateInit = {
  candidate: "candidate:1 1 udp 1 127.0.0.1 5000 typ host",
  sdpMid: "0",
  sdpMLineIndex: 0,
};

function fakeOf(peer: KaraokePeer): FakePeerConnection {
  return peer.pc as unknown as FakePeerConnection;
}

beforeEach(() => {
  FakePeerConnection.reset();
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
});

describe("KaraokePeer", () => {
  it("answers an offer and reports the answer", async () => {
    const peer = new KaraokePeer();
    const sent: KaraokeSignal[] = [];
    peer.onSignal = (signal) => sent.push(signal);

    await peer.acceptSignal({ description: OFFER });

    expect(fakeOf(peer).remoteDescription).toEqual(OFFER);
    expect(fakeOf(peer).localDescription?.type).toBe("answer");
    expect(sent).toEqual([{ description: { type: "answer", sdp: "answer-1" } }]);
  });

  it("applies an answer without answering back", async () => {
    const peer = new KaraokePeer();
    const sent: KaraokeSignal[] = [];
    peer.onSignal = (signal) => sent.push(signal);

    await peer.acceptSignal({ description: ANSWER });

    expect(fakeOf(peer).remoteDescription).toEqual(ANSWER);
    expect(sent).toEqual([]);
  });

  it("holds a candidate back until the description it belongs to is set", async () => {
    const peer = new KaraokePeer();
    const pc = fakeOf(peer);
    const add = vi.spyOn(pc, "addIceCandidate");

    const early = peer.acceptSignal({ candidate: CANDIDATE });
    const offer = peer.acceptSignal({ description: OFFER });
    const late = peer.acceptSignal({ candidate: CANDIDATE });
    await Promise.all([early, offer, late]);

    // In arrival order, and only after the offer.
    expect(add.mock.calls.map((call) => call[0])).toEqual([CANDIDATE, CANDIDATE]);
    expect(pc.remoteDescription).toEqual(OFFER);
  });

  it("ignores the end-of-candidates marker", async () => {
    const peer = new KaraokePeer();
    const add = vi.spyOn(fakeOf(peer), "addIceCandidate");
    await peer.acceptSignal({ description: OFFER });
    await peer.acceptSignal({ candidate: null });
    expect(add).not.toHaveBeenCalled();
  });

  it("applies messages one at a time, in call order", async () => {
    const peer = new KaraokePeer();
    const pc = fakeOf(peer);
    const order: string[] = [];
    vi.spyOn(pc, "setRemoteDescription").mockImplementation(async () => {
      await Promise.resolve();
      order.push("description");
    });
    vi.spyOn(pc, "addIceCandidate").mockImplementation(async () => {
      order.push("candidate");
    });

    const first = peer.acceptSignal({ description: OFFER });
    const second = peer.acceptSignal({ candidate: CANDIDATE });
    // The second is queued behind the first, not run alongside it.
    expect(order).toEqual([]);
    await first;
    await second;
    expect(order).toEqual(["description", "candidate"]);
  });

  it("reports a real failure to the caller", async () => {
    const peer = new KaraokePeer();
    vi.spyOn(fakeOf(peer), "setRemoteDescription").mockRejectedValue(
      new Error("bad description"),
    );
    await expect(peer.acceptSignal({ description: OFFER })).rejects.toThrow(
      "bad description",
    );
    // The queue survives the failure.
    await expect(peer.acceptSignal({ candidate: null })).resolves.toBeUndefined();
  });

  it("goes quiet when disposed in the middle of a negotiation", async () => {
    const peer = new KaraokePeer();
    const sent: KaraokeSignal[] = [];
    peer.onSignal = (signal) => sent.push(signal);
    const pc = fakeOf(peer);
    const describing: { release?: () => void } = {};
    vi.spyOn(pc, "setRemoteDescription").mockImplementation(
      async () =>
        new Promise<void>((resolve) => {
          describing.release = resolve;
        }),
    );

    const pending = peer.acceptSignal({ description: OFFER });
    peer.dispose();
    describing.release?.();

    // Disposed before the description landed: no answer, no rejection.
    await expect(pending).resolves.toBeUndefined();
    expect(sent).toEqual([]);
    expect(pc.closed).toBe(true);
    expect(peer.isDisposed).toBe(true);
  });

  it("stops emitting candidates, tracks and channels once disposed", async () => {
    const peer = new KaraokePeer();
    const pc = fakeOf(peer);
    const onSignal = vi.fn();
    const onTrack = vi.fn();
    const onDataChannel = vi.fn();
    peer.onSignal = onSignal;
    peer.onTrack = onTrack;
    peer.onDataChannel = onDataChannel;

    peer.dispose();
    pc.onicecandidate?.({ candidate: null });
    pc.ontrack?.({ track: new FakeTrack() });
    pc.ondatachannel?.({ channel: new FakeDataChannel("karaoke", true) });

    expect(onSignal).not.toHaveBeenCalled();
    expect(onTrack).not.toHaveBeenCalled();
    expect(onDataChannel).not.toHaveBeenCalled();
    // A message that was already on its way is dropped.
    await expect(peer.acceptSignal({ description: OFFER })).resolves.toBeUndefined();
    expect(pc.remoteDescription).toBeNull();
    // Disposing twice is harmless.
    peer.dispose();
  });

  it("passes tracks and channels on while it lives", () => {
    const peer = new KaraokePeer();
    const pc = fakeOf(peer);
    const track = new FakeTrack();
    const channel = new FakeDataChannel("karaoke", true);
    const onTrack = vi.fn();
    const onDataChannel = vi.fn();
    peer.onTrack = onTrack;
    peer.onDataChannel = onDataChannel;

    pc.ontrack?.({ track });
    pc.ondatachannel?.({ channel });

    expect(onTrack).toHaveBeenCalledWith({ track });
    expect(onDataChannel).toHaveBeenCalledWith(channel);
  });
});
