import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isLoadableLyricsUrl,
  loadLyricsFile,
  MAX_LYRICS_FILE_BYTES,
  parseLyricsFile,
} from "./lyricsFile";
import { near } from "../testing/near";

const DOCUMENT = {
  id: "s1",
  title: "Test song",
  lines: [
    {
      text: "甲乙丙",
      start: 3.2,
      cue: { at: 0, out: [1, 2] },
      anchors: [
        { t: 3.8, p: 1.5 },
        { t: 4.4, p: 3 },
      ],
    },
    { text: "丁戊", start: 6, anchors: [{ t: 7, p: 2 }] },
  ],
};

describe("parseLyricsFile", () => {
  it("validates every line as if it had arrived on the wire", () => {
    const parsed = parseLyricsFile(JSON.stringify(DOCUMENT), "fallback");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.file.id).toBe("s1");
    expect(parsed.file.title).toBe("Test song");
    expect(parsed.file.lines).toMatchObject([
      {
        type: "line",
        id: "l1",
        start: near(3.2),
        text: "甲乙丙",
        anchors: [
          { t: near(3.8), p: near(1.5) },
          { t: near(4.4), p: near(3) },
        ],
        cue: { at: near(0), out: [near(1), near(2)] },
      },
      {
        type: "line",
        id: "l2",
        start: near(6),
        text: "丁戊",
        anchors: [{ t: near(7), p: near(2) }],
      },
    ]);
  });

  it("falls back to the URL and to no title", () => {
    const parsed = parseLyricsFile(
      JSON.stringify({
        lines: [{ text: "甲", start: 0, anchors: [{ t: 1, p: 1 }] }],
      }),
      "/private/song.json",
    );
    expect(parsed).toMatchObject({
      ok: true,
      file: { id: "/private/song.json", title: null },
    });
  });

  it("keeps a line's own id", () => {
    const parsed = parseLyricsFile(
      JSON.stringify({
        lines: [
          { id: "verse-1", text: "甲", start: 0, anchors: [{ t: 1, p: 1 }] },
        ],
      }),
      "fallback",
    );
    expect(parsed).toMatchObject({
      ok: true,
      file: { lines: [{ id: "verse-1" }] },
    });
  });

  it("rejects a document that is not a lyric file", () => {
    expect(parseLyricsFile("nope", "f")).toEqual({
      ok: false,
      error: "not valid JSON",
    });
    expect(parseLyricsFile("[]", "f")).toEqual({
      ok: false,
      error: 'expected an object with a non-empty "lines" array',
    });
    expect(parseLyricsFile('{"lines":[]}', "f")).toEqual({
      ok: false,
      error: 'expected an object with a non-empty "lines" array',
    });
    expect(parseLyricsFile('{"lines":[1]}', "f")).toEqual({
      ok: false,
      error: "line 1 is not an object",
    });
    expect(parseLyricsFile('{"id":7,"lines":[{}]}', "f")).toEqual({
      ok: false,
      error: "id must be a string",
    });
    expect(parseLyricsFile('{"title":7,"lines":[{}]}', "f")).toEqual({
      ok: false,
      error: "title must be a string",
    });
  });

  it("names the line that fails validation", () => {
    const parsed = parseLyricsFile(
      JSON.stringify({
        lines: [
          { text: "甲", start: 0, anchors: [{ t: 1, p: 1 }] },
          { text: "乙", start: 2, anchors: [] },
        ],
      }),
      "f",
    );
    expect(parsed).toEqual({
      ok: false,
      error: "line 2: line: anchors must be a non-empty array",
    });
  });
});

describe("isLoadableLyricsUrl", () => {
  it("accepts http(s) and relative URLs only", () => {
    expect(isLoadableLyricsUrl("/private/song.json")).toBe(true);
    expect(isLoadableLyricsUrl("https://example.test/song.json")).toBe(true);
    expect(isLoadableLyricsUrl("http://127.0.0.1:9000/song.json")).toBe(true);
    expect(isLoadableLyricsUrl("")).toBe(false);
    expect(isLoadableLyricsUrl("file:///etc/passwd")).toBe(false);
    expect(isLoadableLyricsUrl("javascript:alert(1)")).toBe(false);
    expect(isLoadableLyricsUrl("data:application/json,{}")).toBe(false);
  });
});

describe("loadLyricsFile", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function respond(body: string, status = 200) {
    const fetch = vi.fn(async () => new Response(body, { status }));
    vi.stubGlobal("fetch", fetch);
    return fetch;
  }

  it("fetches and validates the file", async () => {
    const fetch = respond(JSON.stringify(DOCUMENT));
    const result = await loadLyricsFile("/private/song.json");
    expect(result.ok).toBe(true);
    expect(fetch).toHaveBeenCalledWith(
      "/private/song.json",
      expect.objectContaining({ headers: { Accept: "application/json" } }),
    );
  });

  it("reports an unusable URL without fetching", async () => {
    const fetch = respond("{}");
    expect(await loadLyricsFile("file:///x.json")).toEqual({
      ok: false,
      reason: "invalid-url",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("reports HTTP, network, size and format failures", async () => {
    respond("missing", 404);
    expect(await loadLyricsFile("/x.json")).toEqual({
      ok: false,
      reason: "http",
      status: 404,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("failed to fetch");
      }),
    );
    expect(await loadLyricsFile("/x.json")).toEqual({
      ok: false,
      reason: "network",
    });

    respond("x".repeat(MAX_LYRICS_FILE_BYTES + 1));
    expect(await loadLyricsFile("/x.json")).toEqual({
      ok: false,
      reason: "too-large",
    });

    respond('{"lines":[]}');
    expect(await loadLyricsFile("/x.json")).toEqual({
      ok: false,
      reason: "format",
      detail: 'expected an object with a non-empty "lines" array',
    });
  });

  it("rejects with the abort error when the caller cancels", async () => {
    const controller = new AbortController();
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init?: { signal?: AbortSignal }) =>
          new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new DOMException("aborted", "AbortError"));
            });
          }),
      ),
    );
    const pending = loadLyricsFile("/x.json", controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});
