// @vitest-environment jsdom
import { act, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { KaraokeLineRecord } from "@/api/karaoke/data";
import { createBuiltInSong, type DemoSong } from "@/api/karaoke/demo";
import {
  useKaraokeSong,
  useLoopbackKaraoke,
  type KaraokeSongLoad,
  type LoopbackKaraoke,
} from "./useLoopbackKaraoke";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT =
  true;

// The session is the subject of the hook tests, not the subject of the
// transport tests: the real one is exercised in loopback.test.ts, here a
// double records what the hook asks of it.
const mocks = vi.hoisted(() => ({
  sessions: [] as FakeSession[],
  load: vi.fn(),
}));

interface FakeSession {
  song: DemoSong;
  started: number;
  disposed: number;
  calls: string[];
  snapshot: unknown;
  listeners: Set<() => void>;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => unknown;
  start: () => void;
  dispose: () => void;
  play: () => void;
  pause: () => void;
  stop: () => void;
  seek: (at: number) => void;
  setMuted: (muted: boolean) => void;
}

vi.mock("@/api/karaoke/demo/loopback", () => {
  class Session implements FakeSession {
    song: DemoSong;
    started = 0;
    disposed = 0;
    calls: string[] = [];
    snapshot: unknown = { generation: mocks.sessions.length };
    listeners = new Set<() => void>();

    constructor(song: DemoSong) {
      this.song = song;
      mocks.sessions.push(this);
    }
    subscribe = (listener: () => void) => {
      this.listeners.add(listener);
      return () => {
        this.listeners.delete(listener);
      };
    };
    getSnapshot = () => this.snapshot;
    start = () => {
      this.started += 1;
    };
    dispose = () => {
      this.disposed += 1;
      this.listeners.clear();
    };
    play = () => this.calls.push("play");
    pause = () => this.calls.push("pause");
    stop = () => this.calls.push("stop");
    seek = (at: number) => this.calls.push(`seek:${at}`);
    setMuted = (muted: boolean) => this.calls.push(`mute:${muted}`);
  }
  return {
    EMPTY_LOOPBACK_SNAPSHOT: { generation: -1 },
    LoopbackKaraokeSession: Session,
  };
});

vi.mock("@/api/karaoke/data/lyricsFile", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/karaoke/data/lyricsFile")>()),
  loadLyricsFile: mocks.load,
}));

const FILE_LINES: KaraokeLineRecord[] = [
  {
    type: "line",
    id: "l1",
    start: 3.2,
    text: "甲乙",
    anchors: [{ t: 4, p: 2 }],
    cue: { at: 0, out: [1, 2] },
  },
];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  mocks.sessions.length = 0;
  mocks.load.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

function mount(element: React.ReactNode): void {
  act(() => {
    root.render(element);
  });
}

function freshRoot(): void {
  container.remove();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
}

/** Renders a hook and keeps its latest result where the test can reach it. */
function harness<T>(use: () => T): { current: T | null; Probe: () => null } {
  const result: { current: T | null; Probe: () => null } = {
    current: null,
    Probe: () => {
      result.current = use();
      return null;
    },
  };
  return result;
}

