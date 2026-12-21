// The playback clock: the precise "where is the song right now", as the
// audio module keeps it. It implements the data module's PlaybackClock
// port, so the lyric store can follow it without knowing how time is
// measured.
//
// The sender is authoritative. Every transport change and every periodic
// clock record tells the receiver where the song is; in between, the
// receiver extrapolates on its own monotonic clock — the AudioContext's
// own clock while audio is playing (see AudioSink.now), so the lyrics
// cannot drift against the sound — and never waits for the network.
// Small differences against the sender are absorbed by slewing (no visible
// jump); large ones — a stall, a suspended context, a seek — re-anchor
// immediately.
//
// What is heard lags what the sender plays by the audio pipeline's latency
// (capture, encode, jitter buffer, output). The clock subtracts an
// estimate of that latency, so the coloring meets the sound rather than
// preceding it.

import type { PlaybackClock as PlaybackClockPort } from "../data/store";

export interface PlaybackClockOptions {
  /** Monotonic time source in seconds; defaults to performance.now(). */
  now?: () => number;
  /** An error at least this large (seconds) re-anchors instead of slewing. */
  hardResync?: number;
  /** Errors below this (seconds) are left alone. */
  deadband?: number;
  /** The share of a soft error removed by one sync. */
  slewGain?: number;
  /** How long a record keeps its say, in seconds; 2 by default. */
  window?: number;
}

// A difference of this size is not jitter: the clock jumps to the sender
// instead of creeping there. The records it weighs agree on it.
export const DEFAULT_HARD_RESYNC = 0.05;
export const DEFAULT_DEADBAND = 0.005;
export const DEFAULT_SLEW_GAIN = 0.35;
export const DEFAULT_WINDOW = 2;

// However many records a window holds, never more than this.
const MAX_SAMPLES = 16;

/** The largest latency estimate applied, as a guard against bogus stats. */
const MAX_LATENCY = 0.5;

export function monotonicNow(): number {
  return performance.now() / 1000;
}

export class PlaybackClock implements PlaybackClockPort {
  private readonly now: () => number;
  private readonly hardResync: number;
  private readonly deadband: number;
  private readonly slewGain: number;
  private readonly window: number;

  // The sender's media time at `anchor` (the reading of `now` back then).
  private base = 0;
  private anchor = 0;
  private running = false;
  private latency = 0;
  // The records of the last `window` seconds, each as the `base` it
  // points to: the sender's stamp carried back to the anchor, before any
  // allowance for its journey. Independent of the base in force, so a
  // slew leaves them valid.
  private readonly recent: { mark: number; when: number }[] = [];

  constructor(options: PlaybackClockOptions = {}) {
    this.now = options.now ?? monotonicNow;
    this.hardResync = options.hardResync ?? DEFAULT_HARD_RESYNC;
    this.deadband = options.deadband ?? DEFAULT_DEADBAND;
    this.slewGain = options.slewGain ?? DEFAULT_SLEW_GAIN;
    this.window = options.window ?? DEFAULT_WINDOW;
  }

  /** The media position to draw right now, in seconds. */
  time(): number {
    const position = this.running
      ? this.base + (this.now() - this.anchor)
      : this.base;
    return position > this.latency ? position - this.latency : 0;
  }

  /** The sender's media position as last anchored, before the latency shift. */
  get senderTime(): number {
    return this.running ? this.base + (this.now() - this.anchor) : this.base;
  }

  /** The latency estimate currently subtracted, in seconds. */
  get latencySeconds(): number {
    return this.latency;
  }

  play(at: number): void {
    this.base = at;
    this.anchor = this.now();
    this.running = true;
    this.recent.length = 0;
  }

  pause(at: number): void {
    this.base = at;
    this.running = false;
    this.recent.length = 0;
  }

  stop(): void {
    this.base = 0;
    this.running = false;
    this.recent.length = 0;
  }

  /**
   * Re-syncs against the sender's position `at`, read `delay` seconds
   * before this call (how long the least delayed record takes to arrive).
   * Returns the error acted on: positive means the receiver was behind
   * the sender. Does nothing while not running — a paused clock is set by
   * pause().
   *
   * A record can be late for reasons that have nothing to do with either
   * clock — a busy main thread, a retransmission — and a late record
   * always makes the receiver look further ahead than it is. So the
   * clock weighs the records of the last couple of seconds together and
   * follows the one that makes it look least ahead: the least delayed of
   * them, the one least disturbed by whatever delayed the others. One
   * late record is thus ignored, while a real difference shows up in
   * every record.
   */
  sync(at: number, delay = 0): number {
    if (!this.running) return 0;
    const now = this.now();
    const mark = at - (now - this.anchor);
    this.recent.push({ mark, when: now });
    while (
      this.recent.length > MAX_SAMPLES ||
      (this.recent.length > 1 && now - this.recent[0].when > this.window)
    ) {
      this.recent.shift();
    }
    let leastDelayed = mark;
    for (const each of this.recent) {
      if (each.mark > leastDelayed) leastDelayed = each.mark;
    }
    const error = leastDelayed + delay - this.base;
    if (Math.abs(error) >= this.hardResync) {
      // Where the least delayed record says the song is.
      this.base = leastDelayed + delay;
    } else if (Math.abs(error) > this.deadband) {
      this.base += error * this.slewGain;
    }
    return error;
  }

  /** Sets the audio latency to subtract; the drawn position shifts by the change. */
  setLatency(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    this.latency = seconds < 0 ? 0 : seconds > MAX_LATENCY ? MAX_LATENCY : seconds;
  }
}
