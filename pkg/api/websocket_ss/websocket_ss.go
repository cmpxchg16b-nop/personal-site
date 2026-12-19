// Package websocket_ss terminates the WebSocket connections of the
// site's signalling clients and bridges them to a pkg/models/ss
// SignallingServiceProvider: ordinary parsed text frames are forwarded to the
// provider, and every event the provider emits is written to the connection
// its To EPAddr resolves to. This endpoint is also the pipe through which
// independently deployed services (the sip subcommand) and browsers exchange
// opaque c2c payloads; the relay never interprets them.
//
// Client identity comes from the caller's session (see
// pkgsession.SessionManager): the session's subject id is the user id and
// the session id is the user session id. The endpoint is not on the
// server's JWT whitelist, so every connection belongs to an authenticated
// session; the From EPAddr of every inbound message is overridden with it
// — a client-supplied From is untrusted input and is discarded. The same
// discipline applies to the register event's username: it is overridden
// with the session's username (the JWT's username claim), so a client
// never picks its own display name — it may send the field empty.
//
// The independent Switch owns CAM learning and forwarding. The handler only
// normalizes authenticated input and attaches WS ports; neither component
// learns subscriber registrations. The Provider resolves layer-3 subscriber
// addresses through ARP, and the Switch maps the resulting EPAddr to ports.
package websocket_ss

import (
	"context"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"

	"personal-site/pkg/models/ss"
	pkgsession "personal-site/pkg/session"
)

const (
	inMsgBufferSize     = 64
	outMsgBufferSize    = 64
	ingressBufferSize   = 64
	connQueueBufferSize = 32
)

// DefaultWriteTimeout is the default bound on a single websocket write;
// see WebSocketSSHandler.WriteTimeout.
const DefaultWriteTimeout = 10 * time.Second

// WebSocketSSHandler is an http.Handler that upgrades signalling client
// connections to WebSocket and bridges them to a
// SignallingServiceProvider.
//
// A single handler goroutine coordinates port lifecycle.
// The independent Switch owns generic ports and the learned address table.
type WebSocketSSHandler struct {
	// Upgrader performs the HTTP→WebSocket upgrade. Customize it (e.g.
	// CheckOrigin) before serving the first request.
	Upgrader websocket.Upgrader

	// WriteTimeout bounds a single websocket write, so a stuck client
	// cannot block its writer goroutine forever. Zero (or negative)
	// selects DefaultWriteTimeout. Set it before serving the first
	// request.
	WriteTimeout time.Duration

	// UnknownMessageFlood sends events with a complete but unlearned
	// (user id, user session id) destination to every current connection.
	// The default is false. Enable it only for diagnostics or trusted
	// environments: flooding can disclose signalling data across sessions
	// and multiplies outbound traffic. Incomplete destinations are always
	// dropped, and known destinations are never flooded.
	UnknownMessageFlood bool

	sm           pkgsession.SessionManager
	providerAddr ss.EPAddr
	sw           *Switch
	conns        map[*WebSocketPort]struct{}
	ctx          context.Context
	inMsg        chan *ss.SignallingEvent // events from all connections, to the provider
	outMsg       chan *ss.SignallingEvent // events emitted by the provider
	ingress      chan hubNote             // notes from connection goroutines to the hub
	hubDone      chan struct{}            // closed when the hub returns
}

// NewWebSocketSSHandler constructs a WebSocketSSHandler attached to sw. The
// caller owns the Provider and ProviderPort lifecycle; Handler neither starts
// a Provider nor stops when that attachment closes.
func NewWebSocketSSHandler(ctx context.Context, sw *Switch, sm pkgsession.SessionManager) *WebSocketSSHandler {
	h := &WebSocketSSHandler{
		Upgrader:     websocket.Upgrader{ReadBufferSize: 4096, WriteBufferSize: 4096},
		sm:           sm,
		providerAddr: sw.ProviderEPAddr(),
		sw:           sw,
		conns:        make(map[*WebSocketPort]struct{}),
		ctx:          ctx,
		ingress:      make(chan hubNote, ingressBufferSize),
		hubDone:      make(chan struct{}),
	}
	go h.hub()
	return h
}

// ServeHTTP implements http.Handler. Requests whose session carries no
// identity (no subject id or no session id) are answered 400; all other
// requests are upgraded to WebSocket.
func (h *WebSocketSSHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var userId ss.UserId
	var sessionId ss.UserSessionId
	var username string
	var identitySubscriberID ss.SubscriberId
	if sess, ok := h.sm.GetSessionFromContext(r.Context()); ok {
		userId = ss.UserId(sess.SubjectId())
		sessionId = ss.UserSessionId(sess.Id())
		username = sess.Username()
		identitySubscriberID = ss.IdentitySubscriberID(sess.Email(), sess.SubjectId())
	}
	if userId == "" || sessionId == "" {
		http.Error(w, "session carries no identity (subject id or session id is empty)", http.StatusBadRequest)
		return
	}
	conn, err := h.Upgrader.Upgrade(w, r, nil)
	if err != nil {
		return // the upgrader has already answered the request
	}
	endpoint := ss.EPAddr{UserId: userId, UserSessionId: sessionId}
	c := NewWebSocketPort(conn, endpoint, username, identitySubscriberID, h.writeTimeout())
	// The hello is connection-local and is queued before registration can
	// make any provider event eligible for delivery, so it is always first.
	c.EnqueueHello(&ss.SignallingEvent{
		From:  h.providerAddr,
		To:    endpoint,
		MsgId: ss.MsgId(uuid.NewString()),
		S2CEv: &ss.SSToClientEv{Endpoint: &endpoint},
	})
	// Do not start either pump until the hub has eagerly learned the injected endpoint.
	// Thus observing the hello also proves that eager CAM learning finished.
	if !h.register(c) {
		conn.Close()
		return
	}
	go c.WritePump(h.ctx)
	go func() {
		defer func() { h.note(hubNote{kind: noteClosed, conn: c}) }()
		c.RunInput(h.ctx, h.sw)
	}()
}

