"use client";

import { memo, useState, useSyncExternalStore } from "react";
import PauseIcon from "@mui/icons-material/Pause";
import PlayArrowIcon from "@mui/icons-material/PlayArrow";
import StopIcon from "@mui/icons-material/Stop";
import {
  Box,
  Button,
  Chip,
  FormControlLabel,
  Paper,
  Slider,
  Stack,
  Switch,
  TextField,
  Typography,
} from "@mui/material";
import { useTranslation } from "react-i18next";
import { getServerSnapshot } from "@/api/karaoke/data";
import type {
  DemoSong,
  LoopbackKaraokeSession,
  LoopbackSnapshot,
} from "@/api/karaoke/demo";
import { usePolled } from "./usePolled";

const noopSubscribe = (): (() => void) => () => {};

export interface TransportControlsProps {
  readonly song: DemoSong;
  readonly session: LoopbackKaraokeSession | null;
  readonly snapshot: LoopbackSnapshot;
  readonly onPlay: () => void;
  readonly onPause: () => void;
  readonly onStop: () => void;
  readonly onSeek: (at: number) => void;
  readonly muted: boolean;
  readonly onMutedChange: (muted: boolean) => void;
  readonly overlayMounted: boolean;
  readonly onOverlayMountedChange: (mounted: boolean) => void;
  readonly maxLines: number;
  readonly onMaxLinesChange: (lines: number) => void;
  readonly locked: boolean;
  readonly onLockedChange: (locked: boolean) => void;
}

/** m:ss.t, the way a player shows a position. */
export function formatTime(seconds: number): string {
  const tenths = Math.floor(Math.max(0, seconds) * 10);
  const minutes = Math.floor(tenths / 600);
  const rest = Math.floor((tenths % 600) / 10);
  return `${minutes}:${String(rest).padStart(2, "0")}.${tenths % 10}`;
}

// The position is polled ten times a second while playing. The three
// groups below do not depend on it, so they are memoised: a position
// tick re-renders the position and the slider, nothing else.

const TransportButtons = memo(function TransportButtons({
  session,
  snapshot,
  onPlay,
  onPause,
  onStop,
}: {
  readonly session: LoopbackKaraokeSession | null;
  readonly snapshot: LoopbackSnapshot;
  readonly onPlay: () => void;
  readonly onPause: () => void;
  readonly onStop: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
      <Button
        variant="contained"
        startIcon={<PlayArrowIcon />}
        onClick={onPlay}
        disabled={session === null || snapshot.transport === "playing" || snapshot.preparing}
        data-testid="play"
      >
        {t("karaokeDemo.play")}
      </Button>
      <Button
        variant="outlined"
        startIcon={<PauseIcon />}
        onClick={onPause}
        disabled={session === null || snapshot.transport !== "playing"}
        data-testid="pause"
      >
        {t("karaokeDemo.pause")}
      </Button>
      <Button
        variant="outlined"
        startIcon={<StopIcon />}
        onClick={onStop}
        disabled={
          session === null ||
          (snapshot.transport === "idle" && !snapshot.preparing)
        }
        data-testid="stop"
      >
        {t("karaokeDemo.stop")}
      </Button>
    </Stack>
  );
});

const Jumps = memo(function Jumps({
  song,
  session,
  onSeek,
}: {
  readonly song: DemoSong;
  readonly session: LoopbackKaraokeSession | null;
  readonly onSeek: (at: number) => void;
}) {
  const { t } = useTranslation();
  const [target, setTarget] = useState("");
  const jump = (raw: string) => {
    const at = Number(raw);
    if (raw.trim() === "" || !Number.isFinite(at)) return;
    onSeek(at);
  };

  return (
    <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap" }}>
      <Typography variant="body2" color="text.secondary">
        {t("karaokeDemo.jump")}
      </Typography>
      {song.lyrics.landmarks.map((landmark, i) => (
        <Chip
          key={`${landmark.kind}-${i}`}
          size="small"
          label={
            landmark.kind === "intro"
              ? t("karaokeDemo.landmark.intro")
              : t("karaokeDemo.landmark.chorus", { n: i })
          }
          onClick={() => onSeek(landmark.at)}
          disabled={session === null}
          data-testid={`landmark-${landmark.kind}-${i}`}
        />
      ))}
      <Box sx={{ flexGrow: 1 }} />
      <TextField
        size="small"
        type="number"
        label={t("karaokeDemo.seekTo")}
        value={target}
        onChange={(event) => setTarget(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") jump(target);
        }}
        disabled={session === null}
        slotProps={{ htmlInput: { min: 0, max: song.lyrics.duration, step: 0.01 } }}
        sx={{ width: 130 }}
        data-testid="seek-input"
      />
      <Button
        size="small"
        onClick={() => jump(target)}
        disabled={session === null}
        data-testid="seek-go"
      >
        {t("karaokeDemo.go")}
      </Button>
    </Stack>
  );
});

