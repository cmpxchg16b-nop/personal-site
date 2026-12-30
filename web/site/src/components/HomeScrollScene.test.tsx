// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import HomeGlitch from "./homeGlitch";
import HomeScrollScene from "./HomeScrollScene";
import type { HomeGlitchOverrides } from "./homeTransition";
import { HomeTransitionProvider } from "./homeTransitionProvider";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

// Document top of the content box (getBoundingClientRect().top + scrollY).
const CONTENT_TOP = 600;

// A dwell shorter than the 1500ms default. Every state lookup has to use it:
// on the default timeline these paths end on the glitch hold instead of the
// content page.
const SHORT_DWELL: HomeGlitchOverrides = { durationMs: 400 };

// The content page at rest: hero gone, glitch off.
const CONTENT_PAGE = {
  heroOpacity: 0,
  contentOpacity: 1,
  heroVisibility: "hidden",
  glitch: "none",
  scales: [0, 0, 0],
};

const originalScrollTo = window.scrollTo;
const originalScrollY = Object.getOwnPropertyDescriptor(window, "scrollY");
const originalRect = Element.prototype.getBoundingClientRect;

let scrollY = 0;
let container: HTMLDivElement;
let root: Root;

function frames(count: number): void {
  act(() => {
    vi.advanceTimersByTime(16 * count);
  });
}

/** Scroll, then let the scene read the new position in its next frame. */
function scrollTo(y: number): void {
  act(() => {
    scrollY = y;
    window.dispatchEvent(new Event("scroll"));
  });
  frames(1);
}

function mount(glitch?: HomeGlitchOverrides, initialScroll = 0): void {
  scrollY = initialScroll;
  act(() => {
    root.render(
      <HomeTransitionProvider glitch={glitch}>
        <HomeScrollScene hero={<div data-testid="hero">hero</div>}>
          <p>content</p>
        </HomeScrollScene>
        <HomeGlitch />
        {/* A backdrop outside the scene: the effect has to reach it too. */}
        <div className="home-glitch-target" data-testid="backdrop" />
      </HomeTransitionProvider>,
    );
  });
}

function sceneRoot(): HTMLElement {
  return container.querySelector(
    '[style*="--home-hero-opacity"]',
  ) as HTMLElement;
}

/** Scroll position at which the content page sits where the hero is pinned. */
function pageDistance(): number {
  const hero = (sceneRoot().querySelector('[data-testid="hero"]') as HTMLElement)
    .parentElement as HTMLElement;
  return CONTENT_TOP - (parseFloat(window.getComputedStyle(hero).top) || 0);
}

