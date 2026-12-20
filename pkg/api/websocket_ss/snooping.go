package websocket_ss

import (
	"time"

	"personal-site/pkg/models/ss"
)

// dhcpBindingKey is the signalling equivalent of (VLAN, MAC): channelId is
// the L3 prefix and EPAddr is the complete authenticated L2 address.
type dhcpBindingKey struct {
	channelId ss.ChannelId
	addr      ss.EPAddr
}

// dhcpBinding is learned only from a trusted Provider ACK. linkId makes the
// complete EPAddr unique, so a lease has exactly one ingress Port.
type dhcpBinding struct {
	subscriber ss.SubscriberId
	port       Port
	expires    time.Time
}

type pendingRegistration struct {
	key     dhcpBindingKey
	port    Port
	dynamic bool
	expires time.Time
}

type pendingRenewal struct {
	key        dhcpBindingKey
	port       Port
	subscriber ss.SubscriberId
	expires    time.Time
	committed  bool
}

const (
	maxPendingRegistrations = 1024
	maxPendingRenewals      = 1024
)

// inspectUntrusted applies access-port security before any L2 forwarding.
// DHCP-like registration/renewal is still allowed before a binding exists;
// DAI and IPSG independently consume the resulting binding database.
func (s *Switch) inspectUntrusted(source Port, ev *ss.SignallingEvent) bool {
	if ev == nil {
		return false
	}
	if s.DHCPSnooping && s.AntiARPSpoof && ev.Broadcast != nil && ev.Broadcast.ARP != nil {
		arp := ev.Broadcast.ARP
		if arp.EPAddr == nil || *arp.EPAddr != ev.From ||
			arp.SenderChannelId == "" || arp.SenderSubscriberId == "" ||
			!s.bindingMatches(dhcpBindingKey{channelId: arp.SenderChannelId, addr: ev.From}, arp.SenderSubscriberId, source) {
			return false
		}
	}
	if s.DHCPSnooping && s.SourceGuard && ev.C2CEv != nil {
		c2c := ev.C2CEv
		if c2c.FromUserId != ev.From.UserId ||
			!s.bindingMatches(dhcpBindingKey{channelId: c2c.ChannelId, addr: ev.From}, c2c.FromSubscriber, source) {
			return false
		}
	}
	return true
}

// completeRenewal commits only after successful Provider delivery. Cancellation
// changes no existing expiry. Committed correlations remain available for a late
// Provider error even if the original source Port has since detached.
func (s *Switch) completeRenewal(source Port, ev *ss.SignallingEvent, delivered bool) {
	if ev == nil || ev.C2SEv == nil || ev.C2SEv.ChannelKeepAlive == nil {
		return
	}
	renewal, ok := s.pendingRenewals[ev.MsgId]
	if !ok || renewal.port != source {
		return
	}
	if !delivered {
		delete(s.pendingRenewals, ev.MsgId)
		return
	}
	binding, exists := s.bindings[renewal.key]
	if !exists || binding.subscriber != ev.C2SEv.ChannelKeepAlive.SubscriberId {
		delete(s.pendingRenewals, ev.MsgId)
		return
	}
	now := s.now()
	binding.expires = now.Add(s.bindingTTL())
	s.bindings[renewal.key] = binding
	renewal.committed = true
	renewal.expires = binding.expires
	s.pendingRenewals[ev.MsgId] = renewal
}

// snoopClient records the client half of registration and stages a matching
// lease renewal on keepalive. Client-supplied S2C events have already been
// stripped by WebSocketPort, so only the trusted Provider can create bindings.
func (s *Switch) snoopClient(source Port, ev *ss.SignallingEvent) {
	if ev.C2SEv == nil || !ev.From.IsUnicast() {
		return
	}
	now := s.now()
	if reg := ev.C2SEv.Register; reg != nil && reg.ChannelId != "" &&
		s.providerPort != nil && ev.To == s.providerPort.EPAddr() {
		if len(s.pendingRegistrations) >= maxPendingRegistrations {
			s.sweepSnooping(now)
		}
		if len(s.pendingRegistrations) < maxPendingRegistrations {
			s.pendingRegistrations[ev.MsgId] = pendingRegistration{
				key:     dhcpBindingKey{channelId: reg.ChannelId, addr: ev.From},
				port:    source,
				dynamic: reg.SubscriberId == "",
				expires: now.Add(s.bindingTTL()),
			}
		}
	}
	if keepAlive := ev.C2SEv.ChannelKeepAlive; keepAlive != nil &&
		s.providerPort != nil && ev.To == s.providerPort.EPAddr() {
		s.sweepPendingRenewals(now)
		if len(s.pendingRenewals) >= maxPendingRenewals {
			s.sweepSnooping(now)
		}
		key := dhcpBindingKey{channelId: keepAlive.ChannelId, addr: ev.From}
		if s.bindingMatches(key, keepAlive.SubscriberId, source) {
			// Stage only. Input reports the actual Provider Send result to the
			// actor, which commits/cancels without a source-Port rollback.
			// Keep the id after commit to consume a delayed Provider error.
			if len(s.pendingRenewals) < maxPendingRenewals {
				s.pendingRenewals[ev.MsgId] = pendingRenewal{
					key: key, port: source, subscriber: keepAlive.SubscriberId, expires: now.Add(s.bindingTTL()),
				}
			}
		}
	}
}

