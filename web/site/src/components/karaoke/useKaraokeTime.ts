"use client";

// The one piece of the overlay that runs at frame rate: a hook that turns
// a source's media clock into React state, sampled once per animation
// frame while the song is playing.
//
// The controlled KaraokeLyrics component takes `time` as a plain number,
// so something has to decide which instant each render shows. That is this
// hook's whole job. It is an external store (useSyncExternalStore): the
// store's value is the clock read at the latest frame, and the frame loop
// lives inside `subscribe`, so it runs exactly while a component is
// subscribed and is cancelled by the unsubscribe — Strict Mode's
// mount → unmount → mount, and any number of later mounts, start and stop
// it cleanly.
//
// While the song is paused or stopped there is no loop at all: the clock
// is read once, and again whenever the source's snapshot changes (a seek
// while paused lands on a new position that way).

import { useMemo, useSyncExternalStore } from "react";
import type { KaraokeSnapshot, KaraokeSource } from "@/api/karaoke/data";

interface FrameStore {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => number;
}

const zeroTime = (): number => 0;

/**
 * A store whose value is `read()`, sampled once per animation frame while
 * `snapshot.status` says the song is playing. A new store starts from what
 * the clock reads at that moment, so the value is never stale by a frame.
 */
function createFrameStore(
  read: () => number,
  snapshot: KaraokeSnapshot,
): FrameStore {
  let current = read();
  let raf = 0;
  const listeners = new Set<() => void>();
  const frame = () => {
    raf = requestAnimationFrame(frame);
    const next = read();
    if (next === current) return;
    current = next;
    for (const listener of [...listeners]) listener();
  };
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      if (snapshot.status === "playing" && listeners.size === 1) {
        raf = requestAnimationFrame(frame);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) cancelAnimationFrame(raf);
      };
    },
    getSnapshot: () => current,
  };
}

/**
 * The media time of `source` right now, in seconds, as state that follows
 * the clock at the display's refresh rate while it is playing.
 */
export function useKaraokeTime(
  source: KaraokeSource | null,
  snapshot: KaraokeSnapshot,
): number {
  const store = useMemo(
    () => createFrameStore(source === null ? zeroTime : source.time, snapshot),
    [source, snapshot],
  );
  return useSyncExternalStore(store.subscribe, store.getSnapshot, zeroTime);
}
