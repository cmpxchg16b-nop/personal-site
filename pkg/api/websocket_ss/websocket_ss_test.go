package websocket_ss

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"personal-site/pkg/models/ss"
	pkgsession "personal-site/pkg/session"
	pkgutils "personal-site/pkg/utils"
)

// Test-only identity headers. The handler resolves identity from the
// session middleware, which is awkward to drive in-process, so the test
// server below maps these headers onto the context values the session
// middleware would produce from a JWT, keeping the dial() call sites
// unchanged.
const (
	testUserIdHeader        = "X-Test-UserId"
	testUserSessionIdHeader = "X-Test-UserSessionId"
	testUsernameHeader      = "X-Test-Username"
	testEmailHeader         = "X-Test-Email"
)

var testProviderAddr = ss.EPAddr{ServiceId: "test-provider"}

func startTestServer(t *testing.T) *httptest.Server {
	t.Helper()
	return startTestServerWithProvider(t, ss.NewSimpleOnMemorySSProvider(testProviderAddr), false)
}

func startTestServerWithProvider(t *testing.T, provider ss.SignallingServiceProvider, unknownMessageFlood bool) *httptest.Server {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	sm := pkgsession.NewOnMemorySessionManager()
	inMsg := make(chan *ss.SignallingEvent, inMsgBufferSize)
	outMsg := make(chan *ss.SignallingEvent, outMsgBufferSize)
	sw := NewSwitch(NewChannelPort(provider.EPAddr(), inMsg, outMsg))
	h := NewWebSocketSSHandler(ctx, sw, sm)
	go provider.Run(ctx, inMsg, outMsg)
	h.UnknownMessageFlood = unknownMessageFlood
	// The real session middleware builds the request-scoped session object
	// from context values, exactly as in production.
	sessionized := pkgsession.WithSessionId(h, sm)
	// Adapter: seed the request context from the test-only identity
	// headers before the session middleware runs.
	adapter := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		if v := r.Header.Get(testUserIdHeader); v != "" {
			ctx = context.WithValue(ctx, pkgutils.CtxKeySubjectId, v)
		}
		if v := r.Header.Get(testUserSessionIdHeader); v != "" {
			ctx = context.WithValue(ctx, pkgutils.CtxKeySessionId, v)
		}
		if v := r.Header.Get(testUsernameHeader); v != "" {
			ctx = context.WithValue(ctx, pkgutils.CtxKeyUsername, v)
		}
		if v := r.Header.Get(testEmailHeader); v != "" {
			ctx = context.WithValue(ctx, pkgutils.CtxKeyEmail, v)
		}
		sessionized.ServeHTTP(w, r.WithContext(ctx))
	})
	srv := httptest.NewServer(adapter)
	t.Cleanup(func() {
		srv.Close()
		cancel()
	})
	return srv
}

// injectedProvider lets a test emit provider events without requiring any
// client registration or inbound traffic. Client events are drained.
type injectedProvider struct {
	emit     chan *ss.SignallingEvent
	received chan *ss.SignallingEvent
}

func (p *injectedProvider) EPAddr() ss.EPAddr { return testProviderAddr }

func (p *injectedProvider) Run(ctx context.Context, inMsg <-chan *ss.SignallingEvent, outMsg chan<- *ss.SignallingEvent) {
	defer close(outMsg)
	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-inMsg:
			if !ok {
				return
			}
			if p.received != nil {
				p.received <- ev
			}
		case ev := <-p.emit:
			select {
			case outMsg <- ev:
			case <-ctx.Done():
				return
			}
		}
	}
}

