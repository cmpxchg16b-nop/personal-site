/**
 * Marks an element as a glitch target of the home transition. The rule that
 * slices targets is global, so the page tags its backdrop with this class and
 * HomeScrollScene tags its hero.
 *
 * It lives in its own module, free of React imports, because the home page is
 * a server component and cannot import from homeGlitch.tsx.
 */
export const HOME_GLITCH_TARGET_CLASS = "home-glitch-target";
