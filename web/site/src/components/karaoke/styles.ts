import type { SxProps, Theme } from "@mui/material/styles";
import type { CSSProperties } from "react";
import { STAGE_LEAVE_SECONDS } from "@/api/karaoke/data";
import type { KaraokeRole } from "@/api/karaoke/data";
import type { KaraokeAlign } from "./types";
import type { KaraokePositioning } from "./types";

// Row geometry, in em of the overlay's font size. In two-line mode a line's
// row comes from its stable lyric-index parity, never from its current role.
export const LINE_HEIGHT = 1.35;
export const ROW_GAP = 0.25;
export const NEXT_SCALE = 0.62;
export const NEXT_OPACITY = 0.62;
// Promotion changes scale/opacity in the same slot, never horizontal or
// vertical placement. The phase freezes on pause and seeks exactly.
export const ENTER_SECONDS = 0.28;

// How far from the side edge a left- or right-aligned overlay starts.
const EDGE = { fixed: "4vw", absolute: "4%" } as const;

function clamp01(value: number): number {
  return value <= 0 ? 0 : value >= 1 ? 1 : value;
}

/** The exact visual phase of a line at its media-time role age. */
export function karaokeLineStyle(
  role: KaraokeRole,
  since: number,
  row: 0 | 1 = 0,
): CSSProperties {
  const age = Number.isFinite(since) ? Math.max(0, since) : 0;
  const rowY = row * (LINE_HEIGHT + ROW_GAP);
  if (role === "next") {
    return {
      transform: `translateY(${rowY}em) scale(${NEXT_SCALE})`,
      opacity: NEXT_OPACITY,
    };
  }
  const phase = clamp01(
    age / (role === "current" ? ENTER_SECONDS : STAGE_LEAVE_SECONDS),
  );
  if (role === "previous") {
    return {
      opacity: (1 - phase) ** 2,
      transform: `translateY(${rowY}em) scale(1)`,
    };
  }
  const eased = 1 - (1 - phase) ** 3;
  return {
    opacity: NEXT_OPACITY + (1 - NEXT_OPACITY) * eased,
    transform: `translateY(${rowY}em) scale(${NEXT_SCALE + (1 - NEXT_SCALE) * eased})`,
  };
}

/**
 * The overlay's styles. Colors, sizes and offsets are not here: they come
 * from the component's props as CSS custom properties on the root.
 */
