"use client";

/**
 * SSProxy is the browser-side facade to the signalling server: it
 * wraps one connected Dedicated Worker and vends it as native streams — inbound
 * SignallingEvents fanned out to per-consumer ReadableStreams: every
 * getReadStream() call returns a brand new stream that duplicates every
 * SS message, so any number of consumers (e.g. useSignalling and a
 * PerfectNegotiator) can read concurrently and never touch the socket
 * themselves; outbound ones fanned in from per-consumer WritableStreams:
 * every getWriteStream() call returns a brand new stream whose writes all
 * funnel into the socket, so any number of writers can hold a lock
 * concurrently. Besides JSON framing, it exposes the identity validated by
 * the connection hello and drops flooded events addressed to anyone else.
 *
 * A single module-level singleton is managed by getSSProxy(): the first
 * call connects and every later call shares the same instance until the
 * connection drops. On disconnect — whatever the reason — the SSProxy
 * destroys itself (the read stream closes, writes start failing), and the
 * next getSSProxy() call builds a fresh one.
 */

import {
  isEndpointIdentity,
  readIdentityHint,
  writeStoredIdentity,
  type EndpointIdentity,
} from "./identity";
import {
  WorkerConnectorClient,
  type SSConnector,
} from "./connector_client";
import type { SSConnectorOptions } from "./connector_protocol";
import {
  DEFAULT_TTL,
  isFloodEPAddr,
  isUnicastEPAddr,
  isZeroEPAddr,
  sameEPAddr,
  type EPAddr,
  type SignallingEvent,
} from "./types";

/**
 * The default WebSocket endpoint and URL derivation input. The Worker resolves
 * it, tries an HTTPS WebTransport endpoint when configured/supported, and
 * otherwise uses this WS path. Development next.config.ts proxies /api/*.
 */
export const DEFAULT_SS_URL = "/api/ss/ws";

export type SSProxyDisconnectReason = "reconnect" | "shutdown";

export class SSProxy {
  /** Session identity for lifecycle/cache comparisons; deliberately no linkId. */
  readonly identity: EndpointIdentity;
  /** Authoritative complete per-connection L2 address, including linkId. */
  readonly endpoint: EPAddr;

  /** The provider endpoint learned from the same authoritative hello. */
  private readonly provider: EPAddr;

  /**
   * Assignable disconnect notification, fired exactly once after teardown.
   * `reconnect` covers network loss and the default close(); `shutdown` is an
   * explicit logout/401 close that must not trigger an automatic reconnect.
   */
  ondisconnect: ((reason: SSProxyDisconnectReason) => void) | null = null;

  private readonly connector: SSConnector;
  // Every getReadStream() call registers one subscriber controller;
  // inbound events are duplicated to all of them.
  private readonly subscribers = new Set<
    ReadableStreamDefaultController<SignallingEvent>
  >();
  // Eager CAM can deliver self-addressed c2c after hello but before React's
  // peer demux subscribes. Other readers (ping/registration) must not consume
  // that backlog. The demux acknowledges events as it actually reads them;
  // unacknowledged events survive a StrictMode reader cancellation/re-setup.
  private earlyC2C: SignallingEvent[] = [];
  private earlyC2CReaderActive = false;
  private earlyC2CDone = false;
  private destroyedFlag = false;

  /**
   * Wraps an already-open connector whose first-frame endpoint hello has been
   * validated. The proxy owns this Worker connection from here on.
   */
  constructor(connector: SSConnector, endpoint: EPAddr, provider: EPAddr) {
    this.connector = connector;
    this.endpoint = Object.freeze({ ...endpoint });
    this.identity = Object.freeze({
      userId: endpoint.userId!,
      userSessionId: endpoint.userSessionId!,
    });
    this.provider = Object.freeze({ ...provider });

    connector.setCloseHandler(() => this.destroy("reconnect"));
    connector.setFrameHandler((frame) => {
      if (this.destroyedFlag || frame === null) {
        return;
      }
      let ev: SignallingEvent;
      try {
        const parsed: unknown = JSON.parse(frame);
        if (parsed === null || typeof parsed !== "object") return;
        ev = parsed as SignallingEvent;
      } catch {
        return; // malformed frames are dropped, mirroring the server side
      }
      if (
        (ev.c2CEv !== undefined ||
          ev.s2CEv !== undefined ||
          ev.broadcast !== undefined ||
          ev.icmp !== undefined) &&
        !isFloodEPAddr(ev.to) &&
        (!isUnicastEPAddr(ev.to) || !sameEPAddr(ev.to, this.endpoint))
      ) {
        return;
      }
      if (ev.ttl === undefined) ev = { ...ev, ttl: 0 };
      if (!Number.isInteger(ev.ttl) || ev.ttl < 0 || ev.ttl > 255) return;
      if (ev.ttl === 0) {
        this.reportTimeExceeded(ev);
        return;
      }
      if (ev.c2CEv !== undefined && !this.earlyC2CDone) {
        this.earlyC2C.push(ev);
      }
      for (const sub of this.subscribers) {
        try {
          sub.enqueue(ev);
        } catch {
          // the subscriber cancelled between its cancel callback and here
        }
      }
    });
  }

