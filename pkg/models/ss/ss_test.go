package ss

import (
	"context"
	"encoding/json"
	"fmt"
	"reflect"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"
)

// harness wires a provider to buffered in/out channels for a test.
type harness struct {
	p     *SimpleOnMemorySSProvider
	in    chan *SignallingEvent // client-side input: applies the origin TTL default
	rawIn chan *SignallingEvent // exact wire input: TTL zero remains expired
	out   chan *SignallingEvent
}

var testProviderAddr = EPAddr{ServiceId: "test-provider", LinkId: "test-provider-link"}

func testUserAddr(user, session, link string) EPAddr {
	return EPAddr{UserId: UserId(user), UserSessionId: UserSessionId(session), LinkId: LinkId(link)}
}

func startProvider(t *testing.T) *harness {
	t.Helper()
	return startProviderWithAging(t, DefaultSubscriberAging)
}

func startProviderWithAging(t *testing.T, aging time.Duration) *harness {
	t.Helper()
	h := &harness{
		p:     NewSimpleOnMemorySSProviderWithAging(testProviderAddr, aging),
		in:    make(chan *SignallingEvent, 8),
		rawIn: make(chan *SignallingEvent, 8),
		out:   make(chan *SignallingEvent, 8),
	}
	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		for {
			select {
			case ev := <-h.in:
				if ev != nil && ev.TTL == 0 {
					ev = ev.DeepCopy()
					ev.TTL = DefaultTTL
				}
				select {
				case h.rawIn <- ev:
				case <-ctx.Done():
					return
				}
			case <-ctx.Done():
				return
			}
		}
	}()
	go h.p.Run(ctx, h.rawIn, h.out)
	t.Cleanup(h.p.Shutdown)
	t.Cleanup(cancel)
	return h
}

// recvOut returns the next emitted event, failing the test on timeout.
func (h *harness) recvOut(t *testing.T) *SignallingEvent {
	t.Helper()
	select {
	case ev, ok := <-h.out:
		if !ok {
			t.Fatal("outMsg closed unexpectedly")
		}
		return ev
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for an event on outMsg")
		return nil
	}
}

// expectNoOut asserts that nothing is emitted within a short window.
func (h *harness) expectNoOut(t *testing.T) {
	t.Helper()
	select {
	case ev := <-h.out:
		t.Fatalf("unexpected event on outMsg: %+v", ev)
	case <-time.After(100 * time.Millisecond):
	}
}

// recvRelayed completes ARP when the destination has not been resolved yet,
// then returns the relayed event. Subsequent events use the learned cache.
func (h *harness) recvRelayed(t *testing.T, target EPAddr) *SignallingEvent {
	t.Helper()
	ev := h.recvOut(t)
	if ev.Broadcast == nil {
		return ev
	}
	arp := ev.Broadcast.ARP
	if arp == nil || arp.Operation != ARPOperationRequest || arp.EPAddr == nil ||
		*arp.EPAddr != testProviderAddr || ev.From != testProviderAddr || ev.To != FloodEPAddr() {
		t.Fatalf("ARP request = %+v, want a flooded request from the provider", ev)
	}
	inReplyTo := ev.MsgId
	h.in <- &SignallingEvent{
		From:      target,
		To:        ev.From,
		MsgId:     MsgId("arp-reply-" + string(arp.SubscriberId)),
		InReplyTo: &inReplyTo,
		Broadcast: &BroadcastEv{ARP: &ARPEv{
			Operation:          ARPOperationReply,
			ChannelId:          arp.SenderChannelId,
			SubscriberId:       arp.SenderSubscriberId,
			SenderChannelId:    arp.ChannelId,
			SenderSubscriberId: arp.SubscriberId,
			EPAddr:             &target,
		}},
	}
	return h.recvOut(t)
}

// mustRegister registers sub with username on the default address
// derived from sub, consuming the ack.
func (h *harness) mustRegister(t *testing.T, sub SubscriberId, username string) {
	t.Helper()
	h.mustRegisterFrom(t, testUserAddr(
		"u-"+string(sub), "s-"+string(sub), "link-"+string(sub),
	), sub, username)
}

// mustRegisterFrom registers sub with username from the given address,
// consuming the ack.
func (h *harness) mustRegisterFrom(t *testing.T, from EPAddr, sub SubscriberId, username string) {
	t.Helper()
	h.in <- registerEventFrom(from, sub, WellKnownChIdMain, username)
	if ack := h.recvOut(t); ack.S2CEv == nil || ack.S2CEv.Err != nil {
		t.Fatalf("Register(%q, %q) ack: %+v", sub, username, ack)
	}
}

func registerEvent(sub SubscriberId, ch ChannelId, username string) *SignallingEvent {
	return registerEventFrom(
		testUserAddr("u-"+string(sub), "s-"+string(sub), "link-"+string(sub)),
		sub, ch, username)
}

func registerEventFrom(from EPAddr, sub SubscriberId, ch ChannelId, username string) *SignallingEvent {
	return &SignallingEvent{
		From:  from,
		MsgId: MsgId("m-reg-" + string(sub) + "-" + string(from.UserId)),
		C2SEv: &ClientToSSEv{Register: &ClientToSSRegEv{
			SubscriberId: sub,
			ChannelId:    ch,
			Username:     username,
		}},
	}
}

func TestRegisterAck(t *testing.T) {
	h := startProvider(t)
	ev := registerEvent("alice", WellKnownChIdMain, "alice")
	h.in <- ev

	ack := h.recvOut(t)
	if ack.S2CEv == nil {
		t.Fatalf("ack carries no s2CEv: %+v", ack)
	}
	if ack.S2CEv.Err != nil {
		t.Fatalf("ack carries an error: %+v", ack.S2CEv.Err)
	}
	if ack.S2CEv.RegisterResult == nil {
		t.Fatalf("ack carries no registerResult: %+v", ack.S2CEv)
	}
	if ack.S2CEv.RegisterResult.ChannelId != WellKnownChIdMain ||
		ack.S2CEv.RegisterResult.SubscriberId != "alice" {
		t.Fatalf("ack registerResult = %+v, want alice in the main channel", ack.S2CEv.RegisterResult)
	}
	if ack.From != testProviderAddr {
		t.Fatalf("ack.From = %+v, want %+v", ack.From, testProviderAddr)
	}
	if ack.To != ev.From {
		t.Fatalf("ack.To = %+v, want %+v", ack.To, ev.From)
	}
	if ack.InReplyTo == nil || *ack.InReplyTo != ev.MsgId {
		t.Fatalf("ack.InReplyTo = %v, want %q", ack.InReplyTo, ev.MsgId)
	}
	if ack.MsgId == "" || ack.MsgId == ev.MsgId {
		t.Fatalf("ack.MsgId = %q, want a fresh, distinct id", ack.MsgId)
	}
}

