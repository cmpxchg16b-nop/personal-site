// Package websocket_sip terminates the browser-facing user-SIP WebSocket.
// It is deliberately independent of the channel signalling Switch and Provider.
package websocket_sip

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"

	"personal-site/pkg/api/websocket_ss"
	"personal-site/pkg/models/ss"
	pkgsession "personal-site/pkg/session"
)

var errSIPPayload = errors.New("websocket_sip: exactly one of SIP call and SIP message must be non-nil")

// Path is the dedicated browser-facing user-SIP WebSocket endpoint.
const Path = "/api/sip/ws"

// SIPHandler is the user-SIP service boundary. Implementations must enqueue
// work promptly and never perform network I/O on the caller's goroutine.
type SIPHandler interface {
	HandleSIP(userID ss.UserId, deliveryID string, call *ss.SIPCallEvent, message *ss.SIPMessageEvent)
	SIPDisconnected(deliveryID string)
}

type sipConn struct {
	id        string
	userID    ss.UserId
	endpoint  ss.EPAddr
	port      *websocket_ss.WebSocketPort
	mu        sync.Mutex
	closed    bool
	closeOnce sync.Once
}

// SIPProxyHandler owns only browser SIP connections and targeted SIP delivery.
// Provider, Switch, channel registration and ARP lifecycles are elsewhere.
type SIPProxyHandler struct {
	Upgrader     websocket.Upgrader
	WriteTimeout time.Duration

	ctx context.Context
	sm  pkgsession.SessionManager

	mu         sync.Mutex
	sipHandler SIPHandler
	conns      map[string]*sipConn
}

func NewSIPProxyHandler(ctx context.Context, sm pkgsession.SessionManager) *SIPProxyHandler {
	return &SIPProxyHandler{
		Upgrader: websocket.Upgrader{ReadBufferSize: 4096, WriteBufferSize: 4096},
		ctx:      ctx,
		sm:       sm,
		conns:    make(map[string]*sipConn),
	}
}

// SetSIPHandler installs the user-SIP service before serving requests.
func (h *SIPProxyHandler) SetSIPHandler(handler SIPHandler) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.sipHandler = handler
}

func (h *SIPProxyHandler) handler() SIPHandler {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.sipHandler
}

func (h *SIPProxyHandler) writeTimeout() time.Duration {
	if h.WriteTimeout <= 0 {
		return websocket_ss.DefaultWriteTimeout
	}
	return h.WriteTimeout
}

func (h *SIPProxyHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var endpoint ss.EPAddr
	var username string
	if sess, ok := h.sm.GetSessionFromContext(r.Context()); ok {
		endpoint = ss.EPAddr{UserId: ss.UserId(sess.SubjectId()), UserSessionId: ss.UserSessionId(sess.Id())}
		username = sess.Username()
	}
	if endpoint.UserId == "" || endpoint.UserSessionId == "" {
		http.Error(w, "session carries no identity (subject id or session id is empty)", http.StatusBadRequest)
		return
	}
	raw, err := h.Upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	port := websocket_ss.NewWebSocketPort(raw, endpoint, username, h.writeTimeout())
	c := &sipConn{
		id:       uuid.NewString(),
		userID:   endpoint.UserId,
		endpoint: endpoint,
		port:     port,
	}
	h.mu.Lock()
	h.conns[c.id] = c
	h.mu.Unlock()
	port.EnqueueHello(&ss.SignallingEvent{
		From:  ss.EPAddr{ServiceId: ss.WellKnownSvcIdSIP},
		To:    endpoint,
		MsgId: ss.MsgId(uuid.NewString()),
		S2CEv: &ss.SSToClientEv{Endpoint: &endpoint},
	})
	go port.WritePump(h.ctx)
	go h.readPump(c)
}

func (h *SIPProxyHandler) readPump(c *sipConn) {
	defer h.dropConn(c)
	for {
		ev, err := c.port.ReadEvent()
		if err != nil {
			return
		}
		if ev.C2SEv == nil || (ev.C2SEv.SIPCall == nil && ev.C2SEv.SIPMessage == nil) {
			continue
		}
		if handler := h.handler(); handler != nil {
			handler.HandleSIP(c.userID, c.id, ev.C2SEv.SIPCall, ev.C2SEv.SIPMessage)
		}
	}
}

func (h *SIPProxyHandler) dropConn(c *sipConn) {
	c.closeOnce.Do(func() {
		c.mu.Lock()
		c.closed = true
		h.mu.Lock()
		if h.conns[c.id] == c {
			delete(h.conns, c.id)
		}
		h.mu.Unlock()
		c.port.CloseQueue()
		c.mu.Unlock()
		if handler := h.handler(); handler != nil {
			handler.SIPDisconnected(c.id)
		}
	})
}

func (h *SIPProxyHandler) send(ctx context.Context, c *sipConn, ev *ss.SignallingEvent) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return !c.closed && c.port.Send(ctx, ev)
}

// FanoutSIP queues an independent event on every current socket of userID.
func (h *SIPProxyHandler) FanoutSIP(ctx context.Context, userID ss.UserId, call *ss.SIPCallEvent, message *ss.SIPMessageEvent) ([]string, error) {
	if (call == nil) == (message == nil) {
		return nil, errSIPPayload
	}
	h.mu.Lock()
	connections := make([]*sipConn, 0)
	for _, c := range h.conns {
		if c.userID == userID {
			connections = append(connections, c)
		}
	}
	h.mu.Unlock()
	deliveryIDs := make([]string, 0, len(connections))
	for _, c := range connections {
		if h.send(ctx, c, newSIPEvent(c.endpoint, call, message)) {
			deliveryIDs = append(deliveryIDs, c.id)
		} else {
			h.dropConn(c)
		}
	}
	return deliveryIDs, ctx.Err()
}

// SendSIP queues an event only on the exact current deliveryID.
func (h *SIPProxyHandler) SendSIP(ctx context.Context, deliveryID string, call *ss.SIPCallEvent, message *ss.SIPMessageEvent) (bool, error) {
	if (call == nil) == (message == nil) {
		return false, errSIPPayload
	}
	h.mu.Lock()
	c := h.conns[deliveryID]
	h.mu.Unlock()
	if c == nil {
		return false, ctx.Err()
	}
	if h.send(ctx, c, newSIPEvent(c.endpoint, call, message)) {
		return true, ctx.Err()
	}
	h.dropConn(c)
	return false, ctx.Err()
}

func newSIPEvent(endpoint ss.EPAddr, call *ss.SIPCallEvent, message *ss.SIPMessageEvent) *ss.SignallingEvent {
	body := &ss.SSToClientEv{}
	if call != nil {
		body.SIPCall = call
	} else {
		body.SIPMessage = message
	}
	return (&ss.SignallingEvent{
		From:  ss.EPAddr{ServiceId: ss.WellKnownSvcIdSIP},
		To:    endpoint,
		MsgId: ss.MsgId(uuid.NewString()),
		S2CEv: body,
	}).DeepCopy()
}

var (
	_ http.Handler = (*SIPProxyHandler)(nil)
)
