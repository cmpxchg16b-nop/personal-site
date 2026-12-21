// The receiving end of the loopback demo: a WebRTC connection whose audio
// track is played by the audio module and whose DataChannel feeds the data
// module. Like the sender, it wires three modules together and adds only
// the glue they need:
//
//   link module    KaraokePeer        the connection, the channel, the track
//   audio module   AudioSink          plays the track; the playback clock
//   data module    LyricsSubscriber   lines, transport, clock updates
//
// It owns no rendering: the store inside the subscriber is the
// KaraokeSource an overlay follows, so a page can mount and unmount that
// overlay freely while the connection lives on.

import { PlaybackClock } from "../audio/clock";
import { AudioSink, type AudioLevel } from "../audio/sink";
import type { KaraokeLogEntry } from "../data/channel";
import { KaraokeStore, type KaraokeSource } from "../data/store";
import { LyricsSubscriber, type LyricsCounters } from "../data/subscriber";
import {
  inboundAudioStats,
  KaraokePeer,
  lyricsChannelOf,
  onAudioTrack,
  type InboundAudioStats,
  type KaraokeSignal,
} from "../link";

export interface KaraokeReceiverOptions {
  /** Called for every lyric record that arrives, valid or not. */
  onRecord?: (entry: KaraokeLogEntry) => void;
}

/** The audio pipeline's latency, as far as it can be measured. */
export interface AudioLatency {
  /** Mean time inbound packets spend in the jitter buffer, in seconds. */
  readonly jitterBuffer: number;
  /** The AudioContext's own output latency, in seconds. */
  readonly output: number;
  readonly packetsReceived: number;
  readonly packetsLost: number;
}

// How often the inbound statistics are sampled, in milliseconds.
const LATENCY_POLL_MS = 1000;

const NO_STATS: InboundAudioStats = {
  jitterBuffer: 0,
  packetsReceived: 0,
  packetsLost: 0,
};

export class LoopbackKaraokeReceiver {
  readonly peer = new KaraokePeer();
  /** Plays the received audio; the local playback clock is its own. */
  readonly audio = new AudioSink();
  /** The lines, the transport state and the clock, for a renderer to follow. */
  readonly store: KaraokeStore;
  /** The precise playback time the lyrics are drawn against. */
  readonly clock = new PlaybackClock({ now: () => this.audio.now() });

  private readonly onRecord: ((entry: KaraokeLogEntry) => void) | null;
  private subscriber: LyricsSubscriber | null = null;
  private channel: RTCDataChannel | null = null;
  private stats: InboundAudioStats = NO_STATS;
  private latencyTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(options: KaraokeReceiverOptions = {}) {
    this.onRecord = options.onRecord ?? null;
    this.store = new KaraokeStore(this.clock);
    onAudioTrack(this.peer.pc, (track) => this.audio.setTrack(track));
    this.peer.onDataChannel = (channel) => this.bindChannel(channel);
  }

  /** Where to send this end's signaling messages. */
  get onSignal(): ((signal: KaraokeSignal) => void) | null {
    return this.peer.onSignal;
  }

  set onSignal(send: ((signal: KaraokeSignal) => void) | null) {
    this.peer.onSignal = send;
  }

  /** Applies one signaling message from the remote end. */
  acceptSignal(signal: KaraokeSignal): Promise<void> {
    return this.peer.acceptSignal(signal);
  }

  /** The lyric source an overlay subscribes to. */
  get source(): KaraokeSource {
    return this.store;
  }

  // --- audio --------------------------------------------------------------

  /**
   * Creates the AudioContext if needed and resumes it. Call from a user
   * gesture (a play button): browsers only start audio from one.
   */
  unlockAudio(): void {
    this.audio.unlock();
  }

  /** Sets the output volume, 0..1. */
  setVolume(volume: number): void {
    this.audio.setVolume(volume);
  }

  /** The analyser's current reading, or silence while there is no audio. */
  readLevel(): AudioLevel {
    return this.audio.readLevel();
  }

  /** The AudioContext's state, or "none" before it is created. */
  get audioState(): AudioContextState | "none" {
    return this.audio.state;
  }

  /** The AudioContext's sample rate, or 0 before it is created. */
  get sampleRate(): number {
    return this.audio.sampleRate;
  }

  /** The analyser on the received audio, or null before it exists. */
  get analyser(): AnalyserNode | null {
    return this.audio.analyser;
  }

  /** The last measured audio latency and packet counters. */
  get audioLatency(): AudioLatency {
    return { ...this.stats, output: this.audio.outputLatency };
  }

  // --- lyric stream -------------------------------------------------------

  /** The error of the last clock record against the local clock, in seconds. */
  get lastSyncError(): number {
    return this.subscriber?.lastSyncError ?? 0;
  }

  /** How long a lyric record takes to arrive, in seconds (half the round trip). */
  get oneWayDelay(): number {
    return this.subscriber?.oneWayDelay ?? 0;
  }

  get counters(): LyricsCounters {
    return (
      this.subscriber?.counters ?? {
        messages: 0,
        bytes: 0,
        validRecords: 0,
        rejectedRecords: 0,
        droppedFragments: 0,
      }
    );
  }

  private bindChannel(channel: RTCDataChannel): void {
    this.channel = channel;
    const port = lyricsChannelOf(channel);
    port.onOpen = () => this.startLatencyPolling();
    this.subscriber = new LyricsSubscriber(port, {
      clock: this.clock,
      store: this.store,
      onRecord: this.onRecord ?? undefined,
    });
  }

  // --- latency ------------------------------------------------------------

  private startLatencyPolling(): void {
    if (this.latencyTimer !== null) return;
    this.latencyTimer = setInterval(() => {
      void this.pollLatency();
    }, LATENCY_POLL_MS);
  }

  private async pollLatency(): Promise<void> {
    if (this.disposed) return;
    try {
      const stats = await inboundAudioStats(this.peer.pc);
      if (this.disposed || stats === null) return;
      this.stats = stats;
      // The heard audio lags the sender's clock by the jitter buffer's
      // delay plus the output latency; the lyric clock subtracts both.
      this.subscriber?.setAudioLatency(stats.jitterBuffer + this.audio.outputLatency);
    } catch (err) {
      console.warn("[karaoke] cannot read the inbound audio statistics", err);
    }
  }

  // --- teardown -----------------------------------------------------------

  /** Closes the connection and the AudioContext and drops every subscriber. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.latencyTimer !== null) {
      clearInterval(this.latencyTimer);
      this.latencyTimer = null;
    }
    this.subscriber?.dispose();
    this.subscriber = null;
    if (this.channel !== null) {
      this.channel.close();
      this.channel = null;
    }
    this.audio.dispose();
    this.store.dispose();
    this.peer.dispose();
  }
}