  /** Diagnostic only; consumers never branch on the physical transport. */
  get transport() {
    return this.connector.transport;
  }

  /**
   * Returns a brand new ReadableStream carrying a copy of every inbound
   * signalling event from now on; any number of consumers can read
   * concurrently. The peer demux passes replayEarlyC2C to claim self-addressed
   * c2c retained since the hello; ordinary readers never receive that backlog.
   * Cancelling the stream unsubscribes it — the socket keeps serving the
   * others. A stream created after destruction closes immediately.
   */
  getReadStream({
    replayEarlyC2C = false,
  }: { replayEarlyC2C?: boolean } = {}): ReadableStream<SignallingEvent> {
    let controller: ReadableStreamDefaultController<SignallingEvent> | null =
      null;
    let ownsEarlyC2CReader = false;
    return new ReadableStream<SignallingEvent>({
      start: (c) => {
        controller = c;
        if (this.destroyedFlag) {
          c.close();
        } else {
          if (
            replayEarlyC2C &&
            !this.earlyC2CDone &&
            !this.earlyC2CReaderActive
          ) {
            this.earlyC2CReaderActive = true;
            ownsEarlyC2CReader = true;
            for (const ev of this.earlyC2C) c.enqueue(ev);
          }
          this.subscribers.add(c);
        }
      },
      cancel: () => {
        if (controller) {
          this.subscribers.delete(controller);
        }
        if (ownsEarlyC2CReader) {
          this.earlyC2CReaderActive = false;
          ownsEarlyC2CReader = false;
        }
      },
    });
  }

  /**
   * Acknowledges one early c2c event after the peer demux's reader.read has
   * yielded it. Unacknowledged events remain replayable if StrictMode cancels
   * and recreates that reader. Events are compared by identity, matching the
   * exact object produced by the socket's JSON parse.
   */
  acknowledgeEarlyC2C(ev: SignallingEvent): void {
    if (this.earlyC2CDone) return;
    const index = this.earlyC2C.indexOf(ev);
    if (index < 0) return;
    this.earlyC2C.splice(index, 1);
    if (this.earlyC2C.length === 0) {
      this.earlyC2CDone = true;
      this.earlyC2CReaderActive = false;
    }
  }

  /**
   * Outbound signalling events: every call returns a brand new
   * WritableStream whose writes all funnel into the socket — the fan-in
   * counterpart of getReadStream's fan-out, so any number of writers
   * (e.g. useSignalling and several PerfectNegotiators) can write
   * concurrently. Writes settle on the Worker's transport ACK/NACK;
   * closing a stream only retires that writer, never the socket.
   */
  getWriteStream(): WritableStream<SignallingEvent> {
    return new WritableStream<SignallingEvent>({
      write: (ev) => this.send(ev),
    });
  }

  /**
   * Posts one event in the caller's own task, without a WritableStream queue.
   * The physical ACK/NACK is necessarily asynchronous; this is only for
   * best-effort pagehide/logout notices. Normal callers use send()/write().
   */
  sendNow(ev: SignallingEvent): void {
    void this.send(ev).catch((error) => {
      if (!this.destroyedFlag) {
        console.error("SSProxy: best-effort write failed", error);
      }
    });
  }

  /** True once the connection has dropped and this proxy is unusable. */
  get destroyed(): boolean {
    return this.destroyedFlag;
  }

  /**
   * Closes the connection and destroys the proxy (ondisconnect fires, the
   * read streams close, writes start failing). Idempotent. The default asks
   * the provider to reconnect; closeSSProxy uses `shutdown` instead.
   */
  close(reason: SSProxyDisconnectReason = "reconnect"): void {
    this.destroy(reason);
  }

