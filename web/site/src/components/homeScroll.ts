export type HomeScrollState = {
  progress: number;
  heroOpacity: number;
  contentOpacity: number;
  glitchOpacity: number;
};

// The reference transition finishes just before one full viewport of scroll.
// Keeping the distance in scroll space (rather than time) makes wheel, touch,
// keyboard, anchors, and reverse scrolling all follow the same visual state.
export function getHomeScrollState(
  scrollY: number,
  viewportHeight: number,
): HomeScrollState {
  const distance = Math.max(1, viewportHeight * 0.85);
  const progress = Math.min(1, Math.max(0, scrollY / distance));

  return {
    progress,
    heroOpacity: 1 - progress,
    contentOpacity: progress,
    glitchOpacity:
      progress === 0 || progress === 1 ? 0 : Math.sin(progress * Math.PI),
  };
}
