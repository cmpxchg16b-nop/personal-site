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
  /** Seconds over which a soft sender-clock correction is applied. */
  slewSeconds?: number;
  /** How long a record keeps its say, in seconds; 2 by default. */
  window?: number;
}

// A difference of this size is not jitter: the clock jumps to the sender
// instead of creeping there. The records it weighs agree on it.
export const DEFAULT_HARD_RESYNC = 0.05;
export const DEFAULT_DEADBAND = 0.005;
export const DEFAULT_SLEW_GAIN = 0.35;
export const DEFAULT_SLEW_SECONDS = 0.24;
// Even a maximally changed latency estimate moves more slowly than playback,
// so a routine latency update cannot make the sung boundary run backwards.
export const LATENCY_SLEW_SECONDS = 1;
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
  private readonly slewSeconds: number;
  private readonly window: number;

  // The sender's media time at `anchor` (the reading of `now` back then).
  private base = 0;
  private anchor = 0;
  private running = false;
  private resting = false;
  private restingTime = 0;
  private restingLatency = 0;
  // A soft correction is a continuous transition, not an immediate base jump.
  private baseSlew: { from: number; startedAt: number } | null = null;
  private latency = 0;
  private latencySlew: { from: number; startedAt: number } | null = null;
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
    this.slewSeconds =
      options.slewSeconds !== undefined && Number.isFinite(options.slewSeconds)
        ? Math.max(0, options.slewSeconds)
        : DEFAULT_SLEW_SECONDS;
    this.window = options.window ?? DEFAULT_WINDOW;
  }

  private static smoothstep(phase: number): number {
    const t = phase <= 0 ? 0 : phase >= 1 ? 1 : phase;
    return t * t * (3 - 2 * t);
  }

  private baseAt(now: number): number {
    const slew = this.baseSlew;
    if (slew === null || this.slewSeconds === 0) return this.base;
    const phase = PlaybackClock.smoothstep((now - slew.startedAt) / this.slewSeconds);
    return slew.from + (this.base - slew.from) * phase;
  }

  private latencyAt(now: number): number {
    const slew = this.latencySlew;
    if (slew === null) return this.latency;
    const phase = PlaybackClock.smoothstep(
      (now - slew.startedAt) / LATENCY_SLEW_SECONDS,
    );
    return slew.from + (this.latency - slew.from) * phase;
  }

  /** The latency in the current transport coordinate, not merely the target. */
  private currentLatency(now: number): number {
    if (this.running) return this.latencyAt(now);
    return this.resting ? this.restingLatency : this.latency;
  }

  /** Explicit re-anchors keep the applied latency; the next poll may slew anew. */
  private freezeLatency(now: number): void {
    const applied = this.currentLatency(now);
    this.latency = applied;
    this.restingLatency = applied;
    this.latencySlew = null;
  }

  /** The media position to draw right now, in seconds. */
  time(): number {
    const now = this.now();
    if (!this.running) return this.restingTime;
    const position = this.baseAt(now) + (now - this.anchor) - this.latencyAt(now);
    return position > 0 ? position : 0;
  }

  /** The sender's media position as last anchored, before the latency shift. */
  get senderTime(): number {
    const now = this.now();
    return this.running ? this.baseAt(now) + (now - this.anchor) : this.base;
  }

  /** The latency estimate currently subtracted, in seconds. */
  get latencySeconds(): number {
    return this.currentLatency(this.now());
  }

  play(at: number): void {
    const now = this.now();
    // Resume and playing seeks must not inherit a latency transition from a
    // different transport coordinate. Freeze the value used to compensate
    // this command, so the target frame remains exact on subsequent frames.
    this.freezeLatency(now);
    this.base = at;
    this.anchor = now;
    this.running = true;
    this.resting = false;
    this.baseSlew = null;
    this.recent.length = 0;
  }

  pause(at: number): void {
    const now = this.now();
    const applied = this.currentLatency(now);
    this.restingTime = Math.max(0, at - applied);
    this.restingLatency = applied;
    this.base = at;
    this.anchor = now;
    this.running = false;
    this.resting = true;
    this.baseSlew = null;
    // A paused picture stays at this exact position even if latency polling
    // continues. The new estimate is used when playback resumes.
    this.latencySlew = null;
    this.recent.length = 0;
  }

  stop(): void {
    this.freezeLatency(this.now());
    this.base = 0;
    this.restingTime = 0;
    this.running = false;
    this.resting = false;
    this.baseSlew = null;
    this.latencySlew = null;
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
    const currentBase = this.baseAt(now);
    const error = leastDelayed + delay - currentBase;
    if (Math.abs(error) >= this.hardResync) {
      // Where the least delayed record says the song is.
      this.base = leastDelayed + delay;
      this.baseSlew = null;
    } else if (Math.abs(error) > this.deadband) {
      const from = currentBase;
      this.base = from + error * this.slewGain;
      this.baseSlew =
        this.slewSeconds > 0 ? { from, startedAt: now } : null;
    }
    return error;
  }

  /** Smoothly changes the audio latency subtracted while playing. */
  setLatency(seconds: number): void {
    if (!Number.isFinite(seconds)) return;
    const target = seconds < 0 ? 0 : seconds > MAX_LATENCY ? MAX_LATENCY : seconds;
    const now = this.now();
    const from = this.currentLatency(now);
    this.latency = target;
    this.latencySlew =
      this.running && target !== from ? { from, startedAt: now } : null;
  }
}
