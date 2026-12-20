package websocket_ss

import (
	"context"
	"time"

	"personal-site/pkg/models/ss"
)

// Switch is a transport-independent L2 actor. One goroutine exclusively owns
// Port attachments, the complete-EPAddr CAM and the DHCP-snooping binding
// database. Concurrent connection goroutines send every operation through
// requests and receive snapshots/replies; there is no mutex-protected data path.
//
// The actor never calls Port.Send or transport cleanup. It returns target
// snapshots, callers perform I/O outside the actor, and failed sends are
// reported back through Detach. It has no HTTP, authentication, routing, TTL,
// ICMP, or SIP behavior; optional DAI/IPSG only inspect L3 fields for L2 access
// security, as on a mainstream access switch.
type Switch struct {
	// Configuration is set before serving traffic. The actor reads it while
	// handling messages; callers must not mutate it concurrently with traffic.
	SupportsFlood bool
	AllowFlood    bool
	DHCPSnooping  bool
	AntiARPSpoof  bool
	SourceGuard   bool
	BindingTTL    time.Duration
	// OnRemoved runs after direct-forwarding I/O and Detach, outside the actor.
	// Provider-originated Forward returns removals to its caller instead.
	OnRemoved func(Port)

	providerPort ProviderPort // immutable after construction
	requests     chan switchRequest

	// Everything below is owned by the actor goroutine. Tests may inspect a
	// quiescent snapshot after a synchronous request/reply has completed.
	ports                map[Port]struct{}
	table                *camTable
	bindings             map[dhcpBindingKey]dhcpBinding
	pendingRegistrations map[ss.MsgId]pendingRegistration
	pendingRenewals      map[ss.MsgId]pendingRenewal
	nowFunc              func() time.Time
}

type switchRequestKind uint8

const (
	switchAttach switchRequestKind = iota + 1
	switchDetach
	switchAttached
	switchLearn
	switchRoute
	switchRenewalResult
)

type switchRequest struct {
	kind      switchRequestKind
	port      Port
	addr      ss.EPAddr
	source    Port
	ev        *ss.SignallingEvent
	delivered bool
	reply     chan switchReply
}

type switchReply struct {
	present bool
	targets []Port
}

func NewSwitch(providerPort ProviderPort) *Switch {
	s := &Switch{
		providerPort:         providerPort,
		requests:             make(chan switchRequest),
		ports:                make(map[Port]struct{}),
		table:                newCamTable(),
		SupportsFlood:        true,
		AllowFlood:           true,
		bindings:             make(map[dhcpBindingKey]dhcpBinding),
		pendingRegistrations: make(map[ss.MsgId]pendingRegistration),
		pendingRenewals:      make(map[ss.MsgId]pendingRenewal),
	}
	go s.run()
	return s
}

// run is the sole owner of all mutable switching and snooping state.
func (s *Switch) run() {
	if s.providerPort != nil {
		s.attach(s.providerPort.EPAddr(), s.providerPort)
	}
	for request := range s.requests {
		reply := switchReply{}
		switch request.kind {
		case switchAttach:
			s.attach(request.addr, request.port)
		case switchDetach:
			reply.present = s.detach(request.port)
		case switchAttached:
			reply.present = s.attached(request.port)
		case switchLearn:
			if s.attached(request.port) {
				s.table.learn(camKeyOf(request.addr), request.port)
				reply.present = true
			}
		case switchRoute:
			if request.source != nil && request.source != s.providerPort {
				if !s.attached(request.source) {
					request.reply <- reply
					continue
				}
				s.table.learn(camKeyOf(request.ev.From), request.source)
				if !s.inspectUntrusted(request.source, request.ev) {
					request.reply <- reply
					continue
				}
			} else if request.source != nil {
				s.snoopProvider(request.ev)
			}
			reply.targets = s.routeTargets(request.ev, request.source)
			if request.source != nil && request.source != s.providerPort &&
				s.DHCPSnooping && s.targetsProvider(reply.targets) {
				// Stage registration correlation/lease renewal only after all
				// DAI/IPSG checks pass and the actual next hop is the Provider.
				// Input commits/cancels a renewal from the Provider send result.
				s.snoopClient(request.source, request.ev)
			}
		case switchRenewalResult:
			s.completeRenewal(request.source, request.ev, request.delivered)
		}
		request.reply <- reply
	}
}

func (s *Switch) targetsProvider(targets []Port) bool {
	for _, p := range targets {
		if p == s.providerPort {
			return true
		}
	}
	return false
}

