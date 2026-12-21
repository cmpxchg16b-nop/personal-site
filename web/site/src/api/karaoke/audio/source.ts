// The sending side of audio playback: plays audio track data into a
// MediaStreamTrack that a WebRTC connection can send, and reports the
// precise playback position.
//
// The AudioContext is created on prepare(), which must run inside a user
// gesture (browsers only start audio from one), so nothing is opened
// before the listener has asked for sound. The track is a playback
// detail of this module: callers only see the MediaStreamTrack to put on
// the wire and the position to stamp records with.

import type { AudioTrackData } from "../data/track";

// Fade-in and fade-out of the voice, in seconds: no clicks at play / pause.
const VOICE_FADE = 0.012;

interface Voice {
  readonly source: AudioBufferSourceNode;
  readonly gain: GainNode;
  /** The context time the buffer started at. */
  readonly startedAt: number;
  /** The buffer offset it started from. */
  readonly offset: number;
}

function audioContextConstructor(): typeof AudioContext | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext
  );
}

/** Copies track data into a Web Audio buffer, at the track's own rate. */
function toAudioBuffer(track: AudioTrackData): AudioBuffer {
  const buffer = new AudioBuffer({
    length: track.samples.length,
    numberOfChannels: 1,
    sampleRate: track.sampleRate,
  });
  buffer.copyToChannel(track.samples, 0);
  return buffer;
}

export class AudioSource {
  /** The track's length in seconds. */
  readonly duration: number;

  private readonly data: AudioTrackData;
  private readonly onEnded: (() => void) | null;
  private ctx: AudioContext | null = null;
  private destination: MediaStreamAudioDestinationNode | null = null;
  private buffer: AudioBuffer | null = null;
  private voice: Voice | null = null;
  // The playback position while nothing is playing.
  private position = 0;
  private disposed = false;

  constructor(track: AudioTrackData, options: { onEnded?: () => void } = {}) {
    this.data = track;
    this.duration = track.duration;
    this.onEnded = options.onEnded ?? null;
  }

  /** The track to put on the wire, or null before prepare(). */
  get track(): MediaStreamTrack | null {
    return this.destination?.stream.getAudioTracks()[0] ?? null;
  }

  get isPlaying(): boolean {
    return this.voice !== null;
  }

  /**
   * Opens the AudioContext and the output track. Call from a user
   * gesture; throws where Web Audio is unavailable.
   */
  prepare(): void {
    if (this.disposed) return;
    if (this.ctx === null) {
      const Ctor = audioContextConstructor();
      if (Ctor === undefined) throw new Error("Web Audio is unavailable");
      const ctx = new Ctor({ latencyHint: "interactive" });
      this.ctx = ctx;
      this.destination = ctx.createMediaStreamDestination();
      this.buffer = toAudioBuffer(this.data);
    }
    if (this.ctx.state === "suspended") void this.ctx.resume();
  }

  /** Starts playing from the current position, or does nothing if already playing. */
  play(): void {
    if (this.disposed || this.voice !== null) return;
    this.startVoice(this.position);
  }

  /** Stops the sound and keeps the position. */
  pause(): void {
    if (this.disposed) return;
    this.position = this.time();
    this.stopVoice();
  }

  /** Stops the sound and rewinds. */
  stop(): void {
    if (this.disposed) return;
    this.position = 0;
    this.stopVoice();
  }

  /** Moves to `at` seconds, clamped to the track; keeps playing if it was. */
  seek(at: number): void {
    if (this.disposed) return;
    const wasPlaying = this.voice !== null;
    if (wasPlaying) this.stopVoice();
    this.position = Math.max(0, Math.min(this.duration, at));
    if (wasPlaying) this.startVoice(this.position);
  }

  /** The precise playback position right now, in seconds. */
  time(): number {
    const voice = this.voice;
    if (voice === null || this.ctx === null) return this.position;
    const elapsed = this.ctx.currentTime - voice.startedAt;
    const position = voice.offset + (elapsed > 0 ? elapsed : 0);
    return position < this.duration ? position : this.duration;
  }

  /** Stops the sound and closes the AudioContext. Safe to call more than once. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.stopVoice();
    if (this.ctx !== null) {
      void this.ctx.close();
      this.ctx = null;
    }
    this.destination = null;
    this.buffer = null;
  }

  private startVoice(offset: number): void {
    const ctx = this.ctx;
    const destination = this.destination;
    const buffer = this.buffer;
    if (ctx === null || destination === null || buffer === null) return;
    const source = ctx.createBufferSource();
    source.buffer = buffer;
    const gain = ctx.createGain();
    const now = ctx.currentTime;
    gain.gain.setValueAtTime(0, now);
    gain.gain.linearRampToValueAtTime(1, now + VOICE_FADE);
    source.connect(gain);
    gain.connect(destination);
    source.start(now, offset);
    this.voice = { source, gain, startedAt: now, offset };
    source.onended = () => {
      source.disconnect();
      gain.disconnect();
      // pause/seek/stop clear this.voice before their delayed stop takes
      // effect. An old voice's ended event must never stop its replacement.
      if (this.voice?.source !== source) return;
      this.voice = null;
      this.position = this.duration;
      this.onEnded?.();
    };
  }

  private stopVoice(): void {
    const voice = this.voice;
    const ctx = this.ctx;
    this.voice = null;
    if (voice === null || ctx === null) return;
    const now = ctx.currentTime;
    voice.gain.gain.cancelScheduledValues(now);
    voice.gain.gain.setValueAtTime(voice.gain.gain.value, now);
    voice.gain.gain.linearRampToValueAtTime(0, now + VOICE_FADE);
    voice.source.stop(now + 2 * VOICE_FADE);
  }
}