// TestReregisterSameTuple checks that a subscriber id — bound to zero
// or one (user id, user session id, channel id) tuple — can be
// re-registered by the same tuple (a refresh that may update the
// username), while another tuple is rejected.
func TestReregisterSameTuple(t *testing.T) {
	h := startProvider(t)
	aliceAddr := testUserAddr("u-alice", "s-alice", "link-alice")

	h.mustRegisterFrom(t, aliceAddr, "alice", "alice")

	// Same tuple, same username: a plain refresh.
	h.mustRegisterFrom(t, aliceAddr, "alice", "alice")

	// Same tuple, new username: the profile is updated.
	h.mustRegisterFrom(t, aliceAddr, "alice", "alice2")
	h.in <- &SignallingEvent{
		From:  testUserAddr("u-q", "s-q", "link-q"),
		MsgId: "m-q-rename",
		C2SEv: &ClientToSSEv{UserProfileQuery: &ClientToSSUserProfileQuery{
			SubscriberId: "alice",
			ChannelId:    WellKnownChIdMain,
		}},
	}
	reply := h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Profile == nil || reply.S2CEv.Profile.Username != "alice2" {
		t.Fatalf("profile after rename = %+v, want username alice2", reply)
	}

	// The old username is free for someone else.
	h.mustRegisterFrom(t, testUserAddr("u-bob", "s-bob", "link-bob"), "bob", "alice")

	// But the subscriber id stays bound to alice's tuple.
	h.in <- registerEventFrom(testUserAddr("u-eve", "s-eve", "link-eve"),
		"alice", WellKnownChIdMain, "eve")
	reply = h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Err == nil ||
		reply.S2CEv.Err.ErrorCode != ErrorCodeSubscriberIdIsRegistered {
		t.Fatalf("other-tuple re-registration reply = %+v, want error code %d",
			reply, ErrorCodeSubscriberIdIsRegistered)
	}
}

// TestRegisterAutoAssignedSubscriberId checks that a registration with
// an empty subscriber id is assigned the next free id from the automatic
// assignment range, sequentially, skipping ids already taken.
func TestRegisterAutoAssignedSubscriberId(t *testing.T) {
	h := startProvider(t)

	registerAuto := func(user, username string) *RegisterResult {
		t.Helper()
		h.in <- registerEventFrom(
			testUserAddr("u-"+user, "s-"+user, "link-"+user),
			"", WellKnownChIdMain, username)
		ack := h.recvOut(t)
		if ack.S2CEv == nil || ack.S2CEv.Err != nil || ack.S2CEv.RegisterResult == nil {
			t.Fatalf("auto register(%q) ack: %+v, want a registerResult and no error", username, ack)
		}
		return ack.S2CEv.RegisterResult
	}

	// Ids are assigned sequentially from the start of the range.
	if got := registerAuto("a", "auto-a"); got.SubscriberId != "1000" || got.ChannelId != WellKnownChIdMain {
		t.Fatalf("first auto assignment = %+v, want subscriber 1000 in the main channel", got)
	}
	if got := registerAuto("b", "auto-b"); got.SubscriberId != "1001" {
		t.Fatalf("second auto assignment = %+v, want subscriber 1001", got)
	}

	// Ids already taken are skipped.
	h.mustRegister(t, "1002", "manual")
	if got := registerAuto("c", "auto-c"); got.SubscriberId != "1003" {
		t.Fatalf("auto assignment past a taken id = %+v, want subscriber 1003", got)
	}

	// The assigned id is a working registration.
	h.in <- &SignallingEvent{
		From:  testUserAddr("u-q", "s-q", "link-q"),
		MsgId: "m-q-auto",
		C2SEv: &ClientToSSEv{UserProfileQuery: &ClientToSSUserProfileQuery{
			SubscriberId: "1000",
			ChannelId:    WellKnownChIdMain,
		}},
	}
	reply := h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Profile == nil || reply.S2CEv.Profile.Username != "auto-a" {
		t.Fatalf("profile of an auto-assigned id = %+v, want username auto-a", reply)
	}
}

// TestRegisterAutoAssignedExhaustion checks that when every id of the
// automatic assignment range is taken, an empty-id registration is
// rejected with ErrorCodeNoSubscriberIdAvailable.
func TestRegisterAutoAssignedExhaustion(t *testing.T) {
	h := startProvider(t)
	for n := autoSubscriberIdRangeStart; n < autoSubscriberIdRangeEnd; n++ {
		id := SubscriberId(strconv.Itoa(n))
		h.mustRegister(t, id, string(id))
	}
	h.in <- registerEventFrom(testUserAddr("u-late", "s-late", "link-late"),
		"", WellKnownChIdMain, "late")
	reply := h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Err == nil ||
		reply.S2CEv.Err.ErrorCode != ErrorCodeNoSubscriberIdAvailable {
		t.Fatalf("exhausted range reply = %+v, want error code %d", reply, ErrorCodeNoSubscriberIdAvailable)
	}
}

func TestRegisterErrors(t *testing.T) {
	h := startProvider(t)
	h.mustRegister(t, "alice", "alice")

	for _, tc := range []struct {
		name string
		ev   *SignallingEvent
		want ErrorCode
	}{
		// A subscriber id is bound to one (user id, user session id,
		// channel id) tuple: another identity cannot take it.
		{"duplicate subscriber id", registerEventFrom(
			testUserAddr("u-eve", "s-eve", "link-eve"),
			"alice", WellKnownChIdMain, "eve"), ErrorCodeSubscriberIdIsRegistered},
		{"username taken", registerEvent("bob", WellKnownChIdMain, "alice"), ErrorCodeUsernameTaken},
		{"unknown channel", registerEvent("bob", "no-such-channel", "bob"), ErrorCodeChannelNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h.in <- tc.ev
			reply := h.recvOut(t)
			if reply.S2CEv == nil || reply.S2CEv.Err == nil {
				t.Fatalf("reply = %+v, want an s2CEv error", reply)
			}
			if reply.S2CEv.Err.ErrorCode != tc.want {
				t.Fatalf("error code = %d, want %d", reply.S2CEv.Err.ErrorCode, tc.want)
			}
			if reply.InReplyTo == nil || *reply.InReplyTo != tc.ev.MsgId {
				t.Fatalf("reply.InReplyTo = %v, want %q", reply.InReplyTo, tc.ev.MsgId)
			}
		})
	}
}

// TestRegisterSameTupleFreshId checks the incarnation semantics: a
// registration from a tuple that already holds a live registration (the
// previous incarnation of the same user session — a browser page reload
// mints a fresh subscriber id) evicts the old registration eagerly and
// takes its username over. The old id is immediately gone from listings
// and queries, so peers tear their stale peer sessions down at once;
// another tuple taking the username is still rejected.
func TestRegisterSameTupleFreshId(t *testing.T) {
	h := startProvider(t)
	addr := testUserAddr("u-alice", "s-alice", "link-alice")

	registerAuto := func(from EPAddr, msgId string) *RegisterResult {
		t.Helper()
		ev := registerEventFrom(from, "", WellKnownChIdMain, "alice")
		ev.MsgId = MsgId(msgId)
		h.in <- ev
		ack := h.recvOut(t)
		if ack.S2CEv == nil || ack.S2CEv.Err != nil || ack.S2CEv.RegisterResult == nil {
			t.Fatalf("auto register ack: %+v, want a registerResult and no error", ack)
		}
		return ack.S2CEv.RegisterResult
	}

	first := registerAuto(addr, "m-reg-1")
	if first.SubscriberId != "1000" {
		t.Fatalf("first auto assignment = %s, want 1000", first.SubscriberId)
	}

	// The reincarnation, while the first registration is still live (no
	// aging wait): a fresh id, and the old registration is evicted at
	// once — not UsernameTaken, and not left to age out while the
	// successor's own activity keeps refreshing it (touch).
	second := registerAuto(addr, "m-reg-2")
	if second.SubscriberId == first.SubscriberId {
		t.Fatalf("reincarnation id = %s, want a fresh one", second.SubscriberId)
	}

	// The old incarnation's id is gone immediately.
	h.in <- &SignallingEvent{
		From:  testUserAddr("u-q", "s-q", "link-q"),
		MsgId: "m-q-old",
		C2SEv: &ClientToSSEv{UserProfileQuery: &ClientToSSUserProfileQuery{
			SubscriberId: first.SubscriberId,
			ChannelId:    WellKnownChIdMain,
		}},
	}
	reply := h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Err == nil ||
		reply.S2CEv.Err.ErrorCode != ErrorCodeSubscriberNotFound {
		t.Fatalf("old incarnation profile reply = %+v, want error code %d",
			reply, ErrorCodeSubscriberNotFound)
	}

	// The new incarnation carries the same username (it was freed with
	// the old registration and taken over), and another tuple still
	// cannot take it.
	h.in <- &SignallingEvent{
		From:  testUserAddr("u-q", "s-q", "link-q"),
		MsgId: "m-q-new",
		C2SEv: &ClientToSSEv{UserProfileQuery: &ClientToSSUserProfileQuery{
			SubscriberId: second.SubscriberId,
			ChannelId:    WellKnownChIdMain,
		}},
	}
	profile := h.recvOut(t)
	if profile.S2CEv == nil || profile.S2CEv.Profile == nil || profile.S2CEv.Profile.Username != "alice" {
		t.Fatalf("new incarnation profile = %+v, want username alice", profile)
	}
	h.in <- registerEventFrom(testUserAddr("u-eve", "s-eve", "link-eve"),
		"eve", WellKnownChIdMain, "alice")
	reply = h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Err == nil ||
		reply.S2CEv.Err.ErrorCode != ErrorCodeUsernameTaken {
		t.Fatalf("other-tuple username reply = %+v, want error code %d",
			reply, ErrorCodeUsernameTaken)
	}

	// A same-id re-registration (a roaming reconnect, or a bot
	// re-registering its configured id) is still a refresh, not an
	// eviction of itself.
	h.mustRegisterFrom(t, addr, second.SubscriberId, "alice")
}

