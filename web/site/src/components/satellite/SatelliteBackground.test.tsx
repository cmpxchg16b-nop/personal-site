// @vitest-environment jsdom
import { StrictMode, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import SatelliteBackground from "./SatelliteBackground";
import type {
  SatelliteWorkerRequest,
  SatelliteWorkerResponse,
} from "./protocol";
import type { SatelliteBackgroundProps } from "./types";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

// The bridge is the only part of the background that runs on the main
// thread, so these tests replace everything it talks to: the worker, the
// canvas transfer, ResizeObserver and matchMedia (jsdom has none of them).

type Posted = {
  message: SatelliteWorkerRequest;
  transfer?: Transferable[];
};

class FakeWorker {
  static instances: FakeWorker[] = [];

  readonly url: URL;
  readonly options: WorkerOptions | undefined;
  readonly posted: Posted[] = [];
  onmessage: ((event: MessageEvent<SatelliteWorkerResponse>) => void) | null =
    null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  terminated = false;

  constructor(url: URL, options?: WorkerOptions) {
    this.url = url;
    this.options = options;
    FakeWorker.instances.push(this);
  }

  postMessage(message: SatelliteWorkerRequest, transfer?: Transferable[]) {
    this.posted.push({ message, transfer });
  }

  terminate() {
    this.terminated = true;
  }

  /** Deliver a message from the worker to the bridge. */
  emit(message: SatelliteWorkerResponse) {
    this.onmessage?.({ data: message } as MessageEvent<SatelliteWorkerResponse>);
  }

  get requests(): SatelliteWorkerRequest[] {
    return this.posted.map((entry) => entry.message);
  }
}

class FakeMediaQueryList {
  matches: boolean;
  private readonly listeners = new Set<
    (event: MediaQueryListEvent) => void
  >();

  constructor(matches: boolean) {
    this.matches = matches;
  }

  addEventListener(
    _type: string,
    listener: (event: MediaQueryListEvent) => void,
  ) {
    this.listeners.add(listener);
  }

  removeEventListener(
    _type: string,
    listener: (event: MediaQueryListEvent) => void,
  ) {
    this.listeners.delete(listener);
  }

  /** Simulate the query flipping to `matches`. */
  change(matches: boolean) {
    this.matches = matches;
    for (const listener of this.listeners) {
      listener({ matches } as MediaQueryListEvent);
    }
  }

  get listenerCount() {
    return this.listeners.size;
  }
}

class FakeResizeObserver {
  static instances: FakeResizeObserver[] = [];

  disconnected = false;

  constructor(private readonly callback: () => void) {
    FakeResizeObserver.instances.push(this);
  }

  observe() {}

  disconnect() {
    this.disconnected = true;
  }

  trigger() {
    this.callback();
  }
}

const mediaQueries = new Map<string, FakeMediaQueryList>();
const transferred: HTMLCanvasElement[] = [];
let reducedMotion = false;

function matchMedia(query: string): MediaQueryList {
  let mql = mediaQueries.get(query);
  if (!mql) {
    mql = new FakeMediaQueryList(
      query.includes("prefers-reduced-motion") ? reducedMotion : false,
    );
    mediaQueries.set(query, mql);
  }
  return mql as unknown as MediaQueryList;
}

/** The stand-in for a transferred canvas: the real one can only be transferred once. */
function offscreenOf(canvas: HTMLCanvasElement): OffscreenCanvas {
  return { __canvas: canvas } as unknown as OffscreenCanvas;
}

function transferControlToOffscreen(this: HTMLCanvasElement): OffscreenCanvas {
  if (transferred.includes(this)) {
    throw new Error("InvalidStateError: canvas already transferred");
  }
  transferred.push(this);
  return offscreenOf(this);
}

let container: HTMLDivElement;
let root: Root;

/** The component's own root element (the fixed, viewport-sized box). */
function backdrop(): HTMLElement {
  return container.firstElementChild as HTMLElement;
}

function setBackdropSize(width: number, height: number) {
  Object.defineProperty(backdrop(), "clientWidth", {
    configurable: true,
    value: width,
  });
  Object.defineProperty(backdrop(), "clientHeight", {
    configurable: true,
    value: height,
  });
}

function mount(props: SatelliteBackgroundProps = {}, strict = false) {
  const element = <SatelliteBackground {...props} />;
  act(() => {
    root.render(strict ? <StrictMode>{element}</StrictMode> : element);
  });
}

function initOf(worker: FakeWorker) {
  const init = worker.requests[0];
  if (init.type !== "init") throw new Error("first message is not init");
  return init;
}

beforeEach(() => {
  FakeWorker.instances = [];
  FakeResizeObserver.instances = [];
  mediaQueries.clear();
  transferred.length = 0;
  reducedMotion = false;
  vi.stubGlobal("Worker", FakeWorker);
  vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  vi.stubGlobal("matchMedia", matchMedia);
  Object.defineProperty(window, "devicePixelRatio", {
    configurable: true,
    value: 1,
  });
  HTMLCanvasElement.prototype.transferControlToOffscreen =
    transferControlToOffscreen;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("SatelliteBackground bridge", () => {
  it("hands a transferred canvas to a module worker with the resolved settings", () => {
    mount();

    expect(FakeWorker.instances).toHaveLength(1);
    const worker = FakeWorker.instances[0];
    expect(worker.url.pathname.endsWith("satellite.worker.ts")).toBe(true);
    expect(worker.options).toEqual({
      type: "module",
      name: "satellite-background",
    });

    const canvas = backdrop().querySelector("canvas");
    expect(canvas).not.toBeNull();
    expect(transferred).toEqual([canvas]);

    const init = initOf(worker);
    expect(init).toMatchObject({
      type: "init",
      width: 1,
      height: 1,
      devicePixelRatio: 1,
      reducedMotion: false,
    });
    expect(init.canvas).toEqual(offscreenOf(canvas as HTMLCanvasElement));
    expect(worker.posted[0].transfer).toEqual([init.canvas]);
    expect(init.settings.palette.background).toBe("#010409");
    expect(init.settings.trajectory.radius).toBe(1.22);

    // The sync effect sends the same settings again on the first render.
    expect(worker.requests[1]).toEqual({
      type: "settings",
      settings: init.settings,
    });
  });

  it("sends the resolved settings on every render", () => {
    mount();
    const worker = FakeWorker.instances[0];

    act(() => {
      root.render(<SatelliteBackground speed={2} colorScheme="light" />);
    });

    expect(worker.requests.at(-1)).toMatchObject({
      type: "settings",
      settings: { speed: 2, palette: { background: null } },
    });
  });

  it("forwards the container size and pixel ratio on resize", () => {
    mount();
    const worker = FakeWorker.instances[0];

    setBackdropSize(640, 360);
    act(() => {
      FakeResizeObserver.instances[0].trigger();
    });

    expect(worker.requests.at(-1)).toEqual({
      type: "resize",
      width: 640,
      height: 360,
      devicePixelRatio: 1,
    });
  });

  it("tracks device pixel ratio changes", () => {
    mount();
    const worker = FakeWorker.instances[0];
    const query = mediaQueries.get("(resolution: 1dppx)");
    expect(query).toBeDefined();

    Object.defineProperty(window, "devicePixelRatio", {
      configurable: true,
      value: 2,
    });
    act(() => {
      query?.change(false);
    });

    expect(worker.requests.at(-1)).toEqual({
      type: "resize",
      width: 1,
      height: 1,
      devicePixelRatio: 2,
    });
    expect(mediaQueries.has("(resolution: 2dppx)")).toBe(true);
  });

  it("forwards the reduced-motion preference", () => {
    reducedMotion = true;
    mount();
    const worker = FakeWorker.instances[0];
    expect(initOf(worker).reducedMotion).toBe(true);

    const query = mediaQueries.get("(prefers-reduced-motion: reduce)");
    expect(query).toBeDefined();
    act(() => {
      query?.change(false);
    });

    expect(worker.requests.at(-1)).toEqual({
      type: "motion",
      reducedMotion: false,
    });
  });

  it("records the backend the worker reports and warns about failures", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    mount();
    const worker = FakeWorker.instances[0];

    act(() => {
      worker.emit({ type: "ready", backend: "webgpu" });
    });
    expect(backdrop().dataset.satelliteBackend).toBe("webgpu");

    act(() => {
      worker.emit({ type: "error", message: "no backend" });
    });
    expect(warn).toHaveBeenCalledWith("satellite background:", "no backend");
  });

  it("terminates the worker and removes the canvas on unmount", () => {
    mount();
    const worker = FakeWorker.instances[0];
    const canvas = backdrop().querySelector("canvas");

    act(() => {
      root.unmount();
    });

    expect(worker.terminated).toBe(true);
    expect(canvas?.isConnected).toBe(false);
    expect(FakeResizeObserver.instances[0].disconnected).toBe(true);
    expect(
      mediaQueries.get("(prefers-reduced-motion: reduce)")?.listenerCount,
    ).toBe(0);
  });

  it("gives every effect run its own canvas (StrictMode double mount)", () => {
    mount({}, true);

    expect(FakeWorker.instances).toHaveLength(2);
    const [first, second] = FakeWorker.instances;
    expect(first.terminated).toBe(true);
    expect(second.terminated).toBe(false);
    expect(transferred).toHaveLength(2);
    expect(transferred[0]).not.toBe(transferred[1]);
    expect(backdrop().querySelectorAll("canvas")).toHaveLength(1);
    expect(backdrop().querySelector("canvas")).toBe(transferred[1]);
    expect(initOf(second).type).toBe("init");
  });

  it("shows the plain backdrop when OffscreenCanvas is unavailable", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    Reflect.deleteProperty(
      HTMLCanvasElement.prototype,
      "transferControlToOffscreen",
    );

    mount();

    expect(FakeWorker.instances).toHaveLength(0);
    const canvas = backdrop().querySelector("canvas");
    expect(canvas).not.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);

    act(() => {
      root.unmount();
    });
    expect(canvas?.isConnected).toBe(false);
  });
});
