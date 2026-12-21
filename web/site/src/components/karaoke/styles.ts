import type { SxProps, Theme } from "@mui/material/styles";
import { keyframes } from "@mui/material/styles";
import { STAGE_LEAVE_SECONDS } from "@/api/karaoke/data";
import type { KaraokeAlign } from "./types";
import type { KaraokePositioning } from "./types";

// Row geometry, in em of the overlay's font size. Every line is laid out
// once, at full size, in the same grid cell; its role only transforms it —
// so a preview being promoted to the current line never reflows anything,
// and the overlay's own width is simply the widest line's.
export const LINE_HEIGHT = 1.35;
export const ROW_GAP = 0.25;
export const NEXT_SCALE = 0.62;
export const NEXT_OPACITY = 0.62;
// How long a line takes to move up from the preview row into the current
// row, in milliseconds.
const ENTER_MS = 280;

// How far from the side edge a left- or right-aligned overlay starts.
const EDGE = { fixed: "4vw", absolute: "4%" } as const;

// Where a line stands is a function of how long it has been in its role
// (`--karaoke-since`), not of what happened to be rendered before: each
// role's animation is started at the phase that time says it should be
// at (a negative delay). A frame taken in the middle of a change of line
// therefore looks the same whether it was reached by playing or by
// seeking, and a line that mounts already half gone is drawn half gone.
const enterCurrent = keyframes({
  from: {
    transform: `translateY(${LINE_HEIGHT + ROW_GAP}em) scale(${NEXT_SCALE})`,
    opacity: NEXT_OPACITY,
  },
  to: { transform: "translateY(0) scale(1)", opacity: 1 },
});
// The replaced line clears the row quickly, so the incoming line never
// has to be read through it.
const leaveCurrent = keyframes({
  "0%": { opacity: 1, transform: "translateY(0)" },
  "45%": { opacity: 0.2, transform: "translateY(-0.35em)" },
  "100%": { opacity: 0, transform: "translateY(-0.7em)" },
});
const appearNext = keyframes({
  from: { opacity: 0 },
  to: { opacity: NEXT_OPACITY },
});

/**
 * The overlay's styles. Colors, sizes and offsets are not here: they come
 * from the component's props as CSS custom properties on the root.
 */
export function karaokeRootSx(
  align: KaraokeAlign,
  positioning: KaraokePositioning,
  maxLines: number,
): SxProps<Theme> {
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
    // Shrink to the widest line; a line too long for the viewport (or the
    // container) wraps between its characters.
    display: "grid",
    justifyItems: align === "left" ? "start" : align === "right" ? "end" : "center",
    alignItems: "start",
    width: "max-content",
    maxWidth:
      positioning === "fixed" ? "calc(100vw - 32px)" : "calc(100% - 32px)",
    // Exactly as tall as its rows.
    height: `calc(var(--karaoke-size) * ${
      maxLines >= 2
        ? LINE_HEIGHT + ROW_GAP + LINE_HEIGHT * NEXT_SCALE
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
    "&:focus-visible": {
      outline: "2px solid rgba(255, 255, 255, 0.75)",
      outlineOffset: 6,
      borderRadius: 4,
    },

    "& [data-karaoke-line]": {
      gridArea: "1 / 1",
      display: "block",
      transformOrigin:
        align === "left" ? "0 0" : align === "right" ? "100% 0" : "50% 0",
      willChange: "transform, opacity",
    },
    "& [data-karaoke-line][data-role='current']": {
      animation: `${enterCurrent} ${ENTER_MS}ms cubic-bezier(0.2, 0.7, 0.2, 1) both`,
      animationDelay: "calc(var(--karaoke-since, 0) * -1s)",
    },
    "& [data-karaoke-line][data-role='next']": {
      transform: `translateY(${LINE_HEIGHT + ROW_GAP}em) scale(${NEXT_SCALE})`,
      opacity: NEXT_OPACITY,
      animation: `${appearNext} 200ms ease both`,
    },
    "& [data-karaoke-line][data-role='previous']": {
      animation: `${leaveCurrent} ${STAGE_LEAVE_SECONDS * 1000}ms linear both`,
      animationDelay: "calc(var(--karaoke-since, 0) * -1s)",
    },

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
    "&[data-interactive='true']:not([data-locked='true']) [data-karaoke-ink]": {
      pointerEvents: "auto",
      cursor: "grab",
      // A touch drag moves the overlay instead of scrolling the page.
      touchAction: "none",
    },
    "&[data-interactive='true'][data-dragging='true'] [data-karaoke-ink]": {
      cursor: "grabbing",
    },

    // The controls (reset, lock) sit on the corner of the current line's
    // text. They are not shown at all until the pointer is over the lyric
    // — or a keyboard user tabs to them, who would otherwise focus
    // something invisible — and a locked overlay takes no pointer at all.
    "& [data-karaoke-controls]": {
      position: "absolute",
      top: "-0.3em",
      right: "-0.3em",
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
    // gradient that is cut at --karaoke-p — a percentage of this
    // character's own width — so the sung color can end anywhere inside
    // the character. The fill layer covers the inner half of the stroke,
    // which is therefore only seen outside the glyph.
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
          "linear-gradient(90deg, var(--karaoke-fill) 0, var(--karaoke-fill) var(--karaoke-p, 0%), var(--karaoke-base) var(--karaoke-p, 0%), var(--karaoke-base) 100%)",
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
        animation: "none",
        transform: "none",
        opacity: 1,
      },
      "& [data-karaoke-line][data-role='next']": { animation: "none" },
      "& [data-karaoke-line][data-role='previous']": {
        animation: "none",
        opacity: 0,
      },
    },
  };
}
