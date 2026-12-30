"use client";

import { useEffect, useRef } from "react";
import { Box } from "@mui/material";
import useMediaQuery from "@mui/material/useMediaQuery";
import { HOME_GLITCH_TARGET_CLASS } from "./homeGlitchTarget";
import {
  DEFAULT_HOME_GLITCH,
  getHomeScrollAction,
  getHomeTransitionState,
  type HomeTransitionPhase,
  type HomeTransitionState,
} from "./homeTransition";
import { useHomeTransition } from "./homeTransitionProvider";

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

// HomeScrollScene turns the Hero → content boundary into a virtual page flip.
// A slight scroll starts it; from there it runs on its own timer and lands on
// the content page, and scrolling back up to the content's start flips back.
// Jumps that skip the boundary (anchors, scrollbar drags) show the target page
// at once.
//
// The scene only plays the flip: it crossfades its own two pages and publishes
// the transition state. The glitch that plays along is HomeGlitch's business.
export default function HomeScrollScene({
  hero,
  children,
}: {
  hero: React.ReactNode;
  children: React.ReactNode;
}) {
  const rootRef = useRef<HTMLDivElement>(null);
  const heroRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const reducedMotion = useMediaQuery("(prefers-reduced-motion: reduce)");

  const { config, store } = useHomeTransition();
  const { durationMs } = config;

  useEffect(() => {
    const root = rootRef.current;
    const heroBox = heroRef.current;
    const contentBox = contentRef.current;
    if (!root || !heroBox || !contentBox) return;

    // Every state lookup below passes this config. Without it
    // getHomeTransitionState falls back to the default 1500ms dwell, so a
    // shorter custom durationMs plays on the default timeline and ends on the
    // glitch hold instead of the content page. Only durationMs is read, so the
    // defaults plus the resolved dwell are equivalent to the full config.
    const stateConfig = { ...DEFAULT_HOME_GLITCH, durationMs };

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
      store.publish(state);
    };

    if (reducedMotion) {
      show({
        progress: 0,
        heroOpacity: 1,
        contentOpacity: 1,
        glitchStrength: 0,
        slide: 0,
      });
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
    // The scroll positions the flip slides between: where it was triggered
    // and where the other page sits.
    let fromY = 0;
    let toY = 0;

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
        show(getHomeTransitionState(durationMs, stateConfig));
      } else {
        phase = "hero";
        window.scrollTo(0, 0);
        show(getHomeTransitionState(0, stateConfig));
      }
    };

    const step = (now: number) => {
      flipFrame = null;
      const elapsed = Math.max(0, now - startedAt);
      const state = getHomeTransitionState(
        phase === "forward" ? elapsed : durationMs - elapsed,
        stateConfig,
      );
      // The flip owns the scroll position and slides it to the other page
      // while the two pages crossfade; the lock follows that position. The
      // reverse flip runs the timeline backwards, so it travels as the content
      // page slides back out.
      const travel = phase === "forward" ? state.slide : 1 - state.slide;
      lockedY = fromY + (toY - fromY) * travel;
      window.scrollTo(0, lockedY);
      show(state);
      if (elapsed >= durationMs) finish();
      else flipFrame = window.requestAnimationFrame(step);
    };

    const start = (direction: "forward" | "backward") => {
      phase = direction;
      measure();
      // The scroll position stays where the user left it for now and slides
      // to the other page while the pages crossfade (see step).
      fromY = window.scrollY;
      toY = direction === "forward" ? pageDistance : 0;
      lockedY = fromY;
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
        show(getHomeTransitionState(durationMs, stateConfig));
      } else if (action === "hero") {
        phase = "hero";
        show(getHomeTransitionState(0, stateConfig));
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
      show(getHomeTransitionState(durationMs, stateConfig));
    };
    const onResize = () => {
      measure();
      if (phase === "forward" || phase === "backward") {
        toY = phase === "forward" ? pageDistance : 0;
        window.scrollTo(0, lockedY);
      }
    };

    measure();
    if (
      getHomeScrollAction("hero", window.scrollY, pageDistance) === "content"
    ) {
      phase = "content";
      show(getHomeTransitionState(durationMs, stateConfig));
    } else {
      show(getHomeTransitionState(0, stateConfig));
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
  }, [reducedMotion, durationMs, store]);

  return (
    <Box
      ref={rootRef}
      sx={{
        "--home-hero-opacity": 1,
        "--home-content-opacity": 0,
        "--home-hero-visibility": "visible",
      }}
    >
      <Box
        ref={heroRef}
        className={HOME_GLITCH_TARGET_CLASS}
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
