package rtc

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	"personal-site/pkg/models/ss"
)

func readOpaqueTestEvent(t *testing.T, fromSS <-chan *ss.SignallingEvent) *ss.SignallingEvent {
	t.Helper()
	select {
	case ev := <-fromSS:
		return ev
	case <-time.After(testTimeout):
		t.Fatal("timed out waiting for raw signalling event")
		return nil
	}
}

func registerOpaqueTestRaw(t *testing.T, net *clientTestNet, toSS chan<- *ss.SignallingEvent, fromSS <-chan *ss.SignallingEvent, id ss.SubscriberId, visible bool) {
	t.Helper()
	toSS <- &ss.SignallingEvent{
		To:    net.prov.EPAddr(),
		MsgId: ss.MsgId("m-register-" + id),
		C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
			ChannelId: ss.WellKnownChIdMain, SubscriberId: id, Visible: &visible,
		}},
	}
	ack := readOpaqueTestEvent(t, fromSS)
	if ack.S2CEv == nil || ack.S2CEv.Err != nil || ack.S2CEv.RegisterResult == nil ||
		ack.S2CEv.RegisterResult.SubscriberId != id {
		t.Fatalf("raw registration %q = %+v, want success", id, ack)
	}
}

func TestHeadlessRTCClientPeerUserIDRequiresValidInboundC2C(t *testing.T) {
	net := newClientTestNet(t, ss.DefaultSubscriberAging)
	bot, _ := startTestClient(t, net, "bot", func(config *RTCClientConfiguration) {
		config.SubscriberId = "bot"
	})
	if id := waitRegistered(t, bot); id != "bot" {
		t.Fatalf("bot subscriber = %q, want bot", id)
	}
	peerToSS, peerFromSS := net.connect("peer")
	registerOpaqueTestRaw(t, net, peerToSS, peerFromSS, "peer", true)
	waitFor(t, "member listing to create the peer session", func() bool {
		return slices.Contains(bot.Peers(), "peer")
	})
	if owner := bot.PeerUserID("peer"); owner != "" {
		t.Fatalf("member-only peer owner = %q, want unknown", owner)
	}
	if owner := bot.PeerUserID("missing"); owner != "" {
		t.Fatalf("missing peer owner = %q, want unknown", owner)
	}

	received := make(chan string, 1)
	bot.HandleOpaqueFunc(func(_ context.Context, _ ss.ChannelId, _ ss.SubscriberId, payload string) {
		received <- payload
	})
	malloryToSS, malloryFromSS := net.connect("mallory")
	registerOpaqueTestRaw(t, net, malloryToSS, malloryFromSS, "mallory", false)
	malloryToSS <- &ss.SignallingEvent{
		To:    net.prov.EPAddr(),
		MsgId: "m-forged-peer-owner",
		C2CEv: &ss.ClientToClientEv{
			ChannelId: ss.WellKnownChIdMain, FromSubscriber: "peer", ToSubscriber: "bot", Opaque: "forged",
		},
	}
	reply := readOpaqueTestEvent(t, malloryFromSS)
	if reply.S2CEv == nil || reply.S2CEv.Err == nil || reply.S2CEv.Err.ErrorCode != ss.ErrorCodeSubscriberNotFound {
		t.Fatalf("foreign source reply = %+v, want SubscriberNotFound", reply)
	}
	select {
	case payload := <-received:
		t.Fatalf("foreign source reached opaque handler with %q", payload)
	default:
	}
	if owner := bot.PeerUserID("peer"); owner != "" {
		t.Fatalf("foreign source supplied peer owner %q, want unknown", owner)
	}

	peerToSS <- &ss.SignallingEvent{
		To:    net.prov.EPAddr(),
		MsgId: "m-valid-peer-owner",
		C2CEv: &ss.ClientToClientEv{
			ChannelId: ss.WellKnownChIdMain, FromSubscriber: "peer", ToSubscriber: "bot", Opaque: "valid",
		},
	}
	select {
	case payload := <-received:
		if payload != "valid" {
			t.Fatalf("opaque payload = %q, want valid", payload)
		}
	case <-time.After(testTimeout):
		t.Fatal("valid inbound c2c did not reach the opaque handler")
	}
	if owner := bot.PeerUserID("peer"); owner != "u-peer" {
		t.Fatalf("learned peer owner = %q, want u-peer", owner)
	}
}