// dialRaw opens a websocket without consuming its initial hello.
// Empty userId/sessionId omit the respective identity header.
func dialRaw(t *testing.T, srv *httptest.Server, userId, sessionId, username string) *websocket.Conn {
	t.Helper()
	header := http.Header{}
	if userId != "" {
		header.Set(testUserIdHeader, userId)
	}
	if sessionId != "" {
		header.Set(testUserSessionIdHeader, sessionId)
	}
	if username != "" {
		header.Set(testUsernameHeader, username)
	}
	url := "ws" + strings.TrimPrefix(srv.URL, "http")
	c, _, err := websocket.DefaultDialer.Dial(url, header)
	if err != nil {
		t.Fatalf("Dial(%s, %s): %v", userId, sessionId, err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

// dial opens a websocket and consumes its hello, keeping every business-event
// test below independent of the connection-local control frame.
func dial(t *testing.T, srv *httptest.Server, userId, sessionId, username string) *websocket.Conn {
	t.Helper()
	c := dialRaw(t, srv, userId, sessionId, username)
	readHello(t, c, userId, sessionId)
	return c
}

// dialWithEmail is dial for a session whose token carries an email claim —
// the identity its subscriber id in an identity namespace is derived from.
func dialWithEmail(t *testing.T, srv *httptest.Server, userId, sessionId, username, email string) *websocket.Conn {
	t.Helper()
	header := http.Header{}
	header.Set(testUserIdHeader, userId)
	header.Set(testUserSessionIdHeader, sessionId)
	header.Set(testUsernameHeader, username)
	header.Set(testEmailHeader, email)
	url := "ws" + strings.TrimPrefix(srv.URL, "http")
	c, _, err := websocket.DefaultDialer.Dial(url, header)
	if err != nil {
		t.Fatalf("Dial(%s, %s): %v", userId, sessionId, err)
	}
	t.Cleanup(func() { c.Close() })
	readHello(t, c, userId, sessionId)
	return c
}

func readHello(t *testing.T, c *websocket.Conn, userId, sessionId string) *ss.SignallingEvent {
	t.Helper()
	hello := readEvent(t, c)
	wantEndpoint := ss.EPAddr{UserId: ss.UserId(userId), UserSessionId: ss.UserSessionId(sessionId)}
	if hello.From != testProviderAddr {
		t.Fatalf("hello.From = %+v, want the SS service", hello.From)
	}
	if hello.To != wantEndpoint {
		t.Fatalf("hello.To = %+v, want %+v", hello.To, wantEndpoint)
	}
	if hello.MsgId == "" {
		t.Fatal("hello has an empty msgId")
	}
	if hello.InReplyTo != nil || hello.C2SEv != nil || hello.C2CEv != nil {
		t.Fatalf("hello carries unexpected request/relay fields: %+v", hello)
	}
	if hello.S2CEv == nil || hello.S2CEv.Endpoint == nil || *hello.S2CEv.Endpoint != wantEndpoint {
		t.Fatalf("hello endpoint = %+v, want %+v", hello.S2CEv, wantEndpoint)
	}
	return hello
}

func writeEvent(t *testing.T, c *websocket.Conn, ev *ss.SignallingEvent) {
	t.Helper()
	data, err := json.Marshal(ev)
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	if err := c.WriteMessage(websocket.TextMessage, data); err != nil {
		t.Fatalf("WriteMessage: %v", err)
	}
}

func readEvent(t *testing.T, c *websocket.Conn) *ss.SignallingEvent {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, data, err := c.ReadMessage()
	if err != nil {
		t.Fatalf("ReadMessage: %v", err)
	}
	var ev ss.SignallingEvent
	if err := json.Unmarshal(data, &ev); err != nil {
		t.Fatalf("Unmarshal(%q): %v", data, err)
	}
	return &ev
}

// resolveARP verifies that the switch floods the request to every connection
// without answering, then sends one target reply. An optional claimed address
// exercises the handler's anti-spoofing overwrite.
func resolveARP(t *testing.T, all []*websocket.Conn, target *websocket.Conn, targetAddr ss.EPAddr, claimed ...ss.EPAddr) {
	t.Helper()
	var request *ss.SignallingEvent
	for _, c := range all {
		ev := readEvent(t, c)
		if ev.Broadcast == nil || ev.Broadcast.ARP == nil ||
			ev.Broadcast.ARP.Operation != ss.ARPOperationRequest || ev.From != testProviderAddr {
			t.Fatalf("broadcast = %+v, want the provider's ARP request", ev)
		}
		if request == nil {
			request = ev
		} else if ev.MsgId != request.MsgId || *ev.Broadcast.ARP != *request.Broadcast.ARP {
			t.Fatalf("flooded ARP requests differ: %+v vs %+v", ev, request)
		}
	}
	replyAddr := targetAddr
	if len(claimed) > 0 {
		replyAddr = claimed[0]
	}
	arp := *request.Broadcast.ARP
	arp.Operation = ss.ARPOperationReply
	arp.EPAddr = &replyAddr
	inReplyTo := request.MsgId
	writeEvent(t, target, &ss.SignallingEvent{
		From:      targetAddr,
		To:        request.From,
		MsgId:     ss.MsgId("arp-reply-" + string(arp.SubscriberId)),
		InReplyTo: &inReplyTo,
		Broadcast: &ss.BroadcastEv{ARP: &arp},
	})
}

// expectNoEvent asserts nothing arrives within a short window. Note that
// a read timeout corrupts a gorilla connection, so this must be the last
// operation on c.
func expectNoEvent(t *testing.T, c *websocket.Conn) {
	t.Helper()
	c.SetReadDeadline(time.Now().Add(150 * time.Millisecond))
	if _, _, err := c.ReadMessage(); err == nil {
		t.Fatal("unexpected event")
	}
}

func registerEvent(msgId string, sub ss.SubscriberId, username string) *ss.SignallingEvent {
	return &ss.SignallingEvent{
		MsgId: ss.MsgId(msgId),
		C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
			SubscriberId: sub,
			ChannelId:    ss.WellKnownChIdMain,
			Username:     username,
		}},
	}
}

// mustRegister registers sub on c and consumes the successful ack.
func mustRegister(t *testing.T, c *websocket.Conn, sub ss.SubscriberId, username string) *ss.SignallingEvent {
	t.Helper()
	writeEvent(t, c, registerEvent("m-reg-"+string(sub), sub, username))
	ack := readEvent(t, c)
	if ack.S2CEv == nil || ack.S2CEv.Err != nil {
		t.Fatalf("Register(%q) ack: %+v", sub, ack)
	}
	return ack
}

func TestCheckOriginAllowing(t *testing.T) {
	check := CheckOriginAllowing([]string{"http://localhost:3000"})
	for _, tc := range []struct {
		name   string
		origin string
		host   string
		want   bool
	}{
		{"no Origin header", "", "localhost:8080", true},
		{"same origin", "http://localhost:8080", "localhost:8080", true},
		{"allowed cross-origin", "http://localhost:3000", "localhost:8080", true},
		{"unlisted cross-origin", "http://evil.example", "localhost:8080", false},
		{"malformed origin", "://nope", "localhost:8080", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := httptest.NewRequest(http.MethodGet, "/api/ss/ws", nil)
			r.Host = tc.host
			if tc.origin != "" {
				r.Header.Set("Origin", tc.origin)
			}
			if got := check(r); got != tc.want {
				t.Errorf("CheckOrigin(origin %q, host %q) = %v, want %v", tc.origin, tc.host, got, tc.want)
			}
		})
	}
}

