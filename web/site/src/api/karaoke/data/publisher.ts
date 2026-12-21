// The sending half of the lyric data module: decides what goes on the
// channel and when. It knows the record format, the batching and the
// transport protocol — and nothing about audio, WebRTC or the page.

import { nowSeconds } from "./time";
import type { LyricsChannel } from "./channel";
import { NdjsonFramer, parseRecord } from "./ndjson";
import type { LyricsDocument } from "./document";
import type { KaraokeRecord, KaraokeTransportState } from "./types";

// How far ahead of the playhead a batch's first line may be before it ships.
const BATCH_HORIZON = 8;
// The spacing of clock records while playing, in seconds.
const CLOCK_INTERVAL = 0.5;

export interface LyricsPublisherOptions {
  /** What to send: the song's lines, grouped into messages. */
  readonly document: LyricsDocument;
  /** The media clock every record is stamped with, in seconds. */
  readonly clock: () => number;
  /** Monotonic time, in seconds; only spaces the clock records out. */
  readonly now?: () => number;
  /** Called with the text of every message sent. */
  onSent?: (text: string) => void;
}

/**
 * Streams a song's lyric records over a channel, ahead of the playhead:
 * the song header once, each batch of lines once its first line is within
 * BATCH_HORIZON seconds of being sung, a transport record whenever the
 * transport changes, and a clock record twice a second while playing.
 *
 * The publisher holds no transport state of its own beyond "what was last
 * announced": the owner tells it what the transport is (setTransport) and
 * when to look at the clock (flush).
 */
export class LyricsPublisher {
  private readonly channel: LyricsChannel;
  private readonly document: LyricsDocument;
  private readonly clock: () => number;
  private readonly now: () => number;
  private readonly onSent: ((text: string) => void) | null;

  // What the receiver sends back: pings, to be echoed.
  private readonly inbound = new NdjsonFramer();
  private headerSent = false;
  private sentBatches = 0;
  private transport: KaraokeTransportState | null = null;
  private transportDirty = false;
  private lastClockAt = 0;
  private messages = 0;
  private bytes = 0;

  constructor(channel: LyricsChannel, options: LyricsPublisherOptions) {
    this.channel = channel;
    this.document = options.document;
    this.clock = options.clock;
    this.now = options.now ?? nowSeconds;
    this.onSent = options.onSent ?? null;
    channel.onMessage = (text) => this.receive(text);
  }

  /** Stops listening for pings. */
  dispose(): void {
    if (this.channel.onMessage !== null) this.channel.onMessage = null;
  }

  get messagesSent(): number {
    return this.messages;
  }

  get bytesSent(): number {
    return this.bytes;
  }

  get batchesSent(): number {
    return this.sentBatches;
  }

  /**
   * Starts the stream over: the next flush sends the song header again and
   * every batch again. For a new song, a replay after a stop, and a seek.
   */
  restart(): void {
    this.headerSent = false;
  }

  /**
   * The transport is now `state` (null while nothing has ever played); the
   * next flush announces it.
   */
  setTransport(state: KaraokeTransportState | null): void {
    this.transport = state;
    this.transportDirty = true;
  }

  /**
   * Sends whatever is due. A no-op while the channel is closed — the
   * records are derived from the current state when it opens.
   */
  flush(): void {
    if (!this.channel.isOpen) return;
    if (!this.headerSent) {
      this.headerSent = true;
      this.sentBatches = 0;
      this.send({
        type: "song",
        id: this.document.id,
        ...(this.document.title === "" ? {} : { title: this.document.title }),
        duration: this.document.duration,
      });
    }
    const at = this.clock();
    while (this.sentBatches < this.document.batches.length) {
      const batch = this.document.batches[this.sentBatches];
      const first = batch[0];
      const activatesAt = Math.min(first.start, first.cue?.at ?? first.start);
      if (activatesAt > at + BATCH_HORIZON) break;
      this.sendText(
        batch.map((record) => JSON.stringify(record)).join("\n") + "\n",
      );
      this.sentBatches += 1;
    }
    if (this.transportDirty && this.transport !== null) {
      this.transportDirty = false;
      this.send({ type: "transport", state: this.transport, at });
      // The transport record anchors the receiver's clock; the next clock
      // record is due half a second after it, not at once.
      this.lastClockAt = this.now();
    }
    if (this.transport === "playing") {
      const now = this.now();
      if (now - this.lastClockAt >= CLOCK_INTERVAL) {
        this.lastClockAt = now;
        this.send({ type: "clock", at });
      }
    }
  }

  private send(record: KaraokeRecord): void {
    this.sendText(JSON.stringify(record) + "\n");
  }

  /**
   * The receiver's pings. Each is echoed at once with the media time, so
   * the receiver can tell how long a record takes to arrive and allow for
   * it. Anything else arriving here is not for this end.
   */
  private receive(text: string): void {
    for (const line of this.inbound.push(text)) {
      const parsed = parseRecord(line);
      if (parsed === null || !parsed.ok || parsed.record.type !== "ping") continue;
      const { id, t } = parsed.record;
      this.send({ type: "pong", id, t, at: this.clock() });
    }
  }

  private sendText(text: string): void {
    if (!this.channel.isOpen) return;
    this.channel.send(text);
    this.messages += 1;
    this.bytes += text.length;
    this.onSent?.(text);
  }
}
