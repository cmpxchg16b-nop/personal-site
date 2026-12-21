// The sending end of the loopback demo: a simulated music source. It owns
// no logic of its own — it wires the three modules together and holds the
// transport state machine:
//
//   audio module   AudioSource       plays the track data, tells the time
//   data module    LyricsPublisher   decides which lyric records go out
//   link module    KaraokePeer       carries the audio track and the channel
//
// The sender is the authority on time: the audio module's playback
// position is what every record is stamped with.

import { AudioSource } from "../audio/source";
import type { LyricsChannel } from "../data/channel";
import { LyricsPublisher } from "../data/publisher";
import type { AudioTrackData } from "../data/track";
import type { KaraokeTransportState } from "../data/types";
import {
  addAudioSender,
  KaraokePeer,
  openLyricsChannel,
  type KaraokeSignal,
} from "../link";
import type { DemoSong } from "./song";

export type KaraokeSenderState = "idle" | KaraokeTransportState;

// How often the sender checks its clock, in milliseconds.
const TICK_MS = 250;

export interface KaraokeSenderOptions {
  readonly song: DemoSong;
  /** Called whenever the transport state changes. */
  onState?: (state: KaraokeSenderState) => void;
  /** Called when a start begins, or stops, waiting for the track data. */
  onPreparing?: (preparing: boolean) => void;
  /** Called when the lyric channel opens or closes. */
  onChannel?: (open: boolean) => void;
  /** Called with the text of every lyric message sent. */
  onSent?: (text: string) => void;
}

export class LoopbackKaraokeSender {
  readonly peer = new KaraokePeer();
  readonly song: DemoSong;

  private readonly channel: LyricsChannel;
  private readonly publisher: LyricsPublisher;
  private readonly onState: ((state: KaraokeSenderState) => void) | null;
  private readonly onPreparing: ((preparing: boolean) => void) | null;
  private readonly onChannel: ((open: boolean) => void) | null;

  private audio: AudioSource | null = null;
  private rtpSender: RTCRtpSender | null = null;
  private state: KaraokeSenderState = "idle";
  // Where a seek landed before the audio existed (the track data was
  // still rendering): the position the audio starts from when it does.
  private position = 0;
  private started = false;
  private channelOpen = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  // Bumped by every transport command. A start that is still waiting for
  // the track data is dropped once its epoch is stale, so a pause, stop,
  // seek or dispose during that wait really cancels it.
  private epoch = 0;
  private preparing = false;
  private disposed = false;

  constructor(options: KaraokeSenderOptions) {
    this.song = options.song;
    this.onState = options.onState ?? null;
    this.onPreparing = options.onPreparing ?? null;
    this.onChannel = options.onChannel ?? null;
    this.channel = openLyricsChannel(this.peer.pc);
    this.publisher = new LyricsPublisher(this.channel, {
      document: this.song.lyrics,
      clock: () => this.time(),
      onSent: options.onSent,
    });
    this.channel.onOpen = () => {
      this.channelOpen = true;
      this.onChannel?.(true);
      // An idle sender says nothing until it plays. Otherwise the channel
      // gets the whole song from the top.
      if (this.state === "idle") return;
      this.publisher.restart();
      this.publisher.setTransport(this.state);
      this.publisher.flush();
    };
    this.channel.onClose = () => {
      this.channelOpen = false;
      this.onChannel?.(false);
    };
  }

  /** Where to send this end's signaling messages. */
  get onSignal(): ((signal: KaraokeSignal) => void) | null {
    return this.peer.onSignal;
  }

  set onSignal(send: ((signal: KaraokeSignal) => void) | null) {
    this.peer.onSignal = send;
  }

  /** Applies one signaling message from the remote end. */
  acceptSignal(signal: KaraokeSignal): Promise<void> {
    return this.peer.acceptSignal(signal);
  }

  get transport(): KaraokeSenderState {
    return this.state;
  }

  /** Whether a start is waiting for the track data to be rendered. */
  get isPreparing(): boolean {
    return this.preparing;
  }

  /** Whether the lyric channel is open right now. */
  get isChannelOpen(): boolean {
    return this.channelOpen;
  }

  get messagesSent(): number {
    return this.publisher.messagesSent;
  }

  get bytesSent(): number {
    return this.publisher.bytesSent;
  }

  get batchesSent(): number {
    return this.publisher.batchesSent;
  }

  /**
   * Offers a send-only audio transceiver and starts the negotiation.
   * Idempotent; nothing is played until play().
   */
  start(): void {
    if (this.disposed || this.started) return;
    this.started = true;
    this.rtpSender = addAudioSender(this.peer.pc);
    // Render the track data now, in slices, so the first play() does not
    // have to wait for it. A failure is reported by the play() that
    // awaits the same promise.
    void this.song.render().catch(() => {});
    void this.negotiate();
  }

  private async negotiate(): Promise<void> {
    try {
      const offer = await this.peer.pc.createOffer();
      if (this.disposed) return;
      await this.peer.pc.setLocalDescription(offer);
      if (this.disposed) return;
      const local = this.peer.pc.localDescription;
      if (local !== null) {
        this.onSignal?.({ description: { type: local.type, sdp: local.sdp } });
      }
    } catch (err) {
      if (!this.disposed) {
        console.error("[karaoke] sender negotiation failed", err);
      }
    }
  }

