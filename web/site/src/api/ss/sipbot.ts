"use client";

import { useEffect } from "react";

import { useSSProxy } from "./react";
import type { SSProxy } from "./proxy";
import {
  conciseSIPReason,
  ExternalSIPDialError,
  type UseExternalSIPResult,
} from "./sip";
import {
  DEFAULT_TTL,
  WELLKNOWN_CH_ID_MAIN,
  type SignallingEvent,
  type SubscriberId,
} from "./types";

export const SIP_BOT_PROTOCOL = "sip-bot/v1";
export const SIP_BOT_USER_ID = "bot:sip";
export const SIP_BOT_SUBSCRIBER_ID = "sipbot";

const MAX_ENVELOPE_BYTES = 32 << 10;
const MAX_CREDENTIAL_BYTES = 256;
const encoder = new TextEncoder();
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/;
const DTMF_DIGITS = /^[0-9A-D*#]$/;

interface BrowserDialRequest {
  requestId: string;
  op: "browser.dial";
  call: {
    callId: string;
    credentialId: string;
    target: string;
    kind: "voice" | "video";
  };
}

type SipBotResponse =
  | {
      requestId: string;
      ok: true;
      call: { callId: string };
    }
  | {
      requestId: string;
      ok: false;
      error: { code: string; message: string };
    };

type SipBotEnvelope =
  | { protocol: typeof SIP_BOT_PROTOCOL; response: SipBotResponse }
  | {
      protocol: typeof SIP_BOT_PROTOCOL;
      request: {
        requestId: string;
        op: "browser.dtmf";
        dtmf: { callId: string; digit: string };
      };
    };

export interface SipBotControlOptions {
  proxy: SSProxy;
  /** Null until this proxy's current main-channel registration is ready. */
  getSubscriberId: () => SubscriberId | null;
  dial: UseExternalSIPResult["dial"];
  randomUUID?: () => string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): boolean {
  const actual = Object.keys(value);
  return (
    actual.length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}

function isUUID(value: unknown): value is string {
  return typeof value === "string" && UUID.test(value);
}

function validText(value: unknown, maxBytes: number): value is string {
  return (
    typeof value === "string" &&
    value.trim() !== "" &&
    !CONTROL_CHARACTERS.test(value) &&
    encoder.encode(value).byteLength <= maxBytes
  );
}

/** Strictly decodes the only bot-to-browser operation accepted on main. */
function decodeBrowserDial(raw: string): BrowserDialRequest | null {
  if (raw === "" || encoder.encode(raw).byteLength > MAX_ENVELOPE_BYTES) {
    return null;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  if (
    !isRecord(decoded) ||
    !hasExactKeys(decoded, ["protocol", "request"]) ||
    decoded.protocol !== SIP_BOT_PROTOCOL ||
    !isRecord(decoded.request) ||
    !hasExactKeys(decoded.request, ["requestId", "op", "call"]) ||
    !isUUID(decoded.request.requestId) ||
    decoded.request.op !== "browser.dial" ||
    !isRecord(decoded.request.call)
  ) {
    return null;
  }
  const call = decoded.request.call;
  if (
    !hasExactKeys(call, ["callId", "credentialId", "target", "kind"]) ||
    !isUUID(call.callId) ||
    !validText(call.credentialId, MAX_CREDENTIAL_BYTES) ||
    !validText(call.target, MAX_ENVELOPE_BYTES) ||
    (call.kind !== "voice" && call.kind !== "video")
  ) {
    return null;
  }
  return {
    requestId: decoded.request.requestId,
    op: "browser.dial",
    call: {
      callId: call.callId,
      credentialId: call.credentialId,
      target: call.target,
      kind: call.kind,
    },
  };
}

/**
 * Thin main-channel adapter for sip-bot. Its own SSProxy read stream fans out
 * independently of chat, registration, and SIP consumers. No SIP offer or
 * backend address is implemented here: dialing enters ExternalSIPClient's
 * existing path and responses only report whether that offer was written.
 */
export class SipBotControl {
  private readonly proxy: SSProxy;
  private readonly getSubscriberId: () => SubscriberId | null;
  private readonly dial: UseExternalSIPResult["dial"];
  private readonly randomUUID: () => string;
  private reader: ReadableStreamDefaultReader<SignallingEvent> | null = null;
  private started = false;
  private stopped = false;

  constructor(options: SipBotControlOptions) {
    this.proxy = options.proxy;
    this.getSubscriberId = options.getSubscriberId;
    this.dial = options.dial;
    this.randomUUID = options.randomUUID ?? (() => crypto.randomUUID());
  }

  start(): void {
    if (this.started || this.stopped) return;
    this.started = true;
    void this.readLoop();
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    const reader = this.reader;
    this.reader = null;
    if (reader !== null) void reader.cancel().catch(() => {});
  }

  private async readLoop(): Promise<void> {
    const reader = this.proxy.getReadStream().getReader();
    this.reader = reader;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await this.handleEvent(value);
      }
    } catch {
      // Proxy teardown closes the independent stream and all its siblings.
    } finally {
      if (this.reader === reader) this.reader = null;
      reader.releaseLock();
    }
    if (!this.stopped) this.stop();
  }

  private async handleEvent(event: SignallingEvent): Promise<void> {
    const c2c: unknown = event.c2CEv;
    const subscriberId = this.getSubscriberId();
    if (
      this.stopped ||
      subscriberId === null ||
      !isRecord(c2c) ||
      c2c.channelId !== WELLKNOWN_CH_ID_MAIN ||
      c2c.fromSubscriber !== SIP_BOT_SUBSCRIBER_ID ||
      c2c.toSubscriber !== subscriberId ||
      c2c.fromUserId !== SIP_BOT_USER_ID ||
      (!this.proxy.isProviderSource(event.from) &&
        event.from?.userId !== SIP_BOT_USER_ID) ||
      typeof c2c.opaque !== "string"
    ) {
      return;
    }
    const request = decodeBrowserDial(c2c.opaque);
    if (request === null) return;

    let response: SipBotResponse;
    try {
      const callId = await this.dial(request.call, {
        callId: request.call.callId,
        sendDTMF: (digit) =>
          this.sendDTMF(request.call.callId, digit),
      });
      response =
        callId === null
          ? {
              requestId: request.requestId,
              ok: false,
              error: {
                code: "unavailable",
                message: "External SIP client is unavailable",
              },
            }
          : {
              requestId: request.requestId,
              ok: true,
              call: { callId },
            };
    } catch (error) {
      response = {
        requestId: request.requestId,
        ok: false,
        error: {
          code:
            error instanceof ExternalSIPDialError ? error.code : "internal",
          message: conciseSIPReason(error, "Unable to start call"),
        },
      };
    }
    this.writeBestEffort({ protocol: SIP_BOT_PROTOCOL, response });
  }

  private sendDTMF(callId: string, digit: string): void {
    if (!DTMF_DIGITS.test(digit)) return;
    this.writeBestEffort({
      protocol: SIP_BOT_PROTOCOL,
      request: {
        requestId: this.randomUUID(),
        op: "browser.dtmf",
        dtmf: { callId, digit },
      },
    });
  }

  private writeBestEffort(envelope: SipBotEnvelope): void {
    const subscriberId = this.getSubscriberId();
    if (this.stopped || subscriberId === null) return;
    try {
      this.proxy.sendNow({
        // The relay stamps the outer source and validates the main subscriber.
        from: {}, ttl: DEFAULT_TTL,
        to: {},
        msgId: this.randomUUID(),
        c2CEv: {
          channelId: WELLKNOWN_CH_ID_MAIN,
          fromUserId: "", fromSubscriber: subscriberId,
          toSubscriber: SIP_BOT_SUBSCRIBER_ID,
          opaque: JSON.stringify(envelope),
        },
      });
    } catch (error) {
      if (!this.stopped) console.error("sip-bot control write failed", error);
    }
  }
}

/** Starts only for the ready main incarnation and replaces it on reconnect. */
export function useSipBotControl(
  sip: Pick<UseExternalSIPResult, "dial">,
  subscriberId: SubscriberId | null,
): void {
  const proxy = useSSProxy();
  const dial = sip.dial;

  useEffect(() => {
    if (proxy === null || subscriberId === null) return;
    const control = new SipBotControl({
      proxy,
      getSubscriberId: () => subscriberId,
      dial,
    });
    control.start();
    return () => control.stop();
  }, [proxy, subscriberId, dial]);
}
