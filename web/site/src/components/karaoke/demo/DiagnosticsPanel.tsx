"use client";

import {
  Box,
  Chip,
  LinearProgress,
  Paper,
  Stack,
  Typography,
} from "@mui/material";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type {
  DemoSong,
  LoopbackKaraokeSession,
  LoopbackSnapshot,
} from "@/api/karaoke/demo";
import { AudioSpectrum } from "@/components/chat/AudioSpectrum";
import { usePolled } from "./usePolled";

export interface DiagnosticsPanelProps {
  readonly session: LoopbackKaraokeSession | null;
  readonly song: DemoSong;
  readonly snapshot: LoopbackSnapshot;
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Box sx={{ display: "flex", justifyContent: "space-between", gap: 2 }}>
      <Typography variant="body2" color="text.secondary">
        {label}
      </Typography>
      <Typography
        variant="body2"
        sx={{ fontVariantNumeric: "tabular-nums", textAlign: "right" }}
      >
        {children}
      </Typography>
    </Box>
  );
}

function ms(seconds: number): string {
  return `${(seconds * 1000).toFixed(1)} ms`;
}

/**
 * What the receiver actually gets: connection and transport state, the
 * AudioContext's reading of the received audio, and the clocks. Polled a
 * few times a second — the values are text, not animation.
 */
export default function DiagnosticsPanel({
  session,
  song,
  snapshot,
}: DiagnosticsPanelProps) {
  const { t } = useTranslation();
  const diag = usePolled(() => session?.diagnostics() ?? null, 200, session);
  // The analyser appears with the AudioContext; the next poll picks it up.
  const analyser = session?.receiver.audio.analyser ?? null;
  const expected = diag === null ? null : song.melodyAt(diag.lyricTime);
  const pitchMatches =
    diag !== null &&
    expected !== null &&
    diag.dominantHz > 0 &&
    Math.abs(diag.dominantHz - expected.hz) <= expected.hz * 0.03;

  const statusColor = (good: boolean, bad = false): "success" | "error" | "default" =>
    good ? "success" : bad ? "error" : "default";
  const audioStatus =
    diag?.audioState === "running"
      ? "running"
      : diag?.audioState === "suspended"
        ? "suspended"
        : "none";

  return (
    <Paper sx={{ p: 2 }}>
      <Stack spacing={2}>
        <Stack direction="row" spacing={1} sx={{ flexWrap: "wrap" }}>
          <Chip
            size="small"
            color={statusColor(
              snapshot.connection === "connected",
              snapshot.connection === "failed" || snapshot.connection === "closed",
            )}
            label={t(`karaokeDemo.status.connection.${snapshot.connection}`)}
            data-testid="status-connection"
          />
          <Chip
            size="small"
            color={statusColor(snapshot.channelOpen)}
            label={t(
              `karaokeDemo.status.channel.${snapshot.channelOpen ? "open" : "closed"}`,
            )}
            data-testid="status-channel"
          />
          <Chip
            size="small"
            color={statusColor(playing(snapshot), false)}
            label={
              snapshot.preparing
                ? t("karaokeDemo.status.transport.preparing")
                : t(`karaokeDemo.status.transport.${snapshot.transport}`)
            }
            data-testid="status-transport"
          />
          <Chip
            size="small"
            color={statusColor(diag?.audioState === "running")}
            label={t(`karaokeDemo.status.audio.${audioStatus}`)}
            data-testid="status-audio"
          />
        </Stack>

        <Box>
          <AudioSpectrum analyser={analyser} height={56} />
          <LinearProgress
            variant="determinate"
            value={Math.min(100, (diag?.rms ?? 0) * 400)}
            aria-label={t("karaokeDemo.diagnostics.level")}
            sx={{ mt: 1, height: 4, borderRadius: 2 }}
          />
        </Box>

        {diag !== null && (
          <Box
            sx={{
              display: "grid",
              gap: 2,
              gridTemplateColumns: { xs: "1fr", md: "1fr 1fr" },
            }}
          >
            <Stack spacing={0.5}>
              <Metric label={t("karaokeDemo.diagnostics.lyricClock")}>
                <span data-testid="diag-lyric-time">{diag.lyricTime.toFixed(3)} s</span>
              </Metric>
              <Metric label={t("karaokeDemo.diagnostics.senderClock")}>
                <span data-testid="diag-sender-time">{diag.senderTime.toFixed(3)} s</span>
              </Metric>
              <Metric label={t("karaokeDemo.diagnostics.clockOffset")}>
                <span data-testid="diag-offset">{ms(diag.clockOffset)}</span>
              </Metric>
              <Metric label={t("karaokeDemo.diagnostics.latency")}>
                <span data-testid="diag-latency">
                  {ms(diag.latency)}（{ms(diag.jitterBuffer)} + {ms(diag.outputLatency)}）
                </span>
              </Metric>
              <Metric label={t("karaokeDemo.diagnostics.audioContext")}>
                <span data-testid="diag-audio">
                  {diag.audioState} · {diag.sampleRate} Hz
                </span>
              </Metric>
            </Stack>
            <Stack spacing={0.5}>
              <Metric label={t("karaokeDemo.diagnostics.level")}>
                <span data-testid="diag-rms">
                  {diag.rms.toFixed(4)} / {diag.peak.toFixed(3)}
                </span>
              </Metric>
              <Metric label={t("karaokeDemo.diagnostics.pitch")}>
                <span data-testid="diag-pitch">
                  {diag.dominantHz > 0 ? `${diag.dominantHz.toFixed(1)} Hz` : "—"}
                  {" / "}
                  {expected !== null ? `${expected.hz.toFixed(1)} Hz` : "—"}
                  {pitchMatches ? " ✓" : ""}
                </span>
              </Metric>
              <Metric label={t("karaokeDemo.diagnostics.packets")}>
                <span data-testid="diag-packets">
                  {diag.packetsReceived} / {diag.packetsLost}
                </span>
              </Metric>
              <Metric label={t("karaokeDemo.diagnostics.records")}>
                <span data-testid="diag-records">
                  {diag.validRecords} / {diag.rejectedRecords} / {diag.droppedFragments}
                </span>
              </Metric>
              <Metric label={t("karaokeDemo.diagnostics.messages")}>
                <span data-testid="diag-messages">
                  ↑ {diag.sentMessages}（{diag.batchesSent}/{diag.totalBatches}）· ↓{" "}
                  {diag.receivedMessages} · {diag.receivedBytes + diag.sentBytes} B
                </span>
              </Metric>
            </Stack>
          </Box>
        )}
      </Stack>
    </Paper>
  );
}

function playing(snapshot: LoopbackSnapshot): boolean {
  return snapshot.transport === "playing";
}
