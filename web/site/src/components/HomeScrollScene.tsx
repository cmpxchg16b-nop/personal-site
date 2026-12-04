"use client";

import { useEffect, useRef } from "react";
import { Box } from "@mui/material";
import useMediaQuery from "@mui/material/useMediaQuery";
import { getHomeScrollState } from "./homeScroll";

const GLITCH_FRAGMENTS = [
  { text: "0x0010  0x7F  0xAI", left: "4%", top: "12%" },
  { text: "const future = await explore();", left: "48%", top: "9%" },
  { text: "render(<Home />)", left: "73%", top: "19%" },
  { text: "signal.connect()", left: "17%", top: "27%" },
  { text: "01101001 01101110", left: "61%", top: "31%" },
  { text: "orbit.attitude.ready", left: "36%", top: "39%" },
  { text: "0x5B20  00101100", left: "7%", top: "48%" },
  { text: "await nextSection()", left: "68%", top: "47%" },
  { text: "packet.write(frame)", left: "27%", top: "57%" },
  { text: "task complete", left: "79%", top: "61%" },
  { text: "0x0080  0x0100  0x0200", left: "3%", top: "71%" },
  { text: "session.scroll(progress)", left: "48%", top: "69%" },
  { text: "requestAnimationFrame", left: "19%", top: "82%" },
  { text: "01000001 01001001", left: "66%", top: "86%" },
];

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

