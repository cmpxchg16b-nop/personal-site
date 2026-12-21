"use client";

import { memo } from "react";
import { Box, Paper, Typography } from "@mui/material";
import { useTranslation } from "react-i18next";
import type {
  LoopbackKaraokeSession,
  LoopbackLogEntry,
} from "@/api/karaoke/demo";
import { usePolled } from "./usePolled";

// How many of the newest records the panel lists.
const VISIBLE_RECORDS = 60;

// A record never changes once it is logged, so a row is drawn once and
// then left alone while newer rows arrive above it.
const RecordRow = memo(function RecordRow({
  entry,
}: {
  readonly entry: LoopbackLogEntry;
}) {
  return (
    <Box
      component="li"
      sx={{
        display: "flex",
        gap: 1.5,
        color: entry.error !== null ? "error.main" : "text.primary",
      }}
    >
      <Box
        component="span"
        sx={{ color: "text.secondary", flexShrink: 0, width: 72 }}
      >
        {entry.direction === "out" ? "↑" : "↓"} {entry.at.toFixed(1)}s
      </Box>
      <Box component="span" sx={{ wordBreak: "break-all" }}>
        {entry.text}
      </Box>
    </Box>
  );
});

/** The NDJSON records as they cross the DataChannel, one per row. */
export default function RecordLog({
  session,
}: {
  readonly session: LoopbackKaraokeSession | null;
}) {
  const { t } = useTranslation();
  // Polled as a number (the newest record's sequence), so the panel only
  // re-renders when a record actually arrived.
  const newest = usePolled(() => session?.log.at(-1)?.seq ?? 0, 250, session);
  // Re-read on the render `newest` caused; a render is all it takes.
  void newest;
  const entries = session?.log.slice(-VISIBLE_RECORDS) ?? [];
  return (
    <Paper sx={{ p: 2 }}>
      <Typography variant="subtitle1" sx={{ mb: 1 }}>
        {t("karaokeDemo.log.title")}
      </Typography>
      {entries.length === 0 ? (
        <Typography variant="body2" color="text.secondary">
          {t("karaokeDemo.log.empty")}
        </Typography>
      ) : (
        <Box
          component="ol"
          sx={{
            listStyle: "none",
            m: 0,
            p: 0,
            maxHeight: 260,
            overflow: "auto",
            fontFamily: "var(--font-geist-mono), monospace",
            fontSize: 12,
            lineHeight: 1.6,
          }}
          data-testid="record-log"
        >
          {entries.map((entry) => (
            <RecordRow key={entry.seq} entry={entry} />
          ))}
        </Box>
      )}
    </Paper>
  );
}
