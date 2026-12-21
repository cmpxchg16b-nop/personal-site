"use client";

// The karaoke lyric demo: a loopback WebRTC pair in one page. A simulated
// music source sends its audio on an audio track and its lyric records on
// a DataChannel; the receiver plays the audio through an AudioContext and
// the overlay draws the lyrics from the receiver's clock.
//
// The page itself only wires things together — the overlay, the session
// hook and the three panels below are all separate pieces.

import { useState } from "react";
import { useSearchParams } from "next/navigation";
import { Alert, Box, LinearProgress, Stack, Typography } from "@mui/material";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import {
  KaraokeLyricsPlayer,
  readRememberedPlacement,
  useBuiltInSong,
  useKaraokeSong,
  useLoopbackKaraoke,
} from "@/components/karaoke";
import DiagnosticsPanel from "@/components/karaoke/demo/DiagnosticsPanel";
import RecordLog from "@/components/karaoke/demo/RecordLog";
import TransportControls from "@/components/karaoke/demo/TransportControls";
import type { LyricsLoadFailure } from "@/api/karaoke/data";

function loadErrorText(t: TFunction, failure: LyricsLoadFailure): string {
  switch (failure.reason) {
    case "invalid-url":
      return t("karaokeDemo.loadError.invalidUrl");
    case "http":
      return t("karaokeDemo.loadError.http", { status: failure.status });
    case "too-large":
      return t("karaokeDemo.loadError.tooLarge");
    case "format":
      return t("karaokeDemo.loadError.format", { detail: failure.detail });
    case "network":
      return t("karaokeDemo.loadError.network");
  }
}

export default function KaraokeDemoPage() {
  const { t } = useTranslation();
  // The lyric data to play: whatever `?lyrics=<url>` points at, else the
  // built-in demo song.
  const lyricsUrl = useSearchParams().get("lyrics");
  const builtIn = useBuiltInSong();
  const load = useKaraokeSong(lyricsUrl);
  const song =
    load.status === "ready"
      ? load.song
      : load.status === "builtin"
        ? builtIn
        : null;
  const karaoke = useLoopbackKaraoke(song);

  const [muted, setMuted] = useState(false);
  const [overlayMounted, setOverlayMounted] = useState(true);
  const [maxLines, setMaxLines] = useState(2);
  // The page owns the lock (the switch and the overlay's button share
  // it), so it starts from the lock the overlay remembered.
  const [locked, setLocked] = useState(
    () => readRememberedPlacement()?.locked ?? false,
  );

  return (
    <Box
      sx={{
        // A stand-in for a desktop wallpaper: the lyric overlay floats at
        // the bottom of the viewport, over whatever is behind it.
        minHeight: "calc(100vh - 140px)",
        p: { xs: 2, md: 3 },
        borderRadius: 2,
        background:
          "linear-gradient(160deg, #16324f 0%, #3b2a63 48%, #a13d63 100%)",
        // Room at the bottom for the overlay, so it never covers controls.
        pb: { xs: 22, md: 26 },
      }}
    >
      <Typography variant="h4" component="h1" sx={{ color: "common.white" }}>
        {t("karaokeDemo.title")}
      </Typography>
      <Typography sx={{ color: "rgba(255,255,255,0.78)", mt: 1, maxWidth: 720 }}>
        {t("karaokeDemo.subtitle")}
      </Typography>

      {load.status === "loading" && <LinearProgress sx={{ mt: 3 }} />}
      {load.status === "error" && (
        <Alert severity="error" sx={{ mt: 3 }} data-testid="load-error">
          {loadErrorText(t, load.failure)}
        </Alert>
      )}

      {song !== null && (
        <Stack spacing={2} sx={{ mt: 3, maxWidth: 960 }}>
          <TransportControls
            song={song}
            session={karaoke.session}
            snapshot={karaoke.snapshot}
            onPlay={karaoke.play}
            onPause={karaoke.pause}
            onStop={karaoke.stop}
            onSeek={karaoke.seek}
            muted={muted}
            onMutedChange={(value) => {
              setMuted(value);
              karaoke.setMuted(value);
            }}
            overlayMounted={overlayMounted}
            onOverlayMountedChange={setOverlayMounted}
            maxLines={maxLines}
            onMaxLinesChange={setMaxLines}
            locked={locked}
            onLockedChange={setLocked}
          />
          <DiagnosticsPanel
            session={karaoke.session}
            song={song}
            snapshot={karaoke.snapshot}
          />
          <RecordLog session={karaoke.session} />
          <Typography variant="caption" sx={{ color: "rgba(255,255,255,0.7)" }}>
            {t("karaokeDemo.lyricsUrlHint", { title: song.lyrics.title })}
          </Typography>
        </Stack>
      )}

      {overlayMounted && (
        <KaraokeLyricsPlayer
          source={karaoke.session?.source ?? null}
          maxLines={maxLines}
          label={t("karaokeDemo.overlayLabel")}
          locked={locked}
          onLockedChange={setLocked}
          lockLabel={t("karaokeDemo.lockLabel")}
          resetLabel={t("karaokeDemo.resetLabel")}
        />
      )}
    </Box>
  );
}