func TestHelloIsFirstFrame(t *testing.T) {
	srv := startTestServer(t)
	first := dialRaw(t, srv, "u-alice", "s-alice", "alice")
	hello := readHello(t, first, "u-alice", "s-alice")

	second := dialRaw(t, srv, "u-bob", "s-bob", "bob")
	otherHello := readHello(t, second, "u-bob", "s-bob")
	if otherHello.MsgId == hello.MsgId {
		t.Fatalf("two hello events share msgId %q", hello.MsgId)
	}
}

func TestHelloMeansEagerCAMLearningCompleted(t *testing.T) {
	provider := &injectedProvider{emit: make(chan *ss.SignallingEvent)}
	srv := startTestServerWithProvider(t, provider, false)
	// dial returns only after the hello arrives. This socket sends no message
	// and never registers, so delivery proves registration-time CAM learning.
	silent := dial(t, srv, "u-silent", "s-silent", "silent")

	provider.emit <- &ss.SignallingEvent{
		From:  testProviderAddr,
		To:    ss.EPAddr{UserId: "u-silent", UserSessionId: "s-silent"},
		MsgId: "provider-to-silent",
		S2CEv: &ss.SSToClientEv{Pong: &ss.PingPongMsg{PingId: "eager-cam"}},
	}
	got := readEvent(t, silent)
	if got.MsgId != "provider-to-silent" || got.S2CEv == nil || got.S2CEv.Pong == nil || got.S2CEv.Pong.PingId != "eager-cam" {
		t.Fatalf("silent connection got %+v, want the injected provider event", got)
	}
}

func TestMissingIdentityHeadersRejected(t *testing.T) {
	srv := startTestServer(t)
	url := "ws" + strings.TrimPrefix(srv.URL, "http")

	_, resp, err := websocket.DefaultDialer.Dial(url, nil)
	if !errors.Is(err, websocket.ErrBadHandshake) {
		t.Fatalf("Dial: got %v, want ErrBadHandshake", err)
	}
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusBadRequest)
	}
}

func TestRegisterAckPopulatedFromHeaders(t *testing.T) {
	srv := startTestServer(t)
	alice := dial(t, srv, "u-alice", "s-alice", "alice")

	// The client leaves From empty; the handler populates it.
	ack := mustRegister(t, alice, "alice", "alice")

	wantTo := ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}
	if ack.To != wantTo {
		t.Fatalf("ack.To = %+v, want %+v", ack.To, wantTo)
	}
	if ack.From != testProviderAddr {
		t.Fatalf("ack.From = %+v, want %+v", ack.From, testProviderAddr)
	}
	if ack.InReplyTo == nil || *ack.InReplyTo != "m-reg-alice" {
		t.Fatalf("ack.InReplyTo = %v, want %q", ack.InReplyTo, "m-reg-alice")
	}
}

func TestRelayUnicastNoFlood(t *testing.T) {
	srv := startTestServer(t)
	alice := dial(t, srv, "u-alice", "s-alice", "alice")
	bob := dial(t, srv, "u-bob", "s-bob", "bob")
	carol := dial(t, srv, "u-carol", "s-carol", "carol")
	mustRegister(t, alice, "alice", "alice")
	mustRegister(t, bob, "bob", "bob")
	mustRegister(t, carol, "carol", "carol")

	ping := func(to ss.SubscriberId, msgId string) *ss.SignallingEvent {
		return &ss.SignallingEvent{
			MsgId: ss.MsgId(msgId),
			// Addressed to the SS, as the prototype prescribes; the
			// provider rewrites To to the resolved subscriber address.
			To: testProviderAddr,
			C2CEv: &ss.ClientToClientEv{
				FromSubscriber: "alice",
				ToSubscriber:   to,
				ChannelId:      ss.WellKnownChIdMain,
				Ping:           &ss.PingPongMsg{PingId: "p1", SequenceNumber: 1},
			},
		}
	}

	// Relay to an unregistered subscriber: the error reply is unicasted
	// back to alice only.
	writeEvent(t, alice, ping("ghost", "m-ghost"))
	reply := readEvent(t, alice)
	if reply.S2CEv == nil || reply.S2CEv.Err == nil {
		t.Fatalf("reply = %+v, want an s2CEv error", reply)
	}
	if reply.S2CEv.Err.ErrorCode != ss.ErrorCodeSubscriberNotFound {
		t.Fatalf("error code = %d, want %d", reply.S2CEv.Err.ErrorCode, ss.ErrorCodeSubscriberNotFound)
	}
	if reply.To.UserId != "u-alice" || reply.To.UserSessionId != "s-alice" {
		t.Fatalf("reply.To = %+v, want alice's address", reply.To)
	}

	// Relay to bob: delivered to bob only, with To rewritten to bob's
	// (user id, user session id) by the provider.
	writeEvent(t, alice, ping("bob", "m-ping"))
	bobAddr := ss.EPAddr{UserId: "u-bob", UserSessionId: "s-bob"}
	resolveARP(t, []*websocket.Conn{alice, bob, carol}, bob, bobAddr)
	got := readEvent(t, bob)
	if got.C2CEv == nil || got.C2CEv.Ping == nil || got.C2CEv.Ping.PingId != "p1" {
		t.Fatalf("bob got %+v, want the relayed ping", got)
	}
	if got.To.UserId != "u-bob" || got.To.UserSessionId != "s-bob" {
		t.Fatalf("relayed To = %+v, want bob's address", got.To)
	}

	// Nobody else saw either event. (Negative checks last: a read
	// timeout corrupts a gorilla connection.)
	expectNoEvent(t, alice)
	expectNoEvent(t, bob)
	expectNoEvent(t, carol)
}

