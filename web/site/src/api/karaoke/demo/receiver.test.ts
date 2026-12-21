// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KaraokeLogEntry } from "../data/channel";
import {
  DEFAULT_SLEW_GAIN,
  DEFAULT_SLEW_SECONDS,
  LATENCY_SLEW_SECONDS,
} from "../audio/clock";
import {
  FakeAudioContext,
  FakeDataChannel,
  FakeMediaStream,
  FakePeerConnection,
  FakeTrack,
} from "../testing/fakeRtc";
import { LoopbackKaraokeReceiver } from "./receiver";
import { near } from "../testing/near";

const SONG = '{"type":"song","id":"s1","title":"T","duration":30}';
const LINE_1 =
  '{"type":"line","id":"l1","start":3.2,"text":"甲乙","anchors":[{"t":4,"p":2}],"cue":{"at":0,"out":[1,2]}}';
const LINE_2 =
  '{"type":"line","id":"l2","start":8,"text":"丙丁","anchors":[{"t":9,"p":2}]}';

let now = 0;

function setup() {
  const log: KaraokeLogEntry[] = [];
  const receiver = new LoopbackKaraokeReceiver({
    onRecord: (entry) => log.push(entry),
  });
  const pc = receiver.peer.pc as unknown as FakePeerConnection;
  const channel = new FakeDataChannel("karaoke-lyrics", true);
  receiver.peer.onDataChannel?.(channel as unknown as RTCDataChannel);
  const send = (text: string) => channel.onmessage?.({ data: text });
  return { receiver, pc, channel, log, send };
}

