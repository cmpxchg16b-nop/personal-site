"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { AudioGraph } from "@/api/audio/audiograph";
import type { CameraController } from "@/api/media/camera";
import { dialerForSender, type DialerHandle } from "../dtmf";
import { useSipTunnel } from "./siptunnelProvider";
import {
  type SIPCallAction,
  type SIPCallDirection,
  type SIPCallEvent,
  type SIPCallKind,
  type SIPCallState,
  type SIPMessageEvent,
  type SIPMessageState,
  type SipTunnelEnvelope,
} from "./siptunnel";

const TERMINAL_CALL_STATES: ReadonlySet<SIPCallState> = new Set([
  "ended",
  "cancelled",
  "rejected",
  "failed",
]);
const CALL_PROGRESS: Record<
  Exclude<SIPCallState, "ended" | "cancelled" | "rejected" | "failed">,
  number
> = {
  dialing: 0,
  ringing: 1,
  answering: 2,
  accepted: 3,
};

export type TerminalSIPCallState =
  "ended" | "cancelled" | "rejected" | "failed";

export function isTerminalSIPCallState(
  state: SIPCallState,
): state is TerminalSIPCallState {
  return TERMINAL_CALL_STATES.has(state);
}

export function isExternalSIPCallActive(call: ExternalSIPCall): boolean {
  return !isTerminalSIPCallState(call.state);
}

export interface ExternalSIPCall {
  callId: string;
  credentialId?: string;
  target?: string;
  kind: SIPCallKind;
  direction: SIPCallDirection;
  state: SIPCallState;
  localUri?: string;
  remoteUri?: string;
  remoteName?: string;
  reason?: string;
  /** Local wall-clock milliseconds, used only for display ordering. */
  since: number;
  /** Local wall-clock milliseconds of the first accepted state. */
  acceptedAt: number | null;
  updatedAt: number;
}

export type ExternalSIPMessageState = SIPMessageState | "sending";

export interface ExternalSIPMessage {
  messageId: string;
  credentialId?: string;
  target?: string;
  text: string;
  direction: SIPCallDirection;
  state: ExternalSIPMessageState;
  localUri?: string;
  remoteUri?: string;
  reason?: string;
  /** Unix seconds. */
  createdAt: number;
}

export interface ExternalSIPMedia {
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
}

export interface ExternalSIPState {
  calls: Record<string, ExternalSIPCall>;
  messages: ExternalSIPMessage[];
}

export interface ExternalSIPSnapshot extends ExternalSIPState {
  media: Record<string, ExternalSIPMedia>;
}

export interface ExternalSIPDialInput {
  credentialId: string;
  target: string;
  kind: SIPCallKind;
}

/** Optional browser-control behavior for a sip-bot originated outbound call. */
export interface ExternalSIPDialControl {
  /** The resource ID assigned by sip-bot, retained across the real SIP dial. */
  callId: string;
  /** Sends one accepted-call key over the main-channel control path. */
  sendDTMF: (digit: string) => void;
}

export type ExternalSIPDialErrorCode =
  "invalid" | "conflict" | "unavailable" | "internal";

/** A controlled dial failure that can be reported without guessing its cause. */
export class ExternalSIPDialError extends Error {
  constructor(
    readonly code: ExternalSIPDialErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ExternalSIPDialError";
  }
}

export interface ExternalSIPMessageInput {
  credentialId: string;
  target: string;
  text: string;
}

const EMPTY_STATE: ExternalSIPState = { calls: {}, messages: [] };
export const EMPTY_EXTERNAL_SIP_SNAPSHOT: ExternalSIPSnapshot = {
  calls: {},
  messages: [],
  media: {},
};

function progressedCallState(
  previous: SIPCallState | undefined,
  requested: SIPCallState,
): SIPCallState {
  if (
    previous === undefined ||
    isTerminalSIPCallState(previous) ||
    isTerminalSIPCallState(requested)
  ) {
    return requested;
  }
  return CALL_PROGRESS[requested] < CALL_PROGRESS[previous]
    ? previous
    : requested;
}