// TestForgedFromOverridden checks that a client-supplied From is never
// trusted: the handler overrides it with the connection's session
// identity before the event reaches anyone.
func TestForgedFromOverridden(t *testing.T) {
	srv := startTestServer(t)
	alice := dial(t, srv, "u-alice", "s-alice", "alice")
	bob := dial(t, srv, "u-bob", "s-bob", "bob")
	mustRegister(t, alice, "alice", "alice")
	mustRegister(t, bob, "bob", "bob")

	// alice sends a ping to bob carrying a forged From.
	writeEvent(t, alice, &ss.SignallingEvent{
		From:  ss.EPAddr{UserId: "u-mallory", UserSessionId: "s-mallory"},
		To:    testProviderAddr,
		MsgId: "m-forged",
		C2CEv: &ss.ClientToClientEv{
			FromSubscriber: "alice",
			ToSubscriber:   "bob",
			ChannelId:      ss.WellKnownChIdMain,
			Ping:           &ss.PingPongMsg{PingId: "p-forged", SequenceNumber: 1},
		},
	})

	forgedAddr := ss.EPAddr{UserId: "u-mallory", UserSessionId: "s-mallory"}
	bobAddr := ss.EPAddr{UserId: "u-bob", UserSessionId: "s-bob"}
	resolveARP(t, []*websocket.Conn{alice, bob}, bob, bobAddr, forgedAddr)
	got := readEvent(t, bob)
	if got.From.UserId != "u-alice" || got.From.UserSessionId != "s-alice" {
		t.Fatalf("relayed From = %+v, want alice's session identity, not the forged one", got.From)
	}
	if got.To != bobAddr {
		t.Fatalf("relayed To = %+v, want bob's authenticated address, not forged ARP address", got.To)
	}
}

func TestRelayRejectsForeignSubscriberSource(t *testing.T) {
	srv := startTestServer(t)
	alice := dial(t, srv, "u-alice", "s-alice", "alice")
	mallory := dial(t, srv, "u-mallory", "s-mallory", "mallory")
	mustRegister(t, alice, "alice", "alice")
	mustRegister(t, mallory, "mallory", "mallory")

	// The outer From is stamped as mallory by the transport. Claiming
	// alice's main-channel subscriber as the inner source must not relay the
	// event or start an ARP resolution, even though that subscriber exists.
	writeEvent(t, mallory, &ss.SignallingEvent{
		To:    testProviderAddr,
		MsgId: "m-foreign-source",
		C2CEv: &ss.ClientToClientEv{
			ChannelId: ss.WellKnownChIdMain, FromSubscriber: "alice", ToSubscriber: "alice", Opaque: "forged",
		},
	})
	reply := readEvent(t, mallory)
	if reply.S2CEv == nil || reply.S2CEv.Err == nil || reply.S2CEv.Err.ErrorCode != ss.ErrorCodeSubscriberNotFound {
		t.Fatalf("foreign source reply = %+v, want SubscriberNotFound", reply)
	}
	if reply.From != testProviderAddr || reply.To != (ss.EPAddr{UserId: "u-mallory", UserSessionId: "s-mallory"}) {
		t.Fatalf("foreign source error envelope = %+v, want a unicast error to mallory", reply)
	}
	expectNoEvent(t, alice)
}

// TestRegisterUsernameOverriddenFromSession checks that a client-supplied
// registration username is never trusted: the handler overrides it with
// the session's username, exactly like the From fields. A forged username
// neither lands on the registration nor triggers UsernameTaken against
// the impersonated name.
func TestRegisterUsernameOverriddenFromSession(t *testing.T) {
	srv := startTestServer(t)
	alice := dial(t, srv, "u-alice", "s-alice", "alice-real")
	bob := dial(t, srv, "u-bob", "s-bob", "bob-real")

	// alice registers asking for a forged display name; bob asks for
	// alice's real one. Both registrations succeed — the wire value is
	// discarded — and the profiles carry the session usernames.
	mustRegister(t, alice, "alice", "mallory")
	mustRegister(t, bob, "bob", "alice-real")

	query := func(c *websocket.Conn, msgId string, sub ss.SubscriberId) *ss.SignallingEvent {
		t.Helper()
		writeEvent(t, c, &ss.SignallingEvent{
			MsgId: ss.MsgId(msgId),
			C2SEv: &ss.ClientToSSEv{UserProfileQuery: &ss.ClientToSSUserProfileQuery{
				SubscriberId: sub,
				ChannelId:    ss.WellKnownChIdMain,
			}},
		})
		reply := readEvent(t, c)
		if reply.S2CEv == nil || reply.S2CEv.Err != nil || reply.S2CEv.Profile == nil {
			t.Fatalf("profile reply = %+v, want a profile and no error", reply)
		}
		return reply
	}
	if p := query(bob, "m-q-alice", "alice").S2CEv.Profile; p.Username != "alice-real" {
		t.Errorf("alice's profile username = %q, want her session username %q", p.Username, "alice-real")
	}
	if p := query(alice, "m-q-bob", "bob").S2CEv.Profile; p.Username != "bob-real" {
		t.Errorf("bob's profile username = %q, want his session username %q", p.Username, "bob-real")
	}
}

