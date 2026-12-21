// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AudioTrackData } from "../data/track";
import {
  FakeAudioBuffer,
  FakeAudioContext,
  FakeTrack,
} from "../testing/fakeRtc";
import { AudioSource } from "./source";
import { near } from "../testing/near";

const TRACK: AudioTrackData = {
  sampleRate: 22050,
  duration: 30,
  samples: new Float32Array(22050 * 30),
};

function setup() {
  const source = new AudioSource(TRACK);
  const ctx = () => {
    const instance = FakeAudioContext.instances[0];
    if (instance === undefined) throw new Error("no AudioContext was opened");
    return instance;
  };
  return { source, ctx };
}

beforeEach(() => {
  FakeAudioContext.reset();
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioBuffer", FakeAudioBuffer);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AudioSource", () => {
  it("opens nothing before it is prepared", () => {
    const { source } = setup();
    expect(source.track).toBeNull();
    expect(source.isPlaying).toBe(false);
    expect(source.time()).toBeCloseTo(0, 9);
    expect(source.duration).toBeCloseTo(30, 9);
    expect(FakeAudioContext.instances).toHaveLength(0);
  });

  it("opens the context, the buffer and the output track on prepare", () => {
    const { source } = setup();
    source.prepare();
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(source.track).toBeInstanceOf(FakeTrack);
    source.prepare();
    expect(FakeAudioContext.instances).toHaveLength(1);
  });

  it("plays from the current position and tells the precise time", () => {
    const { source, ctx } = setup();
    source.prepare();
    source.play();
    expect(source.isPlaying).toBe(true);
    expect(ctx().lastStart).toMatchObject({ when: near(0), offset: near(0) });

    ctx().currentTime = 5;
    expect(source.time()).toBeCloseTo(5, 9);
    ctx().currentTime = 40;
    expect(source.time()).toBeCloseTo(30, 9);

    // Already playing: nothing restarts.
    source.play();
    expect(ctx().lastStart).toMatchObject({ when: near(0), offset: near(0) });
  });

  it("keeps the position on pause and resumes from it", () => {
    const { source, ctx } = setup();
    source.prepare();
    source.play();
    ctx().currentTime = 5.5;
    source.pause();
    expect(source.isPlaying).toBe(false);
    expect(ctx().lastStopAt).toBeCloseTo(5.5 + 0.024, 10);

    ctx().currentTime = 20;
    expect(source.time()).toBeCloseTo(5.5, 9);
    source.play();
    expect(ctx().lastStart).toMatchObject({ when: near(20), offset: near(5.5) });
  });

  it("rewinds on stop", () => {
    const { source, ctx } = setup();
    source.prepare();
    source.play();
    ctx().currentTime = 5;
    source.stop();
    expect(source.isPlaying).toBe(false);
    expect(source.time()).toBeCloseTo(0, 9);
  });

  it("seeks while playing, within the track", () => {
    const { source, ctx } = setup();
    source.prepare();
    source.play();
    ctx().currentTime = 2;
    source.seek(12);
    expect(ctx().lastStart).toMatchObject({ when: near(2), offset: near(12) });
    expect(source.isPlaying).toBe(true);
    expect(source.time()).toBeCloseTo(12, 9);

    source.seek(999);
    expect(source.time()).toBeCloseTo(30, 9);
    source.seek(-5);
    expect(source.time()).toBeCloseTo(0, 9);
  });

  it("seeks while silent, and plays from there", () => {
    const { source, ctx } = setup();
    source.prepare();
    source.seek(7);
    expect(source.isPlaying).toBe(false);
    expect(source.time()).toBeCloseTo(7, 9);
    source.play();
    expect(ctx().lastStart).toMatchObject({ when: near(0), offset: near(7) });
  });

  it("recognizes natural end immediately and reports it once", () => {
    const onEnded = vi.fn();
    const source = new AudioSource(TRACK, { onEnded });
    source.prepare();
    source.play();
    const ctx = FakeAudioContext.instances[0];
    ctx.currentTime = 30;
    ctx.lastBufferSource?.onended?.();

    expect(source.isPlaying).toBe(false);
    expect(source.time()).toBeCloseTo(30, 9);
    expect(onEnded).toHaveBeenCalledTimes(1);
    ctx.lastBufferSource?.onended?.();
    expect(onEnded).toHaveBeenCalledTimes(1);
  });

  it("ignores an old voice's delayed end after pause and resume", () => {
    const onEnded = vi.fn();
    const source = new AudioSource(TRACK, { onEnded });
    source.prepare();
    source.play();
    const oldVoice = FakeAudioContext.instances[0].lastBufferSource;
    source.pause();
    source.play();

    oldVoice?.onended?.();
    expect(source.isPlaying).toBe(true);
    expect(onEnded).not.toHaveBeenCalled();
  });

  it("does not play before it is prepared", () => {
    const { source } = setup();
    source.play();
    expect(source.isPlaying).toBe(false);
    expect(source.time()).toBeCloseTo(0, 9);
  });

  it("says so where Web Audio is unavailable", () => {
    vi.stubGlobal("AudioContext", undefined);
    const { source } = setup();
    expect(() => source.prepare()).toThrow("Web Audio is unavailable");
  });

  it("closes the context when disposed, and ignores later commands", () => {
    const { source, ctx } = setup();
    source.prepare();
    source.play();
    source.dispose();
    expect(ctx().closed).toBe(true);
    expect(source.track).toBeNull();

    source.play();
    source.seek(3);
    source.prepare();
    expect(source.isPlaying).toBe(false);
    expect(FakeAudioContext.instances).toHaveLength(1);
    source.dispose();
  });
});
