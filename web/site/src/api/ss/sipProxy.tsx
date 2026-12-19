"use client";

/**
 * External SIP uses the SSProxy wire transport over its own authenticated
 * WebSocket. Its connection cache, reconnect loop, and shutdown notification
 * are deliberately independent of the SSProxy singleton used by chat peers.
 */

import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";

import {
  connectSSProxy,
  type SSProxy,
  type SSProxyDisconnectReason,
} from "./proxy";

/** The dedicated browser-to-SIP-service endpoint. */
export const DEFAULT_SIP_URL = "/api/sip/ws";

/** SIP has the same stream API as SS, but never shares its socket or cache. */
export type SIPProxy = SSProxy;

interface Connection {
  proxy: SIPProxy | null;
  promise: Promise<SIPProxy>;
}

// Only SIP callers share this attempt/instance. It is separate from the
// module-level SS connection in proxy.ts.
let current: Connection | null = null;

// Shutdown must also stop providers whose first connection is still in flight.
const shutdownSubscribers = new Set<() => void>();

export function subscribeSIPProxyShutdown(cb: () => void): () => void {
  shutdownSubscribers.add(cb);
  return () => {
    shutdownSubscribers.delete(cb);
  };
}

/**
 * Returns the current SIP connection, connecting first if needed. Concurrent
 * SIP callers share an attempt, but no call is delegated to getSSProxy().
 */
export function getSIPProxy(
  url: string | URL = DEFAULT_SIP_URL,
): Promise<SIPProxy> {
  if (current && (current.proxy === null || !current.proxy.destroyed)) {
    return current.promise;
  }
  const promise = connectSSProxy(url).then(
    (proxy) => {
      if (current?.promise === promise) current.proxy = proxy;
      return proxy;
    },
    (err: unknown) => {
      if (current?.promise === promise) current = null;
      throw err;
    },
  );
  current = { proxy: null, promise };
  return promise;
}

/**
 * Closes only the SIP connection. In-flight attempts are closed as soon as
 * their endpoint hello completes, and subscribers stop their reconnect loops.
 */
export function closeSIPProxy(): void {
  const conn = current;
  current = null;
  for (const cb of [...shutdownSubscribers]) cb();
  if (!conn) return;
  if (conn.proxy !== null) {
    conn.proxy.close("shutdown");
  } else {
    void conn.promise.then(
      (proxy) => proxy.close("shutdown"),
      () => {},
    );
  }
}

const SIPProxyContext = createContext<SIPProxy | null>(null);

/**
 * Keeps the dedicated SIP socket connected with the same reconnect/shutdown
 * semantics as SSProxyProvider, without sharing the SSProxy singleton.
 */
export function SIPProxyProvider({
  url = DEFAULT_SIP_URL,
  children,
}: {
  url?: string;
  children: ReactNode;
}) {
  const [proxy, setProxy] = useState<SIPProxy | null>(null);

  useEffect(() => {
    let live = true;
    let retryTimer: number | undefined;
    const clearRetry = () => {
      if (retryTimer !== undefined) {
        window.clearTimeout(retryTimer);
        retryTimer = undefined;
      }
    };
    const shutdown = () => {
      if (!live) return;
      live = false;
      setProxy(null);
      clearRetry();
    };
    const unsubscribe = subscribeSIPProxyShutdown(shutdown);

    const connect = () => {
      if (!live) return;
      getSIPProxy(url)
        .then((p) => {
          if (!live) return;
          p.ondisconnect = (reason: SSProxyDisconnectReason) => {
            if (reason === "shutdown") {
              shutdown();
              return;
            }
            if (!live) return;
            setProxy(null);
            connect();
          };
          setProxy(p);
        })
        .catch((err) => {
          if (!live) return;
          console.error("external SIP: connection failed, retrying in 2s", err);
          retryTimer = window.setTimeout(connect, 2000);
        });
    };
    connect();

    return () => {
      live = false;
      unsubscribe();
      clearRetry();
    };
  }, [url]);

  return (
    <SIPProxyContext.Provider value={proxy}>
      {children}
    </SIPProxyContext.Provider>
  );
}

/** Returns the dedicated SIP connection, or null while it reconnects. */
export function useSIPProxy(): SIPProxy | null {
  return useContext(SIPProxyContext);
}
