package websocket_ss

import (
	"context"
	"fmt"
	"testing"
	"time"

	"personal-site/pkg/models/ss"
)

func testSwitchWithProvider() (*Switch, *WebSocketPort, *WebSocketPort, chan *ss.SignallingEvent) {
	providerIn := make(chan *ss.SignallingEvent, 16)
	providerOut := make(chan *ss.SignallingEvent, 16)
	sw := NewSwitch(NewChannelPort(testProviderAddr, providerIn, providerOut))
	alice := newForwardTestConn(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice", LinkId: "alice-link"})
	bob := newForwardTestConn(ss.EPAddr{UserId: "u-bob", UserSessionId: "s-bob", LinkId: "bob-link"})
	// Forwarding tests need room for more than one packet.
	alice.queue = make(chan *ss.SignallingEvent, 16)
	bob.queue = make(chan *ss.SignallingEvent, 16)
	sw.Attach(alice.Endpoint(), alice)
	sw.Attach(bob.Endpoint(), bob)
	return sw, alice, bob, providerIn
}

func TestSwitchDirectUnicastAndCompleteServiceCAM(t *testing.T) {
	sw, alice, bob, providerIn := testSwitchWithProvider()
	bobAddr := bob.Endpoint()
	original := &ss.SignallingEvent{
		From: alice.Endpoint(), To: bobAddr, TTL: 17, MsgId: "direct",
		C2CEv: &ss.ClientToClientEv{FromUserId: "u-alice", ChannelId: ss.WellKnownChIdMain, FromSubscriber: "alice", ToSubscriber: "bob", Opaque: "direct"},
	}
	if !sw.Input(context.Background(), alice, original) {
		t.Fatal("direct input failed")
	}
	requireForwardedEvent(t, bob, original)
	select {
	case ev := <-providerIn:
		t.Fatalf("direct known-L2 packet detoured through Provider: %+v", ev)
	default:
	}
	if original.From != alice.Endpoint() || original.TTL != 17 {
		t.Fatalf("L2 switching changed the routed header: %+v", original)
	}

	toProvider := &ss.SignallingEvent{From: alice.Endpoint(), To: testProviderAddr, TTL: 64, MsgId: "service", C2SEv: &ss.ClientToSSEv{Ping: &ss.PingPongMsg{PingId: "p"}}}
	if !sw.Input(context.Background(), alice, toProvider) {
		t.Fatal("service-addressed input failed")
	}
	select {
	case got := <-providerIn:
		if got != toProvider {
			t.Fatalf("Provider received %+v, want %+v", got, toProvider)
		}
	default:
		t.Fatal("service-only Provider EPAddr was not learned in CAM")
	}

	for _, to := range []ss.EPAddr{{}, {UserId: "partial"}, {UserId: "u-unknown", UserSessionId: "s-unknown", LinkId: "unknown-link"}, {UserId: "u", UserSessionId: "s", ServiceId: "mixed", LinkId: "mixed-link"}} {
		ev := &ss.SignallingEvent{From: alice.Endpoint(), To: to, TTL: 64, MsgId: "drop"}
		if !sw.Input(context.Background(), alice, ev) {
			t.Fatal("a dropped destination must not invalidate the source Port")
		}
		requireNoForwardedEvent(t, bob)
	}
}

func TestSwitchExplicitFloodPolicyAndIngressSuppression(t *testing.T) {
	for _, tc := range []struct {
		name     string
		supports bool
		allow    bool
		floods   bool
	}{
		{name: "enabled", supports: true, allow: true, floods: true},
		{name: "administratively disabled", supports: true, allow: false},
		{name: "unsupported", supports: false, allow: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sw, alice, bob, providerIn := testSwitchWithProvider()
			sw.SupportsFlood = tc.supports
			sw.AllowFlood = tc.allow
			ev := &ss.SignallingEvent{From: alice.Endpoint(), To: ss.FloodEPAddr(), TTL: 64, MsgId: "flood"}
			if !sw.Input(context.Background(), alice, ev) {
				t.Fatal("flood input failed")
			}
			requireNoForwardedEvent(t, alice) // never reflect to ingress
			if tc.floods {
				requireForwardedEvent(t, bob, ev)
				select {
				case got := <-providerIn:
					if got != ev {
						t.Fatalf("Provider flood copy = %+v", got)
					}
				default:
					t.Fatal("Provider Port did not receive the terminal flood")
				}
			} else {
				requireNoForwardedEvent(t, bob)
				select {
				case got := <-providerIn:
					t.Fatalf("disabled flood reached Provider: %+v", got)
				default:
				}
			}
		})
	}

	sw, alice, bob, providerIn := testSwitchWithProvider()
	ev := &ss.SignallingEvent{From: testProviderAddr, To: ss.FloodEPAddr(), TTL: 64, MsgId: "provider-flood"}
	sw.Forward(context.Background(), ev)
	requireForwardedEvent(t, alice, ev)
	requireForwardedEvent(t, bob, ev)
	select {
	case got := <-providerIn:
		t.Fatalf("Provider flood was reflected to its own input: %+v", got)
	default:
	}
}

