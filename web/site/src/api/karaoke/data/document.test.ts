import { describe, expect, it } from "vitest";

import { batchLines, createLyricsDocument } from "./document";
import type { KaraokeLineRecord } from "./types";
import { near } from "../testing/near";

function line(
  id: string,
  start: number,
  cue?: { at: number; out: [number, number] },
): KaraokeLineRecord {
  return {
    type: "line",
    id,
    start,
    text: "甲乙",
    anchors: [{ t: start + 1, p: 2 }],
    ...(cue === undefined ? {} : { cue }),
  };
}

const LINES = [
  line("l1", 3.2, { at: 0, out: [1, 2] }),
  line("l2", 6),
  line("l3", 12),
  line("l4", 18),
  line("l5", 24, { at: 20, out: [21, 22] }),
];

describe("batchLines", () => {
  it("cycles through the sizes", () => {
    expect(batchLines(LINES, [2, 1, 3]).map((batch) => batch.length)).toEqual([
      2, 1, 2,
    ]);
    expect(batchLines(LINES, [2]).map((batch) => batch.length)).toEqual([
      2, 2, 1,
    ]);
  });

  it("takes every line when the sizes run out, and none when there are none", () => {
    expect(batchLines(LINES, [10]).map((batch) => batch.length)).toEqual([5]);
    expect(batchLines([], [2, 1])).toEqual([]);
  });
});

describe("createLyricsDocument", () => {
  it("runs from the lines to just past the last anchor", () => {
    const document = createLyricsDocument({ id: "s", title: "T", lines: LINES });
    expect(document.id).toBe("s");
    expect(document.title).toBe("T");
    expect(document.lines).toBe(LINES);
    // The last anchor is l5's, at 25s; two seconds of tail by default.
    expect(document.duration).toBeCloseTo(27, 9);
    expect(
      createLyricsDocument({ id: "s", title: "T", lines: LINES, tail: 0.5 })
        .duration,
    ).toBeCloseTo(25.5, 9);
    expect(document.batches.map((batch) => batch.map((each) => each.id))).toEqual(
      [["l1", "l2"], ["l3"], ["l4", "l5"]],
    );
  });

  it("groups the lines as asked", () => {
    const document = createLyricsDocument({
      id: "s",
      title: "T",
      lines: LINES,
      batchSizes: [4],
    });
    expect(document.batches.map((batch) => batch.length)).toEqual([4, 1]);
  });

  it("marks every count-in as a place to jump to", () => {
    const document = createLyricsDocument({ id: "s", title: "T", lines: LINES });
    expect(document.landmarks).toMatchObject([
      { kind: "intro", at: near(0) },
      // A jump lands a second before the dots appear.
      { kind: "chorus", at: near(19) },
    ]);
  });
});
