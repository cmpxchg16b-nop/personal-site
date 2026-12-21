// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createLyricsDocument } from "../data/document";
import type { AudioTrackData } from "../data/track";
import type { KaraokeLineRecord } from "../data/types";
import {
  FakeAudioBuffer,
  FakeAudioContext,
  FakeDataChannel,
  FakeMediaStream,
  FakePeerConnection,
} from "../testing/fakeRtc";
import { LoopbackKaraokeSession } from "./loopback";
import type { DemoSong } from "./song";

function line(
  id: string,
  start: number,
  cue?: { at: number; out: [number, number] },
): KaraokeLineRecord {
  return {
    type: "line",
    id,
    start,
    text: "甲乙",
    anchors: [{ t: start + 1, p: 2 }],
    ...(cue === undefined ? {} : { cue }),
  };
}

const LINES = [
  line("l1", 3.2, { at: 0, out: [1, 2] }),
  line("l2", 6),
  line("l3", 12),
  line("l4", 18),
];

const TRACK: AudioTrackData = {
  sampleRate: 22050,
  duration: 30,
  samples: new Float32Array(8),
};

const SONG: DemoSong = {
  lyrics: createLyricsDocument({ id: "s1", title: "T", lines: LINES }),
  melody: [],
  sampleRate: 22050,
  melodyAt: () => null,
  render: async () => TRACK,
};

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

function fakes(session: LoopbackKaraokeSession) {
  const senderPc = session.sender.peer.pc as unknown as FakePeerConnection;
  const receiverPc = session.receiver.peer.pc as unknown as FakePeerConnection;
  return { senderPc, receiverPc, channel: senderPc.localChannels[0] };
}

/** A session that has finished negotiating, with its channel still closed. */
async function connected(song: DemoSong = SONG) {
  const session = new LoopbackKaraokeSession(song);
  session.start();
  await settle();
  return { session, ...fakes(session) };
}

/** The sender's AudioContext: the one that started a buffer source. */
function senderContext(): FakeAudioContext {
  const ctx = FakeAudioContext.instances.find((each) => each.lastStart !== null);
  if (ctx === undefined) throw new Error("the sender has not started its audio");
  return ctx;
}

