// NDJSON framing and record validation for the karaoke lyric stream.
//
// The lyric stream is newline-delimited JSON: one record per line, several
// records per DataChannel message. The framer is stream-safe — a record split
// across messages is completed when the rest arrives — so the sender may
// batch however it likes. Everything that arrives is untrusted input: a
// record that is not exactly a well-formed lyric record is rejected with a
// reason and never reaches the model.

import { splitGraphemes } from "./graphemes";
import type {
  KaraokeAnchor,
  KaraokeCue,
  KaraokeRecord,
  KaraokeTransportState,
} from "./types";

/** The longest record accepted, in UTF-16 units; also bounds the framer's buffer. */
export const MAX_RECORD_LENGTH = 64 * 1024;

const TRANSPORT_STATES: readonly KaraokeTransportState[] = [
  "playing",
  "paused",
  "stopped",
];

/**
 * NdjsonFramer turns a sequence of string chunks into complete lines. A
 * trailing fragment without a newline is kept until the next chunk completes
 * it; a fragment that grows past MAX_RECORD_LENGTH without ever ending is
 * dropped (the stream is out of sync) and counted in `dropped`.
 */
export class NdjsonFramer {
  private pending = "";
  /** How many over-long fragments were dropped. */
  dropped = 0;

  /** Feeds one chunk; returns the lines it completed (without the newline). */
  push(chunk: string): string[] {
    const data = this.pending + chunk;
    const lines: string[] = [];
    let start = 0;
    for (;;) {
      const newline = data.indexOf("\n", start);
      if (newline === -1) break;
      lines.push(data.slice(start, newline));
      start = newline + 1;
    }
    this.pending = data.slice(start);
    if (this.pending.length > MAX_RECORD_LENGTH) {
      this.pending = "";
      this.dropped += 1;
    }
    return lines;
  }

  /** Forgets the incomplete tail (a new song starts a new stream). */
  reset(): void {
    this.pending = "";
  }
}

export type ParsedRecord =
  | { readonly ok: true; readonly record: KaraokeRecord }
  | { readonly ok: false; readonly error: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value !== "";
}

function fail(error: string): ParsedRecord {
  return { ok: false, error };
}

function parseSong(raw: Record<string, unknown>): ParsedRecord {
  if (!isNonEmptyString(raw.id)) return fail("song: id must be a non-empty string");
  if (raw.title !== undefined && typeof raw.title !== "string") {
    return fail("song: title must be a string");
  }
  if (raw.duration !== undefined && !isTime(raw.duration)) {
    return fail("song: duration must be a non-negative number");
  }
  return {
    ok: true,
    record: {
      type: "song",
      id: raw.id,
      ...(raw.title === undefined ? {} : { title: raw.title as string }),
      ...(raw.duration === undefined ? {} : { duration: raw.duration as number }),
    },
  };
}

function parseAnchors(
  raw: unknown,
  start: number,
  length: number,
): KaraokeAnchor[] | string {
  if (!Array.isArray(raw) || raw.length === 0) {
    return "anchors must be a non-empty array";
  }
  const anchors: KaraokeAnchor[] = [];
  let lastT = start;
  let lastP = 0;
  for (const item of raw) {
    if (!isObject(item) || !isTime(item.t) || typeof item.p !== "number") {
      return "anchor must have numeric t and p";
    }
    if (!Number.isFinite(item.p) || item.p < 0 || item.p > length) {
      return `anchor p must be within 0..${length}`;
    }
    if (item.t < lastT || item.p < lastP) {
      return "anchors must not go backwards in time or position";
    }
    if (item.t === lastT && item.p !== lastP) {
      return "anchors at the same time must keep the same position";
    }
    anchors.push({ t: item.t, p: item.p });
    lastT = item.t;
    lastP = item.p;
  }
  return anchors;
}

