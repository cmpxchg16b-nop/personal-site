package ss

import (
	"encoding/json"
	"fmt"
	"reflect"
	"testing"
	"time"
)

// The sip channel is an identity namespace: its subscriber ids are
// authenticated identities stamped by the transport, and several sessions of
// one user may hold the same id. Layer-3 to layer-2 resolution is ARP here
// exactly as in the main channel — a registration address is registration
// state, never a substitute for a resolution.

func identityRegisterEvent(from EPAddr, id SubscriberId, username string, msgID MsgId) *SignallingEvent {
	return identityRegisterEventOnChannel(WellKnownChIdSIP, from, id, username, msgID)
}

func identityRegisterEventOnChannel(channelID ChannelId, from EPAddr, id SubscriberId, username string, msgID MsgId) *SignallingEvent {
	return &SignallingEvent{
		From:  from,
		MsgId: msgID,
		C2SEv: &ClientToSSEv{Register: &ClientToSSRegEv{
			SubscriberId: id,
			ChannelId:    channelID,
			Username:     username,
		}},
	}
}

// registerIdentitySession registers one session of an identity subscriber and
// requires a successful ack echoing the stamped id.
func (h *harness) registerIdentitySession(t *testing.T, from EPAddr, id SubscriberId, username string) {
	t.Helper()
	h.registerIdentitySessionOnChannel(t, WellKnownChIdSIP, from, id, username)
}

func (h *harness) registerIdentitySessionOnChannel(t *testing.T, channelID ChannelId, from EPAddr, id SubscriberId, username string) {
	t.Helper()
	h.in <- identityRegisterEventOnChannel(channelID, from, id, username, MsgId("m-idreg-"+string(id)+"-"+string(from.UserSessionId)))
	ack := h.recvOut(t)
	if ack.S2CEv == nil || ack.S2CEv.Err != nil || ack.S2CEv.RegisterResult == nil {
		t.Fatalf("identity register(%q, %+v) ack: %+v", id, from, ack)
	}
	if ack.S2CEv.RegisterResult.ChannelId != channelID || ack.S2CEv.RegisterResult.SubscriberId != id {
		t.Fatalf("identity registerResult = %+v, want channel %q and %q", ack.S2CEv.RegisterResult, channelID, id)
	}
}

func identityRelay(from EPAddr, fromID, toID SubscriberId, msgID MsgId, opaque string) *SignallingEvent {
	return identityRelayOnChannel(WellKnownChIdSIP, from, fromID, toID, msgID, opaque)
}

func identityRelayOnChannel(channelID ChannelId, from EPAddr, fromID, toID SubscriberId, msgID MsgId, opaque string) *SignallingEvent {
	return &SignallingEvent{
		From:  from,
		MsgId: msgID,
		C2CEv: &ClientToClientEv{
			ChannelId:      channelID,
			FromSubscriber: fromID,
			ToSubscriber:   toID,
			Opaque:         opaque,
		},
	}
}

// expectARPRequest requires the next emitted event to be the provider's ARP
// request for id.
func (h *harness) expectARPRequest(t *testing.T, id SubscriberId) *SignallingEvent {
	return h.expectARPRequestOnChannel(t, WellKnownChIdSIP, id)
}

func (h *harness) expectARPRequestOnChannel(t *testing.T, channelID ChannelId, id SubscriberId) *SignallingEvent {
	t.Helper()
	request := h.recvOut(t)
	if request.Broadcast == nil || request.Broadcast.ARP == nil ||
		request.Broadcast.ARP.Operation != ARPOperationRequest || request.From != testProviderAddr {
		t.Fatalf("event = %+v, want an ARP request from the provider", request)
	}
	if request.Broadcast.ARP.ChannelId != channelID || request.Broadcast.ARP.SubscriberId != id {
		t.Fatalf("ARP request = %+v, want channel %q and %q", request.Broadcast.ARP, channelID, id)
	}
	return request
}

