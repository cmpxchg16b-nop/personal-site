// Package iceservers serves the WebRTC ICE server URLs of the server
// configuration document's <iceServer/> entries (see
// pkg/models/serverconfig and serverConfig.xsd in the project root) at
// GET /api/iceServers. The endpoint needs no authentication — it is on
// the server's JWT whitelist — because a visitor needs the ICE servers
// to establish the WebRTC sessions the signalling server brokers. Every
// request is answered with the complete ICE server configurations matching
// the request's origin (entries without an allowedOrigin match every origin),
// plus the original concatenated and deduplicated flat URL list for older
// clients. URLs in one structured entry share the same credentials.
package iceservers

import (
	"encoding/json"
	"net/http"
	"strings"

	"github.com/pion/webrtc/v4"

	pkgapicommon "personal-site/pkg/api/common"
)

// IceServerEntry is one <iceServer/> entry of the configuration
// document. Every URL in ICEServer shares that entry's credentials.
// AllowedOrigin restricts the entry to matching browser request origins;
// bot configuration never constructs this origin-scoped wrapper.
type IceServerEntry struct {
	ICEServer     webrtc.ICEServer
	AllowedOrigin string
}

// ParseURLs parses the comma-separated urls attribute of an
// <iceServer/> entry into a list of URLs. Surrounding whitespace is
// ignored; empty parts are dropped.
func ParseURLs(s string) []string {
	var urls []string
	for _, part := range strings.Split(s, ",") {
		if url := strings.TrimSpace(part); url != "" {
			urls = append(urls, url)
		}
	}
	return urls
}

// responseBody is the JSON body of GET /api/iceServers. URLs retains the
// original flat response for older clients. ICEServers preserves the
// credential-sharing groups required by RTCPeerConnection; new clients use it.
type responseBody struct {
	URLs       []string           `json:"urls"`
	ICEServers []webrtc.ICEServer `json:"iceServers"`
}

// IceServersHandler is an http.Handler that serves the configured ICE
// servers as JSON. The entries are fixed at construction time, so the
// the handler is stateless and safe for concurrent use.
type IceServersHandler struct {
	entries []IceServerEntry
}

// NewIceServersHandler constructs an IceServersHandler serving the given
// entries.
func NewIceServersHandler(entries []IceServerEntry) *IceServersHandler {
	return &IceServersHandler{entries: entries}
}

func (h *IceServersHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		w.Header().Set("Allow", "GET")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(h.responseForRequest(r))
}

// responseForRequest concatenates every entry matching the request's origin —
// an entry with an empty AllowedOrigin matches every origin. The legacy flat
// URL list is deduplicated globally in first-seen order. The structured list
// instead preserves every non-empty credential-sharing group verbatim: the
// same URI may legitimately occur again with different TURN credentials.
// Both lists are non-nil so their JSON representations stay arrays.
func (h *IceServersHandler) responseForRequest(r *http.Request) responseBody {
	origin := pkgapicommon.RequestOrigin(r)
	seen := make(map[string]struct{})
	body := responseBody{
		URLs:       make([]string, 0),
		ICEServers: make([]webrtc.ICEServer, 0),
	}
	for _, e := range h.entries {
		if e.AllowedOrigin != "" && e.AllowedOrigin != origin {
			continue
		}
		if len(e.ICEServer.URLs) > 0 {
			server := e.ICEServer
			server.URLs = append([]string(nil), e.ICEServer.URLs...)
			body.ICEServers = append(body.ICEServers, server)
		}
		for _, url := range e.ICEServer.URLs {
			if _, dup := seen[url]; dup {
				continue
			}
			seen[url] = struct{}{}
			body.URLs = append(body.URLs, url)
		}
	}
	return body
}