func TestQueryProfile(t *testing.T) {
	h := startProvider(t)
	h.mustRegister(t, "alice", "alice")

	query := func(sub SubscriberId, ch ChannelId) *SignallingEvent {
		return &SignallingEvent{
			From:  testUserAddr("u-bob", "s-bob", "link-bob-query"),
			MsgId: MsgId("m-query"),
			C2SEv: &ClientToSSEv{UserProfileQuery: &ClientToSSUserProfileQuery{
				SubscriberId: sub,
				ChannelId:    ch,
			}},
		}
	}

	h.in <- query("alice", WellKnownChIdMain)
	reply := h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Err != nil || reply.S2CEv.Profile == nil {
		t.Fatalf("reply = %+v, want a profile and no error", reply)
	}
	profile := reply.S2CEv.Profile
	if profile.SubscriberId != "alice" || profile.ChannelId != WellKnownChIdMain || profile.Username != "alice" {
		t.Fatalf("profile = %+v, want alice in the main channel", profile)
	}

	for _, tc := range []struct {
		name string
		ev   *SignallingEvent
		want ErrorCode
	}{
		{"unknown subscriber", query("nobody", WellKnownChIdMain), ErrorCodeSubscriberNotFound},
		{"unknown channel", query("alice", "no-such-channel"), ErrorCodeChannelNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h.in <- tc.ev
			reply := h.recvOut(t)
			if reply.S2CEv == nil || reply.S2CEv.Err == nil {
				t.Fatalf("reply = %+v, want an s2CEv error", reply)
			}
			if reply.S2CEv.Err.ErrorCode != tc.want {
				t.Fatalf("error code = %d, want %d", reply.S2CEv.Err.ErrorCode, tc.want)
			}
		})
	}
}

func TestQueryChannelProfile(t *testing.T) {
	h := startProvider(t)

	query := func(ch ChannelId) *SignallingEvent {
		return &SignallingEvent{
			From:  testUserAddr("u-bob", "s-bob", "link-bob-query"),
			MsgId: MsgId("m-ch-query"),
			C2SEv: &ClientToSSEv{ChannelProfileQuery: &ClientToSSChannelProfileQuery{ChannelId: ch}},
		}
	}

	h.in <- query(WellKnownChIdMain)
	reply := h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Err != nil || reply.S2CEv.ChannelProfile == nil {
		t.Fatalf("reply = %+v, want a channel profile and no error", reply)
	}
	profile := reply.S2CEv.ChannelProfile
	if profile.ChannelId != WellKnownChIdMain || profile.ChannelName != mainChannelName {
		t.Fatalf("channel profile = %+v, want the main channel", profile)
	}

	h.in <- query("no-such-channel")
	reply = h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Err == nil || reply.S2CEv.Err.ErrorCode != ErrorCodeChannelNotFound {
		t.Fatalf("unknown channel reply = %+v, want error code %d", reply, ErrorCodeChannelNotFound)
	}
}

func TestRelayPassesC2CThrough(t *testing.T) {
	h := startProvider(t)
	h.mustRegister(t, "alice", "alice")
	h.mustRegister(t, "bob", "bob")

	c2c := func() *ClientToClientEv {
		return &ClientToClientEv{FromSubscriber: "alice", ToSubscriber: "bob", ChannelId: WellKnownChIdMain}
	}
	for _, tc := range []struct {
		name string
		ev   *SignallingEvent
	}{
		{"ping", &SignallingEvent{MsgId: "m-ping", C2CEv: func() *ClientToClientEv {
			e := c2c()
			e.Ping = &PingPongMsg{PingId: "p1", SequenceNumber: 1}
			return e
		}()}},
		{"pong", &SignallingEvent{MsgId: "m-pong", C2CEv: func() *ClientToClientEv {
			e := c2c()
			e.Pong = &PingPongMsg{PingId: "p1", SequenceNumber: 1, AckSequenceNumber: 2}
			return e
		}()}},
		{"session description", &SignallingEvent{MsgId: "m-sdp", C2CEv: func() *ClientToClientEv {
			e := c2c()
			e.SessionDesc = &webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: "v=0\r\n"}
			return e
		}()}},
		{"ice candidate", &SignallingEvent{MsgId: "m-ice", C2CEv: func() *ClientToClientEv {
			e := c2c()
			sdpMid := "0"
			e.RTCICECandidate = &webrtc.ICECandidateInit{Candidate: "candidate:1 1 udp 2130706431 192.0.2.1 9 typ host", SDPMid: &sdpMid}
			return e
		}()}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.ev.From = testUserAddr("u-alice", "s-alice", "link-alice")
			before := tc.ev.DeepCopy()
			h.in <- tc.ev
			got := h.recvRelayed(t, testUserAddr("u-bob", "s-bob", "link-bob"))
			wantTo := testUserAddr("u-bob", "s-bob", "link-bob")
			want := tc.ev.DeepCopy()
			want.From = testProviderAddr
			want.To = wantTo
			want.TTL = DefaultTTL - 1
			if got == tc.ev || !reflect.DeepEqual(got, want) {
				t.Fatalf("relayed event = %+v, want an independent copy %+v", got, want)
			}
			if !reflect.DeepEqual(tc.ev, before) {
				t.Fatalf("relay mutated its input: got %+v, want %+v", tc.ev, before)
			}
		})
	}
}

