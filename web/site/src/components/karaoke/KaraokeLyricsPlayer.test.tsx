// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildLine } from "@/api/karaoke/data";
import {
  EMPTY_SNAPSHOT,
  type KaraokeSnapshot,
  type KaraokeSource,
} from "@/api/karaoke/data";
import type { KaraokeLine } from "@/api/karaoke/data";
import KaraokeLyricsPlayer, {
  type KaraokeLyricsPlayerProps,
} from "./KaraokeLyricsPlayer";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

const FIRST: KaraokeLine = buildLine({
  type: "line",
  id: "l1",
  start: 3.2,
  text: "晚风轻轻吹过旧窗台",
  anchors: Array.from({ length: 9 }, (_, i) => ({ t: 3.5 + i * 0.3, p: i + 1 })),
  cue: { at: 0, out: [1, 2] },
});

const KEY = "karaoke-test:placement";

// This jsdom build exposes no localStorage; the hook only needs the
// Storage interface, so the tests give it one.
function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: (index) => Array.from(items.keys())[index] ?? null,
    removeItem: (key) => {
      items.delete(key);
    },
    setItem: (key, value) => {
      items.set(key, value);
    },
  };
}

/** A lyric source whose clock and snapshot the test drives by hand. */
class FakeSource implements KaraokeSource {
  subscriptions = 0;
  unsubscriptions = 0;
  now = 0;
  private snapshot: KaraokeSnapshot = EMPTY_SNAPSHOT;
  private readonly listeners = new Set<() => void>();

  subscribe = (listener: () => void): (() => void) => {
    this.subscriptions += 1;
    this.listeners.add(listener);
    return () => {
      this.unsubscriptions += 1;
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): KaraokeSnapshot => this.snapshot;

  time = (): number => this.now;

  get listenerCount(): number {
    return this.listeners.size;
  }

  set(snapshot: KaraokeSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of [...this.listeners]) listener();
  }
}