func TestSwitchReportsSlowDirectPortForTransportCleanup(t *testing.T) {
	sw, alice, bob, _ := testSwitchWithProvider()
	bob.queue = make(chan *ss.SignallingEvent, 1)
	bob.queue <- &ss.SignallingEvent{MsgId: "already-full"}
	var removed []Port
	sw.OnRemoved = func(p Port) { removed = append(removed, p) }
	ev := &ss.SignallingEvent{From: alice.Endpoint(), To: bob.Endpoint(), TTL: 64, MsgId: "direct-slow"}
	if !sw.Input(context.Background(), alice, ev) {
		t.Fatal("a slow destination must not invalidate the source Port")
	}
	if len(removed) != 1 || removed[0] != bob || sw.Attached(bob) {
		t.Fatalf("removed ports = %v, attached=%v; want detached bob reported for cleanup", removed, sw.Attached(bob))
	}
	if !sw.Attached(alice) {
		t.Fatal("slow direct destination removed the source Port")
	}
}

func TestSwitchKeepaliveCorrelationIsBoundedAndExpires(t *testing.T) {
	sw, alice, _, providerIn := testSwitchWithProvider()
	sw.DHCPSnooping = true
	sw.BindingTTL = 5 * time.Second
	now := time.Now()
	sw.nowFunc = func() time.Time { return now }
	key := dhcpBindingKey{channelId: ss.WellKnownChIdMain, addr: alice.Endpoint()}
	sw.bindings[key] = dhcpBinding{subscriber: "1000", port: alice, expires: now.Add(sw.BindingTTL)}
	for index := 0; index < 20; index++ {
		now = now.Add(time.Second)
		ev := &ss.SignallingEvent{
			From: alice.Endpoint(), To: testProviderAddr, TTL: 64,
			MsgId: ss.MsgId(fmt.Sprintf("keepalive-%d", index)),
			C2SEv: &ss.ClientToSSEv{ChannelKeepAlive: &ss.ClientToSSChannelKeepAlive{
				ChannelId: ss.WellKnownChIdMain, SubscriberId: "1000",
			}},
		}
		if !sw.Input(context.Background(), alice, ev) {
			t.Fatal("keepalive input failed")
		}
		<-providerIn
		if got := len(sw.pendingRenewals); got > 5 {
			t.Fatalf("pending renewals grew to %d at step %d; expired ids were retained", got, index)
		}
	}
	if !sw.bindingMatches(key, "1000", alice) {
		t.Fatal("successful keepalives did not retain the live binding")
	}
}

