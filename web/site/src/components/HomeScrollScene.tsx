"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Box } from "@mui/material";
import useMediaQuery from "@mui/material/useMediaQuery";
import {
  getHomeScrollAction,
  getHomeTransitionState,
  resolveHomeGlitchConfig,
  type HomeGlitchConfig,
  type HomeGlitchOverrides,
  type HomeTransitionPhase,
  type HomeTransitionState,
} from "./homeTransition";

// White shifts a slice right, black left, and the grays half as far; neutral
// gray leaves the source where it is.
const MAP_SHADES = ["#000000", "#ffffff", "#404040", "#c0c0c0"];
const MAP_NEUTRAL = "#808080";
const MAP_COUNT = 3;
// The reference changes its stripe pattern 36 times per transition. The three
// maps take turns, so one round of the three lasts a twelfth of the dwell.
const PATTERNS_PER_TRANSITION = 36;
// The reference refuses exactly these keys while its flip is running.
const SCROLL_KEYS = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

function mapRandom(seed: number) {
  let value = seed;
  return () => {
    value = (value + 0x6d2b79f5) | 0;
    let next = value;
    next = Math.imul(next ^ (next >>> 15), next | 1);
    next ^= next + Math.imul(next ^ (next >>> 7), next | 61);
    return ((next ^ (next >>> 14)) >>> 0) / 4294967296;
  };
}

// Three deterministic displacement maps for a viewport of `width` × `height`
// px. Each rectangle is a real slice of the source image, placed and sized in
// px. The same size always gives the same maps, and they are built once per
// size, never in the scroll handler or the animation loop.
function buildGlitchMaps(
  width: number,
  height: number,
  { sliceDensity, sliceHeight, sliceWidth }: HomeGlitchConfig,
) {
  const count = Math.round((sliceDensity * width * height) / 1e6);

  return Array.from({ length: MAP_COUNT }, (_, map) => {
    const random = mapRandom(map);
    // One path per shade keeps the SVG small however many slices it holds.
    const paths = MAP_SHADES.map(() => "");
    for (let index = 0; index < count; index++) {
      const x = Math.round(random() * width);
      const y = Math.round(random() * height);
      const sliceWidthPx = Math.round(
        sliceWidth[0] + random() * (sliceWidth[1] - sliceWidth[0]),
      );
      const sliceHeightPx = Math.round(
        sliceHeight[0] + random() * (sliceHeight[1] - sliceHeight[0]),
      );
      const shade = Math.floor(random() * MAP_SHADES.length);
      paths[shade] += `M${x} ${y}h${sliceWidthPx}v${sliceHeightPx}h${-sliceWidthPx}z`;
    }
    const slices = paths
      .map((d, shade) => `<path fill="${MAP_SHADES[shade]}" d="${d}"/>`)
      .join("");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}"><rect width="${width}" height="${height}" fill="${MAP_NEUTRAL}"/>${slices}</svg>`;
    return `data:image/svg+xml,${encodeURIComponent(svg)}`;
  });
}

function GlitchFilters({
  maps,
  grainOpacity,
}: {
  maps: string[];
  grainOpacity: number;
}) {
  // The maps only exist in the browser, once the viewport has been measured.
  if (maps.length === 0) return null;

  return (
    <svg aria-hidden width="0" height="0" style={{ position: "absolute" }}>
      {maps.map((href, index) => (
        <filter
          id={`home-glitch-${index}`}
          key={index}
          // Leave 5% around the element so shifted pixels are not cut off.
          x="-5%"
          y="-5%"
          width="110%"
          height="110%"
          colorInterpolationFilters="sRGB"
        >
          <feImage
            href={href}
            x="0"
            y="0"
            width="100%"
            height="100%"
            preserveAspectRatio="none"
            result="slices"
          />
          <feColorMatrix
            in="slices"
            result="displacementSlices"
            values="1 0 0 0 0  0 0 0 0 0.5  0 0 0 0 0  0 0 0 0 1"
          />
          <feDisplacementMap
            data-home-displacement
            in="SourceGraphic"
            in2="displacementSlices"
            scale="0"
            xChannelSelector="R"
            yChannelSelector="G"
            result="displaced"
          />
          <feColorMatrix
            in="slices"
            result="grainColor"
            values="0 0 0 0 0.5  0 0 0 0 0.5  0 0 0 0 0.5  1 0 0 0 0"
          />
          <feComponentTransfer in="grainColor" result="grain">
            <feFuncA
              type="linear"
              slope={2 * grainOpacity}
              intercept={-grainOpacity}
            />
          </feComponentTransfer>
          <feBlend in="displaced" in2="grain" mode="screen" />
        </filter>
      ))}
    </svg>
  );
}