// answerARP is one terminal's reply to an ARP request: only the endpoint
// holding the requested layer-3 address answers, with its own address.
func (h *harness) answerARP(t *testing.T, request *SignallingEvent, from EPAddr) {
	t.Helper()
	inReplyTo := request.MsgId
	h.in <- &SignallingEvent{
		From:      from,
		To:        request.From,
		MsgId:     MsgId("arp-reply-" + string(from.UserSessionId)),
		InReplyTo: &inReplyTo,
		Broadcast: &BroadcastEv{ARP: &ARPEv{
			Operation:          ARPOperationReply,
			ChannelId:          request.Broadcast.ARP.SenderChannelId,
			SubscriberId:       request.Broadcast.ARP.SenderSubscriberId,
			SenderChannelId:    request.Broadcast.ARP.ChannelId,
			SenderSubscriberId: request.Broadcast.ARP.SubscriberId,
			EPAddr:             &from,
		}},
	}
}

func TestIdentitySubscriberID(t *testing.T) {
	for _, tc := range []struct {
		name    string
		email   string
		subject string
		want    SubscriberId
	}{
		{"email wins, normalized", "  Alice@Example.COM ", "u-1", "alice@example.com"},
		{"blank email falls back to the subject", "   ", "visitor:abc", "visitor:abc"},
		{"absent email falls back to the subject", "", "u-1", "u-1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := IdentitySubscriberID(tc.email, tc.subject); got != tc.want {
				t.Fatalf("IdentitySubscriberID(%q, %q) = %q, want %q", tc.email, tc.subject, got, tc.want)
			}
		})
	}
	if !IsIdentityChannel(WellKnownChIdSIP) || !IsIdentityChannel(WellKnownChIdSIPBot) ||
		!IsIdentityChannel(WellKnownChIdCollaboration) || IsIdentityChannel(WellKnownChIdMain) {
		t.Fatal("sip, sip-bot and collaboration must be identity namespaces; main must not be one")
	}
}

func TestCollaborationIdentityChannel(t *testing.T) {
	if WellKnownChIdCollaboration != ChannelId("4df9c076-bff9-436a-ace6-fecf701caaed") {
		t.Fatalf("WellKnownChIdCollaboration = %q, want the permanent id", WellKnownChIdCollaboration)
	}
	h := startProvider(t)
	service := testUserAddr("e7bcfed3-0163-4746-8523-d688109c61ef", "service-session", "service-link")
	endpoint := testUserAddr("user-1", "user-session", "user-link")
	h.registerIdentitySessionOnChannel(t, WellKnownChIdCollaboration, service, "e7bcfed3-0163-4746-8523-d688109c61ef", "collaboration")
	h.registerIdentitySessionOnChannel(t, WellKnownChIdCollaboration, endpoint, "user-1", "user")

	payload := `{"v":1,"endpointId":"endpoint-1"}`
	h.in <- identityRelayOnChannel(WellKnownChIdCollaboration, endpoint, "user-1", "e7bcfed3-0163-4746-8523-d688109c61ef", "m-collaboration", payload)
	request := h.expectARPRequestOnChannel(t, WellKnownChIdCollaboration, "e7bcfed3-0163-4746-8523-d688109c61ef")
	h.answerARP(t, request, service)
	relayed := h.recvOut(t)
	if relayed.To != service || relayed.C2CEv == nil ||
		relayed.C2CEv.ChannelId != WellKnownChIdCollaboration || relayed.C2CEv.Opaque != payload {
		t.Fatalf("collaboration relay = %+v, want the fixed service and unchanged opaque payload", relayed)
	}

	h.in <- &SignallingEvent{From: endpoint, MsgId: "m-collaboration-profile", C2SEv: &ClientToSSEv{
		ChannelProfileQuery: &ClientToSSChannelProfileQuery{ChannelId: WellKnownChIdCollaboration},
	}}
	reply := h.recvOut(t)
	if got := reply.S2CEv.ChannelProfile; got == nil || got.ChannelName != "collaboration" || got.Visible {
		t.Fatalf("collaboration channel profile = %+v, want the invisible collaboration channel", reply)
	}
	h.in <- &SignallingEvent{From: endpoint, MsgId: "m-collaboration-members", C2SEv: &ClientToSSEv{
		ListChannelMembers: &ClientToSSListChannelMembers{ChannelId: WellKnownChIdCollaboration},
	}}
	reply = h.recvOut(t)
	if got := reply.S2CEv.ChannelMbsListResult; got == nil || got.HasMore || len(got.Members) != 0 {
		t.Fatalf("collaboration members = %+v, want an empty final page", reply)
	}
}

