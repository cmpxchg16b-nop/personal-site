// The lyric store: the lyric lines received so far, the transport state,
// and the playback clock they are drawn against. It is pure data — no
// transport of its own, no audio, no page.
//
// The clock is the audio module's, injected through the PlaybackClock
// port: this module says what a transport record means for time (play at,
// pause at, stop, re-sync, the audio latency), and the audio module
// decides how time is measured. A page that already has its own player
// (an <audio> element, say) can drive a store directly: addLine once,
// then setTransport on the player's play, pause, stop and seek events.

import { compareLines, sameLine } from "./model";
import type {
  KaraokeLine,
  KaraokeSong,
  KaraokeTransportState,
} from "./types";

/**
 * The playback time a store follows. The audio module implements it (see
 * audio/clock.ts): it is the precise "where is the song right now".
 */
export interface PlaybackClock {
  /** The media position to draw right now, in seconds. */
  time(): number;
  /** The song plays from `at`. */
  play(at: number): void;
  /** The song rests at `at`. */
  pause(at: number): void;
  /** The song is not playing; back to the start. */
  stop(): void;
  /**
   * The sender's clock read `at` when it sent the record, which took
   * `delay` seconds to arrive; returns the error before correcting.
   */
  sync(at: number, delay?: number): number;
  /** The heard audio lags the sender's clock by this many seconds. */
  setLatency(seconds: number): void;
}

export type KaraokeStatus = "idle" | KaraokeTransportState;

/**
 * The immutable view a renderer subscribes to. Its identity changes only
 * when something in it changed, so it can back useSyncExternalStore. The
 * playback time is deliberately NOT part of it: it changes every frame and
 * is read through time() instead.
 */
export interface KaraokeSnapshot {
  readonly status: KaraokeStatus;
  readonly song: KaraokeSong | null;
  /** Lines known so far, sorted by (activateAt, start). */
  readonly lines: readonly KaraokeLine[];
}

export const EMPTY_SNAPSHOT: KaraokeSnapshot = Object.freeze({
  status: "idle",
  song: null,
  lines: Object.freeze([]),
});

/** The snapshot a server render gets: nothing is known before the client connects. */
export function getServerSnapshot(): KaraokeSnapshot {
  return EMPTY_SNAPSHOT;
}

/**
 * What a karaoke overlay needs from its lyric source: the snapshot, and
 * the playback time. The members are stable function references (bound
 * once), so they can be passed straight to useSyncExternalStore.
 */
export interface KaraokeSource {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => KaraokeSnapshot;
  /** The playback position right now, in seconds; read every animation frame. */
  readonly time: () => number;
}

export class KaraokeStore implements KaraokeSource {
  /** The playback clock this store's time comes from. */
  readonly clock: PlaybackClock;

  private status: KaraokeStatus = "idle";
  private song: KaraokeSong | null = null;
  private lines: readonly KaraokeLine[] = [];
  private snapshot: KaraokeSnapshot = EMPTY_SNAPSHOT;
  private readonly listeners = new Set<() => void>();

  constructor(clock: PlaybackClock) {
    this.clock = clock;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): KaraokeSnapshot => this.snapshot;

  time = (): number => this.clock.time();

  /** Starts a new song: every line buffered so far is dropped. */
  setSong(song: KaraokeSong): void {
    // Publisher.restart() repeats the header for a seek or reconnect. It is
    // not a new song: keep the current frame populated while replacement line
    // records arrive, rather than flashing an empty lyric overlay.
    if (this.song?.id === song.id) {
      if (
        this.song.title === song.title &&
        this.song.duration === song.duration
      ) {
        return;
      }
      this.song = song;
      this.publish();
      return;
    }
    this.song = song;
    this.lines = [];
    this.publish();
  }

  /**
   * Adds a line, or replaces the line already held under the same id (a
   * correction or a replay). Lines may arrive in any order; the store keeps
   * them sorted.
   */
  addLine(line: KaraokeLine): void {
    const next = this.lines.slice();
    const existing = next.findIndex((held) => held.id === line.id);
    if (existing !== -1) {
      if (sameLine(next[existing], line)) return;
      next.splice(existing, 1);
    }
    let at = next.length;
    while (at > 0 && compareLines(next[at - 1], line) > 0) at -= 1;
    next.splice(at, 0, line);
    this.lines = next;
    this.publish();
  }

  /**
   * Applies a transport change reported by the sender: the clock is
   * (re)anchored at `at` every time. Subscribers are told when the status
   * changed — and also when a resting clock moved to another position (a
   * seek while paused), because then the time a renderer shows has changed
   * even though the status has not.
   */
  setTransport(state: KaraokeTransportState, at: number): void {
    // Where a resting clock stood: a playing one moves on its own.
    const restingAt = this.status === "playing" ? null : this.clock.time();
    if (state === "playing") this.clock.play(at);
    else if (state === "paused") this.clock.pause(at);
    else this.clock.stop();
    if (state === this.status) {
      if (restingAt === null || this.clock.time() === restingAt) return;
    }
    this.status = state;
    this.publish();
  }

  /** Drops every subscriber; the store is unusable afterwards. */
  dispose(): void {
    this.listeners.clear();
  }

  private publish(): void {
    this.snapshot = { status: this.status, song: this.song, lines: this.lines };
    for (const listener of [...this.listeners]) listener();
  }
}
