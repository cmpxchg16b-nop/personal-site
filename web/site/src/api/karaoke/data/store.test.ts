import { describe, expect, it } from "vitest";

import { buildLine, compareLines, sameLine } from "./model";
import {
  EMPTY_SNAPSHOT,
  KaraokeStore,
  type PlaybackClock,
} from "./store";
import type { KaraokeLineRecord } from "./types";
import { near } from "../testing/near";

function record(
  id: string,
  start: number,
  text = "甲乙",
  cue?: { at: number; out: [number, number] },
): KaraokeLineRecord {
  return {
    type: "line",
    id,
    start,
    text,
    anchors: [{ t: start + 1, p: 2 }],
    ...(cue === undefined ? {} : { cue }),
  };
}

/** A clock the test reads and writes directly. */
class FakeClock implements PlaybackClock {
  value = 0;
  readonly calls: { op: string; at: number }[] = [];

  time(): number {
    return this.value;
  }
  play(at: number): void {
    this.calls.push({ op: "play", at });
    this.value = at;
  }
  pause(at: number): void {
    this.calls.push({ op: "pause", at });
    this.value = at;
  }
  stop(): void {
    this.calls.push({ op: "stop", at: 0 });
    this.value = 0;
  }
  sync(at: number, delay = 0): number {
    this.calls.push({ op: "sync", at });
    const error = at + delay - this.value;
    this.value = at;
    return error;
  }
  setLatency(seconds: number): void {
    this.calls.push({ op: "latency", at: seconds });
    this.value -= seconds;
  }
}

function setup() {
  const clock = new FakeClock();
  const store = new KaraokeStore(clock);
  const notifications: number[] = [];
  const unsubscribe = store.subscribe(() =>
    notifications.push(notifications.length),
  );
  return { clock, store, notifications, unsubscribe };
}

describe("line model", () => {
  it("derives the graphemes and the activation time", () => {
    const plain = buildLine(record("l1", 4, "晚风"));
    expect(plain.graphemes).toEqual(["晚", "风"]);
    expect(plain.activateAt).toBeCloseTo(4, 9);
    expect(plain.cue).toBeNull();

    const cued = buildLine(record("l2", 8, "晚风", { at: 5, out: [6, 7] }));
    expect(cued.activateAt).toBeCloseTo(5, 9);
    expect(cued.cue).toEqual({ at: 5, out: [6, 7] });
  });

  it("copies the anchors and the cue away from the record", () => {
    const source = record("l1", 4, "晚风", { at: 1, out: [2, 3] });
    const built = buildLine(source);
    (source.anchors as unknown as { t: number }[])[0].t = 99;
    expect(built.anchors[0].t).toBeCloseTo(5, 9);
  });

  it("orders by activation, then by start", () => {
    const early = buildLine(record("a", 4));
    const late = buildLine(record("b", 8));
    const cued = buildLine(record("c", 6, "甲乙", { at: 2, out: [3, 4] }));
    expect([late, early, cued].sort(compareLines).map((l) => l.id)).toEqual([
      "c",
      "a",
      "b",
    ]);
    expect(compareLines(early, early)).toBe(0);
  });

  it("tells a re-sent line from a changed one", () => {
    const original = buildLine(record("l1", 4));
    expect(sameLine(original, buildLine(record("l1", 4)))).toBe(true);
    expect(sameLine(original, buildLine(record("l1", 4, "晚风轻")))).toBe(false);
    expect(sameLine(original, buildLine(record("l1", 5)))).toBe(false);
    expect(sameLine(original, buildLine(record("l2", 4)))).toBe(false);
    expect(
      sameLine(
        original,
        buildLine({ ...record("l1", 4), anchors: [{ t: 5, p: 1 }] }),
      ),
    ).toBe(false);
    expect(
      sameLine(
        original,
        buildLine(record("l1", 4, "甲乙", { at: 1, out: [2, 3] })),
      ),
    ).toBe(false);
  });
});

