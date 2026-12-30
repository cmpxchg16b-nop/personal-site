"use client";

import {
  createContext,
  useContext,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import {
  resolveHomeGlitchConfig,
  type HomeGlitchConfig,
  type HomeGlitchOverrides,
  type HomeTransitionState,
} from "./homeTransition";

// ---------------------------------------------------------------------------
// HomeTransitionProvider — what the home transition's two halves share.
//
// HomeScrollScene plays the flip and publishes the transition state as it
// goes; HomeGlitch subscribes to that state and slices whatever is tagged as a
// target. Neither imports the other: this provider owns the tuning they both
// read and the store that carries the state between them.
// ---------------------------------------------------------------------------

type Listener = (state: HomeTransitionState) => void;

export interface HomeTransitionStore {
  /** The latest published state; the hero page at rest until the scene speaks. */
  getState: () => HomeTransitionState;
  publish: (state: HomeTransitionState) => void;
  /** Returns the unsubscribe function. */
  subscribe: (listener: Listener) => () => void;
}

const HERO_AT_REST: HomeTransitionState = {
  progress: 0,
  heroOpacity: 1,
  contentOpacity: 0,
  glitchStrength: 0,
  slide: 0,
};

function createStore(): HomeTransitionStore {
  let state = HERO_AT_REST;
  const listeners = new Set<Listener>();
  return {
    getState: () => state,
    publish: (next) => {
      state = next;
      for (const listener of listeners) listener(next);
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

interface HomeTransitionValue {
  /** Resolved tuning: the dwell the flip runs on and the glitch's parameters. */
  config: HomeGlitchConfig;
  store: HomeTransitionStore;
}

const HomeTransitionContext = createContext<HomeTransitionValue | null>(null);

export function HomeTransitionProvider({
  glitch,
  children,
}: {
  /** Tuning of the transition; see DEFAULT_HOME_GLITCH. */
  glitch?: HomeGlitchOverrides;
  children: ReactNode;
}) {
  // The caller may pass an inline object, so key the memo on its value: the
  // config is rebuilt only when a parameter really changes.
  const overridesKey = JSON.stringify(glitch ?? {});
  const config = useMemo(
    () =>
      resolveHomeGlitchConfig(
        JSON.parse(overridesKey) as HomeGlitchOverrides,
      ),
    [overridesKey],
  );
  // One store per provider, for its whole lifetime.
  const [store] = useState(createStore);
  const value = useMemo(() => ({ config, store }), [config, store]);

  return (
    <HomeTransitionContext.Provider value={value}>
      {children}
    </HomeTransitionContext.Provider>
  );
}

export function useHomeTransition(): HomeTransitionValue {
  const value = useContext(HomeTransitionContext);
  if (!value) {
    throw new Error(
      "useHomeTransition must be used inside <HomeTransitionProvider>",
    );
  }
  return value;
}