func TestSIPBotIdentityChannelRegistrationARPAndRelay(t *testing.T) {
	if WellKnownChIdSIPBot != ChannelId("1485d26b-f122-481e-ad62-2dd30c71764b") {
		t.Fatalf("WellKnownChIdSIPBot = %q, want the permanent id", WellKnownChIdSIPBot)
	}
	h := startProvider(t)
	bot := testUserAddr("bot:sip", "s-bot", "link-bot-1")
	botTab2 := testUserAddr("bot:sip", "s-bot-2", "link-bot-2")
	service := testUserAddr("svc", "s-svc", "link-service")
	h.registerIdentitySessionOnChannel(t, WellKnownChIdSIPBot, bot, "bot:sip", "sip-bot")
	h.registerIdentitySessionOnChannel(t, WellKnownChIdSIPBot, botTab2, "bot:sip", "sip-bot")
	h.registerIdentitySessionOnChannel(t, WellKnownChIdSIPBot, service, "svc", "user-sip")

	payload := `{"protocol":"sip-bot/v1"}`
	h.in <- identityRelayOnChannel(WellKnownChIdSIPBot, service, "svc", "bot:sip", "m-bot-event", payload)
	request := h.expectARPRequestOnChannel(t, WellKnownChIdSIPBot, "bot:sip")
	h.answerARP(t, request, bot)
	first := h.recvOut(t)
	h.answerARP(t, request, botTab2)
	second := h.recvOut(t)
	for i, got := range []*SignallingEvent{first, second} {
		if got.C2CEv == nil || got.C2CEv.ChannelId != WellKnownChIdSIPBot ||
			got.C2CEv.FromSubscriber != "svc" || got.C2CEv.ToSubscriber != "bot:sip" || got.C2CEv.Opaque != payload {
			t.Fatalf("relayed event %d = %+v, want unchanged sip-bot opaque c2c", i, got)
		}
	}
	if first.To != bot || second.To != botTab2 {
		t.Fatalf("relayed destinations = %+v / %+v, want both bot sessions", first.To, second.To)
	}

	h.in <- &SignallingEvent{From: service, MsgId: "m-bot-profile", C2SEv: &ClientToSSEv{
		ChannelProfileQuery: &ClientToSSChannelProfileQuery{ChannelId: WellKnownChIdSIPBot},
	}}
	profile := h.recvOut(t)
	if got := profile.S2CEv.ChannelProfile; got == nil || got.ChannelName != "sip-bot" || got.Visible {
		t.Fatalf("sip-bot channel profile = %+v, want invisible sip-bot", profile)
	}
	h.in <- &SignallingEvent{From: service, MsgId: "m-bot-members", C2SEv: &ClientToSSEv{
		ListChannelMembers: &ClientToSSListChannelMembers{ChannelId: WellKnownChIdSIPBot},
	}}
	members := h.recvOut(t)
	if got := members.S2CEv.ChannelMbsListResult; got == nil || got.HasMore || len(got.Members) != 0 {
		t.Fatalf("sip-bot members = %+v, want an empty final page", members)
	}
}

func TestIdentityChannelRegistersEverySessionOfOneUser(t *testing.T) {
	h := startProvider(t)
	aliceTab1 := testUserAddr("u-alice", "s-alice-1", "link-alice-1")
	aliceTab2 := testUserAddr("u-alice", "s-alice-2", "link-alice-2")
	// Two sessions of one user hold the same identity; neither evicts the
	// other, and the username is not an identity constraint.
	h.registerIdentitySession(t, aliceTab1, "alice@example.com", "alice")
	h.registerIdentitySession(t, aliceTab2, "alice@example.com", "alice")

	// Another user cannot take an identity that is already registered.
	h.in <- identityRegisterEvent(testUserAddr("u-mallory", "s-mallory", "link-mallory"), "alice@example.com", "mallory", "m-idreg-mallory")
	ack := h.recvOut(t)
	if ack.S2CEv == nil || ack.S2CEv.Err == nil || ack.S2CEv.Err.ErrorCode != ErrorCodeSubscriberIdIsRegistered {
		t.Fatalf("foreign identity registration = %+v, want SubscriberIdIsRegistered", ack)
	}

	// An identity channel has no automatic assignment: an empty id is invalid.
	h.in <- identityRegisterEvent(testUserAddr("u-bob", "s-bob", "link-bob"), "", "bob", "m-idreg-empty")
	ack = h.recvOut(t)
	if ack.S2CEv == nil || ack.S2CEv.Err == nil || ack.S2CEv.Err.ErrorCode != ErrorCodeSubscriberNotFound {
		t.Fatalf("empty identity registration = %+v, want SubscriberNotFound", ack)
	}
}