/** Fold one authoritative server event into the in-page external call history. */
export function reduceSIPCallEvent(
  state: ExternalSIPState,
  event: SIPCallEvent,
  now = Date.now(),
): ExternalSIPState {
  if (event.callId === "") return state;
  const previous = state.calls[event.callId];
  if (previous !== undefined && isTerminalSIPCallState(previous.state)) {
    return state;
  }
  const direction =
    event.direction ?? previous?.direction ?? ("incoming" as const);
  const requestedState = event.state ?? previous?.state ?? ("ringing" as const);
  const nextState = progressedCallState(previous?.state, requestedState);
  const call: ExternalSIPCall = {
    callId: event.callId,
    credentialId: event.credentialId ?? previous?.credentialId,
    target: event.target ?? previous?.target,
    kind: event.kind ?? previous?.kind ?? "voice",
    direction,
    state: nextState,
    localUri: event.localUri ?? previous?.localUri,
    remoteUri: event.remoteUri ?? previous?.remoteUri,
    remoteName: event.remoteName ?? previous?.remoteName,
    reason:
      event.reason !== undefined
        ? conciseSIPReason(event.reason, "")
        : previous?.reason,
    since: previous?.since ?? now,
    acceptedAt:
      nextState === "accepted"
        ? (previous?.acceptedAt ?? now)
        : (previous?.acceptedAt ?? null),
    updatedAt: now,
  };
  return {
    ...state,
    calls: { ...state.calls, [event.callId]: call },
  };
}

/** Fold a send result or incoming MESSAGE into the persistent page history. */
export function reduceSIPMessageEvent(
  state: ExternalSIPState,
  event: SIPMessageEvent,
  now = Date.now(),
): ExternalSIPState {
  if (event.messageId === "") return state;
  const index = state.messages.findIndex(
    (message) => message.messageId === event.messageId,
  );
  const previous = index < 0 ? undefined : state.messages[index];
  const direction =
    event.direction ??
    previous?.direction ??
    (event.state === "received" ? "incoming" : "outgoing");
  const message: ExternalSIPMessage = {
    messageId: event.messageId,
    credentialId: event.credentialId ?? previous?.credentialId,
    target: event.target ?? previous?.target,
    text: event.text ?? previous?.text ?? "",
    direction,
    state:
      event.state ??
      previous?.state ??
      (direction === "incoming" ? "received" : "sent"),
    localUri: event.localUri ?? previous?.localUri,
    remoteUri: event.remoteUri ?? previous?.remoteUri,
    reason:
      event.reason !== undefined
        ? conciseSIPReason(event.reason, "")
        : previous?.reason,
    createdAt: event.createdAt ?? previous?.createdAt ?? now / 1000,
  };
  const messages = [...state.messages];
  if (index < 0) messages.push(message);
  else messages[index] = message;
  return { ...state, messages };
}

export function conciseSIPReason(error: unknown, fallback: string): string {
  const value =
    typeof error === "string" && error.trim() !== ""
      ? error
      : error instanceof Error && error.message.trim() !== ""
        ? error.message
        : fallback;
  return value.replace(/\s+/g, " ").trim().slice(0, 160);
}

export interface ExternalSIPTransport {
  /** This tab's delivery identity; every envelope carries it. */
  readonly deliveryId: string;
  getReadStream(): ReadableStream<SipTunnelEnvelope>;
  getWriteStream(): WritableStream<SipTunnelEnvelope>;
}

export interface ExternalSIPClientOptions {
  transport: ExternalSIPTransport;
  audio?: AudioGraph | null;
  camera?: CameraController | null;
  createPeerConnection?: () => RTCPeerConnection;
  randomUUID?: () => string;
  now?: () => number;
}

interface CallRuntime {
  readonly callId: string;
  readonly pc: RTCPeerConnection;
  readonly audioSender: RTCRtpSender;
  readonly videoSender: RTCRtpSender | null;
  /** Non-null only for a bot-originated runtime; ordinary calls use RTP DTMF. */
  readonly controlledDTMF: ((digit: string) => void) | null;
  readonly pendingRemoteCandidates: RTCIceCandidateInit[];
  readonly pendingLocalCandidates: RTCIceCandidateInit[];
  remoteDescriptionKey: string | null;
  offerCancelled: boolean;
  offerCommandInFlight: boolean;
  offerSent: boolean;
  closed: boolean;
  mediaPromise: Promise<void> | null;
  audioInputHeld: boolean;
  cameraInputHeld: boolean;
  localStream: MediaStream | null;
  remoteStream: MediaStream | null;
}

function messageForSendFailure(error: unknown): string {
  return conciseSIPReason(error, "Signalling send failed");
}

