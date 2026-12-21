import { describe, expect, it } from "vitest";

import { buildLine } from "./model";
import {
  CUE_BLINK_PERIOD,
  cueDotStates,
  karaokeStage,
  lineProgress,
  lineScrollProgress,
  STAGE_LEAVE_SECONDS,
} from "./progress";
import type { KaraokeAnchor, KaraokeCue, KaraokeLine } from "./types";
import { near } from "../testing/near";

function line(
  text: string,
  start: number,
  anchors: readonly KaraokeAnchor[],
  cue?: KaraokeCue,
): KaraokeLine {
  return buildLine({ type: "line", id: text, start, text, anchors, cue });
}

// The reference count-in: three dots at t0, gone one by one at +1s and
// +2s, the last one blinking until the first character starts at +3.2s.
// One character per 0.3s after that.
const COUNT_IN = { at: 0, out: [1, 2] as const };
const REFERENCE = line(
  "晚风轻轻吹过旧窗台",
  3.2,
  Array.from({ length: 9 }, (_, i) => ({ t: 3.5 + i * 0.3, p: i + 1 })),
  COUNT_IN,
);

describe("lineProgress", () => {
  it("holds at zero until the line starts", () => {
    expect(lineProgress(REFERENCE, 0)).toBeCloseTo(0, 9);
    expect(lineProgress(REFERENCE, 3.2)).toBeCloseTo(0, 9);
    expect(lineProgress(REFERENCE, Number.NaN)).toBeCloseTo(0, 9);
  });

  it("moves linearly from the start to the first anchor", () => {
    expect(lineProgress(REFERENCE, 3.2 + 0.3 * 0.25)).toBeCloseTo(0.25, 10);
    expect(lineProgress(REFERENCE, 3.2 + 0.3 * 0.37)).toBeCloseTo(0.37, 10);
  });

  it("moves linearly between anchors, at any fraction", () => {
    // Half of the second character.
    expect(lineProgress(REFERENCE, 3.5 + 0.15)).toBeCloseTo(1.5, 10);
    // A third of the way through the third character.
    expect(lineProgress(REFERENCE, 3.8 + 0.1)).toBeCloseTo(2 + 1 / 3, 10);
    // 1% into the last, held character.
    expect(lineProgress(REFERENCE, 5.6 + 0.003)).toBeCloseTo(8.01, 10);
  });

  it("holds at the last anchor afterwards", () => {
    expect(lineProgress(REFERENCE, 5.9)).toBeCloseTo(9, 9);
    expect(lineProgress(REFERENCE, 60)).toBeCloseTo(9, 9);
  });

  it("needs a single anchor only", () => {
    const one = line("啊", 10, [{ t: 12, p: 1 }]);
    expect(lineProgress(one, 10.5)).toBeCloseTo(0.25, 10);
    expect(lineProgress(one, 11)).toBeCloseTo(0.5, 10);
    expect(lineProgress(one, 12)).toBeCloseTo(1, 9);
  });

  it("keeps text past the last anchor uncolored", () => {
    const partial = line("晚风轻轻。", 0, [{ t: 2, p: 4 }]);
    expect(lineProgress(partial, 2)).toBeCloseTo(4, 9);
    expect(lineProgress(partial, 99)).toBeCloseTo(4, 9);
  });

  it("holds between two anchors at the same position", () => {
    const held = line("甲乙丙", 0, [
      { t: 1, p: 1 },
      { t: 3, p: 1 },
      { t: 4, p: 3 },
    ]);
    expect(lineProgress(held, 2)).toBeCloseTo(1, 9);
    expect(lineProgress(held, 3.5)).toBeCloseTo(2, 10);
  });

  it("sweeps unevenly through a sparsely anchored line", () => {
    const sparse = line("我们再唱起这一首歌", 0, [
      { t: 2.4, p: 4.5 },
      { t: 4.8, p: 9 },
    ]);
    expect(lineProgress(sparse, 1.2)).toBeCloseTo(2.25, 10);
    expect(lineProgress(sparse, 3.6)).toBeCloseTo(6.75, 10);
  });
});

describe("lineScrollProgress", () => {
  it("moves only between the singing start and last anchor", () => {
    expect(lineScrollProgress(REFERENCE, 3.2)).toBeCloseTo(0, 9);
    expect(lineScrollProgress(REFERENCE, 3.8)).toBeCloseTo(2 / 9, 9);
    expect(lineScrollProgress(REFERENCE, 5.9)).toBeCloseTo(1, 9);
    expect(lineScrollProgress(REFERENCE, 99)).toBeCloseTo(1, 9);
  });

  it("stays put for a zero-duration line", () => {
    const held = line("甲", 1, [{ t: 1, p: 0 }]);
    expect(lineScrollProgress(held, 2)).toBeCloseTo(0, 9);
  });
});

