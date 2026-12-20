package sipbridge

import (
	"context"
	"testing"

	"personal-site/pkg/models/ss"
)

func TestConnTTLAndAuthenticatedPeerAcrossL2Paths(t *testing.T) {
	provider := ss.EPAddr{ServiceId: "provider", LinkId: "provider-link"}
	peer := ss.EPAddr{UserId: AdapterUserID, UserSessionId: "s-bot", LinkId: "bot-link"}
	self := ss.EPAddr{UserId: "svc", UserSessionId: "s-svc", LinkId: "service-link"}
	out := make(chan *ss.SignallingEvent, 8)
	conn := NewConn(Config{
		ChannelID: ss.WellKnownChIdSIPBot, SelfID: siptunnelServiceIDForTest,
		PeerUserID: AdapterUserID, PeerSubscriberID: AdapterSubscriberID,
	})
	conn.provider = provider
	conn.out = out
	payload, err := Encode(Envelope{Protocol: Protocol, Request: &Request{
		RequestID: "11111111-1111-4111-8111-111111111111",
		Op:        OpEventsSubscribe, Owner: "owner",
	}})
	if err != nil {
		t.Fatalf("Encode: %v", err)
	}
	event := func(ttl uint8) *ss.SignallingEvent {
		return &ss.SignallingEvent{From: peer, To: self, TTL: ttl, MsgId: "bridge-input", C2CEv: &ss.ClientToClientEv{
			FromUserId: AdapterUserID, ChannelId: ss.WellKnownChIdSIPBot,
			FromSubscriber: AdapterSubscriberID, ToSubscriber: siptunnelServiceIDForTest, Opaque: payload,
		}}
	}
	called := 0
	handler := func(_ context.Context, message Message) {
		called++
		if message.FromUserID != AdapterUserID {
			t.Errorf("message owner = %q, want %q", message.FromUserID, AdapterUserID)
		}
	}
	if err := conn.handleInbound(context.Background(), event(0), handler, siptunnelServiceIDForTest, "keepalive"); err != nil {
		t.Fatalf("expired input: %v", err)
	}
	if called != 0 {
		t.Fatal("expired bridge input reached handler")
	}
	report := <-out
	if report.ICMP == nil || report.ICMP.Error == nil || report.TTL != ss.DefaultTTL ||
		report.To != peer || report.ICMP.Error.Original.MsgId != "bridge-input" {
		t.Fatalf("bridge ICMP = %+v", report)
	}
	loop := report.DeepCopy()
	loop.TTL = 0
	if err := conn.handleInbound(context.Background(), loop, handler, siptunnelServiceIDForTest, "keepalive"); err != nil {
		t.Fatalf("ICMP input: %v", err)
	}
	if len(out) != 0 {
		t.Fatal("bridge ICMP error triggered another error")
	}

	routed := event(1)
	routed.From = provider
	if err := conn.handleInbound(context.Background(), routed, handler, siptunnelServiceIDForTest, "keepalive"); err != nil {
		t.Fatalf("Provider-routed input: %v", err)
	}
	if called != 1 {
		t.Fatalf("Provider-routed handler calls = %d, want 1", called)
	}
	if err := conn.handleInbound(context.Background(), event(1), handler, siptunnelServiceIDForTest, "keepalive"); err != nil {
		t.Fatalf("direct input: %v", err)
	}
	if called != 2 {
		t.Fatalf("direct handler calls = %d, want 2", called)
	}

	forged := event(1)
	forged.From = ss.EPAddr{UserId: "mallory", UserSessionId: "s-mallory", LinkId: "mallory-link"}
	if err := conn.handleInbound(context.Background(), forged, handler, siptunnelServiceIDForTest, "keepalive"); err != nil {
		t.Fatalf("forged direct input: %v", err)
	}
	if called != 2 {
		t.Fatal("direct outer/owner mismatch reached handler")
	}
}

const siptunnelServiceIDForTest = "72a47f35-462e-4dc9-9096-3014a89ec54b"