  /** Serialize and submit one original event, resolving only on transport ACK. */
  send(ev: SignallingEvent): Promise<void> {
    if (this.destroyedFlag) {
      throw new Error("SSProxy: the connection is not open");
    }
    if (
      (ev.c2SEv !== undefined || ev.c2CEv !== undefined) &&
      isZeroEPAddr(ev.to)
    ) {
      ev = { ...ev, to: { ...this.provider } };
    }
    if (ev.ttl === undefined) ev = { ...ev, ttl: DEFAULT_TTL };
    return this.connector.sendFrame(JSON.stringify(ev));
  }

  /** Whether addr is exactly the Provider learned from this socket's hello. */
  isProviderSource(addr: EPAddr): boolean {
    return sameEPAddr(addr, this.provider);
  }

  // SSProxy is the browser endpoint's single L3 TTL gate. The original packet
  // never reaches early-C2C or subscribers; ICMP errors/floods do not recurse.
  private reportTimeExceeded(ev: SignallingEvent): void {
    if (ev.icmp !== undefined || isFloodEPAddr(ev.to) || !isUnicastEPAddr(ev.from)) {
      return;
    }
    try {
      void this.send({
        from: {},
        to: { ...ev.from },
        ttl: DEFAULT_TTL,
        msgId: crypto.randomUUID(),
        icmp: {
          error: {
            type: 11,
            code: 0,
            message: "time to live exceeded in transit",
            original: {
              msgId: ev.msgId,
              from: { ...ev.from },
              to: { ...ev.to },
              ttl: ev.ttl,
            },
          },
        },
      }).catch(() => {});
    } catch {
      // A closing socket cannot deliver the asynchronous network error.
    }
  }

  /**
   * Tears the connection down exactly once: closes every subscriber stream
   * (so pending readers see done), makes writes fail, closes the socket,
   * then notifies ondisconnect. The Worker drains briefly before termination.
   */
  private destroy(reason: SSProxyDisconnectReason): void {
    if (this.destroyedFlag) return;
    this.destroyedFlag = true;
    for (const sub of this.subscribers) {
      try {
        sub.close();
      } catch {
        // already closed
      }
    }
    this.subscribers.clear();
    this.earlyC2C = [];
    try {
      this.connector.close();
    } catch {
      // ignore
    }
    this.ondisconnect?.(reason);
  }
}

const ENDPOINT_HELLO_TIMEOUT_MS = 5000;

interface EndpointHello {
  identity: EndpointIdentity;
  endpoint: EPAddr;
  provider: EPAddr;
}

// The first frame must prove the exact session bound to this Worker and identify
// its provider. Ordinary events are deliberately not buffered or interpreted
// before that proof.
function waitForEndpointHello(connector: SSConnector): Promise<EndpointHello> {
  return new Promise<EndpointHello>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearTimeout(timeoutId);
      connector.setFrameHandler(null);
      connector.setCloseHandler(null);
    };
    const fail = (what: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      try {
        connector.close();
      } catch {
        // The failed handshake is already unusable.
      }
      reject(new Error(`SSProxy: endpoint hello failed: ${what}`));
    };

    const onFrame = (frame: string | null) => {
      if (settled) return;
      let ev: SignallingEvent;
      try {
        if (frame === null) throw new Error("binary first frame");
        const parsed: unknown = JSON.parse(frame);
        if (parsed === null || typeof parsed !== "object") {
          throw new Error("non-object first frame");
        }
        ev = parsed as SignallingEvent;
      } catch {
        fail("first frame is not a valid event");
        return;
      }
      const endpoint = ev.s2CEv?.endpoint;
      if (
        typeof ev.from?.serviceId !== "string" ||
        ev.from.serviceId.length === 0 ||
        !isUnicastEPAddr(ev.from) ||
        typeof ev.msgId !== "string" ||
        ev.msgId.length === 0 ||
        !Number.isInteger(ev.ttl) ||
        ev.ttl <= 0 ||
        ev.ttl > 255 ||
        !isEndpointIdentity(ev.to) ||
        !isEndpointIdentity(endpoint) ||
        !isUnicastEPAddr(ev.to) ||
        !isUnicastEPAddr(endpoint) ||
        !sameEPAddr(ev.to, endpoint)
      ) {
        fail("invalid endpoint hello");
        return;
      }
      settled = true;
      cleanup();
      resolve({
        identity: {
          userId: endpoint.userId,
          userSessionId: endpoint.userSessionId,
        },
        endpoint: { ...endpoint },
        provider: { ...ev.from },
      });
    };
    const timeoutId = setTimeout(
      () => fail(`timed out after ${ENDPOINT_HELLO_TIMEOUT_MS}ms`),
      ENDPOINT_HELLO_TIMEOUT_MS,
    );
    connector.setCloseHandler((message) => fail(`closed before hello: ${message}`));
    // Installing this handler may synchronously drain an already-buffered hello;
    // timeoutId must therefore be initialized before this call.
    connector.setFrameHandler(onFrame);
  });
}