func newForwardTestConn(key camKey) *WebSocketPort {
	return &WebSocketPort{
		queue:    make(chan *ss.SignallingEvent, 1),
		camKey:   key,
		identity: ss.EPAddr{UserId: key.userId, UserSessionId: key.sessionId},
	}
}

func requireForwardedEvent(t *testing.T, c *WebSocketPort, want *ss.SignallingEvent) {
	t.Helper()
	select {
	case got, ok := <-c.queue:
		if !ok || got != want {
			t.Fatalf("queued event = %+v (open %v), want %p", got, ok, want)
		}
	default:
		t.Fatal("expected a queued event")
	}
}

func requireNoForwardedEvent(t *testing.T, c *WebSocketPort) {
	t.Helper()
	select {
	case got, ok := <-c.queue:
		t.Fatalf("unexpected queued event %+v (open %v)", got, ok)
	default:
	}
}

func TestForwardKnownDeliversToAllMappedConnectionsOnly(t *testing.T) {
	key := camKey{userId: "u-alice", sessionId: "s-alice"}
	alice1 := newForwardTestConn(key)
	alice2 := newForwardTestConn(key)
	bob := newForwardTestConn(camKey{userId: "u-bob", sessionId: "s-bob"})
	sw := NewSwitch(nil)
	sw.UnknownMessageFlood = true
	sw.Attach(ss.EPAddr{UserId: key.userId, UserSessionId: key.sessionId}, alice1)
	sw.Attach(ss.EPAddr{UserId: key.userId, UserSessionId: key.sessionId}, alice2)
	sw.Attach(ss.EPAddr{UserId: "u-bob", UserSessionId: "s-bob"}, bob)
	ev := &ss.SignallingEvent{To: ss.EPAddr{UserId: key.userId, UserSessionId: key.sessionId}}

	if removed := sw.Forward(context.Background(), ev); len(removed) != 0 {
		t.Fatalf("unexpected removed ports: %v", removed)
	}
	requireForwardedEvent(t, alice1, ev)
	requireForwardedEvent(t, alice2, ev)
	requireNoForwardedEvent(t, bob)
}

func TestSwitchPortImplementations(t *testing.T) {
	ctx := context.Background()
	channel := make(chan *ss.SignallingEvent, 1)
	var channelEgress Port = NewChannelPort(testProviderAddr, channel, nil)
	if !channelEgress.Send(ctx, &ss.SignallingEvent{MsgId: "channel"}) {
		t.Fatal("channel port rejected an available send")
	}
	if got := <-channel; got.MsgId != "channel" {
		t.Fatalf("channel port delivered %+v", got)
	}

	ws := newForwardTestConn(camKey{userId: "u-alice", sessionId: "s-alice"})
	var wsEgress Port = ws
	if !wsEgress.Send(ctx, &ss.SignallingEvent{MsgId: "ws"}) {
		t.Fatal("WebSocket port rejected an available send")
	}
	if wsEgress.Send(ctx, &ss.SignallingEvent{MsgId: "overflow"}) {
		t.Fatal("WebSocket port accepted a send with a full queue")
	}
	if got := <-ws.queue; got.MsgId != "ws" {
		t.Fatalf("WebSocket port delivered %+v", got)
	}
}

func TestForwardUnknownMessageFlood(t *testing.T) {
	for _, tc := range []struct {
		name  string
		flood bool
	}{
		{name: "default drop", flood: false},
		{name: "enabled floods all current connections", flood: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			alice := newForwardTestConn(camKey{userId: "u-alice", sessionId: "s-alice"})
			bob := newForwardTestConn(camKey{userId: "u-bob", sessionId: "s-bob"})
			sw := NewSwitch(nil)
			sw.UnknownMessageFlood = tc.flood
			sw.Attach(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}, alice)
			sw.Attach(ss.EPAddr{UserId: "u-bob", UserSessionId: "s-bob"}, bob)
			ev := &ss.SignallingEvent{To: ss.EPAddr{UserId: "u-unknown", UserSessionId: "s-unknown"}}

			sw.Forward(context.Background(), ev)
			for _, c := range []*WebSocketPort{alice, bob} {
				if tc.flood {
					requireForwardedEvent(t, c, ev)
				} else {
					requireNoForwardedEvent(t, c)
				}
			}
		})
	}
}