func TestIdentityChannelRelayResolvesByARPAndDeliversToEverySession(t *testing.T) {
	h := startProvider(t)
	service := testUserAddr("svc", "s-svc", "link-service")
	aliceTab1 := testUserAddr("u-alice", "s-alice-1", "link-alice-1")
	aliceTab2 := testUserAddr("u-alice", "s-alice-2", "link-alice-2")
	bob := testUserAddr("u-bob", "s-bob", "link-bob")
	h.registerIdentitySession(t, service, "svc", "sip")
	h.registerIdentitySession(t, aliceTab1, "alice@example.com", "alice")
	h.registerIdentitySession(t, aliceTab2, "alice@example.com", "alice")
	h.registerIdentitySession(t, bob, "u-bob", "bob")

	original := identityRelay(service, "svc", "alice@example.com", "m-ring", `{"deliveryId":"d1","sipCall":{"callId":"c1","state":"ringing"}}`)
	before := original.DeepCopy()
	h.in <- original

	// Nothing is delivered before a resolution: the first event is the ARP
	// request for the destination's layer-3 address, never a relayed event
	// addressed to a registration address.
	request := h.expectARPRequest(t, "alice@example.com")
	h.answerARP(t, request, aliceTab1)
	first := h.recvOut(t)
	h.answerARP(t, request, aliceTab2)
	second := h.recvOut(t)
	if first.To != aliceTab1 || second.To != aliceTab2 {
		t.Fatalf("relayed To = %+v / %+v, want each answering session", first.To, second.To)
	}
	for _, got := range []*SignallingEvent{first, second} {
		if got.From != testProviderAddr || got.TTL != DefaultTTL-1 ||
			got.C2CEv == nil || got.C2CEv.FromSubscriber != "svc" ||
			got.C2CEv.ToSubscriber != "alice@example.com" || got.C2CEv.Opaque != original.C2CEv.Opaque {
			t.Fatalf("relayed event = %+v, want the opaque payload passed through unchanged", got)
		}
	}
	if first == second || first.C2CEv == second.C2CEv || first.C2CEv == original.C2CEv {
		t.Fatal("the sessions received a shared event instead of independent copies")
	}
	if !reflect.DeepEqual(original, before) {
		t.Fatalf("relay mutated its input: got %+v, want %+v", original, before)
	}
	h.expectNoOut(t)

	// The resolution is cached: the next relay needs no ARP and reaches
	// every resolved session.
	h.in <- identityRelay(service, "svc", "alice@example.com", "m-ring-2", `{"deliveryId":"d1"}`)
	for _, want := range []EPAddr{aliceTab1, aliceTab2} {
		if got := h.recvOut(t); got.To != want || got.C2CEv.Opaque != `{"deliveryId":"d1"}` {
			t.Fatalf("cached relay = %+v, want the event for %+v", got, want)
		}
	}
	h.expectNoOut(t)
}

