import { createSatelliteEngine, type SatelliteEngine } from "./engine";
import type {
  SatelliteWorkerRequest,
  SatelliteWorkerResponse,
} from "./protocol";

// ---------------------------------------------------------------------------
// Satellite worker: owns the transferred OffscreenCanvas and the engine that
// renders into it. The main thread (SatelliteBackground.tsx) only sends
// settings, size and flags; nothing here touches the DOM.
// ---------------------------------------------------------------------------

const scope = globalThis as unknown as {
  onmessage: ((event: MessageEvent<SatelliteWorkerRequest>) => void) | null;
  postMessage: (message: SatelliteWorkerResponse) => void;
};

let ready: Promise<SatelliteEngine | null> | null = null;

scope.onmessage = (event) => {
  const message = event.data;

  if (message.type === "init") {
    // Resolves to null when the renderer cannot start (neither WebGPU nor
    // WebGL 2 available): the failure is reported once and later messages
    // are dropped.
    ready = createSatelliteEngine(message).then(
      (engine) => {
        scope.postMessage({ type: "ready", backend: engine.backend });
        return engine;
      },
      (error: unknown) => {
        scope.postMessage({
          type: "error",
          message: error instanceof Error ? error.message : String(error),
        });
        return null;
      },
    );
    return;
  }

  // Messages that arrive before init() resolves are applied in order, right
  // after it.
  void ready?.then((engine) => {
    if (!engine) return;
    switch (message.type) {
      case "settings":
        engine.applySettings(message.settings);
        break;
      case "resize":
        engine.resize(message.width, message.height, message.devicePixelRatio);
        break;
      case "motion":
        engine.setReducedMotion(message.reducedMotion);
        break;
    }
  });
};
