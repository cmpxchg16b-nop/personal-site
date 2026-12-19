"use client";

/**
 * React integration for the user-level SIP tunnel.
 *
 * SipTunnelProvider — mounted by the /chat segment's layout — owns one
 * SipTunnel per SSProxy incarnation: a replacement signalling socket is a new
 * tunnel, which announces itself as superseding the previous delivery. The
 * tunnel is constructed while rendering (it has no side effects until
 * start()), started from an effect, and torn down when the provider unmounts.
 * Components read the tunnel with useSipTunnel() and the SIP capability's
 * availability with useSipServiceStatus().
 */

import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { useSSProxy } from "./react";
import { SipTunnel, type SipServiceStatus } from "./siptunnel";
import type { SSProxy } from "./proxy";

interface SipTunnelState {
  proxy: SSProxy | null;
  tunnel: SipTunnel | null;
  status: SipServiceStatus;
}

const CONNECTING: SipServiceStatus = { state: "connecting" };

const SipTunnelContext = createContext<SipTunnelState>({
  proxy: null,
  tunnel: null,
  status: CONNECTING,
});

export function SipTunnelProvider({ children }: { children: ReactNode }) {
  const proxy = useSSProxy();
  const [state, setState] = useState<SipTunnelState>({
    proxy: null,
    tunnel: null,
    status: CONNECTING,
  });
  const pendingStop = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Adjust the state while rendering: a different socket is a different
  // tunnel — which supersedes the delivery of the socket it replaces — and
  // while there is none the capability is merely connecting.
  let current = state;
  if (state.proxy !== proxy) {
    current = {
      proxy,
      tunnel:
        proxy === null
          ? null
          : new SipTunnel(proxy, { replaces: state.tunnel?.deliveryId }),
      status: CONNECTING,
    };
    setState(current);
  }
  const tunnel = current.tunnel;

  useEffect(() => {
    if (tunnel === null) return;
    // A StrictMode remount re-runs this effect right after its cleanup; the
    // deferred teardown below is cancelled so the delivery survives it.
    if (pendingStop.current !== null) {
      clearTimeout(pendingStop.current);
      pendingStop.current = null;
    }
    const unsubscribe = tunnel.subscribeStatus((status) =>
      setState({ proxy, tunnel, status }),
    );
    tunnel.start();
    return () => {
      unsubscribe();
      pendingStop.current = setTimeout(() => {
        pendingStop.current = null;
        tunnel.stop();
      }, 0);
    };
  }, [proxy, tunnel]);

  const value = useMemo(
    () => ({ proxy, tunnel, status: current.status }),
    [proxy, tunnel, current.status],
  );
  return (
    <SipTunnelContext.Provider value={value}>
      {children}
    </SipTunnelContext.Provider>
  );
}

/** The current tab's SIP tunnel, or null while none is connected. */
export function useSipTunnel(): SipTunnel | null {
  return useContext(SipTunnelContext).tunnel;
}

/** Whether the SIP capability is currently usable. */
export function useSipServiceStatus(): SipServiceStatus {
  return useContext(SipTunnelContext).status;
}
