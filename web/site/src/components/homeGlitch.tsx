"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from "react";
import GlobalStyles from "@mui/material/GlobalStyles";
import { HOME_GLITCH_TARGET_CLASS } from "./homeGlitchTarget";
import type { HomeGlitchConfig } from "./homeTransition";
import { useHomeTransition } from "./homeTransitionProvider";

// ---------------------------------------------------------------------------
// HomeGlitch — the horizontal slice displacement the home transition plays
// while it flips from the hero page to the content page.
//
// Three SVG filters (one per displacement map) cut real slices out of the
// element they are applied to and shift them sideways; a faint grain layer
// keeps the slices readable on dark areas; a CSS keyframes animation hops
// between the three filters so the pattern keeps changing.
//
// The effect is independent of what it glitches and of where that lives. It
// renders its filter definitions once, its animation is a global rule keyed on
// a CSS variable on the document element, and every element tagged with
// HOME_GLITCH_TARGET_CLASS is a target. It follows the transition state from
// HomeTransitionProvider, so nothing has to be rendered inside a particular
// element to be glitched: the page backdrop is one ordinary target and never
// gets a second copy for the effect.
// ---------------------------------------------------------------------------

// White shifts a slice right, black left, and the grays half as far; neutral
// gray leaves the source where it is.
const MAP_SHADES = ["#000000", "#ffffff", "#404040", "#c0c0c0"];
const MAP_NEUTRAL = "#808080";
const MAP_COUNT = 3;
// The reference changes its stripe pattern 36 times per transition. The three
// maps take turns, so one round of the three lasts a twelfth of the dwell.
const PATTERNS_PER_TRANSITION = 36;

// Carried by the document element: the name of the active keyframes animation,
// or "none" while the effect is off.
const ANIMATION_PROPERTY = "--home-glitch-animation";
const ANIMATION_NAME = "home-scroll-displace";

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

function HomeGlitchFilters({
  maps,
  grainOpacity,
  svgRef,
}: {
  maps: string[];
  grainOpacity: number;
  svgRef: RefObject<SVGSVGElement | null>;
}) {
  // The maps only exist in the browser, once the viewport has been measured.
  if (maps.length === 0) return null;

  return (
    <svg
      ref={svgRef}
      aria-hidden
      width="0"
      height="0"
      style={{ position: "absolute" }}
    >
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
          <feBlend in="displaced" in2="grain" mode="screen" result="glitched" />
          {/* The displaced image is transparent wherever a shift samples past
              the element's edge. The un-displaced source underneath fills
              those gaps with the element's own picture, so the edges show the
              scene itself instead of the page behind it. */}
          <feMerge>
            <feMergeNode in="SourceGraphic" />
            <feMergeNode in="glitched" />
          </feMerge>
        </filter>
      ))}
    </svg>
  );
}

/** Global styles of the effect: the target animation and its keyframes. */
function homeGlitchStyles(durationMs: number) {
  return {
    ":root": { [ANIMATION_PROPERTY]: "none" },
    [`.${HOME_GLITCH_TARGET_CLASS}`]: {
      animationName: `var(${ANIMATION_PROPERTY})`,
      animationDuration: `${(durationMs * MAP_COUNT) / PATTERNS_PER_TRANSITION}ms`,
      animationTimingFunction: "steps(1, end)",
      animationIterationCount: "infinite",
    },
    [`@keyframes ${ANIMATION_NAME}`]: {
      "0%, 100%": { filter: "url(#home-glitch-0)" },
      [`${(100 / MAP_COUNT).toFixed(2)}%`]: { filter: "url(#home-glitch-1)" },
      [`${(200 / MAP_COUNT).toFixed(2)}%`]: { filter: "url(#home-glitch-2)" },
    },
  };
}

export default function HomeGlitch() {
  const { config, store } = useHomeTransition();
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

  const svgRef = useRef<SVGSVGElement>(null);

  // Follow the transition: the animation variable on the document element
  // switches the keyframes on, the scale of the filters sets the strength.
  useEffect(() => {
    const setStrength = (strength: number) => {
      document.documentElement.style.setProperty(
        ANIMATION_PROPERTY,
        strength > 0 ? ANIMATION_NAME : "none",
      );
      svgRef.current
        ?.querySelectorAll("[data-home-displacement]")
        .forEach((node) => {
          node.setAttribute("scale", String(displacementPx * strength));
        });
    };
    setStrength(store.getState().glitchStrength);
    const unsubscribe = store.subscribe((state) =>
      setStrength(state.glitchStrength),
    );
    return () => {
      unsubscribe();
      // Leave nothing behind on the document element (navigating away).
      document.documentElement.style.removeProperty(ANIMATION_PROPERTY);
    };
  }, [store, displacementPx]);

  return (
    <>
      <GlobalStyles styles={homeGlitchStyles(durationMs)} />
      <HomeGlitchFilters
        maps={maps}
        grainOpacity={grainOpacity}
        svgRef={svgRef}
      />
    </>
  );
}
