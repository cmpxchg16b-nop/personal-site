// The signaling half of one end of the karaoke peer connection.
//
// Both ends are plain RTCPeerConnections. This helper owns the parts every
// end needs and that are easy to get subtly wrong: signaling messages are
// applied strictly in arrival order (a candidate that overtakes the
// description it belongs to is held back until the description is set), and
// nothing touches a connection that has been disposed — every async
// continuation re-checks, because a close can land in the middle of a
// negotiation (an unmount during Strict Mode's simulated remount does
// exactly that).

/** One signaling message: a session description, or an ICE candidate. */
export type KaraokeSignal =
  | { readonly description: RTCSessionDescriptionInit }
  | { readonly candidate: RTCIceCandidateInit | null };

export class KaraokePeer {
  readonly pc: RTCPeerConnection;

  /** Where to send this end's signaling messages; set by whoever wires the pair. */
  onSignal: ((signal: KaraokeSignal) => void) | null = null;
  /** Inbound media tracks. */
  onTrack: ((event: RTCTrackEvent) => void) | null = null;
  /** A DataChannel the remote end opened. */
  onDataChannel: ((channel: RTCDataChannel) => void) | null = null;

  private disposed = false;
  private remoteSet = false;
  private readonly pendingCandidates: RTCIceCandidateInit[] = [];
  // The tail of the serialized signaling queue.
  private queue: Promise<void> = Promise.resolve();

  constructor() {
    this.pc = new RTCPeerConnection();
    this.pc.onicecandidate = (event) => {
      if (this.disposed) return;
      this.onSignal?.({
        candidate: event.candidate === null ? null : event.candidate.toJSON(),
      });
    };
    this.pc.ontrack = (event) => {
      if (!this.disposed) this.onTrack?.(event);
    };
    this.pc.ondatachannel = (event) => {
      if (!this.disposed) this.onDataChannel?.(event.channel);
    };
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  /**
   * Applies one signaling message from the remote end. Messages are applied
   * in call order; the returned promise settles when this message has been
   * applied. A message that arrives after dispose() is ignored silently —
   * only real failures reject.
   */
  acceptSignal(signal: KaraokeSignal): Promise<void> {
    const applied = this.queue.then(() => this.apply(signal));
    this.queue = applied.catch(() => {});
    return applied.catch((err: unknown) => {
      if (this.disposed) return;
      throw err;
    });
  }

  private async apply(signal: KaraokeSignal): Promise<void> {
    if (this.disposed) return;
    if ("description" in signal) {
      await this.pc.setRemoteDescription(signal.description);
      if (this.disposed) return;
      this.remoteSet = true;
      for (const candidate of this.pendingCandidates.splice(0)) {
        await this.pc.addIceCandidate(candidate);
        if (this.disposed) return;
      }
      if (signal.description.type !== "offer") return;
      const answer = await this.pc.createAnswer();
      if (this.disposed) return;
      await this.pc.setLocalDescription(answer);
      if (this.disposed) return;
      const local = this.pc.localDescription;
      if (local !== null) {
        this.onSignal?.({ description: { type: local.type, sdp: local.sdp } });
      }
      return;
    }
    // A null candidate only marks the end of the remote's gathering, which
    // changes nothing here: ICE finishes on its own.
    if (signal.candidate === null) return;
    if (this.remoteSet) await this.pc.addIceCandidate(signal.candidate);
    else this.pendingCandidates.push(signal.candidate);
  }

  /** Closes the connection for good. Safe to call more than once. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.onSignal = null;
    this.onTrack = null;
    this.onDataChannel = null;
    this.pc.onicecandidate = null;
    this.pc.ontrack = null;
    this.pc.ondatachannel = null;
    this.pc.close();
  }
}
