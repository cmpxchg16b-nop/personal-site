// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildLine } from "@/api/karaoke/data";
import type { KaraokeAnchor, KaraokeCue, KaraokeLine } from "@/api/karaoke/data";
import KaraokeLyrics, { type KaraokeLyricsProps } from "./KaraokeLyrics";
import type { KaraokeInteraction } from "./types";
import { near } from "../../api/karaoke/testing/near";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

function makeLine(
  text: string,
  start: number,
  anchors: readonly KaraokeAnchor[],
  cue?: KaraokeCue,
): KaraokeLine {
  return buildLine({ type: "line", id: text, start, text, anchors, cue });
}

// The reference count-in: three dots at 0s, out at 1s and 2s, the last one
// blinking until the first character starts at 3.2s; one character per 0.3s.
const FIRST = makeLine(
  "晚风轻轻吹过旧窗台",
  3.2,
  Array.from({ length: 9 }, (_, i) => ({ t: 3.5 + i * 0.3, p: i + 1 })),
  { at: 0, out: [1, 2] },
);
const SECOND = makeLine(
  "请别把眼泪悄悄藏起",
  6.2,
  Array.from({ length: 9 }, (_, i) => ({ t: 6.5 + i * 0.3, p: i + 1 })),
);
const THIRD = makeLine("第三句回到左上", 9.2, [{ t: 10.2, p: 7 }]);
const LINES = [FIRST, SECOND];

const interaction: KaraokeInteraction = {
  locked: false,
  dragging: false,
  onPointerDown: () => {},
  onPointerMove: () => {},
  onPointerUp: () => {},
  onPointerCancel: () => {},
  onKeyDown: () => {},
  onToggleLock: () => {},
  onReset: () => {},
  lockLabel: "Lock",
  resetLabel: "Reset",
};

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(props: Partial<KaraokeLyricsProps> & { time: number }): void {
  act(() => {
    root.render(<KaraokeLyrics lines={LINES} {...props} />);
  });
}

function overlay(): HTMLElement {
  const element = container.querySelector<HTMLElement>("[data-karaoke]");
  if (element === null) throw new Error("the overlay is not rendered");
  return element;
}

function lines(): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>("[data-karaoke-line]"));
}

function characters(line: HTMLElement): HTMLElement[] {
  return Array.from(line.querySelectorAll<HTMLElement>("[data-karaoke-ch]"));
}

function fills(line: HTMLElement): string[] {
  return characters(line).map((each) => each.style.getPropertyValue("--karaoke-p"));
}

function dots(): { opacity: number; fill: number }[] {
  return Array.from(
    container.querySelectorAll<HTMLElement>("[data-karaoke-dot]"),
  ).map((each) => ({
    opacity: Number(each.style.getPropertyValue("--karaoke-o")),
    fill: Number(each.style.getPropertyValue("--karaoke-f")),
  }));
}

describe("KaraokeLyrics start cue", () => {
  it("follows the reference count-in, second by second", () => {
    const timeline: [number, number[], number][] = [
      // time, dot opacities (left to right), fill of the last dot
      [0, [1, 1, 1], 1],
      [1, [0, 1, 1], 1],
      [2, [0, 0, 1], 1],
      [2.3, [0, 0, 1], 0],
      [2.6, [0, 0, 1], 1],
      [2.9, [0, 0, 1], 0],
      [3.2, [0, 0, 0], 1],
    ];
    for (const [time, opacities, fill] of timeline) {
      render({ time });
      const state = dots();
      expect(state.map((dot) => dot.opacity)).toEqual(opacities.map(near));
      expect(state[2].fill).toBeCloseTo(fill, 3);
    }
  });

  it("colors nothing until the first character starts", () => {
    render({ time: 3.2 });
    expect(fills(lines()[0])).toEqual(Array(9).fill("0.00%"));
  });

  it("shows no dots on a line that has none", () => {
    render({ time: 4 });
    expect(lines()[1].querySelector("[data-karaoke-cue]")).toBeNull();
    render({ time: 6.5 });
    expect(container.querySelectorAll("[data-karaoke-dot]")).toHaveLength(0);
  });

  it("keeps the cue in exactly the same parity row as its adjacent lyric", () => {
    render({ time: 4 });
    const line = container.querySelector<HTMLElement>("[data-line-id='晚风轻轻吹过旧窗台']");
    expect(line?.dataset.karaokeRow).toBe("0");
    expect(line?.querySelector("[data-karaoke-cue]")).not.toBeNull();
  });
});