// HomeScrollScene turns the Hero → content boundary into a virtual page flip.
// A slight scroll starts it; from there it runs on its own timer and lands on
// the content page, and scrolling back up to the content's start flips back.
// Jumps that skip the boundary (anchors, scrollbar drags) show the target page
// at once.
export default function HomeScrollScene({
  background,
  hero,
  children,
  glitch,
}: {
  background: React.ReactNode;
  hero: React.ReactNode;
  children: React.ReactNode;
  /** Tuning of the transition; see DEFAULT_HOME_GLITCH. */
  glitch?: HomeGlitchOverrides;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const heroRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  // The caller may pass an inline object, so key the memo on its value: the
  // displacement maps are rebuilt only when a parameter really changes.
  const overridesKey = JSON.stringify(glitch ?? {});
  const config = useMemo(
    () => resolveHomeGlitchConfig(JSON.parse(overridesKey) as HomeGlitchOverrides),
    [overridesKey],
  );
  const { durationMs, displacementPx, grainOpacity } = config;

  // The maps are drawn at the viewport's real size, so slice sizes are in px.
  const [mapSize, setMapSize] = useState<[number, number] | null>(null);
  useEffect(() => {
    let frame: number | null = null;
    const measure = () => {
      frame = null;
      const width = window.innerWidth;
      const height = window.innerHeight;
      setMapSize((current) =>
        current && current[0] === width && current[1] === height
          ? current
          : [width, height],
      );
    };
    const schedule = () => {
      if (frame === null) frame = window.requestAnimationFrame(measure);
    };
    measure();
    window.addEventListener("resize", schedule);
    return () => {
      window.removeEventListener("resize", schedule);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, []);
  const maps = useMemo(
    () => (mapSize ? buildGlitchMaps(mapSize[0], mapSize[1], config) : []),
    [mapSize, config],
  );

  useEffect(() => {
    const root = rootRef.current;
    const heroBox = heroRef.current;
    const contentBox = contentRef.current;
    if (!root || !heroBox || !contentBox) return;

    const show = (state: HomeTransitionState) => {
      root.style.setProperty(
        "--home-hero-opacity",
        String(state.heroOpacity),
      );
      root.style.setProperty(
        "--home-content-opacity",
        String(state.contentOpacity),
      );
      root.style.setProperty(
        "--home-hero-visibility",
        state.progress === 1 ? "hidden" : "visible",
      );
      root.style.setProperty(
        "--home-glitch-animation",
        state.glitchStrength > 0 ? "home-scroll-displace" : "none",
      );
      root
        .querySelectorAll("[data-home-displacement]")
        .forEach((displacement) => {
          displacement.setAttribute(
            "scale",
            String(displacementPx * state.glitchStrength),
          );
        });
    };

    if (reducedMotion) {
      show({ progress: 0, heroOpacity: 1, contentOpacity: 1, glitchStrength: 0 });
      return;
    }

    // The scroll position belongs to the user and to the flip alone: content
    // that loads or resizes must not move the page through scroll anchoring.
    root.style.overflowAnchor = "none";

    let flipFrame: number | null = null;
    let scrollFrame: number | null = null;
    let phase: HomeTransitionPhase = "hero";
    let startedAt = 0;
    let pageDistance = 0;
    let lockedY = 0;

    // Scroll position at which the content page sits where the pinned hero is.
    const measure = () => {
      const contentTop =
        contentBox.getBoundingClientRect().top + window.scrollY;
      const stickyTop =
        parseFloat(window.getComputedStyle(heroBox).top) || 0;
      pageDistance = Math.max(0, contentTop - stickyTop);
    };

    // While the flip plays it owns the scroll position: wheel, touch and
    // keyboard scrolling are refused, and anything else that moves the page is
    // snapped back. The listeners exist only for the duration of the flip.
    const blockScroll = (event: Event) => {
      if (!event.cancelable) return;
      if (event instanceof KeyboardEvent) {
        if (event.ctrlKey || event.metaKey || !SCROLL_KEYS.has(event.key)) {
          return;
        }
        const target = event.target;
        if (
          target instanceof Element &&
          target.closest(
            'input, select, textarea, button, [contenteditable="true"]',
          )
        ) {
          return;
        }
      }
      event.preventDefault();
    };
    const lock = () => {
      window.addEventListener("wheel", blockScroll, {
        capture: true,
        passive: false,
      });
      window.addEventListener("touchmove", blockScroll, {
        capture: true,
        passive: false,
      });
      window.addEventListener("keydown", blockScroll, { capture: true });
    };
    const unlock = () => {
      window.removeEventListener("wheel", blockScroll, { capture: true });
      window.removeEventListener("touchmove", blockScroll, { capture: true });
      window.removeEventListener("keydown", blockScroll, { capture: true });
    };

    const finish = () => {
      unlock();
      if (phase === "forward") {
        phase = "content";
        measure();
        window.scrollTo(0, pageDistance);
        show(getHomeTransitionState(durationMs));
      } else {
        phase = "hero";
        window.scrollTo(0, 0);
        show(getHomeTransitionState(0));
      }
    };

    const step = (now: number) => {
      flipFrame = null;
      const elapsed = Math.max(0, now - startedAt);
      show(
        getHomeTransitionState(
          phase === "forward" ? elapsed : durationMs - elapsed,
        ),
      );
      if (elapsed >= durationMs) finish();
      else flipFrame = window.requestAnimationFrame(step);
    };

    const start = (direction: "forward" | "backward") => {
      phase = direction;
      measure();
      // Forward: the content is still invisible, so it can be put in place
      // right away. Backward: the content stays where the user left it.
      lockedY = direction === "forward" ? pageDistance : window.scrollY;
      if (direction === "forward") window.scrollTo(0, lockedY);
      lock();
      startedAt = performance.now();
      flipFrame = window.requestAnimationFrame(step);
    };

    const onScroll = () => {
      scrollFrame = null;
      if (phase === "forward" || phase === "backward") {
        if (Math.abs(window.scrollY - lockedY) > 1) window.scrollTo(0, lockedY);
        return;
      }
      const action = getHomeScrollAction(
        phase,
        window.scrollY,
        pageDistance,
      );
      if (action === "forward" || action === "backward") {
        start(action);
      } else if (action === "content") {
        phase = "content";
        show(getHomeTransitionState(durationMs));
      } else if (action === "hero") {
        phase = "hero";
        show(getHomeTransitionState(0));
      }
    };
    const schedule = () => {
      if (scrollFrame === null) {
        scrollFrame = window.requestAnimationFrame(onScroll);
      }
    };
    // An anchor jump during a flip goes straight to the content page.
    const onHashChange = () => {
      if (phase !== "forward" && phase !== "backward") return;
      unlock();
      if (flipFrame !== null) window.cancelAnimationFrame(flipFrame);
      flipFrame = null;
      phase = "content";
      show(getHomeTransitionState(durationMs));
    };
    const onResize = () => {
      measure();
      if (phase === "forward" || phase === "backward") {
        window.scrollTo(0, lockedY);
      }
    };

    measure();
    if (
      getHomeScrollAction("hero", window.scrollY, pageDistance) === "content"
    ) {
      phase = "content";
      show(getHomeTransitionState(durationMs));
    } else {
      show(getHomeTransitionState(0));
      if (window.scrollY > 0) window.scrollTo(0, 0);
    }
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", onResize);
    window.addEventListener("hashchange", onHashChange);
    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("hashchange", onHashChange);
      unlock();
      root.style.overflowAnchor = "";
      if (flipFrame !== null) window.cancelAnimationFrame(flipFrame);
      if (scrollFrame !== null) window.cancelAnimationFrame(scrollFrame);
    };
  }, [reducedMotion, durationMs, displacementPx]);

  return (
    <Box
      ref={rootRef}
      sx={{
        "--home-hero-opacity": 1,
        "--home-content-opacity": 0,
        "--home-hero-visibility": "visible",
        "--home-glitch-animation": "none",
        "& .home-glitch-target": {
          animationName: "var(--home-glitch-animation)",
          animationDuration: `${(durationMs * MAP_COUNT) / PATTERNS_PER_TRANSITION}ms`,
          animationTimingFunction: "steps(1, end)",
          animationIterationCount: "infinite",
        },
        "@keyframes home-scroll-displace": {
          "0%, 100%": { filter: "url(#home-glitch-0)" },
          [`${(100 / MAP_COUNT).toFixed(2)}%`]: {
            filter: "url(#home-glitch-1)",
          },
          [`${(200 / MAP_COUNT).toFixed(2)}%`]: {
            filter: "url(#home-glitch-2)",
          },
        },
      }}
    >
      <GlitchFilters maps={maps} grainOpacity={grainOpacity} />
      {background}

      <Box
        ref={heroRef}
        className="home-glitch-target"
        sx={{
          // Keep the whole Hero below the 49px app bar and main's top gutter
          // while the next virtual page enters over it.
          position: reducedMotion ? "relative" : "sticky",
          top: { xs: "65px", sm: "73px" },
          zIndex: 0,
          opacity: "var(--home-hero-opacity)",
          visibility: "var(--home-hero-visibility)",
          willChange: reducedMotion ? "auto" : "opacity",
        }}
      >
        {hero}
      </Box>

      <Box
        ref={contentRef}
        sx={{
          position: "relative",
          zIndex: 1,
          opacity: "var(--home-content-opacity)",
          willChange: reducedMotion ? "auto" : "opacity",
        }}
      >
        {children}
      </Box>
    </Box>
  );
}
