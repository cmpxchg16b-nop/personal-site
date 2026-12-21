// The demo's simulated song: a lyric document plus the audio track data
// that goes with it. This is where the simulation lives — a seeded tune
// generator that follows the lyric anchors — so that both kinds of data
// come from one description. It renders nothing and plays nothing: the
// audio module plays the track data this returns.

import {
  createLyricsDocument,
  type LyricsDocument,
} from "../data/document";
import {
  renderTrack,
  TRACK_SAMPLE_RATE,
  type AudioNote,
  type AudioTrackData,
} from "../data/track";
import type { KaraokeLineRecord } from "../data/types";

export interface DemoSong {
  /** The lyric data: lines, batches, landmarks. */
  readonly lyrics: LyricsDocument;
  /** The tune (without accompaniment) — what a listener would hum along. */
  readonly melody: readonly AudioNote[];
  readonly sampleRate: number;
  /** The melody note owning media time `t`, or null in a rest. */
  melodyAt(t: number): AudioNote | null;
  /** Renders the audio track data. Rendered once; later calls return the same. */
  render(): Promise<AudioTrackData>;
}

export interface SongSpec {
  readonly id: string;
  readonly title: string;
  /** Validated line records, in stage order. */
  readonly lines: readonly KaraokeLineRecord[];
  /** Seed of the generated tune. */
  readonly seed?: number;
  /** Seconds of silence after the last anchor. */
  readonly tail?: number;
}

const DEFAULT_SEED = 20261221;
// Notes sound slightly shorter than their slot so consecutive notes articulate.
const ARTICULATION = 0.96;

// The generated tune: C major pentatonic from C4 to G5.
const SCALE: readonly number[] = [60, 62, 64, 67, 69, 72, 74, 76, 79];
// Where a phrase may end: C, E or G.
const CADENCES: readonly number[] = [0, 2, 3, 5, 7, 8];
// One bass note under each line, cycling C, A, F, G.
const BASS: readonly number[] = [48, 45, 41, 43];
// Four soft bells under every count-in.
const BELLS: readonly number[] = [72, 76, 79, 84];
const BELL_STEP = 0.8;

function midiToHz(midi: number): number {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

/**
 * A deterministic tune generator: a seeded random walk over the pentatonic
 * scale that settles on a chord tone at the end of every line. The same
 * seed always plays the same tune.
 */
function createTune(seed: number): (cadence: boolean) => number {
  let state = seed >>> 0;
  const random = (): number => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
  let at = 4;
  return (cadence: boolean): number => {
    if (cadence) {
      let best = CADENCES[0];
      for (const candidate of CADENCES) {
        if (Math.abs(candidate - at) < Math.abs(best - at)) best = candidate;
      }
      at = best;
    } else {
      const step = (random() < 0.5 ? -1 : 1) * (random() < 0.3 ? 2 : 1);
      at = Math.max(0, Math.min(SCALE.length - 1, at + step));
    }
    return midiToHz(SCALE[at]);
  };
}

/** Builds the simulated song of a set of lyric lines. */
export function createSong(spec: SongSpec): DemoSong {
  const lyrics = createLyricsDocument(spec);
  const tune = createTune(spec.seed ?? DEFAULT_SEED);
  const melody: AudioNote[] = [];
  const accompaniment: AudioNote[] = [];

  spec.lines.forEach((line, index) => {
    // One note per anchor interval: one character per note for a fully
    // anchored line, one long note for a sparsely anchored one.
    let onset = line.start;
    line.anchors.forEach((anchor, i) => {
      const slot = anchor.t - onset;
      if (slot > 0) {
        melody.push({
          t: onset,
          d: slot * ARTICULATION,
          slot,
          hz: tune(i === line.anchors.length - 1),
          gain: 0.2,
          decay: 0.9,
          attack: 0.012,
        });
      }
      onset = anchor.t;
    });

    const sung = onset - line.start;
    if (sung > 0) {
      accompaniment.push({
        t: line.start,
        d: sung,
        slot: sung,
        hz: midiToHz(BASS[index % BASS.length]),
        gain: 0.075,
        decay: 0.55,
        attack: 0.04,
      });
    }
    if (line.cue !== undefined) {
      const cueAt = line.cue.at;
      BELLS.forEach((midi, i) => {
        accompaniment.push({
          t: cueAt + i * BELL_STEP,
          d: 1.1,
          slot: BELL_STEP,
          hz: midiToHz(midi),
          gain: 0.09,
          decay: 3.2,
          attack: 0.006,
        });
      });
    }
  });

  const notes = [...melody, ...accompaniment];
  let rendered: Promise<AudioTrackData> | null = null;

  return {
    lyrics,
    melody,
    sampleRate: TRACK_SAMPLE_RATE,
    melodyAt: (t: number): AudioNote | null => {
      for (const note of melody) {
        if (t >= note.t && t < note.t + note.slot) return note;
      }
      return null;
    },
    render: () =>
      (rendered ??= renderTrack(notes, TRACK_SAMPLE_RATE, lyrics.duration)),
  };
}
