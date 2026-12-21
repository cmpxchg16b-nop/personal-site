// The receiving half of the lyric data module: turns the NDJSON text
// arriving on a channel into lines, transport state and clock updates in
// a KaraokeStore. It knows the record format and the validation — and
// nothing about audio, WebRTC or the page.

import { nowSeconds } from "./time";
import type { KaraokeLogEntry, LyricsChannel } from "./channel";
import { buildLine } from "./model";
import { NdjsonFramer, parseRecord } from "./ndjson";
import {
  KaraokeStore,
  type KaraokeSource,
  type PlaybackClock,
} from "./store";
import type { KaraokeRecord } from "./types";

// How often the sender's echo is asked for while playing, in milliseconds.
const PING_INTERVAL_MS = 1000;
// How many round trips the delay estimate remembers. The shortest of them
// is a property of the path, so a longer memory than the clock's own
// window keeps the estimate from jumping about.
const RTT_WINDOW = 16;
// How many round trips must have been seen before the estimate is
// trusted: the first echoes are inflated by whatever is still starting
// up, and acting on them would put the clock ahead of the song.
const RTT_TRUST = 3;

export interface LyricsSubscriberOptions {
  /** The playback clock the lyrics are drawn against: the audio module's. */
  readonly clock: PlaybackClock;
  /** The store to fill; a new one around `clock` by default. */
  readonly store?: KaraokeStore;
  /** Called for every record that arrives, valid or not. */
  onRecord?: (entry: KaraokeLogEntry) => void;
  /** Monotonic time for the log, in seconds. */
  now?: () => number;
}

export interface LyricsCounters {
  readonly messages: number;
  readonly bytes: number;
  readonly validRecords: number;
  readonly rejectedRecords: number;
  readonly droppedFragments: number;
}

/**
 * Subscribes a store to a channel. The store is what a renderer follows
 * (see KaraokeSource); the subscriber is only the pipe that fills it.
 *
 * When the channel closes the store is told the transport stopped: the
 * sender is gone, so nothing is playing and nothing is sung.
 */
export class LyricsSubscriber {
  /** The lines, the transport state and the clock, for a renderer to follow. */
  readonly store: KaraokeStore;

  private readonly channel: LyricsChannel;
  private readonly framer = new NdjsonFramer();
  private readonly onRecord: ((entry: KaraokeLogEntry) => void) | null;
  private readonly now: () => number;
  private syncError = 0;
  // The sender's echo, in flight and remembered: id -> time sent, the
  // last few round trips, and half of the shortest of them.
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private readonly pendingPings = new Map<number, number>();
  private readonly roundTrips: number[] = [];
  private pingId = 0;
  private oneWay = 0;
  private seq = 0;
  private messages = 0;
  private bytes = 0;
  private valid = 0;
  private rejected = 0;

  constructor(channel: LyricsChannel, options: LyricsSubscriberOptions) {
    this.channel = channel;
    this.store = options.store ?? new KaraokeStore(options.clock);
    this.onRecord = options.onRecord ?? null;
    this.now = options.now ?? nowSeconds;
    channel.onMessage = (text) => this.receive(text);
    channel.onClose = () => {
      this.stopPinging();
      this.store.setTransport("stopped", 0);
    };
  }

  /** The lyric source a renderer subscribes to. */
  get source(): KaraokeSource {
    return this.store;
  }

  /** The error of the last clock record against the local clock, in seconds. */
  get lastSyncError(): number {
    return this.syncError;
  }

  /**
   * How long a record takes to arrive, in seconds: half the shortest
   * round trip measured lately — zero until a few echoes have come back
   * (see RTT_TRUST). Every record is stamped when it is sent, so by the
   * time it is applied the sender's clock has moved on by this much.
   */
  get oneWayDelay(): number {
    return this.oneWay;
  }

  get counters(): LyricsCounters {
    return {
      messages: this.messages,
      bytes: this.bytes,
      validRecords: this.valid,
      rejectedRecords: this.rejected,
      droppedFragments: this.framer.dropped,
    };
  }

  /**
   * How far the heard audio lags behind the sender's clock, in seconds
   * (the audio module measures it; the clock subtracts it so the coloring
   * meets the sound). Applied while playing only: a paused frame must not
   * drift under the viewer when the estimate is refined.
   */
  setAudioLatency(seconds: number): void {
    if (this.store.getSnapshot().status === "playing") {
      this.store.clock.setLatency(seconds);
    }
  }

  /** Stops listening. The store keeps what it has. */
  dispose(): void {
    this.stopPinging();
    if (this.channel.onMessage !== null) this.channel.onMessage = null;
    if (this.channel.onClose !== null) this.channel.onClose = null;
  }

  private receive(text: string): void {
    this.messages += 1;
    this.bytes += text.length;
    for (const line of this.framer.push(text)) {
      const parsed = parseRecord(line);
      if (parsed === null) continue;
      // Pings and their echoes are the clock's business, not the song's:
      // they are neither counted nor logged.
      if (
        parsed.ok &&
        (parsed.record.type === "ping" || parsed.record.type === "pong")
      ) {
        this.apply(parsed.record);
        continue;
      }
      if (parsed.ok) {
        this.valid += 1;
        this.apply(parsed.record);
      } else {
        this.rejected += 1;
      }
      this.onRecord?.({
        seq: ++this.seq,
        at: this.now(),
        raw: line,
        record: parsed.ok ? parsed.record : null,
        error: parsed.ok ? null : parsed.error,
      });
    }
  }

  private apply(record: KaraokeRecord): void {
    switch (record.type) {
      case "song":
        this.store.setSong({
          id: record.id,
          title: record.title ?? null,
          duration: record.duration ?? null,
        });
        break;
      case "line":
        this.store.addLine(buildLine(record));
        break;
      case "transport":
        if (record.state === "playing") {
          // The sender read `at` one-way-delay ago; its clock has moved on
          // since, so that is where the song is now.
          this.store.setTransport("playing", record.at + this.oneWay);
          this.startPinging();
        } else {
          this.stopPinging();
          this.store.setTransport(record.state, record.at);
        }
        break;
      case "clock":
        this.syncError = this.store.clock.sync(record.at, this.oneWay);
        break;
      case "pong":
        this.measure(record.id);
        break;
      case "ping":
        // Only the sending end answers pings.
        break;
    }
  }

  private startPinging(): void {
    this.stopPinging();
    this.sendPing();
    this.pingTimer = setInterval(() => this.sendPing(), PING_INTERVAL_MS);
  }

  private stopPinging(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private sendPing(): void {
    if (!this.channel.isOpen) return;
    const id = ++this.pingId;
    this.pendingPings.set(id, this.now());
    while (this.pendingPings.size > RTT_WINDOW) {
      const oldest = this.pendingPings.keys().next().value;
      if (oldest === undefined) break;
      this.pendingPings.delete(oldest);
    }
    this.channel.send(JSON.stringify({ type: "ping", id, t: this.now() }) + "\n");
  }

  private measure(id: number): void {
    const sent = this.pendingPings.get(id);
    if (sent === undefined) return;
    this.pendingPings.delete(id);
    const roundTrip = this.now() - sent;
    if (!(roundTrip >= 0)) return;
    this.roundTrips.push(roundTrip);
    if (this.roundTrips.length > RTT_WINDOW) this.roundTrips.shift();
    // The shortest round trip is the one least disturbed by jitter.
    if (this.roundTrips.length >= RTT_TRUST) {
      this.oneWay = Math.min(...this.roundTrips) / 2;
    }
  }
}