describe("KaraokeLyrics coloring", () => {
  it("fills a character to any fraction of its width", () => {
    render({ time: 3.2 + 0.3 * 0.37 });
    expect(fills(lines()[0]).slice(0, 3)).toEqual(["37.00%", "0.00%", "0.00%"]);

    render({ time: 3.2 + 0.3 * 0.9 });
    expect(fills(lines()[0]).slice(0, 3)).toEqual(["90.00%", "0.00%", "0.00%"]);

    render({ time: 3.65 });
    expect(fills(lines()[0]).slice(0, 3)).toEqual(["100.00%", "50.00%", "0.00%"]);

    render({ time: 4.4 + 0.1 });
    expect(fills(lines()[0]).slice(0, 5)).toEqual([
      "100.00%",
      "100.00%",
      "100.00%",
      "100.00%",
      "33.33%",
    ]);
  });

  it("feathers only a partial character, never the empty/full endpoints", () => {
    const feather = (index: number) =>
      characters(lines()[0])[index].style.getPropertyValue("--karaoke-feather");
    render({ time: 3.2 });
    expect(feather(0)).toBe("0px");
    render({ time: 3.2 + 0.3 * 0.37 });
    expect(feather(0)).toBe("var(--karaoke-fill-softness)");
    expect(feather(1)).toBe("0px");
    render({ time: 3.5 });
    expect(feather(0)).toBe("0px");
  });

  it("fills the whole line by its last anchor", () => {
    render({ time: 5.9 });
    expect(fills(lines()[0])).toEqual(Array(9).fill("100.00%"));
  });

  it("leaves the preview uncolored", () => {
    render({ time: 4 });
    expect(fills(lines()[1])).toEqual(Array(9).fill("0.00%"));
  });

  it("updates the same elements when the time changes", () => {
    render({ time: 3.3 });
    const before = characters(lines()[0]);
    render({ time: 3.6 });
    const after = characters(lines()[0]);
    expect(after).toHaveLength(before.length);
    after.forEach((element, i) => expect(element).toBe(before[i]));
    expect(after.map((each) => each.style.getPropertyValue("--karaoke-p"))).toEqual([
      "100.00%",
      "33.33%",
      "0.00%",
      "0.00%",
      "0.00%",
      "0.00%",
      "0.00%",
      "0.00%",
      "0.00%",
    ]);
  });

  it("gives every character its own element, in order", () => {
    render({ time: 3.2 });
    expect(characters(lines()[0]).map((each) => each.textContent)).toEqual(
      Array.from("晚风轻轻吹过旧窗台"),
    );
    expect(characters(lines()[0]).map((each) => each.dataset.text)).toEqual(
      Array.from("晚风轻轻吹过旧窗台"),
    );
  });
});