function failureAbortAction(call: ExternalSIPCall): SIPCallAction {
  if (call.direction === "incoming") {
    return call.state === "accepted" ? "hangup" : "decline";
  }
  return call.state === "dialing" || call.state === "ringing"
    ? "cancel"
    : "hangup";
}

/**
 * Browser adapter for the external SIP service. It exchanges the tunnel's
 * sipCall/sipMessage envelopes; SIP itself remains entirely in the sip
 * subcommand. One instance belongs to one SipTunnel incarnation and owns all
 * of its peer connections and media.
 */
export class ExternalSIPClient {
  private readonly transport: ExternalSIPTransport;
  private readonly deliveryId: string;
  private readonly audio: AudioGraph | null;
  private readonly camera: CameraController | null;
  private readonly unsubscribeCamera: (() => void) | null;
  private readonly createPeerConnection: () => RTCPeerConnection;
  private readonly randomUUID: () => string;
  private readonly now: () => number;
  private state: ExternalSIPState = EMPTY_STATE;
  private snapshot: ExternalSIPSnapshot = EMPTY_EXTERNAL_SIP_SNAPSHOT;
  private readonly runtimes = new Map<string, CallRuntime>();
  private readonly listeners = new Set<
    (snapshot: ExternalSIPSnapshot) => void
  >();
  private reader: ReadableStreamDefaultReader<SipTunnelEnvelope> | null = null;
  private writeTail: Promise<void> = Promise.resolve();
  private started = false;
  private closed = false;

  constructor(options: ExternalSIPClientOptions) {
    this.transport = options.transport;
    this.deliveryId = options.transport.deliveryId;
    this.audio = options.audio ?? null;
    this.camera = options.camera ?? null;
    this.createPeerConnection =
      options.createPeerConnection ?? (() => new RTCPeerConnection());
    this.randomUUID = options.randomUUID ?? (() => crypto.randomUUID());
    this.now = options.now ?? (() => Date.now());
    this.unsubscribeCamera =
      this.camera?.subscribe((stream) => this.cameraChanged(stream)) ?? null;
  }

  private cameraChanged(stream: MediaStream | null): void {
    const track = stream?.getVideoTracks()[0];
    if (track === undefined) return;
    let changed = false;
    for (const runtime of this.runtimes.values()) {
      if (
        runtime.videoSender === null ||
        !runtime.cameraInputHeld ||
        !this.runtimeIsLive(runtime)
      ) {
        continue;
      }
      runtime.localStream = stream;
      changed = true;
      void runtime.videoSender.replaceTrack(track).catch((error: unknown) => {
        if (this.runtimeIsLive(runtime)) {
          void this.failCall(
            runtime.callId,
            conciseSIPReason(error, "Unable to switch camera"),
          ).catch(() => {});
        }
      });
    }
    if (changed) this.publish();
  }

  getSnapshot(): ExternalSIPSnapshot {
    return this.snapshot;
  }