func TestRelayWaitsForARPAndReusesResolution(t *testing.T) {
	h := startProvider(t)
	h.mustRegister(t, "alice", "alice")
	h.mustRegister(t, "bob", "bob")
	alice := testUserAddr("u-alice", "s-alice", "link-alice")
	bob := testUserAddr("u-bob", "s-bob", "link-bob")
	event := func(id MsgId) *SignallingEvent {
		return &SignallingEvent{From: alice, MsgId: id, C2CEv: &ClientToClientEv{
			ChannelId: WellKnownChIdMain, FromSubscriber: "alice", ToSubscriber: "bob",
			Ping: &PingPongMsg{PingId: string(id), SequenceNumber: 1},
		}}
	}
	first := event("first")
	h.in <- first
	request := h.recvOut(t)
	if request.From != testProviderAddr || request.Broadcast == nil || request.Broadcast.ARP == nil {
		t.Fatalf("first relay produced %+v, want ARP request", request)
	}
	arp := request.Broadcast.ARP
	if arp.Operation != ARPOperationRequest || arp.ChannelId != WellKnownChIdMain ||
		arp.SubscriberId != "bob" || arp.EPAddr == nil || *arp.EPAddr != testProviderAddr {
		t.Fatalf("ARP request payload = %+v", arp)
	}

	second := event("second")
	h.in <- second
	h.expectNoOut(t) // the same pending resolution coalesces requests
	inReplyTo := request.MsgId
	h.in <- &SignallingEvent{
		From: bob, To: request.From, MsgId: "bob-arp-reply", InReplyTo: &inReplyTo,
		Broadcast: &BroadcastEv{ARP: &ARPEv{
			Operation: ARPOperationReply, ChannelId: arp.SenderChannelId, SubscriberId: arp.SenderSubscriberId,
			SenderChannelId: arp.ChannelId, SenderSubscriberId: arp.SubscriberId, EPAddr: &bob,
		}},
	}
	if got := h.recvOut(t); got == first || got.MsgId != first.MsgId || got.To != bob ||
		!reflect.DeepEqual(got.C2CEv, first.C2CEv) || first.To != (EPAddr{}) {
		t.Fatalf("first pending event = %+v, want original event addressed to bob", got)
	}
	if got := h.recvOut(t); got == second || got.MsgId != second.MsgId || got.To != bob ||
		!reflect.DeepEqual(got.C2CEv, second.C2CEv) || second.To != (EPAddr{}) {
		t.Fatalf("second pending event = %+v, want original event addressed to bob", got)
	}

	third := event("third")
	h.in <- third
	if got := h.recvOut(t); got == third || got.MsgId != third.MsgId || got.To != bob ||
		!reflect.DeepEqual(got.C2CEv, third.C2CEv) || third.To != (EPAddr{}) {
		t.Fatalf("cached relay = %+v, want direct delivery without another ARP request", got)
	}
}

func TestMainChannelRoamingRequiresNewLinkResolution(t *testing.T) {
	h := startProvider(t)
	alice := testUserAddr("u-alice", "s-alice", "link-alice")
	bobOld := testUserAddr("u-bob", "s-bob", "link-bob-old")
	bobNew := testUserAddr("u-bob", "s-bob", "link-bob-new")
	h.mustRegisterFrom(t, alice, "alice", "alice")
	h.mustRegisterFrom(t, bobOld, "bob", "bob")

	relayFromAlice := func(msgID MsgId) *SignallingEvent {
		return &SignallingEvent{From: alice, MsgId: msgID, C2CEv: &ClientToClientEv{
			ChannelId: WellKnownChIdMain, FromSubscriber: "alice", ToSubscriber: "bob", Opaque: string(msgID),
		}}
	}
	h.in <- relayFromAlice("m-before-roam")
	if got := h.recvRelayed(t, bobOld); got.To != bobOld {
		t.Fatalf("initial relay destination = %+v, want bob's old link %+v", got.To, bobOld)
	}

	// The same authenticated session and subscriber may roam, but the new
	// attachment starts with no ARP resolution inherited from the old link.
	h.mustRegisterFrom(t, bobNew, "bob", "bob")
	afterRoam := relayFromAlice("m-after-roam")
	h.in <- afterRoam
	request := h.expectARPRequestOnChannel(t, WellKnownChIdMain, "bob")

	// A correlated reply from the previous complete address is stale, not a
	// resolution for the replacement registration.
	h.answerARP(t, request, bobOld)
	h.expectNoOut(t)
	h.answerARP(t, request, bobNew)
	if got := h.recvOut(t); got.To != bobNew || got.MsgId != afterRoam.MsgId {
		t.Fatalf("relay after new-link ARP = %+v, want original event on %+v", got, bobNew)
	}

	expectStaleSourceRejected := func(ev *SignallingEvent) {
		t.Helper()
		h.in <- ev
		reply := h.recvOut(t)
		if reply.S2CEv == nil || reply.S2CEv.Err == nil ||
			reply.S2CEv.Err.ErrorCode != ErrorCodeSubscriberNotFound || reply.To != bobOld {
			t.Fatalf("stale-link reply = %+v, want SubscriberNotFound returned to %+v", reply, bobOld)
		}
	}
	expectStaleSourceRejected(keepAliveEventFrom(
		bobOld, "bob", WellKnownChIdMain, "m-stale-keepalive",
	))
	expectStaleSourceRejected(&SignallingEvent{
		From: bobOld, MsgId: "m-stale-c2c", C2CEv: &ClientToClientEv{
			ChannelId: WellKnownChIdMain, FromSubscriber: "bob", ToSubscriber: "alice", Opaque: "forged",
		},
	})

	// The current link can renew normally and subsequent relays reuse only its
	// newly learned ARP entry.
	h.in <- keepAliveEventFrom(bobNew, "bob", WellKnownChIdMain, "m-new-keepalive")
	h.expectNoOut(t)
	h.in <- relayFromAlice("m-new-link-cached")
	if got := h.recvOut(t); got.To != bobNew || got.Broadcast != nil {
		t.Fatalf("cached relay after roaming = %+v, want direct delivery to %+v", got, bobNew)
	}
}

func TestMainChannelRoamingStaleActivityDoesNotRenewRegistration(t *testing.T) {
	const aging = 200 * time.Millisecond
	h := startProviderWithAging(t, aging)
	bobOld := testUserAddr("u-bob", "s-bob", "link-bob-old")
	bobNew := testUserAddr("u-bob", "s-bob", "link-bob-new")
	h.mustRegisterFrom(t, bobOld, "bob", "bob")
	h.mustRegisterFrom(t, bobNew, "bob", "bob")

	// Pings still receive their ordinary pongs, but activity on the old full
	// link must not keep the replacement registration alive. The query happens
	// more than one aging interval after roaming and less than one after the
	// last stale ping, distinguishing exact-link activity from tuple matching.
	for i := 1; i <= 3; i++ {
		time.Sleep(aging / 4)
		h.in <- &SignallingEvent{
			From: bobOld, To: testProviderAddr, MsgId: MsgId(fmt.Sprintf("m-stale-ping-%d", i)),
			C2SEv: &ClientToSSEv{Ping: &PingPongMsg{PingId: "stale", SequenceNumber: uint64(i)}},
		}
		pong := h.recvOut(t)
		if pong.S2CEv == nil || pong.S2CEv.Pong == nil || pong.To != bobOld {
			t.Fatalf("stale activity pong = %+v, want ordinary pong to old link", pong)
		}
	}
	time.Sleep(3 * aging / 4)
	h.in <- &SignallingEvent{
		From: testUserAddr("u-q", "s-q", "link-q-activity"), MsgId: "m-q-after-stale-activity",
		C2SEv: &ClientToSSEv{UserProfileQuery: &ClientToSSUserProfileQuery{
			ChannelId: WellKnownChIdMain, SubscriberId: "bob",
		}},
	}
	reply := h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Err == nil ||
		reply.S2CEv.Err.ErrorCode != ErrorCodeSubscriberNotFound {
		t.Fatalf("profile after stale-link activity = %+v, want expired replacement registration", reply)
	}
}