// Three deterministic displacement maps. Each rectangle is a real slice of
// the source image: white shifts right, black left, and neutral gray stays.
// The maps are generated once at module load, never in the scroll handler.
function makeGlitchMap(seed: number) {
  const random = mapRandom(seed);
  const shades = ["#000000", "#ffffff", "#404040", "#c0c0c0"];
  const rectangles = Array.from({ length: 140 }, () => {
    const x = Math.round(-40 + random() * 1480);
    const y = Math.round(random() * 620);
    const width = Math.round(24 + Math.pow(random(), 1.4) * 280);
    const height = Math.round(
      random() < 0.1 ? 9 + random() * 7 : 2 + random() * 7,
    );
    const fill = shades[Math.floor(random() * shades.length)];
    return `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${fill}"/>`;
  }).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1440" height="620" viewBox="0 0 1440 620"><rect width="1440" height="620" fill="#808080"/>${rectangles}</svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

const GLITCH_MAPS = [makeGlitchMap(7), makeGlitchMap(20), makeGlitchMap(33)];

function GlitchFilters() {
  return (
    <svg aria-hidden width="0" height="0" style={{ position: "absolute" }}>
      {["a", "b", "c"].map((id, index) => (
        <filter
          id={`home-glitch-${id}`}
          key={id}
          x="-5%"
          y="-5%"
          width="110%"
          height="110%"
          colorInterpolationFilters="sRGB"
        >
          <feImage
            href={GLITCH_MAPS[index]}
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
            <feFuncA type="linear" slope="0.32" intercept="-0.16" />
          </feComponentTransfer>
          <feBlend in="displaced" in2="grain" mode="screen" />
        </filter>
      ))}
    </svg>
  );
}

// The code is only a quiet secondary texture. The actual glitch consists of
// displaced source pixels from the SVG filters below, not colored DOM bars.
function DigitalGlitch() {
  return (
    <Box
      aria-hidden
      sx={{
        position: "fixed",
        inset: 0,
        zIndex: 2,
        overflow: "hidden",
        pointerEvents: "none",
        opacity: "var(--home-glitch-opacity)",
        visibility: "var(--home-glitch-visibility)",
      }}
    >
      {GLITCH_FRAGMENTS.map((fragment, index) => (
        <Box
          component="span"
          key={`${fragment.text}-${index}`}
          sx={{
            position: "absolute",
            left: fragment.left,
            top: fragment.top,
            color: "text.secondary",
            fontFamily: "var(--font-geist-mono)",
            fontSize: { xs: 9, sm: 11 },
            lineHeight: 1.4,
            whiteSpace: "nowrap",
            opacity: 0.55,
          }}
        >
          {fragment.text}
        </Box>
      ))}
    </Box>
  );
}

// HomeScrollScene turns only the Hero → content boundary into a virtual page
// transition. Native scrolling remains the source of truth: no wheel handler,
// timer, or fixed-height content pages are involved.
export default function HomeScrollScene({
  background,
  hero,
  children,
}: {
  background: React.ReactNode;
  hero: React.ReactNode;
  children: React.ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;

    let frame: number | null = null;
    const update = () => {
      frame = null;
      const state = reducedMotion
        ? {
            progress: 0,
            heroOpacity: 1,
            contentOpacity: 1,
            glitchOpacity: 0,
          }
        : getHomeScrollState(window.scrollY, window.innerHeight);
      const glitchActive =
        !reducedMotion && state.progress > 0 && state.progress < 1;

      root.style.setProperty("--home-hero-opacity", String(state.heroOpacity));
      root.style.setProperty(
        "--home-content-opacity",
        String(state.contentOpacity),
      );
      root.style.setProperty(
        "--home-glitch-opacity",
        String(state.glitchOpacity),
      );
      root.style.setProperty(
        "--home-hero-offset",
        `${reducedMotion ? 0 : -16 * state.progress}px`,
      );
      root.style.setProperty(
        "--home-hero-visibility",
        !reducedMotion && state.progress === 1 ? "hidden" : "visible",
      );
      root.style.setProperty(
        "--home-glitch-visibility",
        glitchActive ? "visible" : "hidden",
      );
      root.style.setProperty(
        "--home-glitch-animation",
        glitchActive ? "home-scroll-displace" : "none",
      );
      root
        .querySelectorAll("[data-home-displacement]")
        .forEach((displacement) => {
          displacement.setAttribute("scale", String(48 * state.glitchOpacity));
        });
    };
    const scheduleUpdate = () => {
      if (frame === null) frame = window.requestAnimationFrame(update);
    };

    update();
    window.addEventListener("scroll", scheduleUpdate, { passive: true });
    window.addEventListener("resize", scheduleUpdate);
    return () => {
      window.removeEventListener("scroll", scheduleUpdate);
      window.removeEventListener("resize", scheduleUpdate);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  }, [reducedMotion]);

  return (
    <Box
      ref={rootRef}
      sx={{
        "--home-hero-opacity": 1,
        "--home-content-opacity": 0,
        "--home-glitch-opacity": 0,
        "--home-hero-offset": "0px",
        "--home-hero-visibility": "visible",
        "--home-glitch-visibility": "hidden",
        "--home-glitch-animation": "none",
        "& .home-glitch-target": {
          animationName: "var(--home-glitch-animation)",
          animationDuration: "600ms",
          animationTimingFunction: "steps(1, end)",
          animationIterationCount: "infinite",
        },
        "@keyframes home-scroll-displace": {
          "0%, 100%": { filter: "url(#home-glitch-a)" },
          "33%": { filter: "url(#home-glitch-b)" },
          "66%": { filter: "url(#home-glitch-c)" },
        },
      }}
    >
      <GlitchFilters />
      {background}

      <Box
        className="home-glitch-target"
        sx={{
          // Keep the whole Hero below the 49px app bar and main's top gutter
          // while the next virtual page enters over it.
          position: reducedMotion ? "relative" : "sticky",
          top: { xs: "65px", sm: "73px" },
          zIndex: 0,
          opacity: "var(--home-hero-opacity)",
          visibility: "var(--home-hero-visibility)",
          transform: "translate3d(0, var(--home-hero-offset), 0)",
          willChange: reducedMotion ? "auto" : "opacity, transform",
        }}
      >
        {hero}
      </Box>

      <Box
        sx={{
          position: "relative",
          zIndex: 1,
          opacity: "var(--home-content-opacity)",
          willChange: reducedMotion ? "auto" : "opacity",
        }}
      >
        {children}
      </Box>

      {!reducedMotion && <DigitalGlitch />}
    </Box>
  );
}
