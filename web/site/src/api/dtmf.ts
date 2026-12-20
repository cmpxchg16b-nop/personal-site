// DialerHandle is one call's DTMF sender as the dial pad sees it.
export interface DialerHandle {
  /**
   * Queues one digit on the call's DTMF path. A no-op while the sender cannot
   * insert tones (not connected yet, held): canInsertDTMF is the live gate,
   * checked at press time, not render time.
   */
  insert: (digit: string) => void;
}

/**
 * Returns a dialer when the resolved sender has DTMF support and negotiated
 * telephone-event. The sender is resolved again for every key press so a
 * replaced or cleaned-up sender never receives a stale tone.
 */
export function dialerForSender(
  resolveSender: () => RTCRtpSender | null,
  controlledInsert?: (digit: string) => void,
): DialerHandle | null {
  const sender = resolveSender();
  if (sender?.dtmf == null) return null;
  const negotiated = sender
    .getParameters()
    .codecs.some((c) => c.mimeType.toLowerCase() === "audio/telephone-event");
  if (!negotiated) return null;
  return {
    insert: (digit: string) => {
      const live = resolveSender();
      if (live?.dtmf?.canInsertDTMF !== true) return;
      // Bot-originated calls replace only the final write: capability and
      // liveness still come from WebRTC, but the tone travels to sip-bot rather
      // than being emitted a second time as RTP by this browser.
      if (controlledInsert !== undefined) controlledInsert(digit);
      else live.dtmf.insertDTMF(digit);
    },
  };
}