export function karaokeRootSx(
  align: KaraokeAlign,
  positioning: KaraokePositioning,
  maxLines: number,
): SxProps<Theme> {
  // A bounded, explicit root width supports CSS container-query units for
  // overflow scrolling. Side alignment uses all but its edge safe area.
  const staggered = align === "center" && maxLines >= 2;
  return {
    position: positioning,
    ...(align === "center"
      ? { left: "50%" }
      : align === "left"
        ? { left: EDGE[positioning] }
        : { right: EDGE[positioning] }),
    bottom: "var(--karaoke-bottom)",
    // The default placement, plus however far the user has dragged it.
    transform:
      "translate(calc(var(--karaoke-anchor-x, 0%) + var(--karaoke-x, 0px)), var(--karaoke-y, 0px))",
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr)",
    justifyItems: align === "left" ? "start" : align === "right" ? "end" : "center",
    alignItems: "start",
    width:
      align === "center"
        ? positioning === "fixed"
          ? "88vw"
          : "88%"
        : positioning === "fixed"
          ? "calc(96vw - 16px)"
          : "calc(96% - 16px)",
    maxWidth:
      align === "center"
        ? positioning === "fixed"
          ? "calc(100vw - 32px)"
          : "calc(100% - 32px)"
        : positioning === "fixed"
          ? "calc(96vw - 16px)"
          : "calc(96% - 16px)",
    // Exactly as tall as its rows.
    height: `calc(var(--karaoke-size) * ${
      maxLines >= 2
        ? LINE_HEIGHT * 2 + ROW_GAP
        : LINE_HEIGHT
    })`,
    fontSize: "var(--karaoke-size)",
    lineHeight: LINE_HEIGHT,
    fontWeight: 700,
    letterSpacing: "0.04em",
    textAlign: "var(--karaoke-align)",
    // Nothing but the text itself takes the pointer: the box around it is
    // transparent in every sense, and clicks pass through to the page.
    pointerEvents: "none",
    userSelect: "none",
    contain: "layout style",
    containerType: "inline-size",
    "&:focus-visible": {
      outline: "2px solid rgba(255, 255, 255, 0.75)",
      outlineOffset: 6,
      borderRadius: 4,
    },

    "& [data-karaoke-line]": {
      gridArea: "1 / 1",
      display: "block",
      boxSizing: "border-box",
      width: "max-content",
      minWidth: 0,
      maxWidth: "100%",
      paddingInline: "var(--karaoke-stroke-width)",
      overflow: "hidden",
      whiteSpace: "nowrap",
      transformOrigin:
        align === "left" ? "0 0" : align === "right" ? "100% 0" : "50% 0",
      willChange: "transform, opacity",
    },
    "& [data-karaoke-line][data-role='current']": {
      zIndex: 1,
    },
    "& [data-karaoke-line][data-role='previous']": {
      pointerEvents: "none",
    },
    ...(staggered
      ? {
          "& [data-karaoke-line][data-karaoke-row='0']": {
            justifySelf: "start",
            textAlign: "left",
            transformOrigin: "0 0",
          },
          "& [data-karaoke-line][data-karaoke-row='1']": {
            justifySelf: "end",
            textAlign: "left",
            transformOrigin: "100% 0",
          },
        }
      : {}),

    // The line's text for assistive technology: present, not visible.
    "& [data-karaoke-sr]": {
      position: "absolute",
      width: 1,
      height: 1,
      p: 0,
      m: -1,
      overflow: "hidden",
      clipPath: "inset(50%)",
      whiteSpace: "nowrap",
      border: 0,
    },

    // The text: the one part of the overlay that is solid to the pointer,
    // and only while the position can be changed. Unlocked it is the drag
    // handle; locked it is as transparent as the rest.
    "& [data-karaoke-ink]": {
      position: "relative",
      display: "inline-block",
    },
    // Scroll only actual overflow. 100% is the text width and 100cqw the
    // bounded root width; short lines clamp to zero instead of moving right.
    "& [data-karaoke-text]": {
      display: "inline-block",
      whiteSpace: "nowrap",
      textAlign: "left",
      transform:
        "translateX(min(0px, calc((100cqw - 100% - 2 * var(--karaoke-stroke-width)) * var(--karaoke-scroll, 0))))",
      willChange: "transform",
    },
    "&[data-interactive='true']:not([data-locked='true']) [data-role='current'] [data-karaoke-ink]": {
      pointerEvents: "auto",
      cursor: "grab",
      // A touch drag moves the overlay instead of scrolling the page.
      touchAction: "none",
    },
    "&[data-interactive='true'][data-dragging='true'] [data-role='current'] [data-karaoke-ink]": {
      cursor: "grabbing",
    },

    // The controls (reset, lock) sit on the overlay's corner and keep their
    // DOM identity across lines. They are hidden until the pointer is over it
    // — or a keyboard user tabs to them, who would otherwise focus
    // something invisible — and a locked overlay takes no pointer at all.
    "& [data-karaoke-controls]": {
      position: "absolute",
      top: 0,
      right: 0,
      transform: "translate(35%, -35%)",
      zIndex: 2,
      display: "inline-flex",
      gap: "2px",
      opacity: 0,
      pointerEvents: "none",
      transition: "opacity 140ms ease",
    },
    "&:hover [data-karaoke-controls], &:focus-within [data-karaoke-controls]": {
      opacity: 1,
    },
    "&:hover [data-karaoke-control], [data-karaoke-control]:focus-visible": {
      pointerEvents: "auto",
    },
    "& [data-karaoke-control]": {
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      width: 26,
      height: 26,
      p: 0,
      border: 0,
      borderRadius: "50%",
      color: "#fff",
      backgroundColor: "rgba(0, 0, 0, 0.45)",
      cursor: "pointer",
      "&:hover": { backgroundColor: "rgba(0, 0, 0, 0.65)" },
      "& svg": { width: 16, height: 16 },
    },

    // One character, in two layers. The element itself is the outline
    // layer: the glyph with a transparent fill under a centered stroke.
    // The ::after layer sits on top with the same glyph, filled with a
    // gradient centered on --karaoke-p — a percentage of this character's
    // own width. A narrow feather avoids a one-pixel hard edge; it is zero
    // for empty/full characters so neither endpoint leaks the other color.
    // The fill layer covers the inner half of the stroke, which is therefore
    // only seen outside the glyph.
    //
    // The outline needs two precautions. A text stroke is painted over
    // the fill by default, so on bold text a few pixels of it hide the
    // fill completely: `paint-order` draws the stroke first. And the
    // stroke property inherits, so the fill layer carries none of its own
    // — otherwise it would paint its stroke over the very fill it is
    // there to draw.
    "& [data-karaoke-ch]": {
      position: "relative",
      display: "inline-block",
      whiteSpace: "pre",
      color: "transparent",
      WebkitTextFillColor: "transparent",
      WebkitTextStroke: "var(--karaoke-stroke-width) var(--karaoke-stroke)",
      paintOrder: "stroke fill",
      "&::after": {
        content: "attr(data-text)",
        position: "absolute",
        inset: 0,
        backgroundImage:
          "linear-gradient(90deg, var(--karaoke-fill) 0%, var(--karaoke-fill) clamp(0%, calc(var(--karaoke-p, 0%) - var(--karaoke-feather, 0px)), 100%), var(--karaoke-base) clamp(0%, calc(var(--karaoke-p, 0%) + var(--karaoke-feather, 0px)), 100%), var(--karaoke-base) 100%)",
        WebkitBackgroundClip: "text",
        backgroundClip: "text",
        color: "transparent",
        WebkitTextFillColor: "transparent",
        WebkitTextStroke: "0 transparent",
      },
    },

    // The start cue: three dots left of the text. Each keeps its space
    // when it is gone, so the text never shifts.
    "& [data-karaoke-cue]": {
      display: "inline-block",
      whiteSpace: "pre",
    },
    "& [data-karaoke-dot]": {
      position: "relative",
      display: "inline-block",
      width: "0.36em",
      height: "0.36em",
      margin: "0 0.2em",
      // Centers the dots on the ideographs' vertical middle.
      verticalAlign: "0.2em",
      borderRadius: "50%",
      boxShadow: "inset 0 0 0 var(--karaoke-stroke-width) var(--karaoke-cue)",
      opacity: "var(--karaoke-o, 0)",
      "&::before": {
        content: '""',
        position: "absolute",
        inset: 0,
        borderRadius: "50%",
        backgroundColor: "var(--karaoke-cue)",
        opacity: "var(--karaoke-f, 1)",
      },
    },

    // Without motion, lines change place at once and a replaced line is
    // simply not drawn. The coloring itself is the content, not motion.
    "@media (prefers-reduced-motion: reduce)": {
      "& [data-karaoke-line][data-role='current']": {
        opacity: "1 !important",
      },
      "& [data-karaoke-line][data-role='current'][data-karaoke-row='0']": {
        transform: "translateY(0) scale(1) !important",
      },
      "& [data-karaoke-line][data-role='current'][data-karaoke-row='1']": {
        transform: `translateY(${LINE_HEIGHT + ROW_GAP}em) scale(1) !important`,
      },
      "& [data-karaoke-line][data-role='previous']": {
        opacity: "0 !important",
      },
      // The countdown remains informative without a breathing motion.
      "& [data-karaoke-dot]::before": {
        opacity: 1,
      },
    },
  };
}
