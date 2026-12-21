// The loopback session: both ends of the karaoke link in one page.
//
// A real deployment has a music source somewhere on the network and a
// listener's browser; here the two are a LoopbackKaraokeSender and a
// LoopbackKaraokeReceiver wired back to back. Their signaling messages are
// handed to each other directly (no server), everything else is the real
// thing: two RTCPeerConnections, a real audio track with Opus in it, a real
// DataChannel, and an AudioContext playing what arrives.
//
// The session owns both ends, so a page can create it, start it and
// dispose of it as one unit — which is what the React hook does, once per
// mount.

import type { KaraokeSource } from "../data/store";
import { nowSeconds } from "../data/time";
import { LoopbackKaraokeReceiver } from "./receiver";
import { LoopbackKaraokeSender, type KaraokeSenderState } from "./sender";
import type { DemoSong } from "./song";

export type LoopbackConnection = "connecting" | "connected" | "failed" | "closed";

/** The session state a page renders from; changes rarely. */
export interface LoopbackSnapshot {
  readonly connection: LoopbackConnection;
  readonly channelOpen: boolean;
  readonly transport: KaraokeSenderState;
  /** A start is waiting for the track data to be rendered. */
  readonly preparing: boolean;
}

export const EMPTY_LOOPBACK_SNAPSHOT: LoopbackSnapshot = Object.freeze({
  connection: "connecting",
  channelOpen: false,
  transport: "idle",
  preparing: false,
});

/** One record as it crossed the DataChannel. */
export interface LoopbackLogEntry {
  readonly seq: number;
  readonly direction: "out" | "in";
  /** Monotonic time, in seconds. */
  readonly at: number;
  /** The record's JSON text. */
  readonly text: string;
  /** Why the receiver rejected it, or null. */
  readonly error: string | null;
}

/** Everything the demo's diagnostics panel shows; read on demand. */
export interface LoopbackDiagnostics {
  readonly senderTime: number;
  readonly lyricTime: number;
  /** The receiver's estimate of the sender's clock minus the sender's clock. */
  readonly clockOffset: number;
  readonly syncError: number;
  /** How long a lyric record takes to arrive, in seconds. */
  readonly oneWay: number;
  readonly latency: number;
  readonly jitterBuffer: number;
  readonly outputLatency: number;
  readonly packetsReceived: number;
  readonly packetsLost: number;
  readonly receivedMessages: number;
  readonly receivedBytes: number;
  readonly validRecords: number;
  readonly rejectedRecords: number;
  readonly droppedFragments: number;
  readonly sentMessages: number;
  readonly sentBytes: number;
  readonly batchesSent: number;
  readonly totalBatches: number;
  readonly audioState: AudioContextState | "none";
  readonly sampleRate: number;
  readonly rms: number;
  readonly peak: number;
  readonly dominantHz: number;
}

// The newest records kept for the log panel.
const LOG_LIMIT = 200;

function connectionOf(state: RTCPeerConnectionState): LoopbackConnection {
  switch (state) {
    case "connected":
      return "connected";
    case "failed":
      return "failed";
    case "closed":
      return "closed";
    default:
      // new, connecting, disconnected: still working on it (ICE recovers
      // from a disconnect on its own, or fails shortly).
      return "connecting";
  }
}

export class LoopbackKaraokeSession {
  readonly song: DemoSong;
  readonly sender: LoopbackKaraokeSender;
  readonly receiver: LoopbackKaraokeReceiver;
  /** The lyric source an overlay follows: the receiver's store. */
  readonly source: KaraokeSource;
  /** The newest records in both directions, oldest first. */
  readonly log: LoopbackLogEntry[] = [];

  private snapshot: LoopbackSnapshot = EMPTY_LOOPBACK_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private seq = 0;
  private disposed = false;

