/** Monotonic time in seconds, for logs and for spacing records out. This is not a playback clock: that is the audio module's. */
export function nowSeconds(): number {
  return performance.now() / 1000;
}
