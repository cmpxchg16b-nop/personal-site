import { describe, expect, it } from "vitest";
import { getHomeScrollState } from "./homeScroll";

describe("getHomeScrollState", () => {
  it("shows only the hero before scrolling", () => {
    expect(getHomeScrollState(0, 600)).toEqual({
      progress: 0,
      heroOpacity: 1,
      contentOpacity: 0,
      glitchOpacity: 0,
    });
  });

  it("crossfades through the glitch at the midpoint", () => {
    const state = getHomeScrollState(255, 600);
    expect(state.progress).toBe(0.5);
    expect(state.heroOpacity).toBe(0.5);
    expect(state.contentOpacity).toBe(0.5);
    expect(state.glitchOpacity).toBeCloseTo(1);
  });

  it("shows only the content after 0.85 viewport heights", () => {
    const state = getHomeScrollState(510, 600);
    expect(state.progress).toBe(1);
    expect(state.heroOpacity).toBe(0);
    expect(state.contentOpacity).toBe(1);
    expect(state.glitchOpacity).toBeCloseTo(0);
  });

  it("clamps overscroll and reverse overscroll", () => {
    expect(getHomeScrollState(-20, 600).progress).toBe(0);
    expect(getHomeScrollState(900, 600).progress).toBe(1);
  });

  it("stays finite when the viewport has no measured height", () => {
    expect(getHomeScrollState(0, 0).progress).toBe(0);
    expect(getHomeScrollState(1, 0).progress).toBe(1);
  });
});