func TestIdentityChannelResolvesASessionJoiningAResolvedIdentity(t *testing.T) {
	h := startProvider(t)
	service := testUserAddr("svc", "s-svc", "link-service")
	aliceTab1 := testUserAddr("u-alice", "s-alice-1", "link-alice-1")
	aliceTab2 := testUserAddr("u-alice", "s-alice-2", "link-alice-2")
	h.registerIdentitySession(t, service, "svc", "sip")
	h.registerIdentitySession(t, aliceTab1, "alice@example.com", "alice")

	h.in <- identityRelay(service, "svc", "alice@example.com", "m-1", `{}`)
	h.answerARP(t, h.expectARPRequest(t, "alice@example.com"), aliceTab1)
	if got := h.recvOut(t); got.To != aliceTab1 {
		t.Fatalf("relayed To = %+v, want the resolved session", got.To)
	}

	// A second session joins: its layer-2 address is unknown, so the next
	// relay reaches the resolved session at once and asks ARP for the new
	// one. Registration itself resolves nothing.
	h.registerIdentitySession(t, aliceTab2, "alice@example.com", "alice")
	h.in <- identityRelay(service, "svc", "alice@example.com", "m-2", `{}`)
	if got := h.recvOut(t); got.To != aliceTab1 {
		t.Fatalf("relayed To = %+v, want the already resolved session first", got.To)
	}
	h.answerARP(t, h.expectARPRequest(t, "alice@example.com"), aliceTab2)
	if got := h.recvOut(t); got.To != aliceTab2 {
		t.Fatalf("relayed To = %+v, want the newly resolved session", got.To)
	}
	h.expectNoOut(t)
}

func TestIdentityChannelSameSessionLinksResolveIndependently(t *testing.T) {
	h := startProvider(t)
	service := testUserAddr("svc", "s-svc", "link-service")
	aliceOld := testUserAddr("u-alice", "s-alice", "link-alice-old")
	aliceNew := testUserAddr("u-alice", "s-alice", "link-alice-new")
	h.registerIdentitySession(t, service, "svc", "sip")
	h.registerIdentitySession(t, aliceOld, "alice@example.com", "alice")

	h.in <- identityRelay(service, "svc", "alice@example.com", "m-before-roam", `{}`)
	h.answerARP(t, h.expectARPRequest(t, "alice@example.com"), aliceOld)
	if got := h.recvOut(t); got.To != aliceOld {
		t.Fatalf("initial identity relay destination = %+v, want old link %+v", got.To, aliceOld)
	}

	// Identity attachments are keyed by LinkId. Another link of the same
	// user/session joins the old one instead of replacing its registration or
	// ARP entry, so the resolved old link receives immediately while the new
	// link is resolved independently.
	h.registerIdentitySession(t, aliceNew, "alice@example.com", "alice")
	h.in <- identityRelay(service, "svc", "alice@example.com", "m-after-roam", `{}`)
	if got := h.recvOut(t); got.To != aliceOld || got.Broadcast != nil {
		t.Fatalf("identity relay while new link resolves = %+v, want existing link %+v", got, aliceOld)
	}
	request := h.expectARPRequest(t, "alice@example.com")
	h.answerARP(t, request, aliceNew)
	if got := h.recvOut(t); got.To != aliceNew {
		t.Fatalf("identity relay after new-link ARP = %+v, want %+v", got.To, aliceNew)
	}

	// Each complete address remains an independent live registration.
	for i, from := range []EPAddr{aliceOld, aliceNew} {
		h.in <- &SignallingEvent{From: from, MsgId: MsgId(fmt.Sprintf("m-id-keepalive-%d", i)), C2SEv: &ClientToSSEv{
			ChannelKeepAlive: &ClientToSSChannelKeepAlive{
				ChannelId: WellKnownChIdSIP, SubscriberId: "alice@example.com",
			},
		}}
	}
	h.expectNoOut(t)

	h.in <- identityRelay(service, "svc", "alice@example.com", "m-new-link-cached", `{}`)
	// learned orders by LinkId: link-alice-new precedes link-alice-old.
	for _, want := range []EPAddr{aliceNew, aliceOld} {
		if got := h.recvOut(t); got.To != want || got.Broadcast != nil {
			t.Fatalf("cached identity relay = %+v, want independent copy for %+v", got, want)
		}
	}
	h.expectNoOut(t)
}

