package websocket_ss

import (
	"context"
	"sync"

	"personal-site/pkg/models/ss"
)

// Port is the signalling switch's uniform egress interface. Implementations
// attach to the switch after their transport-specific input has been parsed
// and normalized; Port itself performs no addressing or business processing.
type Port interface {
	Send(context.Context, *ss.SignallingEvent) bool
	// LinkId is the immutable globally unique attachment id in its EPAddr.
	LinkId() ss.LinkId
}

// ProviderPort is the Switch-facing contract for a local or remote Provider.
// Its lifecycle is owned by the caller, not WebSocketSSHandler.
type ProviderPort interface {
	Port
	Receive() <-chan *ss.SignallingEvent
	EPAddr() ss.EPAddr
	Close()
}

// ChannelPort is a full-duplex Go-channel attachment to a Provider. Tx is the
// Switch-to-Provider (inMsg) direction; Rx is the Provider-to-Switch (outMsg)
// direction.
type ChannelPort struct {
	addr      ss.EPAddr
	tx        chan<- *ss.SignallingEvent
	rx        <-chan *ss.SignallingEvent
	done      chan struct{}
	closeOnce sync.Once
}

func NewChannelPort(addr ss.EPAddr, tx chan<- *ss.SignallingEvent, rx <-chan *ss.SignallingEvent) *ChannelPort {
	if addr.LinkId == "" {
		addr.LinkId = ss.NewLinkId()
	}
	return &ChannelPort{addr: addr, tx: tx, rx: rx, done: make(chan struct{})}
}

func (p *ChannelPort) EPAddr() ss.EPAddr { return p.addr }
func (p *ChannelPort) LinkId() ss.LinkId { return p.addr.LinkId }

// Receive returns the Provider-to-Switch direction for the switch read loop.
func (p *ChannelPort) Receive() <-chan *ss.SignallingEvent { return p.rx }

// Send preserves Go-channel backpressure until the switch context ends.
func (p *ChannelPort) Send(ctx context.Context, ev *ss.SignallingEvent) bool {
	select {
	case <-p.done:
		return false
	default:
	}
	select {
	case p.tx <- ev:
		return true
	case <-p.done:
		return false
	case <-ctx.Done():
		return false
	}
}

// Close marks the Provider attachment unavailable without closing channels
// owned by the Provider or the caller.
func (p *ChannelPort) Close() { p.closeOnce.Do(func() { close(p.done) }) }

var _ ProviderPort = (*ChannelPort)(nil)
