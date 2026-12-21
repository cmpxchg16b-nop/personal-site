// The loopback demo: a simulated music source and a receiver wired back to
// back in one page. This layer only composes the data, audio and link
// modules; the lyric UI (components/karaoke) knows nothing about it beyond
// the KaraokeSource it is handed.

export { createBuiltInSong } from "./builtInSong";
export {
  EMPTY_LOOPBACK_SNAPSHOT,
  LoopbackKaraokeSession,
} from "./loopback";
export type {
  LoopbackConnection,
  LoopbackDiagnostics,
  LoopbackLogEntry,
  LoopbackSnapshot,
} from "./loopback";
export { LoopbackKaraokeReceiver } from "./receiver";
export type { AudioLatency, KaraokeReceiverOptions } from "./receiver";
export { LoopbackKaraokeSender } from "./sender";
export type { KaraokeSenderOptions, KaraokeSenderState } from "./sender";
export { createSong } from "./song";
export type { DemoSong, SongSpec } from "./song";
