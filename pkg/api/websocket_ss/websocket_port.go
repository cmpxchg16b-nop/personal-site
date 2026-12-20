package websocket_ss

import (
	"context"
	"encoding/json"
	"time"

	"github.com/gorilla/websocket"

	"personal-site/pkg/models/ss"
)

// WebSocketPort adapts one raw WebSocket connection to a switch Port. The
// authenticated identity is injected at construction; every inbound packet is
// deep-copied and normalized here before the Handler or Switch can forward it.
type WebSocketPort struct {
	clientPortState
	remote string
	conn   *websocket.Conn
}

// NewWebSocketPort wraps raw with its authenticated endpoint identity. A nil
// raw connection is accepted for normalization-only tests.
func NewWebSocketPort(raw *websocket.Conn, identity ss.EPAddr, username string, identitySubscriberID ss.SubscriberId, writeTimeout time.Duration) *WebSocketPort {
	remote := ""
	if raw != nil {
		remote = raw.RemoteAddr().String()
	}
	return &WebSocketPort{
		clientPortState: newClientPortState(identity, username, identitySubscriberID, writeTimeout),
		remote:          remote,
		conn:            raw,
	}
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

var _ Port = (*WebSocketPort)(nil)
var _ clientPort = (*WebSocketPort)(nil)