// A Connection is one connection attempt: the promise handed out to
// callers, plus the SSProxy it produced — null while the WebSocket is
// still connecting.
interface Connection {
  proxy: SSProxy | null;
  promise: Promise<SSProxy>;
}

// The module-level singleton, shared by every getSSProxy() caller until
// the proxy dies.
let current: Connection | null = null;

// Providers also need the shutdown intent while a connection attempt is still
// in flight, when there is no SSProxy on which to receive a close reason yet.
const shutdownSubscribers = new Set<() => void>();

export function subscribeSSProxyShutdown(cb: () => void): () => void {
  shutdownSubscribers.add(cb);
  return () => {
    shutdownSubscribers.delete(cb);
  };
}

/**
 * Returns the singleton SSProxy, connecting first if needed: the promise
 * resolves once the WebSocket is established and its endpoint hello validated.
 * Concurrent callers share one connection attempt. After a disconnect — or a
 * failed attempt — the next call builds a fresh instance.
 *
 * `url` is used only when a new connection is opened; while a live
 * singleton exists it is returned as-is, whatever URL is passed.
 */
export function getSSProxy(
  url: string | URL = DEFAULT_SS_URL,
  options?: SSConnectorOptions,
): Promise<SSProxy> {
  // Share the live instance — or the in-flight attempt, whose proxy is
  // not assigned yet.
  if (current && (current.proxy === null || !current.proxy.destroyed)) {
    return current.promise;
  }
  // Read the stale-allowed hint before dialing, but never use it to validate
  // this connection or filter its events. The server hello below replaces it.
  readIdentityHint();
  const promise = connectSSProxy(url, options).then(
    (proxy) => {
      // A discarded logout/401 attempt must neither repopulate the cleared
      // identity cache nor publish itself; closeSSProxy() closes its result.
      if (current?.promise === promise) {
        writeStoredIdentity(proxy.identity);
        current.proxy = proxy;
      }
      return proxy;
    },
    (err: unknown) => {
      // A failed attempt is not cached: the next call starts fresh.
      if (current?.promise === promise) {
        current = null;
      }
      throw err;
    },
  );
  current = { proxy: null, promise };
  return promise;
}

/**
 * Opens one standalone proxy without reading or changing the SS singleton.
 * The caller owns the returned connection and must close it when appropriate.
 * This is used by transports such as external SIP that share the wire framing
 * and endpoint-hello validation but have their own endpoint and lifecycle.
 */
export function connectSSProxy(
  url: string | URL = DEFAULT_SS_URL,
  options?: SSConnectorOptions,
): Promise<SSProxy> {
  return (async () => {
    const connector = new WorkerConnectorClient();
    try {
      await connector.connect(String(url), options);
      const hello = await waitForEndpointHello(connector);
      return new SSProxy(connector, hello.endpoint, hello.provider);
    } catch (error) {
      connector.close();
      throw error;
    }
  })();
}

/**
 * Closes and discards the current singleton, if any — e.g. when the
 * session is gone (logout). An in-flight attempt is closed as soon as it
 * produces a proxy. The next getSSProxy() call builds a fresh instance.
 */
export function closeSSProxy(): void {
  const conn = current;
  current = null;
  for (const cb of [...shutdownSubscribers]) cb();
  if (!conn) {
    return;
  }
  if (conn.proxy !== null) {
    conn.proxy.close("shutdown");
  } else {
    // The attempt is still connecting: close whatever it produces.
    void conn.promise.then(
      (proxy) => proxy.close("shutdown"),
      () => {}, // a failed attempt needs no closing
    );
  }
}