  constructor(song: DemoSong) {
    this.song = song;
    this.receiver = new LoopbackKaraokeReceiver({
      onRecord: (entry) =>
        this.append("in", entry.at, entry.raw, entry.error),
    });
    this.sender = new LoopbackKaraokeSender({
      song,
      onState: () => this.publish(),
      onPreparing: () => this.publish(),
      onChannel: () => this.publish(),
      onSent: (text) => {
        const at = nowSeconds();
        for (const line of text.split("\n")) {
          if (line !== "") this.append("out", at, line, null);
        }
      },
    });
    this.source = this.receiver.source;

    // The "signaling server": each end's messages go straight to the other.
    const report = (err: unknown) => {
      if (!this.disposed) console.error("[karaoke] signaling failed", err);
    };
    this.sender.onSignal = (signal) => {
      void this.receiver.acceptSignal(signal).catch(report);
    };
    this.receiver.onSignal = (signal) => {
      void this.sender.acceptSignal(signal).catch(report);
    };
    this.sender.peer.pc.onconnectionstatechange = () => this.publish();
    this.receiver.peer.pc.onconnectionstatechange = () => this.publish();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): LoopbackSnapshot => this.snapshot;

  /** Starts the negotiation. Call once, after wiring. */
  start(): void {
    if (this.disposed) return;
    this.sender.start();
  }

  /** Starts or resumes playback. Call from a user gesture. */
  play(): void {
    if (this.disposed) return;
    this.receiver.unlockAudio();
    this.sender.play();
  }

  pause(): void {
    this.sender.pause();
  }

  stop(): void {
    this.sender.stop();
  }

  /**
   * Jumps so that the receiver's lyric clock reads `at`. The receiver
   * draws the song where the sound is, which is behind the sender by the
   * audio pipeline's latency, so the sender is sent that much further on.
   */
  seek(at: number): void {
    this.sender.seek(at + this.receiver.clock.latencySeconds);
  }

  setMuted(muted: boolean): void {
    this.receiver.setVolume(muted ? 0 : 1);
  }

  diagnostics(): LoopbackDiagnostics {
    const latency = this.receiver.audioLatency;
    const counters = this.receiver.counters;
    const level = this.receiver.readLevel();
    return {
      senderTime: this.sender.time(),
      lyricTime: this.receiver.store.time(),
      clockOffset: this.receiver.clock.senderTime - this.sender.time(),
      syncError: this.receiver.lastSyncError,
      oneWay: this.receiver.oneWayDelay,
      latency: this.receiver.clock.latencySeconds,
      jitterBuffer: latency.jitterBuffer,
      outputLatency: latency.output,
      packetsReceived: latency.packetsReceived,
      packetsLost: latency.packetsLost,
      receivedMessages: counters.messages,
      receivedBytes: counters.bytes,
      validRecords: counters.validRecords,
      rejectedRecords: counters.rejectedRecords,
      droppedFragments: counters.droppedFragments,
      sentMessages: this.sender.messagesSent,
      sentBytes: this.sender.bytesSent,
      batchesSent: this.sender.batchesSent,
      totalBatches: this.song.lyrics.batches.length,
      audioState: this.receiver.audioState,
      sampleRate: this.receiver.sampleRate,
      rms: level.rms,
      peak: level.peak,
      dominantHz: level.dominantHz,
    };
  }

  /** Tears both ends down and drops every subscriber. Safe to call twice. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.sender.peer.pc.onconnectionstatechange = null;
    this.receiver.peer.pc.onconnectionstatechange = null;
    this.sender.dispose();
    this.receiver.dispose();
    this.listeners.clear();
  }

  private append(
    direction: "out" | "in",
    at: number,
    text: string,
    error: string | null,
  ): void {
    if (this.disposed) return;
    this.log.push({ seq: ++this.seq, direction, at, text, error });
    if (this.log.length > LOG_LIMIT) this.log.splice(0, this.log.length - LOG_LIMIT);
  }

  private publish(): void {
    if (this.disposed) return;
    const next: LoopbackSnapshot = {
      connection: connectionOf(this.receiver.peer.pc.connectionState),
      channelOpen: this.sender.isChannelOpen,
      transport: this.sender.transport,
      preparing: this.sender.isPreparing,
    };
    const current = this.snapshot;
    if (
      next.connection === current.connection &&
      next.channelOpen === current.channelOpen &&
      next.transport === current.transport &&
      next.preparing === current.preparing
    ) {
      return;
    }
    this.snapshot = next;
    for (const listener of [...this.listeners]) listener();
  }
}
