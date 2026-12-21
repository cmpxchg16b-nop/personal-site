// Pure functions over the lyric model: how far a line is colored at a given
// media time, what the start cue's dots look like, and which lines are on
// stage. Nothing here touches the DOM, the clock or the network, so the
// rendering rules can be tested — and reasoned about — on their own.

import { CUE_DOTS, type KaraokeLine } from "./types";

/**
 * How far the coloring of `line` has reached at media time `time`, in
 * graphemes from the start of the line (0..graphemes.length). The value is
 * continuous: 3.4 means the fourth character is 40% colored.
 *
 * The path is piecewise linear through `(line.start, 0)` and the line's
 * anchors, in order. Before `start` nothing is colored; after the last
 * anchor the coloring holds at that anchor's position (text past the last
 * anchor — a trailing punctuation mark, say — is never colored).
 */
export function lineProgress(line: KaraokeLine, time: number): number {
  const { start, anchors } = line;
  if (!(time > start) || anchors.length === 0) return 0;

  // The last anchor already reached; -1 when even the first one is ahead.
  let reached = -1;
  for (let i = 0; i < anchors.length; i++) {
    if (anchors[i].t <= time) reached = i;
    else break;
  }

  let position: number;
  if (reached === anchors.length - 1) {
    position = anchors[reached].p;
  } else {
    const from = reached === -1 ? { t: start, p: 0 } : anchors[reached];
    const to = anchors[reached + 1];
    // to.t > time >= from.t, so the span is positive.
    position = from.p + ((to.p - from.p) * (time - from.t)) / (to.t - from.t);
  }

  const length = line.graphemes.length;
  return position < 0 ? 0 : position > length ? length : position;
}

/**
 * How far an overflowing line should scroll, from its first sung instant to
 * its last anchor. The renderer uses this only for current/frozen previous
 * lines; previews always stay at zero. CSS turns it into actual overflow px.
 */
export function lineScrollProgress(line: KaraokeLine, time: number): number {
  const end = line.anchors[line.anchors.length - 1]?.t ?? line.start;
  if (!(time > line.start) || !(end > line.start)) return 0;
  return clamp01((time - line.start) / (end - line.start));
}

/** How long a dot takes to fade away, ending exactly at its out time. */
export const CUE_DOT_FADE = 0.18;

/**
 * The default blink period of the cue's last dot: one solid-hollow breath
 * every 0.6s (about 1.7Hz) — slow enough to read as a calm "get ready",
 * fast enough that two or three breaths fit into a typical count-in.
 */
export const CUE_BLINK_PERIOD = 0.6;

/** One dot of a start cue: how visible it is, and how solid its center is. */
export interface CueDotState {
  /** 0 = gone (its space stays), 1 = fully visible. */
  readonly opacity: number;
  /** 1 = solid dot, 0 = hollow ring. */
  readonly fill: number;
}

function clamp01(value: number): number {
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

function dotOpacity(time: number, appearsAt: number, goneAt: number): number {
  const fadeFrom = Math.max(appearsAt, goneAt - CUE_DOT_FADE);
  if (fadeFrom >= goneAt) return time < goneAt ? 1 : 0;
  return clamp01((goneAt - time) / (goneAt - fadeFrom));
}

/**
 * The state of the three cue dots (left to right) of `line` at media time
 * `time`, or null when the line carries no cue.
 *
 * - Before `cue.at` nothing is visible.
 * - The leftmost dot fades out by `cue.out[0]`, the middle one by
 *   `cue.out[1]` (each fade ends exactly at its out time).
 * - The rightmost dot stays solid until the middle one is gone, then breathes
 *   between solid and hollow with `blinkPeriod` — solid at `out[1]`, hollow
 *   half a period later, solid again a period later — and fades away over
 *   the final half period, gone exactly when the line's coloring starts.
 */
export function cueDotStates(
  line: KaraokeLine,
  time: number,
  blinkPeriod: number = CUE_BLINK_PERIOD,
): CueDotState[] | null {
  const cue = line.cue;
  if (cue === null) return null;
  if (!(time >= cue.at)) {
    return Array.from({ length: CUE_DOTS }, () => ({ opacity: 0, fill: 1 }));
  }
  const period = blinkPeriod > 0 ? blinkPeriod : CUE_BLINK_PERIOD;

  const blinkStart = cue.out[1];
  const blinkSpan = line.start - blinkStart;
  const exit = Math.min(period / 2, Math.max(blinkSpan, 0));
  const lastOpacity =
    exit > 0 ? clamp01((line.start - time) / exit) : time < line.start ? 1 : 0;
  const fill =
    time > blinkStart
      ? 0.5 + 0.5 * Math.cos((2 * Math.PI * (time - blinkStart)) / period)
      : 1;

  const dots: CueDotState[] = [
    { opacity: dotOpacity(time, cue.at, cue.out[0]), fill: 1 },
    { opacity: dotOpacity(time, cue.at, cue.out[1]), fill: 1 },
    { opacity: lastOpacity, fill },
  ];
  return dots;
}

export type KaraokeRole = "previous" | "current" | "next";

/** A line on stage: the one being sung, the one previewed after it, or
 * the one that has just been replaced and is still fading out. */
export interface KaraokeStageLine {
  readonly line: KaraokeLine;
  readonly role: KaraokeRole;
  /**
   * How long the line has been in its role, in seconds: since it took the
   * stage for the current line, since the current line replaced it for a
   * leaving one, 0 for a preview. The overlay's enter and leave animations
   * are a function of this.
   */
  readonly since: number;
}

/** How long a replaced line stays on stage, fading out, in seconds. */
export const STAGE_LEAVE_SECONDS = 0.26;

/**
 * The lines on stage at media time `time`: the current line (the last one
 * whose `activateAt` has passed) and up to `maxLines - 1` previews after
 * it — plus, for `leave` seconds after the current line took over, the
 * line it replaced. Before the first line activates, that one line is
 * shown as a preview (two previews would stand in the same row). `lines`
 * must be sorted by `activateAt` (then `start`), as the store keeps them.
 *
 * The result depends on nothing but its arguments — including the
 * leaving line's fade-out and the current line's entrance, which are
 * functions of time rather than of what happened to be rendered before.
 */
export function karaokeStage(
  lines: readonly KaraokeLine[],
  time: number,
  maxLines: number,
  leave: number = STAGE_LEAVE_SECONDS,
): KaraokeStageLine[] {
  const requested = Number.isFinite(maxLines) ? Math.trunc(maxLines) : 2;
  if (requested <= 0) return [];
  let current = -1;
  for (let i = 0; i < lines.length; i++) {
    if (lines[i].activateAt <= time) current = i;
    else break;
  }
  const stage: KaraokeStageLine[] = [];
  // The layout has one current row and at most one preview row. Returning
  // more previews would paint them directly on top of one another.
  const limit = Math.min(current === -1 ? 1 : requested, 2);
  for (let i = Math.max(current, 0); i < lines.length && stage.length < limit; i++) {
    const line = lines[i];
    stage.push({
      line,
      role: i === current ? "current" : "next",
      since: i === current ? time - line.activateAt : 0,
    });
  }
  if (current > 0) {
    // The replaced line has been in its role for exactly as long as the
    // line that replaced it has been current.
    const since = stage[0].since;
    if (since < leave) {
      stage.unshift({ line: lines[current - 1], role: "previous", since });
    }
  }
  return stage;
}