beforeEach(() => {
  FakePeerConnection.reset();
  FakeAudioContext.reset();
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioBuffer", FakeAudioBuffer);
  vi.stubGlobal("MediaStream", FakeMediaStream);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
    Promise.resolve(),
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval"],
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("LoopbackKaraokeSession", () => {
  it("negotiates both ends against each other", async () => {
    const { session, senderPc, receiverPc, channel } = await connected();
    expect(receiverPc.remoteDescription).toEqual({
      type: "offer",
      sdp: "offer-2",
    });
    expect(senderPc.remoteDescription).toEqual({
      type: "answer",
      sdp: "answer-1",
    });
    expect(channel).toBeInstanceOf(FakeDataChannel);
    expect(session.getSnapshot()).toEqual({
      connection: "connecting",
      channelOpen: false,
      transport: "idle",
      preparing: false,
    });
    expect(session.source).toBe(session.receiver.source);
    expect(session.log).toEqual([]);
  });

  it("plays: the receiver gets the song, the first batch and the transport", async () => {
    const { session, channel } = await connected();
    const changes: string[] = [];
    session.subscribe(() =>
      changes.push(
        `${session.getSnapshot().transport}:${session.getSnapshot().channelOpen}`,
      ),
    );

    session.play();
    await settle();
    channel.open();
    await settle();

    const snapshot = session.source.getSnapshot();
    expect(snapshot.status).toBe("playing");
    expect(snapshot.song?.id).toBe("s1");
    expect(snapshot.lines.map((each) => each.id)).toEqual(["l1", "l2"]);
    expect(session.getSnapshot()).toMatchObject({
      channelOpen: true,
      transport: "playing",
      preparing: false,
    });
    expect(changes).toContain("playing:true");

    // The audio reaches the receiver's AudioContext.
    expect(FakeAudioContext.instances).toHaveLength(2);
    expect(session.receiver.audioState).toBe("running");
    expect(session.diagnostics()).toMatchObject({
      audioState: "running",
      sampleRate: 48000,
      validRecords: 4,
      rejectedRecords: 0,
      // The song header, the first batch, the transport — and the echo of
      // the receiver's first ping.
      sentMessages: 4,
      receivedMessages: 4,
      batchesSent: 1,
      totalBatches: 3,
    });
  });

  it("keeps the receiver supplied as the song goes on", async () => {
    const { session, channel } = await connected();
    session.play();
    await settle();
    channel.open();
    await settle();
    expect(session.source.getSnapshot().lines.map((each) => each.id)).toEqual([
      "l1",
      "l2",
    ]);

    // l3 takes the stage at 12s and l4 at 18s: their batches (one line,
    // then two) are due eight seconds ahead, at 4s and at 10s.
    senderContext().currentTime = 4;
    vi.advanceTimersByTime(250);
    await settle();
    expect(session.source.getSnapshot().lines.map((each) => each.id)).toEqual([
      "l1",
      "l2",
      "l3",
    ]);
    expect(session.sender.batchesSent).toBe(2);

    senderContext().currentTime = 10;
    vi.advanceTimersByTime(250);
    await settle();
    expect(session.source.getSnapshot().lines.map((each) => each.id)).toEqual([
      "l1",
      "l2",
      "l3",
      "l4",
    ]);
    expect(session.sender.batchesSent).toBe(3);
  });

  it("pauses, stops and starts over", async () => {
    const { session, channel } = await connected();
    session.play();
    await settle();
    channel.open();
    await settle();
    senderContext().currentTime = 7.5;

    session.pause();
    await settle();
    expect(session.source.getSnapshot().status).toBe("paused");
    expect(session.source.time()).toBeCloseTo(7.5, 3);

    session.stop();
    await settle();
    expect(session.source.getSnapshot().status).toBe("stopped");
    expect(session.source.time()).toBeCloseTo(0, 9);

    session.play();
    await settle();
    expect(session.source.getSnapshot().status).toBe("playing");
    // A new song header reached the receiver: the old lines were dropped.
    expect(
      session.log.filter(
        (entry) =>
          entry.direction === "in" && entry.text.includes('"type":"song"'),
      ),
    ).toHaveLength(2);
  });

  it("seeks while paused", async () => {
    const { session, channel } = await connected();
    channel.open();
    session.seek(13);
    await settle();
    expect(session.source.getSnapshot().status).toBe("paused");
    expect(session.source.time()).toBeCloseTo(13, 9);
    expect(session.source.getSnapshot().lines.map((each) => each.id)).toEqual([
      "l1",
      "l2",
      "l3",
      "l4",
    ]);
  });

  it("seeks to where the receiver hears, not to where the sender plays", async () => {
    const { session, channel } = await connected();
    channel.open();
    // The receiver draws behind the sender by the audio latency.
    session.receiver.clock.setLatency(0.1);
    session.seek(13);
    await settle();
    expect(session.sender.time()).toBeCloseTo(13.1, 9);
    expect(session.source.time()).toBeCloseTo(13, 9);
  });

  it("logs both directions, and marks a rejected record", async () => {
    const bad = new LoopbackKaraokeSession({
      ...SONG,
      lyrics: createLyricsDocument({
        id: "s1",
        title: "T",
        lines: [line("l1", 0), { ...line("l2", 6), anchors: [] }],
        batchSizes: [2],
      }),
    });
    bad.start();
    await settle();
    const { channel } = fakes(bad);
    channel.open();
    bad.seek(0);
    await settle();

    expect(bad.log.map((entry) => entry.direction)).toEqual([
      "out",
      "out",
      "out",
      "out",
      "in",
      "in",
      "in",
      "in",
    ]);
    const rejected = bad.log.filter((entry) => entry.error !== null);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].text).toContain('"anchors":[]');
    expect(bad.source.getSnapshot().lines.map((each) => each.id)).toEqual(["l1"]);
    bad.dispose();
  });

  it("stops the receiver when the sender's channel closes", async () => {
    const { session, channel } = await connected();
    session.play();
    await settle();
    channel.open();
    await settle();
    expect(session.source.getSnapshot().status).toBe("playing");

    channel.close();
    expect(session.source.getSnapshot().status).toBe("stopped");
    expect(session.getSnapshot().channelOpen).toBe(false);
  });

  it("tears both ends down, and a disposed session stays quiet", async () => {
    const { session, senderPc, receiverPc } = await connected();
    session.play();
    await settle();
    session.dispose();

    expect(senderPc.closed).toBe(true);
    expect(receiverPc.closed).toBe(true);
    expect(FakeAudioContext.instances.every((ctx) => ctx.closed)).toBe(true);
    expect(session.sender.transport).toBe("playing");

    const before = session.log.length;
    session.play();
    session.seek(5);
    session.dispose();
    await settle();
    expect(session.log).toHaveLength(before);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("survives being created, started and disposed twice over (Strict Mode)", async () => {
    const first = await connected();
    first.session.play();
    await settle();
    first.session.dispose();

    const second = await connected();
    second.channel.open();
    second.session.play();
    await settle();

    // The first pair is gone; the second carries on by itself.
    expect(first.senderPc.closed).toBe(true);
    expect(first.receiverPc.closed).toBe(true);
    expect(second.receiverPc.closed).toBe(false);
    expect(second.session.source.getSnapshot().status).toBe("playing");
    expect(
      second.session.source.getSnapshot().lines.map((each) => each.id),
    ).toEqual(["l1", "l2"]);
    second.session.dispose();
  });

  it("does nothing once disposed", async () => {
    const session = new LoopbackKaraokeSession(SONG);
    session.dispose();
    session.start();
    await settle();
    const pc = session.sender.peer.pc as unknown as FakePeerConnection;
    expect(pc.transceivers).toEqual([]);
    expect(pc.localDescription).toBeNull();
    expect(session.sender.transport).toBe("idle");
  });
});
