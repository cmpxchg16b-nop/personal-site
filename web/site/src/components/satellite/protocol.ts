import type { ResolvedSettings } from "./types";

// ---------------------------------------------------------------------------
// Messages between the SatelliteBackground bridge (main thread) and the
// satellite worker. Everything is plain data: the settings object is
// structured-cloned on every postMessage, and the canvas travels once, with
// the init message, as a transfer.
// ---------------------------------------------------------------------------

/** The backend WebGPURenderer actually initialized. */
export type SatelliteBackend = "webgpu" | "webgl2";

export type SatelliteWorkerRequest =
  | {
      type: "init";
      /** The transferred canvas; the worker renders into it for its whole life. */
      canvas: OffscreenCanvas;
      settings: ResolvedSettings;
      /** Container size in CSS pixels. */
      width: number;
      height: number;
      devicePixelRatio: number;
      reducedMotion: boolean;
    }
  | { type: "settings"; settings: ResolvedSettings }
  | {
      type: "resize";
      /** Container size in CSS pixels. */
      width: number;
      height: number;
      devicePixelRatio: number;
    }
  | { type: "motion"; reducedMotion: boolean };

export type SatelliteWorkerResponse =
  | { type: "ready"; backend: SatelliteBackend }
  | { type: "error"; message: string };
