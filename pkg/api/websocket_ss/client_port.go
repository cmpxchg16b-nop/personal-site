package websocket_ss

import (
	"context"
	"sync"
	"time"

	"personal-site/pkg/models/ss"
)

// clientPort is the transport-neutral lifecycle surface owned by the client
// hub. Implementations must be comparable because both the hub and Switch use
// them as map keys.
type clientPort interface {
	Port
	Endpoint() ss.EPAddr
	EnqueueHello(*ss.SignallingEvent)
	CloseQueue()
}

// clientPortState contains the identity policy and bounded egress queue shared
// by WebSocket and WebTransport ports. The queue and close state are safe for
// concurrent transport I/O; the immutable identity needs no lock.
type clientPortState struct {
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

func newClientPortState(identity ss.EPAddr, username string, identitySubscriberID ss.SubscriberId, writeTimeout time.Duration) clientPortState {
	if writeTimeout <= 0 {
		writeTimeout = DefaultWriteTimeout
	}
	if identity.LinkId == "" {
		identity.LinkId = ss.NewLinkId()
	}
	return clientPortState{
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
func (p *clientPortState) Endpoint() ss.EPAddr { return p.identity }
func (p *clientPortState) LinkId() ss.LinkId   { return p.identity.LinkId }

// EnqueueHello queues the connection-local hello before either pump starts.
func (p *clientPortState) EnqueueHello(ev *ss.SignallingEvent) { p.queue <- ev }

// Normalize performs the port's MITM-style input policy on a private deep copy:
// the ticket/session identity always replaces the claimed layer-2 addresses,
// client s2c is discarded, and the registration username comes from the same
// authenticated session. In an identity namespace the session's identity
// subscriber id likewise replaces the claimed registration id and c2c source.
func (p *clientPortState) Normalize(ev *ss.SignallingEvent) *ss.SignallingEvent {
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

// Send implements Port. Client egress is deliberately non-blocking: a full
// per-connection queue reports failure so the switch can drop the slow port.
func (p *clientPortState) Send(_ context.Context, ev *ss.SignallingEvent) bool {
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

// CloseQueue idempotently stops the write pump without closing the queue that
// concurrent snapshot senders may still be selecting on. Actual transport I/O
// remains in the write pump, outside the hub and Switch actors.
func (p *clientPortState) CloseQueue() {
	if p.done != nil {
		p.closeOnce.Do(func() { close(p.done) })
	}
}
