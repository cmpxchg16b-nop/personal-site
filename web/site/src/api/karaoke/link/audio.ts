// The WebRTC side of the audio track: sending one, receiving one, and
// measuring what the inbound path did to it.

/**
 * Offers a send-only audio transceiver. The audio module's track joins
 * the negotiated m-line later through replaceTrack — no renegotiation.
 */
export function addAudioSender(pc: RTCPeerConnection): RTCRtpSender {
  return pc.addTransceiver("audio", { direction: "sendonly" }).sender;
}

/** Calls `onTrack` for every audio track the remote end sends. */
export function onAudioTrack(
  pc: RTCPeerConnection,
  onTrack: (track: MediaStreamTrack) => void,
): void {
  pc.ontrack = (event) => {
    if (event.track.kind === "audio") onTrack(event.track);
  };
}

/** What the inbound audio path did, as far as the browser can tell. */
export interface InboundAudioStats {
  /** Mean time packets spend in the jitter buffer, in seconds. */
  readonly jitterBuffer: number;
  readonly packetsReceived: number;
  readonly packetsLost: number;
}

/**
 * The inbound audio statistics of a connection, or null while it has
 * received no audio.
 */
export async function inboundAudioStats(
  pc: RTCPeerConnection,
): Promise<InboundAudioStats | null> {
  const stats = await pc.getStats();
  let found: InboundAudioStats | null = null;
  stats.forEach((report: Record<string, unknown>) => {
    if (report.type !== "inbound-rtp" || report.kind !== "audio") return;
    const emitted = report.jitterBufferEmittedCount;
    const delay = report.jitterBufferDelay;
    found = {
      jitterBuffer:
        typeof emitted === "number" && emitted > 0 && typeof delay === "number"
          ? Math.max(0, delay / emitted)
          : 0,
      packetsReceived:
        typeof report.packetsReceived === "number" ? report.packetsReceived : 0,
      packetsLost:
        typeof report.packetsLost === "number" ? report.packetsLost : 0,
    };
  });
  return found;
}
