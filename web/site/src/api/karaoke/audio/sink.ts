// The receiving side of audio playback: plays a MediaStreamTrack that
// arrived over a WebRTC connection through an AudioContext, and is the
// precise local playback clock.
//
// The AudioContext is created lazily — on unlock(), from a user gesture,
// or when a track arrives on a page the user has already interacted with:
// a context created before any gesture starts suspended, and Chrome logs
// a warning for it. Until both exist the track is simply held; whenever
// both exist they are connected.

import { monotonicNow } from "./clock";

// 4096 samples (85ms at 48kHz): fine enough bins to tell a melody's
// semitones apart, short enough to follow a note change.
const FFT_SIZE = 4096;
const FFT_SMOOTHING = 0.2;
// The pitch search window: below the bass, above the melody's harmonics.
const PITCH_MIN_HZ = 100;
const PITCH_MAX_HZ = 4000;
// Below this RMS the signal counts as silence.
const SILENCE_RMS = 0.002;

const UNLOCK_EVENTS = ["pointerdown", "keydown", "touchstart"] as const;

/** What the analyser sees right now. `dominantHz` is 0 while silent. */
export interface AudioLevel {
  readonly rms: number;
  readonly peak: number;
  readonly dominantHz: number;
}

interface Graph {
  readonly ctx: AudioContext;
  readonly analyser: AnalyserNode;
  readonly gain: GainNode;
  readonly timeData: Float32Array<ArrayBuffer>;
  readonly freqData: Float32Array<ArrayBuffer>;
}

function audioContextConstructor(): typeof AudioContext | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext
  );
}

export class AudioSink {
  private graph: Graph | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  // The muted element that makes Chrome decode the stream at all.
  private element: HTMLAudioElement | null = null;
  private remoteTrack: MediaStreamTrack | null = null;
  private volume = 1;
  private unlockListener: (() => void) | null = null;
  // Shifts the context's clock onto the system clock's timeline, so that
  // now() does not jump when the context starts or stops running.
  private clockOffset = 0;
  private disposed = false;

  /**
   * Monotonic playback time in seconds: the AudioContext's own clock
   * while it is running — the clock the sound is rendered on — and the
   * system clock while it is not, continuous across the change.
   *
   * currentTime advances in audio-callback-sized steps. getOutputTimestamp
   * pairs the output stream's context position with a high-resolution system
   * timestamp, so between callbacks we can advance on performance.now()
   * without abandoning the audio clock. outputLatency restores the render
   * clock coordinate; PlaybackClock still subtracts that latency exactly once
   * when it calculates the audible lyric position.
   */
  now(): number {
    const ctx = this.graph?.ctx;
    const systemNow = monotonicNow();
    if (ctx !== undefined && ctx.state === "running") {
      const stamp = ctx.getOutputTimestamp?.();
      if (
        stamp !== undefined &&
        stamp.contextTime !== undefined &&
        Number.isFinite(stamp.contextTime) &&
        stamp.performanceTime !== undefined &&
        stamp.performanceTime > 0
      ) {
        const elapsed = Math.max(0, systemNow - stamp.performanceTime / 1000);
        return (
          stamp.contextTime + this.outputLatency + elapsed + this.clockOffset
        );
      }
      return ctx.currentTime + this.clockOffset;
    }
    return systemNow;
  }

  /** The AudioContext's state, or "none" before it is created. */
  get state(): AudioContextState | "none" {
    return this.graph?.ctx.state ?? "none";
  }

  /** The AudioContext's sample rate, or 0 before it is created. */
  get sampleRate(): number {
    return this.graph?.ctx.sampleRate ?? 0;
  }

  /** The analyser on the received audio, or null before it exists. */
  get analyser(): AnalyserNode | null {
    return this.graph?.analyser ?? null;
  }

  /**
   * Seconds between the context rendering a sample and its reaching the
   * ear, as far as the browser can tell. (What the track went through
   * before it got here — the jitter buffer — is the link's to measure.)
   */
  get outputLatency(): number {
    const ctx = this.graph?.ctx;
    if (ctx === undefined) return 0;
    return ctx.outputLatency || ctx.baseLatency || 0;
  }

  /**
   * Creates the AudioContext if needed and resumes it. Call from a user
   * gesture (a play button): browsers only start audio from one.
   */
  unlock(): void {
    if (this.disposed) return;
    this.ensureContext();
    const ctx = this.graph?.ctx;
    if (ctx !== undefined && ctx.state === "suspended") void ctx.resume();
  }

  /** Sets the output volume, 0..1. */
  setVolume(volume: number): void {
    this.volume = Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 1;
    if (this.graph !== null) this.graph.gain.gain.value = this.volume;
  }

  /** The track to play; null (or a new track) replaces the current one. */
  setTrack(track: MediaStreamTrack | null): void {
    if (this.disposed || track === this.remoteTrack) return;
    this.detachTrack();
    this.remoteTrack = track;
    if (track === null) return;
    track.addEventListener("ended", () => {
      if (this.remoteTrack === track) {
        this.detachTrack();
        this.remoteTrack = null;
      }
    });
    // Browsers only allow audio to start after a user gesture; a track
    // that arrives before the first one is connected when the context is
    // created.
    const activation = (
      navigator as Navigator & { userActivation?: { hasBeenActive: boolean } }
    ).userActivation;
    if (activation?.hasBeenActive === true) this.ensureContext();
    else this.attachTrack();
  }