func TestIdentityChannelARPRepliesAreValidated(t *testing.T) {
	h := startProvider(t)
	service := testUserAddr("svc", "s-svc", "link-service")
	alice := testUserAddr("u-alice", "s-alice", "link-alice")
	mallory := testUserAddr("u-mallory", "s-mallory", "link-mallory")
	h.registerIdentitySession(t, service, "svc", "sip")
	h.registerIdentitySession(t, alice, "alice@example.com", "alice")
	h.registerIdentitySession(t, mallory, "mallory@example.com", "mallory")

	h.in <- identityRelay(service, "svc", "alice@example.com", "m-ring", `{}`)
	request := h.expectARPRequest(t, "alice@example.com")

	// A reply for another address, one from a session that does not hold the
	// identity, one carrying a forged epAddr, and one not correlated with the
	// request are all ignored; the event stays pending.
	inReplyTo := request.MsgId
	for _, forged := range []*SignallingEvent{
		{From: alice, To: request.From, MsgId: "f1", InReplyTo: &inReplyTo, Broadcast: &BroadcastEv{ARP: &ARPEv{
			Operation: ARPOperationReply, ChannelId: WellKnownChIdSIP, SubscriberId: "mallory@example.com", EPAddr: &alice,
		}}},
		{From: mallory, To: request.From, MsgId: "f2", InReplyTo: &inReplyTo, Broadcast: &BroadcastEv{ARP: &ARPEv{
			Operation: ARPOperationReply, ChannelId: WellKnownChIdSIP, SubscriberId: "alice@example.com", EPAddr: &mallory,
		}}},
		{From: alice, To: request.From, MsgId: "f3", InReplyTo: &inReplyTo, Broadcast: &BroadcastEv{ARP: &ARPEv{
			Operation: ARPOperationReply, ChannelId: WellKnownChIdSIP, SubscriberId: "alice@example.com", EPAddr: &mallory,
		}}},
		{From: alice, To: request.From, MsgId: "f4", InReplyTo: nil, Broadcast: &BroadcastEv{ARP: &ARPEv{
			Operation: ARPOperationReply, ChannelId: WellKnownChIdSIP, SubscriberId: "alice@example.com", EPAddr: &alice,
		}}},
	} {
		h.in <- forged
	}
	h.expectNoOut(t)

	// Only the holder's own correlated reply resolves the address.
	h.answerARP(t, request, alice)
	if got := h.recvOut(t); got.To != alice {
		t.Fatalf("relayed To = %+v, want alice's session", got.To)
	}
}

func TestIdentityChannelRelayRejectsForeignSource(t *testing.T) {
	h := startProvider(t)
	service := testUserAddr("svc", "s-svc", "link-service")
	alice := testUserAddr("u-alice", "s-alice", "link-alice")
	bob := testUserAddr("u-bob", "s-bob", "link-bob")
	h.registerIdentitySession(t, service, "svc", "sip")
	h.registerIdentitySession(t, alice, "alice@example.com", "alice")
	h.registerIdentitySession(t, bob, "u-bob", "bob")

	for _, tc := range []struct {
		name     string
		ev       *SignallingEvent
		wantCode ErrorCode
	}{
		{"another user's identity as source", identityRelay(bob, "alice@example.com", "svc", "m-forged", `{}`), ErrorCodeSubscriberNotFound},
		{"unregistered source", identityRelay(bob, "ghost", "svc", "m-ghost", `{}`), ErrorCodeSubscriberNotFound},
		{"source from an unregistered session", identityRelay(testUserAddr("u-bob", "s-other", "link-bob-other"), "u-bob", "svc", "m-stranger", `{}`), ErrorCodeSubscriberNotFound},
		{"unknown destination", identityRelay(bob, "u-bob", "nobody@example.com", "m-nowhere", `{}`), ErrorCodeSubscriberNotFound},
		{"unknown channel", &SignallingEvent{From: bob, MsgId: "m-nochannel", C2CEv: &ClientToClientEv{
			ChannelId: "no-such-channel", FromSubscriber: "u-bob", ToSubscriber: "svc",
		}}, ErrorCodeChannelNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h.in <- tc.ev
			reply := h.recvOut(t)
			if reply.S2CEv == nil || reply.S2CEv.Err == nil || reply.S2CEv.Err.ErrorCode != tc.wantCode {
				t.Fatalf("reply = %+v, want error code %d", reply, tc.wantCode)
			}
		})
	}

	// The owner's own identity is accepted, and the service is reached by
	// ARP like any other subscriber.
	h.in <- identityRelay(bob, "u-bob", "svc", "m-ok", `{"deliveryId":"d1"}`)
	h.answerARP(t, h.expectARPRequest(t, "svc"), service)
	got := h.recvOut(t)
	if got.To != service || got.C2CEv == nil || got.C2CEv.FromSubscriber != "u-bob" {
		t.Fatalf("relayed event = %+v, want the service addressed from bob's identity", got)
	}
}

