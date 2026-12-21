import type { KeyboardEvent, PointerEvent } from "react";

/**
 * What the overlay is positioned against: the viewport ("fixed", the
 * default — a desktop lyric floats over the whole screen), or its
 * containing block ("absolute" — the overlay sits inside a positioned
 * element the developer provides).
 */
export type KaraokePositioning = "fixed" | "absolute";

/** Horizontal alignment of the lines within the viewport or container. */
export type KaraokeAlign = "left" | "center" | "right";

/**
 * How far the overlay has been moved from its default placement, in CSS
 * pixels: the default is the music-player position — horizontally centered
 * (or aligned left / right), a little above the bottom edge.
 */
export interface KaraokeOffset {
  readonly x: number;
  readonly y: number;
}

/**
 * Dragging and locking, as handed to the overlay. The overlay itself is
 * pure; these are the props through which a position hook (or any other
 * owner) drives it. The handlers go on the overlay's root: events on the
 * text — the only part that takes the pointer — bubble to it.
 */
export interface KaraokeInteraction {
  /** Locked: the overlay is click-through and stays where it is. */
  readonly locked: boolean;
  /** A drag is in progress. */
  readonly dragging: boolean;
  readonly onPointerDown: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerMove: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerUp: (event: PointerEvent<HTMLElement>) => void;
  readonly onPointerCancel: (event: PointerEvent<HTMLElement>) => void;
  /** Arrow keys nudge the overlay by 10px (1px with Shift). */
  readonly onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
  readonly onToggleLock: () => void;
  readonly onReset: () => void;
  /** The lock button's accessible name. */
  readonly lockLabel: string;
  /** The reset button's accessible name. */
  readonly resetLabel: string;
}
