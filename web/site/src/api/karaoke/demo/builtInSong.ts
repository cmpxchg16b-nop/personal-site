// The demo's built-in song: a short original pentatonic tune with original
// placeholder lyrics, so the page works with no lyric data of its own.
// Every character is sung on one note and its coloring is anchored to that
// note's end; long notes show the coloring moving slowly through a single
// character. The count-in reproduces the reference timeline: the cue
// appears at 0s, its dots go out at 1s and 2s, the last one blinks from 2s
// and is gone when the first character starts at 3.2s. The last line has
// two anchors only — four and a half characters under one long note.

import { splitGraphemes } from "../data/graphemes";
import type { KaraokeAnchor, KaraokeLineRecord } from "../data/types";
import { createSong, type DemoSong } from "./song";

// 100 BPM: an eighth note (0.3s) is the usual pace of one character.
const BEAT = 0.6;
// The count-in of the reference timeline: 3.2s from the cue to the first word.
const FIRST_LINE_START = 3.2;
// Every line takes 8 beats of singing and is followed by 2 beats of rest.
const LINE_BEATS = 8;
const REST_BEATS = 2;
const LINE_SLOT = (LINE_BEATS + REST_BEATS) * BEAT;

interface BuiltInLine {
  readonly text: string;
  /** Beats per character. */
  readonly beats: readonly number[];
  /** Anchors in beats, for lines that are not anchored character by character. */
  readonly anchors?: readonly { readonly beat: number; readonly p: number }[];
}

const LINES: readonly BuiltInLine[] = [
  { text: "晚风轻轻吹过旧窗台", beats: [0.5, 0.5, 0.5, 0.5, 1, 0.5, 0.5, 1, 3] },
  { text: "请别把眼泪悄悄藏起", beats: [0.5, 0.5, 1, 0.5, 0.5, 0.5, 0.5, 1, 3] },
  { text: "夜色轻轻地落在窗前", beats: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 1, 1, 3] },
  { text: "我把思念折成小纸船", beats: [1, 0.5, 0.5, 1, 0.5, 0.5, 1, 0.5, 2.5] },
  { text: "载着它漂向你的岸边", beats: [0.5, 0.5, 0.5, 0.5, 1, 0.5, 0.5, 1, 3] },
  {
    text: "我们再唱起这一首歌",
    beats: [4, 4],
    anchors: [
      { beat: 4, p: 4.5 },
      { beat: 8, p: 9 },
    ],
  },
];

function buildLine(spec: BuiltInLine, index: number): KaraokeLineRecord {
  const start = FIRST_LINE_START + index * LINE_SLOT;
  const characters = splitGraphemes(spec.text).length;
  const anchors: KaraokeAnchor[] = [];
  if (spec.anchors !== undefined) {
    for (const anchor of spec.anchors) {
      anchors.push({ t: start + anchor.beat * BEAT, p: anchor.p });
    }
  } else {
    if (spec.beats.length !== characters) {
      throw new Error(
        `built-in song: line ${index + 1} has ${characters} characters but ${spec.beats.length} beats`,
      );
    }
    let beat = 0;
    for (let i = 0; i < characters; i++) {
      beat += spec.beats[i];
      anchors.push({ t: start + beat * BEAT, p: i + 1 });
    }
  }
  const total = spec.beats.reduce((sum, value) => sum + value, 0);
  if (Math.abs(total - LINE_BEATS) > 1e-9) {
    throw new Error(
      `built-in song: line ${index + 1} lasts ${total} beats, expected ${LINE_BEATS}`,
    );
  }
  return {
    type: "line",
    id: `l${index + 1}`,
    start,
    text: spec.text,
    anchors,
    ...(index === 0 ? { cue: { at: 0, out: [1, 2] as const } } : {}),
  };
}

/** Builds the built-in demo song. Deterministic: the same tune every time. */
export function createBuiltInSong(): DemoSong {
  return createSong({
    id: "demo-window-sill",
    title: "旧窗台（内置演示曲）",
    lines: LINES.map(buildLine),
    tail: 1,
  });
}
