// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  FakeAudioContext,
  FakeMediaStream,
  FakeTrack,
} from "../testing/fakeRtc";
import { AudioSink } from "./sink";

beforeEach(() => {
  FakeAudioContext.reset();
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("MediaStream", FakeMediaStream);
  // jsdom has no media pipeline; play() and pause() are stubs here.
  vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(() =>
    Promise.resolve(),
  );
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A track as the sink's API takes it. */
function track(): MediaStreamTrack {
  return new FakeTrack() as unknown as MediaStreamTrack;
}

function ctx(): FakeAudioContext {
  const instance = FakeAudioContext.instances[0];
  if (instance === undefined) throw new Error("no AudioContext was opened");
  return instance;
}

describe("AudioSink", () => {
  it("creates no context until it is unlocked", () => {
    const sink = new AudioSink();
    expect(sink.state).toBe("none");
    expect(sink.sampleRate).toBe(0);
    expect(sink.analyser).toBeNull();
    expect(sink.outputLatency).toBeCloseTo(0, 9);
    expect(sink.readLevel()).toEqual({ rms: 0, peak: 0, dominantHz: 0 });
    expect(FakeAudioContext.instances).toHaveLength(0);
  });

  it("opens the context on unlock", () => {
    const sink = new AudioSink();
    sink.unlock();
    expect(FakeAudioContext.instances).toHaveLength(1);
    expect(sink.state).toBe("running");
    expect(sink.sampleRate).toBe(48000);
    expect(sink.analyser).not.toBeNull();
    expect(sink.outputLatency).toBeCloseTo(0.02, 9);
  });

  it("holds a track until the context exists, then connects it", () => {
    const sink = new AudioSink();
    const connect = vi.spyOn(FakeAudioContext.prototype, "createMediaStreamSource");
    sink.setTrack(track());
    expect(connect).not.toHaveBeenCalled();
    sink.unlock();
    expect(connect).toHaveBeenCalledTimes(1);
  });

  it("connects a track that arrives after the context", () => {
    const sink = new AudioSink();
    const connect = vi.spyOn(FakeAudioContext.prototype, "createMediaStreamSource");
    sink.unlock();
    sink.setTrack(track());
    sink.setTrack(null);
    sink.setTrack(track());
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("forgets a track that ends", () => {
    const sink = new AudioSink();
    const connect = vi.spyOn(FakeAudioContext.prototype, "createMediaStreamSource");
    sink.unlock();
    const ended = new FakeTrack();
    sink.setTrack(ended as unknown as MediaStreamTrack);
    ended.stop();
    sink.setTrack(track());
    // The ended track was detached; only the new one is connected.
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("keeps the playback time continuous when the context takes over", () => {
    const sink = new AudioSink();
    const before = sink.now();
    sink.unlock();
    const after = sink.now();
    expect(after).toBeGreaterThanOrEqual(before);
    expect(after - before).toBeLessThan(0.5);
    // From here on it is the context's clock, shifted onto that timeline.
    ctx().currentTime = 7;
    expect(sink.now()).toBeCloseTo(after + 7, 3);
  });

  it("interpolates between batched audio timestamps on the high-resolution clock", () => {
    const performanceNow = vi.spyOn(performance, "now").mockReturnValue(10_000);
    const sink = new AudioSink();
    sink.unlock();
    // At 10s the output position is 0.98s; adding output latency puts the
    // render clock at 1s. clockOffset was 10s when the context opened.
    ctx().currentTime = 1;
    ctx().outputTimestamp = { contextTime: 0.98, performanceTime: 10_000 };
    expect(sink.now()).toBeCloseTo(11, 9);

    // Neither audio value changes between display frames. The reading still
    // advances continuously, with output latency retained in the render axis.
    performanceNow.mockReturnValue(10_008);
    expect(sink.now()).toBeCloseTo(11.008, 9);
    performanceNow.mockReturnValue(10_016);
    expect(sink.now()).toBeCloseTo(11.016, 9);
  });

  it("runs on the system clock, and arms a gesture unlock, while suspended", () => {
    FakeAudioContext.nextState = "suspended";
    FakeAudioContext.gestureRequired = true;
    const sink = new AudioSink();
    sink.unlock();
    expect(sink.state).toBe("suspended");
    const before = sink.now();
    expect(before).toBeGreaterThan(0);

    // The next gesture anywhere resumes the context.
    FakeAudioContext.gesture = true;
    document.dispatchEvent(new Event("pointerdown"));
    expect(sink.state).toBe("running");
    expect(sink.now()).toBeGreaterThanOrEqual(before);
  });

  it("opens the context for a track that arrives after a user gesture", () => {
    const activation = (navigator as Navigator & { userActivation?: unknown })
      .userActivation;
    Object.defineProperty(navigator, "userActivation", {
      configurable: true,
      value: { hasBeenActive: true },
    });
    const sink = new AudioSink();
    sink.setTrack(track());
    expect(sink.state).toBe("running");
    Object.defineProperty(navigator, "userActivation", {
      configurable: true,
      value: activation,
    });
  });

  it("reads the level and the dominant pitch from the analyser", () => {
    const sink = new AudioSink();
    sink.unlock();
    const analyser = sink.analyser;
    if (analyser === null) throw new Error("no analyser");
    vi.spyOn(analyser, "getFloatTimeDomainData").mockImplementation((target) => {
      target.fill(0.5);
    });
    vi.spyOn(analyser, "getFloatFrequencyData").mockImplementation((target) => {
      target.fill(-100);
      target[9] = -30;
      target[10] = -20;
      target[11] = -40;
    });
    const level = sink.readLevel();
    expect(level.rms).toBeCloseTo(0.5, 10);
    expect(level.peak).toBeCloseTo(0.5, 10);
    // 4096-point FFT at 48kHz: bin 10 is 117.19Hz, pulled a sixth of a bin
    // towards its louder neighbour.
    expect(level.dominantHz).toBeCloseTo(115.23, 1);
  });

  it("reports silence for a quiet signal", () => {
    const sink = new AudioSink();
    sink.unlock();
    expect(sink.readLevel()).toEqual({ rms: 0, peak: 0, dominantHz: 0 });
  });

  it("keeps the output volume within range", () => {
    const sink = new AudioSink();
    sink.setVolume(0.25);
    sink.unlock();
    const gain = (sink as unknown as { graph: { gain: { gain: { value: number } } } })
      .graph.gain.gain;
    expect(gain.value).toBeCloseTo(0.25, 9);
    sink.setVolume(Number.NaN);
    expect(gain.value).toBeCloseTo(1, 9);
    sink.setVolume(7);
    expect(gain.value).toBeCloseTo(1, 9);
    sink.setVolume(-1);
    expect(gain.value).toBeCloseTo(0, 9);
  });

  it("closes the context when disposed, and ignores later calls", () => {
    const sink = new AudioSink();
    sink.unlock();
    sink.dispose();
    expect(ctx().closed).toBe(true);
    expect(sink.state).toBe("none");

    sink.unlock();
    sink.setTrack(track());
    expect(FakeAudioContext.instances).toHaveLength(1);
    sink.dispose();
  });
});