async function settle(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

describe("useLoopbackKaraoke", () => {
  function withSong() {
    const song = createBuiltInSong();
    const result = harness<LoopbackKaraoke>(() => useLoopbackKaraoke(song));
    return { song, Probe: result.Probe, current: result };
  }

  it("creates and starts one session per mount", () => {
    const { Probe, song } = withSong();
    mount(<Probe />);
    expect(mocks.sessions).toHaveLength(1);
    expect(mocks.sessions[0].song).toBe(song);
    expect(mocks.sessions[0].started).toBe(1);
    expect(mocks.sessions[0].disposed).toBe(0);
  });

  it("under Strict Mode disposes the first session and lives on the second", () => {
    const { Probe } = withSong();
    mount(
      <StrictMode>
        <Probe />
      </StrictMode>,
    );
    expect(mocks.sessions).toHaveLength(2);
    expect(mocks.sessions.map((each) => each.started)).toEqual([1, 1]);
    expect(mocks.sessions.map((each) => each.disposed)).toEqual([1, 0]);

    act(() => root.unmount());
    expect(mocks.sessions.map((each) => each.disposed)).toEqual([1, 1]);
  });

  it("disposes every session across repeated mounts", () => {
    const { Probe } = withSong();
    act(() => root.unmount());
    for (let i = 0; i < 4; i++) {
      freshRoot();
      mount(
        <StrictMode>
          <Probe />
        </StrictMode>,
      );
      act(() => root.unmount());
    }
    expect(mocks.sessions).toHaveLength(8);
    expect(mocks.sessions.every((each) => each.disposed === 1)).toBe(true);
    expect(mocks.sessions.every((each) => each.listeners.size === 0)).toBe(true);
  });

  it("replaces the session when the song changes", () => {
    const first = createBuiltInSong();
    let song = first;
    function Probe() {
      const result = useLoopbackKaraoke(song);
      return <span>{result.session === null ? "none" : "live"}</span>;
    }
    mount(<Probe />);
    expect(container.textContent).toBe("live");
    expect(mocks.sessions[0].song).toBe(first);

    song = { ...first, lyrics: { ...first.lyrics, id: "another" } };
    mount(<Probe />);
    expect(mocks.sessions).toHaveLength(2);
    expect(mocks.sessions[0].disposed).toBe(1);
    expect(mocks.sessions[1].song.lyrics.id).toBe("another");
    expect(mocks.sessions[1].disposed).toBe(0);
  });

  it("has no session without a song", () => {
    const result = harness<LoopbackKaraoke>(() => useLoopbackKaraoke(null));
    mount(<result.Probe />);
    expect(mocks.sessions).toHaveLength(0);
    expect(result.current?.session).toBeNull();
  });

  it("routes the transport commands to the live session", () => {
    const { Probe, current } = withSong();
    mount(<Probe />);
    act(() => {
      current.current?.play();
      current.current?.pause();
      current.current?.stop();
      current.current?.seek(12.5);
      current.current?.setMuted(true);
    });
    expect(mocks.sessions[0].calls).toEqual([
      "play",
      "pause",
      "stop",
      "seek:12.5",
      "mute:true",
    ]);
    expect(current.current?.snapshot).toEqual({ generation: 0 });

    // After unmount the commands have nothing to talk to.
    act(() => root.unmount());
    current.current?.play();
    expect(mocks.sessions[0].calls).toHaveLength(5);
  });
});

describe("useKaraokeSong", () => {
  function loading(url: string | null) {
    const result = harness<KaraokeSongLoad>(() => useKaraokeSong(url));
    mount(<result.Probe />);
    return result;
  }

  it("plays the built-in song when no URL is given", () => {
    const result = loading(null);
    expect(result.current).toEqual({ status: "builtin" });
    expect(mocks.load).not.toHaveBeenCalled();
  });

  it("loads the lyric file at the URL and builds a song from it", async () => {
    mocks.load.mockResolvedValue({
      ok: true,
      file: { id: "file-1", title: "File", lines: FILE_LINES },
    });
    const result = loading("/private/song.json");
    expect(result.current).toEqual({ status: "loading" });
    expect(mocks.load).toHaveBeenCalledWith(
      "/private/song.json",
      expect.any(AbortSignal),
    );

    await settle();
    expect(result.current?.status).toBe("ready");
    if (result.current?.status !== "ready") return;
    expect(result.current.song.lyrics.id).toBe("file-1");
    expect(result.current.song.lyrics.title).toBe("File");
    expect(result.current.song.lyrics.lines).toEqual(FILE_LINES);
    expect(result.current.song.melody).toHaveLength(1);
  });

  it("reports a file that could not be loaded", async () => {
    mocks.load.mockResolvedValue({ ok: false, reason: "http", status: 404 });
    const result = loading("/missing.json");
    await settle();
    expect(result.current).toEqual({
      status: "error",
      failure: { ok: false, reason: "http", status: 404 },
    });
  });

  it("reports a network failure", async () => {
    mocks.load.mockRejectedValue(new TypeError("failed to fetch"));
    const result = loading("/private/song.json");
    await settle();
    expect(result.current).toEqual({
      status: "error",
      failure: { reason: "network" },
    });
  });

  it("aborts the request on unmount", () => {
    mocks.load.mockReturnValue(new Promise(() => {}));
    loading("/private/song.json");
    const signal = mocks.load.mock.calls[0][1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    act(() => root.unmount());
    expect(signal.aborted).toBe(true);
  });

  it("ignores a response that arrives after the URL changed", async () => {
    const first: { finish?: (value: unknown) => void } = {};
    mocks.load.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          first.finish = resolve;
        }),
    );
    mocks.load.mockResolvedValueOnce({
      ok: true,
      file: { id: "second", title: null, lines: FILE_LINES },
    });

    let url: string | null = "/first.json";
    const result = harness<KaraokeSongLoad>(() => useKaraokeSong(url));
    mount(<result.Probe />);
    url = "/second.json";
    mount(<result.Probe />);
    expect(result.current).toEqual({ status: "loading" });

    await settle();
    expect(result.current?.status).toBe("ready");
    if (result.current?.status !== "ready") return;
    expect(result.current.song.lyrics.id).toBe("second");

    // The first request was cancelled; whatever it answers now is stale.
    first.finish?.({
      ok: true,
      file: { id: "first", title: null, lines: FILE_LINES },
    });
    await settle();
    if (result.current?.status !== "ready") return;
    expect(result.current.song.lyrics.id).toBe("second");
  });

  it("under Strict Mode keeps one request alive", async () => {
    mocks.load.mockResolvedValue({
      ok: true,
      file: { id: "file-1", title: null, lines: FILE_LINES },
    });
    const result = harness<KaraokeSongLoad>(() => useKaraokeSong("/x.json"));
    mount(
      <StrictMode>
        <result.Probe />
      </StrictMode>,
    );
    expect(mocks.load).toHaveBeenCalledTimes(2);
    const signals = mocks.load.mock.calls.map((call) => call[1] as AbortSignal);
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false]);

    await settle();
    expect(result.current?.status).toBe("ready");
  });
});
