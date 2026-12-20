package siptunnel

import (
	"testing"

	"personal-site/pkg/models/ss"
)

func TestClientTTLExpiryAndOwnerAcrossRouter(t *testing.T) {
	client := NewClient(Config{})
	client.self = ServiceSubscriberID
	client.provider = ss.EPAddr{ServiceId: "provider", LinkId: "provider-link"}
	browser := ss.EPAddr{UserId: "visitor:alice", UserSessionId: "s-alice", LinkId: "alice-link"}
	service := ss.EPAddr{UserId: ServiceUserID, UserSessionId: "s-service", LinkId: "service-link"}
	event := func(ttl uint8) *ss.SignallingEvent {
		return &ss.SignallingEvent{From: browser, To: service, TTL: ttl, MsgId: ss.MsgId("input"), C2CEv: &ss.ClientToClientEv{
			FromUserId: "visitor:alice", ChannelId: ss.WellKnownChIdSIP,
			FromSubscriber: "alice@example.com", ToSubscriber: ServiceSubscriberID,
			Opaque: `{"deliveryId":"delivery-1","hello":{}}`,
		}}
	}
	if err := client.handleInbound(event(0)); err != nil {
		t.Fatalf("expired input: %v", err)
	}
	if len(client.deliveries) != 0 {
		t.Fatal("expired tunnel input registered a delivery")
	}
	report := <-client.out
	if report.ICMP == nil || report.ICMP.Error == nil || report.ICMP.Error.Original.MsgId != "input" ||
		report.To != browser || report.TTL != ss.DefaultTTL || report.InReplyTo != nil {
		t.Fatalf("tunnel ICMP = %+v", report)
	}
	loop := report.DeepCopy()
	loop.TTL = 0
	if err := client.handleInbound(loop); err != nil {
		t.Fatalf("ICMP input: %v", err)
	}
	if len(client.out) != 0 {
		t.Fatal("tunnel ICMP error triggered another error")
	}

	routed := event(1)
	routed.From = client.provider // Router rewrites L2, not the original owner.
	if err := client.handleInbound(routed); err != nil {
		t.Fatalf("Provider-routed input: %v", err)
	}
	delivery := client.deliveries["delivery-1"]
	if delivery == nil || delivery.userID != "visitor:alice" {
		t.Fatalf("Provider-routed delivery = %+v, want the stamped original owner", delivery)
	}
}

func TestClientRejectsMismatchedDirectOwner(t *testing.T) {
	client := NewClient(Config{})
	client.self = ServiceSubscriberID
	client.provider = ss.EPAddr{ServiceId: "provider", LinkId: "provider-link"}
	ev := &ss.SignallingEvent{
		From: ss.EPAddr{UserId: "mallory", UserSessionId: "s-mallory", LinkId: "mallory-link"},
		To:   ss.EPAddr{UserId: ServiceUserID, UserSessionId: "s-service", LinkId: "service-link"}, TTL: 1,
		MsgId: "forged-direct", C2CEv: &ss.ClientToClientEv{
			FromUserId: "visitor:alice", ChannelId: ss.WellKnownChIdSIP,
			FromSubscriber: "alice@example.com", ToSubscriber: ServiceSubscriberID,
			Opaque: `{"deliveryId":"delivery-forged","hello":{}}`,
		},
	}
	if err := client.handleInbound(ev); err != nil {
		t.Fatalf("direct input: %v", err)
	}
	if len(client.deliveries) != 0 {
		t.Fatal("direct outer user and stamped original user mismatch was accepted")
	}
}
