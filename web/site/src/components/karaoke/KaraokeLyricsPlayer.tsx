"use client";

// KaraokeLyricsPlayer connects a live lyric source to the controlled
// KaraokeLyrics overlay: the source's snapshot provides the lines and
// whether the song is on, its clock provides the time, and
// useKaraokePosition provides where it stands. This is the piece to mount
// on a real page; the overlay itself stays a pure function of its props.

import { useSyncExternalStore } from "react";
import {
  EMPTY_SNAPSHOT,
  getServerSnapshot,
  type KaraokeSnapshot,
  type KaraokeSource,
} from "@/api/karaoke/data";
import KaraokeLyrics, { type KaraokeLyricsProps } from "./KaraokeLyrics";
import {
  useKaraokePosition,
  type KaraokePositionOptions,
} from "./useKaraokePosition";
import { useKaraokeTime } from "./useKaraokeTime";

export interface KaraokeLyricsPlayerProps
  extends Omit<
      KaraokeLyricsProps,
      "lines" | "time" | "active" | "offset" | "interaction" | "rootRef"
    >,
    KaraokePositionOptions {
  /** The live lyric source, or null before one exists. */
  source: KaraokeSource | null;
}

const noopSubscribe = (): (() => void) => () => {};
const getEmptySnapshot = (): KaraokeSnapshot => EMPTY_SNAPSHOT;

export default function KaraokeLyricsPlayer({
  source,
  positioning,
  storageKey,
  defaultLocked,
  locked,
  onLockedChange,
  lockLabel,
  resetLabel,
  ...style
}: KaraokeLyricsPlayerProps) {
  const subscribe = source === null ? noopSubscribe : source.subscribe;
  const getSnapshot = source === null ? getEmptySnapshot : source.getSnapshot;
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
  const time = useKaraokeTime(source, snapshot);
  const position = useKaraokePosition({
    positioning,
    storageKey,
    defaultLocked,
    locked,
    onLockedChange,
    lockLabel,
    resetLabel,
  });
  const active = snapshot.status === "playing" || snapshot.status === "paused";
  return (
    <KaraokeLyrics
      lines={snapshot.lines}
      time={time}
      active={active}
      positioning={positioning}
      offset={position.offset}
      interaction={position.interaction}
      rootRef={position.rootRef}
      {...style}
    />
  );
}
