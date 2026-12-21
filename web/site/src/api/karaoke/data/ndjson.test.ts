import { describe, expect, it } from "vitest";

import { MAX_RECORD_LENGTH, NdjsonFramer, parseRecord } from "./ndjson";
import { near } from "../testing/near";

function accepted(line: string) {
  const parsed = parseRecord(line);
  if (parsed === null || !parsed.ok) {
    throw new Error(`expected a record, got ${parsed?.error ?? "nothing"}`);
  }
  return parsed.record;
}

function rejected(line: string): string {
  const parsed = parseRecord(line);
  if (parsed === null || parsed.ok) throw new Error("expected a rejection");
  return parsed.error;
}

const LINE = {
  type: "line",
  id: "l1",
  start: 3.2,
  text: "晚风轻轻",
  anchors: [{ t: 3.8, p: 2 }],
};

describe("NdjsonFramer", () => {
  it("completes a record split across chunks", () => {
    const framer = new NdjsonFramer();
    expect(framer.push('{"type":"clock",')).toEqual([]);
    expect(framer.push('"at":1.5}\n')).toEqual(['{"type":"clock","at":1.5}']);
  });

  it("returns every record of a batch, in order", () => {
    const framer = new NdjsonFramer();
    expect(framer.push('{"a":1}\n{"b":2}\n{"c":3}')).toEqual([
      '{"a":1}',
      '{"b":2}',
    ]);
    expect(framer.push("\n")).toEqual(['{"c":3}']);
  });

  it("keeps blank lines for the parser to skip", () => {
    const framer = new NdjsonFramer();
    expect(framer.push('\n{"a":1}\n\n')).toEqual(["", '{"a":1}', ""]);
  });

  it("drops a fragment that never ends", () => {
    const framer = new NdjsonFramer();
    expect(framer.push("x".repeat(MAX_RECORD_LENGTH + 1))).toEqual([]);
    expect(framer.dropped).toBe(1);
    // The stream is out of sync; the next complete record still arrives.
    expect(framer.push('{"a":1}\n')).toEqual(['{"a":1}']);
  });

  it("forgets its tail on reset", () => {
    const framer = new NdjsonFramer();
    framer.push('{"half"');
    framer.reset();
    expect(framer.push('"whole":true}\n')).toEqual(['"whole":true}']);
  });
});

