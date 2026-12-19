"use client";

import type { ReactNode } from "react";

import { AudioGraphProvider } from "@/api/audio/audiograph";
import { CameraProvider } from "@/api/media/camera";
import { SSProxyProvider } from "@/api/ss/react";
import { SipTunnelProvider } from "@/api/ss/siptunnelProvider";

// The /chat segment owns the signalling-server socket and the user-level SIP
// tunnel that rides on it: mounting it connects the SSProxy singleton
// (retrying until the handshake succeeds) and, per socket, a SipTunnel that
// carries SIP signalling as opaque c2c payloads. The SSProxy singleton
// survives leaving the segment and is reused on return while still connected.
//
// The segment likewise provides the audio graph singleton the voice
// calls run through (see api/audio/audiograph.tsx); unlike the proxy it
// is fully released on unmount, so leaving /chat never leaves the
// microphone open.
export default function ChatLayout({ children }: { children: ReactNode }) {
  return (
    <SSProxyProvider>
      <SipTunnelProvider>
        <CameraProvider>
          <AudioGraphProvider>{children}</AudioGraphProvider>
        </CameraProvider>
      </SipTunnelProvider>
    </SSProxyProvider>
  );
}
