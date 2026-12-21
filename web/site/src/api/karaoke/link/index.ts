// The link module: one end of a WebRTC connection — its signaling, its
// lyric DataChannel (as the data module's LyricsChannel) and its audio
// track. It moves bytes and media; it knows nothing about lyric records
// or playback.

export {
  addAudioSender,
  inboundAudioStats,
  onAudioTrack,
} from "./audio";
export type { InboundAudioStats } from "./audio";
export {
  KARAOKE_DATA_CHANNEL,
  lyricsChannelOf,
  openLyricsChannel,
} from "./dataChannel";
export { KaraokePeer } from "./peer";
export type { KaraokeSignal } from "./peer";