func TestARPWireJSONShape(t *testing.T) {
	data, err := json.Marshal(&SignallingEvent{
		From: testProviderAddr, To: FloodEPAddr(), TTL: DefaultTTL, MsgId: "arp-request",
		Broadcast: &BroadcastEv{ARP: &ARPEv{
			Operation: ARPOperationRequest, ChannelId: WellKnownChIdMain, SubscriberId: "bob", EPAddr: &testProviderAddr,
		}},
	})
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	want := `{"from":{"serviceId":"test-provider","linkId":"test-provider-link"},"to":{"serviceId":"ff:ff:ff:ff:ff:ff","linkId":"ff:ff:ff:ff:ff:ff"},"ttl":64,"msgId":"arp-request","broadcast":{"arp":{"operation":"request","channelId":"f887f5b0-7b78-4ceb-a051-f42879f9d98e","subscriberId":"bob","epAddr":{"serviceId":"test-provider","linkId":"test-provider-link"}}}}`
	if string(data) != want {
		t.Fatalf("ARP wire shape = %s, want %s", data, want)
	}
}

func TestRelayUnknownSubscriber(t *testing.T) {
	h := startProvider(t)
	h.mustRegister(t, "alice", "alice")

	for _, tc := range []struct {
		name string
		c2c  *ClientToClientEv
		want ErrorCode
	}{
		{"from not registered", &ClientToClientEv{FromSubscriber: "ghost", ToSubscriber: "alice", ChannelId: WellKnownChIdMain}, ErrorCodeSubscriberNotFound},
		{"to not registered", &ClientToClientEv{FromSubscriber: "alice", ToSubscriber: "ghost", ChannelId: WellKnownChIdMain}, ErrorCodeSubscriberNotFound},
		{"channel not found", &ClientToClientEv{FromSubscriber: "alice", ToSubscriber: "alice", ChannelId: "no-such-channel"}, ErrorCodeChannelNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			tc.c2c.Ping = &PingPongMsg{PingId: "p1", SequenceNumber: 1}
			h.in <- &SignallingEvent{From: testUserAddr("u-alice", "s-alice", "link-alice"), MsgId: "m-relay", C2CEv: tc.c2c}
			reply := h.recvOut(t)
			if reply.S2CEv == nil || reply.S2CEv.Err == nil {
				t.Fatalf("reply = %+v, want an s2CEv error", reply)
			}
			if reply.S2CEv.Err.ErrorCode != tc.want {
				t.Fatalf("error code = %d, want %d", reply.S2CEv.Err.ErrorCode, tc.want)
			}
		})
	}
}

func TestRelayRejectsSourceOutsideAuthenticatedRegistration(t *testing.T) {
	h := startProvider(t)
	alice := testUserAddr("u-alice", "s-alice", "link-alice")
	bob := testUserAddr("u-bob", "s-bob", "link-bob")
	h.mustRegisterFrom(t, alice, "alice", "alice")
	h.mustRegisterFrom(t, bob, "bob", "bob")

	relay := func(from EPAddr, msgID MsgId) *SignallingEvent {
		return &SignallingEvent{From: from, MsgId: msgID, C2CEv: &ClientToClientEv{
			ChannelId: WellKnownChIdMain, FromSubscriber: "alice", ToSubscriber: "bob", Opaque: "payload",
		}}
	}
	for _, tc := range []struct {
		name string
		from EPAddr
	}{
		{name: "another user", from: bob},
		{name: "another session of the owner", from: testUserAddr("u-alice", "s-other", "link-alice-other")},
		{name: "missing authenticated session", from: EPAddr{UserId: "u-alice", LinkId: "link-alice"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h.in <- relay(tc.from, MsgId("m-forged-"+tc.name))
			reply := h.recvOut(t)
			if reply.S2CEv == nil || reply.S2CEv.Err == nil || reply.S2CEv.Err.ErrorCode != ErrorCodeSubscriberNotFound {
				t.Fatalf("foreign source reply = %+v, want SubscriberNotFound", reply)
			}
			if reply.To != tc.from {
				t.Fatalf("error destination = %+v, want the rejected sender %+v", reply.To, tc.from)
			}
		})
	}

	// The exact authenticated registration tuple remains valid and still
	// resolves the destination exclusively through ARP.
	h.in <- relay(alice, "m-alice-valid")
	got := h.recvRelayed(t, bob)
	if got.From != testProviderAddr || got.TTL != DefaultTTL-1 || got.To != bob || got.C2CEv == nil || got.C2CEv.Opaque != "payload" {
		t.Fatalf("valid relay = %+v, want alice's opaque event delivered to bob", got)
	}
}

func TestWireJSONShape(t *testing.T) {
	data, err := json.Marshal(&SignallingEvent{
		From:  testUserAddr("u-alice", "s-1", "link-alice-1"),
		TTL:   DefaultTTL,
		MsgId: "m1",
		C2CEv: &ClientToClientEv{
			FromUserId:     "u-alice",
			FromSubscriber: "alice",
			ToSubscriber:   "bob",
			ChannelId:      WellKnownChIdMain,
			SessionDesc:    &webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: "v=0\r\n"},
		},
	})
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	want := `{"from":{"userId":"u-alice","userSessionId":"s-1","linkId":"link-alice-1"},"to":{},"ttl":64,"msgId":"m1","c2CEv":{"fromUserId":"u-alice","fromSubscriber":"alice","toSubscriber":"bob","channelId":"f887f5b0-7b78-4ceb-a051-f42879f9d98e","sessionDesc":{"type":"offer","sdp":"v=0\r\n"}}}`
	if string(data) != want {
		t.Fatalf("wire shape = %s, want %s", data, want)
	}
}

func TestListChannels(t *testing.T) {
	h := startProvider(t)

	// No registration is needed: list the channels right away. Only the
	// main channel exists, so the answer is exactly one final page
	// holding it.
	h.in <- &SignallingEvent{
		From:  testUserAddr("u-q", "s-q", "link-q"),
		MsgId: MsgId("m-list-channels"),
		C2SEv: &ClientToSSEv{ListChannels: &ClientToSSListChannels{}},
	}
	res := h.recvOut(t)
	if res.S2CEv == nil || res.S2CEv.ChannelListResult == nil {
		t.Fatalf("reply = %+v, want a channelListResult", res)
	}
	if res.S2CEv.Err != nil {
		t.Fatalf("reply carries an error: %+v", res.S2CEv.Err)
	}
	if res.InReplyTo == nil || *res.InReplyTo != "m-list-channels" {
		t.Errorf("page InReplyTo = %v, want %q", res.InReplyTo, "m-list-channels")
	}
	page := res.S2CEv.ChannelListResult
	if page.HasMore {
		t.Error("page hasMore = true, want false")
	}
	if want := []ChannelId{WellKnownChIdMain}; !slices.Equal(page.Channels, want) {
		t.Errorf("page channels = %v, want %v", page.Channels, want)
	}
}