// snoopProvider learns from a matching trusted ACK before forwarding it.
// A conflicting dynamic assignment cannot silently move a live lease; manual
// allocations (a non-empty requested subscriber id) may replace a binding.
func (s *Switch) snoopProvider(ev *ss.SignallingEvent) {
	if !s.DHCPSnooping || ev == nil || ev.S2CEv == nil || ev.InReplyTo == nil ||
		s.providerPort == nil || ev.From != s.providerPort.EPAddr() {
		return
	}
	id := *ev.InReplyTo
	if renewal, ok := s.pendingRenewals[id]; ok {
		delete(s.pendingRenewals, id)
		if ev.S2CEv.Err != nil {
			// A late error revokes only the subscriber generation that staged
			// this renewal, not a newer registration on the same EPAddr.
			if binding, exists := s.bindings[renewal.key]; exists && binding.subscriber == renewal.subscriber {
				delete(s.bindings, renewal.key)
			}
		}
	}
	request, hasRequest := s.pendingRegistrations[id]
	if hasRequest {
		delete(s.pendingRegistrations, id)
	}
	if ev.S2CEv.Err != nil || ev.S2CEv.RegisterResult == nil {
		return
	}
	result := ev.S2CEv.RegisterResult
	if result.ChannelId == "" || result.SubscriberId == "" || !ev.To.IsUnicast() {
		return
	}
	key := dhcpBindingKey{channelId: result.ChannelId, addr: ev.To}
	if !ss.IsIdentityChannel(result.ChannelId) {
		// Ordinary registrations have one active incarnation per
		// user/session/channel. A replacement link's ACK immediately revokes
		// direct-L2 authorization on the old link; identity channels instead
		// allow independent links to coexist.
		for oldKey := range s.bindings {
			if oldKey != key && oldKey.channelId == key.channelId &&
				oldKey.addr.UserId == key.addr.UserId && oldKey.addr.UserSessionId == key.addr.UserSessionId {
				delete(s.bindings, oldKey)
			}
		}
	}
	// A fresh registration ACK supersedes every older renewal generation on
	// this L2/L3 key, including one with the same subscriber id. A delayed
	// Provider error or Send completion from the old generation cannot move
	// the new lease.
	for id, renewal := range s.pendingRenewals {
		if renewal.key == key {
			delete(s.pendingRenewals, id)
		}
	}
	now := s.now()
	old, hadOld := s.bindings[key]
	// A trusted registerResult revokes a conflicting old lease even when the
	// requesting Port disappeared before the Switch snooped this ACK. Pending
	// state is needed to grant a Port, never to revoke a Provider-replaced L3 id.
	if hadOld && old.subscriber != result.SubscriberId {
		delete(s.bindings, key)
	}
	if !hasRequest || request.key != key {
		return
	}
	if !s.portLearns(request.port, request.key.addr) {
		return
	}
	if hasRequest && request.dynamic && hadOld && old.expires.After(now) && old.subscriber != result.SubscriberId {
		return
	}
	s.bindings[key] = dhcpBinding{
		subscriber: result.SubscriberId,
		port:       request.port,
		expires:    now.Add(s.bindingTTL()),
	}
}

func (s *Switch) bindingMatches(key dhcpBindingKey, subscriber ss.SubscriberId, source Port) bool {
	binding, ok := s.bindings[key]
	if !ok {
		return false
	}
	if !binding.expires.After(s.now()) {
		delete(s.bindings, key)
		return false
	}
	if binding.subscriber != subscriber {
		return false
	}
	return binding.port == source
}

func (s *Switch) portLearns(port Port, addr ss.EPAddr) bool {
	learned, ok := s.table.byAddr[camKeyOf(addr)]
	return ok && learned == port
}

func (s *Switch) bindingTTL() time.Duration {
	if s.BindingTTL <= 0 {
		return ss.DefaultSubscriberAging
	}
	return s.BindingTTL
}

func (s *Switch) now() time.Time {
	if s.nowFunc != nil {
		return s.nowFunc()
	}
	return time.Now()
}

func (s *Switch) sweepSnooping(now time.Time) {
	for key, binding := range s.bindings {
		if !binding.expires.After(now) {
			delete(s.bindings, key)
		}
	}
	for id, request := range s.pendingRegistrations {
		if !request.expires.After(now) {
			delete(s.pendingRegistrations, id)
		}
	}
	s.sweepPendingRenewals(now)
}

func (s *Switch) sweepPendingRenewals(now time.Time) {
	for id, renewal := range s.pendingRenewals {
		if !renewal.expires.After(now) {
			delete(s.pendingRenewals, id)
		}
	}
}

func (s *Switch) purgeSnooping(port Port) {
	for key, binding := range s.bindings {
		if binding.port == port {
			delete(s.bindings, key)
		}
	}
	for id, request := range s.pendingRegistrations {
		if request.port == port {
			delete(s.pendingRegistrations, id)
		}
	}
	// Renewal correlations deliberately outlive their source Port so a late
	// Provider error can still revoke the lease after its source Port detaches.
}
