import { randomUUID as nodeRandomUUID } from "node:crypto";

import WebSocket from "ws";

import { COLLABORATION_CHANNEL_ID, DEFAULT_SIGNALING_TTL } from "../identity";

export interface EPAddr {
  readonly userId?: string;
  readonly userSessionId?: string;
  readonly serviceId?: string;
  readonly linkId?: string;
}

export interface RegisterResult {
  readonly channelId: string;
  readonly subscriberId: string;
  readonly visible?: boolean;
}

export interface SignalingEvent {
  readonly from: EPAddr;
  readonly to: EPAddr;
  readonly ttl: number;
  readonly msgId: string;
  readonly inReplyTo?: string;
  readonly c2SEv?: {
    readonly register?: {
      readonly subscriberId: string;
      readonly channelId: string;
      readonly visible?: boolean;
      readonly username: string;
    };
    readonly channelKeepAlive?: {
      readonly channelId: string;
      readonly subscriberId: string;
    };
  };
  readonly s2CEv?: {
    readonly endpoint?: EPAddr;
    readonly err?: {
      readonly errorCode: number;
      readonly errorMsg: string;
    };
    readonly registerResult?: RegisterResult;
  };
  readonly c2CEv?: {
    readonly fromUserId: string;
    readonly fromSubscriber: string;
    readonly toSubscriber: string;
    readonly channelId: string;
    readonly opaque?: string;
    readonly ping?: {
      readonly pingId: string;
      readonly sequenceNumber: number;
    };
    readonly pong?: {
      readonly pingId: string;
      readonly ackSequenceNumber: number;
    };
  };
  readonly broadcast?: {
    readonly arp?: {
      readonly operation: "request" | "reply";
      readonly channelId: string;
      readonly subscriberId: string;
      readonly senderChannelId?: string;
      readonly senderSubscriberId?: string;
      readonly epAddr?: EPAddr;
    };
  };
  readonly icmp?: {
    readonly error?: {
      readonly type: 11;
      readonly code: 0;
      readonly message: string;
      readonly original: {
        readonly msgId: string;
        readonly from: EPAddr;
        readonly to: EPAddr;
        readonly ttl: number;
      };
    };
  };
}

export type SignalingSocketData = string | Buffer | ArrayBuffer | Buffer[];

/** The small ws surface used here keeps deterministic fake sockets easy to write. */
export interface SignalingWebSocket {
  readonly readyState: number;
  send(data: string, callback?: (error?: Error | null) => void): void;
  close(code?: number, reason?: string): void;
  terminate?(): void;
  on(event: "open", listener: () => void): this;
  on(
    event: "message",
    listener: (data: SignalingSocketData, isBinary: boolean) => void,
  ): this;
  on(event: "close", listener: (code: number, reason: Buffer) => void): this;
  on(event: "error", listener: (error: Error) => void): this;
}

export interface SignalingWebSocketOptions {
  readonly headers: Readonly<Record<string, string>>;
}

export type SignalingWebSocketFactory = (
  url: string,
  options: SignalingWebSocketOptions,
) => SignalingWebSocket;

export interface SignalingConnectionOptions {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly subscriberId: string;
  readonly expectedSubscriberId?: string;
  readonly channelId?: string;
  readonly registerReplyTimeoutMs: number;
  readonly keepAliveIntervalMs: number;
  readonly webSocketFactory?: SignalingWebSocketFactory;
  readonly randomUUID?: () => string;
  readonly onEvent: (event: SignalingEvent) => void;
  readonly onDisconnect: (error: Error) => void;
}

export function signalingDebug(
  event: string,
  details: Record<string, unknown> = {},
): void {
  if (process.env.COLLABORATION_DEBUG !== "1") return;
  console.error(
    JSON.stringify({ source: "collaboration-signaling", event, ...details }),
  );
}

interface Hello {
  readonly endpoint: EPAddr;
  readonly provider: EPAddr;
}

