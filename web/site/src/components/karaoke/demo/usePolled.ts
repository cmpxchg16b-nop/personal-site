"use client";

import { useMemo, useSyncExternalStore } from "react";

interface PolledStore<T> {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => T;
}

/** A store whose value is `read()` again every `intervalMs`. */
function createPolledStore<T>(read: () => T, intervalMs: number): PolledStore<T> {
  let current = read();
  let timer: ReturnType<typeof setInterval> | null = null;
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      if (listeners.size === 1) {
        timer = setInterval(() => {
          const next = read();
          if (Object.is(next, current)) return;
          current = next;
          for (const each of [...listeners]) each();
        }, intervalMs);
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && timer !== null) {
          clearInterval(timer);
          timer = null;
        }
      };
    },
    getSnapshot: () => current,
  };
}

/**
 * The value of `read()`, refreshed every `intervalMs` while mounted and
 * re-read whenever `key` changes. For values that are cheap to read and
 * only shown as text — a clock, a counter, a log's length.
 *
 * The interval is an external store's subscription: it runs exactly while
 * a component is subscribed to the store and stops when the last one
 * unsubscribes, so mounting twice or unmounting and remounting never
 * leaves a timer behind. `read` should return a primitive when nothing
 * changed, so an unchanged value does not re-render.
 */
export function usePolled<T>(
  read: () => T,
  intervalMs: number,
  key: unknown,
): T {
  // The store captures the `read` of the render that created it; a new key
  // (a new session, say) makes a new store with the latest one.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const store = useMemo(() => createPolledStore(read, intervalMs), [key, intervalMs]);
  const getSnapshot = store.getSnapshot;
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