func TestIdentityChannelIsInvisible(t *testing.T) {
	h := startProvider(t)
	alice := testUserAddr("u-alice", "s-alice", "link-alice")
	h.registerIdentitySession(t, alice, "alice@example.com", "alice")

	h.in <- &SignallingEvent{From: alice, MsgId: "m-channels", C2SEv: &ClientToSSEv{ListChannels: &ClientToSSListChannels{}}}
	page := h.recvOut(t)
	if got := page.S2CEv.ChannelListResult; got == nil || got.HasMore || !reflect.DeepEqual(got.Channels, []ChannelId{WellKnownChIdMain}) {
		t.Fatalf("channel list = %+v, want only the main channel", page)
	}

	h.in <- &SignallingEvent{From: alice, MsgId: "m-members", C2SEv: &ClientToSSEv{ListChannelMembers: &ClientToSSListChannelMembers{ChannelId: WellKnownChIdSIP}}}
	page = h.recvOut(t)
	if got := page.S2CEv.ChannelMbsListResult; got == nil || got.HasMore || len(got.Members) != 0 {
		t.Fatalf("sip channel member page = %+v, want an empty final page", page)
	}

	h.in <- &SignallingEvent{From: alice, MsgId: "m-profile", C2SEv: &ClientToSSEv{ChannelProfileQuery: &ClientToSSChannelProfileQuery{ChannelId: WellKnownChIdSIP}}}
	reply := h.recvOut(t)
	if got := reply.S2CEv.ChannelProfile; got == nil || got.ChannelName != "sip" || got.Visible {
		t.Fatalf("sip channel profile = %+v, want the invisible sip channel", reply)
	}

	// A known identity stays directly queryable.
	h.in <- &SignallingEvent{From: alice, MsgId: "m-user", C2SEv: &ClientToSSEv{UserProfileQuery: &ClientToSSUserProfileQuery{
		SubscriberId: "alice@example.com", ChannelId: WellKnownChIdSIP,
	}}}
	reply = h.recvOut(t)
	if got := reply.S2CEv.Profile; got == nil || got.SubscriberId != "alice@example.com" || got.Username != "alice" {
		t.Fatalf("identity profile = %+v, want alice's", reply)
	}
}