function parseCue(raw: unknown, start: number): KaraokeCue | string {
  if (!isObject(raw) || !isTime(raw.at) || !Array.isArray(raw.out)) {
    return "cue must have at and out";
  }
  const [first, second] = raw.out;
  if (!isTime(first) || !isTime(second)) return "cue.out must be two times";
  if (!(raw.at < start) || first < raw.at || second < first || second > start) {
    return "cue must satisfy at <= out[0] <= out[1] <= start";
  }
  return { at: raw.at, out: [first, second] };
}

function parseLine(raw: Record<string, unknown>): ParsedRecord {
  if (!isNonEmptyString(raw.id)) return fail("line: id must be a non-empty string");
  if (!isNonEmptyString(raw.text)) return fail("line: text must be a non-empty string");
  if (!isTime(raw.start)) return fail("line: start must be a non-negative number");
  const length = splitGraphemes(raw.text).length;
  const anchors = parseAnchors(raw.anchors, raw.start, length);
  if (typeof anchors === "string") return fail(`line: ${anchors}`);
  let cue: KaraokeCue | undefined;
  if (raw.cue !== undefined) {
    const parsed = parseCue(raw.cue, raw.start);
    if (typeof parsed === "string") return fail(`line: ${parsed}`);
    cue = parsed;
  }
  return {
    ok: true,
    record: {
      type: "line",
      id: raw.id,
      start: raw.start,
      text: raw.text,
      anchors,
      ...(cue === undefined ? {} : { cue }),
    },
  };
}

function parseTransport(raw: Record<string, unknown>): ParsedRecord {
  if (!TRANSPORT_STATES.includes(raw.state as KaraokeTransportState)) {
    return fail("transport: state must be playing, paused or stopped");
  }
  if (!isTime(raw.at)) return fail("transport: at must be a non-negative number");
  return {
    ok: true,
    record: { type: "transport", state: raw.state as KaraokeTransportState, at: raw.at },
  };
}

function parseClock(raw: Record<string, unknown>): ParsedRecord {
  if (!isTime(raw.at)) return fail("clock: at must be a non-negative number");
  return { ok: true, record: { type: "clock", at: raw.at } };
}

function parsePing(raw: Record<string, unknown>): ParsedRecord {
  if (!isTime(raw.id) || !isTime(raw.t)) {
    return fail("ping: id and t must be non-negative numbers");
  }
  return { ok: true, record: { type: "ping", id: raw.id, t: raw.t } };
}

function parsePong(raw: Record<string, unknown>): ParsedRecord {
  if (!isTime(raw.id) || !isTime(raw.t) || !isTime(raw.at)) {
    return fail("pong: id, t and at must be non-negative numbers");
  }
  return {
    ok: true,
    record: { type: "pong", id: raw.id, t: raw.t, at: raw.at },
  };
}

/**
 * Parses and validates one NDJSON line. Blank lines (and a leading BOM) are
 * skipped and yield null; anything that is not a valid record yields
 * `{ ok: false, error }` with a short reason. Valid records are fresh,
 * normalized objects — nothing of the parsed JSON is kept by reference.
 */
export function parseRecord(line: string): ParsedRecord | null {
  const text = line.charCodeAt(0) === 0xfeff ? line.slice(1) : line;
  const trimmed = text.endsWith("\r") ? text.slice(0, -1) : text;
  if (trimmed.trim() === "") return null;
  if (trimmed.length > MAX_RECORD_LENGTH) return fail("record too long");
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return fail("not valid JSON");
  }
  if (!isObject(value)) return fail("record must be a JSON object");
  switch (value.type) {
    case "song":
      return parseSong(value);
    case "line":
      return parseLine(value);
    case "transport":
      return parseTransport(value);
    case "clock":
      return parseClock(value);
    case "ping":
      return parsePing(value);
    case "pong":
      return parsePong(value);
    default:
      return fail(`unknown record type ${JSON.stringify(value.type)}`);
  }
}
