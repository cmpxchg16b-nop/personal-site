import { describe, expect, it } from "vitest";
import {
  DEFAULT_HOME_GLITCH,
  HOME_SCROLL_TRIGGER_PX,
  getHomeScrollAction,
  getHomeTransitionState,
  resolveHomeGlitchConfig,
} from "./homeTransition";

// A one second dwell keeps the time arguments readable.
const config = { ...DEFAULT_HOME_GLITCH, durationMs: 1000 };
const at = (fraction: number) =>
  getHomeTransitionState(fraction * config.durationMs, config);

describe("getHomeTransitionState", () => {
  it("shows only the hero when the transition starts", () => {
    expect(at(0)).toEqual({
      progress: 0,
      heroOpacity: 1,
      contentOpacity: 0,
      glitchStrength: 0,
      slide: 0,
    });
  });

  it("shows only the content when the dwell is over", () => {
    expect(at(1)).toEqual({
      progress: 1,
      heroOpacity: 0,
      contentOpacity: 1,
      glitchStrength: 0,
      slide: 1,
    });
  });

  it("runs from the hero to the content with the default config", () => {
    expect(getHomeTransitionState(0).heroOpacity).toBe(1);
    expect(
      getHomeTransitionState(DEFAULT_HOME_GLITCH.durationMs).contentOpacity,
    ).toBe(1);
  });

  it("holds the glitch longer for a longer dwell", () => {
    const elapsed = config.durationMs * 0.6;
    const shorter = getHomeTransitionState(elapsed, config);
    const longer = getHomeTransitionState(elapsed, {
     ...config,
     durationMs: config.durationMs * 2,
   });
    expect(shorter.contentOpacity).toBeGreaterThan(0);
    expect(longer.contentOpacity).toBe(0);
    expect(longer.glitchStrength).toBe(1);
 });

  it("clamps time before the start and after the end", () => {
    expect(at(-1)).toEqual(at(0));
    expect(at(2)).toEqual(at(1));
  });

  it("stays finite for an unusable elapsed time", () => {
    expect(getHomeTransitionState(Number.NaN, config)).toEqual(at(0));
  });

  it("glitches while the transition plays", () => {
    for (let step = 1; step < 20; step++) {
      const { glitchStrength } = at(step / 20);
      expect(glitchStrength).toBeGreaterThan(0);
      expect(glitchStrength).toBeLessThanOrEqual(1);
    }
  });

  it("reaches full glitch before the next page starts to show", () => {
    const states = Array.from({ length: 101 }, (_, step) => at(step / 100));
    const fullStrength = states.findIndex(
      (state) => state.glitchStrength === 1,
    );
    const firstReveal = states.findIndex(
      (state) => state.contentOpacity > 0,
    );
    expect(fullStrength).toBeGreaterThan(0);
    expect(firstReveal).toBeGreaterThan(fullStrength);
  });

  it("crossfades the hero and the content without gaps", () => {
    let revealed = 0;
    for (let step = 0; step <= 100; step++) {
      const state = at(step / 100);
      expect(state.heroOpacity + state.contentOpacity).toBeCloseTo(1);
      expect(state.contentOpacity).toBeGreaterThanOrEqual(revealed);
      revealed = state.contentOpacity;
    }
  });
});

describe("getHomeTransitionState slide", () => {
  const timeline = () =>
    Array.from({ length: 1001 }, (_, step) => at(step / 1000));

  it("keeps the page where it is at both ends", () => {
    expect(at(0).slide).toBe(0);
    expect(at(1).slide).toBe(1);
  });

  it("holds the page still until the next page starts to show", () => {
    for (const state of timeline()) {
      if (state.contentOpacity === 0) expect(state.slide).toBe(0);
      if (state.contentOpacity === 1) expect(state.slide).toBe(1);
    }
  });

  it("only ever slides forward", () => {
    const states = timeline();
    for (let step = 1; step < states.length; step += 1) {
      expect(states[step].slide).toBeGreaterThanOrEqual(states[step - 1].slide);
    }
  });

  it("is halfway along when the next page is half faded in", () => {
    const half = timeline().find((state) => state.contentOpacity >= 0.5);
    expect(half?.slide).toBeCloseTo(0.5, 1);
  });
});

describe("getHomeScrollAction", () => {
  // Any page length that leaves room between the top and the content's start.
  const pageDistance = 600;

  it("waits for a slight scroll on the hero page", () => {
    expect(getHomeScrollAction("hero", 0, pageDistance)).toBe("none");
    expect(
      getHomeScrollAction("hero", HOME_SCROLL_TRIGGER_PX - 1, pageDistance),
    ).toBe("none");
  });

  it("starts the forward transition once that scroll is reached", () => {
    expect(
      getHomeScrollAction("hero", HOME_SCROLL_TRIGGER_PX, pageDistance),
    ).toBe("forward");
    expect(getHomeScrollAction("hero", pageDistance / 2, pageDistance)).toBe(
      "forward",
    );
  });

  it("skips the transition for a jump into the content", () => {
    expect(
      getHomeScrollAction(
        "hero",
        pageDistance - HOME_SCROLL_TRIGGER_PX,
        pageDistance,
      ),
    ).toBe("content");
    expect(getHomeScrollAction("hero", pageDistance * 2, pageDistance)).toBe(
      "content",
    );
  });

  it("starts the reverse transition when the content is scrolled back up", () => {
    expect(getHomeScrollAction("content", pageDistance, pageDistance)).toBe(
      "none",
    );
    expect(
      getHomeScrollAction("content", pageDistance * 1.5, pageDistance),
    ).toBe("none");
    expect(
      getHomeScrollAction(
        "content",
        pageDistance - HOME_SCROLL_TRIGGER_PX,
        pageDistance,
      ),
    ).toBe("backward");
    expect(getHomeScrollAction("content", pageDistance / 2, pageDistance)).toBe(
      "backward",
    );
  });

  it("skips the transition for a jump back to the top", () => {
    expect(
      getHomeScrollAction("content", HOME_SCROLL_TRIGGER_PX, pageDistance),
    ).toBe("hero");
    expect(getHomeScrollAction("content", 0, pageDistance)).toBe("hero");
  });

  it("leaves the scroll alone while a transition is running", () => {
    for (const phase of ["forward", "backward"] as const) {
      expect(getHomeScrollAction(phase, 0, pageDistance)).toBe("none");
      expect(getHomeScrollAction(phase, pageDistance, pageDistance)).toBe(
        "none",
      );
      expect(getHomeScrollAction(phase, pageDistance * 2, pageDistance)).toBe(
        "none",
      );
    }
  });
});

describe("resolveHomeGlitchConfig", () => {
  it("keeps the defaults without overrides", () => {
    expect(resolveHomeGlitchConfig()).toEqual(DEFAULT_HOME_GLITCH);
    expect(resolveHomeGlitchConfig({})).toEqual(DEFAULT_HOME_GLITCH);
  });

  it("applies the overrides", () => {
    expect(
      resolveHomeGlitchConfig({ durationMs: 2000, sliceHeight: [2, 4] }),
    ).toEqual({
      ...DEFAULT_HOME_GLITCH,
      durationMs: 2000,
      sliceHeight: [2, 4],
    });
  });

  it("falls back for unusable values", () => {
    expect(
      resolveHomeGlitchConfig({
        durationMs: Number.NaN,
        sliceDensity: -1,
        sliceHeight: [4, 2],
        grainOpacity: 2,
      }),
    ).toEqual(DEFAULT_HOME_GLITCH);
  });
});
