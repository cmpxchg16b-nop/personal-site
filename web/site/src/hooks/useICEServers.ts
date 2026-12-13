"use client";

import { useQuery } from "@tanstack/react-query";

// fetchICEServers calls GET /api/iceServers: the WebRTC ICE server
// configurations for the caller's origin (the <iceServer/> entries of
// serverConfig.xml, see pkg/api/iceservers). The endpoint sits on the
// JWT whitelist, so it answers anonymous callers too. The urls fallback
// keeps compatibility with older servers that returned only a flat URL list.
async function fetchICEServers(): Promise<RTCIceServer[]> {
  const res = await fetch("/api/iceServers");
  if (!res.ok) throw new Error(`failed to fetch ICE servers: ${res.status}`);
  const body = (await res.json()) as {
    iceServers?: RTCIceServer[];
    urls?: string[];
  };
  if (body.iceServers !== undefined) return body.iceServers;
  const urls = body.urls ?? [];
  return urls.length > 0 ? [{ urls }] : [];
}

// useICEServers fetches and caches the ICE server configurations under the
// "iceServers" query key. The list only changes with the server
// configuration, so it is never considered stale.
export function useICEServers() {
  return useQuery({
    queryKey: ["iceServers"],
    queryFn: fetchICEServers,
    staleTime: Infinity,
  });
}