func TestIdentityChannelSessionAging(t *testing.T) {
	h := startProviderWithAging(t, 60*time.Millisecond)
	service := testUserAddr("svc", "s-svc", "link-service")
	aliceTab1 := testUserAddr("u-alice", "s-alice-1", "link-alice-1")
	aliceTab2 := testUserAddr("u-alice", "s-alice-2", "link-alice-2")
	h.registerIdentitySession(t, service, "svc", "sip")
	h.registerIdentitySession(t, aliceTab1, "alice@example.com", "alice")
	h.registerIdentitySession(t, aliceTab2, "alice@example.com", "alice")

	h.in <- identityRelay(service, "svc", "alice@example.com", "m-ring-0", `{}`)
	request := h.expectARPRequest(t, "alice@example.com")
	h.answerARP(t, request, aliceTab1)
	h.recvOut(t)
	h.answerARP(t, request, aliceTab2)
	h.recvOut(t)

	// The second session renews its membership after the first one went idle
	// past the aging interval: the expired session's resolved address is
	// forgotten with it, and the still-resolved session keeps receiving
	// without a new ARP round.
	time.Sleep(90 * time.Millisecond)
	h.in <- &SignallingEvent{From: aliceTab2, MsgId: "m-ka", C2SEv: &ClientToSSEv{ChannelKeepAlive: &ClientToSSChannelKeepAlive{
		ChannelId: WellKnownChIdSIP, SubscriberId: "alice@example.com",
	}}}
	h.in <- identityRelay(service, "svc", "alice@example.com", "m-ring-1", `{}`)
	got := h.recvOut(t)
	if got.To != aliceTab2 {
		t.Fatalf("relayed To = %+v, want only the renewed session", got.To)
	}
	// Keep the resolved session alive while the next steps run.
	h.in <- &SignallingEvent{From: aliceTab2, MsgId: "m-ka-2", C2SEv: &ClientToSSEv{ChannelKeepAlive: &ClientToSSChannelKeepAlive{
		ChannelId: WellKnownChIdSIP, SubscriberId: "alice@example.com",
	}}}

	// An expired session's own keepalive is answered with SubscriberNotFound.
	h.in <- &SignallingEvent{From: aliceTab1, MsgId: "m-ka-stale", C2SEv: &ClientToSSEv{ChannelKeepAlive: &ClientToSSChannelKeepAlive{
		ChannelId: WellKnownChIdSIP, SubscriberId: "alice@example.com",
	}}}
	reply := h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Err == nil || reply.S2CEv.Err.ErrorCode != ErrorCodeSubscriberNotFound {
		t.Fatalf("stale keepalive = %+v, want SubscriberNotFound", reply)
	}

	// A session that registers again is unknown at layer 2 until it answers
	// ARP, even though the identity is already resolved for the other one.
	h.registerIdentitySession(t, aliceTab1, "alice@example.com", "alice")
	h.in <- identityRelay(service, "svc", "alice@example.com", "m-ring-2", `{}`)
	if got := h.recvOut(t); got.To != aliceTab2 {
		t.Fatalf("relayed To = %+v, want the still resolved session first", got.To)
	}
	h.answerARP(t, h.expectARPRequest(t, "alice@example.com"), aliceTab1)
	if got := h.recvOut(t); got.To != aliceTab1 {
		t.Fatalf("relayed To = %+v, want the re-registered session once it answered", got.To)
	}

	// Once every session aged out, the identity itself is gone.
	time.Sleep(90 * time.Millisecond)
	h.in <- identityRelay(service, "svc", "alice@example.com", "m-ring-3", `{}`)
	reply = h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Err == nil || reply.S2CEv.Err.ErrorCode != ErrorCodeSubscriberNotFound {
		t.Fatalf("relay to an aged-out identity = %+v, want SubscriberNotFound", reply)
	}
}

func TestOpaqueWireJSONShape(t *testing.T) {
	payload := `{"deliveryId":"d1","sipCall":{"callId":"c1","action":"dial"}}`
	data, err := json.Marshal(&SignallingEvent{
		From:  testUserAddr("u", "s", "link-u-s"),
		MsgId: "m-opaque",
		C2CEv: &ClientToClientEv{
			ChannelId: WellKnownChIdSIP, FromSubscriber: "u", ToSubscriber: "svc", Opaque: payload,
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	// On the wire opaque is a plain JSON string: the relay never sees a
	// structured payload it could be tempted to interpret.
	var wire struct {
		C2CEv map[string]any `json:"c2CEv"`
	}
	if err := json.Unmarshal(data, &wire); err != nil {
		t.Fatal(err)
	}
	if value, ok := wire.C2CEv["opaque"].(string); !ok || value != payload {
		t.Fatalf("opaque on the wire = %#v, want the payload as a plain string", wire.C2CEv["opaque"])
	}

	var parsed SignallingEvent
	if err := json.Unmarshal(data, &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.C2CEv.Opaque != payload {
		t.Fatalf("decoded opaque = %q, want %q verbatim", parsed.C2CEv.Opaque, payload)
	}
	clone := parsed.DeepCopy()
	if clone.C2CEv.Opaque != parsed.C2CEv.Opaque {
		t.Fatalf("DeepCopy opaque = %q, want %q", clone.C2CEv.Opaque, parsed.C2CEv.Opaque)
	}

	// An event without an opaque payload omits the field.
	data, err = json.Marshal(&SignallingEvent{MsgId: "m-plain", C2CEv: &ClientToClientEv{ChannelId: WellKnownChIdMain}})
	if err != nil {
		t.Fatal(err)
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		t.Fatal(err)
	}
	var c2c map[string]json.RawMessage
	if err := json.Unmarshal(fields["c2CEv"], &c2c); err != nil {
		t.Fatal(err)
	}
	if _, ok := c2c["opaque"]; ok {
		t.Fatalf("plain c2c carries an opaque field: %s", fields["c2CEv"])
	}
}