func TestForwardAlwaysDropsIncompleteDestinations(t *testing.T) {
	for _, tc := range []struct {
		name string
		to   ss.EPAddr
	}{
		{name: "empty"},
		{name: "user only", to: ss.EPAddr{UserId: "u"}},
		{name: "session only", to: ss.EPAddr{UserSessionId: "s"}},
		{name: "service only", to: testProviderAddr},
		{name: "user and service", to: ss.EPAddr{UserId: "u", ServiceId: testProviderAddr.ServiceId}},
		{name: "session and service", to: ss.EPAddr{UserSessionId: "s", ServiceId: testProviderAddr.ServiceId}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c := newForwardTestConn(camKey{userId: "u-alice", sessionId: "s-alice"})
			sw := NewSwitch(nil)
			sw.UnknownMessageFlood = true
			sw.Attach(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}, c)
			sw.Forward(context.Background(), &ss.SignallingEvent{To: tc.to})
			requireNoForwardedEvent(t, c)
		})
	}
}

func TestForwardKnownFailureDoesNotFallbackToFlood(t *testing.T) {
	key := camKey{userId: "u-alice", sessionId: "s-alice"}
	alice := newForwardTestConn(key)
	alice.queue <- &ss.SignallingEvent{MsgId: "already-full"}
	bob := newForwardTestConn(camKey{userId: "u-bob", sessionId: "s-bob"})
	sw := NewSwitch(nil)
	sw.UnknownMessageFlood = true
	sw.Attach(ss.EPAddr{UserId: key.userId, UserSessionId: key.sessionId}, alice)
	sw.Attach(ss.EPAddr{UserId: "u-bob", UserSessionId: "s-bob"}, bob)

	removed := sw.Forward(context.Background(), &ss.SignallingEvent{To: ss.EPAddr{UserId: key.userId, UserSessionId: key.sessionId}})
	requireNoForwardedEvent(t, bob)
	if len(removed) != 1 || removed[0] != alice || sw.Attached(alice) {
		t.Fatal("slow known consumer remains in the connection set")
	}
	if _, ok := sw.table.byAddr[key]; ok {
		t.Fatal("slow known consumer remains in the CAM table")
	}
}

func TestSwitchDetachPurgesAllLearnedAddresses(t *testing.T) {
	key := camKey{userId: "u-alice", sessionId: "s-alice"}
	otherKey := camKey{userId: "u-other", sessionId: "s-other"}
	c := newForwardTestConn(key)
	sibling := newForwardTestConn(key)
	sw := NewSwitch(nil)
	sw.Attach(ss.EPAddr{UserId: key.userId, UserSessionId: key.sessionId}, c)
	sw.Learn(c, ss.EPAddr{UserId: otherKey.userId, UserSessionId: otherKey.sessionId})
	sw.Attach(ss.EPAddr{UserId: key.userId, UserSessionId: key.sessionId}, sibling)

	if !sw.Detach(c) {
		t.Fatal("dropped connection remains registered")
	}
	if _, ok := sw.table.byConn[c]; ok {
		t.Fatal("dropped connection retains reverse CAM entries")
	}
	if _, ok := sw.table.byAddr[otherKey]; ok {
		t.Fatal("address learned only by the dropped connection was not purged")
	}
	if got := sw.table.byAddr[key]; len(got) != 1 {
		t.Fatalf("shared address has %d connections, want only its sibling", len(got))
	} else if _, ok := got[sibling]; !ok {
		t.Fatal("shared address lost its surviving sibling")
	}
}

func TestSwitchConcurrentPortInput(t *testing.T) {
	const (
		portCount     = 4
		eventsPerPort = 64
	)
	providerIn := make(chan *ss.SignallingEvent, portCount*eventsPerPort)
	providerOut := make(chan *ss.SignallingEvent)
	sw := NewSwitch(NewChannelPort(testProviderAddr, providerIn, providerOut))
	var wg sync.WaitGroup
	for portIndex := range portCount {
		p := newForwardTestConn(camKey{userId: ss.UserId(fmt.Sprintf("user-%d", portIndex)), sessionId: "session"})
		sw.Attach(p.Endpoint(), p)
		wg.Add(1)
		go func() {
			defer wg.Done()
			for eventIndex := range eventsPerPort {
				ev := &ss.SignallingEvent{From: p.Endpoint(), MsgId: ss.MsgId(fmt.Sprintf("%d-%d", portIndex, eventIndex))}
				if !sw.Input(context.Background(), p, ev) {
					t.Errorf("input on port %d was rejected", portIndex)
					return
				}
			}
		}()
	}
	wg.Wait()
	for range portCount * eventsPerPort {
		select {
		case <-providerIn:
		default:
			t.Fatal("Provider channel port did not receive every concurrent input")
		}
	}
}

func TestProviderCloseDoesNotStopHandler(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	inMsg := make(chan *ss.SignallingEvent, 1)
	outMsg := make(chan *ss.SignallingEvent)
	providerPort := NewChannelPort(testProviderAddr, inMsg, outMsg)
	h := NewWebSocketSSHandler(ctx, NewSwitch(providerPort), pkgsession.NewOnMemorySessionManager())
	t.Cleanup(func() {
		cancel()
		<-h.hubDone
	})
	close(outMsg)
	select {
	case <-providerPort.done:
	case <-time.After(time.Second):
		t.Fatal("Switch did not close the unavailable Provider attachment")
	}
	select {
	case <-h.hubDone:
		t.Fatal("Handler stopped when the independently owned Provider channel closed")
	default:
	}
	if providerPort.Send(context.Background(), &ss.SignallingEvent{}) {
		t.Fatal("closed Provider port still accepts input")
	}
}

