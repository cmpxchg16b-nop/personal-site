// Test doubles for the browser APIs the karaoke transport uses: just
// enough WebRTC, Web Audio and media-stream surface for the sender, the
// receiver and the loopback session to run under vitest. They model
// behaviour, not pixels: a DataChannel message really crosses from one end
// to the other, a replaced track really reaches the peer's `ontrack`, and
// closing a connection really makes later operations fail the way the
// browser's do.

export class FakeTrack {
  readonly kind = "audio";
  readyState: "live" | "ended" = "live";
  private readonly listeners = new Map<string, Set<() => void>>();

  addEventListener(type: string, listener: () => void): void {
    const set = this.listeners.get(type) ?? new Set<() => void>();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, listener: () => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  stop(): void {
    this.readyState = "ended";
    for (const listener of this.listeners.get("ended") ?? []) listener();
  }
}

export class FakeDataChannel {
  readyState: "connecting" | "open" | "closing" | "closed" = "connecting";
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  /** Every message sent through this end, in order. */
  readonly sent: string[] = [];
  /** The channel at the other end, once the pair is linked. */
  remote: FakeDataChannel | null = null;

  constructor(
    readonly label: string,
    readonly ordered: boolean,
  ) {}

  send(data: string): void {
    if (this.readyState !== "open") throw new Error("data channel is not open");
    this.sent.push(data);
    // Delivered on a later turn, as a real channel delivers: the sender's
    // own bookkeeping after send() runs first.
    const remote = this.remote;
    queueMicrotask(() => remote?.onmessage?.({ data }));
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.();
    this.remote?.close();
  }

  /** Both ends of the pair become open. */
  open(): void {
    if (this.readyState === "open") return;
    this.readyState = "open";
    this.onopen?.();
    this.remote?.open();
  }
}

export class FakeTransceiver {
  readonly sender: { replaceTrack: (track: FakeTrack | null) => Promise<void> };

  constructor(
    readonly kind: string,
    readonly direction: string,
    private readonly pc: FakePeerConnection,
  ) {
    this.sender = {
      replaceTrack: async (track) => {
        if (track !== null) pc.deliverTrack(track);
      },
    };
  }
}

export class FakePeerConnection {
  /** Every connection created since the last reset(). */
  static readonly instances: FakePeerConnection[] = [];
  // The first connection of a pair waits here for the second one.
  private static waiting: FakePeerConnection | null = null;

  connectionState: RTCPeerConnectionState = "new";
  localDescription: RTCSessionDescriptionInit | null = null;
  remoteDescription: RTCSessionDescriptionInit | null = null;
  onicecandidate: ((event: { candidate: RTCIceCandidate | null }) => void) | null =
    null;
  ontrack: ((event: { track: FakeTrack }) => void) | null = null;
  ondatachannel: ((event: { channel: FakeDataChannel }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  /** The other end. Two connections created in a row are paired. */
  peer: FakePeerConnection | null = null;
  readonly localChannels: FakeDataChannel[] = [];
  readonly transceivers: FakeTransceiver[] = [];
  closed = false;
  readonly id: number;

  constructor() {
    this.id = FakePeerConnection.instances.push(this);
    const other = FakePeerConnection.waiting;
    if (other !== null && !other.closed) {
      other.peer = this;
      this.peer = other;
      FakePeerConnection.waiting = null;
    } else {
      FakePeerConnection.waiting = this;
    }
  }

  static reset(): void {
    FakePeerConnection.instances.length = 0;
    FakePeerConnection.waiting = null;
  }

  createDataChannel(
    label: string,
    options?: { ordered?: boolean },
  ): FakeDataChannel {
    this.assertOpen();
    const channel = new FakeDataChannel(label, options?.ordered ?? true);
    this.localChannels.push(channel);
    return channel;
  }

  addTransceiver(kind: string, init?: { direction?: string }): FakeTransceiver {
    this.assertOpen();
    const transceiver = new FakeTransceiver(
      kind,
      init?.direction ?? "sendrecv",
      this,
    );
    this.transceivers.push(transceiver);
    return transceiver;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    this.assertOpen();
    return { type: "offer", sdp: `offer-${this.id}` };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    this.assertOpen();
    return { type: "answer", sdp: `answer-${this.id}` };
  }

  async setLocalDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.assertOpen();
    this.localDescription = description;
    if (description.type !== "offer") return;
    // An offered channel appears at the other end once the offer is set.
    for (const channel of this.localChannels) {
      const remote = new FakeDataChannel(channel.label, channel.ordered);
      channel.remote = remote;
      remote.remote = channel;
      this.peer?.ondatachannel?.({ channel: remote });
    }
  }

  async setRemoteDescription(description: RTCSessionDescriptionInit): Promise<void> {
    this.assertOpen();
    this.remoteDescription = description;
  }

  async addIceCandidate(candidate?: RTCIceCandidateInit | null): Promise<void> {
    this.assertOpen();
    // The parameter is what makes the spy's recorded calls typed; a real
    // connection would add the candidate here.
    void candidate;
  }

  async getStats(): Promise<Map<string, unknown>> {
    return new Map();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connectionState = "closed";
    // A real connection takes its DataChannels down with it.
    for (const channel of this.localChannels) channel.close();
    this.onconnectionstatechange?.();
  }

  /** The peer's receiver gets the track, as it would once media flows. */
  deliverTrack(track: FakeTrack): void {
    if (this.closed || this.remoteDescription === null) return;
    this.peer?.ontrack?.({ track });
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new DOMException("connection closed", "InvalidStateError");
    }
  }
}

interface FakeParam {
  value: number;
  setValueAtTime(value: number): void;
  linearRampToValueAtTime(value: number): void;
  cancelScheduledValues(): void;
}

function fakeParam(): FakeParam {
  return {
    value: 1,
    setValueAtTime(value: number) {
      this.value = value;
    },
    linearRampToValueAtTime(value: number) {
      this.value = value;
    },
    cancelScheduledValues() {},
  };
}

export class FakeAudioContext {
  static readonly instances: FakeAudioContext[] = [];
  /** The state the next context starts in. */
  static nextState: AudioContextState = "running";
  /** When set, resume() only succeeds once `gesture` is true: the autoplay policy. */
  static gestureRequired = false;
  static gesture = false;

