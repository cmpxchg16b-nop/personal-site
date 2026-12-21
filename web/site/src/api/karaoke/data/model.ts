// From validated wire records to the in-memory line model.

import { splitGraphemes } from "./graphemes";
import type { KaraokeLine, KaraokeLineRecord } from "./types";

/** Builds the immutable model line of a validated `line` record. */
export function buildLine(record: KaraokeLineRecord): KaraokeLine {
  const cue =
    record.cue === undefined
      ? null
      : { at: record.cue.at, out: [record.cue.out[0], record.cue.out[1]] as const };
  return {
    id: record.id,
    text: record.text,
    graphemes: splitGraphemes(record.text),
    start: record.start,
    anchors: record.anchors.map((anchor) => ({ t: anchor.t, p: anchor.p })),
    cue,
    activateAt: cue === null ? record.start : cue.at,
  };
}

/** Sort order of lines on stage: by activation time, then by singing start. */
export function compareLines(a: KaraokeLine, b: KaraokeLine): number {
  return a.activateAt - b.activateAt || a.start - b.start;
}

/** Whether two model lines carry the same content (a re-sent line). */
export function sameLine(a: KaraokeLine, b: KaraokeLine): boolean {
  if (
    a.id !== b.id ||
    a.text !== b.text ||
    a.start !== b.start ||
    a.anchors.length !== b.anchors.length ||
    (a.cue === null) !== (b.cue === null)
  ) {
    return false;
  }
  for (let i = 0; i < a.anchors.length; i++) {
    if (a.anchors[i].t !== b.anchors[i].t || a.anchors[i].p !== b.anchors[i].p) {
      return false;
    }
  }
  if (a.cue !== null && b.cue !== null) {
    if (a.cue.at !== b.cue.at || a.cue.out[0] !== b.cue.out[0] || a.cue.out[1] !== b.cue.out[1]) {
      return false;
    }
  }
  return true;
}
