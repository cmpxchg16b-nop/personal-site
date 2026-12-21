import { describe, expect, it, vi } from "vitest";

import type { KaraokeLogEntry, LyricsChannel } from "./channel";
import { KaraokeStore, type PlaybackClock } from "./store";
import { LyricsSubscriber } from "./subscriber";

const SONG = '{"type":"song","id":"s1","title":"T","duration":30}';
const LINE_1 =
  '{"type":"line","id":"l1","start":3.2,"text":"甲乙","anchors":[{"t":4,"p":2}],"cue":{"at":0,"out":[1,2]}}';
const LINE_2 =
  '{"type":"line","id":"l2","start":8,"text":"丙丁","anchors":[{"t":9,"p":2}]}';

class FakeChannel implements LyricsChannel {
  isOpen = false;
  readonly sent: string[] = [];
  onOpen: (() => void) | null = null;
  onClose: (() => void) | null = null;
  onMessage: ((text: string) => void) | null = null;
  send(text: string): void {
    this.sent.push(text);
  }

  deliver(text: string): void {
    this.onMessage?.(text);
  }

  close(): void {
    this.onClose?.();
  }
}

class FakeClock implements PlaybackClock {
  value = 0;
  latency: number | null = null;
  /** What the subscriber asked of the clock. */
  readonly calls: { op: string; at: number; delay: number }[] = [];
  time(): number {
    return this.value;
  }
  play(at: number): void {
    this.calls.push({ op: "play", at, delay: 0 });
    this.value = at;
  }
  pause(at: number): void {
    this.calls.push({ op: "pause", at, delay: 0 });
    this.value = at;
  }
  stop(): void {
    this.calls.push({ op: "stop", at: 0, delay: 0 });
    this.value = 0;
  }
  sync(at: number, delay = 0): number {
    this.calls.push({ op: "sync", at, delay });
    const error = at + delay - this.value;
    this.value = at;
    return error;
  }
  setLatency(seconds: number): void {
    this.calls.push({ op: "latency", at: seconds, delay: 0 });
    this.latency = seconds;
    this.value -= seconds;
  }
}

function setup() {
  const channel = new FakeChannel();
  const clock = new FakeClock();
  const log: KaraokeLogEntry[] = [];
  const now = { at: 100 };
  const subscriber = new LyricsSubscriber(channel, {
    clock,
    onRecord: (entry) => log.push(entry),
    now: () => now.at,
  });
  return { channel, clock, log, now, subscriber, store: subscriber.store };
}

