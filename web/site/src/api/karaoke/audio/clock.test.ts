import { describe, expect, it } from "vitest";

import {
  DEFAULT_DEADBAND,
  DEFAULT_HARD_RESYNC,
  DEFAULT_SLEW_GAIN,
  DEFAULT_SLEW_SECONDS,
  LATENCY_SLEW_SECONDS,
  PlaybackClock,
} from "./clock";

function makeClock() {
  const source = { now: 0 };
  const clock = new PlaybackClock({ now: () => source.now });
  return { clock, source };
}

describe("PlaybackClock", () => {
  it("starts stopped at zero", () => {
    const { clock, source } = makeClock();
    source.now = 5;
    expect(clock.time()).toBeCloseTo(0, 9);
    expect(clock.sync(9)).toBe(0);
    expect(clock.time()).toBeCloseTo(0, 9);
  });

  it("runs from the position it was started at", () => {
    const { clock, source } = makeClock();
    clock.play(5);
    source.now = 2;
    expect(clock.time()).toBeCloseTo(7, 10);
    expect(clock.senderTime).toBeCloseTo(7, 10);
  });

  it("holds its position when paused, wherever the wall clock goes", () => {
    const { clock, source } = makeClock();
    clock.play(5);
    source.now = 2;
    clock.pause(7);
    source.now = 60;
    expect(clock.time()).toBeCloseTo(7, 9);
  });

  it("rewinds on stop", () => {
    const { clock } = makeClock();
    clock.play(5);
    clock.stop();
    expect(clock.time()).toBeCloseTo(0, 9);
  });

  it("slews a small error towards the sender", () => {
    const { clock, source } = makeClock();
    clock.play(0);
    expect(clock.sync(0.04)).toBeCloseTo(0.04, 10);
    expect(clock.time()).toBeCloseTo(0, 10);
    source.now = DEFAULT_SLEW_SECONDS / 2;
    expect(clock.time()).toBeCloseTo(
      DEFAULT_SLEW_SECONDS / 2 + 0.04 * DEFAULT_SLEW_GAIN * 0.5,
      10,
    );
    source.now = DEFAULT_SLEW_SECONDS;
    expect(clock.time()).toBeCloseTo(
      DEFAULT_SLEW_SECONDS + 0.04 * DEFAULT_SLEW_GAIN,
      10,
    );
  });

  it("does not run backwards while absorbing a small negative error", () => {
    const { clock, source } = makeClock();
    clock.play(10);
    expect(clock.sync(9.96)).toBeCloseTo(-0.04, 10);
    expect(clock.time()).toBeCloseTo(10, 10);
    source.now = DEFAULT_SLEW_SECONDS / 2;
    expect(clock.time()).toBeCloseTo(
      10 + DEFAULT_SLEW_SECONDS / 2 - 0.04 * DEFAULT_SLEW_GAIN * 0.5,
      10,
    );
    source.now = DEFAULT_SLEW_SECONDS;
    expect(clock.time()).toBeCloseTo(
      10 + DEFAULT_SLEW_SECONDS - 0.04 * DEFAULT_SLEW_GAIN,
      10,
    );
  });

  it("leaves an error inside the deadband alone", () => {
    const { clock } = makeClock();
    clock.play(0);
    expect(clock.sync(DEFAULT_DEADBAND / 2)).toBeCloseTo(DEFAULT_DEADBAND / 2, 10);
    expect(clock.time()).toBeCloseTo(0, 9);
  });

  it("re-anchors on a large error", () => {
    const { clock } = makeClock();
    clock.play(0);
    expect(clock.sync(DEFAULT_HARD_RESYNC)).toBeCloseTo(DEFAULT_HARD_RESYNC, 10);
    expect(clock.time()).toBeCloseTo(DEFAULT_HARD_RESYNC, 10);
    expect(clock.sync(DEFAULT_HARD_RESYNC)).toBeCloseTo(0, 10);
  });

  it("re-anchors to where the sender is now, not to where it was when the record was sent", () => {
    const { clock } = makeClock();
    clock.play(0);
    expect(clock.sync(DEFAULT_HARD_RESYNC, 0.03)).toBeCloseTo(DEFAULT_HARD_RESYNC + 0.03, 10);
    expect(clock.time()).toBeCloseTo(DEFAULT_HARD_RESYNC + 0.03, 10);
  });

  it("re-anchors on what the least delayed record said, not on the late one at hand", () => {
    const { clock, source } = makeClock();
    clock.play(0);
    source.now = 1;
    // The sender is 60ms ahead, and says so.
    expect(clock.sync(1.06)).toBeCloseTo(0.06, 10);
    expect(clock.time()).toBeCloseTo(1.06, 10);
    // The next record was held up for 200ms. On its own it would put the
    // clock 140ms behind; the one before it still says 60ms ahead.
    source.now = 1.25;
    expect(clock.sync(1.01)).toBeCloseTo(0, 10);
    expect(clock.time()).toBeCloseTo(1.31, 10);
  });

  it("allows for the time a record took to arrive", () => {
    const { clock, source } = makeClock();
    clock.play(0);
    // The sender read 0.01 when it sent the record; it took 30ms to arrive.
    expect(clock.sync(0.01, 0.03)).toBeCloseTo(0.04, 10);
    expect(clock.time()).toBeCloseTo(0, 10);
    source.now = DEFAULT_SLEW_SECONDS;
    expect(clock.time()).toBeCloseTo(
      DEFAULT_SLEW_SECONDS + 0.04 * DEFAULT_SLEW_GAIN,
      10,
    );
  });

  it("ignores a record that arrived late", () => {
    const { clock, source } = makeClock();
    clock.play(0);
    source.now = 1;
    expect(clock.sync(1)).toBeCloseTo(0, 10);

    // The sender read 0.2s when it sent this one; it was held up on the
    // way. The record before it says the clocks agree.
    source.now = 1.2;
    expect(clock.sync(1)).toBeCloseTo(0, 10);
    expect(clock.time()).toBeCloseTo(1.2, 10);

    // And the next one, on time, finds nothing to correct either.
    source.now = 1.45;
    expect(clock.sync(1.45)).toBeCloseTo(0, 10);
  });

  it("follows the least delayed of the recent records when they disagree", () => {
    const { clock, source } = makeClock();
    clock.play(0);
    // The sender is 30ms ahead: its record, on time, says so.
    source.now = 1;
    expect(clock.sync(1.03)).toBeCloseTo(0.03, 10);
    // What is left of the 30ms after the slew.
    const left = 0.03 * (1 - DEFAULT_SLEW_GAIN);
    source.now = 1.25;
    // A record that was held up for 100ms makes the receiver look ahead;
    // the one before it still says how far behind, and that is what counts.
    expect(clock.sync(1.18)).toBeCloseTo(left, 10);
    const partiallyCorrected = 0.03 * DEFAULT_SLEW_GAIN;
    expect(clock.time()).toBeCloseTo(1.25 + partiallyCorrected, 10);
    source.now += DEFAULT_SLEW_SECONDS;
    expect(clock.time()).toBeCloseTo(
      1.25 + DEFAULT_SLEW_SECONDS + partiallyCorrected + left * DEFAULT_SLEW_GAIN,
      10,
    );
  });

  it("stops weighing a record once it is old", () => {
    const source = { now: 0 };
    const clock = new PlaybackClock({ now: () => source.now, window: 0.3 });
    clock.play(0);
    source.now = 1;
    clock.sync(1.03);
    source.now = 1.25;
    // On time: it says where the clock already is. The record before it
    // still counts, and says what is left of the 30ms.
    const left = 0.03 * (1 - DEFAULT_SLEW_GAIN);
    expect(clock.sync(1.256)).toBeCloseTo(left, 10);
    source.now = 1.6;
    // Both are older than the window now. With the first one still in it
    // this would be `left` too; instead the new record has its say alone.
    const base = 0.03 * DEFAULT_SLEW_GAIN + left * DEFAULT_SLEW_GAIN;
    expect(clock.sync(1.612)).toBeCloseTo(0.012 - base, 10);
  });

  it("forgets the records of a previous run", () => {
    const { clock, source } = makeClock();
    clock.play(0);
    source.now = 1;
    clock.sync(1.03);
    clock.pause(1);
    clock.play(1);
    source.now = 1.1;
    // Without the pause the old record would still say 30ms behind.
    expect(clock.sync(1.1)).toBeCloseTo(0, 10);
  });

  it("draws behind the sender by the audio latency", () => {
    const { clock, source } = makeClock();
    clock.play(10);
    source.now = 1;
    expect(clock.time()).toBeCloseTo(11, 10);
    clock.setLatency(0.05);
    expect(clock.time()).toBeCloseTo(11, 10);
    // The latency is not part of the sync error.
    expect(clock.sync(11)).toBeCloseTo(0, 10);
    source.now = 1 + LATENCY_SLEW_SECONDS;
    expect(clock.time()).toBeCloseTo(11 + LATENCY_SLEW_SECONDS - 0.05, 10);
    expect(clock.latencySeconds).toBeCloseTo(0.05, 9);
  });

  it("keeps a paused picture fixed while the latency estimate changes", () => {
    const { clock, source } = makeClock();
    clock.play(5);
    source.now = 1;
    clock.setLatency(0.1);
    source.now = 1 + LATENCY_SLEW_SECONDS / 2;
    const pausedAt = clock.senderTime;
    clock.pause(pausedAt);
    const resting = clock.time();
    clock.setLatency(0.3);
    source.now = 60;
    expect(clock.time()).toBeCloseTo(resting, 10);
    expect(clock.latencySeconds).toBeCloseTo(0.05, 9);
    // Resume inherits the applied latency, not the pending target.
    clock.play(pausedAt);
    expect(clock.time()).toBeCloseTo(resting, 10);
  });

  it("keeps a playing seek exact after an in-flight latency slew", () => {
    const { clock, source } = makeClock();
    clock.play(0);
    clock.setLatency(0.1);
    source.now = LATENCY_SLEW_SECONDS / 2;
    const applied = clock.latencySeconds;
    expect(applied).toBeCloseTo(0.05, 10);

    // This is LoopbackKaraokeSession.seek's sender-side compensation.
    clock.play(13 + applied);
    expect(clock.time()).toBeCloseTo(13, 10);
    source.now = LATENCY_SLEW_SECONDS;
    expect(clock.time()).toBeCloseTo(13.5, 10);
  });

  it("keeps the latency estimate sane", () => {
    const { clock, source } = makeClock();
    clock.play(1);
    clock.setLatency(-1);
    expect(clock.latencySeconds).toBeCloseTo(0, 9);
    clock.setLatency(Number.NaN);
    expect(clock.latencySeconds).toBeCloseTo(0, 9);
    clock.setLatency(99);
    expect(clock.latencySeconds).toBeCloseTo(0, 9);
    source.now = LATENCY_SLEW_SECONDS;
    expect(clock.latencySeconds).toBeCloseTo(0.5, 9);
    // Never before the start of the song.
    clock.setLatency(0.5);
    expect(clock.time()).toBeCloseTo(1 + LATENCY_SLEW_SECONDS - 0.5, 9);
  });

  it("runs on the system clock when given no clock of its own", () => {
    const clock = new PlaybackClock();
    clock.play(0);
    expect(clock.time()).toBeGreaterThanOrEqual(0);
    expect(clock.time()).toBeLessThan(1);
  });
});
