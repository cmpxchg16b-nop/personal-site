// The data module: the lyric data (what lyrics are, how far they are
// colored at a given time, how they travel as NDJSON records) and the
// audio track data (the samples of a track and the notes they are
// rendered from). Pure data — nothing here plays, transports or draws
// anything. Playback is the audio module's, which follows this module's
// PlaybackClock port; a transport reaches this module through
// LyricsChannel; a renderer reads it through KaraokeSource.

export type {
  KaraokeAnchor,
  KaraokeClockRecord,
  KaraokeCue,
  KaraokeLine,
  KaraokeLineRecord,
  KaraokeRecord,
  KaraokeSong,
  KaraokeSongRecord,
  KaraokeTransportRecord,
  KaraokeTransportState,
} from "./types";
export { CUE_DOTS } from "./types";
export type { KaraokeLogEntry, LyricsChannel } from "./channel";
export type {
  LyricsDocument,
  LyricsDocumentSpec,
  LyricsLandmark,
} from "./document";
export { batchLines, createLyricsDocument } from "./document";
export { splitGraphemes } from "./graphemes";
export {
  isLoadableLyricsUrl,
  loadLyricsFile,
  MAX_LYRICS_FILE_BYTES,
  parseLyricsFile,
} from "./lyricsFile";
export type {
  LyricsFile,
  LyricsFileResult,
  LyricsLoadFailure,
  LyricsLoadResult,
} from "./lyricsFile";
export { buildLine, compareLines, sameLine } from "./model";
export { MAX_RECORD_LENGTH, NdjsonFramer, parseRecord } from "./ndjson";
export type { ParsedRecord } from "./ndjson";
export {
  CUE_BLINK_PERIOD,
  CUE_DOT_FADE,
  cueDotStates,
  karaokeStage,
  lineProgress,
  lineScrollProgress,
  STAGE_LEAVE_SECONDS,
} from "./progress";
export type { CueDotState, KaraokeRole, KaraokeStageLine } from "./progress";
export { LyricsPublisher } from "./publisher";
export type { LyricsPublisherOptions } from "./publisher";
export {
  EMPTY_SNAPSHOT,
  getServerSnapshot,
  KaraokeStore,
} from "./store";
export type {
  KaraokeSnapshot,
  KaraokeSource,
  KaraokeStatus,
  PlaybackClock,
} from "./store";
export { LyricsSubscriber } from "./subscriber";
export type { LyricsCounters, LyricsSubscriberOptions } from "./subscriber";
export { nowSeconds } from "./time";
export { renderNotes, renderTrack, TRACK_SAMPLE_RATE } from "./track";
export type { AudioNote, AudioTrackData } from "./track";