function playing(source: FakeSource, now: number): void {
  source.now = now;
  source.set({ status: "playing", song: null, lines: [FIRST] });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal("localStorage", memoryStorage());
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  vi.useFakeTimers({
    toFake: [
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
    ],
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mount(props: KaraokeLyricsPlayerProps): void {
  act(() => {
    root.render(<KaraokeLyricsPlayer {...props} />);
  });
}

function freshRoot(): void {
  container.remove();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
}

function fillOf(index: number): string | null {
  const character = container.querySelectorAll<HTMLElement>("[data-karaoke-ch]")[index];
  return character?.style.getPropertyValue("--karaoke-p") ?? null;
}

function overlay(): HTMLElement | null {
  return container.querySelector<HTMLElement>("[data-karaoke]");
}

function pointer(
  target: Element,
  type: "pointerdown" | "pointermove" | "pointerup",
  x: number,
  y: number,
): void {
  const event = new PointerEvent(type, {
    bubbles: true,
    button: 0,
    pointerId: 1,
    clientX: x,
    clientY: y,
  });
  act(() => {
    target.dispatchEvent(event);
  });
}

function dragBy(x: number, y: number): void {
  const ink = container.querySelector("[data-karaoke-ink]");
  if (ink === null) throw new Error("the lyric text is not rendered");
  pointer(ink, "pointerdown", 100, 100);
  pointer(ink, "pointermove", 100 + x, 100 + y);
  pointer(ink, "pointerup", 100 + x, 100 + y);
}

function stored(): unknown {
  const raw = localStorage.getItem(KEY);
  return raw === null ? null : JSON.parse(raw);
}

describe("KaraokeLyricsPlayer clock", () => {
  it("follows the source's clock, frame by frame", () => {
    const source = new FakeSource();
    playing(source, 3.2);
    mount({ source });
    expect(fillOf(0)).toBe("0.00%");

    act(() => {
      source.now = 3.2 + 0.3 * 0.37;
      vi.advanceTimersByTime(16);
    });
    expect(fillOf(0)).toBe("37.00%");

    act(() => {
      source.now = 3.65;
      vi.advanceTimersByTime(16);
    });
    expect(fillOf(0)).toBe("100.00%");
    expect(fillOf(1)).toBe("50.00%");
  });

  it("shows the cue's blink at the clock's time", () => {
    const source = new FakeSource();
    playing(source, 2);
    mount({ source });
    const allDots = () =>
      container.querySelectorAll<HTMLElement>("[data-karaoke-dot]");
    const dot = () => allDots()[allDots().length - 1];
    expect(dot()?.style.getPropertyValue("--karaoke-f")).toBe("1.000");
    act(() => {
      source.now = 2.3;
      vi.advanceTimersByTime(16);
    });
    expect(dot()?.style.getPropertyValue("--karaoke-f")).toBe("0.000");
  });

  it("runs no frame loop while paused, and lands on a seek at once", () => {
    const source = new FakeSource();
    source.now = 3.2;
    source.set({ status: "paused", song: null, lines: [FIRST] });
    mount({ source });
    expect(vi.getTimerCount()).toBe(0);
    expect(fillOf(0)).toBe("0.00%");

    // A seek while paused: a new snapshot, a new position, no frames.
    source.now = 3.65;
    act(() => {
      source.set({ status: "paused", song: null, lines: [FIRST] });
    });
    expect(fillOf(1)).toBe("50.00%");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("draws nothing before a song, or once it has stopped", () => {
    const source = new FakeSource();
    mount({ source });
    expect(overlay()).toBeNull();

    act(() => playing(source, 4));
    mount({ source });
    expect(overlay()).not.toBeNull();

    act(() => {
      source.set({ status: "stopped", song: null, lines: [FIRST] });
    });
    expect(overlay()).toBeNull();
  });

  it("has no source to follow without one", () => {
    mount({ source: null });
    expect(container.innerHTML).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("KaraokeLyricsPlayer lifetime", () => {
  it("subscribes once in the end under Strict Mode, and leaves no loop behind", () => {
    const source = new FakeSource();
    playing(source, 3.2);
    act(() => {
      root.render(
        <StrictMode>
          <KaraokeLyricsPlayer source={source} />
        </StrictMode>,
      );
    });
    // Mount, simulated unmount, remount.
    expect(source.subscriptions).toBe(2);
    expect(source.unsubscriptions).toBe(1);
    expect(source.listenerCount).toBe(1);
    expect(vi.getTimerCount()).toBe(1);

    act(() => root.unmount());
    expect(source.unsubscriptions).toBe(2);
    expect(source.listenerCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("survives being mounted and unmounted again and again", () => {
    const source = new FakeSource();
    playing(source, 3.2);
    act(() => root.unmount());
    for (let i = 0; i < 5; i++) {
      freshRoot();
      act(() => {
        root.render(
          <StrictMode>
            <KaraokeLyricsPlayer source={source} />
          </StrictMode>,
        );
      });
      act(() => root.unmount());
    }
    expect(source.subscriptions).toBe(source.unsubscriptions);
    expect(source.listenerCount).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("follows a new source when it is given one", () => {
    const first = new FakeSource();
    playing(first, 3.2);
    mount({ source: first });
    const second = new FakeSource();
    playing(second, 3.65);
    mount({ source: second });

    expect(first.listenerCount).toBe(0);
    expect(second.listenerCount).toBe(1);
    expect(vi.getTimerCount()).toBe(1);
    expect(fillOf(1)).toBe("50.00%");
  });
});

describe("KaraokeLyricsPlayer position", () => {
  function playingAt(now: number, props: Partial<KaraokeLyricsPlayerProps> = {}) {
    const source = new FakeSource();
    playing(source, now);
    mount({ source, storageKey: KEY, ...props });
    return source;
  }

  it("moves with a drag on the lyric text, and remembers where it was left", () => {
    playingAt(4);
    dragBy(40, 60);
    expect(overlay()?.style.getPropertyValue("--karaoke-x")).toBe("40px");
    expect(overlay()?.style.getPropertyValue("--karaoke-y")).toBe("60px");
    expect(overlay()?.dataset.dragging).toBeUndefined();
    expect(stored()).toEqual({ x: 40, y: 60, locked: false });

    // A new tab: the same overlay, back where it was left.
    act(() => root.unmount());
    freshRoot();
    playingAt(4);
    expect(overlay()?.style.getPropertyValue("--karaoke-x")).toBe("40px");
    expect(overlay()?.style.getPropertyValue("--karaoke-y")).toBe("60px");
  });

  it("remembers nothing unless it has been dragged", () => {
    playingAt(4);
    expect(stored()).toBeNull();
  });

  it("remembers nothing without a storage key", () => {
    playingAt(4, { storageKey: null });
    dragBy(40, 60);
    expect(localStorage.length).toBe(0);
  });

  it("keeps the overlay inside the viewport", () => {
    playingAt(4);
    // jsdom lays the box out at the origin, so nothing can go above or
    // left of it.
    dragBy(-500, -500);
    expect(overlay()?.style.getPropertyValue("--karaoke-x")).toBe("0px");
    expect(overlay()?.style.getPropertyValue("--karaoke-y")).toBe("0px");
    dragBy(500, 500);
    expect(overlay()?.style.getPropertyValue("--karaoke-x")).toBe("500px");
    expect(overlay()?.style.getPropertyValue("--karaoke-y")).toBe("500px");
  });

  it("nudges with the arrow keys", () => {
    playingAt(4);
    const rootElement = overlay();
    if (rootElement === null) throw new Error("no overlay");
    act(() => {
      rootElement.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
      );
    });
    expect(overlay()?.style.getPropertyValue("--karaoke-x")).toBe("10px");
    act(() => {
      rootElement.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "ArrowDown",
          shiftKey: true,
          bubbles: true,
        }),
      );
    });
    expect(overlay()?.style.getPropertyValue("--karaoke-y")).toBe("1px");
    expect(stored()).toEqual({ x: 10, y: 1, locked: false });
  });

  it("locks and unlocks from its own button, and remembers the lock", () => {
    playingAt(4);
    dragBy(40, 60);
    const lock = () =>
      container.querySelector<HTMLElement>("[data-control='lock']");
    act(() => lock()?.click());
    expect(overlay()?.dataset.locked).toBe("true");
    expect(stored()).toEqual({ x: 40, y: 60, locked: true });

    // Locked: the text takes no pointer, and a drag moves nothing.
    dragBy(100, 100);
    expect(overlay()?.style.getPropertyValue("--karaoke-x")).toBe("40px");

    act(() => root.unmount());
    freshRoot();
    playingAt(4);
    expect(overlay()?.dataset.locked).toBe("true");
    act(() => lock()?.click());
    expect(overlay()?.dataset.locked).toBe("false");
    expect(stored()).toEqual({ x: 40, y: 60, locked: false });
  });

  it("does not start a drag from a press on its buttons", () => {
    playingAt(4);
    const reset = container.querySelector("[data-control='reset']");
    if (reset === null) throw new Error("no reset button");
    pointer(reset, "pointerdown", 100, 100);
    pointer(reset, "pointermove", 300, 300);
    pointer(reset, "pointerup", 300, 300);
    expect(overlay()?.dataset.dragging).toBeUndefined();
    expect(overlay()?.style.getPropertyValue("--karaoke-x")).toBe("0px");
  });

  it("goes back to the default placement on reset", () => {
    playingAt(4);
    dragBy(40, 60);
    act(() =>
      container.querySelector<HTMLElement>("[data-control='reset']")?.click(),
    );
    expect(overlay()?.style.getPropertyValue("--karaoke-x")).toBe("0px");
    expect(overlay()?.style.getPropertyValue("--karaoke-y")).toBe("0px");
    expect(stored()).toEqual({ x: 0, y: 0, locked: false });
  });

  it("lets the page own the lock", () => {
    const onLockedChange = vi.fn();
    const source = new FakeSource();
    playing(source, 4);
    mount({ source, storageKey: KEY, locked: false, onLockedChange });
    act(() =>
      container.querySelector<HTMLElement>("[data-control='lock']")?.click(),
    );
    // The page decides; the overlay only reports.
    expect(onLockedChange).toHaveBeenCalledWith(true);
    expect(overlay()?.dataset.locked).toBe("false");
    mount({ source, storageKey: KEY, locked: true, onLockedChange });
    expect(overlay()?.dataset.locked).toBe("true");
  });

  it("starts from the default placement when what is stored makes no sense", () => {
    localStorage.setItem(KEY, '{"x":"far","y":null}');
    playingAt(4);
    expect(overlay()?.style.getPropertyValue("--karaoke-x")).toBe("0px");
    localStorage.setItem(KEY, "not json");
    playingAt(4);
    expect(overlay()?.style.getPropertyValue("--karaoke-x")).toBe("0px");
  });

  it("passes the positioning mode on", () => {
    playingAt(4, { positioning: "absolute" });
    expect(overlay()?.dataset.positioning).toBe("absolute");
    expect(getComputedStyle(overlay() as Element).position).toBe("absolute");
  });
});
