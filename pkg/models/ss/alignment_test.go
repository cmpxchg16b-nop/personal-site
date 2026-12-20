package ss

import (
	"context"
	"testing"
	"time"
)

func TestEPAddrClassesAndCompleteIdentity(t *testing.T) {
	for _, tc := range []struct {
		name    string
		addr    EPAddr
		unicast bool
		flood   bool
	}{
		{name: "zero", addr: EPAddr{}},
		{name: "complete user session", addr: testUserAddr("u", "s", "link-u-s"), unicast: true},
		{name: "complete service", addr: EPAddr{ServiceId: "svc", LinkId: "link-svc"}, unicast: true},
		{name: "flood", addr: FloodEPAddr(), flood: true},
		{name: "partial user", addr: EPAddr{UserId: "u", LinkId: "link-u"}},
		{name: "user session missing link", addr: EPAddr{UserId: "u", UserSessionId: "s"}},
		{name: "service missing link", addr: EPAddr{ServiceId: "svc"}},
		{name: "link only", addr: EPAddr{LinkId: "link-only"}},
		{name: "mixed", addr: EPAddr{UserId: "u", UserSessionId: "s", ServiceId: "svc", LinkId: "link-mixed"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.addr.IsUnicast(); got != tc.unicast {
				t.Fatalf("IsUnicast = %v, want %v", got, tc.unicast)
			}
			if got := tc.addr.IsFlood(); got != tc.flood {
				t.Fatalf("IsFlood = %v, want %v", got, tc.flood)
			}
		})
	}

	firstLink := testUserAddr("u", "s", "link-first")
	secondLink := testUserAddr("u", "s", "link-second")
	if firstLink == secondLink || !firstLink.IsUnicast() || !secondLink.IsUnicast() {
		t.Fatalf("same user/session on different links = %+v / %+v, want distinct complete unicast addresses", firstLink, secondLink)
	}
}

func TestProviderAddrLinkGeneration(t *testing.T) {
	if got := NewSimpleOnMemorySSProvider(testProviderAddr).EPAddr(); got != testProviderAddr {
		t.Fatalf("explicit provider address = %+v, want %+v", got, testProviderAddr)
	}
	first := NewSimpleOnMemorySSProvider(EPAddr{ServiceId: "generated"}).EPAddr()
	second := NewSimpleOnMemorySSProvider(EPAddr{ServiceId: "generated"}).EPAddr()
	if first.LinkId == "" || second.LinkId == "" || first.LinkId == second.LinkId {
		t.Fatalf("generated provider links = %q / %q, want non-empty unique ids", first.LinkId, second.LinkId)
	}
	if id := NewLinkId(); id == "" || id == first.LinkId || id == second.LinkId {
		t.Fatalf("NewLinkId = %q, want a fresh non-empty id", id)
	}
}

func TestProviderExpiredPacketReturnsICMPWithoutTouchingBusiness(t *testing.T) {
	h := startProvider(t)
	from := testUserAddr("u-alice", "s-alice", "link-alice")
	expired := &SignallingEvent{
		From: from, To: testProviderAddr, TTL: 0, MsgId: "expired",
		C2SEv: &ClientToSSEv{Ping: &PingPongMsg{PingId: "must-not-run", SequenceNumber: 9}},
	}
	h.rawIn <- expired
	report := h.recvOut(t)
	if report.From != testProviderAddr || report.To != from || report.TTL != DefaultTTL ||
		report.MsgId == "" || report.MsgId == expired.MsgId || report.InReplyTo != nil ||
		report.S2CEv != nil || report.C2SEv != nil || report.C2CEv != nil || report.Broadcast != nil {
		t.Fatalf("ICMP envelope = %+v, want a fresh direct error", report)
	}
	if report.ICMP == nil || report.ICMP.Error == nil {
		t.Fatalf("missing ICMP error: %+v", report)
	}
	err := report.ICMP.Error
	if err.Type != ICMPTypeTimeExceeded || err.Code != ICMPCodeTTLExceededInTransit ||
		err.Message != ICMPTimeExceededInTransitText {
		t.Fatalf("ICMP error = %+v", err)
	}
	wantOriginal := ICMPOriginalHeader{MsgId: expired.MsgId, From: expired.From, To: expired.To, TTL: 0}
	if err.Original != wantOriginal {
		t.Fatalf("quoted header = %+v, want %+v", err.Original, wantOriginal)
	}

	// ICMP-on-ICMP, L2 flood and unusable sources are silently suppressed.
	for _, ev := range []*SignallingEvent{
		{From: from, To: testProviderAddr, TTL: 0, MsgId: "no-loop", ICMP: &ICMPEv{Error: &ICMPErrorEv{}}},
		{From: from, To: FloodEPAddr(), TTL: 0, MsgId: "no-flood-amplification", Broadcast: &BroadcastEv{ARP: &ARPEv{Operation: ARPOperationRequest}}},
		{From: EPAddr{}, To: testProviderAddr, TTL: 0, MsgId: "no-zero-source"},
	} {
		h.rawIn <- ev
	}
	h.expectNoOut(t)
}

