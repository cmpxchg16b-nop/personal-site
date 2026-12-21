"use client";

// KaraokeLyrics — the desktop-player lyric overlay: one or two lines
// floating at the bottom of the viewport, their characters filling with
// color as the song advances.
//
// This component is controlled and pure. It is a function of two plain
// values — the lyric `lines` and the media `time` — plus how it should
// look and where it should stand: no store, no clock, no network, no
// audio, no state, no effects, no animation frames. Render it at any time
// and it draws exactly that moment of the song, which is what makes it
// testable and what lets the page (or a test) decide precisely what time
// is shown. How the lines are produced, how time advances and how the
// position changes are the caller's business; KaraokeLyricsPlayer connects
// a live KaraokeSource and the drag / lock behaviour to it.
//
// What depends on time is derived during render:
//   - which lines are on stage (the current line, its previews, and the
//     line it has just replaced) — karaokeStage();
//   - how far each character is filled — lineProgress();
//   - what the start cue's dots look like — cueDotStates().
// Fill reaches the DOM as one CSS custom property per character; line motion
// is transform/opacity sampled from `since`. React still reconciles the stage
// each frame, but playback progress does not alter the text layout geometry.
//
// Apart from the text, the overlay is transparent: the box has no
// background and takes no pointer, so the page underneath stays clickable.
// The text itself is the drag handle while the position is unlocked; the
// controls on its corner appear only while the pointer is over the lyric.

import type { CSSProperties } from "react";
import { Box, type SxProps, type Theme } from "@mui/material";
import {
  CUE_BLINK_PERIOD,
  karaokeStage,
  type KaraokeLine as KaraokeLineModel,
} from "@/api/karaoke/data";
import KaraokeLine from "./KaraokeLine";
import { karaokeRootSx } from "./styles";
import type {
  KaraokeAlign,
  KaraokeInteraction,
  KaraokeOffset,
  KaraokePositioning,
} from "./types";

export interface KaraokeLyricsProps {
  /** The lyric lines, sorted by (activateAt, start), as the store keeps them. */
  lines: readonly KaraokeLineModel[];
  /** The media time to draw, in seconds. */
  time: number;
  /** Whether the song is on (playing or paused). When false nothing is drawn. */
  active?: boolean;
  /** Current-only (1) or current plus one preview (2); larger values are capped. */
  maxLines?: number;
  /** Font size of the current line; previews are drawn at 62% of it. */
  fontSize?: number | string;
  /** The color of text not sung yet. */
  baseColor?: string;
  /** The color text fills with as it is sung. */
  fillColor?: string;
  /** Half-width of the active character's color transition, in CSS pixels. */
  fillSoftness?: number;
  /** The outline color, for legibility over any wallpaper. */
  strokeColor?: string;
  /** The outline width in pixels. */
  strokeWidth?: number;
  /** The color of the start cue's dots; defaults to the fill color. */
  cueColor?: string;
  /** The distance from the bottom edge; defaults to 7vh (fixed) or 7% (absolute). */
  bottom?: number | string;
  /** Horizontal alignment of the lines within the viewport or container. */
  align?: KaraokeAlign;
  /**
   * What the overlay is positioned against: the viewport ("fixed", the
   * default) or its containing block ("absolute").
   */
  positioning?: KaraokePositioning;
  /** How far the overlay has been moved from its default placement, in pixels. */
  offset?: KaraokeOffset;
  /** Dragging and locking; without it the overlay is display-only. */
  interaction?: KaraokeInteraction;
  /** A ref to the overlay's root element (useKaraokePosition needs it). */
  rootRef?: (node: HTMLElement | null) => void;
  /** Seconds one solid-hollow breath of the cue's last dot takes. */
  cueBlinkPeriod?: number;
  /** The overlay's accessible name. */
  label?: string;
  className?: string;
  /** Extra styles for the overlay's root, on top of the defaults. */
  sx?: SxProps<Theme>;
}

// Material Design's padlock and replay glyphs, drawn with currentColor.
const LOCKED_ICON =
  "M17 9h-1V7a4 4 0 0 0-8 0v2H7a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-8a2 2 0 0 0-2-2zm-7-2a2 2 0 0 1 4 0v2h-4V7z";
const UNLOCKED_ICON =
  "M18 8a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V10a2 2 0 0 1 2-2h9V6a3 3 0 0 0-3-3 3 3 0 0 0-2.82 2H7.1A5 5 0 0 1 12 1a5 5 0 0 1 5 5v2h1z";
const RESET_ICON =
  "M12 5V1L7 6l5 5V7a5 5 0 1 1-5 5H5a7 7 0 1 0 7-7z";