describe("KaraokeStore", () => {
  it("starts empty and keeps its snapshot's identity until something changes", () => {
    const { store, notifications } = setup();
    expect(store.getSnapshot()).toBe(EMPTY_SNAPSHOT);
    expect(store.getSnapshot()).toBe(EMPTY_SNAPSHOT);
    expect(notifications).toHaveLength(0);
    expect(store.time()).toBeCloseTo(0, 9);
  });

  it("takes its time from the playback clock it was given", () => {
    const { store, clock } = setup();
    clock.value = 12.5;
    expect(store.time()).toBeCloseTo(12.5, 9);
    expect(store.clock).toBe(clock);
  });

  it("sorts lines by the time they take the stage", () => {
    const { store } = setup();
    store.setSong({ id: "s", title: null, duration: null });
    store.addLine(buildLine(record("l3", 9)));
    store.addLine(buildLine(record("l1", 1)));
    store.addLine(buildLine(record("l2", 5)));
    expect(store.getSnapshot().lines.map((l) => l.id)).toEqual(["l1", "l2", "l3"]);
    expect(store.getSnapshot().song).toEqual({
      id: "s",
      title: null,
      duration: null,
    });
  });

  it("replaces a line under the same id, and ignores an identical re-send", () => {
    const { store, notifications } = setup();
    store.addLine(buildLine(record("l1", 1)));
    store.addLine(buildLine(record("l1", 1)));
    expect(notifications).toHaveLength(1);

    const corrected = buildLine(record("l1", 2));
    store.addLine(corrected);
    expect(store.getSnapshot().lines).toEqual([corrected]);
    expect(notifications).toHaveLength(2);
  });

  it("drops every line when a new song starts", () => {
    const { store } = setup();
    store.addLine(buildLine(record("l1", 1)));
    store.setSong({ id: "next", title: "Next", duration: 30 });
    expect(store.getSnapshot().lines).toEqual([]);
    expect(store.getSnapshot().song?.id).toBe("next");
  });

  it("keeps lines through a repeated song header on seek or reconnect", () => {
    const { store, notifications } = setup();
    store.setSong({ id: "s", title: "Song", duration: 30 });
    store.addLine(buildLine(record("l1", 1)));
    const snapshot = store.getSnapshot();
    notifications.length = 0;

    store.setSong({ id: "s", title: "Song", duration: 30 });
    expect(store.getSnapshot()).toBe(snapshot);
    expect(notifications).toHaveLength(0);

    store.setSong({ id: "s", title: "Corrected", duration: 30 });
    expect(store.getSnapshot().lines).toBe(snapshot.lines);
    expect(store.getSnapshot().song?.title).toBe("Corrected");
    expect(notifications).toHaveLength(1);
  });

  it("passes transport changes to the clock and tells subscribers", () => {
    const { store, clock, notifications } = setup();
    store.setTransport("playing", 5);
    expect(store.getSnapshot().status).toBe("playing");
    expect(store.time()).toBeCloseTo(5, 9);

    // The same status re-anchors the clock without a notification.
    store.setTransport("playing", 10);
    expect(store.time()).toBeCloseTo(10, 9);
    expect(notifications).toHaveLength(1);

    store.setTransport("paused", 12);
    expect(store.time()).toBeCloseTo(12, 9);
    store.setTransport("stopped", 0);
    expect(store.time()).toBeCloseTo(0, 9);
    expect(store.getSnapshot().status).toBe("stopped");
    expect(notifications).toHaveLength(3);
    expect(clock.calls).toEqual([
      { op: "play", at: near(5) },
      { op: "play", at: near(10) },
      { op: "pause", at: near(12) },
      { op: "stop", at: near(0) },
    ]);
  });

  it("tells subscribers when a resting clock moves, as a seek while paused does", () => {
    const { store, notifications } = setup();
    store.setTransport("paused", 5);
    expect(notifications).toHaveLength(1);

    // The lines of the new position arrive first, then the transport
    // record: the status is the same, the position is not.
    store.addLine(buildLine(record("l9", 20)));
    store.setTransport("paused", 20);
    expect(store.time()).toBeCloseTo(20, 9);
    expect(notifications).toHaveLength(3);

    // The same position again changes nothing.
    store.setTransport("paused", 20);
    expect(notifications).toHaveLength(3);
  });

  it("hands out a new snapshot per change and stops listening when unsubscribed", () => {
    const { store, notifications, unsubscribe } = setup();
    const first = store.getSnapshot();
    store.addLine(buildLine(record("l1", 1)));
    const second = store.getSnapshot();
    expect(second).not.toBe(first);
    expect(second.lines).toHaveLength(1);
    expect(first.lines).toHaveLength(0);

    unsubscribe();
    store.addLine(buildLine(record("l2", 2)));
    expect(notifications).toHaveLength(1);
  });

  it("drops every subscriber when disposed", () => {
    const { store, notifications } = setup();
    store.dispose();
    store.addLine(buildLine(record("l1", 1)));
    expect(notifications).toHaveLength(0);
  });

  it("keeps a line's own anchors in the model", () => {
    const built = buildLine({
      type: "line",
      id: "l1",
      start: 0,
      text: "甲乙丙",
      anchors: [
        { t: 1, p: 1.5 },
        { t: 2, p: 3 },
      ],
    });
    expect(built.anchors).toEqual([
      { t: 1, p: 1.5 },
      { t: 2, p: 3 },
    ]);
  });
});