// TestPingPongWithServer checks the c2s ping / s2c pong liveness
// exchange between a client and the SS itself: no registration is needed
// first, the pong keeps the ping id and answers ack = seq + 1, and the
// next ping's seq is the ack of the last reply.
func TestPingPongWithServer(t *testing.T) {
	h := startProvider(t)

	// Deliberately no registration: pinging the SS itself must work first.
	from := testUserAddr("u-alice", "s-alice", "link-alice")
	seq := uint64(1)
	for round := 1; round <= 3; round++ {
		ev := &SignallingEvent{
			From:  from,
			To:    testProviderAddr,
			MsgId: MsgId("m-c2s-ping-" + string(rune('0'+round))),
			C2SEv: &ClientToSSEv{Ping: &PingPongMsg{PingId: "s-ping", SequenceNumber: seq}},
		}
		h.in <- ev

		pong := h.recvOut(t)
		if pong.S2CEv == nil || pong.S2CEv.Pong == nil {
			t.Fatalf("round %d: reply = %+v, want an s2c pong", round, pong)
		}
		if got := pong.S2CEv.Pong.AckSequenceNumber; got != seq+1 {
			t.Fatalf("round %d: pong ack = %d, want %d", round, got, seq+1)
		}
		if pong.S2CEv.Pong.PingId != "s-ping" {
			t.Errorf("round %d: pong ping id = %q, want %q", round, pong.S2CEv.Pong.PingId, "s-ping")
		}
		if pong.From != testProviderAddr {
			t.Errorf("round %d: pong From = %+v, want %+v", round, pong.From, testProviderAddr)
		}
		if pong.To != from {
			t.Errorf("round %d: pong To = %+v, want %+v", round, pong.To, from)
		}
		if pong.InReplyTo == nil || *pong.InReplyTo != ev.MsgId {
			t.Errorf("round %d: pong InReplyTo = %v, want %q", round, pong.InReplyTo, ev.MsgId)
		}
		seq = pong.S2CEv.Pong.AckSequenceNumber
	}
	if seq != 4 {
		t.Errorf("seq after 3 rounds = %d, want 4", seq)
	}
}

func TestListChannelMembers(t *testing.T) {
	h := startProvider(t)

	list := func(msgId string, ch ChannelId) *SignallingEvent {
		return &SignallingEvent{
			From:  testUserAddr("u-q", "s-q", "link-q"),
			MsgId: MsgId(msgId),
			C2SEv: &ClientToSSEv{ListChannelMembers: &ClientToSSListChannelMembers{ChannelId: ch}},
		}
	}
	recvPage := func() (*SignallingEvent, *SSToClientChannelMbsListResult) {
		res := h.recvOut(t)
		if res.S2CEv == nil || res.S2CEv.ChannelMbsListResult == nil {
			t.Fatalf("reply = %+v, want a channelMbsListResult", res)
		}
		if res.S2CEv.Err != nil {
			t.Fatalf("reply carries an error: %+v", res.S2CEv.Err)
		}
		return res, res.S2CEv.ChannelMbsListResult
	}

	// An unknown channel is rejected.
	h.in <- list("m-list-unknown", "no-such-channel")
	reply := h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Err == nil || reply.S2CEv.Err.ErrorCode != ErrorCodeChannelNotFound {
		t.Fatalf("unknown channel reply = %+v, want error code %d", reply, ErrorCodeChannelNotFound)
	}

	// An empty channel yields exactly one, empty, final page.
	h.in <- list("m-list-empty", WellKnownChIdMain)
	res, page := recvPage()
	if len(page.Members) != 0 || page.HasMore {
		t.Fatalf("empty channel page = %+v, want no members and hasMore=false", page)
	}
	if page.ChannelId != WellKnownChIdMain {
		t.Errorf("page channelId = %q, want %q", page.ChannelId, WellKnownChIdMain)
	}
	if res.InReplyTo == nil || *res.InReplyTo != "m-list-empty" {
		t.Errorf("page InReplyTo = %v, want %q", res.InReplyTo, "m-list-empty")
	}

	// A member list that fits one page comes back as a single sorted page
	// of subscriber ids.
	h.mustRegister(t, "bob", "bob")
	h.mustRegister(t, "alice", "alice")
	h.in <- list("m-list-single", WellKnownChIdMain)
	_, page = recvPage()
	if page.HasMore {
		t.Error("single page: hasMore = true, want false")
	}
	if want := []SubscriberId{"alice", "bob"}; !slices.Equal(page.Members, want) {
		t.Errorf("single page members = %v, want %v", page.Members, want)
	}

	// A larger list is paged; every page is correlated to the request and
	// carries a fresh msg id.
	for i := 0; i < channelMembersPageSize+6-2; i++ { // alice & bob are already registered
		id := SubscriberId(fmt.Sprintf("sub-%03d", i))
		h.mustRegister(t, id, string(id))
	}
	h.in <- list("m-list-paged", WellKnownChIdMain)
	var got []SubscriberId
	msgIds := map[MsgId]bool{}
	pages := 0
	for {
		res, page := recvPage()
		if res.InReplyTo == nil || *res.InReplyTo != "m-list-paged" {
			t.Errorf("page InReplyTo = %v, want %q", res.InReplyTo, "m-list-paged")
		}
		if msgIds[res.MsgId] {
			t.Errorf("page msg id %q reused across pages", res.MsgId)
		}
		msgIds[res.MsgId] = true
		if len(page.Members) > channelMembersPageSize {
			t.Errorf("page carries %d members, page size is %d", len(page.Members), channelMembersPageSize)
		}
		pages++
		got = append(got, page.Members...)
		if !page.HasMore {
			break
		}
	}
	if pages != 2 {
		t.Errorf("pages = %d, want 2", pages)
	}
	if len(got) != channelMembersPageSize+6 {
		t.Errorf("total members = %d, want %d", len(got), channelMembersPageSize+6)
	}
	if !slices.IsSorted(got) {
		t.Error("members across pages are not sorted by subscriber id")
	}
	if got[0] != "alice" || got[1] != "bob" {
		t.Errorf("first members = %q, %q, want alice, bob", got[0], got[1])
	}
}

func TestSubscriberVisibility(t *testing.T) {
	h := startProvider(t)
	register := func(msgId MsgId, sub SubscriberId, visible *bool) {
		t.Helper()
		ev := registerEvent(sub, WellKnownChIdMain, string(sub))
		ev.MsgId = msgId
		ev.C2SEv.Register.Visible = visible
		h.in <- ev
		ack := h.recvOut(t)
		if ack.S2CEv == nil || ack.S2CEv.Err != nil || ack.S2CEv.RegisterResult == nil {
			t.Fatalf("register %q ack = %+v, want success", sub, ack)
		}
		wantVisible := visible == nil || *visible
		if got := ack.S2CEv.RegisterResult.Visible; got == nil || *got != wantVisible {
			t.Fatalf("register %q confirmed visible = %v, want %v", sub, got, wantVisible)
		}
	}
	listMembers := func(msgId MsgId) []SubscriberId {
		t.Helper()
		h.in <- &SignallingEvent{
			From:  testUserAddr("u-query", "s-query", "link-query"),
			MsgId: msgId,
			C2SEv: &ClientToSSEv{ListChannelMembers: &ClientToSSListChannelMembers{ChannelId: WellKnownChIdMain}},
		}
		res := h.recvOut(t)
		if res.S2CEv == nil || res.S2CEv.ChannelMbsListResult == nil || res.S2CEv.ChannelMbsListResult.HasMore {
			t.Fatalf("member list reply = %+v, want one final page", res)
		}
		return res.S2CEv.ChannelMbsListResult.Members
	}

	// Omitting visible preserves the legacy default: public/online.
	register("m-reg-visible", "alice", nil)
	invisible := false
	register("m-reg-invisible", "bob", &invisible)
	if got, want := listMembers("m-list-initial"), []SubscriberId{"alice"}; !slices.Equal(got, want) {
		t.Fatalf("initial members = %v, want %v", got, want)
	}

	// An invisible subscriber still has a directly queryable profile.
	h.in <- &SignallingEvent{
		From:  testUserAddr("u-query", "s-query", "link-query"),
		MsgId: "m-profile-invisible",
		C2SEv: &ClientToSSEv{UserProfileQuery: &ClientToSSUserProfileQuery{SubscriberId: "bob", ChannelId: WellKnownChIdMain}},
	}
	profile := h.recvOut(t)
	if profile.S2CEv == nil || profile.S2CEv.Profile == nil || profile.S2CEv.Profile.Visible {
		t.Fatalf("invisible profile = %+v, want bob with visible=false", profile)
	}

	// Visibility does not remove the registration from direct c2c routing.
	h.in <- &SignallingEvent{
		From:  testUserAddr("u-alice", "s-alice", "link-alice"),
		MsgId: "m-relay-invisible",
		C2CEv: &ClientToClientEv{
			ChannelId: WellKnownChIdMain, FromSubscriber: "alice", ToSubscriber: "bob",
			Ping: &PingPongMsg{PingId: "p-invisible", SequenceNumber: 1},
		},
	}
	relayed := h.recvRelayed(t, testUserAddr("u-bob", "s-bob", "link-bob"))
	if relayed.C2CEv == nil || relayed.C2CEv.Ping == nil || relayed.To.UserId != "u-bob" || relayed.To.UserSessionId != "s-bob" {
		t.Fatalf("relay to invisible bob = %+v, want direct delivery", relayed)
	}

	// Same-id re-registration updates visibility in both directions. Keepalive
	// in between renews activity without changing the selected visibility.
	visible := true
	register("m-reg-visible-again", "bob", &visible)
	if got, want := listMembers("m-list-visible"), []SubscriberId{"alice", "bob"}; !slices.Equal(got, want) {
		t.Fatalf("members after bob becomes visible = %v, want %v", got, want)
	}
	register("m-reg-invisible-again", "bob", &invisible)
	h.in <- keepAliveEventFrom(testUserAddr("u-bob", "s-bob", "link-bob"), "bob", WellKnownChIdMain, "m-keepalive-invisible")
	h.expectNoOut(t)
	if got, want := listMembers("m-list-invisible"), []SubscriberId{"alice"}; !slices.Equal(got, want) {
		t.Fatalf("members after bob becomes invisible = %v, want %v", got, want)
	}
	register("m-reg-default-again", "bob", nil)
	if got, want := listMembers("m-list-default"), []SubscriberId{"alice", "bob"}; !slices.Equal(got, want) {
		t.Fatalf("members after omitted visible = %v, want default visible %v", got, want)
	}
}