  /** The analyser's current reading, or silence while there is no audio. */
  readLevel(): AudioLevel {
    const graph = this.graph;
    if (graph === null || graph.ctx.state !== "running") {
      return { rms: 0, peak: 0, dominantHz: 0 };
    }
    graph.analyser.getFloatTimeDomainData(graph.timeData);
    let squares = 0;
    let peak = 0;
    for (const sample of graph.timeData) {
      squares += sample * sample;
      const magnitude = sample < 0 ? -sample : sample;
      if (magnitude > peak) peak = magnitude;
    }
    const rms = Math.sqrt(squares / graph.timeData.length);
    if (rms < SILENCE_RMS) return { rms, peak, dominantHz: 0 };

    graph.analyser.getFloatFrequencyData(graph.freqData);
    const binHz = graph.ctx.sampleRate / graph.analyser.fftSize;
    const low = Math.max(1, Math.floor(PITCH_MIN_HZ / binHz));
    const high = Math.min(
      graph.freqData.length - 2,
      Math.ceil(PITCH_MAX_HZ / binHz),
    );
    let best = low;
    for (let i = low; i <= high; i++) {
      if (graph.freqData[i] > graph.freqData[best]) best = i;
    }
    // Parabolic interpolation between the bins around the peak.
    const left = graph.freqData[best - 1];
    const centre = graph.freqData[best];
    const right = graph.freqData[best + 1];
    const curve = left - 2 * centre + right;
    const shift = curve === 0 ? 0 : (0.5 * (left - right)) / curve;
    return { rms, peak, dominantHz: (best + shift) * binHz };
  }

  /** Stops the sound and closes the AudioContext. Safe to call more than once. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disarmUnlock();
    this.detachTrack();
    this.remoteTrack = null;
    if (this.graph !== null) {
      this.graph.ctx.onstatechange = null;
      void this.graph.ctx.close();
      this.graph = null;
    }
  }

  private ensureContext(): void {
    if (this.graph !== null || this.disposed) return;
    const Ctor = audioContextConstructor();
    if (Ctor === undefined) {
      console.warn("[karaoke] Web Audio is unavailable; showing lyrics only");
      return;
    }
    const ctx = new Ctor({ latencyHint: "interactive" });
    const analyser = ctx.createAnalyser();
    analyser.fftSize = FFT_SIZE;
    analyser.smoothingTimeConstant = FFT_SMOOTHING;
    const gain = ctx.createGain();
    gain.gain.value = this.volume;
    // The analyser sits before the gain: the meter shows what arrived, even
    // when the output is muted.
    analyser.connect(gain);
    gain.connect(ctx.destination);
    this.graph = {
      ctx,
      analyser,
      gain,
      timeData: new Float32Array(FFT_SIZE),
      freqData: new Float32Array(analyser.frequencyBinCount),
    };
    ctx.onstatechange = () => {
      if (this.graph?.ctx !== ctx) return;
      if (ctx.state === "running") {
        this.clockOffset = monotonicNow() - ctx.currentTime;
        this.disarmUnlock();
      } else if (ctx.state === "suspended") {
        this.armUnlock();
      }
    };
    if (ctx.state === "running") {
      this.clockOffset = monotonicNow() - ctx.currentTime;
    } else {
      this.armUnlock();
      void ctx.resume();
    }
    this.attachTrack();
  }

  private attachTrack(): void {
    const graph = this.graph;
    const track = this.remoteTrack;
    if (graph === null || track === null || this.source !== null) return;
    const stream = new MediaStream([track]);
    const source = graph.ctx.createMediaStreamSource(stream);
    source.connect(graph.analyser);
    // Chrome discards the packets of a WebRTC stream that only Web Audio
    // pulls, so the track never decodes and the graph hears silence
    // (chromium issue 40094084). A muted <audio> element pulling the same
    // stream makes it decode; the audible path stays the graph above.
    const element = document.createElement("audio");
    element.muted = true;
    element.srcObject = stream;
    void element.play().catch((err: unknown) => {
      console.warn("[karaoke] cannot start the audio pull element", err);
    });
    this.source = source;
    this.element = element;
  }

  private detachTrack(): void {
    if (this.source !== null) {
      this.source.disconnect();
      this.source = null;
    }
    if (this.element !== null) {
      this.element.pause();
      this.element.srcObject = null;
      this.element = null;
    }
  }

  private armUnlock(): void {
    if (this.unlockListener !== null || typeof document === "undefined") return;
    const unlock = () => {
      const ctx = this.graph?.ctx;
      if (ctx === undefined || ctx.state !== "suspended") return;
      void ctx.resume();
    };
    this.unlockListener = unlock;
    for (const type of UNLOCK_EVENTS) {
      document.addEventListener(type, unlock, { capture: true, passive: true });
    }
  }

  private disarmUnlock(): void {
    if (this.unlockListener === null) return;
    for (const type of UNLOCK_EVENTS) {
      document.removeEventListener(type, this.unlockListener, { capture: true });
    }
    this.unlockListener = null;
  }
}
