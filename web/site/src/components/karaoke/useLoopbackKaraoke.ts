"use client";

// React bindings of the loopback demo: loading the lyric data the demo
// plays, and owning the loopback session's lifetime.
//
// Both hooks are built the way React expects external resources to be
// owned: nothing is created during render, and every resource is acquired
// when a subscription starts and released when it ends. Strict Mode's
// simulated unmount/remount therefore disposes the first session
// (connection, AudioContexts and timers included) and connects a second,
// and a later remount does the same. A render that is thrown away — the
// second render of Strict Mode's double render — leaves nothing behind.

import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import {
  loadLyricsFile,
  type LyricsLoadFailure,
} from "@/api/karaoke/data";
import {
  createBuiltInSong,
  createSong,
  EMPTY_LOOPBACK_SNAPSHOT,
  LoopbackKaraokeSession,
  type DemoSong,
  type LoopbackSnapshot,
} from "@/api/karaoke/demo";

export type KaraokeSongLoad =
  | { readonly status: "builtin" }
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly song: DemoSong }
  | { readonly status: "error"; readonly failure: LyricsLoadFailure };

// The outcome of loading one URL. The URL is part of it, so a result that
// arrives for a URL the page has moved on from is ignored.
type LoadedSong =
  | { readonly url: string; readonly status: "ready"; readonly song: DemoSong }
  | {
      readonly url: string;
      readonly status: "error";
      readonly failure: LyricsLoadFailure;
    };

/**
 * The song the demo plays: the built-in one, or the lyric file at
 * `lyricsUrl` (null when the page has no `lyrics` parameter). The fetch is
 * effect-scoped and aborted by the cleanup, so a quick remount or a
 * changed URL never lets a stale response through.
 */
export function useKaraokeSong(lyricsUrl: string | null): KaraokeSongLoad {
  const [loaded, setLoaded] = useState<LoadedSong | null>(null);
  useEffect(() => {
    if (lyricsUrl === null) return;
    const controller = new AbortController();
    void loadLyricsFile(lyricsUrl, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        if (result.ok) {
          setLoaded({
            url: lyricsUrl,
            status: "ready",
            song: createSong({
              id: result.file.id,
              title: result.file.title ?? "Untitled",
              lines: result.file.lines,
            }),
          });
        } else {
          setLoaded({ url: lyricsUrl, status: "error", failure: result });
        }
      },
      () => {
        if (!controller.signal.aborted) {
          setLoaded({
            url: lyricsUrl,
            status: "error",
            failure: { reason: "network" },
          });
        }
      },
    );
    return () => controller.abort();
  }, [lyricsUrl]);

  if (lyricsUrl === null) return { status: "builtin" };
  if (loaded === null || loaded.url !== lyricsUrl) return { status: "loading" };
  return loaded.status === "ready"
    ? { status: "ready", song: loaded.song }
    : { status: "error", failure: loaded.failure };
}

/** The built-in song, created once per mount. */
export function useBuiltInSong(): DemoSong {
  return useMemo(() => createBuiltInSong(), []);
}

export interface LoopbackKaraoke {
  /** The live session, or null while there is no song to play. */
  readonly session: LoopbackKaraokeSession | null;
  /** The session's slowly-changing state: connection, channel, transport. */
  readonly snapshot: LoopbackSnapshot;
  readonly play: () => void;
  readonly pause: () => void;
  readonly stop: () => void;
  readonly seek: (at: number) => void;
  readonly setMuted: (muted: boolean) => void;
}

const noopSubscribe = (): (() => void) => () => {};
const getEmptySnapshot = (): LoopbackSnapshot => EMPTY_LOOPBACK_SNAPSHOT;

interface SessionStore {
  /** The session while something is subscribed, else null. */
  readonly session: LoopbackKaraokeSession | null;
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => LoopbackSnapshot;
}

/**
 * A store that owns one session's lifetime: the session is created and
 * started when the first subscriber arrives and disposed when the last one
 * leaves. The store itself is inert — creating it opens nothing.
 */
function createSessionStore(song: DemoSong): SessionStore {
  let session: LoopbackKaraokeSession | null = null;
  let snapshot: LoopbackSnapshot = EMPTY_LOOPBACK_SNAPSHOT;
  let unsubscribe: (() => void) | null = null;
  const listeners = new Set<() => void>();

  return {
    get session() {
      return session;
    },
    getSnapshot: () => snapshot,
    subscribe: (listener) => {
      if (session === null) {
        const created = new LoopbackKaraokeSession(song);
        session = created;
        created.start();
        unsubscribe = created.subscribe(() => {
          snapshot = created.getSnapshot();
          for (const each of [...listeners]) each();
        });
        // A snapshot of its own, so the first subscriber re-renders and
        // sees the session.
        snapshot = created.getSnapshot();
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && session !== null) {
          unsubscribe?.();
          unsubscribe = null;
          session.dispose();
          session = null;
          snapshot = EMPTY_LOOPBACK_SNAPSHOT;
        }
      };
    },
  };
}

/**
 * Owns a loopback session for `song`: one per mount and per song, started
 * when the component subscribes and disposed when it unsubscribes. The
 * transport commands are stable callbacks that do nothing until the
 * session exists.
 */
export function useLoopbackKaraoke(song: DemoSong | null): LoopbackKaraoke {
  const store = useMemo(
    () => (song === null ? null : createSessionStore(song)),
    [song],
  );
  const subscribe = store === null ? noopSubscribe : store.subscribe;
  const getSnapshot = store === null ? getEmptySnapshot : store.getSnapshot;
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getEmptySnapshot);
  const session = store?.session ?? null;

  const play = useCallback(() => store?.session?.play(), [store]);
  const pause = useCallback(() => store?.session?.pause(), [store]);
  const stop = useCallback(() => store?.session?.stop(), [store]);
  const seek = useCallback((at: number) => store?.session?.seek(at), [store]);
  const setMuted = useCallback(
    (muted: boolean) => store?.session?.setMuted(muted),
    [store],
  );

  return { session, snapshot, play, pause, stop, seek, setMuted };
}