func TestHeadlessRTCClientOpaqueRoundTripWithoutPeerSession(t *testing.T) {
	net := newClientTestNet(t, ss.DefaultSubscriberAging)
	bot, _ := startTestClient(t, net, "bot", func(config *RTCClientConfiguration) {
		config.SubscriberId = "bot"
	})
	waitRegistered(t, bot)
	rawAddr, rawToSS, rawFromSS := net.connectWithAddress("raw")
	// Invisible members are still directly addressable but never appear in the
	// client's member listing, so this test cannot accidentally create a media
	// session for the raw peer.
	registerOpaqueTestRaw(t, net, rawToSS, rawFromSS, "raw", false)

	if err := bot.SendOpaque("raw", "outbound"); err != nil {
		t.Fatalf("SendOpaque: %v", err)
	}
	for {
		ev := readOpaqueTestEvent(t, rawFromSS)
		if handleClientTestARP(net, rawToSS, ev, "raw", rawAddr) {
			continue
		}
		if ev.C2CEv == nil || ev.C2CEv.ChannelId != ss.WellKnownChIdMain ||
			ev.C2CEv.FromSubscriber != "bot" || ev.C2CEv.ToSubscriber != "raw" || ev.C2CEv.Opaque != "outbound" {
			t.Fatalf("raw received %+v, want bot's opaque event", ev)
		}
		if ev.C2CEv.Call != nil || ev.C2CEv.SessionDesc != nil || ev.C2CEv.RTCICECandidate != nil {
			t.Fatalf("opaque send acquired call/SDP/ICE fields: %+v", ev.C2CEv)
		}
		break
	}

	handlerResult := make(chan error, 1)
	bot.HandleOpaqueFunc(func(ctx context.Context, channelID ss.ChannelId, peer ss.SubscriberId, payload string) {
		if ctx.Err() != nil {
			handlerResult <- fmt.Errorf("handler context already ended: %w", ctx.Err())
			return
		}
		if channelID != ss.WellKnownChIdMain || peer != "raw" || payload != "inbound" {
			handlerResult <- fmt.Errorf("handler arguments = (%q, %q, %q)", channelID, peer, payload)
			return
		}
		// Application callbacks run outside the hub: a synchronous response must
		// not deadlock, and it must use the same sessionless Provider/ARP path.
		handlerResult <- bot.SendOpaque(peer, "reply:"+payload)
	})
	rawToSS <- &ss.SignallingEvent{
		To:    net.prov.EPAddr(),
		MsgId: "m-raw-inbound",
		C2CEv: &ss.ClientToClientEv{
			ChannelId: ss.WellKnownChIdMain, FromSubscriber: "raw", ToSubscriber: "bot", Opaque: "inbound",
		},
	}
	for {
		ev := readOpaqueTestEvent(t, rawFromSS)
		if handleClientTestARP(net, rawToSS, ev, "raw", rawAddr) {
			continue
		}
		if ev.C2CEv == nil || ev.C2CEv.FromSubscriber != "bot" || ev.C2CEv.ToSubscriber != "raw" ||
			ev.C2CEv.Opaque != "reply:inbound" {
			t.Fatalf("raw received %+v, want the handler's synchronous opaque reply", ev)
		}
		break
	}
	select {
	case err := <-handlerResult:
		if err != nil {
			t.Fatalf("opaque handler: %v", err)
		}
	case <-time.After(testTimeout):
		t.Fatal("opaque handler did not finish")
	}
	if slices.Contains(bot.Peers(), "raw") {
		t.Fatal("opaque traffic created a peer media session")
	}
	if owner := bot.PeerUserID("raw"); owner != "" {
		t.Fatalf("sessionless opaque peer owner = %q, want unknown/no session", owner)
	}
}