describe("KaraokeLyrics stage", () => {
  it("shows the current line and its preview", () => {
    render({ time: 3.5 });
    expect(lines().map((each) => each.dataset.role)).toEqual(["current", "next"]);
    expect(lines().map((each) => each.dataset.lineId)).toEqual([
      "晚风轻轻吹过旧窗台",
      "请别把眼泪悄悄藏起",
    ]);
  });

  it("keeps each lyric in the stable row assigned by its index parity", () => {
    render({ time: 4 });
    expect(parseFloat(getComputedStyle(overlay()).width)).toBeCloseTo(
      window.innerWidth * 0.88,
      2,
    );
    expect(getComputedStyle(lines()[0]).justifySelf).toBe("start");
    expect(lines()[0].dataset.karaokeRow).toBe("0");
    expect(getComputedStyle(lines()[1]).justifySelf).toBe("end");
    expect(lines()[1].dataset.karaokeRow).toBe("1");

    // The second line is promoted in the lower-right slot, never moved to
    // the upper-left current-role slot. After the handoff the third is left.
    render({ time: 6.3 });
    const second = lines().find((line) => line.dataset.lineId === SECOND.id);
    expect(second?.dataset.role).toBe("current");
    expect(second?.dataset.karaokeRow).toBe("1");
    expect(second?.style.transform).toContain("translateY(1.6em)");
    render({ time: 7, lines: [...LINES, THIRD] });
    expect(lines().map((line) => [line.dataset.lineId, line.dataset.karaokeRow])).toEqual([
      [SECOND.id, "1"],
      [THIRD.id, "0"],
    ]);
  });

  it("keeps one-line mode centered within the bounded stage", () => {
    render({ time: 4, maxLines: 1 });
    expect(parseFloat(getComputedStyle(overlay()).width)).toBeCloseTo(
      window.innerWidth * 0.88,
      2,
    );
    expect(getComputedStyle(lines()[0]).justifySelf).not.toBe("start");
    expect(getComputedStyle(lines()[0]).textAlign).toBe("center");
  });

  it("scrolls only the active line and freezes the line it replaced", () => {
    const scrollOf = (role: string) =>
      container
        .querySelector<HTMLElement>(`[data-role='${role}'] [data-karaoke-text]`)
        ?.style.getPropertyValue("--karaoke-scroll");
    render({ time: 3.2 });
    expect(scrollOf("current")).toBe("0.00000");
    expect(scrollOf("next")).toBe("0.00000");
    render({ time: 3.8 });
    expect(scrollOf("current")).toBe("0.22222");
    expect(scrollOf("next")).toBe("0.00000");
    render({ time: 6.3 });
    expect(scrollOf("previous")).toBe("1.00000");
    render({ time: 6.4 });
    expect(scrollOf("previous")).toBe("1.00000");
  });

  it("keeps the replaced line for a moment, with the time it has been gone", () => {
    render({ time: 6.2 + 0.1 });
    expect(lines().map((each) => each.dataset.role)).toEqual([
      "previous",
      "current",
    ]);
    expect(Number(lines()[0].style.opacity)).toBeCloseTo(
      (1 - 0.1 / 0.26) ** 2,
      6,
    );
    expect(Number(lines()[1].style.opacity)).toBeGreaterThan(0.62);
    expect(Number(lines()[1].style.opacity)).toBeLessThan(1);
    // The leaving line is drawn as it stood.
    expect(fills(lines()[0])).toEqual(Array(9).fill("100.00%"));

    render({ time: 6.2 + 0.3 });
    expect(lines().map((each) => each.dataset.role)).toEqual(["current"]);
  });

  it("settles the current line and leaves its preview at a fixed phase", () => {
    render({ time: 4.7 });
    expect(Number(lines()[0].style.opacity)).toBeCloseTo(1, 9);
    expect(lines()[0].style.transform).toBe("translateY(0em) scale(1)");
    expect(Number(lines()[1].style.opacity)).toBeCloseTo(0.62, 9);
  });

  it("previews the first line before its cue", () => {
    render({ time: -1 });
    expect(lines().map((each) => each.dataset.role)).toEqual(["next"]);
    expect(dots().map((dot) => dot.opacity)).toEqual([0, 0, 0]);
  });

  it("shows one line at most when asked to", () => {
    render({ time: 6.3, maxLines: 1 });
    expect(lines().map((each) => each.dataset.role)).toEqual(["previous", "current"]);
    render({ time: 7, maxLines: 1 });
    expect(lines().map((each) => each.dataset.role)).toEqual(["current"]);
  });

  it("draws nothing when the song is not on", () => {
    render({ time: 4, active: false });
    expect(container.innerHTML).toBe("");
  });

  it("draws nothing without lines", () => {
    act(() => {
      root.render(<KaraokeLyrics lines={[]} time={4} />);
    });
    expect(container.innerHTML).toBe("");
  });
});