func TestChannelVisibilityFiltersPublicListings(t *testing.T) {
	p := NewSimpleOnMemorySSProvider(EPAddr{})
	now := time.Now()
	main := newChannelState(mainChannelName, true)
	main.subscribers["alice"] = &subscriberState{id: "alice", username: "alice", visible: true, lastActive: now}
	main.subscribers["bob"] = &subscriberState{id: "bob", username: "bob", visible: false, lastActive: now}
	hidden := newChannelState("hidden", false)
	hidden.subscribers["carol"] = &subscriberState{id: "carol", username: "carol", visible: true, lastActive: now}
	channels := map[ChannelId]*channelState{WellKnownChIdMain: main, "hidden": hidden}
	from := testUserAddr("u-query", "s-query", "link-query")
	out := make(chan *SignallingEvent, 4)

	listEv := &SignallingEvent{From: from, MsgId: "m-list-channels-visibility", C2SEv: &ClientToSSEv{ListChannels: &ClientToSSListChannels{}}}
	if !p.handleListChannels(context.Background(), channels, listEv, out) {
		t.Fatal("handleListChannels stopped the provider")
	}
	list := <-out
	if got := list.S2CEv.ChannelListResult; got == nil || got.HasMore || !slices.Equal(got.Channels, []ChannelId{WellKnownChIdMain}) {
		t.Fatalf("public channel list = %+v, want only main", list)
	}

	for _, tc := range []struct {
		name      string
		channelId ChannelId
		want      []SubscriberId
	}{
		{name: "invisible members omitted", channelId: WellKnownChIdMain, want: []SubscriberId{"alice"}},
		{name: "invisible channel has no public members", channelId: "hidden", want: []SubscriberId{}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ev := &SignallingEvent{From: from, MsgId: MsgId("m-list-" + tc.channelId), C2SEv: &ClientToSSEv{ListChannelMembers: &ClientToSSListChannelMembers{ChannelId: tc.channelId}}}
			if !p.handleListChannelMembers(context.Background(), channels, ev, out) {
				t.Fatal("handleListChannelMembers stopped the provider")
			}
			res := <-out
			page := res.S2CEv.ChannelMbsListResult
			if page == nil || page.HasMore || !slices.Equal(page.Members, tc.want) {
				t.Fatalf("public member page = %+v, want %v", page, tc.want)
			}
		})
	}

	// A known invisible channel remains directly resolvable and reports its
	// visibility; only public discovery hides it.
	profileEv := &SignallingEvent{From: from, MsgId: "m-profile-hidden-channel", C2SEv: &ClientToSSEv{ChannelProfileQuery: &ClientToSSChannelProfileQuery{ChannelId: "hidden"}}}
	if !p.handleQueryChannelProfile(context.Background(), channels, profileEv, out) {
		t.Fatal("handleQueryChannelProfile stopped the provider")
	}
	profile := <-out
	if got := profile.S2CEv.ChannelProfile; got == nil || got.ChannelName != "hidden" || got.Visible {
		t.Fatalf("hidden channel profile = %+v, want hidden with visible=false", profile)
	}
}

func keepAliveEventFrom(from EPAddr, sub SubscriberId, ch ChannelId, msgId string) *SignallingEvent {
	return &SignallingEvent{
		From:  from,
		To:    testProviderAddr,
		MsgId: MsgId(msgId),
		C2SEv: &ClientToSSEv{ChannelKeepAlive: &ClientToSSChannelKeepAlive{
			ChannelId:    ch,
			SubscriberId: sub,
		}},
	}
}

// TestChannelKeepAlive checks that a channel keepalive is answered with
// nothing on success, and rejected with the well-known error codes when
// the channel is unknown, the subscriber is not registered, or the
// caller's identity is not the registration's tuple.
func TestChannelKeepAlive(t *testing.T) {
	h := startProvider(t)
	aliceAddr := testUserAddr("u-alice", "s-alice", "link-alice")
	h.mustRegisterFrom(t, aliceAddr, "alice", "alice")

	// A successful renewal is silent: nothing is answered.
	h.in <- keepAliveEventFrom(aliceAddr, "alice", WellKnownChIdMain, "m-ka-ok")
	h.expectNoOut(t)

	for _, tc := range []struct {
		name string
		ev   *SignallingEvent
		want ErrorCode
	}{
		{"unknown channel", keepAliveEventFrom(aliceAddr, "alice", "no-such-channel", "m-ka-ch"), ErrorCodeChannelNotFound},
		{"unknown subscriber", keepAliveEventFrom(aliceAddr, "ghost", WellKnownChIdMain, "m-ka-sub"), ErrorCodeSubscriberNotFound},
		// A subscriber id is bound to its registering (user id, user
		// session id) tuple: nobody else may renew the membership.
		{"another identity", keepAliveEventFrom(
			testUserAddr("u-eve", "s-eve", "link-eve"),
			"alice", WellKnownChIdMain, "m-ka-eve"), ErrorCodeSubscriberNotFound},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h.in <- tc.ev
			reply := h.recvOut(t)
			if reply.S2CEv == nil || reply.S2CEv.Err == nil {
				t.Fatalf("reply = %+v, want an s2CEv error", reply)
			}
			if reply.S2CEv.Err.ErrorCode != tc.want {
				t.Fatalf("error code = %d, want %d", reply.S2CEv.Err.ErrorCode, tc.want)
			}
			if reply.InReplyTo == nil || *reply.InReplyTo != tc.ev.MsgId {
				t.Fatalf("reply.InReplyTo = %v, want %q", reply.InReplyTo, tc.ev.MsgId)
			}
		})
	}
}