func (s *Switch) ask(ctx context.Context, request switchRequest) (switchReply, bool) {
	request.reply = make(chan switchReply, 1)
	select {
	case s.requests <- request:
	case <-ctx.Done():
		return switchReply{}, false
	}
	select {
	case reply := <-request.reply:
		return reply, true
	case <-ctx.Done():
		return switchReply{}, false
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

// Attach adds p and eagerly learns addr, acknowledging after the actor applies it.
func (s *Switch) Attach(addr ss.EPAddr, p Port) {
	_, _ = s.ask(context.Background(), switchRequest{kind: switchAttach, port: p, addr: addr})
}

func (s *Switch) attach(addr ss.EPAddr, p Port) {
	s.ports[p] = struct{}{}
	s.table.learn(camKeyOf(addr), p)
}

// Attached asks the actor whether p is currently attached.
func (s *Switch) Attached(p Port) bool {
	reply, ok := s.ask(context.Background(), switchRequest{kind: switchAttached, port: p})
	return ok && reply.present
}

func (s *Switch) attached(p Port) bool {
	_, ok := s.ports[p]
	return ok
}

// Detach removes p, all its CAM addresses, and its per-link DHCP binding.
// Closing the transport remains the adapter's responsibility.
func (s *Switch) Detach(p Port) bool {
	reply, ok := s.ask(context.Background(), switchRequest{kind: switchDetach, port: p})
	return ok && reply.present
}

func (s *Switch) detach(p Port) bool {
	if !s.attached(p) {
		return false
	}
	delete(s.ports, p)
	s.table.purge(p)
	s.purgeSnooping(p)
	return true
}

// Learn records an authenticated source without forwarding its event.
func (s *Switch) Learn(source Port, addr ss.EPAddr) bool {
	reply, ok := s.ask(context.Background(), switchRequest{kind: switchLearn, port: source, addr: addr})
	return ok && reply.present
}

// Input asks the actor to learn/inspect/route, then sends to the returned Port
// snapshot outside the actor. Zero, malformed and unknown destinations drop.
// A known non-Provider destination bypasses the Provider without changing the
// outer L2 source or TTL.
func (s *Switch) Input(ctx context.Context, source Port, ev *ss.SignallingEvent) bool {
	if ev == nil {
		return true
	}
	reply, ok := s.ask(ctx, switchRequest{kind: switchRoute, source: source, ev: ev})
	if !ok {
		return false
	}
	failed := s.send(ctx, reply.targets, ev)
	providerSelected := s.targetsProvider(reply.targets)
	providerDelivered := providerSelected
	for _, p := range failed {
		if p == s.providerPort {
			providerDelivered = false
		}
	}
	if providerSelected {
		_, _ = s.ask(context.Background(), switchRequest{
			kind: switchRenewalResult, source: source, ev: ev, delivered: providerDelivered,
		})
	}
	providerFailed := false
	for _, p := range failed {
		if !s.Detach(p) {
			continue
		}
		if p == s.providerPort {
			providerFailed = true
		} else if s.OnRemoved != nil {
			s.OnRemoved(p)
		}
	}
	return !providerFailed
}

// Forward routes Provider-originated output with the same actor/snapshot path.
// Slow Ports are detached and returned for the Handler's transport cleanup.
func (s *Switch) Forward(ctx context.Context, ev *ss.SignallingEvent) []Port {
	if ev == nil {
		return nil
	}
	reply, ok := s.ask(ctx, switchRequest{kind: switchRoute, source: s.providerPort, ev: ev})
	if !ok {
		return nil
	}
	var removed []Port
	for _, p := range s.send(ctx, reply.targets, ev) {
		if s.Detach(p) {
			removed = append(removed, p)
		}
	}
	return removed
}

func (s *Switch) send(ctx context.Context, targets []Port, ev *ss.SignallingEvent) []Port {
	var failed []Port
	for _, p := range targets {
		if !p.Send(ctx, ev) {
			failed = append(failed, p)
		}
	}
	return failed
}

// routeTargets runs only on the actor and returns an immutable snapshot.
func (s *Switch) routeTargets(ev *ss.SignallingEvent, source Port) []Port {
	if ev.To.IsFlood() {
		if !s.SupportsFlood || !s.AllowFlood {
			return nil
		}
		targets := make([]Port, 0, len(s.ports))
		for p := range s.ports {
			if p != source {
				targets = append(targets, p)
			}
		}
		return targets
	}
	if !ev.To.IsUnicast() {
		return nil
	}
	p, ok := s.table.byAddr[camKeyOf(ev.To)]
	if !ok || p == source {
		return nil
	}
	return []Port{p}
}

// camKey is the complete EPAddr an endpoint is learned under, including the
// service/link address of the Provider.
type camKey struct {
	userId    ss.UserId
	sessionId ss.UserSessionId
	serviceId ss.ServiceId
	linkId    ss.LinkId
}

func camKeyOf(addr ss.EPAddr) camKey {
	return camKey{userId: addr.UserId, sessionId: addr.UserSessionId, serviceId: addr.ServiceId, linkId: addr.LinkId}
}

// camTable holds one complete EPAddr -> one Port. linkId makes every raw
// attachment unique; a duplicate full address is rejected, never aliased.
type camTable struct {
	byAddr map[camKey]Port
	byConn map[Port][]camKey
}

func newCamTable() *camTable {
	return &camTable{byAddr: make(map[camKey]Port), byConn: make(map[Port][]camKey)}
}

func (t *camTable) learn(addr camKey, p Port) {
	if !(ss.EPAddr{UserId: addr.userId, UserSessionId: addr.sessionId, ServiceId: addr.serviceId, LinkId: addr.linkId}).IsUnicast() {
		return
	}
	if _, ok := t.byAddr[addr]; ok {
		// A linkId collision must not turn two Ports into aliases.
		return
	}
	t.byAddr[addr] = p
	t.byConn[p] = append(t.byConn[p], addr)
}

func (t *camTable) purge(p Port) {
	for _, addr := range t.byConn[p] {
		if learned, ok := t.byAddr[addr]; ok && learned == p {
			delete(t.byAddr, addr)
		}
	}
	delete(t.byConn, p)
}