func TestSwitchRenewalRequiresValidatedProviderDelivery(t *testing.T) {
	for _, tc := range []struct {
		name     string
		mutate   func(*ss.SignallingEvent, ss.EPAddr)
		wantLive bool
	}{
		{name: "valid Provider keepalive", wantLive: true},
		{name: "wrong L2 next hop", mutate: func(ev *ss.SignallingEvent, bob ss.EPAddr) { ev.To = bob }},
		{name: "rejected compound c2c", mutate: func(ev *ss.SignallingEvent, _ ss.EPAddr) {
			ev.C2CEv = &ss.ClientToClientEv{FromUserId: "mallory", ChannelId: ss.WellKnownChIdMain, FromSubscriber: "forged", ToSubscriber: "bob"}
		}},
		{name: "rejected compound ARP", mutate: func(ev *ss.SignallingEvent, _ ss.EPAddr) {
			ev.Broadcast = &ss.BroadcastEv{ARP: &ss.ARPEv{Operation: ss.ARPOperationReply,
				SenderChannelId: ss.WellKnownChIdMain, SenderSubscriberId: "forged", EPAddr: &ev.From}}
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			sw, alice, bob, providerIn := testSwitchWithProvider()
			sw.DHCPSnooping = true
			sw.AntiARPSpoof = true
			sw.SourceGuard = true
			sw.BindingTTL = 5 * time.Second
			now := time.Now()
			sw.nowFunc = func() time.Time { return now }
			key := dhcpBindingKey{channelId: ss.WellKnownChIdMain, addr: alice.Endpoint()}
			sw.bindings[key] = dhcpBinding{subscriber: "1000", port: alice, expires: now.Add(time.Second)}
			ev := &ss.SignallingEvent{From: alice.Endpoint(), To: testProviderAddr, TTL: 64, MsgId: "renewal",
				C2SEv: &ss.ClientToSSEv{ChannelKeepAlive: &ss.ClientToSSChannelKeepAlive{ChannelId: ss.WellKnownChIdMain, SubscriberId: "1000"}}}
			if tc.mutate != nil {
				tc.mutate(ev, bob.Endpoint())
			}
			if !sw.Input(context.Background(), alice, ev) {
				t.Fatal("renewal input failed")
			}
			if tc.wantLive {
				<-providerIn
			}
			now = now.Add(2 * time.Second)
			if got := sw.bindingMatches(key, "1000", alice); got != tc.wantLive {
				t.Fatalf("binding live = %v, want %v", got, tc.wantLive)
			}
		})
	}
}

func TestSwitchOrdinaryRoamingLinksUseSingleActiveLease(t *testing.T) {
	sw, _, bob, providerIn := testSwitchWithProvider()
	sw.DHCPSnooping = true
	sw.SourceGuard = true
	a := newForwardTestConn(ss.EPAddr{UserId: "u-multi-link", UserSessionId: "s-multi-link", LinkId: "link-a"})
	b := newForwardTestConn(ss.EPAddr{UserId: "u-multi-link", UserSessionId: "s-multi-link", LinkId: "link-b"})
	a.queue = make(chan *ss.SignallingEvent, 8)
	b.queue = make(chan *ss.SignallingEvent, 8)
	sw.Attach(a.Endpoint(), a)
	sw.Attach(b.Endpoint(), b)
	register := func(source *WebSocketPort, msgID string) {
		t.Helper()
		ev := &ss.SignallingEvent{From: source.Endpoint(), To: testProviderAddr, TTL: 64, MsgId: ss.MsgId(msgID), C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
			ChannelId: ss.WellKnownChIdMain, SubscriberId: "1000",
		}}}
		if !sw.Input(context.Background(), source, ev) {
			t.Fatal("link registration failed")
		}
		<-providerIn
		inReplyTo := ev.MsgId
		ack := &ss.SignallingEvent{From: testProviderAddr, To: source.Endpoint(), TTL: 64, MsgId: ss.MsgId("ack-" + msgID), InReplyTo: &inReplyTo,
			S2CEv: &ss.SSToClientEv{RegisterResult: &ss.RegisterResult{ChannelId: ss.WellKnownChIdMain, SubscriberId: "1000"}}}
		sw.Forward(context.Background(), ack)
		requireForwardedEvent(t, source, ack)
		other := a
		if source == a {
			other = b
		}
		requireNoForwardedEvent(t, other)
		key := dhcpBindingKey{channelId: ss.WellKnownChIdMain, addr: source.Endpoint()}
		if binding := sw.bindings[key]; binding.port != source || !sw.bindingMatches(key, "1000", source) {
			t.Fatalf("binding for %+v = %+v, want only its registering Port", source.Endpoint(), binding)
		}
	}
	direct := func(source *WebSocketPort, msgID string, want bool) {
		t.Helper()
		ev := &ss.SignallingEvent{From: source.Endpoint(), To: bob.Endpoint(), TTL: 64, MsgId: ss.MsgId(msgID), C2CEv: &ss.ClientToClientEv{
			FromUserId: "u-multi-link", ChannelId: ss.WellKnownChIdMain, FromSubscriber: "1000", ToSubscriber: "bob",
		}}
		if !sw.Input(context.Background(), source, ev) {
			t.Fatal("per-link c2c failed")
		}
		if want {
			requireForwardedEvent(t, bob, ev)
		} else {
			requireNoForwardedEvent(t, bob)
		}
	}
	register(a, "reg-a")
	direct(a, "direct-a", true)
	register(b, "reg-b")
	direct(a, "old-link-after-roaming", false)
	direct(b, "direct-b", true)
	if !sw.Detach(a) {
		t.Fatal("detach link A")
	}
	direct(b, "direct-b-after-a-detach", true)
	bindingKey := dhcpBindingKey{channelId: ss.WellKnownChIdMain, addr: b.Endpoint()}
	if !sw.bindingMatches(bindingKey, "1000", b) {
		t.Fatal("detaching link A removed link B's binding")
	}
	if _, exists := sw.table.byAddr[camKeyOf(a.Endpoint())]; exists {
		t.Fatal("detached link A remains in CAM")
	}
	if got := sw.table.byAddr[camKeyOf(b.Endpoint())]; got != b {
		t.Fatal("detaching link A changed link B's CAM entry")
	}
	if !sw.Detach(b) {
		t.Fatal("detach link B")
	}
	if _, exists := sw.bindings[bindingKey]; exists {
		t.Fatal("binding survived its last Port")
	}
}

