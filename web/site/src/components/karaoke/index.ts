// The karaoke lyric overlay and the hooks around it.
//
//   <KaraokeLyrics lines time />            controlled, pure: draws one
//                                           moment of the song
//   <KaraokeLyricsPlayer source />          the same, following a live
//                                           KaraokeSource
//   useKaraokeTime(source, snapshot)        a source's clock as state
//   useKaraokeSong(url) / useLoopbackKaraoke(song)
//                                           the loopback demo's session

export { default as KaraokeLyrics } from "./KaraokeLyrics";
export type { KaraokeLyricsProps } from "./KaraokeLyrics";
export { default as KaraokeLine } from "./KaraokeLine";
export type { KaraokeLineProps } from "./KaraokeLine";
export { default as KaraokeCue } from "./KaraokeCue";
export type {
  KaraokeAlign,
  KaraokeInteraction,
  KaraokeOffset,
  KaraokePositioning,
} from "./types";
export { default as KaraokeLyricsPlayer } from "./KaraokeLyricsPlayer";
export type { KaraokeLyricsPlayerProps } from "./KaraokeLyricsPlayer";
export { useKaraokeTime } from "./useKaraokeTime";
export {
  DEFAULT_PLACEMENT_KEY,
  readRememberedPlacement,
  useKaraokePosition,
} from "./useKaraokePosition";
export type {
  KaraokePosition,
  KaraokePositionOptions,
} from "./useKaraokePosition";
export {
  useBuiltInSong,
  useKaraokeSong,
  useLoopbackKaraoke,
} from "./useLoopbackKaraoke";
export type {
  KaraokeSongLoad,
  LoopbackKaraoke,
} from "./useLoopbackKaraoke";