  subscribe(listener: (snapshot: ExternalSIPSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot);
    return () => this.listeners.delete(listener);
  }

  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    void this.readEvents();
  }

  private async readEvents(): Promise<void> {
    const reader = this.transport.getReadStream().getReader();
    this.reader = reader;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await this.handleEvent(value);
      }
    } catch {
      // A destroyed proxy also closes the stream; both paths converge here.
    } finally {
      if (this.reader === reader) this.reader = null;
      reader.releaseLock();
    }
    if (!this.closed) this.disconnect();
  }

  async handleEvent(event: SipTunnelEnvelope): Promise<void> {
    if (this.closed) return;
    const call = event.sipCall;
    if (call !== undefined) await this.handleCallEvent(call);
    const message = event.sipMessage;
    if (message !== undefined) {
      this.state = reduceSIPMessageEvent(this.state, message, this.now());
      this.publish();
    }
  }

  private publish(): void {
    const media: Record<string, ExternalSIPMedia> = {};
    for (const [callId, runtime] of this.runtimes) {
      media[callId] = {
        localStream: runtime.localStream,
        remoteStream: runtime.remoteStream,
      };
    }
    this.snapshot = { ...this.state, media };
    for (const listener of this.listeners) listener(this.snapshot);
  }

  private send(event: SipTunnelEnvelope): Promise<void> {
    if (this.closed) {
      return Promise.reject(new Error("External SIP client is closed"));
    }
    const write = this.writeTail.then(async () => {
      if (this.closed) throw new Error("External SIP client is closed");
      const writer = this.transport.getWriteStream().getWriter();
      try {
        await writer.write(event);
      } finally {
        writer.releaseLock();
      }
    });
    // A failed write rejects its own caller without poisoning later writes.
    this.writeTail = write.catch(() => {});
    return write;
  }

  private sendCall(call: SIPCallEvent): Promise<void> {
    return this.send({ deliveryId: this.deliveryId, sipCall: call });
  }

  private sendMessageEvent(message: SIPMessageEvent): Promise<void> {
    return this.send({ deliveryId: this.deliveryId, sipMessage: message });
  }

  private patchCall(
    callId: string,
    patch: Partial<ExternalSIPCall>,
  ): ExternalSIPCall | null {
    const previous = this.state.calls[callId];
    if (previous === undefined) return null;
    const call = { ...previous, ...patch, updatedAt: this.now() };
    this.state = {
      ...this.state,
      calls: { ...this.state.calls, [callId]: call },
    };
    this.publish();
    return call;
  }

  private createRuntime(
    call: ExternalSIPCall,
    controlledDTMF: ((digit: string) => void) | null = null,
  ): CallRuntime {
    const existing = this.runtimes.get(call.callId);
    if (existing !== undefined) return existing;
    // The server's SIP answerer publishes a public UDPMux host candidate and
    // learns this browser's prflx address; no ICE server configuration is used.
    const pc = this.createPeerConnection();
    const audioTransceiver = pc.addTransceiver("audio", {
      direction: "sendrecv",
    });
    const videoTransceiver =
      call.kind === "video"
        ? pc.addTransceiver("video", { direction: "sendrecv" })
        : null;
    const runtime: CallRuntime = {
      callId: call.callId,
      pc,
      audioSender: audioTransceiver.sender,
      videoSender: videoTransceiver?.sender ?? null,
      controlledDTMF,
      pendingRemoteCandidates: [],
      pendingLocalCandidates: [],
      remoteDescriptionKey: null,
      offerCancelled: false,
      offerCommandInFlight: false,
      offerSent: false,
      closed: false,
      mediaPromise: null,
      audioInputHeld: false,
      cameraInputHeld: false,
      localStream: null,
      remoteStream: null,
    };
    this.runtimes.set(call.callId, runtime);

    pc.onicecandidate = ({ candidate }) => {
      const currentCall = this.state.calls[call.callId];
      if (
        runtime.closed ||
        currentCall === undefined ||
        isTerminalSIPCallState(currentCall.state)
      ) {
        return;
      }
      const wireCandidate: RTCIceCandidateInit = candidate ?? {
        candidate: "",
      };
      if (!runtime.offerSent) {
        runtime.pendingLocalCandidates.push(wireCandidate);
        return;
      }
      void this.sendCandidate(runtime, wireCandidate).catch((error) => {
        if (!runtime.closed) {
          void this.failCall(call.callId, messageForSendFailure(error)).catch(
            () => {},
          );
        }
      });
    };
    pc.ontrack = (event) => {
      if (runtime.closed) return;
      let stream = event.streams[0] ?? runtime.remoteStream;
      if (stream === null || stream === undefined) {
        stream = new MediaStream();
      }
      if (
        event.streams.length === 0 &&
        !stream.getTracks().some((track) => track === event.track)
      ) {
        stream.addTrack(event.track);
      }
      runtime.remoteStream = stream;
      if (this.state.calls[call.callId]?.state === "accepted") {
        this.connectRemoteAudio(runtime);
      }
      this.publish();
    };
    pc.onconnectionstatechange = () => {
      if (!runtime.closed && pc.connectionState === "failed") {
        void this.failCall(call.callId, "Media connection failed").catch(
          () => {},
        );
      }
    };
    return runtime;
  }

  private offerIsBlocked(runtime: CallRuntime): boolean {
    const call = this.state.calls[runtime.callId];
    return (
      runtime.offerCancelled ||
      runtime.closed ||
      call === undefined ||
      isTerminalSIPCallState(call.state)
    );
  }

  private async createAndSendOffer(
    runtime: CallRuntime,
    call: ExternalSIPCall,
    action: "dial" | "accept",
  ): Promise<void> {
    if (this.offerIsBlocked(runtime)) return;
    const offer = await runtime.pc.createOffer();
    if (this.offerIsBlocked(runtime)) return;
    await runtime.pc.setLocalDescription(offer);
    if (this.offerIsBlocked(runtime)) return;
    const local = runtime.pc.localDescription;
    if (local === null) throw new Error("Browser produced no local SDP offer");
    runtime.offerCommandInFlight = true;
    try {
      await this.sendCall({
        callId: call.callId,
        action,
        credentialId: call.credentialId,
        target: call.target,
        kind: call.kind,
        sessionDesc: { type: local.type, sdp: local.sdp },
      });
      runtime.offerSent = true;
      if (this.offerIsBlocked(runtime)) return;
    } finally {
      runtime.offerCommandInFlight = false;
    }
    const pending = runtime.pendingLocalCandidates.splice(0);
    for (const candidate of pending) {
      await this.sendCandidate(runtime, candidate);
    }
  }

  private sendCandidate(
    runtime: CallRuntime,
    candidate: RTCIceCandidateInit,
  ): Promise<void> {
    const call = this.state.calls[runtime.callId];
    if (
      runtime.closed ||
      call === undefined ||
      isTerminalSIPCallState(call.state)
    ) {
      return Promise.resolve();
    }
    return this.sendCall({
      callId: runtime.callId,
      action: "ice",
      rtcICECandidate: candidate,
    });
  }

  async dial(
    input: ExternalSIPDialInput,
    control?: ExternalSIPDialControl,
  ): Promise<string | null> {
    const credentialId = input.credentialId.trim();
    const target = input.target.trim();
    if (
      this.closed ||
      credentialId === "" ||
      target === "" ||
      control?.callId === ""
    ) {
      if (control !== undefined) {
        throw new ExternalSIPDialError(
          this.closed ? "unavailable" : "invalid",
          this.closed ? "External SIP client is closed" : "Invalid call request",
        );
      }
      return null;
    }
    const callId = control?.callId ?? this.randomUUID();
    if (
      this.state.calls[callId] !== undefined ||
      this.runtimes.has(callId)
    ) {
      if (control !== undefined) {
        throw new ExternalSIPDialError(
          "conflict",
          "A call with this callId already exists",
        );
      }
      return null;
    }
    this.audio?.resume();
    const now = this.now();
    const call: ExternalSIPCall = {
      callId,
      credentialId,
      target,
      kind: input.kind,
      direction: "outgoing",
      state: "dialing",
      since: now,
      acceptedAt: null,
      updatedAt: now,
    };
    this.state = {
      ...this.state,
      calls: { ...this.state.calls, [callId]: call },
    };
    this.publish();
    let runtime: CallRuntime | null = null;
    try {
      runtime = this.createRuntime(call, control?.sendDTMF ?? null);
      await this.createAndSendOffer(runtime, call, "dial");
      if (control !== undefined && !runtime.offerSent) {
        throw new ExternalSIPDialError(
          "conflict",
          "Call ended before its offer was sent",
        );
      }
    } catch (error) {
      // ICE writes follow the offer on this same path. Once offerSent is true,
      // the browser RPC has fulfilled its only promise even if a later ICE
      // failure terminates the call and is reported through normal call state.
      const offerSent = runtime?.offerSent ?? false;
      await this.failCall(
        callId,
        conciseSIPReason(error, "Unable to start call"),
      );
      if (control !== undefined && !offerSent) {
        if (error instanceof ExternalSIPDialError) throw error;
        throw new ExternalSIPDialError(
          "internal",
          conciseSIPReason(error, "Unable to start call"),
        );
      }
    }
    return callId;
  }

  async accept(callId: string): Promise<void> {
    const call = this.state.calls[callId];
    if (
      this.closed ||
      call === undefined ||
      call.direction !== "incoming" ||
      isTerminalSIPCallState(call.state) ||
      call.state === "answering" ||
      call.state === "accepted"
    ) {
      return;
    }
    this.audio?.resume();
    this.patchCall(callId, { state: "answering" });
    try {
      const runtime = this.createRuntime(call);
      await this.createAndSendOffer(
        runtime,
        { ...call, state: "answering" },
        "accept",
      );
    } catch (error) {
      await this.failCall(
        callId,
        conciseSIPReason(error, "Unable to accept call"),
      );
    }
  }

  /** The accepted call's DTMF dialer, while telephone-event is negotiated. */
  dtmfFor(callId: string): DialerHandle | null {
    const runtime = this.runtimes.get(callId);
    return dialerForSender(
      () => {
        const current = this.runtimes.get(callId);
        return current !== undefined && this.runtimeIsLive(current)
          ? current.audioSender
          : null;
      },
      runtime?.controlledDTMF ?? undefined,
    );
  }

  private async control(callId: string, action: SIPCallAction): Promise<void> {
    const call = this.state.calls[callId];
    if (
      this.closed ||
      call === undefined ||
      isTerminalSIPCallState(call.state)
    ) {
      return;
    }
    const runtime = this.runtimes.get(callId);
    if (
      runtime !== undefined &&
      !runtime.offerSent &&
      (action === "cancel" || action === "decline")
    ) {
      runtime.offerCancelled = true;
      if (call.direction === "outgoing" && !runtime.offerCommandInFlight) {
        this.patchCall(callId, { state: "cancelled" });
        this.cleanupRuntime(runtime);
        this.publish();
        return;
      }
    }
    try {
      await this.sendCall({ callId, action });
    } catch (error) {
      // The failed control write was already the best-effort abort attempt.
      await this.failCall(callId, messageForSendFailure(error), false);
    }
  }

  async decline(callId: string): Promise<void> {
    await this.control(callId, "decline");
  }

  async end(callId: string): Promise<void> {
    const call = this.state.calls[callId];
    if (call === undefined) return;
    const action: SIPCallAction =
      call.direction === "incoming" && call.state !== "accepted"
        ? "decline"
        : call.direction === "outgoing" &&
            (call.state === "dialing" || call.state === "ringing")
          ? "cancel"
          : "hangup";
    await this.control(callId, action);
  }

  async sendMessage(input: ExternalSIPMessageInput): Promise<string | null> {
    const credentialId = input.credentialId.trim();
    const target = input.target.trim();
    const text = input.text.trim();
    if (this.closed || credentialId === "" || target === "" || text === "") {
      return null;
    }
    const messageId = this.randomUUID();
    const local: ExternalSIPMessage = {
      messageId,
      credentialId,
      target,
      text,
      direction: "outgoing",
      state: "sending",
      createdAt: this.now() / 1000,
    };
    this.state = { ...this.state, messages: [...this.state.messages, local] };
    this.publish();
    try {
      await this.sendMessageEvent({
        messageId,
        credentialId,
        target,
        text,
        action: "send",
      });
    } catch (error) {
      const index = this.state.messages.findIndex(
        (message) => message.messageId === messageId,
      );
      if (index >= 0) {
        const messages = [...this.state.messages];
        messages[index] = {
          ...messages[index],
          state: "failed",
          reason: messageForSendFailure(error),
        };
        this.state = { ...this.state, messages };
        this.publish();
      }
    }
    return messageId;
  }

  private async handleCallEvent(event: SIPCallEvent): Promise<void> {
    const previous = this.state.calls[event.callId];
    if (previous !== undefined && isTerminalSIPCallState(previous.state)) {
      return;
    }
    this.state = reduceSIPCallEvent(this.state, event, this.now());
    const call = this.state.calls[event.callId];
    if (call === undefined) return;
    this.publish();
    if (isTerminalSIPCallState(call.state)) {
      const runtime = this.runtimes.get(call.callId);
      if (runtime !== undefined) this.cleanupRuntime(runtime);
      this.publish();
      return;
    }

    const runtime = this.runtimes.get(call.callId);
    if (runtime !== undefined) {
      try {
        if (event.sessionDesc !== undefined) {
          await this.applyRemoteDescription(runtime, event.sessionDesc);
          // Negotiated sender parameters now include the answered codecs.
          this.publish();
        }
        if (event.rtcICECandidate !== undefined) {
          await this.applyRemoteCandidate(runtime, event.rtcICECandidate);
        }
      } catch (error) {
        await this.failCall(
          call.callId,
          conciseSIPReason(error, "WebRTC negotiation failed"),
        );
        return;
      }
      if (call.state === "accepted") {
        this.connectRemoteAudio(runtime);
        this.startMedia(runtime);
      }
    }
  }

  private async applyRemoteDescription(
    runtime: CallRuntime,
    description: RTCSessionDescriptionInit,
  ): Promise<void> {
    if (runtime.closed) return;
    const key = JSON.stringify(description);
    if (runtime.remoteDescriptionKey === key) return;
    await runtime.pc.setRemoteDescription(description);
    runtime.remoteDescriptionKey = key;
    const candidates = runtime.pendingRemoteCandidates.splice(0);
    for (const candidate of candidates) {
      if (runtime.closed) return;
      await runtime.pc.addIceCandidate(candidate);
    }
  }

  private async applyRemoteCandidate(
    runtime: CallRuntime,
    candidate: RTCIceCandidateInit,
  ): Promise<void> {
    if (runtime.closed) return;
    if (runtime.remoteDescriptionKey === null) {
      runtime.pendingRemoteCandidates.push(candidate);
      return;
    }
    await runtime.pc.addIceCandidate(candidate);
  }

  private startMedia(runtime: CallRuntime): void {
    if (runtime.closed || runtime.mediaPromise !== null) return;
    const promise = this.captureAndAttachMedia(runtime);
    runtime.mediaPromise = promise;
    void promise.catch((error: unknown) => {
      const call = this.state.calls[runtime.callId];
      if (
        runtime.closed ||
        call === undefined ||
        isTerminalSIPCallState(call.state)
      ) {
        return;
      }
      void this.failCall(
        runtime.callId,
        conciseSIPReason(error, "Unable to acquire call media"),
      ).catch(() => {});
    });
  }

  private runtimeIsLive(runtime: CallRuntime): boolean {
    return (
      !runtime.closed && this.state.calls[runtime.callId]?.state === "accepted"
    );
  }

  private async captureAndAttachMedia(runtime: CallRuntime): Promise<void> {
    if (this.audio === null) throw new Error("Audio graph unavailable");
    const input = await this.audio.acquireLocalInput();
    runtime.audioInputHeld = true;
    if (!this.runtimeIsLive(runtime)) {
      this.releaseAudioInput(runtime);
      return;
    }
    await runtime.audioSender.replaceTrack(input.track);

    if (runtime.videoSender !== null) {
      if (this.camera === null)
        throw new Error("Camera controller unavailable");
      const stream = await this.camera.acquire();
      runtime.cameraInputHeld = true;
      if (!this.runtimeIsLive(runtime)) {
        this.releaseCameraInput(runtime);
        return;
      }
      const track = stream.getVideoTracks()[0];
      if (track === undefined) throw new Error("No camera track available");
      await runtime.videoSender.replaceTrack(track);
      // A switch may have completed while replaceTrack was pending; never
      // restore the now-stopped stream captured before that await.
      runtime.localStream = this.camera.localStream;
    }
    if (!this.runtimeIsLive(runtime)) return;
    this.connectRemoteAudio(runtime);
    this.publish();
  }

  private connectRemoteAudio(runtime: CallRuntime): void {
    const stream = runtime.remoteStream;
    if (
      runtime.closed ||
      stream === null ||
      stream.getAudioTracks().length === 0
    ) {
      return;
    }
    this.audio?.addRemote(`external-sip:${runtime.callId}`, stream);
  }

  private releaseAudioInput(runtime: CallRuntime): void {
    if (!runtime.audioInputHeld) return;
    runtime.audioInputHeld = false;
    this.audio?.releaseLocalInput();
  }

  private releaseCameraInput(runtime: CallRuntime): void {
    if (!runtime.cameraInputHeld) return;
    runtime.cameraInputHeld = false;
    runtime.localStream = null;
    this.camera?.release();
  }

  private cleanupRuntime(runtime: CallRuntime): void {
    if (runtime.closed) return;
    runtime.closed = true;
    this.runtimes.delete(runtime.callId);
    this.audio?.removeRemote(`external-sip:${runtime.callId}`);
    this.releaseAudioInput(runtime);
    this.releaseCameraInput(runtime);
    runtime.pendingLocalCandidates.length = 0;
    runtime.pendingRemoteCandidates.length = 0;
    runtime.pc.onicecandidate = null;
    runtime.pc.ontrack = null;
    runtime.pc.onconnectionstatechange = null;
    try {
      runtime.pc.close();
    } catch {
      // Some browser implementations throw when closing an already-closed PC.
    }
  }

  private bestEffortAbort(
    call: ExternalSIPCall,
    runtime: CallRuntime,
  ): Promise<void> {
    if (!runtime.offerSent || runtime.offerCancelled || runtime.closed) {
      return Promise.resolve();
    }
    return this.sendCall({
      callId: call.callId,
      action: failureAbortAction(call),
    }).catch(() => {
      // The transport is already failing; local cleanup must still proceed.
    });
  }

  private async failCall(
    callId: string,
    reason: string,
    notifyServer = true,
  ): Promise<void> {
    const call = this.state.calls[callId];
    if (call === undefined || isTerminalSIPCallState(call.state)) return;
    const runtime = this.runtimes.get(callId);
    this.state = {
      ...this.state,
      calls: {
        ...this.state.calls,
        [callId]: {
          ...call,
          state: "failed",
          reason: conciseSIPReason(reason, "Call failed"),
          updatedAt: this.now(),
        },
      },
    };
    // Mark the terminal state before awaiting so concurrent failures cannot
    // emit duplicate aborts. The abort itself must precede media cleanup.
    this.publish();
    if (notifyServer && runtime !== undefined) {
      await this.bestEffortAbort(call, runtime);
    }
    if (runtime !== undefined) this.cleanupRuntime(runtime);
    this.publish();
  }

  private disconnect(): void {
    if (this.closed) return;
    const calls = { ...this.state.calls };
    for (const [callId, call] of Object.entries(calls)) {
      if (!isTerminalSIPCallState(call.state)) {
        calls[callId] = {
          ...call,
          state: "failed",
          reason: "Signalling disconnected",
          updatedAt: this.now(),
        };
      }
    }
    this.state = { ...this.state, calls };
    this.closed = true;
    for (const runtime of [...this.runtimes.values()]) {
      this.cleanupRuntime(runtime);
    }
    this.publish();
  }

  /** Stop every media path and peer connection without emitting more events. */
  dispose(): void {
    this.unsubscribeCamera?.();
    if (this.closed) return;
    this.closed = true;
    if (this.reader !== null) void this.reader.cancel().catch(() => {});
    for (const runtime of [...this.runtimes.values()]) {
      this.cleanupRuntime(runtime);
    }
    this.listeners.clear();
  }
}