beforeEach(() => {
  now = 0;
  FakePeerConnection.reset();
  FakeAudioContext.reset();
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("MediaStream", FakeMediaStream);
  vi.spyOn(performance, "now").mockImplementation(() => now * 1000);
  // jsdom has no media pipeline; play() and pause() are stubs here.
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
    Promise.resolve(),
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("LoopbackKaraokeReceiver", () => {
  it("starts idle, with a source a renderer can follow", () => {
    const { receiver } = setup();
    expect(receiver.source).toBe(receiver.store);
    expect(receiver.source.getSnapshot()).toMatchObject({
      status: "idle",
      song: null,
      lines: [],
    });
    expect(receiver.source.time()).toBeCloseTo(0, 9);
    expect(receiver.audioState).toBe("none");
    expect(receiver.analyser).toBeNull();
    expect(receiver.counters).toEqual({
      messages: 0,
      bytes: 0,
      validRecords: 0,
      rejectedRecords: 0,
      droppedFragments: 0,
    });
    expect(receiver.lastSyncError).toBe(0);
  });

  it("applies the records that arrive on its channel", () => {
    const { receiver, send, log } = setup();
    send(`${SONG}\n${LINE_1}\n${LINE_2}\n`);
    const snapshot = receiver.source.getSnapshot();
    expect(snapshot.song).toEqual({ id: "s1", title: "T", duration: 30 });
    expect(snapshot.lines.map((line) => [line.id, line.activateAt])).toEqual([
      ["l1", 0],
      ["l2", 8],
    ]);
    expect(receiver.counters).toMatchObject({
      messages: 1,
      validRecords: 3,
      rejectedRecords: 0,
    });
    expect(log.map((entry) => entry.seq)).toEqual([1, 2, 3]);
  });

  it("keeps a rejected record out of the store", () => {
    const { receiver, send, log } = setup();
    send(`${LINE_1}\n{"type":"line","id":"l2","start":1,"text":"丙","anchors":[]}\n`);
    expect(receiver.source.getSnapshot().lines.map((line) => line.id)).toEqual([
      "l1",
    ]);
    expect(receiver.counters.rejectedRecords).toBe(1);
    expect(log[1].error).toBe("line: anchors must be a non-empty array");
  });

  it("follows play, pause and stop, and the sender's clock records", () => {
    const { receiver, send } = setup();
    send('{"type":"transport","state":"playing","at":5}\n');
    now = 2;
    expect(receiver.source.getSnapshot().status).toBe("playing");
    expect(receiver.source.time()).toBeCloseTo(7, 10);

    // A small error starts without a jump, then slews towards its target.
    send('{"type":"clock","at":7.04}\n');
    expect(receiver.lastSyncError).toBeCloseTo(0.04, 10);
    expect(receiver.source.time()).toBeCloseTo(7, 10);
    now += DEFAULT_SLEW_SECONDS;
    expect(receiver.source.time()).toBeCloseTo(
      7 + DEFAULT_SLEW_SECONDS + 0.04 * DEFAULT_SLEW_GAIN,
      10,
    );

    send('{"type":"transport","state":"paused","at":7}\n');
    now = 30;
    expect(receiver.source.time()).toBeCloseTo(7, 9);
    send('{"type":"transport","state":"stopped","at":0}\n');
    expect(receiver.source.time()).toBeCloseTo(0, 9);
  });

  it("stops when the channel closes", () => {
    const { receiver, channel, send } = setup();
    send('{"type":"transport","state":"playing","at":5}\n');
    channel.close();
    expect(receiver.source.getSnapshot().status).toBe("stopped");
    expect(receiver.source.time()).toBeCloseTo(0, 9);
  });

  it("plays a track that arrives", () => {
    const { receiver, pc } = setup();
    pc.ontrack?.({ track: new FakeTrack() });
    expect(FakeAudioContext.instances).toHaveLength(0);
    receiver.unlockAudio();
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(receiver.audioState).toBe("running");
    expect(receiver.sampleRate).toBe(48000);
    expect(receiver.analyser).not.toBeNull();
    expect(receiver.readLevel()).toEqual({ rms: 0, peak: 0, dominantHz: 0 });

    receiver.setVolume(0.5);
    receiver.unlockAudio();
    expect(FakeAudioContext.instances).toHaveLength(1);
  });

  it("takes the measured audio latency off the lyric clock while playing", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { receiver, pc, channel, send } = setup();
    vi.spyOn(pc, "getStats").mockResolvedValue(
      new Map([
        [
          "inbound-0",
          {
            type: "inbound-rtp",
            kind: "audio",
            jitterBufferDelay: 2,
            jitterBufferEmittedCount: 100,
            packetsReceived: 50,
            packetsLost: 1,
          },
        ],
      ]),
    );
    receiver.unlockAudio();
    channel.open();
    send('{"type":"transport","state":"playing","at":10}\n');
    expect(receiver.source.time()).toBeCloseTo(10, 9);

    await vi.advanceTimersByTimeAsync(1000);
    expect(receiver.audioLatency).toMatchObject({
      jitterBuffer: near(0.02),
      output: near(0.02),
      packetsReceived: 50,
      packetsLost: 1,
    });
    expect(receiver.source.time()).toBeCloseTo(10, 10);
    FakeAudioContext.instances[0].currentTime = LATENCY_SLEW_SECONDS;
    expect(receiver.source.time()).toBeCloseTo(10 + LATENCY_SLEW_SECONDS - 0.04, 10);

    // A paused frame stays where it is when the estimate is refined.
    send('{"type":"transport","state":"paused","at":20}\n');
    await vi.advanceTimersByTimeAsync(2000);
    expect(receiver.source.time()).toBeCloseTo(19.96, 10);
  });

  it("survives statistics it cannot read", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { receiver, pc, channel } = setup();
    vi.spyOn(pc, "getStats").mockRejectedValue(new Error("no stats"));
    channel.open();
    await vi.advanceTimersByTimeAsync(1000);
    expect(warn).toHaveBeenCalledWith(
      "[karaoke] cannot read the inbound audio statistics",
      expect.any(Error),
    );
    expect(receiver.audioLatency.jitterBuffer).toBe(0);
  });

  it("closes everything and ignores what arrives afterwards", () => {
    const { receiver, pc, channel, send, log } = setup();
    send(`${SONG}\n`);
    receiver.unlockAudio();
    const listener = vi.fn();
    receiver.source.subscribe(listener);
    receiver.dispose();

    expect(pc.closed).toBe(true);
    expect(channel.readyState).toBe("closed");
    expect(FakeAudioContext.instances[0].closed).toBe(true);
    expect(receiver.audioState).toBe("none");

    send(LINE_1);
    receiver.unlockAudio();
    expect(receiver.source.getSnapshot().lines).toEqual([]);
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(log.map((entry) => entry.record?.type)).toEqual(["song"]);
    expect(listener).not.toHaveBeenCalled();

    // Disposing twice is harmless.
    receiver.dispose();
  });

  it("hands signaling messages to its peer", async () => {
    const { receiver } = setup();
    const sent: unknown[] = [];
    receiver.onSignal = (signal) => sent.push(signal);
    await receiver.acceptSignal({
      description: { type: "offer", sdp: "offer" },
    });
    expect(sent).toEqual([{ description: { type: "answer", sdp: "answer-1" } }]);
    expect(receiver.onSignal).not.toBeNull();
  });
});
