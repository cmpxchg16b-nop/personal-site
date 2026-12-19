import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { closeSSProxy, getSSProxy, type SSProxy } from "./proxy";
import {
  closeSIPProxy,
  DEFAULT_SIP_URL,
  getSIPProxy,
  type SIPProxy,
} from "./sipProxy";
import {
  WELLKNOWN_SVC_ID_SIP,
  WELLKNOWN_SVC_ID_SS,
  type SignallingEvent,
} from "./types";

class MockWebSocket {
  static readonly OPEN = 1;
  static instances: MockWebSocket[] = [];

  readonly url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;

  constructor(url: string | URL) {
    this.url = String(url);
    MockWebSocket.instances.push(this);
  }

  open(): void {
    this.readyState = MockWebSocket.OPEN;
    this.onopen?.();
  }

  receiveJSON(value: unknown): void {
    this.onmessage?.({ data: JSON.stringify(value) });
  }

  send(): void {}

  close = vi.fn((): void => {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  });
}

function hello(serviceId: string): SignallingEvent {
  const endpoint = { userId: "user", userSessionId: "session" };
  return {
    from: { serviceId },
    to: endpoint,
    msgId: "hello-message",
    s2CEv: { endpoint },
  };
}

function latestSocket(): MockWebSocket {
  const ws = MockWebSocket.instances.at(-1);
  if (ws === undefined) throw new Error("no WebSocket was constructed");
  return ws;
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 10; index++) await Promise.resolve();
}

async function completeHello(
  ws: MockWebSocket,
  serviceId: string,
): Promise<void> {
  ws.open();
  await flushMicrotasks();
  ws.receiveJSON(hello(serviceId));
  await flushMicrotasks();
}

async function connectedPair(): Promise<{
  ss: SSProxy;
  sip: SIPProxy;
  ssWS: MockWebSocket;
  sipWS: MockWebSocket;
}> {
  const ssAttempt = getSSProxy();
  const ssWS = latestSocket();
  const sipAttempt = getSIPProxy();
  const sipWS = latestSocket();
  await completeHello(ssWS, WELLKNOWN_SVC_ID_SS);
  await completeHello(sipWS, WELLKNOWN_SVC_ID_SIP);
  return {
    ss: await ssAttempt,
    sip: await sipAttempt,
    ssWS,
    sipWS,
  };
}

beforeEach(() => {
  MockWebSocket.instances = [];
  const values = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => values.delete(key),
    },
  });
  vi.stubGlobal("WebSocket", MockWebSocket);
});

afterEach(async () => {
  closeSIPProxy();
  closeSSProxy();
  await flushMicrotasks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("dedicated SIP proxy connection", () => {
  it("uses /api/sip/ws and stays independent of the SSProxy singleton", async () => {
    const { ss, sip, ssWS, sipWS } = await connectedPair();

    expect(DEFAULT_SIP_URL).toBe("/api/sip/ws");
    expect(ssWS.url).toBe("/api/ss/ws");
    expect(sipWS.url).toBe("/api/sip/ws");
    expect(sip).not.toBe(ss);
    expect(sipWS).not.toBe(ssWS);
    await expect(getSIPProxy()).resolves.toBe(sip);
    await expect(getSSProxy()).resolves.toBe(ss);
  });

  it("closes and reconnects SIP without replacing the SS connection", async () => {
    const { ss, sip, ssWS, sipWS } = await connectedPair();

    closeSIPProxy();
    expect(sip.destroyed).toBe(true);
    expect(sipWS.close).toHaveBeenCalledTimes(1);
    expect(ss.destroyed).toBe(false);
    expect(ssWS.close).not.toHaveBeenCalled();

    const replacementAttempt = getSIPProxy();
    const replacementWS = latestSocket();
    await completeHello(replacementWS, WELLKNOWN_SVC_ID_SIP);
    const replacement = await replacementAttempt;
    expect(replacement).not.toBe(sip);
    expect(replacementWS.url).toBe("/api/sip/ws");
    await expect(getSSProxy()).resolves.toBe(ss);
    expect(MockWebSocket.instances.map((ws) => ws.url)).toEqual([
      "/api/ss/ws",
      "/api/sip/ws",
      "/api/sip/ws",
    ]);

    closeSSProxy();
    expect(ss.destroyed).toBe(true);
    expect(replacement.destroyed).toBe(false);
  });

  it("closes an in-flight SIP attempt after logout", async () => {
    const attempt = getSIPProxy();
    const ws = latestSocket();
    ws.open();
    await flushMicrotasks();

    closeSIPProxy();
    ws.receiveJSON(hello(WELLKNOWN_SVC_ID_SIP));
    const proxy = await attempt;
    await flushMicrotasks();

    expect(proxy.destroyed).toBe(true);
    expect(ws.close).toHaveBeenCalledTimes(1);
  });
});