func TestSwitchLeaseRenewalTransactions(t *testing.T) {
	setup := func() (*Switch, *WebSocketPort, *WebSocketPort, *WebSocketPort, chan *ss.SignallingEvent, dhcpBindingKey, dhcpBindingKey) {
		sw, _, target, providerIn := testSwitchWithProvider()
		sw.DHCPSnooping = true
		sw.SourceGuard = true
		sw.BindingTTL = time.Minute
		a := newForwardTestConn(ss.EPAddr{UserId: "u-renewal", UserSessionId: "s-renewal", LinkId: "renewal-link-a"})
		b := newForwardTestConn(ss.EPAddr{UserId: "u-renewal", UserSessionId: "s-renewal", LinkId: "renewal-link-b"})
		a.queue = make(chan *ss.SignallingEvent, 8)
		b.queue = make(chan *ss.SignallingEvent, 8)
		sw.Attach(a.Endpoint(), a)
		sw.Attach(b.Endpoint(), b)
		now := time.Now()
		sw.nowFunc = func() time.Time { return now }
		keyA := dhcpBindingKey{channelId: ss.WellKnownChIdMain, addr: a.Endpoint()}
		keyB := dhcpBindingKey{channelId: ss.WellKnownChIdMain, addr: b.Endpoint()}
		sw.bindings[keyA] = dhcpBinding{subscriber: "1000", port: a, expires: now.Add(time.Minute)}
		sw.bindings[keyB] = dhcpBinding{subscriber: "1000", port: b, expires: now.Add(time.Minute)}
		return sw, a, b, target, providerIn, keyA, keyB
	}
	keepalive := func(source *WebSocketPort) *ss.SignallingEvent {
		return &ss.SignallingEvent{From: source.Endpoint(), To: testProviderAddr, TTL: 64, MsgId: "link-renewal", C2SEv: &ss.ClientToSSEv{ChannelKeepAlive: &ss.ClientToSSChannelKeepAlive{
			ChannelId: ss.WellKnownChIdMain, SubscriberId: "1000",
		}}}
	}

	t.Run("Provider send failure preserves original leases on both links", func(t *testing.T) {
		sw, a, b, target, _, keyA, keyB := setup()
		originalExpiry := sw.bindings[keyA].expires
		sw.CloseProvider()
		if sw.Input(context.Background(), a, keepalive(a)) {
			t.Fatal("input succeeded despite the closed Provider Port")
		}
		if got := sw.bindings[keyA].expires; !got.Equal(originalExpiry) {
			t.Fatalf("failed send changed link A expiry from %s to %s", originalExpiry, got)
		}
		if !sw.bindingMatches(keyB, "1000", b) {
			t.Fatal("failed send on link A revoked link B's original live lease")
		}
		if !sw.Detach(a) {
			t.Fatal("detach A")
		}
		ev := &ss.SignallingEvent{From: b.Endpoint(), To: target.Endpoint(), TTL: 64, MsgId: "surviving-b", C2CEv: &ss.ClientToClientEv{
			FromUserId: b.Endpoint().UserId, ChannelId: ss.WellKnownChIdMain, FromSubscriber: "1000", ToSubscriber: "target",
		}}
		if !sw.Input(context.Background(), b, ev) {
			t.Fatal("surviving B direct input failed")
		}
		requireForwardedEvent(t, target, ev)
	})

	for _, detachBeforeError := range []bool{false, true} {
		t.Run(fmt.Sprintf("Provider error revokes only its link lease/detach-first=%v", detachBeforeError), func(t *testing.T) {
			sw, a, b, _, providerIn, keyA, keyB := setup()
			request := keepalive(a)
			if !sw.Input(context.Background(), a, request) {
				t.Fatal("valid keepalive input failed")
			}
			<-providerIn
			if detachBeforeError && !sw.Detach(a) {
				t.Fatal("detach A before error")
			}
			inReplyTo := request.MsgId
			failure := &ss.SignallingEvent{From: testProviderAddr, To: a.Endpoint(), TTL: 64, MsgId: "renewal-error", InReplyTo: &inReplyTo,
				S2CEv: &ss.SSToClientEv{Err: &ss.SSToClientErrEv{ErrorCode: ss.ErrorCodeSubscriberNotFound}}}
			sw.Forward(context.Background(), failure)
			if _, exists := sw.bindings[keyA]; exists {
				t.Fatal("late Provider error left link A's lease authorized")
			}
			if !sw.bindingMatches(keyB, "1000", b) {
				t.Fatal("link A's Provider error revoked link B's independent lease")
			}
		})
	}

	t.Run("old renewal error cannot revoke a newer registration generation", func(t *testing.T) {
		sw, a, _, _, providerIn, key, _ := setup()
		oldKeepalive := keepalive(a)
		if !sw.Input(context.Background(), a, oldKeepalive) {
			t.Fatal("old keepalive input failed")
		}
		<-providerIn
		registration := &ss.SignallingEvent{From: a.Endpoint(), To: testProviderAddr, TTL: 64, MsgId: "new-registration", C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
			ChannelId: ss.WellKnownChIdMain, SubscriberId: "2000",
		}}}
		if !sw.Input(context.Background(), a, registration) {
			t.Fatal("new registration input failed")
		}
		<-providerIn
		registrationID := registration.MsgId
		ack := &ss.SignallingEvent{From: testProviderAddr, To: a.Endpoint(), TTL: 64, MsgId: "new-registration-ack", InReplyTo: &registrationID,
			S2CEv: &ss.SSToClientEv{RegisterResult: &ss.RegisterResult{ChannelId: ss.WellKnownChIdMain, SubscriberId: "2000"}}}
		sw.Forward(context.Background(), ack)
		oldID := oldKeepalive.MsgId
		lateError := &ss.SignallingEvent{From: testProviderAddr, To: a.Endpoint(), TTL: 64, MsgId: "old-renewal-error", InReplyTo: &oldID,
			S2CEv: &ss.SSToClientEv{Err: &ss.SSToClientErrEv{ErrorCode: ss.ErrorCodeSubscriberNotFound}}}
		sw.Forward(context.Background(), lateError)
		if binding := sw.bindings[key]; binding.subscriber != "2000" || !sw.bindingMatches(key, "2000", a) {
			t.Fatalf("old 1000 error revoked the new lease: %+v", binding)
		}
	})
}

