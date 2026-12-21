"use client";

// Where the overlay sits, whether it can be moved, and whether it is
// locked — the one piece of the overlay that is about the user rather than
// about the song, and the only piece with state of its own.
//
// The default placement is the music-player one: centered, a little above
// the bottom edge. A user can drag the lyric text anywhere inside the
// viewport (or, in "absolute" mode, inside the containing block); once
// they have, the offset is remembered in localStorage together with the
// lock state, so the next visit starts where they left it.
//
// Like the other hooks here, the position is an external store's state:
// the DOM writes that go with it happen in event handlers and observer
// callbacks, never during render or in an effect body, and every listener
// and observer is removed by the cleanup of the effect that added it.

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import type {
  KaraokeInteraction,
  KaraokeOffset,
  KaraokePositioning,
} from "./types";

export interface KaraokePositionOptions {
  /** What the overlay is positioned against; "fixed" (the viewport) by default. */
  positioning?: KaraokePositioning;
  /**
   * Where the dragged position and the lock are remembered; null turns
   * remembering off. Defaults to DEFAULT_PLACEMENT_KEY.
   */
  storageKey?: string | null;
  /** The lock state when nothing is remembered and `locked` is not given. */
  defaultLocked?: boolean;
  /** The lock state, when the page owns it. */
  locked?: boolean;
  onLockedChange?: (locked: boolean) => void;
  /** The lock button's accessible name. */
  lockLabel?: string;
  /** The reset button's accessible name. */
  resetLabel?: string;
}

export interface KaraokePosition {
  readonly offset: KaraokeOffset;
  readonly locked: boolean;
  readonly dragging: boolean;
  /** The props to hand to KaraokeLyrics. */
  readonly interaction: KaraokeInteraction;
  /** The ref for the overlay's root element. */
  readonly rootRef: (node: HTMLElement | null) => void;
  /** Back to the default placement. */
  readonly reset: () => void;
}

/** The localStorage key the placement is remembered under by default. */
export const DEFAULT_PLACEMENT_KEY = "karaoke-lyrics:placement";

const DEFAULT_OFFSET: KaraokeOffset = { x: 0, y: 0 };
const KEY_STEP = 10;
const KEY_STEP_FINE = 1;

interface Placement {
  readonly offset: KaraokeOffset;
  readonly locked: boolean;
}

/**
 * The placement remembered under `key`, or null when there is none (or
 * it cannot be read). A page that owns the lock state starts from this.
 */
export function readRememberedPlacement(
  key: string = DEFAULT_PLACEMENT_KEY,
): Placement | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return null;
    const value: unknown = JSON.parse(raw);
    if (typeof value !== "object" || value === null) return null;
    const { x, y, locked } = value as Record<string, unknown>;
    if (typeof x !== "number" || typeof y !== "number") return null;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { offset: { x, y }, locked: locked === true };
  } catch {
    // Unreadable or blocked storage: start from the default placement.
    return null;
  }
}

function writePlacement(
  key: string,
  offset: KaraokeOffset,
  locked: boolean,
): void {
  try {
    window.localStorage.setItem(key, JSON.stringify({ x: offset.x, y: offset.y, locked }));
  } catch {
    // Storage full or blocked: the position simply is not remembered.
  }
}

interface Bounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** The area the overlay may be moved within. */
function boundsOf(
  node: HTMLElement,
  positioning: KaraokePositioning,
): Bounds {
  const parent = positioning === "absolute" ? node.offsetParent : null;
  if (parent instanceof HTMLElement) {
    const rect = parent.getBoundingClientRect();
    const left = rect.left + parent.clientLeft;
    const top = rect.top + parent.clientTop;
    return {
      left,
      top,
      right: left + parent.clientWidth,
      bottom: top + parent.clientHeight,
    };
  }
  return { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight };
}

/**
 * `candidate`, pulled back just far enough that the overlay — which the
 * DOM currently shows at `current` — stays inside its bounds once moved.
 * An overlay larger than its bounds is left where it is.
 */
function clampInside(
  node: HTMLElement,
  positioning: KaraokePositioning,
  current: KaraokeOffset,
  candidate: KaraokeOffset,
): KaraokeOffset {
  const box = node.getBoundingClientRect();
  const bounds = boundsOf(node, positioning);
  const left = box.left + (candidate.x - current.x);
  const right = box.right + (candidate.x - current.x);
  const top = box.top + (candidate.y - current.y);
  const bottom = box.bottom + (candidate.y - current.y);
  let { x, y } = candidate;
  if (right - left <= bounds.right - bounds.left) {
    if (left < bounds.left) x += bounds.left - left;
    else if (right > bounds.right) x -= right - bounds.right;
  }
  if (bottom - top <= bounds.bottom - bounds.top) {
    if (top < bounds.top) y += bounds.top - top;
    else if (bottom > bounds.bottom) y -= bottom - bounds.bottom;
  }
  return { x, y };
}

function sameOffset(a: KaraokeOffset, b: KaraokeOffset): boolean {
  return a.x === b.x && a.y === b.y;
}

interface Drag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly origin: KaraokeOffset;
}

/**
 * The overlay's placement: its offset from the default position, its lock
 * state, the pointer and keyboard handlers that move it, and the
 * persistence of both. Pass `offset`, `interaction` and `rootRef` to
 * KaraokeLyrics.
 */