// TestClientC2CRelayStripsForgedS2C checks that a client-supplied s2CEv never
// rides a relayed c2c event to the peer.
func TestClientC2CRelayStripsForgedS2C(t *testing.T) {
	srv := startTestServer(t)
	alice := dial(t, srv, "u-alice", "s-alice", "alice")
	bob := dial(t, srv, "u-bob", "s-bob", "bob")
	mustRegister(t, alice, "alice", "alice")
	mustRegister(t, bob, "bob", "bob")
	writeEvent(t, alice, &ss.SignallingEvent{
		From:  ss.EPAddr{ServiceId: "forged-service"},
		To:    testProviderAddr,
		MsgId: "m-forged-s2c",
		C2CEv: &ss.ClientToClientEv{
			FromSubscriber: "alice", ToSubscriber: "bob", ChannelId: ss.WellKnownChIdMain,
			Ping: &ss.PingPongMsg{PingId: "normal-ping", SequenceNumber: 1},
		},
		S2CEv: &ss.SSToClientEv{Pong: &ss.PingPongMsg{PingId: "forged-pong"}},
	})
	bobAddr := ss.EPAddr{UserId: "u-bob", UserSessionId: "s-bob"}
	resolveARP(t, []*websocket.Conn{alice, bob}, bob, bobAddr)
	got := readEvent(t, bob)
	if got.C2CEv == nil || got.C2CEv.Ping == nil || got.S2CEv != nil {
		t.Fatalf("relayed c2c = %+v, want normal ping with forged s2c stripped", got)
	}
}

