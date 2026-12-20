/**
 * The browser end of the user-level SIP tunnel.
 *
 * Everything the SIP service and a browser exchange — call signalling, SIP
 * MESSAGEs, credential management, delivery lifecycle — travels over the
 * ordinary signalling WebSocket as opaque `c2CEv.opaque` payloads in the
 * invisible sip channel. The main process relays those strings without
 * interpreting them; only this module and the independently deployed sip
 * subcommand know their shape (docs/user-sip-tunnel-design.md).
 *
 * The sip channel is an identity namespace: the transport stamps the
 * session's authenticated identity as the c2c source, so the service's
 * identity (`WELLKNOWN_SIP_USER_ID`) is unforgeable and is the only source
 * this module accepts service events from.
 */

import { subscribeSSProxyShutdown, type SSProxy } from "./proxy";
import {
  DEFAULT_TTL,
  ErrorCode,
  WELLKNOWN_CH_ID_SIP,
  WELLKNOWN_SIP_USER_ID,
  type SignallingEvent,
  type SubscriberId,
} from "./types";

export type SIPCallKind = "voice" | "video";
export type SIPCallAction =
  "dial" | "accept" | "decline" | "cancel" | "hangup" | "ice";
export type SIPCallDirection = "incoming" | "outgoing";
export type SIPCallState =
  | "dialing"
  | "ringing"
  | "answering"
  | "accepted"
  | "ended"
  | "cancelled"
  | "rejected"
  | "failed";

/** One external-SIP call event. SDP and ICE are browser WebRTC wire values. */
export interface SIPCallEvent {
  callId: string;
  /** Server-stamped subject used only for the trusted bot event mirror. */
  ownerId?: string;
  credentialId?: string;
  target?: string;
  kind?: SIPCallKind;
  action?: SIPCallAction;
  direction?: SIPCallDirection;
  state?: SIPCallState;
  localUri?: string;
  remoteUri?: string;
  remoteName?: string;
  reason?: string;
  sessionDesc?: RTCSessionDescriptionInit;
  rtcICECandidate?: RTCIceCandidateInit;
}

export type SIPMessageAction = "send";
export type SIPMessageState = "sent" | "failed" | "received";

/** One external-SIP MESSAGE or its delivery result. */
export interface SIPMessageEvent {
  messageId: string;
  /** Server-stamped subject used only for the trusted bot event mirror. */
  ownerId?: string;
  credentialId?: string;
  target?: string;
  text?: string;
  action?: SIPMessageAction;
  direction?: SIPCallDirection;
  state?: SIPMessageState;
  localUri?: string;
  remoteUri?: string;
  reason?: string;
  /** Unix seconds. */
  createdAt?: number;
}

export type SipTransport = "udp" | "tcp" | "tls" | "ws";
export type SipRegistrationState =
  "disabled" | "registering" | "registered" | "failed";

export interface SipRegistration {
  state: SipRegistrationState;
  last_error?: string;
  attempts: number;
  registered_at?: string;
  expires_at?: string;
  retry_at?: string;
}

/** One SIP account as the service reports it. It never carries the password. */
export interface SipCredential {
  id: string;
  sip_uri: string;
  server: string;
  username: string;
  transport: SipTransport;
  enabled: boolean;
  registration: SipRegistration;
}

/**
 * The desired credential configuration. On update, an empty password
 * preserves the stored password; an omitted `enabled` preserves the stored
 * flag.
 */
export interface SipCredentialInput {
  server: string;
  username: string;
  password: string;
  transport: SipTransport;
  enabled?: boolean;
}

export type SipCredentialOp = "list" | "get" | "create" | "update" | "delete";

export interface SipCredentialRequest {
  requestId: string;
  op: SipCredentialOp;
  id?: string;
  input?: SipCredentialInput;
}

/** One credential request's answer. `status` is an HTTP-like status code. */
export interface SipCredentialResponse {
  requestId: string;
  status: number;
  credential?: SipCredential;
  credentials?: SipCredential[];
  err?: string;
}

/** Announces this tab's delivery; `replaces` is the delivery it supersedes. */
export interface SipTunnelHello {
  replaces?: string;
}

export interface SipTunnelPingPong {
  pingId: string;
  sequenceNumber: number;
  ackSequenceNumber?: number;
}

