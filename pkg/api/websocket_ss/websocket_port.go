package websocket_ss

import (
	"context"
	"encoding/json"
	"sync"
	"time"

	"github.com/gorilla/websocket"

	"personal-site/pkg/models/ss"
)

// WebSocketPort adapts one raw WebSocket connection to a switch Port. The
// authenticated identity is injected at construction; every inbound packet is
// deep-copied and normalized here before the Handler or Switch can forward it.
type WebSocketPort struct {
	remote    string
	conn      *websocket.Conn
	queue     chan *ss.SignallingEvent
	done      chan struct{}
	closeOnce sync.Once

	identity ss.EPAddr
	username string
	// identitySubscriberID is the session's layer-3 address in identity
	// namespaces (ss.IdentitySubscriberID); it replaces any client-claimed
	// source there, exactly as identity replaces the envelope's From.
	identitySubscriberID ss.SubscriberId
	// camKey is the immutable CAM representation of identity, retained for
	// lightweight forwarding tests. Normalization uses identity itself.
	camKey       camKey
	writeTimeout time.Duration
}

// NewWebSocketPort wraps raw with its authenticated endpoint identity. A nil
// raw connection is accepted for normalization-only tests.
func NewWebSocketPort(raw *websocket.Conn, identity ss.EPAddr, username string, identitySubscriberID ss.SubscriberId, writeTimeout time.Duration) *WebSocketPort {
	remote := ""
	if raw != nil {
		remote = raw.RemoteAddr().String()
	}
	if writeTimeout <= 0 {
		writeTimeout = DefaultWriteTimeout
	}
	if identity.LinkId == "" {
		identity.LinkId = ss.NewLinkId()
	}
	return &WebSocketPort{
		remote:               remote,
		conn:                 raw,
		queue:                make(chan *ss.SignallingEvent, connQueueBufferSize),
		done:                 make(chan struct{}),
		identity:             identity,
		username:             username,
		identitySubscriberID: identitySubscriberID,
		camKey:               camKeyOf(identity),
		writeTimeout:         writeTimeout,
	}
}

// Endpoint returns the immutable identity injected by the Handler.
func (p *WebSocketPort) Endpoint() ss.EPAddr { return p.identity }
func (p *WebSocketPort) LinkId() ss.LinkId   { return p.identity.LinkId }

// EnqueueHello queues the connection-local hello before either pump starts.
func (p *WebSocketPort) EnqueueHello(ev *ss.SignallingEvent) { p.queue <- ev }

// Normalize performs the port's MITM-style input policy on a private deep copy:
// the token identity always replaces the claimed layer-2 addresses, client s2c
// is discarded, and the registration username comes from the same session. In
// an identity namespace the session's identity subscriber id likewise replaces
// the claimed registration id and c2c source.
func (p *WebSocketPort) Normalize(ev *ss.SignallingEvent) *ss.SignallingEvent {
	if ev == nil {
		return nil
	}
	out := ev.DeepCopy()
	out.From = p.identity
	if out.Broadcast != nil && out.Broadcast.ARP != nil {
		// Both requests and replies carry the sender's authenticated L2 address.
		addr := p.identity
		out.Broadcast.ARP.EPAddr = &addr
	}
	out.S2CEv = nil
	if out.C2SEv != nil && out.C2SEv.Register != nil {
		out.C2SEv.Register.Username = p.username
		if ss.IsIdentityChannel(out.C2SEv.Register.ChannelId) {
			out.C2SEv.Register.SubscriberId = p.identitySubscriberID
		}
	}
	if out.C2CEv != nil && ss.IsIdentityChannel(out.C2CEv.ChannelId) {
		out.C2CEv.FromSubscriber = p.identitySubscriberID
	}
	if out.C2CEv != nil {
		out.C2CEv.FromUserId = p.identity.UserId
	}
	return out
}

// ReadEvent reads one text event from raw WebSocket input, skipping binary and
// malformed frames, and returns its normalized private copy.
func (p *WebSocketPort) ReadEvent() (*ss.SignallingEvent, error) {
	for {
		mt, data, err := p.conn.ReadMessage()
		if err != nil {
			return nil, err
		}
		if mt != websocket.TextMessage {
			continue
		}
		var parsed ss.SignallingEvent
		if err := json.Unmarshal(data, &parsed); err != nil {
			continue
		}
		return p.Normalize(&parsed), nil
	}
}

// RunInput connects this Port directly to the Switch without a Handler data path.
func (p *WebSocketPort) RunInput(ctx context.Context, sw *Switch) {
	for {
		ev, err := p.ReadEvent()
		if err != nil {
			return
		}
		if !sw.Input(ctx, p, ev) {
			return
		}
	}
}

// Send implements Port. WebSocket egress is deliberately non-blocking: a full
// per-connection queue reports failure so the switch can drop the slow port.
func (p *WebSocketPort) Send(_ context.Context, ev *ss.SignallingEvent) bool {
	select {
	case <-p.done:
		return false
	default:
	}
	select {
	case <-p.done:
		return false
	case p.queue <- ev:
		return true
	default:
		return false
	}
}

// WritePump writes queued events until the port closes or a write fails.
func (p *WebSocketPort) WritePump(ctx context.Context) {
	defer p.conn.Close()
	for {
		select {
		case <-ctx.Done():
			return
		case <-p.done:
			return
		case ev := <-p.queue:
			data, err := json.Marshal(ev)
			if err != nil {
				continue
			}
			_ = p.conn.SetWriteDeadline(time.Now().Add(p.writeTimeout))
			if err := p.conn.WriteMessage(websocket.TextMessage, data); err != nil {
				return
			}
		}
	}
}

// CloseQueue idempotently stops the write pump without closing the queue that
// concurrent snapshot senders may still be selecting on.
func (p *WebSocketPort) CloseQueue() {
	if p.done != nil {
		p.closeOnce.Do(func() { close(p.done) })
	}
}

var _ Port = (*WebSocketPort)(nil)
