"use client";

import { useEffect, useRef } from "react";
import { Box } from "@mui/material";
import { useColorScheme } from "@mui/material/styles";
import type {
  SatelliteWorkerRequest,
  SatelliteWorkerResponse,
} from "./protocol";
import {
  resolveSettings,
  type ResolvedSettings,
  type SatelliteBackgroundProps,
} from "./types";

// ---------------------------------------------------------------------------
// SatelliteBackground — a fixed, viewport-sized backdrop that shows Earth as
// seen from a satellite flying a configurable orbit. This component is only
// the bridge: it owns the container, hands a canvas to the satellite worker
// (see satellite.worker.ts) and forwards every prop, the container size, the
// device pixel ratio and the OS reduced-motion preference to it. The scene,
// its procedural surface and its frame loop all run in the worker, rendered
// with WebGPURenderer into the transferred OffscreenCanvas.
//
// The component is fully controlled: every prop is re-resolved on each React
// render and sent to the live scene (no remount on config change).
//
// Example:
//   <SatelliteBackground
//     trajectory={{ radius: 2.1, inclinationDeg: 63, periodSeconds: 120 }}
//     orientation={{ mode: "prograde", up: "radial" }}
//     camera={{ offsetDeg: { pitch: 18, yaw: 0, roll: 0 } }}
//     speed={1.5}
//   />
// ---------------------------------------------------------------------------

/** Call `onChange` whenever the device pixel ratio changes (zoom, monitor switch). */
function watchDevicePixelRatio(onChange: () => void): () => void {
  let query: MediaQueryList | null = null;
  const handler = () => {
    query?.removeEventListener("change", handler);
    query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    query.addEventListener("change", handler);
    onChange();
  };
  query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
  query.addEventListener("change", handler);
  return () => query?.removeEventListener("change", handler);
}

export default function SatelliteBackground(props: SatelliteBackgroundProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const workerRef = useRef<Worker | null>(null);

  // Follow the site's MUI color scheme unless the prop pins one. The scheme
  // is undefined during SSR and the hydration render; the site default
  // (InitColorSchemeScript in app/layout.tsx) is dark.
  const { mode: schemeMode, systemMode } = useColorScheme();
  const mode: "dark" | "light" =
    props.colorScheme ??
    (schemeMode === "system" ? systemMode : schemeMode) ??
    "dark";

  // Re-resolved on every render (a cheap object assembly); the sync effect
  // below sends it to the worker, so toggling the site's color scheme
  // re-themes the background without a remount. The ref only hands the FIRST
  // render's settings to the mount effect for the init message (writing
  // refs during render is not allowed).
  const settings = resolveSettings(props, mode);
  const settingsRef = useRef<ResolvedSettings>(settings);
  const scrim = settings.scrim;

  // Bridge setup (mount only). Declared before the settings sync effect
  // below so the worker exists by the time props are first sent.
  useEffect(() => {
    const container = containerRef.current;
    const initialSettings = settingsRef.current;
    if (!container) return;

    // A fresh canvas per effect run: transferControlToOffscreen() works once
    // per canvas, and StrictMode's double mount reuses DOM nodes.
    const canvas = document.createElement("canvas");
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    container.appendChild(canvas);
    delete container.dataset.satelliteBackend;

    if (typeof canvas.transferControlToOffscreen !== "function" || typeof Worker === "undefined") {
      console.warn(
        "satellite background: OffscreenCanvas in workers is unavailable, showing the plain backdrop",
      );
      return () => {
        canvas.remove();
      };
    }

    const worker = new Worker(new URL("./satellite.worker.ts", import.meta.url), {
      type: "module",
      name: "satellite-background",
    });
    workerRef.current = worker;
    worker.onmessage = (event: MessageEvent<SatelliteWorkerResponse>) => {
      const message = event.data;
      if (message.type === "ready") {
        container.dataset.satelliteBackend = message.backend;
      } else {
        console.warn("satellite background:", message.message);
      }
    };
    worker.onerror = (event) => {
      console.warn("satellite background worker failed:", event.message);
    };

    const post = (message: SatelliteWorkerRequest) => {
      worker.postMessage(message);
    };
    const postSize = () => {
      post({
        type: "resize",
        width: Math.max(1, container.clientWidth),
        height: Math.max(1, container.clientHeight),
        devicePixelRatio: window.devicePixelRatio || 1,
      });
    };

    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    const onMotionChange = (event: MediaQueryListEvent) => {
      post({ type: "motion", reducedMotion: event.matches });
    };
    motionQuery.addEventListener("change", onMotionChange);

    const offscreen = canvas.transferControlToOffscreen();
    const init: SatelliteWorkerRequest = {
      type: "init",
      canvas: offscreen,
      settings: initialSettings,
      width: Math.max(1, container.clientWidth),
      height: Math.max(1, container.clientHeight),
      devicePixelRatio: window.devicePixelRatio || 1,
      reducedMotion: motionQuery.matches,
    };
    worker.postMessage(init, [offscreen]);

    const resizeObserver = new ResizeObserver(postSize);
    resizeObserver.observe(container);
    const stopPixelRatioWatch = watchDevicePixelRatio(postSize);

    return () => {
      resizeObserver.disconnect();
      stopPixelRatioWatch();
      motionQuery.removeEventListener("change", onMotionChange);
      worker.terminate();
      workerRef.current = null;
      canvas.remove();
    };
  }, []);

  // Controlled props: send the current settings on every render (the mount
  // effect above reads settingsRef for the init message).
  useEffect(() => {
    const message: SatelliteWorkerRequest = { type: "settings", settings };
    workerRef.current?.postMessage(message);
  });

  return (
    <Box
      ref={containerRef}
      aria-hidden
      className={props.className}
      sx={{
        // Fixed to the viewport: exact viewport dimensions, unaffected by
        // scrolling. zIndex -1 keeps the whole page stack above it, and
        // pointer-events none keeps it from swallowing clicks.
        position: "fixed",
        top: 0,
        left: 0,
        width: "100vw",
        // dvh where supported so mobile URL-bar collapse doesn't leave a gap;
        // vh as the fallback.
        height: ["100vh", "100dvh"],
        zIndex: -1,
        overflow: "hidden",
        pointerEvents: "none",
        // Only a pre-mount fallback: the canvas covers the container. Dark in
        // the dark scheme; transparent in the bright scheme, where both the
        // canvas's deep space and this layer let the page background through.
        bgcolor: mode === "light" ? "transparent" : "#000",
      }}
      style={props.style}
    >
      {scrim > 0 ? (
        <Box
          sx={{
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            // Positioned above the statically-placed canvas so foreground copy
            // stays readable without hiding the scene. Color follows the
            // palette: black in the dark scheme, white in the bright one.
            zIndex: 1,
            bgcolor: `rgba(${settings.palette.scrimColor}, ${scrim})`,
          }}
        />
      ) : null}
    </Box>
  );
}