/** The JSON object carried in `c2CEv.opaque`. Exactly one field is set. */
export interface SipTunnelEnvelope {
  /** This tab's delivery identity; every envelope carries it. */
  deliveryId: string;
  sipCall?: SIPCallEvent;
  sipMessage?: SIPMessageEvent;
  hello?: SipTunnelHello;
  helloAck?: true;
  bye?: true;
  ping?: SipTunnelPingPong;
  pong?: SipTunnelPingPong;
  credentials?: SipCredentialRequest;
  credentialsResult?: SipCredentialResponse;
}

/**
 * Why the SIP capability is unavailable:
 * - `not-registered`: the relay cannot resolve the service's address;
 * - `no-response`: the service did not answer a signalling-layer ping in time;
 * - `registration-failed`: this browser is not registered in the sip channel.
 */
export type SipUnavailableReason =
  "not-registered"
  | "no-response"
  | "registration-failed";

export type SipServiceStatus =
  | { state: "connecting" }
  | { state: "available" }
  | { state: "unavailable"; reason: SipUnavailableReason };

export const SIP_UNAVAILABLE_MESSAGE = "SIP capability is unavailable";

export class SipServiceUnavailableError extends Error {
  constructor() {
    super(SIP_UNAVAILABLE_MESSAGE);
    this.name = "SipServiceUnavailableError";
  }
}

export class SipTunnelTimeoutError extends Error {
  constructor() {
    super("The SIP service did not answer in time");
    this.name = "SipTunnelTimeoutError";
  }
}

export interface SipTunnelTimings {
  registerReplyTimeoutMs: number;
  registerRetryIntervalMs: number;
  helloRetryIntervalMs: number;
  keepAliveIntervalMs: number;
  probeIntervalMs: number;
  probeTimeoutMs: number;
  requestTimeoutMs: number;
}

export const DEFAULT_SIP_TUNNEL_TIMINGS: SipTunnelTimings = {
  registerReplyTimeoutMs: 5000,
  registerRetryIntervalMs: 2000,
  helloRetryIntervalMs: 2000,
  keepAliveIntervalMs: 5000,
  probeIntervalMs: 5000,
  probeTimeoutMs: 3000,
  requestTimeoutMs: 15000,
};

export interface SipTunnelOptions {
  /** The delivery this one supersedes (a reconnect of the same tab). */
  replaces?: string;
  randomUUID?: () => string;
  timings?: Partial<SipTunnelTimings>;
}

interface PendingWrite {
  envelope: SipTunnelEnvelope;
  resolve: () => void;
  reject: (err: Error) => void;
}

