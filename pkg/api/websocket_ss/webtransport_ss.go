package websocket_ss

import (
	"context"
	"net/http"
	"slices"
	"strings"

	"github.com/google/uuid"
	"github.com/quic-go/webtransport-go"

	"personal-site/pkg/models/ss"
)

const (
	// WebTransportApplicationProtocol is negotiated independently of QUIC ALPN
	// (which remains h3) and describes the length-framed signalling protocol.
	WebTransportApplicationProtocol = "personal-site.signalling/v1"
)

// WebTransportSSHandler authenticates and upgrades WebTransport sessions, then
// attaches their first reliable bidirectional stream to the same client hub,
// Switch and Provider as WebSocket.
type WebTransportSSHandler struct {
	Server      *webtransport.Server
	Tickets     *TicketActor
	CheckOrigin func(*http.Request) bool

	hub *WebSocketSSHandler
}

func NewWebTransportSSHandler(hub *WebSocketSSHandler, tickets *TicketActor, server *webtransport.Server) *WebTransportSSHandler {
	h := &WebTransportSSHandler{
		Server:      server,
		Tickets:     tickets,
		CheckOrigin: CheckOriginAllowing(nil),
		hub:         hub,
	}
	if server != nil {
		if !slices.Contains(server.ApplicationProtocols, WebTransportApplicationProtocol) {
			server.ApplicationProtocols = append(server.ApplicationProtocols, WebTransportApplicationProtocol)
		}
		// Keep one configurable policy for both the explicit pre-upgrade check
		// and webtransport.Server's own mandatory Origin validation.
		server.CheckOrigin = func(r *http.Request) bool { return h.CheckOrigin(r) }
	}
	return h
}

func bearerCredential(header string) (string, bool) {
	scheme, credential, found := strings.Cut(header, " ")
	if !found || !strings.EqualFold(scheme, "Bearer") {
		return "", false
	}
	credential = strings.TrimSpace(credential)
	return credential, credential != "" && !strings.ContainsAny(credential, " \t\r\n")
}

func (h *WebTransportSSHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodConnect {
		w.Header().Set("Allow", http.MethodConnect)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	if h.Server == nil || h.Tickets == nil || h.hub == nil {
		http.Error(w, "WebTransport is not configured", http.StatusServiceUnavailable)
		return
	}
	if h.CheckOrigin == nil || !h.CheckOrigin(r) {
		http.Error(w, "origin not allowed", http.StatusForbidden)
		return
	}
	token, ok := bearerCredential(r.Header.Get("Authorization"))
	if !ok {
		w.Header().Set("WWW-Authenticate", "Bearer")
		http.Error(w, "missing WebTransport ticket", http.StatusUnauthorized)
		return
	}
	identity, err := h.Tickets.Redeem(r.Context(), token)
	if err != nil {
		w.Header().Set("WWW-Authenticate", "Bearer")
		http.Error(w, "invalid or expired WebTransport ticket", http.StatusUnauthorized)
		return
	}

	session, err := h.Server.Upgrade(w, r)
	if err != nil {
		// The ticket is intentionally consumed even if the transport handshake
		// fails after authentication; retries must obtain a fresh ticket.
		http.Error(w, "WebTransport upgrade failed", http.StatusBadRequest)
		return
	}
	if session.SessionState().ApplicationProtocol != WebTransportApplicationProtocol {
		_ = session.CloseWithError(1, "unsupported signalling application protocol")
		return
	}

	// The protocol uses exactly one long-lived client-created bidirectional
	// stream. Combine handler shutdown with session closure so a client that
	// closes normally before opening a stream cannot leave AcceptStream stuck.
	acceptCtx, cancelAccept := context.WithCancel(h.hub.ctx)
	stopSessionWatch := context.AfterFunc(session.Context(), cancelAccept)
	stream, err := session.AcceptStream(acceptCtx)
	stopSessionWatch()
	cancelAccept()
	if err != nil {
		_ = session.CloseWithError(0, "")
		return
	}

	endpoint := ss.EPAddr{
		UserId: ss.UserId(identity.SubjectId), UserSessionId: ss.UserSessionId(identity.SessionId), LinkId: ss.LinkId(uuid.NewString()),
	}
	port := NewWebTransportPort(
		session, stream, endpoint, identity.Username,
		ss.IdentitySubscriberID(identity.Email, identity.SubjectId), h.hub.writeTimeout(),
	)
	if !h.hub.registerWithHello(port) {
		port.CloseQueue()
		port.closeTransport()
		return
	}
	go port.WritePump(h.hub.ctx)
	go func() {
		defer func() { h.hub.note(hubNote{kind: noteClosed, conn: port}) }()
		port.RunInput(h.hub.ctx, h.hub.sw)
	}()
}

var _ http.Handler = (*WebTransportSSHandler)(nil)
