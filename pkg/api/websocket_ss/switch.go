package websocket_ss

import (
	"context"
	"sync"

	"personal-site/pkg/models/ss"
)

// Switch is the transport-independent signalling switch. It owns generic Port
// attachments, learns endpoint addresses from ingress traffic, forwards
// unicast traffic by EPAddr, and floods ARP requests. Its Provider-facing
// ChannelPort is the boundary for ordinary traffic; the switch has no HTTP,
// authentication, subscriber-registration, or SIP behavior.
//
// Switch methods are safe for concurrent Port input and Handler forwarding.
// The adapter performs transport-specific cleanup for ports returned by Forward.
type Switch struct {
	// UnknownMessageFlood floods a complete but unlearned unicast destination
	// to every attached Port. Incomplete destinations are always dropped.
	UnknownMessageFlood bool

	mu           sync.Mutex
	providerPort ProviderPort
	ports        map[Port]struct{}
	table        *camTable
}

// NewSwitch constructs a switch whose ordinary ingress is delivered to and
// whose egress is read from providerPort. providerPort must be non-nil when
// Input or ProviderEvents is used.
func NewSwitch(providerPort ProviderPort) *Switch {
	return &Switch{
		providerPort: providerPort,
		ports:        make(map[Port]struct{}),
		table:        newCamTable(),
	}
}

// ProviderEvents returns the Provider-to-switch direction of its ChannelPort.
func (s *Switch) ProviderEvents() <-chan *ss.SignallingEvent {
	return s.providerPort.Receive()
}

func (s *Switch) ProviderEPAddr() ss.EPAddr { return s.providerPort.EPAddr() }

// CloseProvider marks only the Provider attachment unavailable. The Switch and
// all client Ports keep their own lifecycle.
func (s *Switch) CloseProvider() { s.providerPort.Close() }

// Attach adds p to the switching domain and eagerly learns addr. Attaching an
// existing Port again only adds any newly supplied address.
func (s *Switch) Attach(addr ss.EPAddr, p Port) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ports[p] = struct{}{}
	s.table.learn(camKeyOf(addr), p)
}

// Attached reports whether p is currently attached to the switch.
func (s *Switch) Attached(p Port) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.attached(p)
}

func (s *Switch) attached(p Port) bool {
	_, ok := s.ports[p]
	return ok
}

// Detach removes p and every address learned on it. It reports whether p was
// attached. Closing the transport remains the responsibility of its adapter.
func (s *Switch) Detach(p Port) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.detach(p)
}

func (s *Switch) detach(p Port) bool {
	if !s.attached(p) {
		return false
	}
	delete(s.ports, p)
	s.table.purge(p)
	return true
}

// Learn records an authenticated source address without forwarding the event.
// It is used when a transport consumes an event above the Provider boundary.
// Learning from a detached Port is ignored.
func (s *Switch) Learn(source Port, addr ss.EPAddr) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.attached(source) {
		return false
	}
	s.table.learn(camKeyOf(addr), source)
	return true
}

// Input learns ev.From on source and sends ordinary ingress to the Provider.
// Stale input from a detached Port is ignored. The result is false only when
// the Provider port cannot accept the event before ctx ends.
func (s *Switch) Input(ctx context.Context, source Port, ev *ss.SignallingEvent) bool {
	if !s.Learn(source, ev.From) {
		return true
	}
	return s.providerPort.Send(ctx, ev)
}

// Forward routes one Provider-originated event. ARP requests are flooded;
// other broadcast events are not generated or answered by the switch. A
// unicast event is delivered to every Port on which its complete destination
// was learned. Slow Ports are detached immediately and returned so the caller
// can finish transport-specific cleanup. A failed known delivery never falls
// back to flooding.
func (s *Switch) Forward(ctx context.Context, ev *ss.SignallingEvent) []Port {
	s.mu.Lock()
	defer s.mu.Unlock()
	if ev.Broadcast != nil {
		if ev.Broadcast.ARP != nil && ev.Broadcast.ARP.Operation == ss.ARPOperationRequest {
			return s.send(ctx, s.ports, ev)
		}
		return nil
	}
	key := camKeyOf(ev.To)
	if key.empty() {
		return nil
	}
	targets, known := s.table.byAddr[key]
	if !known {
		if !s.UnknownMessageFlood {
			return nil
		}
		targets = s.ports
	}
	return s.send(ctx, targets, ev)
}

func (s *Switch) send(ctx context.Context, targets map[Port]struct{}, ev *ss.SignallingEvent) []Port {
	var removed []Port
	for p := range targets {
		if p.Send(ctx, ev) {
			continue
		}
		s.detach(p)
		removed = append(removed, p)
	}
	return removed
}

// camKey is the (user id, user session id) pair an endpoint is learned under,
// mirroring a switch's CAM table entry. ServiceId is not part of endpoint
// forwarding identity.
type camKey struct {
	userId    ss.UserId
	sessionId ss.UserSessionId
}

func camKeyOf(addr ss.EPAddr) camKey {
	return camKey{userId: addr.UserId, sessionId: addr.UserSessionId}
}

func (k camKey) empty() bool { return k.userId == "" || k.sessionId == "" }

// camTable holds learned endpoint -> Port associations. One address can map
// to several Ports (for example, duplicate connections sharing an endpoint),
// and the reverse index ages all of a Port's addresses on link-down.
type camTable struct {
	byAddr map[camKey]map[Port]struct{}
	byConn map[Port][]camKey
}

func newCamTable() *camTable {
	return &camTable{
		byAddr: make(map[camKey]map[Port]struct{}),
		byConn: make(map[Port][]camKey),
	}
}

func (t *camTable) learn(addr camKey, p Port) {
	if addr.empty() {
		return
	}
	set, ok := t.byAddr[addr]
	if !ok {
		set = make(map[Port]struct{})
		t.byAddr[addr] = set
	} else if _, dup := set[p]; dup {
		return
	}
	set[p] = struct{}{}
	t.byConn[p] = append(t.byConn[p], addr)
}

func (t *camTable) purge(p Port) {
	for _, addr := range t.byConn[p] {
		if set, ok := t.byAddr[addr]; ok {
			delete(set, p)
			if len(set) == 0 {
				delete(t.byAddr, addr)
			}
		}
	}
	delete(t.byConn, p)
}