function Controls({ interaction }: { readonly interaction: KaraokeInteraction }) {
  return (
    <span data-karaoke-controls="">
      <button
        type="button"
        data-karaoke-control=""
        data-control="reset"
        aria-label={interaction.resetLabel}
        onClick={interaction.onReset}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path fill="currentColor" d={RESET_ICON} />
        </svg>
      </button>
      <button
        type="button"
        data-karaoke-control=""
        data-control="lock"
        aria-label={interaction.lockLabel}
        aria-pressed={interaction.locked}
        onClick={interaction.onToggleLock}
      >
        <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
          <path
            fill="currentColor"
            d={interaction.locked ? LOCKED_ICON : UNLOCKED_ICON}
          />
        </svg>
      </button>
    </span>
  );
}

export default function KaraokeLyrics({
  lines,
  time,
  active = true,
  maxLines = 2,
  fontSize = "clamp(26px, 4vw, 48px)",
  baseColor = "#ffffff",
  fillColor = "#ffd54a",
  fillSoftness = 1.25,
  strokeColor = "#101010",
  strokeWidth = 3,
  cueColor,
  bottom,
  align = "center",
  positioning = "fixed",
  offset,
  interaction,
  rootRef,
  cueBlinkPeriod = CUE_BLINK_PERIOD,
  label = "Lyrics",
  className,
  sx,
}: KaraokeLyricsProps) {
  const lineCount = Number.isFinite(maxLines)
    ? Math.min(2, Math.trunc(maxLines))
    : 2;
  const stage = active ? karaokeStage(lines, time, lineCount) : [];
  if (stage.length === 0) return null;
  const current = stage.find((entry) => entry.role === "current");
  const staggered = align === "center" && lineCount >= 2;
  const rowById = new Map(lines.map((line, index) => [line.id, (index % 2) as 0 | 1]));
  // The incoming current line already occupies the opposite stable row. Hold
  // the following preview until the previous line has left that row instead
  // of painting two different lines over one another during the handoff.
  const visibleStage = stage.some((entry) => entry.role === "previous")
    ? stage.filter((entry) => entry.role !== "next")
    : stage;
  const softness = Number.isFinite(fillSoftness) ? Math.max(0, fillSoftness) : 1.25;

  const placement = bottom ?? (positioning === "fixed" ? "7vh" : "7%");
  const variables = {
    "--karaoke-size": typeof fontSize === "number" ? `${fontSize}px` : fontSize,
    "--karaoke-base": baseColor,
    "--karaoke-fill": fillColor,
    "--karaoke-fill-softness": `${softness}px`,
    "--karaoke-stroke": strokeColor,
    "--karaoke-stroke-width": `${strokeWidth}px`,
    "--karaoke-cue": cueColor ?? fillColor,
    "--karaoke-bottom": typeof placement === "number" ? `${placement}px` : placement,
    "--karaoke-align": align,
    "--karaoke-anchor-x": align === "center" ? "-50%" : "0%",
    "--karaoke-x": `${offset?.x ?? 0}px`,
    "--karaoke-y": `${offset?.y ?? 0}px`,
  } as CSSProperties;

  return (
    <Box
      ref={rootRef}
      className={className}
      role="group"
      aria-label={label}
      data-karaoke=""
      data-status={active ? "on" : "off"}
      data-positioning={positioning}
      data-interactive={interaction === undefined ? "false" : "true"}
      data-locked={interaction === undefined ? undefined : String(interaction.locked)}
      data-dragging={interaction?.dragging === true ? "true" : undefined}
      // An unlocked overlay can be nudged with the arrow keys; a locked one
      // is not in the tab order (its buttons still are, to unlock it).
      tabIndex={interaction !== undefined && !interaction.locked ? 0 : undefined}
      onPointerDown={interaction?.onPointerDown}
      onPointerMove={interaction?.onPointerMove}
      onPointerUp={interaction?.onPointerUp}
      onPointerCancel={interaction?.onPointerCancel}
      onKeyDown={interaction?.onKeyDown}
      style={variables}
      sx={[
        karaokeRootSx(align, positioning, lineCount),
        ...(Array.isArray(sx) ? sx : [sx]),
      ]}
    >
      <span data-karaoke-sr="" aria-live="polite" aria-atomic="true">
        {current?.line.text ?? ""}
      </span>
      {visibleStage.map((entry) => (
        <KaraokeLine
          key={entry.line.id}
          line={entry.line}
          role={entry.role}
          time={time}
          since={entry.since}
          row={
            staggered
              ? (rowById.get(entry.line.id) ?? 0)
              : entry.role === "next"
                ? 1
                : 0
          }
          blinkPeriod={cueBlinkPeriod}
        />
      ))}
      {interaction !== undefined && (
        <Controls key="controls" interaction={interaction} />
      )}
    </Box>
  );
}
