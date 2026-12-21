// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createLyricsDocument } from "../data/document";
import type { AudioTrackData } from "../data/track";
import type { KaraokeLineRecord, KaraokeRecord } from "../data/types";
import {
  FakeAudioBuffer,
  FakeAudioContext,
  FakePeerConnection,
} from "../testing/fakeRtc";
import { LoopbackKaraokeSender } from "./sender";
import type { DemoSong } from "./song";
import { near } from "../testing/near";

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
  line("l5", 24),
];

const TRACK: AudioTrackData = {
  sampleRate: 22050,
  duration: 30,
  samples: new Float32Array(8),
};

function fakeSong(
  render: () => Promise<AudioTrackData> = async () => TRACK,
): DemoSong {
  return {
    lyrics: createLyricsDocument({ id: "s1", title: "T", lines: LINES }),
    melody: [],
    sampleRate: 22050,
    melodyAt: () => null,
    render: vi.fn(render),
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

/** A sender that has started: its channel exists, still closed. */
async function setup(render?: () => Promise<AudioTrackData>) {
  const states: string[] = [];
  const preparing: boolean[] = [];
  const channelOpen: boolean[] = [];
  const sent: string[] = [];
  const song = fakeSong(render);
  const sender = new LoopbackKaraokeSender({
    song,
    onState: (state) => states.push(state),
    onPreparing: (value) => preparing.push(value),
    onChannel: (open) => channelOpen.push(open),
    onSent: (text) => sent.push(text),
  });
  const signals: unknown[] = [];
  sender.onSignal = (signal) => signals.push(signal);
  sender.start();
  await settle();
  const pc = sender.peer.pc as unknown as FakePeerConnection;
  const channel = pc.localChannels[0];
  const records = (): KaraokeRecord[] =>
    channel.sent.flatMap((text) =>
      text
        .split("\n")
        .filter((each) => each !== "")
        .map((each) => JSON.parse(each) as KaraokeRecord),
    );
  return { sender, song, pc, channel, signals, states, preparing, channelOpen, sent, records };
}

beforeEach(() => {
  FakePeerConnection.reset();
  FakeAudioContext.reset();
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioBuffer", FakeAudioBuffer);
  vi.useFakeTimers({
    toFake: [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "Date",
      "performance",
    ],
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("LoopbackKaraokeSender connection", () => {
  it("offers a send-only audio transceiver and the lyric channel", async () => {
    const { sender, pc, channel, signals, song } = await setup();
    expect(channel.label).toBe("karaoke-lyrics");
    expect(channel.ordered).toBe(true);
    expect(pc.transceivers).toHaveLength(1);
    expect(pc.transceivers[0]).toMatchObject({
      kind: "audio",
      direction: "sendonly",
    });
    expect(pc.localDescription?.type).toBe("offer");
    expect(signals).toEqual([{ description: { type: "offer", sdp: "offer-1" } }]);
    expect(sender.transport).toBe("idle");
    // The track data starts rendering right away, off the play path.
    expect(song.render).toHaveBeenCalledTimes(1);
  });

  it("starts only once, and never after being disposed", async () => {
    const { sender, pc } = await setup();
    sender.start();
    await settle();
    expect(pc.localChannels).toHaveLength(1);

    const late = new LoopbackKaraokeSender({ song: fakeSong() });
    late.dispose();
    late.start();
    await settle();
    expect(late.peer.isDisposed).toBe(true);
  });

  it("reports a negotiation that fails while the sender lives", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const sender = new LoopbackKaraokeSender({ song: fakeSong() });
    sender.start();
    (sender.peer.pc as unknown as FakePeerConnection).close();
    await settle();
    expect(error).toHaveBeenCalledWith(
      "[karaoke] sender negotiation failed",
      expect.anything(),
    );
  });
});

describe("LoopbackKaraokeSender transport", () => {
  it("plays once the track data is ready, and attaches the track then", async () => {
    const { sender, pc, channel, states, preparing } = await setup();
    const replaceTrack = vi.spyOn(pc.transceivers[0].sender, "replaceTrack");
    sender.play();
    expect(sender.isPreparing).toBe(true);
    expect(sender.transport).toBe("idle");
    await settle();

    expect(sender.transport).toBe("playing");
    expect(sender.isPreparing).toBe(false);
    expect(states).toEqual(["playing"]);
    expect(preparing).toEqual([true, false]);
    expect(replaceTrack).toHaveBeenCalledTimes(1);
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(FakeAudioContext.instances[0].lastStart).toMatchObject({
      when: near(0),
      offset: near(0),
    });
    // Nothing was sent: the channel is still connecting.
    expect(channel.sent).toEqual([]);
  });

  it("sends the song, the due batches and the transport once the channel opens", async () => {
    const { sender, channel, records } = await setup();
    sender.play();
    await settle();
    channel.open();

    expect(records()).toMatchObject([
      { type: "song", id: "s1", title: "T", duration: near(27) },
      {
        type: "line",
        id: "l1",
        start: near(3.2),
        text: "甲乙",
        anchors: [{ t: near(4.2), p: near(2) }],
        cue: { at: near(0), out: [near(1), near(2)] },
      },
      {
        type: "line",
        id: "l2",
        start: near(6),
        text: "甲乙",
        anchors: [{ t: near(7), p: near(2) }],
      },
      { type: "transport", state: "playing", at: near(0) },
    ]);
    expect(sender.batchesSent).toBe(1);
    expect(sender.messagesSent).toBe(3);
  });

  it("ships the next batch only when it comes within reach", async () => {
    const { sender, channel, records } = await setup();
    channel.open();
    sender.play();
    await settle();
    const ctx = FakeAudioContext.instances[0];

    // l3 takes the stage at 12s: 8s ahead is 4s of song time.
    ctx.currentTime = 3.9;
    vi.advanceTimersByTime(250);
    expect(sender.batchesSent).toBe(1);

    ctx.currentTime = 4;
    vi.advanceTimersByTime(250);
    expect(sender.batchesSent).toBe(2);
    expect(
      records()
        .filter((record) => record.type === "line")
        .map((record) => record.id),
    ).toEqual(["l1", "l2", "l3"]);
    expect(sender.time()).toBeCloseTo(4, 9);
  });

  it("sends a clock record twice a second while playing", async () => {
    const { sender, channel, records } = await setup();
    channel.open();
    sender.play();
    await settle();
    const ctx = FakeAudioContext.instances[0];

    for (let i = 0; i < 4; i++) {
      ctx.currentTime += 0.25;
      vi.advanceTimersByTime(250);
    }
    const clocks = records().filter((record) => record.type === "clock");
    expect(clocks).toHaveLength(2);
    expect(clocks[1]).toMatchObject({ type: "clock", at: near(1) });

    sender.pause();
    ctx.currentTime += 1;
    vi.advanceTimersByTime(1000);
    expect(records().filter((record) => record.type === "clock")).toHaveLength(2);
  });

  it("pauses, resumes and stops", async () => {
    const { sender, channel, records, states } = await setup();
    channel.open();
    sender.play();
    await settle();
    const ctx = FakeAudioContext.instances[0];
    ctx.currentTime = 5.5;

    sender.pause();
    expect(sender.transport).toBe("paused");
    expect(sender.time()).toBeCloseTo(5.5, 9);
    expect(records().at(-1)).toMatchObject({
      type: "transport",
      state: "paused",
      at: near(5.5),
    });
    expect(ctx.lastStopAt).toBeCloseTo(5.5 + 0.024, 10);

    // A paused sender ignores the clock.
    ctx.currentTime = 20;
    vi.advanceTimersByTime(1000);
    expect(sender.time()).toBeCloseTo(5.5, 9);

    sender.play();
    await settle();
    expect(records().at(-1)).toMatchObject({
      type: "transport",
      state: "playing",
      at: near(5.5),
    });
    // Resuming continues the song: no second song header.
    expect(records().filter((record) => record.type === "song")).toHaveLength(1);
    expect(ctx.lastStart).toMatchObject({ when: near(20), offset: near(5.5) });

    sender.stop();
    expect(sender.transport).toBe("stopped");
    expect(sender.time()).toBeCloseTo(0, 9);
    expect(records().at(-1)).toMatchObject({
      type: "transport",
      state: "stopped",
      at: near(0),
    });
    expect(states).toEqual(["playing", "paused", "playing", "stopped"]);
  });

  it("starts over from the top after a stop", async () => {
    const { sender, channel, records } = await setup();
    channel.open();
    sender.play();
    await settle();
    sender.stop();
    sender.play();
    await settle();

    expect(records().filter((record) => record.type === "song")).toHaveLength(2);
    expect(records().at(-1)).toMatchObject({
      type: "transport",
      state: "playing",
      at: near(0),
    });
  });

  it("seeks by sending the song again from the new position", async () => {
    const { sender, channel, records } = await setup();
    channel.open();
    sender.play();
    await settle();
    const ctx = FakeAudioContext.instances[0];

    sender.seek(20);
    const all = records();
    const afterSeek = all.slice(all.map((record) => record.type).lastIndexOf("song"));
    expect(all.filter((record) => record.type === "song")).toHaveLength(2);
    expect(afterSeek.at(-1)).toMatchObject({
      type: "transport",
      state: "playing",
      at: near(20),
    });
    // Everything within 8s ahead of 20s: all five lines, in three messages.
    expect(
      afterSeek
        .filter((record) => record.type === "line")
        .map((record) => record.id),
    ).toEqual(["l1", "l2", "l3", "l4", "l5"]);
    expect(sender.batchesSent).toBe(3);
    expect(ctx.lastStart).toMatchObject({ when: near(0), offset: near(20) });
    expect(sender.transport).toBe("playing");

    // Out-of-range positions are pulled into the song.
    sender.seek(999);
    expect(sender.time()).toBeCloseTo(27, 9);
    sender.seek(-5);
    expect(sender.time()).toBeCloseTo(0, 9);
  });

  it("pauses at a seeked position when it was not playing", async () => {
    const { sender, channel, records } = await setup();
    channel.open();
    sender.seek(12);

    expect(sender.transport).toBe("paused");
    expect(records().at(-1)).toMatchObject({
      type: "transport",
      state: "paused",
      at: near(12),
    });
    expect(FakeAudioContext.instances).toHaveLength(0);

    // The position is kept until the audio exists, and play starts there.
    sender.play();
    await settle();
    expect(FakeAudioContext.instances[0].lastStart).toMatchObject({
      when: near(0),
      offset: near(12),
    });
  });

  it("rewinds a pre-audio seek when stopped", async () => {
    const { sender, channel, records } = await setup();
    channel.open();
    sender.seek(12);
    sender.stop();

    expect(sender.transport).toBe("stopped");
    expect(sender.time()).toBeCloseTo(0, 9);
    expect(records().at(-1)).toMatchObject({
      type: "transport",
      state: "stopped",
      at: near(0),
    });
    sender.play();
    await settle();
    expect(FakeAudioContext.instances[0].lastStart).toMatchObject({
      when: near(0),
      offset: near(0),
    });
  });

  it("ends the song by itself", async () => {
    const { sender, channel, records, states } = await setup();
    channel.open();
    sender.play();
    await settle();
    const ctx = FakeAudioContext.instances[0];
    ctx.currentTime = 30;
    // No publishing tick: the audio source's own ended event stops transport.
    ctx.lastBufferSource?.onended?.();

    expect(sender.transport).toBe("stopped");
    expect(records().at(-1)).toMatchObject({
      type: "transport",
      state: "stopped",
      at: near(0),
    });
    expect(states).toEqual(["playing", "stopped"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tells the channel's state", async () => {
    const { sender, channel, channelOpen } = await setup();
    expect(sender.isChannelOpen).toBe(false);
    channel.open();
    expect(sender.isChannelOpen).toBe(true);
    sender.dispose();
    expect(sender.isChannelOpen).toBe(false);
    expect(channelOpen).toEqual([true]);
  });
});

describe("LoopbackKaraokeSender edge cases", () => {
  it("drops a start that a pause overtakes while the track renders", async () => {
    const rendering: { finish?: (track: AudioTrackData) => void } = {};
    const { sender, states, preparing } = await setup(
      () =>
        new Promise<AudioTrackData>((resolve) => {
          rendering.finish = resolve;
        }),
    );

    sender.play();
    expect(sender.isPreparing).toBe(true);
    sender.pause();
    expect(sender.transport).toBe("paused");
    rendering.finish?.(TRACK);
    await settle();

    expect(sender.transport).toBe("paused");
    expect(sender.isPreparing).toBe(false);
    expect(FakeAudioContext.instances).toHaveLength(0);
    expect(states).toEqual(["paused"]);
    expect(preparing).toEqual([true, false]);
  });

  it("reports track data that cannot be rendered, and stays stopped", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { sender, states, preparing } = await setup(async () => {
      throw new Error("out of memory");
    });
    sender.play();
    await settle();

    expect(sender.transport).toBe("idle");
    expect(sender.isPreparing).toBe(false);
    expect(states).toEqual([]);
    expect(preparing).toEqual([true, false]);
    expect(error).toHaveBeenCalledWith(
      "[karaoke] cannot start the sender's audio",
      expect.any(Error),
    );
  });

  it("reports audio that cannot be opened, and stays stopped", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubGlobal("AudioContext", undefined);
    const { sender } = await setup();
    sender.play();
    await settle();
    expect(sender.transport).toBe("idle");
    expect(error).toHaveBeenCalledWith(
      "[karaoke] cannot start the sender's audio",
      expect.any(Error),
    );
  });

  it("ignores commands it cannot act on", async () => {
    const { sender, states } = await setup();
    sender.pause();
    sender.stop();
    sender.play();
    await settle();
    sender.play();
    await settle();
    expect(states).toEqual(["playing"]);
  });

  it("closes the connection and the AudioContext when disposed", async () => {
    const { sender, pc, channel } = await setup();
    sender.play();
    await settle();
    sender.dispose();

    expect(pc.closed).toBe(true);
    expect(channel.readyState).toBe("closed");
    expect(FakeAudioContext.instances[0].closed).toBe(true);
    expect(sender.transport).toBe("playing");

    // Nothing runs afterwards, and no timer is left behind.
    sender.pause();
    sender.stop();
    sender.seek(3);
    sender.play();
    await settle();
    expect(vi.getTimerCount()).toBe(0);
  });
});