// hub coordinates protocol-specific work with the independent Switch. The
// Switch performs all CAM learning and forwarding; the handler only keeps
// WebSocket lifecycle here. Provider closure does not stop the Handler.
func (h *WebSocketSSHandler) hub() {
	defer close(h.hubDone)
	if h.sw == nil {
		if h.inMsg == nil {
			h.inMsg = make(chan *ss.SignallingEvent, inMsgBufferSize)
		}
		if h.outMsg == nil {
			h.outMsg = make(chan *ss.SignallingEvent, outMsgBufferSize)
		}
		h.sw = NewSwitch(NewChannelPort(h.providerAddr, h.inMsg, h.outMsg))
	}
	if h.conns == nil {
		h.conns = make(map[*WebSocketPort]struct{})
	}
	defer func() {
		for c := range h.conns {
			h.dropConn(c)
		}
	}()
	providerEvents := h.sw.ProviderEvents()

	for {
		select {
		case <-h.ctx.Done():
			return
		case ev, ok := <-providerEvents:
			if !ok {
				h.sw.CloseProvider()
				providerEvents = nil
				continue // Provider and Handler lifecycles are independent.
			}
			// Keep the original Handler configuration field effective while the
			// actual policy lives on the independent Switch.
			h.sw.UnknownMessageFlood = h.UnknownMessageFlood
			h.cleanupRemoved(h.sw.Forward(h.ctx, ev))
		case n := <-h.ingress:
			switch n.kind {
			case noteRegister:
				h.conns[n.conn] = struct{}{}
				h.sw.Attach(n.conn.Endpoint(), n.conn)
				close(n.done)
			case noteClosed:
				if _, ok := h.conns[n.conn]; ok {
					h.dropConn(n.conn)
				}
			case noteMessage:
				if _, ok := h.conns[n.conn]; !ok {
					continue
				}
				if !h.sw.Input(h.ctx, n.conn, n.ev) {
					return
				}
			}
		}
	}
}

// dropConn detaches and closes one client Port.
func (h *WebSocketSSHandler) dropConn(c *WebSocketPort) {
	delete(h.conns, c)
	h.sw.Detach(c)
	c.CloseQueue()
}

// cleanupRemoved finishes transport cleanup after Switch removes slow ports.
func (h *WebSocketSSHandler) cleanupRemoved(ports []Port) {
	for _, p := range ports {
		if c, ok := p.(*WebSocketPort); ok {
			if _, active := h.conns[c]; active {
				h.dropConn(c)
			}
		}
	}
}

// note posts n to the hub, reporting false while the handler is
// shutting down.
func (h *WebSocketSSHandler) note(n hubNote) bool {
	select {
	case h.ingress <- n:
		return true
	case <-h.ctx.Done():
		return false
	case <-h.hubDone:
		return false
	}
}

// register waits until the hub has added c and learned its immutable CAM
// key. It also returns when shutdown prevents that acknowledgement.
func (h *WebSocketSSHandler) register(c *WebSocketPort) bool {
	done := make(chan struct{})
	if !h.note(hubNote{kind: noteRegister, conn: c, done: done}) {
		return false
	}
	select {
	case <-done:
		return true
	case <-h.ctx.Done():
		return false
	case <-h.hubDone:
		return false
	}
}

// writeTimeout resolves the configured WriteTimeout; a non-positive
// value selects DefaultWriteTimeout.
func (h *WebSocketSSHandler) writeTimeout() time.Duration {
	if h.WriteTimeout <= 0 {
		return DefaultWriteTimeout
	}
	return h.WriteTimeout
}

type noteKind int

const (
	noteRegister noteKind = iota + 1
	noteMessage
	noteClosed
)

// hubNote is a note from a connection's goroutines to the hub: the
// connection registered, delivered a parsed event, or was closed. Notes
// of one connection arrive in the order they happened.
type hubNote struct {
	kind noteKind
	conn *WebSocketPort
	ev   *ss.SignallingEvent
	// done is closed after a register note has been fully applied.
	done chan struct{}
}

var _ http.Handler = (*WebSocketSSHandler)(nil)

// CheckOriginAllowing returns a websocket.Upgrader CheckOrigin func that
// applies gorilla's default policy — no Origin header, or an Origin whose
// host matches the request's — and additionally trusts origins in
// allowedOrigins (scheme://host), mirroring the login handlers. The extra
// trust covers development, where the browser's origin is the frontend
// dev server proxying /api/* to this server.
func CheckOriginAllowing(allowedOrigins []string) func(r *http.Request) bool {
	return func(r *http.Request) bool {
		origin := r.Header.Get("Origin")
		if origin == "" {
			return true
		}
		u, err := url.Parse(origin)
		if err != nil {
			return false
		}
		if strings.EqualFold(u.Host, r.Host) {
			return true
		}
		return slices.Contains(allowedOrigins, u.Scheme+"://"+u.Host)
	}
}