describe("LyricsSubscriber", () => {
  it("fills a store from the records on its channel", () => {
    const { channel, store, subscriber } = setup();
    channel.deliver(`${SONG}\n${LINE_1}\n${LINE_2}\n`);
    expect(store.getSnapshot().song).toEqual({
      id: "s1",
      title: "T",
      duration: 30,
    });
    expect(store.getSnapshot().lines.map((line) => [line.id, line.activateAt])).toEqual([
      ["l1", 0],
      ["l2", 8],
    ]);
    expect(subscriber.source).toBe(store);
    expect(subscriber.counters).toEqual({
      messages: 1,
      bytes: `${SONG}\n${LINE_1}\n${LINE_2}\n`.length,
      validRecords: 3,
      rejectedRecords: 0,
      droppedFragments: 0,
    });
  });

  it("fills a store it is given", () => {
    const channel = new FakeChannel();
    const store = new KaraokeStore(new FakeClock());
    const subscriber = new LyricsSubscriber(channel, { clock: store.clock, store });
    expect(subscriber.store).toBe(store);
  });

  it("completes a record split across messages", () => {
    const { channel, store } = setup();
    channel.deliver('{"type":"line","id":"l1","start":0,');
    expect(store.getSnapshot().lines).toEqual([]);
    channel.deliver('"text":"甲","anchors":[{"t":1,"p":1}]}\n');
    expect(store.getSnapshot().lines.map((line) => line.text)).toEqual(["甲"]);
  });

  it("keeps a rejected record out of the store and says why", () => {
    const { channel, log, store, subscriber } = setup();
    channel.deliver(
      `${LINE_1}\n{"type":"line","id":"l2","start":1,"text":"丙","anchors":[]}\n`,
    );
    expect(store.getSnapshot().lines.map((line) => line.id)).toEqual(["l1"]);
    expect(subscriber.counters.rejectedRecords).toBe(1);
    expect(log.map((entry) => [entry.seq, entry.at, entry.error])).toEqual([
      [1, 100, null],
      [2, 100, "line: anchors must be a non-empty array"],
    ]);
  });

  it("drives the playback clock from transport and clock records", () => {
    const { channel, clock, store, subscriber } = setup();
    channel.deliver('{"type":"transport","state":"playing","at":5}\n');
    expect(store.getSnapshot().status).toBe("playing");
    expect(store.time()).toBeCloseTo(5, 9);

    channel.deliver('{"type":"clock","at":5.1}\n');
    expect(subscriber.lastSyncError).toBeCloseTo(0.1, 10);
    expect(store.time()).toBeCloseTo(5.1, 10);

    channel.deliver('{"type":"transport","state":"paused","at":7}\n');
    channel.deliver('{"type":"transport","state":"stopped","at":0}\n');
    expect(store.getSnapshot().status).toBe("stopped");
    expect(clock.value).toBeCloseTo(0, 9);
  });

  it("stops the store when the channel closes", () => {
    const { channel, store } = setup();
    channel.deliver('{"type":"transport","state":"playing","at":5}\n');
    channel.close();
    expect(store.getSnapshot().status).toBe("stopped");
    expect(store.time()).toBeCloseTo(0, 9);
  });

  it("takes the audio latency off the clock while playing only", () => {
    const { channel, clock, subscriber } = setup();
    subscriber.setAudioLatency(0.05);
    expect(clock.latency).toBeNull();

    channel.deliver('{"type":"transport","state":"playing","at":10}\n');
    subscriber.setAudioLatency(0.05);
    expect(clock.latency).toBeCloseTo(0.05, 9);
    expect(subscriber.store.time()).toBeCloseTo(9.95, 10);

    // A paused frame stays where it is when the estimate is refined.
    channel.deliver('{"type":"transport","state":"paused","at":20}\n');
    subscriber.setAudioLatency(0.08);
    expect(clock.latency).toBeCloseTo(0.05, 9);
  });

  it("measures how long a record takes to arrive, and allows for it", () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const { channel, clock, now, subscriber } = setup();
    channel.isOpen = true;
    channel.deliver('{"type":"transport","state":"playing","at":10}\n');

    // A ping goes out the moment the song starts, and one a second after
    // that. Times are floats: compared within half a microsecond, never
    // exactly.
    expect(JSON.parse(channel.sent[0])).toEqual({ type: "ping", id: 1, t: 100 });
    const echo = (roundTrip: number) => {
      const ping = JSON.parse(channel.sent.at(-1) ?? "");
      expect(ping.type).toBe("ping");
      now.at = ping.t + roundTrip;
      channel.deliver(
        JSON.stringify({ type: "pong", id: ping.id, t: ping.t, at: 10.05 }) + "\n",
      );
    };

    // The first echoes are not trusted: whatever is still starting up
    // makes them slow. Half of the shortest one is the one-way delay.
    echo(0.08);
    expect(subscriber.oneWayDelay).toBe(0);
    vi.advanceTimersByTime(1000);
    echo(0.06);
    expect(subscriber.oneWayDelay).toBe(0);
    vi.advanceTimersByTime(1000);
    echo(0.04);
    expect(subscriber.oneWayDelay).toBeCloseTo(0.02, 6);

    // From then on every record is applied with that delay.
    now.at = 102.5;
    channel.deliver('{"type":"clock","at":10.5}\n');
    expect(clock.calls.at(-1)).toEqual({
      op: "sync",
      at: 10.5,
      delay: expect.closeTo(0.02, 6),
    });
    channel.deliver('{"type":"transport","state":"playing","at":20}\n');
    expect(clock.calls.at(-1)).toEqual({
      op: "play",
      at: expect.closeTo(20.02, 6),
      delay: 0,
    });

    // A later, longer round trip does not replace the shorter one.
    vi.advanceTimersByTime(1000);
    echo(0.2);
    expect(subscriber.oneWayDelay).toBeCloseTo(0.02, 6);

    // An echo nobody asked for is ignored, and pings are not song records:
    // three transport / clock records arrived, in eight messages.
    channel.deliver('{"type":"pong","id":99,"t":1,"at":1}\n');
    expect(subscriber.oneWayDelay).toBeCloseTo(0.02, 6);
    expect(subscriber.counters.validRecords).toBe(3);
    expect(subscriber.counters.messages).toBe(8);

    // The pinging stops with the song.
    channel.deliver('{"type":"transport","state":"paused","at":22}\n');
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("stops listening when disposed", () => {
    const { channel, store, subscriber } = setup();
    const listener = vi.fn();
    store.subscribe(listener);
    subscriber.dispose();
    channel.deliver(LINE_1);
    channel.close();
    expect(store.getSnapshot().lines).toEqual([]);
    expect(store.getSnapshot().status).toBe("idle");
    expect(listener).not.toHaveBeenCalled();
  });
});
