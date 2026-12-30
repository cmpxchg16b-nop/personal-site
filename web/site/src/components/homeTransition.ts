// The numbers worth tuning for the home glitch transition. Override them
// through HomeTransitionProvider's `glitch` prop; the logic only reads this
// config.
export type HomeGlitchConfig = {
  /** How long the transition stays on screen before the next page is shown. */
  durationMs: number;
  /** Stripes per megapixel of the viewport: more slices, more stripes. */
  sliceDensity: number;
  /** Stripe thickness range, in px. */
  sliceHeight: [number, number];
  /** Stripe length range, in px. */
  sliceWidth: [number, number];
  /** How far the stripes shift at full strength, in px. */
  displacementPx: number;
  /** Opacity of the faint texture that keeps stripes visible on dark areas. */
  grainOpacity: number;
};

export type HomeGlitchOverrides = Partial<HomeGlitchConfig>;

export const DEFAULT_HOME_GLITCH: HomeGlitchConfig = {
  durationMs: 1500,
  sliceDensity: 750,
  sliceHeight: [1, 3],
  sliceWidth: [24, 244],
  displacementPx: 72,
  grainOpacity: 0.16,
};

// The reference's 800ms transition spends its first 12% ramping the stripes
// in, its last 28% decaying them, and its last 72% revealing the next page.
// Those three lengths are kept as they are; a longer dwell only extends the
// hold between them.
const RAMP_IN_MS = 96;
const DECAY_MS = 224;
const REVEAL_MS = 576;

// The reference starts its flip after 8px of scroll.
export const HOME_SCROLL_TRIGGER_PX = 8;

const usable = (
  value: number | undefined,
  fallback: number,
  min: number,
  max = Number.POSITIVE_INFINITY,
) =>
  typeof value === "number" &&
  Number.isFinite(value) &&
  value >= min &&
  value <= max
    ? value
    : fallback;

// Merges overrides into the defaults and keeps every value usable, so a
// mistyped parameter falls back instead of breaking the transition.
export function resolveHomeGlitchConfig(
  overrides: HomeGlitchOverrides = {},
): HomeGlitchConfig {
  const base = DEFAULT_HOME_GLITCH;
  const pickRange = (
    value: [number, number] | undefined,
    fallback: [number, number],
  ): [number, number] => {
    if (!Array.isArray(value)) return fallback;
    const min = usable(value[0], fallback[0], 0);
    const max = usable(value[1], fallback[1], 0);
    return min <= max ? [min, max] : fallback;
  };

  return {
    durationMs: usable(overrides.durationMs, base.durationMs, 1),
    sliceDensity: usable(overrides.sliceDensity, base.sliceDensity, 0),
    sliceHeight: pickRange(overrides.sliceHeight, base.sliceHeight),
    sliceWidth: pickRange(overrides.sliceWidth, base.sliceWidth),
    displacementPx: usable(overrides.displacementPx, base.displacementPx, 0),
    grainOpacity: usable(overrides.grainOpacity, base.grainOpacity, 0, 1),
  };
}

export type HomeTransitionState = {
  /** 0 is the hero page, 1 is the content page. */
  progress: number;
  heroOpacity: number;
  contentOpacity: number;
  glitchStrength: number;
  /**
   * How far the scroll position has slid to the other page: 0 while the
   * current page still fills the view, 1 once the next page is in place.
   */
  slide: number;
};

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

const smoothstep = (from: number, to: number, value: number) => {
  const t = clamp01((value - from) / (to - from));
  return t * t * (3 - 2 * t);
};

// The page slides into place while it fades in. The travel is centred on the
// half-faded moment, so most of it happens where the eye can follow it, and it
// starts and settles without a jolt.
const easeInOutCubic = (value: number) =>
  value < 0.5
    ? 4 * value * value * value
    : 1 - Math.pow(-2 * value + 2, 3) / 2;

// The transition is a pure function of elapsed time: once started it plays by
// itself, and the reverse transition is the same timeline run backwards.
export function getHomeTransitionState(
  elapsedMs: number,
  config: HomeGlitchConfig = DEFAULT_HOME_GLITCH,
): HomeTransitionState {
  const progress = Number.isFinite(elapsedMs)
    ? clamp01(elapsedMs / config.durationMs)
    : 0;
  const revealStart = 1 - REVEAL_MS / config.durationMs;
  const decayStart = 1 - DECAY_MS / config.durationMs;
  const reveal = smoothstep(revealStart, 1, progress);

  // The slide spans the reveal, and never starts before the transition itself:
  // a dwell shorter than the reveal would otherwise start mid-way.
  const slideStart = Math.max(0, revealStart);
  const slide = easeInOutCubic(
    clamp01((progress - slideStart) / (1 - slideStart)),
  );

  return {
    progress,
    heroOpacity: 1 - reveal,
    contentOpacity: reveal,
    glitchStrength:
      progress <= 0 || progress >= 1
        ? 0
        : smoothstep(0, RAMP_IN_MS / config.durationMs, progress) *
          (1 - smoothstep(decayStart, 1, progress)),
    slide,
  };
}

export type HomeTransitionPhase = "hero" | "forward" | "content" | "backward";

// "forward" and "backward" start the timed transition to the other page;
// "content" and "hero" show that page at once, for jumps that skip the
// transition (anchors, scrollbar drags, a restored scroll position).
export type HomeScrollAction =
  | "none"
  | "forward"
  | "backward"
  | "content"
  | "hero";

// `pageDistance` is the scroll position at which the content page sits where
// the pinned hero is.
export function getHomeScrollAction(
  phase: HomeTransitionPhase,
  scrollY: number,
  pageDistance: number,
): HomeScrollAction {
  if (phase === "forward" || phase === "backward") return "none";
  if (phase === "hero") {
    if (scrollY >= pageDistance - HOME_SCROLL_TRIGGER_PX) return "content";
    return scrollY >= HOME_SCROLL_TRIGGER_PX ? "forward" : "none";
  }
  if (scrollY <= HOME_SCROLL_TRIGGER_PX) return "hero";
  return scrollY <= pageDistance - HOME_SCROLL_TRIGGER_PX
    ? "backward"
    : "none";
}