  state: AudioContextState;
  currentTime = 0;
  readonly sampleRate = 48000;
  readonly baseLatency = 0.01;
  readonly outputLatency = 0.02;
  onstatechange: (() => void) | null = null;
  closed = false;
  /** What `createBufferSource().start()` was last called with. */
  lastStart: { when: number; offset: number } | null = null;
  lastStopAt: number | null = null;
  outputTimestamp: AudioTimestamp = { contextTime: 0, performanceTime: 0 };
  lastBufferSource: { onended: (() => void) | null } | null = null;

  constructor() {
    this.state = FakeAudioContext.nextState;
    FakeAudioContext.nextState = "running";
    FakeAudioContext.instances.push(this);
  }

  static reset(): void {
    FakeAudioContext.instances.length = 0;
    FakeAudioContext.nextState = "running";
    FakeAudioContext.gestureRequired = false;
    FakeAudioContext.gesture = false;
  }

  createGain(): unknown {
    return { gain: fakeParam(), connect() {}, disconnect() {} };
  }

  createBufferSource(): unknown {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const ctx = this;
    const source = {
      buffer: null as unknown,
      onended: null as (() => void) | null,
      connect() {},
      disconnect() {},
      start(when: number, offset: number) {
        ctx.lastStart = { when, offset };
      },
      stop(when: number) {
        ctx.lastStopAt = when;
      },
    };
    this.lastBufferSource = source;
    return source;
  }

  getOutputTimestamp(): AudioTimestamp {
    return { ...this.outputTimestamp };
  }

  createMediaStreamDestination(): unknown {
    return { stream: { getAudioTracks: () => [new FakeTrack()] } };
  }

  createMediaStreamSource(): unknown {
    return { connect() {}, disconnect() {} };
  }

  createAnalyser(): unknown {
    return {
      fftSize: 2048,
      frequencyBinCount: 1024,
      smoothingTimeConstant: 0,
      connect() {},
      disconnect() {},
      getFloatTimeDomainData(target: Float32Array) {
        target.fill(0);
      },
      getFloatFrequencyData(target: Float32Array) {
        target.fill(-120);
      },
    };
  }

  async resume(): Promise<void> {
    if (FakeAudioContext.gestureRequired && !FakeAudioContext.gesture) return;
    this.state = "running";
    this.onstatechange?.();
  }

  async close(): Promise<void> {
    this.closed = true;
    this.state = "closed";
  }
}

export class FakeAudioBuffer {
  readonly length: number;
  readonly numberOfChannels: number;
  readonly sampleRate: number;
  readonly duration: number;
  /** The channel data copied in through copyToChannel. */
  readonly channels: Float32Array[] = [];

  constructor(init: {
    length: number;
    numberOfChannels: number;
    sampleRate: number;
  }) {
    this.length = init.length;
    this.numberOfChannels = init.numberOfChannels;
    this.sampleRate = init.sampleRate;
    this.duration = init.length / init.sampleRate;
  }

  copyToChannel(source: Float32Array, channel: number): void {
    this.channels[channel] = source;
  }

  getChannelData(channel: number): Float32Array {
    return this.channels[channel] ?? new Float32Array(this.length);
  }
}

export class FakeMediaStream {
  constructor(readonly tracks: readonly FakeTrack[]) {}

  getAudioTracks(): readonly FakeTrack[] {
    return this.tracks;
  }
}