describe("cueDotStates", () => {
  const dots = (time: number, period = CUE_BLINK_PERIOD) =>
    cueDotStates(REFERENCE, time, period);

  it("shows three solid dots from the cue's start", () => {
    const solid = [
      { opacity: near(1), fill: near(1) },
      { opacity: near(1), fill: near(1) },
      { opacity: near(1), fill: near(1) },
    ];
    expect(dots(0)).toMatchObject(solid);
    expect(dots(0.5)).toMatchObject(solid);
  });

  it("shows nothing before the cue's start", () => {
    for (const dot of dots(-0.5) ?? []) expect(dot.opacity).toBeCloseTo(0, 9);
  });

  it("takes the dots away one by one, leftmost first", () => {
    const at1 = dots(1) ?? [];
    expect(at1.map((dot) => dot.opacity)).toEqual([near(0), near(1), near(1)]);
    const at2 = dots(2) ?? [];
    expect(at2.map((dot) => dot.opacity)).toEqual([near(0), near(0), near(1)]);
  });

  it("fades each dot out just before its time is up", () => {
    const fading = dots(0.91) ?? [];
    expect(fading[0].opacity).toBeGreaterThan(0);
    expect(fading[0].opacity).toBeLessThan(1);
    expect(dots(0.5)?.[0].opacity).toBeCloseTo(1, 9);
  });

  it("breathes the last dot between solid and hollow", () => {
    expect(dots(2)?.[2].fill).toBeCloseTo(1, 9);
    expect(dots(2.3)?.[2].fill).toBeCloseTo(0, 10);
    expect(dots(2.6)?.[2].fill).toBeCloseTo(1, 10);
    expect(dots(2.9)?.[2].fill).toBeCloseTo(0, 10);
    expect(dots(2.15)?.[2].fill).toBeCloseTo(0.5, 10);
    // Every moment of the blink keeps the dot visible.
    for (const time of [2.1, 2.3, 2.45, 2.6, 2.8]) {
      expect(dots(time)?.[2].opacity).toBeCloseTo(1, 9);
    }
  });

  it("fades the last dot away over the final half breath", () => {
    expect(dots(2.9)?.[2].opacity).toBeCloseTo(1, 9);
    expect(dots(3.05)?.[2].opacity).toBeCloseTo(0.5, 10);
    expect(dots(3.2)?.[2].opacity).toBeCloseTo(0, 9);
    expect(dots(5)?.[2].opacity).toBeCloseTo(0, 9);
  });

  it("blinks at the requested period", () => {
    expect(dots(2.5, 1)?.[2].fill).toBeCloseTo(0, 10);
    expect(dots(3, 1)?.[2].fill).toBeCloseTo(1, 10);
    // A period of zero would divide by zero: the default stands.
    expect(dots(2.3, 0)?.[2].fill).toBeCloseTo(0, 10);
  });

  it("has nothing to say about a line without a cue", () => {
    expect(cueDotStates(line("甲", 0, [{ t: 1, p: 1 }]), 0.5)).toBeNull();
  });
});

describe("karaokeStage", () => {
  const a = line("甲乙", 1, [{ t: 2, p: 2 }]);
  const b = line("丙丁", 3, [{ t: 4, p: 2 }]);
  const c = line("戊己", 5, [{ t: 6, p: 2 }]);
  const lines = [a, b, c];

  it("previews the first line before it starts", () => {
    expect(karaokeStage(lines, 0, 2)).toEqual([
      { line: a, role: "next", since: near(0) },
    ]);
  });

  it("shows the current line and its preview, with the time each has held its role", () => {
    expect(karaokeStage(lines, 1.5, 2)).toEqual([
      { line: a, role: "current", since: near(0.5) },
      { line: b, role: "next", since: near(0) },
    ]);
    // The instant b takes the stage: a has been replaced for no time at
    // all, and b has been current for none.
    expect(karaokeStage(lines, 3, 2)).toEqual([
      { line: a, role: "previous", since: 0 },
      { line: b, role: "current", since: 0 },
      { line: c, role: "next", since: near(0) },
    ]);
  });

  it("keeps the replaced line only while it fades", () => {
    const leaving = karaokeStage(lines, 3 + STAGE_LEAVE_SECONDS / 2, 2);
    expect(leaving[0].line).toBe(a);
    expect(leaving[0].role).toBe("previous");
    expect(leaving[0].since).toBeCloseTo(STAGE_LEAVE_SECONDS / 2, 10);
    // The line that replaced it has held the stage for exactly as long.
    expect(leaving[1].role).toBe("current");
    expect(leaving[1].since).toBeCloseTo(STAGE_LEAVE_SECONDS / 2, 10);
    expect(
      karaokeStage(lines, 3 + STAGE_LEAVE_SECONDS + 0.01, 2).map((e) => e.line),
    ).toEqual([b, c]);
  });

  it("shows one line at most when asked to", () => {
    expect(karaokeStage(lines, 3.1, 1).map((e) => [e.line, e.role])).toEqual([
      [a, "previous"],
      [b, "current"],
    ]);
    expect(karaokeStage(lines, 4, 1).map((e) => e.line)).toEqual([b]);
    expect(karaokeStage(lines, 4, 0)).toEqual([]);
  });

  it("never overlaps multiple previews beyond the supported two rows", () => {
    expect(karaokeStage(lines, 4, 3).map((entry) => entry.role)).toEqual([
      "current",
      "next",
    ]);
  });

  it("brings a cued line on stage with its cue", () => {
    const cued = line("庚辛", 8, [{ t: 9, p: 2 }], { at: 7, out: [7.5, 7.8] });
    expect(karaokeStage([a, cued], 7.2, 2).map((e) => [e.line, e.role])).toEqual([
      [a, "previous"],
      [cued, "current"],
    ]);
  });

  it("ends on the last line alone", () => {
    expect(karaokeStage(lines, 5.1, 2).map((e) => [e.line, e.role])).toEqual([
      [b, "previous"],
      [c, "current"],
    ]);
    expect(karaokeStage(lines, 7, 2).map((e) => e.line)).toEqual([c]);
    expect(karaokeStage([], 7, 2)).toEqual([]);
  });
});