describe("KaraokeLyrics placement", () => {
  it("is fixed to the viewport by default, centered above the bottom edge", () => {
    render({ time: 4 });
    const style = getComputedStyle(overlay());
    expect(overlay().dataset.positioning).toBe("fixed");
    expect(style.position).toBe("fixed");
    expect(style.left).toBe("50%");
    // jsdom resolves viewport units: 7vh of its 768px window.
    expect(parseFloat(style.bottom)).toBeCloseTo(window.innerHeight * 0.07, 2);
    expect(overlay().style.getPropertyValue("--karaoke-bottom")).toBe("7vh");
    expect(overlay().style.getPropertyValue("--karaoke-anchor-x")).toBe("-50%");
    expect(overlay().style.getPropertyValue("--karaoke-x")).toBe("0px");
  });

  it("sits in its container when positioned absolutely", () => {
    render({ time: 4, positioning: "absolute" });
    const style = getComputedStyle(overlay());
    expect(overlay().dataset.positioning).toBe("absolute");
    expect(style.position).toBe("absolute");
    expect(style.bottom).toBe("7%");
  });

  it("honours the alignment, the distance and the dragged offset", () => {
    render({ time: 4, align: "left", bottom: 120, offset: { x: 40, y: -60 } });
    const style = getComputedStyle(overlay());
    expect(parseFloat(style.left)).toBeCloseTo(window.innerWidth * 0.04, 2);
    expect(style.bottom).toBe("120px");
    expect(overlay().style.getPropertyValue("--karaoke-anchor-x")).toBe("0%");
    expect(overlay().style.getPropertyValue("--karaoke-x")).toBe("40px");
    expect(overlay().style.getPropertyValue("--karaoke-y")).toBe("-60px");
  });

  it("takes its colors and size from props", () => {
    render({
      time: 4,
      fontSize: 36,
      baseColor: "rgb(255, 255, 255)",
      fillColor: "rgb(255, 213, 74)",
      strokeColor: "rgb(16, 16, 16)",
      strokeWidth: 2,
      cueColor: "rgb(0, 255, 0)",
    });
    const style = overlay().style;
    expect(style.getPropertyValue("--karaoke-size")).toBe("36px");
    expect(style.getPropertyValue("--karaoke-base")).toBe("rgb(255, 255, 255)");
    expect(style.getPropertyValue("--karaoke-fill")).toBe("rgb(255, 213, 74)");
    expect(style.getPropertyValue("--karaoke-stroke")).toBe("rgb(16, 16, 16)");
    expect(style.getPropertyValue("--karaoke-stroke-width")).toBe("2px");
    expect(style.getPropertyValue("--karaoke-cue")).toBe("rgb(0, 255, 0)");
    expect(style.getPropertyValue("--karaoke-fill-softness")).toBe("1.25px");
  });
});