const DisplayOptions = memo(function DisplayOptions({
  muted,
  onMutedChange,
  overlayMounted,
  onOverlayMountedChange,
  maxLines,
  onMaxLinesChange,
  locked,
  onLockedChange,
}: {
  readonly muted: boolean;
  readonly onMutedChange: (muted: boolean) => void;
  readonly overlayMounted: boolean;
  readonly onOverlayMountedChange: (mounted: boolean) => void;
  readonly maxLines: number;
  readonly onMaxLinesChange: (lines: number) => void;
  readonly locked: boolean;
  readonly onLockedChange: (locked: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <Stack direction="row" spacing={2} sx={{ flexWrap: "wrap" }}>
      <FormControlLabel
        control={
          <Switch
            size="small"
            checked={muted}
            onChange={(event) => onMutedChange(event.target.checked)}
          />
        }
        label={t("karaokeDemo.mute")}
        data-testid="mute"
      />
      <FormControlLabel
        control={
          <Switch
            size="small"
            checked={overlayMounted}
            onChange={(event) => onOverlayMountedChange(event.target.checked)}
          />
        }
        label={t("karaokeDemo.overlay")}
        data-testid="overlay"
      />
      <FormControlLabel
        control={
          <Switch
            size="small"
            checked={maxLines >= 2}
            onChange={(event) => onMaxLinesChange(event.target.checked ? 2 : 1)}
          />
        }
        label={t("karaokeDemo.secondLine")}
        data-testid="second-line"
      />
      <FormControlLabel
        control={
          <Switch
            size="small"
            checked={locked}
            onChange={(event) => onLockedChange(event.target.checked)}
          />
        }
        label={t("karaokeDemo.lock")}
        data-testid="lock"
      />
    </Stack>
  );
});

/** The demo's player: transport buttons, position, jumps and display options. */
export default function TransportControls({
  song,
  session,
  snapshot,
  onPlay,
  onPause,
  onStop,
  onSeek,
  muted,
  onMutedChange,
  overlayMounted,
  onOverlayMountedChange,
  maxLines,
  onMaxLinesChange,
  locked,
  onLockedChange,
}: TransportControlsProps) {
  const { t } = useTranslation();
  const playing = snapshot.transport === "playing";
  // Where the song is heard, and drawn: the receiver's clock.
  const store = session?.receiver.store ?? null;
  // The receiver's state, which changes on a pause, a stop or a seek.
  const heard = useSyncExternalStore(
    store === null ? noopSubscribe : store.subscribe,
    store === null ? getServerSnapshot : store.getSnapshot,
    getServerSnapshot,
  );
  const time = usePolled(
    () => store?.time() ?? 0,
    playing ? 100 : 500,
    // Keyed by that state: a change makes a new store, which reads the
    // position at once, so the readout and the slider never trail the
    // transport by up to one tick.
    heard,
  );
  // While the slider is being dragged it shows the dragged position, not
  // the clock; the seek happens once, on release.
  const [dragging, setDragging] = useState<number | null>(null);

  return (
    <Paper sx={{ p: 2 }}>
      <Stack spacing={2}>
        <Stack direction="row" spacing={1} sx={{ alignItems: "center", flexWrap: "wrap" }}>
          <TransportButtons
            session={session}
            snapshot={snapshot}
            onPlay={onPlay}
            onPause={onPause}
            onStop={onStop}
          />
          <Typography
            sx={{ ml: "auto", fontVariantNumeric: "tabular-nums" }}
            data-testid="time"
          >
            {formatTime(dragging ?? time)} / {formatTime(song.lyrics.duration)}
          </Typography>
        </Stack>

        <Slider
          size="small"
          min={0}
          max={song.lyrics.duration}
          step={0.01}
          value={dragging ?? time}
          disabled={session === null}
          onChange={(_, value) => setDragging(value as number)}
          onChangeCommitted={(_, value) => {
            setDragging(null);
            onSeek(value as number);
          }}
          valueLabelDisplay="auto"
          valueLabelFormat={formatTime}
          aria-label={t("karaokeDemo.seek")}
        />

        <Jumps song={song} session={session} onSeek={onSeek} />
        <DisplayOptions
          muted={muted}
          onMutedChange={onMutedChange}
          overlayMounted={overlayMounted}
          onOverlayMountedChange={onOverlayMountedChange}
          maxLines={maxLines}
          onMaxLinesChange={onMaxLinesChange}
          locked={locked}
          onLockedChange={onLockedChange}
        />
      </Stack>
    </Paper>
  );
}