func TestProviderForwardingTTLBoundaries(t *testing.T) {
	h := startProvider(t)
	h.mustRegister(t, "alice", "alice")
	h.mustRegister(t, "bob", "bob")
	alice := testUserAddr("u-alice", "s-alice", "link-alice")
	bob := testUserAddr("u-bob", "s-bob", "link-bob")
	relay := func(ttl uint8, id MsgId) *SignallingEvent {
		return &SignallingEvent{From: alice, To: testProviderAddr, TTL: ttl, MsgId: id, C2CEv: &ClientToClientEv{
			FromUserId: "u-alice", ChannelId: WellKnownChIdMain, FromSubscriber: "alice", ToSubscriber: "bob", Opaque: "payload",
		}}
	}

	first := relay(2, "ttl-2")
	h.rawIn <- first
	request := h.recvOut(t)
	if request.To != FloodEPAddr() || request.TTL != DefaultTTL || request.From != testProviderAddr {
		t.Fatalf("locally originated ARP request = %+v", request)
	}
	inReplyTo := request.MsgId
	h.rawIn <- &SignallingEvent{From: bob, To: testProviderAddr, TTL: DefaultTTL, MsgId: "arp", InReplyTo: &inReplyTo, Broadcast: &BroadcastEv{ARP: &ARPEv{
		Operation: ARPOperationReply, SenderChannelId: WellKnownChIdMain, SenderSubscriberId: "bob", EPAddr: &bob,
	}}}
	got := h.recvOut(t)
	if got.From != testProviderAddr || got.To != bob || got.TTL != 1 || got.C2CEv.FromUserId != "u-alice" {
		t.Fatalf("TTL 2 forwarding = %+v, want Provider source and TTL 1", got)
	}
	if first.TTL != 2 || first.From != alice {
		t.Fatalf("forwarding mutated its input: %+v", first)
	}

	// One is forwarded with zero remaining hops. The receiving L3 endpoint,
	// rather than this Provider, emits the next Time Exceeded report.
	second := relay(1, "ttl-1")
	h.rawIn <- second
	got = h.recvOut(t)
	if got.TTL != 0 || got.From != testProviderAddr || got.To != bob {
		t.Fatalf("TTL 1 forwarding = %+v, want TTL 0 at the next endpoint", got)
	}
}

func TestDHCPBindingReusesLiveDynamicLease(t *testing.T) {
	provider := NewSimpleOnMemorySSProviderWithAging(testProviderAddr, time.Minute)
	provider.DHCPBinding = true
	in := make(chan *SignallingEvent, 8)
	out := make(chan *SignallingEvent, 8)
	ctx, cancel := context.WithCancel(context.Background())
	go provider.Run(ctx, in, out)
	t.Cleanup(provider.Shutdown)
	t.Cleanup(cancel)
	recv := func() *RegisterResult {
		t.Helper()
		select {
		case ev := <-out:
			if ev.S2CEv == nil || ev.S2CEv.Err != nil || ev.S2CEv.RegisterResult == nil {
				t.Fatalf("registration ACK = %+v", ev)
			}
			return ev.S2CEv.RegisterResult
		case <-time.After(time.Second):
			t.Fatal("timed out waiting for registration ACK")
			return nil
		}
	}
	alice := testUserAddr("u-alice", "s-alice", "link-alice")
	for i, msgID := range []MsgId{"dhcp-1", "dhcp-2"} {
		in <- &SignallingEvent{From: alice, To: testProviderAddr, TTL: DefaultTTL, MsgId: msgID, C2SEv: &ClientToSSEv{Register: &ClientToSSRegEv{
			ChannelId: WellKnownChIdMain, Username: "alice",
		}}}
		got := recv()
		if i == 0 && got.SubscriberId != "1000" {
			t.Fatalf("first dynamic lease = %q, want 1000", got.SubscriberId)
		}
		if got.SubscriberId != "1000" {
			t.Fatalf("renewed L2 binding received %q, want the same lease 1000", got.SubscriberId)
		}
	}
	other := testUserAddr("u-bob", "s-bob", "link-bob")
	in <- &SignallingEvent{From: other, To: testProviderAddr, TTL: DefaultTTL, MsgId: "dhcp-other", C2SEv: &ClientToSSEv{Register: &ClientToSSRegEv{
		ChannelId: WellKnownChIdMain, Username: "bob",
	}}}
	if got := recv(); got.SubscriberId != "1001" {
		t.Fatalf("another L2 address received %q, want independent lease 1001", got.SubscriberId)
	}
}
