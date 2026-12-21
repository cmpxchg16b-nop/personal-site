// Audio track data: the samples of a track and the notes they were
// rendered from. Pure data — it is not tied to any AudioContext, player
// or page, and nothing here plays anything. The audio module's
// AudioSource takes an AudioTrackData and plays it; a file, a fetch or a
// decoder could produce one just as well.

/** One note of a track: what to synthesize, and when. */
export interface AudioNote {
  /** Onset, in seconds. */
  readonly t: number;
  /** How long the note sounds, in seconds. */
  readonly d: number;
  /** How long the note owns its slot (until the next note), in seconds. */
  readonly slot: number;
  readonly hz: number;
  readonly gain: number;
  /** Exponential decay rate of the envelope, in 1/s. */
  readonly decay: number;
  /** Attack time of the envelope, in seconds. */
  readonly attack: number;
}

export interface AudioTrackData {
  readonly sampleRate: number;
  readonly duration: number;
  /** Mono samples, one per 1/sampleRate of duration. */
  readonly samples: Float32Array<ArrayBuffer>;
}

// 22.05kHz: the tones have nothing above a few kHz to lose, and a
// five-minute track is then 26MB of samples rather than 52MB.
export const TRACK_SAMPLE_RATE = 22050;

// --- synthesis -----------------------------------------------------------
//
// Plain JavaScript, in time slices. (An OfflineAudioContext was the first
// choice and had to go: Chrome visits every node of the graph in every
// 128-frame quantum, so a five-minute track of a few hundred notes took
// minutes to render — measured, not guessed. Here a note costs one pass
// over its own samples, and the slices keep the page free in between.)

const TABLE_SIZE = 4096;
const SINE = (() => {
  const table = new Float32Array(TABLE_SIZE + 1);
  for (let i = 0; i <= TABLE_SIZE; i++) {
    table[i] = Math.sin((2 * Math.PI * i) / TABLE_SIZE);
  }
  return table;
})();

/** The sine table at a phase in [0, TABLE_SIZE), linearly interpolated. */
function sine(phase: number): number {
  const index = phase | 0;
  const next = SINE[index + 1];
  return SINE[index] + (next - SINE[index]) * (phase - index);
}

// A note is a fundamental plus two weaker partials.
const SECOND_PARTIAL = 0.28;
const THIRD_PARTIAL = 0.1;
// Notes of a second or more get a slight vibrato that fades in.
const VIBRATO_HZ = 5.2;
const VIBRATO_DEPTH_HZ = 3;
const VIBRATO_FADE = 0.4;
// How long one slice of synthesis may run before yielding, in milliseconds.
const SLICE_MS = 6;
// Where the limiter starts bending, and how much room it leaves above it.
const LIMIT_KNEE = 0.8;
const LIMIT_RANGE = 0.19;

/** Adds one note to the mix. */
function addNote(
  pcm: Float32Array<ArrayBuffer>,
  sampleRate: number,
  note: AudioNote,
): void {
  const from = Math.max(0, Math.round(note.t * sampleRate));
  const length = Math.min(Math.round(note.d * sampleRate), pcm.length - from);
  if (length <= 0) return;
  const attack = Math.max(
    1,
    Math.round(Math.min(note.attack, note.d / 3) * sampleRate),
  );
  const release = Math.max(
    1,
    Math.round(Math.min(0.09, note.d / 3) * sampleRate),
  );
  const decay = Math.exp(-note.decay / sampleRate);
  const step = (note.hz * TABLE_SIZE) / sampleRate;
  const vibrato = note.d >= 1 ? (VIBRATO_DEPTH_HZ * TABLE_SIZE) / sampleRate : 0;
  const vibratoStep = (VIBRATO_HZ * TABLE_SIZE) / sampleRate;
  const vibratoFade = 1 / (VIBRATO_FADE * sampleRate);

  let phase = 0;
  let vibratoPhase = 0;
  let envelope = note.gain;
  for (let i = 0; i < length; i++) {
    let level = envelope;
    if (i < attack) level *= i / attack;
    const left = length - i;
    if (left <= release) level *= left / release;
    envelope *= decay;

    if (vibrato !== 0) {
      phase += step + vibrato * Math.min(1, i * vibratoFade) * sine(vibratoPhase);
      vibratoPhase += vibratoStep;
      if (vibratoPhase >= TABLE_SIZE) vibratoPhase -= TABLE_SIZE;
    } else {
      phase += step;
    }
    if (phase >= TABLE_SIZE) phase -= TABLE_SIZE;

    const second = phase * 2;
    const third = phase * 3;
    pcm[from + i] +=
      level *
      (sine(phase) +
        SECOND_PARTIAL *
          sine(second >= TABLE_SIZE ? second - TABLE_SIZE : second) +
        THIRD_PARTIAL *
          sine(
            third >= TABLE_SIZE * 2
              ? third - TABLE_SIZE * 2
              : third >= TABLE_SIZE
                ? third - TABLE_SIZE
                : third,
          ));
  }
}

/**
 * Renders `notes` into mono samples of `duration` seconds at `sampleRate`:
 * each note under an attack / exponential-decay / release envelope. The
 * work is cut into slices of a few milliseconds, so the page stays
 * responsive while a long track renders. A final pass bends anything past
 * 0.8 towards, but never to, full scale.
 */
export async function renderNotes(
  notes: readonly AudioNote[],
  sampleRate: number,
  duration: number,
): Promise<Float32Array<ArrayBuffer>> {
  const pcm = new Float32Array(Math.ceil(duration * sampleRate));
  let sliceStart = performance.now();
  for (const note of notes) {
    addNote(pcm, sampleRate, note);
    if (performance.now() - sliceStart >= SLICE_MS) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      sliceStart = performance.now();
    }
  }
  // The track's own gains leave ample headroom; this only matters for a
  // pile of notes that happen to line up.
  for (let i = 0; i < pcm.length; i++) {
    const sample = pcm[i];
    if (sample > LIMIT_KNEE || sample < -LIMIT_KNEE) {
      const excess = (Math.abs(sample) - LIMIT_KNEE) / LIMIT_RANGE;
      pcm[i] = Math.sign(sample) * (LIMIT_KNEE + LIMIT_RANGE * Math.tanh(excess));
    }
  }
  return pcm;
}

/** Renders `notes` into a track of `duration` seconds at `sampleRate`. */
export async function renderTrack(
  notes: readonly AudioNote[],
  sampleRate: number,
  duration: number,
): Promise<AudioTrackData> {
  return {
    sampleRate,
    duration,
    samples: await renderNotes(notes, sampleRate, duration),
  };
}