// TestChannelKeepAliveRenewsMembership checks that channel keepalives
// extend the registration — the subscriber stays live past the aging
// interval — and that once they stop and the membership expires, a late
// keepalive is rejected and renews nothing.
func TestChannelKeepAliveRenewsMembership(t *testing.T) {
	const aging = 200 * time.Millisecond
	h := startProviderWithAging(t, aging)
	aliceAddr := testUserAddr("u-alice", "s-alice", "link-alice")
	h.mustRegisterFrom(t, aliceAddr, "alice", "alice")

	profileErr := func(msgId string) *SSToClientEv {
		t.Helper()
		// From a third party, so the query itself does not refresh alice.
		h.in <- &SignallingEvent{
			From:  testUserAddr("u-q", "s-q", "link-q"),
			MsgId: MsgId(msgId),
			C2SEv: &ClientToSSEv{UserProfileQuery: &ClientToSSUserProfileQuery{
				SubscriberId: "alice",
				ChannelId:    WellKnownChIdMain,
			}},
		}
		reply := h.recvOut(t)
		if reply.S2CEv == nil {
			t.Fatalf("query reply = %+v, want an s2CEv", reply)
		}
		return reply.S2CEv
	}

	// Keepalives every aging/4 keep the membership valid well past one
	// aging interval.
	for i := 1; i <= 5; i++ {
		time.Sleep(aging / 4)
		h.in <- keepAliveEventFrom(aliceAddr, "alice", WellKnownChIdMain,
			fmt.Sprintf("m-ka-%d", i))
	}
	h.expectNoOut(t) // renewals are silent
	if s2c := profileErr("m-q-alive"); s2c.Err != nil || s2c.Profile == nil {
		t.Fatalf("profile after keepalives: err=%+v profile=%+v, want a live registration", s2c.Err, s2c.Profile)
	}

	// Once they stop, the membership expires: a third-party query finds
	// alice gone (evicting the expired entry — expiration is lazy)...
	time.Sleep(5 * aging / 2)
	if s2c := profileErr("m-q-expired"); s2c.Err == nil || s2c.Err.ErrorCode != ErrorCodeSubscriberNotFound {
		t.Fatalf("profile after expiry = %+v, want error code %d", s2c, ErrorCodeSubscriberNotFound)
	}

	// ...and a late keepalive is rejected — the registration is gone, not
	// merely stale — and renews nothing.
	h.in <- keepAliveEventFrom(aliceAddr, "alice", WellKnownChIdMain, "m-ka-late")
	reply := h.recvOut(t)
	if reply.S2CEv == nil || reply.S2CEv.Err == nil ||
		reply.S2CEv.Err.ErrorCode != ErrorCodeSubscriberNotFound {
		t.Fatalf("late keepalive reply = %+v, want error code %d", reply, ErrorCodeSubscriberNotFound)
	}
	if s2c := profileErr("m-q-still-expired"); s2c.Err == nil || s2c.Err.ErrorCode != ErrorCodeSubscriberNotFound {
		t.Fatalf("profile after late keepalive = %+v, want error code %d", s2c, ErrorCodeSubscriberNotFound)
	}
}

func TestDefaultSubscriberAgingSupportsNetworkRoaming(t *testing.T) {
	if got, want := DefaultSubscriberAging, 30*time.Second; got != want {
		t.Fatalf("DefaultSubscriberAging = %s, want %s", got, want)
	}
}

// TestSubscriberAging checks that a registration expires when the
// subscriber is idle longer than the aging interval, that any activity —
// here c2s liveness pings — keeps it valid, and that an expired
// subscriber id and username are free again.
func TestSubscriberAging(t *testing.T) {
	const aging = 200 * time.Millisecond
	h := startProviderWithAging(t, aging)

	queryProfile := func(sub SubscriberId, msgId string) *SignallingEvent {
		// From a third party, so the query itself does not refresh sub.
		return &SignallingEvent{
			From:  testUserAddr("u-q", "s-q", "link-q"),
			MsgId: MsgId(msgId),
			C2SEv: &ClientToSSEv{UserProfileQuery: &ClientToSSUserProfileQuery{
				SubscriberId: sub,
				ChannelId:    WellKnownChIdMain,
			}},
		}
	}
	profileErr := func(sub SubscriberId, msgId string) *SSToClientEv {
		t.Helper()
		h.in <- queryProfile(sub, msgId)
		reply := h.recvOut(t)
		if reply.S2CEv == nil {
			t.Fatalf("query %q reply = %+v, want an s2CEv", sub, reply)
		}
		return reply.S2CEv
	}

	h.mustRegister(t, "bob", "bob")

	// Fresh registration: queryable.
	if s2c := profileErr("bob", "m-q-fresh"); s2c.Err != nil || s2c.Profile == nil {
		t.Fatalf("fresh profile reply: err=%+v profile=%+v", s2c.Err, s2c.Profile)
	}

	// Keepalive: liveness pings from bob's address every aging/4 keep the
	// registration valid well past one aging interval.
	for i := 1; i <= 5; i++ {
		time.Sleep(aging / 4)
		h.in <- &SignallingEvent{
			From:  testUserAddr("u-bob", "s-bob", "link-bob"),
			To:    testProviderAddr,
			MsgId: MsgId(fmt.Sprintf("m-keepalive-%d", i)),
			C2SEv: &ClientToSSEv{Ping: &PingPongMsg{PingId: "keepalive", SequenceNumber: uint64(i)}},
		}
		if pong := h.recvOut(t); pong.S2CEv == nil || pong.S2CEv.Pong == nil {
			t.Fatalf("keepalive %d: reply = %+v, want a pong", i, pong)
		}
	}
	if s2c := profileErr("bob", "m-q-alive"); s2c.Err != nil || s2c.Profile == nil {
		t.Fatalf("profile after keepalive: err=%+v profile=%+v, want a live registration", s2c.Err, s2c.Profile)
	}

	// Idle for longer than the aging interval: the registration is
	// invalid.
	time.Sleep(5 * aging / 2)
	if s2c := profileErr("bob", "m-q-expired"); s2c.Err == nil || s2c.Err.ErrorCode != ErrorCodeSubscriberNotFound {
		t.Fatalf("expired profile reply = %+v, want error code %d", s2c, ErrorCodeSubscriberNotFound)
	}

	// The expired subscriber id and username are free again.
	h.mustRegister(t, "bob", "bob")
}

func TestMalformedEventDropped(t *testing.T) {
	h := startProvider(t)
	h.in <- nil
	h.in <- &SignallingEvent{MsgId: "m-empty"}
	h.expectNoOut(t)
}

func TestShutdownStopsRun(t *testing.T) {
	p := NewSimpleOnMemorySSProvider(EPAddr{})
	in := make(chan *SignallingEvent)
	out := make(chan *SignallingEvent, 1)
	done := make(chan struct{})
	go func() {
		p.Run(context.Background(), in, out)
		close(done)
	}()

	p.Shutdown()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return after Shutdown")
	}
	if _, ok := <-out; ok {
		t.Fatal("outMsg not closed after Run returned")
	}
}

func TestClosedInMsgStopsRun(t *testing.T) {
	p := NewSimpleOnMemorySSProvider(EPAddr{})
	in := make(chan *SignallingEvent)
	out := make(chan *SignallingEvent)
	done := make(chan struct{})
	go func() {
		p.Run(context.Background(), in, out)
		close(done)
	}()

	close(in)

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("Run did not return after inMsg was closed")
	}
	if _, ok := <-out; ok {
		t.Fatal("outMsg not closed after Run returned")
	}
	p.Shutdown() // still safe and idempotent after Run returned
}
