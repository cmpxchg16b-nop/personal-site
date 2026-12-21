// The audio module: playback, and the precise playback time that goes
// with it. It plays audio track data (data module) out to a track a
// connection can send, plays a received track out to the speakers, and
// keeps the clock the lyrics are drawn against. It knows nothing about
// lyric records or the page.

export {
  DEFAULT_DEADBAND,
  DEFAULT_HARD_RESYNC,
  DEFAULT_SLEW_GAIN,
  monotonicNow,
  PlaybackClock,
} from "./clock";
export type { PlaybackClockOptions } from "./clock";
export { AudioSink } from "./sink";
export type { AudioLevel } from "./sink";
export { AudioSource } from "./source";
