import { describe, expect, it, vi } from "vitest";

import type { LyricsChannel } from "./channel";
import { createLyricsDocument } from "./document";
import { LyricsPublisher } from "./publisher";
import type { KaraokeLineRecord, KaraokeRecord } from "./types";
import { near } from "../testing/near";

class FakeChannel implements LyricsChannel {
  isOpen = false;
  readonly sent: string[] = [];
  onOpen: (() => void) | null = null;
  onClose: (() => void) | null = null;
  onMessage: ((text: string) => void) | null = null;

  send(text: string): void {
    if (!this.isOpen) throw new Error("the channel is closed");
    this.sent.push(text);
  }

  records(): KaraokeRecord[] {
    return this.sent.flatMap((text) =>
      text
        .split("\n")
        .filter((each) => each !== "")
        .map((each) => JSON.parse(each) as KaraokeRecord),
    );
  }
}

function line(
  id: string,
  start: number,
  cue?: { at: number; out: [number, number] },
): KaraokeLineRecord {
  return {
    type: "line",
    id,
    start,
    text: "甲乙",
    anchors: [{ t: start + 1, p: 2 }],
    ...(cue === undefined ? {} : { cue }),
  };
}

const DOCUMENT = createLyricsDocument({
  id: "s1",
  title: "T",
  lines: [
    line("l1", 3.2, { at: 0, out: [1, 2] }),
    line("l2", 6),
    line("l3", 12),
    line("l4", 18),
    line("l5", 24),
  ],
});

function setup() {
  const channel = new FakeChannel();
  const clock = { at: 0 };
  const now = { at: 0 };
  const onSent = vi.fn();
  const publisher = new LyricsPublisher(channel, {
    document: DOCUMENT,
    clock: () => clock.at,
    now: () => now.at,
    onSent,
  });
  return { channel, clock, now, onSent, publisher };
}

describe("LyricsPublisher", () => {
  it("sends nothing while the channel is closed", () => {
    const { channel, publisher } = setup();
    publisher.setTransport("playing");
    publisher.flush();
    expect(channel.sent).toEqual([]);
    expect(publisher.messagesSent).toBe(0);
  });

  it("sends the song, the batches within reach and the transport", () => {
    const { channel, publisher } = setup();
    channel.isOpen = true;
    publisher.setTransport("playing");
    publisher.flush();

    expect(channel.records()).toMatchObject([
      { type: "song", id: "s1", title: "T", duration: near(27) },
      {
        type: "line",
        id: "l1",
        start: near(3.2),
        text: "甲乙",
        anchors: [{ t: near(4.2), p: near(2) }],
        cue: { at: near(0), out: [near(1), near(2)] },
      },
      {
        type: "line",
        id: "l2",
        start: near(6),
        text: "甲乙",
        anchors: [{ t: near(7), p: near(2) }],
      },
      { type: "transport", state: "playing", at: near(0) },
    ]);
    // The song header, the first batch (two lines in one message) and the
    // transport: three messages.
    expect(channel.sent[1].split("\n").filter(Boolean)).toHaveLength(2);
    expect(publisher.messagesSent).toBe(3);
    expect(publisher.batchesSent).toBe(1);
    expect(publisher.bytesSent).toBe(
      channel.sent.reduce((sum, text) => sum + text.length, 0),
    );
  });

  it("says nothing about the transport until there is one", () => {
    const { channel, publisher } = setup();
    channel.isOpen = true;
    publisher.setTransport(null);
    publisher.flush();
    expect(channel.records().map((record) => record.type)).toEqual([
      "song",
      "line",
      "line",
    ]);
  });

  it("announces a transport change once", () => {
    const { channel, clock, publisher } = setup();
    channel.isOpen = true;
    publisher.setTransport("playing");
    publisher.flush();
    clock.at = 3;
    publisher.flush();
    publisher.flush();
    expect(
      channel.records().filter((record) => record.type === "transport"),
    ).toMatchObject([{ type: "transport", state: "playing", at: near(0) }]);
  });

  it("ships a batch when its first line comes within reach", () => {
    const { channel, clock, publisher } = setup();
    channel.isOpen = true;
    publisher.setTransport("playing");
    publisher.flush();
    const lines = () =>
      channel.records().filter((record) => record.type === "line").map((r) => r.id);

    // l3 takes the stage at 12s: eight seconds ahead is four seconds in.
    clock.at = 3.9;
    publisher.flush();
    expect(lines()).toEqual(["l1", "l2"]);
    clock.at = 4;
    publisher.flush();
    expect(lines()).toEqual(["l1", "l2", "l3"]);
    clock.at = 16;
    publisher.flush();
    expect(lines()).toEqual(["l1", "l2", "l3", "l4", "l5"]);
    expect(publisher.batchesSent).toBe(3);
  });

  it("sends a clock record every half second while playing", () => {
    const { channel, clock, now, publisher } = setup();
    channel.isOpen = true;
    publisher.setTransport("playing");
    publisher.flush();
    const clocks = () =>
      channel.records().filter((record) => record.type === "clock");

    now.at = 0.4;
    clock.at = 0.4;
    publisher.flush();
    expect(clocks()).toEqual([]);
    now.at = 0.5;
    clock.at = 0.5;
    publisher.flush();
    expect(clocks()).toMatchObject([{ type: "clock", at: near(0.5) }]);

    publisher.setTransport("paused");
    now.at = 5;
    publisher.flush();
    expect(clocks()).toHaveLength(1);
  });

  it("starts the stream over on restart", () => {
    const { channel, clock, publisher } = setup();
    channel.isOpen = true;
    publisher.setTransport("playing");
    publisher.flush();
    clock.at = 20;
    publisher.restart();
    publisher.setTransport("playing");
    publisher.flush();

    const records = channel.records();
    expect(records.filter((record) => record.type === "song")).toHaveLength(2);
    // Everything within reach of 20s, sent again from the top.
    expect(records.slice(-7).map((record) => record.type)).toEqual([
      "song",
      "line",
      "line",
      "line",
      "line",
      "line",
      "transport",
    ]);
  });

  it("echoes a ping at once, stamped with the media time", () => {
    const { channel, clock, publisher } = setup();
    channel.isOpen = true;
    clock.at = 42.5;
    channel.onMessage?.('{"type":"ping","id":7,"t":100.25}\n');
    expect(channel.records().at(-1)).toMatchObject({
      type: "pong",
      id: 7,
      t: near(100.25),
      at: near(42.5),
    });

    // Anything else that arrives on the sending end is left alone.
    channel.onMessage?.('{"type":"ping","id":"x","t":1}\n{"type":"clock","at":1}\n');
    expect(channel.records()).toHaveLength(1);
    publisher.dispose();
    channel.onMessage?.('{"type":"ping","id":8,"t":101}\n');
    expect(channel.records()).toHaveLength(1);
  });

  it("reports every message it sends", () => {
    const { channel, onSent, publisher } = setup();
    channel.isOpen = true;
    publisher.setTransport("paused");
    publisher.flush();
    expect(onSent.mock.calls.map((call) => call[0])).toEqual(channel.sent);
  });
});