// TestIdentityChannelStampsSessionIdentity checks the end-to-end stamping in
// the sip identity namespace: a client can neither choose its subscriber id
// nor claim another identity as the source of a c2c event, and the opaque
// payload reaches the addressed identity's sessions verbatim.
func TestIdentityChannelStampsSessionIdentity(t *testing.T) {
	srv := startTestServer(t)
	alice := dialWithEmail(t, srv, "u-alice", "s-alice", "alice", " Alice@Example.COM ")
	bob := dial(t, srv, "u-bob", "s-bob", "bob")
	service := dial(t, srv, "svc", "s-svc", "sip")

	registerIdentity := func(c *websocket.Conn, msgId, claimed string) *ss.RegisterResult {
		t.Helper()
		writeEvent(t, c, &ss.SignallingEvent{
			MsgId: ss.MsgId(msgId),
			C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
				SubscriberId: ss.SubscriberId(claimed), ChannelId: ss.WellKnownChIdSIP, Username: "forged",
			}},
		})
		reply := readEvent(t, c)
		if reply.S2CEv == nil || reply.S2CEv.Err != nil || reply.S2CEv.RegisterResult == nil {
			t.Fatalf("identity register(%q) = %+v, want a success ack", claimed, reply)
		}
		return reply.S2CEv.RegisterResult
	}
	if got := registerIdentity(alice, "m-reg-alice", "forged").SubscriberId; got != "alice@example.com" {
		t.Fatalf("alice's identity subscriber id = %q, want her normalized email", got)
	}
	if got := registerIdentity(bob, "m-reg-bob", "alice@example.com").SubscriberId; got != "u-bob" {
		t.Fatalf("bob's identity subscriber id = %q, want his subject id", got)
	}
	if got := registerIdentity(service, "m-reg-svc", "").SubscriberId; got != "svc" {
		t.Fatalf("the service's identity subscriber id = %q, want its subject id", got)
	}

	// bob claims the service's identity as the source of an opaque event to
	// alice: the relay delivers it as bob's, with the payload untouched —
	// after ARP has resolved alice's layer-3 address to her session, and
	// only then.
	opaque := `{"deliveryId":"d1","sipCall":{"callId":"c1","state":"ringing"}}`
	writeEvent(t, bob, &ss.SignallingEvent{
		From:  ss.EPAddr{ServiceId: "forged-service"},
		MsgId: "m-forged-identity",
		C2CEv: &ss.ClientToClientEv{
			ChannelId: ss.WellKnownChIdSIP, FromSubscriber: "svc", ToSubscriber: "alice@example.com", Opaque: opaque,
		},
	})
	resolveARP(t, []*websocket.Conn{alice, bob, service}, alice, ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"})
	got := readEvent(t, alice)
	if got.From != (ss.EPAddr{UserId: "u-bob", UserSessionId: "s-bob"}) ||
		got.To != (ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}) {
		t.Fatalf("relayed envelope = %+v, want bob's session to alice's", got)
	}
	if got.C2CEv == nil || got.C2CEv.FromSubscriber != "u-bob" || got.C2CEv.ToSubscriber != "alice@example.com" ||
		got.C2CEv.Opaque != opaque {
		t.Fatalf("relayed c2c = %+v, want bob's identity as source and the opaque payload verbatim", got.C2CEv)
	}

	// A second session of alice's identity gets its own copy once it has
	// answered ARP; the first session's port receives it too, as the switch
	// delivers to every port of the resolved layer-2 address.
	aliceTab2 := dialWithEmail(t, srv, "u-alice", "s-alice-2", "alice", "alice@example.com")
	if got := registerIdentity(aliceTab2, "m-reg-alice-2", "").SubscriberId; got != "alice@example.com" {
		t.Fatalf("the second session's identity subscriber id = %q", got)
	}
	writeEvent(t, service, &ss.SignallingEvent{
		MsgId: "m-service-ring",
		C2CEv: &ss.ClientToClientEv{
			ChannelId: ss.WellKnownChIdSIP, FromSubscriber: "svc", ToSubscriber: "alice@example.com", Opaque: `{"deliveryId":"d1"}`,
		},
	})
	// The already resolved session receives the event at once; the new
	// session is unknown at layer 2, so its copy waits for its ARP reply.
	if got := readEvent(t, alice); got.C2CEv == nil || got.C2CEv.Opaque != `{"deliveryId":"d1"}` {
		t.Fatalf("relayed c2c = %+v, want the service's event for the resolved session", got)
	}
	resolveARP(t, []*websocket.Conn{alice, aliceTab2, bob, service}, aliceTab2, ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice-2"})
	if got := readEvent(t, aliceTab2); got.To != (ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice-2"}) ||
		got.C2CEv == nil || got.C2CEv.FromSubscriber != "svc" {
		t.Fatalf("relayed c2c = %+v, want the service's event for the newly resolved session", got)
	}
	expectNoEvent(t, service)
}

func TestSIPBotIdentityChannelStampsAndRelaysOpaque(t *testing.T) {
	srv := startTestServer(t)
	bot := dial(t, srv, "bot:sip", "s-bot", "sip-bot")
	service := dial(t, srv, "svc", "s-svc", "user-sip")
	register := func(c *websocket.Conn, msgID string) *ss.RegisterResult {
		t.Helper()
		writeEvent(t, c, &ss.SignallingEvent{
			MsgId: ss.MsgId(msgID),
			C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
				ChannelId: ss.WellKnownChIdSIPBot, SubscriberId: "forged", Username: "forged",
			}},
		})
		reply := readEvent(t, c)
		if reply.S2CEv == nil || reply.S2CEv.Err != nil || reply.S2CEv.RegisterResult == nil {
			t.Fatalf("sip-bot identity registration = %+v, want success", reply)
		}
		return reply.S2CEv.RegisterResult
	}
	if got := register(bot, "m-reg-sip-bot"); got.ChannelId != ss.WellKnownChIdSIPBot || got.SubscriberId != "bot:sip" {
		t.Fatalf("bot registration = %+v, want bot:sip in the sip-bot channel", got)
	}
	if got := register(service, "m-reg-user-sip-bot"); got.ChannelId != ss.WellKnownChIdSIPBot || got.SubscriberId != "svc" {
		t.Fatalf("service registration = %+v, want svc in the sip-bot channel", got)
	}

	payload := `{"protocol":"sip-bot/v1"}`
	writeEvent(t, bot, &ss.SignallingEvent{
		MsgId: "m-bot-request",
		C2CEv: &ss.ClientToClientEv{
			ChannelId: ss.WellKnownChIdSIPBot, FromSubscriber: "svc", ToSubscriber: "svc", Opaque: payload,
		},
	})
	serviceAddr := ss.EPAddr{UserId: "svc", UserSessionId: "s-svc"}
	resolveARP(t, []*websocket.Conn{bot, service}, service, serviceAddr)
	got := readEvent(t, service)
	if got.From != (ss.EPAddr{UserId: "bot:sip", UserSessionId: "s-bot"}) || got.To != serviceAddr ||
		got.C2CEv == nil || got.C2CEv.ChannelId != ss.WellKnownChIdSIPBot ||
		got.C2CEv.FromSubscriber != "bot:sip" || got.C2CEv.ToSubscriber != "svc" || got.C2CEv.Opaque != payload {
		t.Fatalf("relayed sip-bot event = %+v, want stamped bot identity and unchanged opaque payload", got)
	}
}

func TestRegisterReturnsWhenHubIsDone(t *testing.T) {
	h := &WebSocketSSHandler{
		ctx:     context.Background(),
		ingress: make(chan hubNote, 1),
		hubDone: make(chan struct{}),
	}
	close(h.hubDone)
	if h.register(newForwardTestConn(camKey{userId: "u", sessionId: "s"})) {
		t.Fatal("register succeeded after the hub stopped")
	}
}

func TestReconnectRelearnsAddress(t *testing.T) {
	srv := startTestServer(t)
	first := dial(t, srv, "u-alice", "s-alice", "alice")
	mustRegister(t, first, "alice", "alice")
	first.Close()

	// Same (user id, user session id) on a new connection: the handler
	// must re-learn the address onto the new connection. The provider
	// still knows "alice", bound to this same (user, session, channel)
	// tuple, so the re-registration is a refresh — its ack must arrive
	// here (it would otherwise be routed to the dead first connection).
	second := dial(t, srv, "u-alice", "s-alice", "alice")
	writeEvent(t, second, registerEvent("m-reg-again", "alice", "alice"))
	reply := readEvent(t, second)
	if reply.S2CEv == nil || reply.S2CEv.Err != nil {
		t.Fatalf("reply = %+v, want a success ack", reply)
	}
	if reply.InReplyTo == nil || *reply.InReplyTo != "m-reg-again" {
		t.Fatalf("reply.InReplyTo = %v, want %q", reply.InReplyTo, "m-reg-again")
	}
}