export interface UseExternalSIPResult extends ExternalSIPSnapshot {
  dial: (
    input: ExternalSIPDialInput,
    control?: ExternalSIPDialControl,
  ) => Promise<string | null>;
  accept: (callId: string) => Promise<void>;
  decline: (callId: string) => Promise<void>;
  end: (callId: string) => Promise<void>;
  dtmfFor: (callId: string) => DialerHandle | null;
  sendMessage: (input: ExternalSIPMessageInput) => Promise<string | null>;
}

/** React binding: one client per SIP proxy incarnation, torn down on unmount. */
export function useExternalSIP(
  audio: AudioGraph | null = null,
  camera: CameraController | null = null,
): UseExternalSIPResult {
  const tunnel = useSipTunnel();
  const clientRef = useRef<ExternalSIPClient | null>(null);
  const [snapshotState, setSnapshotState] = useState<{
    tunnel: typeof tunnel;
    value: ExternalSIPSnapshot;
  }>({ tunnel: null, value: EMPTY_EXTERNAL_SIP_SNAPSHOT });

  useEffect(() => {
    if (tunnel === null) {
      clientRef.current = null;
      return;
    }
    const client = new ExternalSIPClient({
      transport: tunnel,
      audio,
      camera,
    });
    clientRef.current = client;
    const unsubscribe = client.subscribe((value) =>
      setSnapshotState({ tunnel, value }),
    );
    client.start();
    return () => {
      unsubscribe();
      if (clientRef.current === client) clientRef.current = null;
      client.dispose();
    };
  }, [tunnel, audio, camera]);

  const dial = useCallback(
    (input: ExternalSIPDialInput, control?: ExternalSIPDialControl) =>
      clientRef.current?.dial(input, control) ?? Promise.resolve(null),
    [],
  );
  const accept = useCallback(
    (callId: string) => clientRef.current?.accept(callId) ?? Promise.resolve(),
    [],
  );
  const decline = useCallback(
    (callId: string) => clientRef.current?.decline(callId) ?? Promise.resolve(),
    [],
  );
  const end = useCallback(
    (callId: string) => clientRef.current?.end(callId) ?? Promise.resolve(),
    [],
  );
  const dtmfFor = useCallback(
    (callId: string) => clientRef.current?.dtmfFor(callId) ?? null,
    [],
  );
  const sendMessage = useCallback(
    (input: ExternalSIPMessageInput) =>
      clientRef.current?.sendMessage(input) ?? Promise.resolve(null),
    [],
  );

  const snapshot =
    snapshotState.tunnel === tunnel
      ? snapshotState.value
      : EMPTY_EXTERNAL_SIP_SNAPSHOT;
  return { ...snapshot, dial, accept, decline, end, dtmfFor, sendMessage };
}
