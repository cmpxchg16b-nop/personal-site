// A whole song's lyric data: the line records, how they are grouped into
// messages, and where the count-ins are.

import type { KaraokeLineRecord } from "./types";

/** A place in a song worth jumping to. */
export interface LyricsLandmark {
  readonly kind: "intro" | "chorus";
  /** The media time to jump to, in seconds. */
  readonly at: number;
}

export interface LyricsDocument {
  readonly id: string;
  readonly title: string;
  /** Seconds: the last anchor plus the tail. */
  readonly duration: number;
  /** The `line` records, in stage order. */
  readonly lines: readonly KaraokeLineRecord[];
  /** How the lines are grouped into messages. */
  readonly batches: readonly (readonly KaraokeLineRecord[])[];
  readonly landmarks: readonly LyricsLandmark[];
}

export interface LyricsDocumentSpec {
  readonly id: string;
  readonly title: string;
  /** Validated line records, in stage order. */
  readonly lines: readonly KaraokeLineRecord[];
  /** Seconds of silence after the last anchor; 2 by default. */
  readonly tail?: number;
  /** Lines per message, in order; the last size repeats. */
  readonly batchSizes?: readonly number[];
}

const DEFAULT_TAIL = 2;
// Lines per message: two, then one, then three, and so on.
const DEFAULT_BATCH_SIZES: readonly number[] = [2, 1, 3];

/** Groups lines into messages of the given sizes (the last size repeats). */
export function batchLines(
  lines: readonly KaraokeLineRecord[],
  sizes: readonly number[],
): KaraokeLineRecord[][] {
  const batches: KaraokeLineRecord[][] = [];
  let from = 0;
  for (let i = 0; from < lines.length; i++) {
    const size = sizes[Math.min(i, sizes.length - 1)];
    batches.push(lines.slice(from, from + size));
    from += size;
  }
  return batches;
}

/** Assembles the document of a set of validated line records. */
export function createLyricsDocument(spec: LyricsDocumentSpec): LyricsDocument {
  const landmarks: LyricsLandmark[] = [];
  let end = 0;
  spec.lines.forEach((line, index) => {
    for (const anchor of line.anchors) {
      if (anchor.t > end) end = anchor.t;
    }
    if (line.cue !== undefined) {
      landmarks.push({
        kind: index === 0 ? "intro" : "chorus",
        // A jump lands a second before the dots appear, so the whole
        // count-in can be watched from its first dot.
        at: Math.max(0, line.cue.at - 1),
      });
    }
  });
  return {
    id: spec.id,
    title: spec.title,
    duration: end + (spec.tail ?? DEFAULT_TAIL),
    lines: spec.lines,
    batches: batchLines(spec.lines, spec.batchSizes ?? DEFAULT_BATCH_SIZES),
    landmarks,
  };
}