func TestHeadlessRTCClientOpaqueFilteringAndNegotiationRouting(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	received := make(chan string, 2)
	client := &HeadlessRTCClient{
		channelId: ss.WellKnownChIdMain,
		logger:    testLogger(t),
		opaqueHandler: func(_ context.Context, _ ss.ChannelId, _ ss.SubscriberId, payload string) {
			received <- payload
		},
	}
	sess := &peerSession{peer: "peer", in: make(chan *ss.SignallingEvent, 1)}
	run := &clientRun{
		ctx:      ctx,
		self:     "self",
		sessions: map[ss.SubscriberId]*peerSession{"peer": sess},
	}
	event := func() *ss.SignallingEvent {
		return &ss.SignallingEvent{
			From: ss.EPAddr{UserId: "u-peer", UserSessionId: "s-peer", LinkId: "peer-link"},
			TTL:  ss.DefaultTTL,
			C2CEv: &ss.ClientToClientEv{
				ChannelId: ss.WellKnownChIdMain, FromUserId: "u-peer", FromSubscriber: "peer", ToSubscriber: "self", Opaque: "payload",
			},
		}
	}
	for _, mutate := range []func(*ss.SignallingEvent){
		func(ev *ss.SignallingEvent) { ev.C2CEv.ChannelId = "other" },
		func(ev *ss.SignallingEvent) { ev.C2CEv.ToSubscriber = "other" },
		func(ev *ss.SignallingEvent) { ev.C2CEv.FromSubscriber = "self" },
	} {
		ev := event()
		mutate(ev)
		if err := client.handleInbound(run, ev); err != nil {
			t.Fatalf("filtered handleInbound: %v", err)
		}
	}
	select {
	case payload := <-received:
		t.Fatalf("filtered opaque reached handler with %q", payload)
	default:
	}

	if err := client.handleInbound(run, event()); err != nil {
		t.Fatalf("opaque handleInbound: %v", err)
	}
	select {
	case payload := <-received:
		if payload != "payload" {
			t.Fatalf("opaque payload = %q", payload)
		}
	case <-time.After(testTimeout):
		t.Fatal("opaque handler was not invoked")
	}
	if sess.owner != "u-peer" {
		t.Fatalf("session owner = %q, want u-peer", sess.owner)
	}
	select {
	case ev := <-sess.in:
		t.Fatalf("opaque-only event entered negotiation: %+v", ev)
	default:
	}

	// An event carrying negotiation data keeps the original SDP path even if an
	// application also attaches an opaque payload; the two handlers are
	// independent rather than a new priority-based replacement.
	withSDP := event()
	withSDP.C2CEv.Opaque = "with-sdp"
	withSDP.C2CEv.SessionDesc = &webrtc.SessionDescription{Type: webrtc.SDPTypeOffer, SDP: "v=0\r\n"}
	if err := client.handleInbound(run, withSDP); err != nil {
		t.Fatalf("SDP+opaque handleInbound: %v", err)
	}
	select {
	case got := <-sess.in:
		if got != withSDP {
			t.Fatalf("negotiation input = %p, want original event %p", got, withSDP)
		}
	case <-time.After(testTimeout):
		t.Fatal("SDP event did not remain on the negotiation path")
	}
	select {
	case payload := <-received:
		if payload != "with-sdp" {
			t.Fatalf("SDP+opaque callback payload = %q", payload)
		}
	case <-time.After(testTimeout):
		t.Fatal("SDP+opaque callback was not invoked")
	}
}

func TestHeadlessRTCClientOpaqueAPIMisuse(t *testing.T) {
	client, err := NewHeadlessRTCClient(PerfectNegotiatorFactory, RTCClientConfiguration{})
	if err != nil {
		t.Fatalf("NewHeadlessRTCClient: %v", err)
	}
	if err := client.SendOpaque("peer", "payload"); !errors.Is(err, ErrNoSignallingConnection) {
		t.Fatalf("SendOpaque without Run = %v, want ErrNoSignallingConnection", err)
	}
	if owner := client.PeerUserID("peer"); owner != "" {
		t.Fatalf("owner without Run = %q, want unknown", owner)
	}
	noop := func(context.Context, ss.ChannelId, ss.SubscriberId, string) {}
	assertPanics(t, "a nil opaque handler", func() { client.HandleOpaqueFunc(nil) })
	client.HandleOpaqueFunc(noop)
	assertPanics(t, "a duplicate opaque handler", func() { client.HandleOpaqueFunc(noop) })
}
