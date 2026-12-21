import type { KaraokeRecord } from "./types";

/** One record as it arrived, for diagnostics. */
export interface KaraokeLogEntry {
  readonly seq: number;
  /** Monotonic time of arrival, in seconds. */
  readonly at: number;
  readonly raw: string;
  readonly record: KaraokeRecord | null;
  readonly error: string | null;
}

/**
 * The port between the lyric data module and a transport: a reliable,
 * ordered, message-oriented channel carrying NDJSON text.
 *
 * The data module knows nothing else about how lyrics travel. A WebRTC
 * DataChannel is one implementation (see link/dataChannel.ts); a test
 * double, a WebSocket or a file reader can be another. The handlers are
 * set by whoever uses the channel and may be replaced at any time.
 */
export interface LyricsChannel {
  /** Whether a message sent now would be delivered. */
  readonly isOpen: boolean;
  /** Queues one message (a batch of NDJSON records, say). */
  send(text: string): void;
  onOpen: (() => void) | null;
  onClose: (() => void) | null;
  onMessage: ((text: string) => void) | null;
}
