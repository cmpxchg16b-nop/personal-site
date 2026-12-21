// Loading lyric data from a URL: the demo's hook for trying out lyric files
// without building them into the page.
//
// The file is a JSON document:
//
//   {
//     "id": "some-song",            // optional
//     "title": "Some song",         // optional
//     "lines": [
//       {
//         "id": "l1",               // optional; defaults to l1, l2, ...
//         "text": "…",
//         "start": 3.2,             // when the coloring starts
//         "cue": { "at": 0, "out": [1, 2] },   // optional three-dot count-in
//         "anchors": [ { "t": 3.6, "p": 1 }, … ]   // at least one
//       },
//       …
//     ]
//   }
//
// Every line goes through the same validation as a record off the wire, so
// a file that loads is a file the receiver would accept. The file's lines
// become `line` records and travel to the receiver as NDJSON like any
// others; only the source differs.

import { parseRecord } from "./ndjson";
import type { KaraokeLineRecord } from "./types";

/** The largest lyric file accepted, in characters. */
export const MAX_LYRICS_FILE_BYTES = 2 * 1024 * 1024;

export interface LyricsFile {
  readonly id: string;
  readonly title: string | null;
  readonly lines: readonly KaraokeLineRecord[];
}

export type LyricsFileResult =
  | { readonly ok: true; readonly file: LyricsFile }
  | { readonly ok: false; readonly error: string };

/** Why a lyric file could not be loaded; the page turns these into copy. */
export type LyricsLoadFailure =
  | { readonly reason: "invalid-url" }
  | { readonly reason: "http"; readonly status: number }
  | { readonly reason: "too-large" }
  | { readonly reason: "format"; readonly detail: string }
  | { readonly reason: "network" };

export type LyricsLoadResult =
  | { readonly ok: true; readonly file: LyricsFile }
  | ({ readonly ok: false } & LyricsLoadFailure);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(error: string): LyricsFileResult {
  return { ok: false, error };
}

/**
 * Parses and validates a lyric file's JSON text. `fallbackId` names the
 * song when the document has no id of its own.
 */
export function parseLyricsFile(
  text: string,
  fallbackId: string,
): LyricsFileResult {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return fail("not valid JSON");
  }
  if (!isObject(value) || !Array.isArray(value.lines) || value.lines.length === 0) {
    return fail('expected an object with a non-empty "lines" array');
  }
  if (value.id !== undefined && typeof value.id !== "string") {
    return fail("id must be a string");
  }
  if (value.title !== undefined && typeof value.title !== "string") {
    return fail("title must be a string");
  }
  const lines: KaraokeLineRecord[] = [];
  for (let i = 0; i < value.lines.length; i++) {
    const raw = value.lines[i];
    if (!isObject(raw)) return fail(`line ${i + 1} is not an object`);
    // The id is assigned here, so a file may leave it out; everything else
    // is validated exactly as it would be on the wire.
    const parsed = parseRecord(
      JSON.stringify({ ...raw, type: "line", id: raw.id ?? `l${i + 1}` }),
    );
    if (parsed === null || !parsed.ok) {
      return fail(`line ${i + 1}: ${parsed === null ? "empty" : parsed.error}`);
    }
    if (parsed.record.type !== "line") {
      return fail(`line ${i + 1}: not a line record`);
    }
    lines.push(parsed.record);
  }
  return {
    ok: true,
    file: {
      id: value.id ?? fallbackId,
      title: value.title ?? null,
      lines,
    },
  };
}

/** Whether `url` is an http(s) or relative URL — nothing else is fetched. */
export function isLoadableLyricsUrl(url: string): boolean {
  if (url === "") return false;
  try {
    const { protocol } = new URL(url, "http://localhost");
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Fetches and validates the lyric file at `url`. Never rejects for an
 * expected failure: the result says what went wrong. An aborted request
 * (the caller cancelled it) rejects with the AbortError.
 */
export async function loadLyricsFile(
  url: string,
  signal?: AbortSignal,
): Promise<LyricsLoadResult> {
  if (!isLoadableLyricsUrl(url)) return { ok: false, reason: "invalid-url" };
  let response: Response;
  try {
    response = await fetch(url, {
      signal,
      headers: { Accept: "application/json" },
    });
  } catch (err) {
    if (signal?.aborted === true) throw err;
    return { ok: false, reason: "network" };
  }
  if (!response.ok) return { ok: false, reason: "http", status: response.status };
  const text = await response.text();
  if (text.length > MAX_LYRICS_FILE_BYTES) {
    return { ok: false, reason: "too-large" };
  }
  const parsed = parseLyricsFile(text, url);
  if (!parsed.ok) return { ok: false, reason: "format", detail: parsed.error };
  return parsed;
}
