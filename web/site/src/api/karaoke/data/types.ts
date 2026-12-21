// The karaoke lyric data model: what travels on the wire (NDJSON records)
// and what the receiver keeps in memory.
//
// Positions (`p`) are measured in grapheme clusters counted from the start of
// the line's text, as a float: 2 means two whole characters are colored, 2.5
// means the third character is colored halfway, 2.37 a bit more than a third
// of it. Times (`t`, `start`, `at`, `out`) are seconds on the song's media
// clock — the same clock the audio track is playing on.

// The three transport states a sender can report.
export type KaraokeTransportState = "playing" | "paused" | "stopped";

/**
 * One time anchor: "at media time `t`, the coloring has reached position
 * `p`". Anchors of a line are monotonic in both `t` and `p`; the coloring
 * moves linearly between neighbouring anchors.
 */
export interface KaraokeAnchor {
  readonly t: number;
  readonly p: number;
}

/**
 * The special start cue shown to the left of its line: three dots that go
 * out one by one, the last of which blinks a few times before it vanishes
 * exactly when the line's first character starts to color.
 *
 * - `at`: when the three dots appear.
 * - `out`: when the first two dots are gone, in the order they go: `out[0]`
 *   is the rightmost dot (the one next to the text), `out[1]` the middle one.
 *   The remaining leftmost dot blinks from `out[1]` until the line's `start`.
 */
export interface KaraokeCue {
  readonly at: number;
  readonly out: readonly [number, number];
}

/** `song` record: starts a new song and drops everything buffered before. */
export interface KaraokeSongRecord {
  readonly type: "song";
  readonly id: string;
  readonly title?: string;
  readonly duration?: number;
}

/** `line` record: one lyric line with its anchors (at least one). */
export interface KaraokeLineRecord {
  readonly type: "line";
  readonly id: string;
  /** When the coloring starts, at position 0. */
  readonly start: number;
  readonly text: string;
  readonly anchors: readonly KaraokeAnchor[];
  readonly cue?: KaraokeCue;
}

/** `transport` record: a play / pause / stop change, with the media position. */
export interface KaraokeTransportRecord {
  readonly type: "transport";
  readonly state: KaraokeTransportState;
  readonly at: number;
}

/** `clock` record: the sender's media position right now (while playing). */
export interface KaraokeClockRecord {
  readonly type: "clock";
  readonly at: number;
}

/**
 * `ping` record: the receiver asks the sender to echo it back at once, so
 * the receiver can measure how long a record takes to arrive. `t` is the
 * receiver's own monotonic time, which the echo brings back unchanged.
 */
export interface KaraokePingRecord {
  readonly type: "ping";
  readonly id: number;
  readonly t: number;
}

/** `pong` record: the echo of a `ping`, stamped with the sender's media time. */
export interface KaraokePongRecord {
  readonly type: "pong";
  readonly id: number;
  readonly t: number;
  readonly at: number;
}

export type KaraokeRecord =
  | KaraokeSongRecord
  | KaraokeLineRecord
  | KaraokeTransportRecord
  | KaraokeClockRecord
  | KaraokePingRecord
  | KaraokePongRecord;

/** The number of dots a start cue renders. */
export const CUE_DOTS = 3;

/**
 * A validated line in the receiver's model: the wire record plus what was
 * derived from it. Immutable — a corrected line arrives as a new object.
 */
export interface KaraokeLine {
  readonly id: string;
  readonly text: string;
  /** The line's text split into grapheme clusters; `anchors[].p` counts these. */
  readonly graphemes: readonly string[];
  readonly start: number;
  readonly anchors: readonly KaraokeAnchor[];
  readonly cue: KaraokeCue | null;
  /** When the line takes the stage: its cue's `at`, else its `start`. */
  readonly activateAt: number;
}

/** The current song's identity, as announced by the `song` record. */
export interface KaraokeSong {
  readonly id: string;
  readonly title: string | null;
  readonly duration: number | null;
}