export function useKaraokePosition({
  positioning = "fixed",
  storageKey = DEFAULT_PLACEMENT_KEY,
  defaultLocked = false,
  locked: controlledLocked,
  onLockedChange,
  lockLabel = "Lock the lyric position",
  resetLabel = "Reset the lyric position",
}: KaraokePositionOptions = {}): KaraokePosition {
  const remembered = useMemo(
    () => (storageKey === null ? null : readRememberedPlacement(storageKey)),
    [storageKey],
  );
  const [offset, setOffset] = useState<KaraokeOffset>(
    () => remembered?.offset ?? DEFAULT_OFFSET,
  );
  const [ownLocked, setOwnLocked] = useState(
    () => remembered?.locked ?? defaultLocked,
  );
  const [dragging, setDragging] = useState(false);
  // The root element, as state (so effects can depend on it) and as a ref
  // (so event handlers can read it at once).
  const [root, setRoot] = useState<HTMLElement | null>(null);
  const rootRef = useRef<HTMLElement | null>(null);
  const offsetRef = useRef(offset);
  const touchedRef = useRef(false);
  const dragRef = useRef<Drag | null>(null);
  const locked = controlledLocked ?? ownLocked;

  useEffect(() => {
    offsetRef.current = offset;
  }, [offset]);

  const rootCallback = useCallback((node: HTMLElement | null) => {
    rootRef.current = node;
    setRoot(node);
  }, []);

  /** Moves the overlay to `candidate`, kept inside its bounds. */
  const moveTo = useCallback(
    (candidate: KaraokeOffset) => {
      setOffset((current) => {
        const node = rootRef.current;
        if (node === null) return candidate;
        const clamped = clampInside(node, positioning, current, candidate);
        return sameOffset(clamped, current) ? current : clamped;
      });
    },
    [positioning],
  );

  // A remembered position may have been made for a larger window: pull it
  // back in when the overlay (or its container) takes its size, and
  // whenever either changes. The observer also reports once on observe.
  useEffect(() => {
    if (root === null || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      moveTo(offsetRef.current);
    });
    observer.observe(root);
    const parent = positioning === "absolute" ? root.offsetParent : null;
    if (parent instanceof Element) observer.observe(parent);
    return () => observer.disconnect();
  }, [root, positioning, moveTo]);

  // The viewport is not a size of the overlay's own, so its resizes are
  // heard separately.
  useEffect(() => {
    if (positioning !== "fixed") return;
    const onResize = () => moveTo(offsetRef.current);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [positioning, moveTo]);

  // Remember the position — once the user has moved it.
  useEffect(() => {
    if (storageKey === null || !touchedRef.current) return;
    writePlacement(storageKey, offset, locked);
  }, [storageKey, offset, locked]);

  const onPointerDown = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      if (locked || event.button !== 0) return;
      // A press on one of the overlay's buttons is a click on that button,
      // not the start of a drag (capturing the pointer would take the
      // click away from it).
      if (
        event.target instanceof Element &&
        event.target.closest("[data-karaoke-control]") !== null
      ) {
        return;
      }
      const node = rootRef.current;
      if (node === null) return;
      // The capture keeps the moves and the release coming to the overlay
      // however far the pointer strays from the text.
      node.setPointerCapture(event.pointerId);
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        origin: offsetRef.current,
      };
      setDragging(true);
    },
    [locked],
  );

  const onPointerMove = useCallback(
    (event: PointerEvent<HTMLElement>) => {
      const drag = dragRef.current;
      if (drag === null || drag.pointerId !== event.pointerId) return;
      touchedRef.current = true;
      moveTo({
        x: drag.origin.x + (event.clientX - drag.startX),
        y: drag.origin.y + (event.clientY - drag.startY),
      });
    },
    [moveTo],
  );

  const endDrag = useCallback((event: PointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    setDragging(false);
    const node = rootRef.current;
    if (node !== null && node.hasPointerCapture(event.pointerId)) {
      node.releasePointerCapture(event.pointerId);
    }
  }, []);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (locked) return;
      const step = event.shiftKey ? KEY_STEP_FINE : KEY_STEP;
      let x = 0;
      let y = 0;
      switch (event.key) {
        case "ArrowLeft":
          x = -step;
          break;
        case "ArrowRight":
          x = step;
          break;
        case "ArrowUp":
          y = -step;
          break;
        case "ArrowDown":
          y = step;
          break;
        default:
          return;
      }
      event.preventDefault();
      touchedRef.current = true;
      moveTo({ x: offsetRef.current.x + x, y: offsetRef.current.y + y });
    },
    [locked, moveTo],
  );

  const onToggleLock = useCallback(() => {
    const next = !locked;
    if (controlledLocked === undefined) setOwnLocked(next);
    onLockedChange?.(next);
    if (storageKey !== null) writePlacement(storageKey, offsetRef.current, next);
  }, [locked, controlledLocked, onLockedChange, storageKey]);

  const reset = useCallback(() => {
    touchedRef.current = false;
    setOffset(DEFAULT_OFFSET);
    if (storageKey !== null) writePlacement(storageKey, DEFAULT_OFFSET, locked);
  }, [storageKey, locked]);

  const interaction = useMemo<KaraokeInteraction>(
    () => ({
      locked,
      dragging,
      onPointerDown,
      onPointerMove,
      onPointerUp: endDrag,
      onPointerCancel: endDrag,
      onKeyDown,
      onToggleLock,
      onReset: reset,
      lockLabel,
      resetLabel,
    }),
    [
      locked,
      dragging,
      onPointerDown,
      onPointerMove,
      endDrag,
      onKeyDown,
      onToggleLock,
      reset,
      lockLabel,
      resetLabel,
    ],
  );

  return { offset, locked, dragging, interaction, rootRef: rootCallback, reset };
}
