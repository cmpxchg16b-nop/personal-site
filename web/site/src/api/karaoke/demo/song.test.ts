import { describe, expect, it } from "vitest";

import type { KaraokeLineRecord } from "../data/types";
import { createBuiltInSong } from "./builtInSong";
import { createSong } from "./song";
import { near } from "../testing/near";

function line(
  id: string,
  start: number,
  text: string,
  anchors: readonly { t: number; p: number }[],
  cue?: { at: number; out: [number, number] },
): KaraokeLineRecord {
  return {
    type: "line",
    id,
    start,
    text,
    anchors,
    ...(cue === undefined ? {} : { cue }),
  };
}

describe("createBuiltInSong", () => {
  const song = createBuiltInSong();

  it("opens with the reference count-in", () => {
    const first = song.lyrics.lines[0];
    expect(first.cue).toEqual({ at: 0, out: [1, 2] });
    expect(first.start).toBeCloseTo(3.2, 9);
    // The first character is sung 0.3s after the line starts.
    expect(first.anchors[0]).toMatchObject({ t: near(3.5), p: near(1) });
    expect(song.lyrics.landmarks).toEqual([{ kind: "intro", at: 0 }]);
  });

  it("gives every line at least one anchor, and the last one only two", () => {
    expect(song.lyrics.lines).toHaveLength(6);
    for (const each of song.lyrics.lines) {
      expect(each.anchors.length).toBeGreaterThanOrEqual(1);
    }
    expect(song.lyrics.lines[5].anchors).toHaveLength(2);
    expect(song.lyrics.lines[5].anchors[0].p).toBeCloseTo(4.5, 9);
    for (const each of song.lyrics.lines.slice(1)) {
      expect(each.cue).toBeUndefined();
    }
  });

  it("sings one note per anchor interval", () => {
    const first = song.lyrics.lines[0];
    expect(song.melody).toHaveLength(
      song.lyrics.lines.reduce((sum, each) => sum + each.anchors.length, 0),
    );
    expect(song.melody[0].t).toBe(first.start);
    expect(song.melody[0].slot).toBeCloseTo(0.3, 10);
    expect(song.melody[0].d).toBeCloseTo(0.3 * 0.96, 10);
    const second = song.melody[1];
    expect(second.t).toBeCloseTo(first.anchors[0].t, 10);
    expect(second.slot).toBeCloseTo(first.anchors[1].t - first.anchors[0].t, 10);
    // Every note is a real pitch.
    for (const note of song.melody) expect(note.hz).toBeGreaterThan(200);
  });

  it("runs from the first cue to just past the last anchor", () => {
    const lines = song.lyrics.lines;
    const last = lines[lines.length - 1];
    const lastAnchor = last.anchors[last.anchors.length - 1].t;
    expect(song.lyrics.duration).toBeCloseTo(lastAnchor + 1, 10);
    expect(song.melodyAt(3.4)?.t).toBeCloseTo(3.2, 9);
    expect(song.melodyAt(lastAnchor)).toBeNull();
  });

  it("is deterministic", () => {
    const again = createBuiltInSong();
    expect(again.melody).toEqual(song.melody);
    expect(again.lyrics).toEqual(song.lyrics);
  });
});

describe("createSong", () => {
  const lines = [
    line("l1", 3.2, "甲乙", [{ t: 4, p: 2 }], { at: 0, out: [1, 2] }),
    line("l2", 10, "丙丁戊", [
      { t: 10.5, p: 1 },
      { t: 11, p: 2 },
      { t: 12, p: 3 },
    ]),
    line("l3", 20, "己庚", [{ t: 21, p: 2 }], { at: 16, out: [17, 18] }),
  ];
  const song = createSong({ id: "s", title: "T", lines });

  it("derives the tune from the anchors", () => {
    expect(song.melody.map((note) => [note.t, note.slot])).toEqual([
      [near(3.2), near(0.8)],
      [near(10), near(0.5)],
      [near(10.5), near(0.5)],
      [near(11), near(1)],
      [near(20), near(1)],
    ]);
    expect(song.lyrics.duration).toBeCloseTo(23, 9);
  });

  it("skips an anchor interval that has no length", () => {
    const stalled = createSong({
      id: "s",
      title: "T",
      lines: [line("l1", 0, "甲乙", [{ t: 0, p: 0 }, { t: 1, p: 2 }])],
    });
    expect(stalled.melody.map((note) => note.t)).toEqual([0]);
  });

  it("marks every cue as a place to jump to", () => {
    expect(song.lyrics.landmarks).toMatchObject([
      { kind: "intro", at: near(0) },
      { kind: "chorus", at: near(15) },
    ]);
  });

  it("groups the lines into messages of two, one and three", () => {
    expect(
      song.lyrics.batches.map((batch) => batch.map((each) => each.id)),
    ).toEqual([["l1", "l2"], ["l3"]]);
  });

  it("renders its track data once", async () => {
    const first = song.render();
    expect(song.render()).toBe(first);
    const track = await first;
    expect(track.sampleRate).toBe(song.sampleRate);
    expect(track.duration).toBeCloseTo(23, 9);
    expect(track.samples).toHaveLength(Math.ceil(23 * song.sampleRate));
    let peak = 0;
    for (const sample of track.samples) peak = Math.max(peak, Math.abs(sample));
    expect(peak).toBeGreaterThan(0.05);
    expect(peak).toBeLessThan(1);
  });
});
