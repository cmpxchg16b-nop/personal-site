import { describe, expect, it } from "vitest";

import {
  renderNotes,
  renderTrack,
  TRACK_SAMPLE_RATE,
  type AudioNote,
} from "./track";

const note = (over: Partial<AudioNote> = {}): AudioNote => ({
  t: 1,
  d: 0.5,
  slot: 0.5,
  hz: 440,
  gain: 0.2,
  decay: 0,
  attack: 0.01,
  ...over,
});

describe("renderNotes", () => {
  it("renders one sample per 1/sampleRate of duration", async () => {
    const pcm = await renderNotes([], 22050, 2);
    expect(pcm).toBeInstanceOf(Float32Array);
    expect(pcm).toHaveLength(44100);
    expect(pcm.every((sample) => sample === 0)).toBe(true);
  });

  it("shapes one note: silence, attack, sustain, release", async () => {
    const pcm = await renderNotes([note()], 22050, 2);
    const at = (seconds: number) => Math.abs(pcm[Math.round(seconds * 22050)]);
    const peakBetween = (from: number, to: number) => {
      let peak = 0;
      for (let i = Math.round(from * 22050); i < Math.round(to * 22050); i++) {
        peak = Math.max(peak, Math.abs(pcm[i]));
      }
      return peak;
    };
    expect(at(0.5)).toBeCloseTo(0, 9);
    expect(at(1)).toBeLessThan(0.01);
    // The fundamental plus its two partials, at full envelope.
    const sustain = peakBetween(1.05, 1.2);
    expect(sustain).toBeGreaterThan(0.15);
    expect(sustain).toBeLessThanOrEqual(0.2 * 1.38);
    // Faded out by the end of the note.
    expect(peakBetween(1.498, 1.5)).toBeLessThan(0.01);
    expect(at(1.6)).toBeCloseTo(0, 9);
  });

  it("sings the note at its pitch", async () => {
    const pcm = await renderNotes([note({ d: 2 })], 22050, 4);
    // Zero crossings over one second of sustain: two per period.
    const from = Math.round(1.1 * 22050);
    let crossings = 0;
    for (let i = from + 1; i < from + 22050; i++) {
      if (pcm[i - 1] < 0 && pcm[i] >= 0) crossings += 1;
    }
    expect(crossings).toBeGreaterThanOrEqual(439);
    expect(crossings).toBeLessThanOrEqual(441);
  });

  it("mixes overlapping notes without clipping", async () => {
    const notes = Array.from({ length: 40 }, (_, i) =>
      note({ t: i * 0.1, d: 0.6, gain: 0.2 }),
    );
    const pcm = await renderNotes(notes, 22050, 5);
    let peak = 0;
    for (const sample of pcm) peak = Math.max(peak, Math.abs(sample));
    expect(peak).toBeGreaterThan(0.5);
    expect(peak).toBeLessThan(1);
  });

  it("ignores a note that does not fit", async () => {
    const pcm = await renderNotes(
      [note({ t: 1.9, d: 0.5 }), note({ t: -1, d: 0.5 })],
      22050,
      2,
    );
    expect(pcm).toHaveLength(44100);
    expect(Math.abs(pcm[44099])).toBeLessThan(0.01);
  });

  it("renders the same samples every time", async () => {
    const notes = [note(), note({ t: 1.5, hz: 660, d: 1.2 })];
    const first = await renderNotes(notes, 22050, 4);
    const second = await renderNotes(notes, 22050, 4);
    expect(first).toEqual(second);
  });
});

describe("renderTrack", () => {
  it("returns the samples with their rate and duration", async () => {
    const track = await renderTrack([note()], TRACK_SAMPLE_RATE, 2);
    expect(track.sampleRate).toBe(22050);
    expect(track.duration).toBeCloseTo(2, 9);
    expect(track.samples).toHaveLength(44100);
  });
});