func TestTrustedACKRevokesConflictingLeaseWithoutPending(t *testing.T) {
	sw, alice, _, _ := testSwitchWithProvider()
	sw.DHCPSnooping = true
	key := dhcpBindingKey{channelId: ss.WellKnownChIdMain, addr: alice.Endpoint()}
	sw.bindings[key] = dhcpBinding{subscriber: "1000", port: alice, expires: time.Now().Add(time.Minute)}
	ack := &ss.SignallingEvent{From: testProviderAddr, To: alice.Endpoint(), TTL: 64, MsgId: "late-conflict-ack", InReplyTo: func() *ss.MsgId { id := ss.MsgId("departed-request"); return &id }(),
		S2CEv: &ss.SSToClientEv{RegisterResult: &ss.RegisterResult{ChannelId: ss.WellKnownChIdMain, SubscriberId: "2000"}}}
	sw.Forward(context.Background(), ack)
	if _, exists := sw.bindings[key]; exists {
		t.Fatal("Provider-replaced subscriber remained authorized without pending state")
	}
}

func TestSwitchDHCPSnoopingDAIAndSourceGuard(t *testing.T) {
	sw, alice, bob, providerIn := testSwitchWithProvider()
	sw.DHCPSnooping = true
	sw.AntiARPSpoof = true
	sw.SourceGuard = true
	now := time.Now()
	sw.nowFunc = func() time.Time { return now }
	sw.BindingTTL = time.Minute

	register := &ss.SignallingEvent{
		From: alice.Endpoint(), To: testProviderAddr, TTL: 64, MsgId: "reg-a",
		C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{ChannelId: ss.WellKnownChIdMain}},
	}
	if !sw.Input(context.Background(), alice, register) {
		t.Fatal("registration was not sent to Provider")
	}
	<-providerIn
	inReplyTo := register.MsgId
	ack := &ss.SignallingEvent{
		From: testProviderAddr, To: alice.Endpoint(), TTL: 64, MsgId: "ack-a", InReplyTo: &inReplyTo,
		S2CEv: &ss.SSToClientEv{RegisterResult: &ss.RegisterResult{ChannelId: ss.WellKnownChIdMain, SubscriberId: "1000"}},
	}
	sw.Forward(context.Background(), ack)
	requireForwardedEvent(t, alice, ack)

	direct := func(from *WebSocketPort, fromUser ss.UserId, subscriber ss.SubscriberId, to ss.EPAddr) *ss.SignallingEvent {
		return &ss.SignallingEvent{From: from.Endpoint(), To: to, TTL: 64, MsgId: ss.MsgId("c2c-" + subscriber), C2CEv: &ss.ClientToClientEv{
			FromUserId: fromUser, ChannelId: ss.WellKnownChIdMain, FromSubscriber: subscriber, ToSubscriber: "bob", Opaque: "payload",
		}}
	}
	legitimate := direct(alice, "u-alice", "1000", bob.Endpoint())
	if !sw.Input(context.Background(), alice, legitimate) {
		t.Fatal("bound direct c2c failed")
	}
	requireForwardedEvent(t, bob, legitimate)

	for _, tc := range []struct {
		name   string
		source *WebSocketPort
		target *WebSocketPort
		ev     *ss.SignallingEvent
	}{
		{name: "unassigned L3 source", source: alice, target: bob, ev: direct(alice, "u-alice", "alice", bob.Endpoint())},
		{name: "lease on wrong L2 and Port", source: bob, target: alice, ev: direct(bob, "u-bob", "1000", alice.Endpoint())},
		{name: "inconsistent authenticated owner", source: alice, target: bob, ev: direct(alice, "mallory", "1000", bob.Endpoint())},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if !sw.Input(context.Background(), tc.source, tc.ev) {
				t.Fatal("source-guard drop invalidated the ingress Port")
			}
			requireNoForwardedEvent(t, tc.target)
		})
	}

	arpReply := func(source *WebSocketPort, subscriber ss.SubscriberId) *ss.SignallingEvent {
		return &ss.SignallingEvent{From: source.Endpoint(), To: testProviderAddr, TTL: 64, MsgId: ss.MsgId("arp-" + subscriber), Broadcast: &ss.BroadcastEv{ARP: &ss.ARPEv{
			Operation: ss.ARPOperationReply, SenderChannelId: ss.WellKnownChIdMain, SenderSubscriberId: subscriber, EPAddr: func() *ss.EPAddr { addr := source.Endpoint(); return &addr }(),
		}}}
	}
	validARP := arpReply(alice, "1000")
	if !sw.Input(context.Background(), alice, validARP) {
		t.Fatal("bound ARP reply failed")
	}
	if got := <-providerIn; got != validARP {
		t.Fatalf("Provider received ARP %+v", got)
	}
	for _, tc := range []struct {
		source *WebSocketPort
		ev     *ss.SignallingEvent
	}{
		{source: alice, ev: arpReply(alice, "alice")},
		{source: bob, ev: arpReply(bob, "1000")},
	} {
		if !sw.Input(context.Background(), tc.source, tc.ev) {
			t.Fatal("DAI drop invalidated the ingress Port")
		}
		select {
		case got := <-providerIn:
			t.Fatalf("forged ARP reached Provider: %+v", got)
		default:
		}
	}
}
