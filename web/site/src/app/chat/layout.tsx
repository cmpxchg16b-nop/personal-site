"use client";

import type { ReactNode } from "react";

import { AudioGraphProvider } from "@/api/audio/audiograph";
import { CameraProvider } from "@/api/media/camera";
import { SSProxyProvider } from "@/api/ss/react";
import { SIPProxyProvider } from "@/api/ss/sipProxy";

// The /chat segment owns separate signalling-server and external-SIP sockets:
// mounting it connects both (retrying until each handshake succeeds). The
// SSProxy singleton survives leaving the segment and is reused on return while
// still connected; SIP has its own independent connection cache and lifecycle.
//
// The segment likewise provides the audio graph singleton the voice
// calls run through (see api/audio/audiograph.tsx); unlike the proxy it
// is fully released on unmount, so leaving /chat never leaves the
// microphone open.
export default function ChatLayout({ children }: { children: ReactNode }) {
  return (
    <SSProxyProvider>
      <SIPProxyProvider>
        <CameraProvider>
          <AudioGraphProvider>{children}</AudioGraphProvider>
        </CameraProvider>
      </SIPProxyProvider>
    </SSProxyProvider>
  );
}
