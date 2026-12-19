package ss

import (
	"encoding/json"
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
	return &SignallingEvent{
		From:  from,
		MsgId: msgID,
		C2SEv: &ClientToSSEv{Register: &ClientToSSRegEv{
			SubscriberId: id,
			ChannelId:    WellKnownChIdSIP,
			Username:     username,
		}},
	}
}

// registerIdentitySession registers one session of an identity subscriber and
// requires a successful ack echoing the stamped id.
func (h *harness) registerIdentitySession(t *testing.T, from EPAddr, id SubscriberId, username string) {
	t.Helper()
	h.in <- identityRegisterEvent(from, id, username, MsgId("m-idreg-"+string(id)+"-"+string(from.UserSessionId)))
	ack := h.recvOut(t)
	if ack.S2CEv == nil || ack.S2CEv.Err != nil || ack.S2CEv.RegisterResult == nil {
		t.Fatalf("identity register(%q, %+v) ack: %+v", id, from, ack)
	}
	if ack.S2CEv.RegisterResult.ChannelId != WellKnownChIdSIP || ack.S2CEv.RegisterResult.SubscriberId != id {
		t.Fatalf("identity registerResult = %+v, want the sip channel and %q", ack.S2CEv.RegisterResult, id)
	}
}

func identityRelay(from EPAddr, fromID, toID SubscriberId, msgID MsgId, opaque string) *SignallingEvent {
	return &SignallingEvent{
		From:  from,
		MsgId: msgID,
		C2CEv: &ClientToClientEv{
			ChannelId:      WellKnownChIdSIP,
			FromSubscriber: fromID,
			ToSubscriber:   toID,
			Opaque:         opaque,
		},
	}
}

// expectARPRequest requires the next emitted event to be the provider's ARP
// request for id.
func (h *harness) expectARPRequest(t *testing.T, id SubscriberId) *SignallingEvent {
	t.Helper()
	request := h.recvOut(t)
	if request.Broadcast == nil || request.Broadcast.ARP == nil ||
		request.Broadcast.ARP.Operation != ARPOperationRequest || request.From != testProviderAddr {
		t.Fatalf("event = %+v, want an ARP request from the provider", request)
	}
	if request.Broadcast.ARP.ChannelId != WellKnownChIdSIP || request.Broadcast.ARP.SubscriberId != id {
		t.Fatalf("ARP request = %+v, want the sip channel and %q", request.Broadcast.ARP, id)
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
			Operation:    ARPOperationReply,
			ChannelId:    request.Broadcast.ARP.ChannelId,
			SubscriberId: request.Broadcast.ARP.SubscriberId,
			EPAddr:       &from,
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
	if !IsIdentityChannel(WellKnownChIdSIP) || IsIdentityChannel(WellKnownChIdMain) {
		t.Fatal("only the sip channel is an identity namespace")
	}
}

func TestIdentityChannelRegistersEverySessionOfOneUser(t *testing.T) {
	h := startProvider(t)
	aliceTab1 := EPAddr{UserId: "u-alice", UserSessionId: "s-alice-1"}
	aliceTab2 := EPAddr{UserId: "u-alice", UserSessionId: "s-alice-2"}
	// Two sessions of one user hold the same identity; neither evicts the
	// other, and the username is not an identity constraint.
	h.registerIdentitySession(t, aliceTab1, "alice@example.com", "alice")
	h.registerIdentitySession(t, aliceTab2, "alice@example.com", "alice")

	// Another user cannot take an identity that is already registered.
	h.in <- identityRegisterEvent(EPAddr{UserId: "u-mallory", UserSessionId: "s-mallory"}, "alice@example.com", "mallory", "m-idreg-mallory")
	ack := h.recvOut(t)
	if ack.S2CEv == nil || ack.S2CEv.Err == nil || ack.S2CEv.Err.ErrorCode != ErrorCodeSubscriberIdIsRegistered {
		t.Fatalf("foreign identity registration = %+v, want SubscriberIdIsRegistered", ack)
	}

	// An identity channel has no automatic assignment: an empty id is invalid.
	h.in <- identityRegisterEvent(EPAddr{UserId: "u-bob", UserSessionId: "s-bob"}, "", "bob", "m-idreg-empty")
	ack = h.recvOut(t)
	if ack.S2CEv == nil || ack.S2CEv.Err == nil || ack.S2CEv.Err.ErrorCode != ErrorCodeSubscriberNotFound {
		t.Fatalf("empty identity registration = %+v, want SubscriberNotFound", ack)
	}
}

func TestIdentityChannelRelayResolvesByARPAndDeliversToEverySession(t *testing.T) {
	h := startProvider(t)
	service := EPAddr{UserId: "svc", UserSessionId: "s-svc"}
	aliceTab1 := EPAddr{UserId: "u-alice", UserSessionId: "s-alice-1"}
	aliceTab2 := EPAddr{UserId: "u-alice", UserSessionId: "s-alice-2"}
	bob := EPAddr{UserId: "u-bob", UserSessionId: "s-bob"}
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
		if got.From != service || got.C2CEv == nil || got.C2CEv.FromSubscriber != "svc" ||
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
	service := EPAddr{UserId: "svc", UserSessionId: "s-svc"}
	aliceTab1 := EPAddr{UserId: "u-alice", UserSessionId: "s-alice-1"}
	aliceTab2 := EPAddr{UserId: "u-alice", UserSessionId: "s-alice-2"}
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

func TestIdentityChannelARPRepliesAreValidated(t *testing.T) {
	h := startProvider(t)
	service := EPAddr{UserId: "svc", UserSessionId: "s-svc"}
	alice := EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}
	mallory := EPAddr{UserId: "u-mallory", UserSessionId: "s-mallory"}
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
	service := EPAddr{UserId: "svc", UserSessionId: "s-svc"}
	alice := EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}
	bob := EPAddr{UserId: "u-bob", UserSessionId: "s-bob"}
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
		{"source from an unregistered session", identityRelay(EPAddr{UserId: "u-bob", UserSessionId: "s-other"}, "u-bob", "svc", "m-stranger", `{}`), ErrorCodeSubscriberNotFound},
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
	alice := EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}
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
	service := EPAddr{UserId: "svc", UserSessionId: "s-svc"}
	aliceTab1 := EPAddr{UserId: "u-alice", UserSessionId: "s-alice-1"}
	aliceTab2 := EPAddr{UserId: "u-alice", UserSessionId: "s-alice-2"}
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
		From:  EPAddr{UserId: "u", UserSessionId: "s"},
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