  /**
   * Starts playing, or resumes from the paused position. The track data
   * may still be rendering: the transport then starts the moment it is
   * ready, unless another command has superseded this one.
   */
  play(): void {
    if (this.disposed || this.state === "playing" || this.preparing) return;
    const replay = this.state === "idle" || this.state === "stopped";
    const epoch = ++this.epoch;
    this.setPreparing(true);
    void this.song.render().then(
      (track) => {
        if (this.disposed || epoch !== this.epoch) return;
        try {
          this.attachAudio(track);
        } catch (err) {
          this.setPreparing(false);
          console.error("[karaoke] cannot start the sender's audio", err);
          return;
        }
        this.setPreparing(false);
        const audio = this.audio;
        if (audio === null) return;
        if (replay) audio.stop();
        audio.play();
        this.setState("playing");
        if (replay) this.publisher.restart();
        this.publisher.setTransport("playing");
        this.startTicker();
        this.publisher.flush();
      },
      (err: unknown) => {
        if (this.disposed || epoch !== this.epoch) return;
        this.setPreparing(false);
        console.error("[karaoke] cannot start the sender's audio", err);
      },
    );
  }

  /** Pauses at the current position. */
  pause(): void {
    if (this.disposed || (this.state !== "playing" && !this.preparing)) return;
    this.epoch += 1;
    this.setPreparing(false);
    this.audio?.pause();
    this.stopTicker();
    this.setState("paused");
    this.publisher.setTransport("paused");
    this.publisher.flush();
  }

  /** Stops and rewinds to the beginning. */
  stop(): void {
    if (this.disposed || (this.state === "idle" && !this.preparing)) return;
    this.epoch += 1;
    this.setPreparing(false);
    this.audio?.stop();
    this.position = 0;
    this.stopTicker();
    this.setState("stopped");
    this.publisher.setTransport("stopped");
    this.publisher.flush();
  }

  /**
   * Jumps to `at` seconds. While playing the song continues from there;
   * otherwise the sender pauses at the new position, so the receiver shows
   * that moment of the song. The lyric batches are sent again for it.
   */
  seek(at: number): void {
    if (this.disposed) return;
    const target = Math.max(0, Math.min(this.song.lyrics.duration, at));
    this.epoch += 1;
    this.setPreparing(false);
    if (this.audio !== null) this.audio.seek(target);
    else this.position = target;
    this.publisher.restart();
    // A sender that was not playing rests at the new position, so the
    // receiver shows that moment of the song.
    const state =
      this.state === "playing" || this.state === "paused" ? this.state : "paused";
    this.setState(state);
    this.publisher.setTransport(state);
    this.publisher.flush();
  }

  /** The sender's playback position right now, in seconds. */
  time(): number {
    return this.audio?.time() ?? this.position;
  }

  /** Closes the connection and the AudioContext. Safe to call more than once. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.epoch += 1;
    this.preparing = false;
    this.stopTicker();
    this.audio?.dispose();
    this.audio = null;
    this.channelOpen = false;
    this.channel.onOpen = null;
    this.channel.onClose = null;
    this.publisher.dispose();
    this.peer.dispose();
    this.rtpSender = null;
  }

  private attachAudio(track: AudioTrackData): void {
    if (this.audio === null) {
      const audio = new AudioSource(track, { onEnded: () => this.finish() });
      // Inside the user gesture that asked for sound.
      audio.prepare();
      audio.seek(this.position);
      this.audio = audio;
      const output = audio.track;
      if (this.rtpSender !== null && output !== null) {
        // The transceiver was negotiated without a track; the audio joins
        // the already negotiated m-line, no renegotiation needed.
        void this.rtpSender.replaceTrack(output).catch((err: unknown) => {
          console.error("[karaoke] cannot attach the audio track", err);
        });
      }
    } else {
      // Already playing through an AudioContext; just make sure it runs.
      this.audio.prepare();
    }
  }

  private setState(state: KaraokeSenderState): void {
    if (state === this.state) return;
    this.state = state;
    this.onState?.(state);
  }

  private setPreparing(preparing: boolean): void {
    if (preparing === this.preparing) return;
    this.preparing = preparing;
    this.onPreparing?.(preparing);
  }

  private startTicker(): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  private stopTicker(): void {
    if (this.timer === null) return;
    clearInterval(this.timer);
    this.timer = null;
  }

  private tick(): void {
    if (this.disposed || this.state !== "playing") return;
    if (this.time() >= this.song.lyrics.duration) {
      this.finish();
      return;
    }
    this.publisher.flush();
  }

  /** Natural audio end, with the 250ms tick retained only as a fallback. */
  private finish(): void {
    if (this.disposed || this.state !== "playing") return;
    this.audio?.stop();
    this.position = 0;
    this.stopTicker();
    this.setState("stopped");
    this.publisher.setTransport("stopped");
    this.publisher.flush();
  }
}