function read() {
  const rootEl = sceneRoot();
  const svg = container.querySelector("svg");
  return {
    heroOpacity: Number(rootEl.style.getPropertyValue("--home-hero-opacity")),
    contentOpacity: Number(
      rootEl.style.getPropertyValue("--home-content-opacity"),
    ),
    heroVisibility: rootEl.style.getPropertyValue("--home-hero-visibility"),
    glitch: document.documentElement.style.getPropertyValue(
      "--home-glitch-animation",
    ),
    scales: svg
      ? Array.from(svg.querySelectorAll("[data-home-displacement]")).map(
          (node) => Number(node.getAttribute("scale")),
        )
      : [],
  };
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  scrollY = 0;
  // The flip is timed by requestAnimationFrame and performance.now(), so both
  // have to run on the fake clock.
  vi.useFakeTimers({
    toFake: [
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "performance",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
  Object.defineProperty(window, "scrollY", {
    configurable: true,
    get: () => scrollY,
  });
  window.scrollTo = ((x: number | ScrollToOptions, y?: number) => {
    scrollY = typeof x === "number" ? (y ?? 0) : (x.top ?? 0);
  }) as typeof window.scrollTo;
  Element.prototype.getBoundingClientRect = function () {
    const top = CONTENT_TOP - scrollY;
    return {
      x: 0,
      y: top,
      top,
      left: 0,
      right: 0,
      bottom: top,
      width: 0,
      height: 0,
      toJSON: () => ({}),
    } as DOMRect;
  };
});

afterEach(() => {
  if (container.firstChild) {
    act(() => root.unmount());
  }
  container.remove();
  window.scrollTo = originalScrollTo;
  Element.prototype.getBoundingClientRect = originalRect;
  if (originalScrollY) {
    Object.defineProperty(window, "scrollY", originalScrollY);
  }
  vi.useRealTimers();
});

describe("HomeScrollScene", () => {
  it("lands on the content page when a shorter dwell elapses", () => {
    mount(SHORT_DWELL);
    scrollTo(30);
    frames(40);
    expect(read()).toEqual(CONTENT_PAGE);
  });

  it("lands on the content page when the default dwell elapses", () => {
    mount();
    scrollTo(30);
    frames(110);
    expect(read()).toEqual(CONTENT_PAGE);
  });

  it("plays the configured dwell, not the default one", () => {
    mount(SHORT_DWELL);
    scrollTo(30);
    // 288ms into a 400ms dwell: the content is already fading in and the
    // glitch is decaying. On the default 1500ms timeline it would still hold.
    frames(18);
    const state = read();
    expect(state.contentOpacity).toBeGreaterThan(0);
    expect(state.glitch).toBe("home-scroll-displace");
    expect(state.scales[0]).toBeGreaterThan(0);
    expect(state.scales[0]).toBeLessThan(72);
  });

  it("shows the content page at once for a jump into it", () => {
    mount(SHORT_DWELL);
    scrollTo(pageDistance() - 3);
    expect(read()).toEqual(CONTENT_PAGE);
  });

  it("shows the content page at once for an anchor jump during a flip", () => {
    mount(SHORT_DWELL);
    scrollTo(30);
    frames(5);
    act(() => {
      window.dispatchEvent(new Event("hashchange"));
    });
    expect(read()).toEqual(CONTENT_PAGE);
  });

  it("shows the content page when mounted scrolled into it", () => {
    mount(SHORT_DWELL, CONTENT_TOP - 1);
    expect(read()).toEqual(CONTENT_PAGE);
  });

  it("slices every target, wherever it is rendered", () => {
    mount();
    const backdrop = container.querySelector(
      '[data-testid="backdrop"]',
    ) as HTMLElement;
    const hero = (
      sceneRoot().querySelector('[data-testid="hero"]') as HTMLElement
    ).parentElement as HTMLElement;
    // One global rule reaches the hero inside the scene and a backdrop
    // rendered next to it.
    expect(window.getComputedStyle(backdrop).animationDuration).toBe("0.125s");
    expect(window.getComputedStyle(hero).animationDuration).toBe("0.125s");

    scrollTo(30);
    frames(3);
    expect(
      document.documentElement.style.getPropertyValue(
        "--home-glitch-animation",
      ),
    ).toBe("home-scroll-displace");
    frames(110);
    expect(
      document.documentElement.style.getPropertyValue(
        "--home-glitch-animation",
      ),
    ).toBe("none");
  });

  it("leaves nothing on the document element when it unmounts", () => {
    mount();
    scrollTo(30);
    frames(3);
    act(() => root.unmount());
    expect(
      document.documentElement.style.getPropertyValue(
        "--home-glitch-animation",
      ),
    ).toBe("");
  });

  it("keeps the un-displaced source under the glitched layer", () => {
    mount();
    const filter = container.querySelector("filter") as SVGFilterElement;
    expect(filter.querySelector("feBlend")?.getAttribute("result")).toBe(
      "glitched",
    );
    expect(
      Array.from(filter.querySelectorAll("feMergeNode")).map((node) =>
        node.getAttribute("in"),
      ),
    ).toEqual(["SourceGraphic", "glitched"]);
  });

  it("slides the scroll position to the content page while the pages swap", () => {
    mount();
    const start = 30;
    scrollTo(start);
    frames(10);
    // Nothing moves while the glitch holds at full strength.
    expect(window.scrollY).toBe(start);
    const seen: number[] = [];
    for (let frame = 0; frame < 90; frame += 1) {
      frames(1);
      seen.push(window.scrollY);
    }
    const end = pageDistance();
    expect(seen[seen.length - 1]).toBe(end);
    for (let frame = 1; frame < seen.length; frame += 1) {
      expect(seen[frame]).toBeGreaterThanOrEqual(seen[frame - 1]);
    }
    // Eased, not a jump: no frame covers a tenth of the distance.
    const steps = seen.map((y, frame) =>
      y - (frame === 0 ? start : seen[frame - 1]),
    );
    expect(Math.max(...steps)).toBeLessThan((end - start) / 10);
  });

  it("slides the scroll position back to the top on the reverse flip", () => {
    mount();
    const page = pageDistance();
    scrollTo(30);
    frames(110);
    expect(window.scrollY).toBe(page);
    scrollTo(page - 30);
    const seen: number[] = [];
    for (let frame = 0; frame < 110; frame += 1) {
      frames(1);
      seen.push(window.scrollY);
    }
    expect(seen[seen.length - 1]).toBe(0);
    for (let frame = 1; frame < seen.length; frame += 1) {
      expect(seen[frame]).toBeLessThanOrEqual(seen[frame - 1]);
    }
    const steps = seen.map((y, frame) =>
      (frame === 0 ? page - 30 : seen[frame - 1]) - y,
    );
    expect(Math.max(...steps)).toBeLessThan((page - 30) / 10);
  });
});