describe("KaraokeLyrics interaction", () => {
  it("is display-only without an interaction", () => {
    render({ time: 4 });
    expect(overlay().dataset.interactive).toBe("false");
    expect(overlay().hasAttribute("tabindex")).toBe(false);
    expect(container.querySelector("[data-karaoke-control]")).toBeNull();
  });

  it("lets the page underneath be clicked", () => {
    render({ time: 4 });
    // The box itself takes no pointer; without an interaction the text
    // does not either.
    expect(getComputedStyle(overlay()).pointerEvents).toBe("none");
    expect(
      getComputedStyle(container.querySelector("[data-karaoke-ink]") as Element)
        .pointerEvents,
    ).toBe("none");
  });

  it("keeps the controls hidden until the lyric is hovered", () => {
    render({ time: 4, interaction });
    const controls = container.querySelectorAll("[data-karaoke-control]");
    expect(Array.from(controls).map((each) => (each as HTMLElement).dataset.control)).toEqual([
      "reset",
      "lock",
    ]);
    expect(controls[0].getAttribute("aria-label")).toBe("Reset");
    expect(controls[1].getAttribute("aria-label")).toBe("Lock");
    expect(controls[1].getAttribute("aria-pressed")).toBe("false");
    // Not hovered: not shown, and not clickable by the pointer.
    const group = container.querySelector("[data-karaoke-controls]") as Element;
    expect(getComputedStyle(group).opacity).toBe("0");
    expect(getComputedStyle(group).pointerEvents).toBe("none");
    // Stable overlay-level controls do not get replaced at a line change.
    expect(overlay().contains(controls[0])).toBe(true);
    expect(lines()[0].contains(controls[0])).toBe(false);
  });

  it("makes the text the drag handle while unlocked", () => {
    render({ time: 4, interaction });
    expect(overlay().dataset.interactive).toBe("true");
    expect(overlay().dataset.locked).toBe("false");
    expect(overlay().tabIndex).toBe(0);
    const ink = container.querySelector("[data-karaoke-ink]") as Element;
    expect(getComputedStyle(ink).pointerEvents).toBe("auto");
    expect(getComputedStyle(ink).cursor).toBe("grab");
    expect(getComputedStyle(ink).touchAction).toBe("none");
  });

  it("is click-through when locked", () => {
    render({ time: 4, interaction: { ...interaction, locked: true } });
    expect(overlay().dataset.locked).toBe("true");
    expect(overlay().hasAttribute("tabindex")).toBe(false);
    const ink = container.querySelector("[data-karaoke-ink]") as Element;
    expect(getComputedStyle(ink).pointerEvents).toBe("none");
    expect(
      container
        .querySelector("[data-control='lock']")
        ?.getAttribute("aria-pressed"),
    ).toBe("true");
  });

  it("marks a drag in progress", () => {
    render({ time: 4, interaction: { ...interaction, dragging: true } });
    expect(overlay().dataset.dragging).toBe("true");
    const ink = container.querySelector("[data-karaoke-ink]") as Element;
    expect(getComputedStyle(ink).cursor).toBe("grabbing");
  });

  it("hands pointer, keyboard and button events to the interaction", () => {
    const handlers = {
      onPointerDown: vi.fn(),
      onPointerMove: vi.fn(),
      onPointerUp: vi.fn(),
      onPointerCancel: vi.fn(),
      onKeyDown: vi.fn(),
      onToggleLock: vi.fn(),
      onReset: vi.fn(),
    };
    render({ time: 4, interaction: { ...interaction, ...handlers } });
    const ink = container.querySelector("[data-karaoke-ink]") as HTMLElement;
    for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel"]) {
      ink.dispatchEvent(new MouseEvent(type, { bubbles: true }));
    }
    overlay().dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    (container.querySelector("[data-control='lock']") as HTMLElement).click();
    (container.querySelector("[data-control='reset']") as HTMLElement).click();

    expect(handlers.onPointerDown).toHaveBeenCalledTimes(1);
    expect(handlers.onPointerMove).toHaveBeenCalledTimes(1);
    expect(handlers.onPointerUp).toHaveBeenCalledTimes(1);
    expect(handlers.onPointerCancel).toHaveBeenCalledTimes(1);
    expect(handlers.onKeyDown).toHaveBeenCalledTimes(1);
    expect(handlers.onToggleLock).toHaveBeenCalledTimes(1);
    expect(handlers.onReset).toHaveBeenCalledTimes(1);
  });

  it("keeps a focused control mounted across a line change", () => {
    render({ time: 4, interaction });
    const before = container.querySelector<HTMLElement>("[data-control='lock']");
    before?.focus();
    expect(document.activeElement).toBe(before);
    render({ time: 6.3, interaction });
    const after = container.querySelector<HTMLElement>("[data-control='lock']");
    expect(after).toBe(before);
    expect(document.activeElement).toBe(after);
  });
});

describe("KaraokeLyrics accessibility", () => {
  it("names itself and announces only the stable current-line live region", () => {
    render({ time: 4, label: "卡拉OK歌词" });
    expect(overlay().getAttribute("role")).toBe("group");
    expect(overlay().getAttribute("aria-label")).toBe("卡拉OK歌词");
    const texts = Array.from(
      container.querySelectorAll("[data-karaoke-sr]"),
    ).map((each) => each.textContent);
    expect(texts).toEqual(["晚风轻轻吹过旧窗台"]);
    expect(
      container.querySelector("[data-karaoke-sr]")?.getAttribute("aria-live"),
    ).toBe("polite");
    // The layers that draw the text are hidden from assistive technology.
    const drawn = container.querySelectorAll("[aria-hidden='true']");
    expect(drawn.length).toBeGreaterThanOrEqual(2);
    expect(
      Array.from(drawn).some((each) => each.querySelector("[data-karaoke-ch]") !== null),
    ).toBe(true);
    render({ time: 6.3 });
    expect(
      Array.from(container.querySelectorAll("[data-karaoke-sr]")).map(
        (each) => each.textContent,
      ),
    ).toEqual(["请别把眼泪悄悄藏起"]);
  });
});