describe("parseRecord", () => {
  it("skips blank lines and a leading byte-order mark", () => {
    expect(parseRecord("")).toBeNull();
    expect(parseRecord("   ")).toBeNull();
    expect(parseRecord("\r")).toBeNull();
    expect(accepted('\uFEFF{"type":"clock","at":2}')).toMatchObject({
      type: "clock",
      at: near(2),
    });
  });

  it("accepts a carriage return before the newline", () => {
    expect(accepted('{"type":"clock","at":2}\r')).toMatchObject({
      type: "clock",
      at: near(2),
    });
  });

  it("parses a song record with and without its optional fields", () => {
    expect(accepted('{"type":"song","id":"s1"}')).toEqual({
      type: "song",
      id: "s1",
    });
    expect(
      accepted('{"type":"song","id":"s1","title":"T","duration":39}'),
    ).toMatchObject({ type: "song", id: "s1", title: "T", duration: near(39) });
  });

  it("parses a line with a single anchor", () => {
    expect(accepted(JSON.stringify(LINE))).toMatchObject({
      type: "line",
      id: "l1",
      start: near(3.2),
      text: "晚风轻轻",
      anchors: [{ t: near(3.8), p: near(2) }],
    });
  });

  it("parses a line with a start cue and keeps nothing else", () => {
    const record = accepted(
      JSON.stringify({
        ...LINE,
        cue: { at: 0, out: [1, 2] },
        extra: "ignored",
      }),
    );
    expect(record).toMatchObject({
      ...LINE,
      cue: { at: near(0), out: [near(1), near(2)] },
    });
  });

  it("parses transport and clock records", () => {
    expect(
      accepted('{"type":"transport","state":"paused","at":12.5}'),
    ).toMatchObject({ type: "transport", state: "paused", at: near(12.5) });
    expect(accepted('{"type":"clock","at":0}')).toMatchObject({
      type: "clock",
      at: near(0),
    });
  });

  it("parses the round-trip records", () => {
    expect(accepted('{"type":"ping","id":3,"t":12.5}')).toMatchObject({
      type: "ping",
      id: 3,
      t: near(12.5),
    });
    expect(accepted('{"type":"pong","id":3,"t":12.5,"at":40}')).toMatchObject({
      type: "pong",
      id: 3,
      t: near(12.5),
      at: near(40),
    });
    expect(rejected('{"type":"ping","id":3}')).toBe(
      "ping: id and t must be non-negative numbers",
    );
    expect(rejected('{"type":"pong","id":3,"t":12.5}')).toBe(
      "pong: id, t and at must be non-negative numbers",
    );
  });

  it("measures anchor positions in grapheme clusters", () => {
    // A family emoji is one cluster; "e" plus a combining acute is one too.
    const text = "a👨‍👩‍👧e\u0301";
    expect(
      accepted(
        JSON.stringify({
          type: "line",
          id: "l1",
          start: 0,
          text,
          anchors: [{ t: 1, p: 3 }],
        }),
      ),
    ).toMatchObject({ anchors: [{ t: near(1), p: near(3) }] });
    expect(
      rejected(
        JSON.stringify({
          type: "line",
          id: "l1",
          start: 0,
          text,
          anchors: [{ t: 1, p: 3.5 }],
        }),
      ),
    ).toBe("line: anchor p must be within 0..3");
  });

  it("rejects what is not a JSON object", () => {
    expect(rejected("not json")).toBe("not valid JSON");
    expect(rejected("[1,2]")).toBe("record must be a JSON object");
    expect(rejected('"line"')).toBe("record must be a JSON object");
    expect(rejected("null")).toBe("record must be a JSON object");
    expect(rejected('{"type":"lyric"}')).toBe('unknown record type "lyric"');
    expect(
      rejected(`{"type":"clock","at":1}${"x".repeat(MAX_RECORD_LENGTH)}`),
    ).toBe("record too long");
  });

  it("rejects a line without anchors", () => {
    expect(rejected(JSON.stringify({ ...LINE, anchors: [] }))).toBe(
      "line: anchors must be a non-empty array",
    );
    expect(rejected(JSON.stringify({ ...LINE, anchors: "3.8" }))).toBe(
      "line: anchors must be a non-empty array",
    );
    expect(rejected(JSON.stringify({ ...LINE, anchors: [{ t: 3.8 }] }))).toBe(
      "line: anchor must have numeric t and p",
    );
  });

  it("rejects anchors outside the line or going backwards", () => {
    const withAnchors = (anchors: unknown) =>
      rejected(JSON.stringify({ ...LINE, anchors }));
    expect(withAnchors([{ t: 3.1, p: 1 }])).toBe(
      "line: anchors must not go backwards in time or position",
    );
    expect(
      withAnchors([
        { t: 3.8, p: 2 },
        { t: 3.7, p: 3 },
      ]),
    ).toBe("line: anchors must not go backwards in time or position");
    expect(
      withAnchors([
        { t: 3.8, p: 2 },
        { t: 4.2, p: 1 },
      ]),
    ).toBe("line: anchors must not go backwards in time or position");
    expect(withAnchors([{ t: 3.8, p: 5 }])).toBe(
      "line: anchor p must be within 0..4",
    );
    expect(withAnchors([{ t: 3.8, p: -1 }])).toBe(
      "line: anchor p must be within 0..4",
    );
  });

  it("rejects a color jump between anchors at the same instant", () => {
    const withAnchors = (anchors: unknown) =>
      rejected(JSON.stringify({ ...LINE, anchors }));
    expect(withAnchors([{ t: LINE.start, p: 1 }])).toBe(
      "line: anchors at the same time must keep the same position",
    );
    expect(
      withAnchors([
        { t: 3.8, p: 2 },
        { t: 3.8, p: 3 },
      ]),
    ).toBe("line: anchors at the same time must keep the same position");
  });

  it("rejects a malformed line or cue", () => {
    expect(rejected(JSON.stringify({ ...LINE, id: "" }))).toBe(
      "line: id must be a non-empty string",
    );
    expect(rejected(JSON.stringify({ ...LINE, text: "" }))).toBe(
      "line: text must be a non-empty string",
    );
    expect(rejected(JSON.stringify({ ...LINE, start: -1 }))).toBe(
      "line: start must be a non-negative number",
    );
    expect(rejected(JSON.stringify({ ...LINE, cue: { at: 0 } }))).toBe(
      "line: cue must have at and out",
    );
    expect(rejected(JSON.stringify({ ...LINE, cue: { at: 0, out: [1] } }))).toBe(
      "line: cue.out must be two times",
    );
    // The dots must appear before they go, and be gone by the first word.
    expect(
      rejected(JSON.stringify({ ...LINE, cue: { at: 0, out: [1, 4] } })),
    ).toBe("line: cue must satisfy at <= out[0] <= out[1] <= start");
    expect(
      rejected(JSON.stringify({ ...LINE, cue: { at: 3.2, out: [3.3, 3.4] } })),
    ).toBe("line: cue must satisfy at <= out[0] <= out[1] <= start");
  });

  it("rejects a malformed transport, clock or song record", () => {
    expect(rejected('{"type":"transport","state":"playing"}')).toBe(
      "transport: at must be a non-negative number",
    );
    expect(rejected('{"type":"transport","state":"seeking","at":1}')).toBe(
      "transport: state must be playing, paused or stopped",
    );
    expect(rejected('{"type":"clock","at":"1"}')).toBe(
      "clock: at must be a non-negative number",
    );
    expect(rejected('{"type":"song"}')).toBe(
      "song: id must be a non-empty string",
    );
    expect(rejected('{"type":"song","id":"s","duration":-1}')).toBe(
      "song: duration must be a non-negative number",
    );
  });
});