interface PendingRequest {
  resolve: (response: SipCredentialResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * One tab's end of the tunnel, over one SSProxy incarnation. It registers the
 * browser in the sip channel, announces a delivery, probes the service's
 * presence with signalling-layer c2c pings, answers the service's delivery
 * probes, and exposes the SIP service's envelopes as a stream.
 */
export class SipTunnel {
  /** This tab's delivery identity, unique per tunnel incarnation. */
  readonly deliveryId: string;

  /** The delivery this one supersedes, or undefined for a fresh page. */
  readonly supersedes: string | undefined;

  private readonly proxy: SSProxy;
  private readonly randomUUID: () => string;
  private readonly timings: SipTunnelTimings;
  private readonly stopped$: Promise<void>;
  private resolveStopped: () => void = () => {};

  private self: SubscriberId | null = null;
  private started = false;
  private stopped = false;
  private status: SipServiceStatus = { state: "connecting" };
  private helloAcked = false;

  private readonly statusListeners = new Set<
    (status: SipServiceStatus) => void
  >();
  private readonly subscribers = new Set<
    ReadableStreamDefaultController<SipTunnelEnvelope>
  >();
  private readonly replyWaiters = new Map<
    string,
    (ev: SignallingEvent | null) => void
  >();
  private readonly pendingRequests = new Map<string, PendingRequest>();
  private pendingWrites: PendingWrite[] = [];

  private reader: ReadableStreamDefaultReader<SignallingEvent> | null = null;
  private unsubscribeShutdown: (() => void) | null = null;
  private pageHide: (() => void) | null = null;
  private registerRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private helloTimer: ReturnType<typeof setInterval> | null = null;
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private probeTimer: ReturnType<typeof setInterval> | null = null;
  private probeTimeoutTimer: ReturnType<typeof setTimeout> | null = null;

  private readonly probePingId: string;
  private nextProbeSeq = 1;
  private probe: { msgId: string; seq: number } | null = null;

  constructor(proxy: SSProxy, options: SipTunnelOptions = {}) {
    this.proxy = proxy;
    this.randomUUID = options.randomUUID ?? (() => crypto.randomUUID());
    this.timings = { ...DEFAULT_SIP_TUNNEL_TIMINGS, ...options.timings };
    this.deliveryId = this.randomUUID();
    this.supersedes = options.replaces;
    this.probePingId = this.randomUUID();
    this.stopped$ = new Promise<void>((resolve) => {
      this.resolveStopped = resolve;
    });
  }

  /** True while the SIP capability can be used. */
  get available(): boolean {
    return this.status.state === "available";
  }

  getStatus(): SipServiceStatus {
    return this.status;
  }

  subscribeStatus(listener: (status: SipServiceStatus) => void): () => void {
    this.statusListeners.add(listener);
    return () => {
      this.statusListeners.delete(listener);
    };
  }

  /**
   * Connects the tunnel: registers in the sip channel, announces the
   * delivery, and starts the presence probe and the liveness answer loop.
   */
  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    this.unsubscribeShutdown = subscribeSSProxyShutdown(() => this.sendBye());
    if (typeof window !== "undefined") {
      this.pageHide = () => this.sendBye();
      window.addEventListener("pagehide", this.pageHide);
    }
    void this.readLoop();
    void this.registerLoop();
  }

  /** Ends the tunnel, telling the service this delivery is gone. */
  stop(): void {
    if (this.stopped) return;
    this.sendBye();
    this.stopped = true;
    this.resolveStopped();
    this.clearTimers();
    this.unsubscribeShutdown?.();
    this.unsubscribeShutdown = null;
    if (this.pageHide !== null && typeof window !== "undefined") {
      window.removeEventListener("pagehide", this.pageHide);
      this.pageHide = null;
    }
    const reader = this.reader;
    this.reader = null;
    if (reader !== null) void reader.cancel().catch(() => {});
    for (const waiter of this.replyWaiters.values()) waiter(null);
    this.replyWaiters.clear();
    this.rejectPending(new Error("The SIP tunnel is closed"));
    for (const controller of this.subscribers) {
      try {
        controller.close();
      } catch {
        // already closed
      }
    }
    this.subscribers.clear();
  }

  /**
   * A stream of the service's envelopes for this delivery: call and MESSAGE
   * events, plus nothing else. Cancelling unsubscribes.
   */
  getReadStream(): ReadableStream<SipTunnelEnvelope> {
    let controller: ReadableStreamDefaultController<SipTunnelEnvelope> | null =
      null;
    return new ReadableStream<SipTunnelEnvelope>({
      start: (c) => {
        controller = c;
        if (this.stopped) c.close();
        else this.subscribers.add(c);
      },
      cancel: () => {
        if (controller !== null) this.subscribers.delete(controller);
      },
    });
  }

  /**
   * Sends one envelope to the service. Writes wait for the sip-channel
   * registration; while the relay reports the service unregistered they are
   * rejected, so a call fails fast instead of hanging.
   */
  send(envelope: SipTunnelEnvelope): Promise<void> {
    if (this.stopped || this.proxy.destroyed) {
      return Promise.reject(new Error("The SIP tunnel is closed"));
    }
    if (this.serviceUnregistered()) {
      return Promise.reject(new SipServiceUnavailableError());
    }
    if (this.self === null) {
      return new Promise<void>((resolve, reject) => {
        this.pendingWrites.push({ envelope, resolve, reject });
      });
    }
    // A postMessage is not a successful network write. Resolve only after the
    // connector reports that WebSocket/WebTransport accepted this exact frame.
    return this.writeEnvelope(envelope);
  }

  getWriteStream(): WritableStream<SipTunnelEnvelope> {
    return new WritableStream<SipTunnelEnvelope>({
      write: (envelope) => this.send(envelope),
    });
  }

  /** One credential-management request, answered by the service. */
  request(
    request: Omit<SipCredentialRequest, "requestId">,
  ): Promise<SipCredentialResponse> {
    const requestId = this.randomUUID();
    return new Promise<SipCredentialResponse>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        reject(new SipTunnelTimeoutError());
      }, this.timings.requestTimeoutMs);
      this.pendingRequests.set(requestId, { resolve, reject, timer });
      this.send({
        deliveryId: this.deliveryId,
        credentials: { ...request, requestId },
      }).catch((err: unknown) => {
        clearTimeout(timer);
        this.pendingRequests.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      });
    });
  }

  private serviceUnregistered(): boolean {
    return (
      this.status.state === "unavailable" &&
      (this.status.reason === "not-registered" ||
        this.status.reason === "registration-failed")
    );
  }

  private setStatus(status: SipServiceStatus): void {
    if (
      this.status.state === status.state &&
      (status.state !== "unavailable" ||
        (this.status.state === "unavailable" &&
          this.status.reason === status.reason))
    ) {
      return;
    }
    this.status = status;
    for (const listener of this.statusListeners) listener(status);
  }

  private clearTimers(): void {
    if (this.registerRetryTimer !== null) {
      clearTimeout(this.registerRetryTimer);
      this.registerRetryTimer = null;
    }
    if (this.helloTimer !== null) {
      clearInterval(this.helloTimer);
      this.helloTimer = null;
    }
    if (this.keepAliveTimer !== null) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    if (this.probeTimer !== null) {
      clearInterval(this.probeTimer);
      this.probeTimer = null;
    }
    if (this.probeTimeoutTimer !== null) {
      clearTimeout(this.probeTimeoutTimer);
      this.probeTimeoutTimer = null;
    }
  }

  private rejectPending(err: Error): void {
    for (const pending of this.pendingRequests.values()) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pendingRequests.clear();
    for (const write of this.pendingWrites) write.reject(err);
    this.pendingWrites = [];
  }

  private async readLoop(): Promise<void> {
    const reader = this.proxy.getReadStream().getReader();
    this.reader = reader;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        this.handleEvent(value);
      }
    } catch {
      // A destroyed proxy also closes the stream; both paths converge here.
    } finally {
      if (this.reader === reader) this.reader = null;
      reader.releaseLock();
    }
    if (!this.stopped) this.stop();
  }

  private async registerLoop(): Promise<void> {
    while (!this.stopped && !this.proxy.destroyed) {
      const msgId = this.randomUUID();
      const reply = this.awaitReply(msgId, this.timings.registerReplyTimeoutMs);
      // The subscriber id is the transport's to stamp: in the sip channel it
      // is the session's authenticated identity, never the wire value.
      void this.writeRaw({
        from: {}, ttl: DEFAULT_TTL,
        to: {},
        msgId,
        c2SEv: {
          register: {
            subscriberId: "",
            channelId: WELLKNOWN_CH_ID_SIP,
            visible: false,
            username: "",
          },
        },
      }).catch(() => {});
      const ev = await reply;
      if (this.stopped) return;
      const result = ev?.s2CEv?.registerResult;
      if (result !== undefined && result.subscriberId !== "") {
        this.self = result.subscriberId;
        this.onRegistered();
        return;
      }
      this.setStatus({ state: "unavailable", reason: "registration-failed" });
      await Promise.race([this.delay(this.timings.registerRetryIntervalMs), this.stopped$]);
    }
  }

  private delay(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      this.registerRetryTimer = setTimeout(() => {
        this.registerRetryTimer = null;
        resolve();
      }, ms);
    });
  }

  private awaitReply(
    msgId: string,
    timeoutMs: number,
  ): Promise<SignallingEvent | null> {
    return new Promise<SignallingEvent | null>((resolve) => {
      const timer = setTimeout(() => {
        this.replyWaiters.delete(msgId);
        resolve(null);
      }, timeoutMs);
      this.replyWaiters.set(msgId, (ev) => {
        clearTimeout(timer);
        resolve(ev);
      });
    });
  }

  private onRegistered(): void {
    this.keepAliveTimer = setInterval(
      () => this.sendKeepAlive(),
      this.timings.keepAliveIntervalMs,
    );
    this.probeTimer = setInterval(
      () => this.sendProbe(),
      this.timings.probeIntervalMs,
    );
    this.sendHello();
    this.sendProbe();
    const pending = this.pendingWrites;
    this.pendingWrites = [];
    for (const write of pending) {
      void this.writeEnvelope(write.envelope).then(
        () => write.resolve(),
        () => write.reject(new Error("The SIP tunnel write failed")),
      );
    }
  }

  private sendKeepAlive(): void {
    if (this.self === null) return;
    void this.writeRaw({
      from: {}, ttl: DEFAULT_TTL,
      to: {},
      msgId: this.randomUUID(),
      c2SEv: {
        channelKeepAlive: {
          channelId: WELLKNOWN_CH_ID_SIP,
          subscriberId: this.self,
        },
      },
    }).catch(() => {});
  }

  private sendHello(): void {
    void this.writeEnvelope({
      deliveryId: this.deliveryId,
      hello:
        this.supersedes !== undefined ? { replaces: this.supersedes } : {},
    }).catch(() => {});
    if (this.helloTimer === null && !this.helloAcked) {
      this.helloTimer = setInterval(() => {
        if (this.helloAcked) {
          if (this.helloTimer !== null) clearInterval(this.helloTimer);
          this.helloTimer = null;
          return;
        }
        this.sendHello();
      }, this.timings.helloRetryIntervalMs);
    }
  }

  /**
   * One signalling-layer c2c ping to the service's address. The relay answers
   * with an error when the service is not registered there; a registered but
   * unresponsive service is caught by the pong deadline.
   */
  private sendProbe(): void {
    if (this.stopped || this.self === null || this.probe !== null) return;
    const msgId = this.randomUUID();
    const seq = this.nextProbeSeq;
    this.probe = { msgId, seq };
    void this.writeRaw({
      from: {}, ttl: DEFAULT_TTL,
      to: {},
      msgId,
      c2CEv: {
        channelId: WELLKNOWN_CH_ID_SIP,
        fromUserId: "", fromSubscriber: this.self,
        toSubscriber: WELLKNOWN_SIP_USER_ID,
        ping: { pingId: this.probePingId, sequenceNumber: seq, ackSequenceNumber: 0 },
      },
    }).catch(() => {});
    if (this.probeTimeoutTimer !== null) clearTimeout(this.probeTimeoutTimer);
    this.probeTimeoutTimer = setTimeout(() => {
      this.probeTimeoutTimer = null;
      if (this.probe?.msgId !== msgId) return;
      this.probe = null;
      this.nextProbeSeq = seq + 1;
      this.markUnavailable("no-response");
    }, this.timings.probeTimeoutMs);
  }

  private handlePong(pong: SipTunnelPingPong): void {
    if (
      this.probe === null ||
      pong.pingId !== this.probePingId ||
      pong.ackSequenceNumber !== this.probe.seq + 1
    ) {
      return;
    }
    this.nextProbeSeq = pong.ackSequenceNumber;
    this.probe = null;
    if (this.probeTimeoutTimer !== null) {
      clearTimeout(this.probeTimeoutTimer);
      this.probeTimeoutTimer = null;
    }
    this.setStatus({ state: "available" });
  }

  private markUnavailable(reason: SipUnavailableReason): void {
    this.helloAcked = false;
    if (this.self !== null) this.sendHello();
    this.setStatus({ state: "unavailable", reason });
    if (reason !== "no-response") {
      for (const [id, pending] of this.pendingRequests) {
        clearTimeout(pending.timer);
        pending.reject(new SipServiceUnavailableError());
        this.pendingRequests.delete(id);
      }
    }
  }

  private handleEvent(ev: SignallingEvent): void {
    const arp = ev.broadcast?.arp;
    if (arp !== undefined) {
      // This tab answers ARP for the layer-3 address it holds in the sip
      // channel — and only for it; the transport stamps the layer-2
      // address into the reply.
      if (
        arp.operation === "request" &&
        arp.channelId === WELLKNOWN_CH_ID_SIP &&
        arp.subscriberId === this.self
      ) {
        void this.writeRaw({
          from: {}, ttl: DEFAULT_TTL,
          to: ev.from,
          msgId: this.randomUUID(),
          inReplyTo: ev.msgId,
          broadcast: {
            arp: {
              operation: "reply",
              channelId: arp.senderChannelId ?? "",
              subscriberId: arp.senderSubscriberId ?? "",
              senderChannelId: arp.channelId,
              senderSubscriberId: arp.subscriberId,
              epAddr: { ...this.proxy.endpoint },
            },
          },
        }).catch(() => {});
      }
      return;
    }
    if (ev.inReplyTo !== undefined) {
      const waiter = this.replyWaiters.get(ev.inReplyTo);
      if (waiter !== undefined) {
        this.replyWaiters.delete(ev.inReplyTo);
        waiter(ev);
      }
    }
    const err = ev.s2CEv?.err;
    if (
      err !== undefined &&
      ev.inReplyTo !== undefined &&
      (err.errorCode === ErrorCode.SubscriberNotFound ||
        err.errorCode === ErrorCode.ChannelNotFound)
    ) {
      // The relay could not resolve an address this tunnel wrote to. For a
      // probe — or any tunnel message — that address is the service's, so the
      // SIP capability is unavailable until it registers again.
      if (this.probe?.msgId === ev.inReplyTo) {
        this.probe = null;
        this.nextProbeSeq += 1;
        if (this.probeTimeoutTimer !== null) {
          clearTimeout(this.probeTimeoutTimer);
          this.probeTimeoutTimer = null;
        }
      }
      this.markUnavailable("not-registered");
      return;
    }
    const c2c = ev.c2CEv;
    if (c2c === undefined || c2c.channelId !== WELLKNOWN_CH_ID_SIP) return;
    // Only the service's own stamped identity may speak, and only to this
    // session's identity.
    if (
      c2c.fromSubscriber !== WELLKNOWN_SIP_USER_ID ||
      c2c.fromUserId !== WELLKNOWN_SIP_USER_ID ||
      (!this.proxy.isProviderSource(ev.from) &&
        ev.from?.userId !== WELLKNOWN_SIP_USER_ID) ||
      this.self === null ||
      c2c.toSubscriber !== this.self
    ) {
      return;
    }
    if (c2c.pong !== undefined) {
      this.handlePong(c2c.pong);
      return;
    }
    if (typeof c2c.opaque !== "string" || c2c.opaque === "") return;
    let envelope: SipTunnelEnvelope;
    try {
      envelope = JSON.parse(c2c.opaque) as SipTunnelEnvelope;
    } catch {
      return; // malformed payloads are dropped, mirroring the server side
    }
    if (
      envelope === null ||
      typeof envelope !== "object" ||
      envelope.deliveryId !== this.deliveryId
    ) {
      return; // another tab's delivery
    }
    this.handleEnvelope(envelope);
  }

  private handleEnvelope(envelope: SipTunnelEnvelope): void {
    if (envelope.helloAck === true) {
      this.helloAcked = true;
      if (this.helloTimer !== null) {
        clearInterval(this.helloTimer);
        this.helloTimer = null;
      }
      this.setStatus({ state: "available" });
      return;
    }
    if (envelope.ping !== undefined) {
      // The service's delivery probe: answered at once, never gated on the
      // service's own availability status.
      void this.writeEnvelope({
        deliveryId: this.deliveryId,
        pong: {
          pingId: envelope.ping.pingId,
          sequenceNumber: envelope.ping.sequenceNumber,
          ackSequenceNumber: envelope.ping.sequenceNumber + 1,
        },
      }).catch(() => {});
      return;
    }
    if (envelope.credentialsResult !== undefined) {
      const pending = this.pendingRequests.get(envelope.credentialsResult.requestId);
      if (pending !== undefined) {
        clearTimeout(pending.timer);
        this.pendingRequests.delete(envelope.credentialsResult.requestId);
        pending.resolve(envelope.credentialsResult);
      }
      return;
    }
    if (envelope.sipCall === undefined && envelope.sipMessage === undefined) {
      return;
    }
    for (const controller of this.subscribers) {
      try {
        controller.enqueue(envelope);
      } catch {
        // the subscriber cancelled between its cancel callback and here
      }
    }
  }

  private c2cEvent(envelope: SipTunnelEnvelope): SignallingEvent {
    return {
      from: {}, ttl: DEFAULT_TTL,
      to: {},
      msgId: this.randomUUID(),
      c2CEv: {
        channelId: WELLKNOWN_CH_ID_SIP,
        fromUserId: "",
        fromSubscriber: this.self ?? "",
        toSubscriber: WELLKNOWN_SIP_USER_ID,
        opaque: JSON.stringify(envelope),
      },
    };
  }

  private writeEnvelope(envelope: SipTunnelEnvelope): Promise<void> {
    return this.writeRaw(this.c2cEvent(envelope));
  }

  private writeRaw(ev: SignallingEvent): Promise<void> {
    if (this.stopped || this.proxy.destroyed) {
      return Promise.reject(new Error("The SIP tunnel is closed"));
    }
    try {
      return this.proxy.send(ev);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private sendBye(): void {
    if (this.self === null) return;
    void this.writeEnvelope({ deliveryId: this.deliveryId, bye: true }).catch(
      () => {},
    );
  }
}