interface RegistrationWaiter {
  readonly msgId: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

const FLOOD_ADDRESS: EPAddr = {
  serviceId: "ff:ff:ff:ff:ff:ff",
  linkId: "ff:ff:ff:ff:ff:ff",
};
const KEEP_ALIVE_PREFIX = "collaboration-keepalive:";

function defaultWebSocketFactory(
  url: string,
  options: SignalingWebSocketOptions,
): SignalingWebSocket {
  return new WebSocket(url, { headers: options.headers });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function address(value: unknown): EPAddr | null {
  if (!isRecord(value)) return null;
  const result: {
    userId?: string;
    userSessionId?: string;
    serviceId?: string;
    linkId?: string;
  } = {};
  for (const key of [
    "userId",
    "userSessionId",
    "serviceId",
    "linkId",
  ] as const) {
    const field = value[key];
    if (field === undefined) continue;
    if (typeof field !== "string") return null;
    result[key] = field;
  }
  return result;
}

export function sameEPAddr(left: EPAddr, right: EPAddr): boolean {
  return (
    (left.userId ?? "") === (right.userId ?? "") &&
    (left.userSessionId ?? "") === (right.userSessionId ?? "") &&
    (left.serviceId ?? "") === (right.serviceId ?? "") &&
    (left.linkId ?? "") === (right.linkId ?? "")
  );
}

export function isZeroEPAddr(value: EPAddr | null | undefined): boolean {
  return value === null || value === undefined || sameEPAddr(value, {});
}

export function isFloodEPAddr(value: EPAddr | null | undefined): boolean {
  return (
    value !== null && value !== undefined && sameEPAddr(value, FLOOD_ADDRESS)
  );
}

export function isUnicastEPAddr(value: EPAddr | null | undefined): boolean {
  if (
    value === null ||
    value === undefined ||
    isZeroEPAddr(value) ||
    isFloodEPAddr(value)
  ) {
    return false;
  }
  const user =
    Boolean(value.userId) &&
    Boolean(value.userSessionId) &&
    Boolean(value.linkId) &&
    !value.serviceId;
  const service =
    !value.userId &&
    !value.userSessionId &&
    Boolean(value.serviceId) &&
    Boolean(value.linkId);
  return user || service;
}

function textData(data: SignalingSocketData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  return Buffer.concat(data).toString("utf8");
}

function parseEvent(
  data: SignalingSocketData,
  isBinary: boolean,
): SignalingEvent {
  if (isBinary) throw new Error("signaling event must be a text frame");
  const parsed: unknown = JSON.parse(textData(data));
  if (!isRecord(parsed)) throw new Error("signaling event must be an object");
  const from = address(parsed.from);
  const to = address(parsed.to);
  if (from === null || to === null) {
    throw new Error("signaling event has an invalid address");
  }
  const ttl = parsed.ttl ?? 0;
  if (
    typeof ttl !== "number" ||
    !Number.isInteger(ttl) ||
    ttl < 0 ||
    ttl > 255
  ) {
    throw new Error("signaling event has an invalid TTL");
  }
  const msgId = parsed.msgId ?? "";
  if (typeof msgId !== "string")
    throw new Error("signaling event has an invalid message id");
  return { ...parsed, from, to, ttl, msgId };
}

function parseHello(data: SignalingSocketData, isBinary: boolean): Hello {
  const event = parseEvent(data, isBinary);
  const endpoint = address(event.s2CEv?.endpoint);
  if (endpoint === null)
    throw new Error("first signaling frame has no endpoint hello");
  if (
    !isUnicastEPAddr(event.from) ||
    !event.from.serviceId ||
    event.ttl === 0 ||
    event.msgId === ""
  ) {
    throw new Error(
      "endpoint hello has an invalid provider, TTL, or message id",
    );
  }
  if (
    !isUnicastEPAddr(endpoint) ||
    !endpoint.userId ||
    !endpoint.userSessionId ||
    !sameEPAddr(event.to, endpoint)
  ) {
    throw new Error("endpoint hello has an incomplete or mismatched endpoint");
  }
  return { endpoint, provider: { ...event.from } };
}

/**
 * One authenticated SS WebSocket incarnation. It owns hello validation,
 * identity registration/keepalive, the L3 TTL gate, ARP answers, and the only
 * ordered writer for that socket. Reconnect policy belongs to its caller.
 */
export class SignalingConnection {
  private readonly options: SignalingConnectionOptions;
  private readonly channelId: string;
  private readonly randomUUID: () => string;
  private readonly webSocketFactory: SignalingWebSocketFactory;
  private socket: SignalingWebSocket | null = null;
  private socketOpened = false;
  private endpointAddress: EPAddr | null = null;
  private providerAddress: EPAddr | null = null;
  private selfSubscriberId: string | null = null;
  private state: "new" | "connecting" | "registered" | "closed" = "new";
  private connectPromise: Promise<RegisterResult> | null = null;
  private resolveConnect: ((result: RegisterResult) => void) | null = null;
  private rejectConnect: ((error: Error) => void) | null = null;
  private registration: RegistrationWaiter | null = null;
  private registrationStarted = false;
  private earlyEvents: SignalingEvent[] = [];
  private keepAliveTimer: ReturnType<typeof setInterval> | null = null;
  private writeTail: Promise<void> = Promise.resolve();

  constructor(options: SignalingConnectionOptions) {
    this.options = options;
    this.channelId = options.channelId ?? COLLABORATION_CHANNEL_ID;
    this.randomUUID = options.randomUUID ?? nodeRandomUUID;
    this.webSocketFactory = options.webSocketFactory ?? defaultWebSocketFactory;
  }

  get registered(): boolean {
    return this.state === "registered";
  }

  get endpoint(): EPAddr {
    if (this.endpointAddress === null)
      throw new Error("endpoint hello has not arrived");
    return { ...this.endpointAddress };
  }

  get provider(): EPAddr {
    if (this.providerAddress === null)
      throw new Error("endpoint hello has not arrived");
    return { ...this.providerAddress };
  }

  get subscriberId(): string {
    if (this.selfSubscriberId === null)
      throw new Error("identity registration has not completed");
    return this.selfSubscriberId;
  }

  connect(): Promise<RegisterResult> {
    if (this.connectPromise !== null) return this.connectPromise;
    if (this.state === "closed") {
      return Promise.reject(new Error("signaling connection is closed"));
    }
    this.state = "connecting";
    this.connectPromise = new Promise<RegisterResult>((resolve, reject) => {
      this.resolveConnect = resolve;
      this.rejectConnect = reject;
    });
    try {
      const socket = this.webSocketFactory(this.options.url, {
        headers: this.options.headers,
      });
      this.socket = socket;
      socket.on("open", () => this.handleOpen());
      socket.on("message", (data, isBinary) =>
        this.handleMessage(data, isBinary),
      );
      socket.on("close", (code, reason) => {
        this.shutdown(
          new Error(
            `signaling WebSocket closed (${String(code)}): ${reason.toString("utf8")}`,
          ),
        );
      });
      socket.on("error", (error) => this.shutdown(error));
    } catch (error) {
      this.shutdown(error instanceof Error ? error : new Error(String(error)));
    }
    return this.connectPromise;
  }

  send(event: SignalingEvent): Promise<void> {
    signalingDebug("send", {
      msgId: event.msgId,
      toSubscriber: event.c2CEv?.toSubscriber,
      fromSubscriber: event.c2CEv?.fromSubscriber,
      channelId: event.c2CEv?.channelId ?? event.c2SEv?.register?.channelId,
      subscriberId: event.c2SEv?.register?.subscriberId,
      arp: event.broadcast?.arp?.operation,
      register: event.c2SEv?.register !== undefined,
    });
    let out = {
      ...event,
      from: { ...event.from },
      to: { ...event.to },
      ttl: event.ttl,
    };
    if (
      (out.c2SEv !== undefined || out.c2CEv !== undefined) &&
      isZeroEPAddr(out.to) &&
      this.providerAddress !== null
    ) {
      out = { ...out, to: { ...this.providerAddress } };
    }
    const arp = out.broadcast?.arp;
    if (arp?.operation === "reply") {
      const target =
        isZeroEPAddr(out.to) && this.providerAddress !== null
          ? { ...this.providerAddress }
          : out.to;
      out = {
        ...out,
        to: target,
        broadcast: {
          arp: {
            ...arp,
            ...(this.endpointAddress !== null
              ? { epAddr: { ...this.endpointAddress } }
              : arp.epAddr !== undefined
                ? { epAddr: arp.epAddr }
                : {}),
          },
        },
      };
    }
    let frame: string;
    try {
      frame = JSON.stringify(out);
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error(String(error)),
      );
    }
    const written = this.writeTail.then(() => this.writeFrame(frame));
    this.writeTail = written.catch(() => undefined);
    return written.catch((error: unknown) => {
      const cause = error instanceof Error ? error : new Error(String(error));
      this.shutdown(cause);
      throw cause;
    });
  }

  sendOpaque(toSubscriber: string, opaque: string): Promise<void> {
    if (!this.registered) {
      return Promise.reject(
        new Error("identity registration has not completed"),
      );
    }
    return this.send({
      from: {},
      to: {},
      ttl: DEFAULT_SIGNALING_TTL,
      msgId: this.randomUUID(),
      c2CEv: {
        channelId: this.channelId,
        fromUserId: "",
        fromSubscriber: this.subscriberId,
        toSubscriber,
        opaque,
      },
    });
  }

  close(): void {
    this.shutdown(new Error("signaling connection closed"));
  }

  private handleOpen(): void {
    if (this.state === "closed") return;
    this.socketOpened = true;
    if (this.endpointAddress !== null) this.startRegistration();
  }

  private handleMessage(data: SignalingSocketData, isBinary: boolean): void {
    if (this.state === "closed") return;
    if (this.endpointAddress === null) {
      try {
        const hello = parseHello(data, isBinary);
        this.endpointAddress = hello.endpoint;
        this.providerAddress = hello.provider;
        if (this.socketOpened) this.startRegistration();
      } catch (error) {
        this.shutdown(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
      return;
    }
    let event: SignalingEvent;
    try {
      event = parseEvent(data, isBinary);
    } catch {
      return;
    }
    if (event.s2CEv?.endpoint !== undefined) return;
    if (
      (event.c2CEv !== undefined ||
        event.s2CEv !== undefined ||
        event.broadcast !== undefined ||
        event.icmp !== undefined) &&
      !isFloodEPAddr(event.to) &&
      !sameEPAddr(event.to, this.endpointAddress)
    ) {
      return;
    }
    if (event.ttl === 0) {
      this.reportTimeExceeded(event);
      return;
    }
    if (
      this.registration !== null &&
      this.registration.msgId === event.inReplyTo
    ) {
      if (
        this.providerAddress === null ||
        !sameEPAddr(event.from, this.providerAddress)
      )
        return;
      this.completeRegistration(event);
      return;
    }
    const error = event.s2CEv?.err;
    if (error !== undefined) {
      signalingDebug("signaling error", {
        code: error.errorCode,
        message: error.errorMsg,
        inReplyTo: event.inReplyTo,
      });
    }
    if (
      error !== undefined &&
      (error.errorCode === 2 || error.errorCode === 3) &&
      event.inReplyTo?.startsWith(KEEP_ALIVE_PREFIX) === true
    ) {
      this.shutdown(
        new Error(`collaboration identity membership lost: ${error.errorMsg}`),
      );
      return;
    }
    if (this.state !== "registered") {
      if (event.c2CEv !== undefined || event.broadcast !== undefined) {
        this.earlyEvents.push(event);
      }
      return;
    }
    if (this.answerARP(event)) return;
    this.options.onEvent(event);
  }

  private startRegistration(): void {
    if (this.registrationStarted || this.state !== "connecting") return;
    this.registrationStarted = true;
    const msgId = this.randomUUID();
    const timer = setTimeout(() => {
      this.shutdown(new Error("identity registration reply timed out"));
    }, this.options.registerReplyTimeoutMs);
    this.registration = { msgId, timer };
    void this.send({
      from: {},
      to: {},
      ttl: DEFAULT_SIGNALING_TTL,
      msgId,
      c2SEv: {
        register: {
          subscriberId: this.options.subscriberId,
          channelId: this.channelId,
          visible: false,
          username: "",
        },
      },
    }).catch(() => undefined);
  }

  private completeRegistration(event: SignalingEvent): void {
    const registration = this.registration;
    if (registration === null) return;
    clearTimeout(registration.timer);
    this.registration = null;
    const error = event.s2CEv?.err;
    if (error !== undefined) {
      this.shutdown(
        new Error(
          `identity registration rejected (${String(error.errorCode)}): ${error.errorMsg}`,
        ),
      );
      return;
    }
    const result = event.s2CEv?.registerResult;
    if (
      result === undefined ||
      result.channelId !== this.channelId ||
      result.subscriberId === "" ||
      (this.options.expectedSubscriberId !== undefined &&
        result.subscriberId !== this.options.expectedSubscriberId)
    ) {
      this.shutdown(
        new Error(
          "identity registration returned an unexpected service address",
        ),
      );
      return;
    }
    this.selfSubscriberId = result.subscriberId;
    this.state = "registered";
    this.resolveConnect?.(result);
    this.resolveConnect = null;
    this.rejectConnect = null;
    this.keepAliveTimer = setInterval(
      () => this.sendKeepAlive(),
      this.options.keepAliveIntervalMs,
    );
    const early = this.earlyEvents;
    this.earlyEvents = [];
    for (const earlyEvent of early) {
      if (!this.answerARP(earlyEvent)) this.options.onEvent(earlyEvent);
    }
  }

  private sendKeepAlive(): void {
    if (!this.registered) return;
    void this.send({
      from: {},
      to: {},
      ttl: DEFAULT_SIGNALING_TTL,
      msgId: KEEP_ALIVE_PREFIX + this.randomUUID(),
      c2SEv: {
        channelKeepAlive: {
          channelId: this.channelId,
          subscriberId: this.subscriberId,
        },
      },
    }).catch(() => undefined);
  }

  private answerARP(event: SignalingEvent): boolean {
    const arp = event.broadcast?.arp;
    if (arp === undefined) return false;
    signalingDebug("arp", {
      operation: arp.operation,
      channelId: arp.channelId,
      subscriberId: arp.subscriberId,
      registered: this.registered,
      selfSubscriberId: this.selfSubscriberId,
    });
    if (
      this.registered &&
      arp.operation === "request" &&
      arp.channelId === this.channelId &&
      arp.subscriberId === this.selfSubscriberId
    ) {
      void this.send({
        from: {},
        to: { ...event.from },
        ttl: DEFAULT_SIGNALING_TTL,
        msgId: this.randomUUID(),
        inReplyTo: event.msgId,
        broadcast: {
          arp: {
            operation: "reply",
            channelId: arp.senderChannelId ?? "",
            subscriberId: arp.senderSubscriberId ?? "",
            senderChannelId: arp.channelId,
            senderSubscriberId: arp.subscriberId,
            epAddr: this.endpoint,
          },
        },
      }).catch(() => undefined);
    }
    return true;
  }

  private reportTimeExceeded(event: SignalingEvent): void {
    if (
      event.icmp !== undefined ||
      isFloodEPAddr(event.to) ||
      !isUnicastEPAddr(event.from)
    ) {
      return;
    }
    void this.send({
      from: {},
      to: { ...event.from },
      ttl: DEFAULT_SIGNALING_TTL,
      msgId: this.randomUUID(),
      icmp: {
        error: {
          type: 11,
          code: 0,
          message: "time to live exceeded in transit",
          original: {
            msgId: event.msgId,
            from: { ...event.from },
            to: { ...event.to },
            ttl: event.ttl,
          },
        },
      },
    }).catch(() => undefined);
  }

  private writeFrame(frame: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const socket = this.socket;
      if (this.state === "closed" || !this.socketOpened || socket === null) {
        reject(new Error("signaling WebSocket is not open"));
        return;
      }
      socket.send(frame, (error) => {
        // ws reports a successful send with null, not only undefined.
        if (error === undefined || error === null) resolve();
        else reject(error);
      });
    });
  }

  private shutdown(error: Error): void {
    if (this.state === "closed") return;
    this.state = "closed";
    if (this.registration !== null) {
      clearTimeout(this.registration.timer);
      this.registration = null;
    }
    if (this.keepAliveTimer !== null) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
    this.earlyEvents = [];
    this.rejectConnect?.(error);
    this.resolveConnect = null;
    this.rejectConnect = null;
    this.options.onDisconnect(error);
    const socket = this.socket;
    if (socket !== null && socket.readyState !== 3) {
      try {
        if (socket.readyState === 0 && socket.terminate !== undefined)
          socket.terminate();
        else socket.close();
      } catch {
        socket.terminate?.();
      }
    }
  }
}
