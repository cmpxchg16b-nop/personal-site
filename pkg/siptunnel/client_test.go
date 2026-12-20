package siptunnel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"personal-site/pkg/api/websocket_ss"
	"personal-site/pkg/models/ss"
	"personal-site/pkg/rtc"
)

// fakeSS is an in-process stand-in for the main process's signalling plane:
// the real SimpleOnMemorySSProvider behind the real WebSocketPort input
// normalization, with provider output routed to clients by layer-2 address.
// Everything the main process does to a tunnel event — identity stamping,
// registration, relay — is therefore the production code.
type fakeSS struct {
	provider *ss.SimpleOnMemorySSProvider
	in       chan *ss.SignallingEvent
	out      chan *ss.SignallingEvent
	cancel   context.CancelFunc

	mu      sync.Mutex
	seq     atomic.Int64
	clients map[*fakeConn]struct{}
}

func newFakeSS(t *testing.T, aging time.Duration) *fakeSS {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	f := &fakeSS{
		provider: ss.NewSimpleOnMemorySSProviderWithAging(ss.EPAddr{ServiceId: "test-provider", LinkId: "provider-link"}, aging),
		in:       make(chan *ss.SignallingEvent, 256),
		out:      make(chan *ss.SignallingEvent, 256),
		cancel:   cancel,
		clients:  make(map[*fakeConn]struct{}),
	}
	go f.provider.Run(ctx, f.in, f.out)
	go f.route(ctx)
	t.Cleanup(func() {
		cancel()
		f.provider.Shutdown()
	})
	return f
}

func (f *fakeSS) route(ctx context.Context) {
	for {
		select {
		case <-ctx.Done():
			return
		case ev, ok := <-f.out:
			if !ok {
				return
			}
			f.mu.Lock()
			for c := range f.clients {
				if ev.To.IsFlood() {
					// The switch floods ARP requests to every port; a terminal
					// answers only for the layer-3 address it holds (the
					// transport stamps its layer-2 address), and the fake keeps
					// the request itself out of the terminals' queues.
					if c.terminal {
						c.answerARPIfMine(ctx, ev)
					} else {
						c.deliver(ctx, ev)
					}
					continue
				}
				if c.accepts(ev) {
					c.deliver(ctx, ev)
				}
			}
			f.mu.Unlock()
		}
	}
}

func (c *fakeConn) deliver(ctx context.Context, ev *ss.SignallingEvent) {
	select {
	case c.out <- ev.DeepCopy():
	case <-ctx.Done():
	}
}

func (c *fakeConn) answerARPIfMine(ctx context.Context, ev *ss.SignallingEvent) {
	arp := ev.Broadcast.ARP
	if arp.Operation != ss.ARPOperationRequest || arp.ChannelId != ss.WellKnownChIdSIP || arp.SubscriberId != c.identitySubscriber {
		return
	}
	inReplyTo := ev.MsgId
	reply := c.port.Normalize(&ss.SignallingEvent{
		To: ev.From, TTL: ss.DefaultTTL, MsgId: ss.MsgId(c.newMsgID()), InReplyTo: &inReplyTo,
		Broadcast: &ss.BroadcastEv{ARP: &ss.ARPEv{
			Operation: ss.ARPOperationReply, ChannelId: arp.SenderChannelId, SubscriberId: arp.SenderSubscriberId,
			SenderChannelId: arp.ChannelId, SenderSubscriberId: arp.SubscriberId,
		}},
	})
	go func() {
		select {
		case c.ss.in <- reply:
		case <-ctx.Done():
		}
	}()
}

// fakeConn is one client connection of the fake signalling plane. Its Run
// method is an rtc.SignallingTransport: it writes the endpoint hello, feeds
// normalized client events to the provider, and forwards addressed provider
// events to the client.
type fakeConn struct {
	ss                 *fakeSS
	identity           ss.EPAddr
	identitySubscriber ss.SubscriberId
	// terminal marks a browser-like connection: it answers ARP for its own
	// layer-3 address itself. The service's connection forwards broadcasts
	// to the Client, which answers them.
	terminal bool
	port     *websocket_ss.WebSocketPort
	out      chan *ss.SignallingEvent
}

func (f *fakeSS) connect(identity ss.EPAddr, username string, identitySubscriber ss.SubscriberId) *fakeConn {
	return f.connectAs(identity, username, identitySubscriber, true)
}

func (f *fakeSS) connectAs(identity ss.EPAddr, username string, identitySubscriber ss.SubscriberId, terminal bool) *fakeConn {
	if identity.LinkId == "" {
		identity.LinkId = ss.NewLinkId()
	}
	c := &fakeConn{
		ss:                 f,
		identity:           identity,
		identitySubscriber: identitySubscriber,
		terminal:           terminal,
		port:               websocket_ss.NewWebSocketPort(nil, identity, username, identitySubscriber, 0),
		out:                make(chan *ss.SignallingEvent, 256),
	}
	f.mu.Lock()
	f.clients[c] = struct{}{}
	f.mu.Unlock()
	return c
}

func (c *fakeConn) accepts(ev *ss.SignallingEvent) bool {
	if ev.Broadcast != nil {
		return true
	}
	return ev.To == c.identity
}

func (c *fakeConn) Run(ctx context.Context, ssEvIn <-chan *ss.SignallingEvent, ssEvOut chan<- *ss.SignallingEvent) error {
	endpoint := c.identity
	hello := &ss.SignallingEvent{
		From: c.ss.provider.EPAddr(), To: endpoint, TTL: ss.DefaultTTL, MsgId: ss.MsgId("hello-" + string(endpoint.UserSessionId)),
		S2CEv: &ss.SSToClientEv{Endpoint: &endpoint},
	}
	select {
	case ssEvOut <- hello:
	case <-ctx.Done():
		return ctx.Err()
	}
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case ev, ok := <-ssEvIn:
				if !ok {
					return
				}
				normalized := c.port.Normalize(ev)
				if normalized.TTL == 0 {
					normalized.TTL = ss.DefaultTTL
				}
				if (normalized.C2SEv != nil || normalized.C2CEv != nil) && normalized.To == (ss.EPAddr{}) {
					normalized.To = c.ss.provider.EPAddr()
				}
				select {
				case c.ss.in <- normalized:
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case ev := <-c.out:
			select {
			case ssEvOut <- ev:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
	}
}

func (c *fakeConn) newMsgID() string {
	return fmt.Sprintf("arp-%s-%d", c.identity.UserSessionId, c.ss.seq.Add(1))
}

func (c *fakeConn) send(t *testing.T, ev *ss.SignallingEvent) {
	t.Helper()
	normalized := c.port.Normalize(ev)
	if normalized.TTL == 0 {
		normalized.TTL = ss.DefaultTTL
	}
	if (normalized.C2SEv != nil || normalized.C2CEv != nil) && normalized.To.IsZero() {
		normalized.To = c.ss.provider.EPAddr()
	}
	select {
	case c.ss.in <- normalized:
	case <-time.After(2 * time.Second):
		t.Fatal("timed out sending to the fake signalling plane")
	}
}

func (c *fakeConn) next(t *testing.T) *ss.SignallingEvent {
	t.Helper()
	select {
	case ev := <-c.out:
		return ev
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for a signalling event")
		return nil
	}
}

// nextEnvelope returns the next relayed sip-channel c2c event and its
// decoded opaque envelope, skipping the ARP traffic the relay broadcasts.
func (c *fakeConn) nextEnvelope(t *testing.T) (*ss.SignallingEvent, Envelope) {
	t.Helper()
	var ev *ss.SignallingEvent
	for {
		ev = c.next(t)
		if ev.C2CEv != nil && ev.C2CEv.ChannelId == ss.WellKnownChIdSIP {
			break
		}
		if ev.Broadcast == nil {
			t.Fatalf("event = %+v, want a sip-channel c2c", ev)
		}
	}
	var env Envelope
	if err := json.Unmarshal([]byte(ev.C2CEv.Opaque), &env); err != nil {
		t.Fatalf("opaque %q is not a tunnel envelope: %v", ev.C2CEv.Opaque, err)
	}
	return ev, env
}

// waitEnvelope reads envelopes until one satisfies pred.
func (c *fakeConn) waitEnvelope(t *testing.T, what string, pred func(Envelope) bool) Envelope {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			t.Fatalf("timed out waiting for %s", what)
		}
		select {
		case ev := <-c.out:
			if ev.C2CEv == nil || ev.C2CEv.ChannelId != ss.WellKnownChIdSIP {
				continue
			}
			var env Envelope
			if err := json.Unmarshal([]byte(ev.C2CEv.Opaque), &env); err != nil {
				t.Fatalf("opaque %q is not a tunnel envelope: %v", ev.C2CEv.Opaque, err)
			}
			if pred(env) {
				return env
			}
		case <-time.After(remaining):
			t.Fatalf("timed out waiting for %s", what)
		}
	}
}

// registerInSipChannel registers the connection in the sip channel with an
// empty subscriber id and returns the identity the transport stamped.
func (c *fakeConn) registerInSipChannel(t *testing.T) ss.SubscriberId {
	t.Helper()
	c.send(t, &ss.SignallingEvent{MsgId: "m-reg", C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
		ChannelId: ss.WellKnownChIdSIP,
	}}})
	reply := c.next(t)
	if reply.S2CEv == nil || reply.S2CEv.Err != nil || reply.S2CEv.RegisterResult == nil {
		t.Fatalf("sip channel registration = %+v, want a success ack", reply)
	}
	return reply.S2CEv.RegisterResult.SubscriberId
}

// tunnelEvent wraps an envelope into the c2c event a browser sends to the
// service. The claimed source is deliberately forged: the transport must
// stamp the real identity.
func tunnelEvent(claimedFrom string, env Envelope) *ss.SignallingEvent {
	data, err := json.Marshal(env)
	if err != nil {
		panic(err)
	}
	return &ss.SignallingEvent{
		From:  ss.EPAddr{UserId: "forged-user", UserSessionId: "forged-session"},
		MsgId: ss.MsgId("m-" + env.DeliveryID),
		C2CEv: &ss.ClientToClientEv{
			ChannelId:      ss.WellKnownChIdSIP,
			FromSubscriber: ss.SubscriberId(claimedFrom),
			ToSubscriber:   ServiceSubscriberID,
			Opaque:         string(data),
		},
	}
}

// waitRegistered polls the service's profile until it is a registered
// subscriber of the sip channel.
func (f *fakeSS) waitRegistered(t *testing.T, probe *fakeConn, id ss.SubscriberId) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		probe.send(t, &ss.SignallingEvent{MsgId: "m-query", C2SEv: &ss.ClientToSSEv{UserProfileQuery: &ss.ClientToSSUserProfileQuery{
			ChannelId: ss.WellKnownChIdSIP, SubscriberId: id,
		}}})
		select {
		case reply := <-probe.out:
			if reply.S2CEv != nil && reply.S2CEv.Profile != nil {
				return
			}
		case <-time.After(20 * time.Millisecond):
		}
	}
	t.Fatalf("%q never registered in the sip channel", id)
}

type recordedEvent struct {
	userID     ss.UserId
	deliveryID string
	call       *SIPCallEvent
	message    *SIPMessageEvent
}

type recordingHandler struct {
	mu           sync.Mutex
	events       []recordedEvent
	disconnected []string
	credential   func(ss.UserId, *CredentialRequest) *CredentialResponse
}

func newRecordingHandler() *recordingHandler {
	return &recordingHandler{
		credential: func(ss.UserId, *CredentialRequest) *CredentialResponse {
			return &CredentialResponse{Status: 200, Credentials: []Credential{}}
		},
	}
}

func (h *recordingHandler) HandleSIP(userID ss.UserId, deliveryID string, call *SIPCallEvent, message *SIPMessageEvent) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.events = append(h.events, recordedEvent{userID: userID, deliveryID: deliveryID, call: call, message: message})
}

func (h *recordingHandler) SIPDisconnected(deliveryID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.disconnected = append(h.disconnected, deliveryID)
}

func (h *recordingHandler) HandleCredentials(userID ss.UserId, request *CredentialRequest) *CredentialResponse {
	h.mu.Lock()
	credential := h.credential
	h.mu.Unlock()
	return credential(userID, request)
}

func (h *recordingHandler) waitEvent(t *testing.T, what string, pred func(recordedEvent) bool) recordedEvent {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		h.mu.Lock()
		for _, ev := range h.events {
			if pred(ev) {
				h.mu.Unlock()
				return ev
			}
		}
		h.mu.Unlock()
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %s", what)
	return recordedEvent{}
}

func (h *recordingHandler) waitDisconnect(t *testing.T, deliveryID string) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		h.mu.Lock()
		for _, id := range h.disconnected {
			if id == deliveryID {
				h.mu.Unlock()
				return
			}
		}
		h.mu.Unlock()
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for delivery %q to end", deliveryID)
}

func (h *recordingHandler) disconnectCount() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.disconnected)
}

func testConfig(transport rtc.SignallingTransport) Config {
	return Config{
		Transport:         transport,
		Logger:            slog.New(slog.DiscardHandler),
		KeepAliveInterval: time.Second,
		ReplyTimeout:      time.Second,
		PingInterval:      time.Hour,
		PongTimeout:       time.Hour,
	}
}

func serviceIdentity() ss.EPAddr {
	return ss.EPAddr{UserId: "svc-user", UserSessionId: "svc-session", LinkId: "svc-link"}
}

func newProbe(f *fakeSS) *fakeConn {
	return f.connect(ss.EPAddr{UserId: "probe", UserSessionId: "probe-session"}, "probe", "probe@example.com")
}

// startClient connects a Client to the fake plane and waits for its
// registration.
func startClient(t *testing.T, f *fakeSS, handler Handler, cfg Config) (*Client, *fakeConn) {
	t.Helper()
	serviceConn := f.connectAs(serviceIdentity(), "sip", ServiceSubscriberID, false)
	cfg.Transport = serviceConn
	client := NewClient(cfg)
	client.SetHandler(handler)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go func() { _ = client.Run(ctx) }()
	f.waitRegistered(t, newProbe(f), ServiceSubscriberID)
	return client, serviceConn
}

func TestClientRegistersAndDelivers(t *testing.T) {
	f := newFakeSS(t, time.Minute)
	handler := newRecordingHandler()
	client, _ := startClient(t, f, handler, testConfig(nil))

	alice := f.connect(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}, "alice", "alice@example.com")
	if got := alice.registerInSipChannel(t); got != "alice@example.com" {
		t.Fatalf("stamped subscriber id = %q, want the session's email", got)
	}
	bob := f.connect(ss.EPAddr{UserId: "u-bob", UserSessionId: "s-bob"}, "bob", "bob@example.com")
	if got := bob.registerInSipChannel(t); got != "bob@example.com" {
		t.Fatalf("stamped subscriber id = %q, want the session's email", got)
	}

	// hello: the claimed source is forged, the transport stamps the real
	// identity, and the service acknowledges the delivery.
	alice.send(t, tunnelEvent("svc", Envelope{DeliveryID: "d1", Hello: &Hello{}}))
	raw, ack := alice.nextEnvelope(t)
	if !ack.HelloAck || ack.DeliveryID != "d1" {
		t.Fatalf("hello ack = %+v, want an ack for d1", ack)
	}
	if raw.From != f.provider.EPAddr() || raw.TTL != ss.DefaultTTL-1 ||
		raw.C2CEv.FromUserId != serviceIdentity().UserId || raw.C2CEv.FromSubscriber != ServiceSubscriberID ||
		raw.C2CEv.ToSubscriber != "alice@example.com" {
		t.Fatalf("relayed hello ack addressing = %+v / %+v", raw.From, raw.C2CEv)
	}

	// A browser event reaches the handler under the stamped identity.
	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "d1", SIPCall: &SIPCallEvent{CallId: "c1", Action: "dial"}}))
	ev := handler.waitEvent(t, "alice's dial", func(ev recordedEvent) bool { return ev.call != nil && ev.call.CallId == "c1" })
	// The owner is the stamped original subject, never the current L2 hop or L3 address.
	if ev.userID != "u-alice" || ev.deliveryID != "d1" || ev.call.Action != "dial" {
		t.Fatalf("handler event = %+v, want alice's user id and delivery d1", ev)
	}

	// Fan-out reaches every delivery of the identity; targeted delivery
	// reaches exactly one.
	ids, err := client.FanoutSIP(context.Background(), "u-alice", &SIPCallEvent{CallId: "c1", State: "ringing"}, nil)
	if err != nil || len(ids) != 1 || ids[0] != "d1" {
		t.Fatalf("FanoutSIP = %v, %v, want [d1]", ids, err)
	}
	if _, env := alice.nextEnvelope(t); env.DeliveryID != "d1" || env.SIPCall == nil || env.SIPCall.State != "ringing" {
		t.Fatalf("fan-out envelope = %+v, want the ringing event for d1", env)
	}
	delivered, err := client.SendSIP(context.Background(), "d1", nil, &SIPMessageEvent{MessageId: "m1", State: "sent"})
	if err != nil || !delivered {
		t.Fatalf("SendSIP = %v, %v, want true", delivered, err)
	}
	if _, env := alice.nextEnvelope(t); env.DeliveryID != "d1" || env.SIPMessage == nil || env.SIPMessage.MessageId != "m1" {
		t.Fatalf("targeted envelope = %+v, want the message event for d1", env)
	}
	if delivered, err := client.SendSIP(context.Background(), "ghost", nil, &SIPMessageEvent{MessageId: "m2"}); delivered || err != nil {
		t.Fatalf("SendSIP to an unknown delivery = %v, %v, want false", delivered, err)
	}
	if _, err := client.FanoutSIP(context.Background(), "u-alice", &SIPCallEvent{}, &SIPMessageEvent{}); !errors.Is(err, errPayload) {
		t.Fatalf("FanoutSIP with both payloads = %v, want errPayload", err)
	}
	if _, err := client.SendSIP(context.Background(), "d1", nil, nil); !errors.Is(err, errPayload) {
		t.Fatalf("SendSIP without a payload = %v, want errPayload", err)
	}

	// Another identity can neither claim alice's delivery nor see her
	// events: the transport stamps bob's own identity as the source.
	bob.send(t, tunnelEvent("alice@example.com", Envelope{DeliveryID: "d1", Hello: &Hello{}}))
	bob.send(t, tunnelEvent("alice@example.com", Envelope{DeliveryID: "d9", Hello: &Hello{}}))
	if _, ack := bob.nextEnvelope(t); !ack.HelloAck || ack.DeliveryID != "d9" {
		t.Fatalf("bob's hello ack = %+v, want an ack for his own delivery only", ack)
	}
	if ids, _ := client.FanoutSIP(context.Background(), "u-alice", &SIPCallEvent{CallId: "c1"}, nil); len(ids) != 1 || ids[0] != "d1" {
		t.Fatalf("FanoutSIP after bob's claim = %v, want [d1]", ids)
	}
	if _, env := alice.nextEnvelope(t); env.DeliveryID != "d1" {
		t.Fatalf("alice received %+v, want her own delivery's event", env)
	}
	select {
	case ev := <-bob.out:
		t.Fatalf("bob received alice's event: %+v", ev)
	default:
	}
}

func TestClientFanoutReachesEveryTabOfOneIdentity(t *testing.T) {
	f := newFakeSS(t, time.Minute)
	handler := newRecordingHandler()
	client, _ := startClient(t, f, handler, testConfig(nil))

	// Two tabs of one session: the same authenticated identity, the same
	// stamped subscriber id, and one delivery each.
	tab1 := f.connect(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}, "alice", "alice@example.com")
	tab2 := f.connect(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}, "alice", "alice@example.com")
	tab1.registerInSipChannel(t)
	tab2.registerInSipChannel(t)
	for _, tab := range []struct {
		conn *fakeConn
		id   string
	}{{tab1, "d1"}, {tab2, "d2"}} {
		tab.conn.send(t, tunnelEvent("", Envelope{DeliveryID: tab.id, Hello: &Hello{}}))
		tab.conn.waitEnvelope(t, "the ack for "+tab.id, func(env Envelope) bool { return env.HelloAck && env.DeliveryID == tab.id })
	}
	ids, err := client.FanoutSIP(context.Background(), "u-alice", &SIPCallEvent{CallId: "incoming", State: "ringing"}, nil)
	if err != nil || len(ids) != 2 || ids[0] != "d1" || ids[1] != "d2" {
		t.Fatalf("FanoutSIP = %v, %v, want both deliveries", ids, err)
	}
	// Every port of the identity receives every event addressed to it; the
	// browser tunnel keeps only the envelope whose deliveryId is its own.
	for _, tab := range []*fakeConn{tab1, tab2} {
		seen := map[string]bool{}
		for range 2 {
			_, env := tab.nextEnvelope(t)
			seen[env.DeliveryID] = true
		}
		if len(seen) != 2 {
			t.Fatalf("tab received deliveries %v, want both", seen)
		}
	}
}

func TestClientDeliveryLifecycle(t *testing.T) {
	f := newFakeSS(t, time.Minute)
	handler := newRecordingHandler()
	cfg := testConfig(nil)
	cfg.PingInterval = 20 * time.Millisecond
	cfg.PongTimeout = 120 * time.Millisecond
	client, _ := startClient(t, f, handler, cfg)

	alice := f.connect(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}, "alice", "alice@example.com")
	alice.registerInSipChannel(t)

	// hello with replaces ends the superseded delivery at once.
	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "d1", Hello: &Hello{}}))
	alice.waitEnvelope(t, "the ack for d1", func(env Envelope) bool { return env.HelloAck && env.DeliveryID == "d1" })
	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "d2", Hello: &Hello{Replaces: "d1"}}))
	alice.waitEnvelope(t, "the ack for d2", func(env Envelope) bool { return env.HelloAck && env.DeliveryID == "d2" })
	handler.waitDisconnect(t, "d1")

	// A pong keeps the delivery alive; silence past the deadline ends it.
	ping := alice.waitEnvelope(t, "a ping for d2", func(env Envelope) bool { return env.Ping != nil && env.DeliveryID == "d2" })
	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "d2", Pong: &PingPong{
		PingId: ping.Ping.PingId, AckSequenceNumber: ping.Ping.SequenceNumber + 1,
	}}))
	if ids, _ := client.FanoutSIP(context.Background(), "u-alice", &SIPCallEvent{CallId: "c"}, nil); len(ids) != 1 || ids[0] != "d2" {
		t.Fatalf("FanoutSIP after the pong = %v, want [d2]", ids)
	}
	alice.waitEnvelope(t, "the ringing event", func(env Envelope) bool { return env.SIPCall != nil })
	handler.waitDisconnect(t, "d2")
	if handler.disconnectCount() != 2 {
		t.Fatalf("disconnects = %d, want exactly the two ended deliveries", handler.disconnectCount())
	}

	// bye ends a delivery explicitly.
	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "d3", Hello: &Hello{}}))
	alice.waitEnvelope(t, "the ack for d3", func(env Envelope) bool { return env.HelloAck && env.DeliveryID == "d3" })
	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "d3", Bye: true}))
	handler.waitDisconnect(t, "d3")
	if ids, _ := client.FanoutSIP(context.Background(), "u-alice", &SIPCallEvent{CallId: "c"}, nil); len(ids) != 0 {
		t.Fatalf("FanoutSIP after bye = %v, want no delivery", ids)
	}
}

func TestClientIgnoresMalformedAndForeignInput(t *testing.T) {
	f := newFakeSS(t, time.Minute)
	handler := newRecordingHandler()
	client, _ := startClient(t, f, handler, testConfig(nil))

	alice := f.connect(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}, "alice", "alice@example.com")
	alice.registerInSipChannel(t)
	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "d1", Hello: &Hello{}}))
	alice.waitEnvelope(t, "the ack for d1", func(env Envelope) bool { return env.HelloAck })

	// None of these may create, revive, or end a delivery: an invalid
	// delivery id, a missing one, a pong matching no probe, an undecodable
	// opaque payload, a c2c without opaque, and one addressed elsewhere.
	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "bad\nid", Hello: &Hello{}}))
	alice.send(t, tunnelEvent("", Envelope{Hello: &Hello{}}))
	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "d1", Pong: &PingPong{PingId: "stale", AckSequenceNumber: 1}}))
	alice.send(t, &ss.SignallingEvent{MsgId: "m-garbage", C2CEv: &ss.ClientToClientEv{
		ChannelId: ss.WellKnownChIdSIP, FromSubscriber: "alice@example.com", ToSubscriber: ServiceSubscriberID, Opaque: "{not json",
	}})
	alice.send(t, &ss.SignallingEvent{MsgId: "m-plain", C2CEv: &ss.ClientToClientEv{
		ChannelId: ss.WellKnownChIdSIP, FromSubscriber: "alice@example.com", ToSubscriber: ServiceSubscriberID,
		Ping: &ss.PingPongMsg{PingId: "not-opaque"},
	}})
	alice.send(t, &ss.SignallingEvent{MsgId: "m-elsewhere", C2CEv: &ss.ClientToClientEv{
		ChannelId: ss.WellKnownChIdMain, FromSubscriber: "alice@example.com", ToSubscriber: ServiceSubscriberID,
		Opaque: `{"deliveryId":"d1","bye":true}`,
	}})
	if ids, _ := client.FanoutSIP(context.Background(), "u-alice", &SIPCallEvent{CallId: "c"}, nil); len(ids) != 1 || ids[0] != "d1" {
		t.Fatalf("FanoutSIP after malformed input = %v, want the single delivery", ids)
	}
	if handler.disconnectCount() != 0 {
		t.Fatalf("disconnects = %d, want none", handler.disconnectCount())
	}
}

func TestClientAnswersSignallingPingWithoutAnyDelivery(t *testing.T) {
	f := newFakeSS(t, time.Minute)
	handler := newRecordingHandler()
	startClient(t, f, handler, testConfig(nil))

	// No hello, no delivery: the service answers the signalling-layer ping
	// from its registered address alone, stamped with its own identity.
	alice := f.connect(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}, "alice", "alice@example.com")
	alice.registerInSipChannel(t)
	alice.send(t, &ss.SignallingEvent{MsgId: "m-probe", C2CEv: &ss.ClientToClientEv{
		ChannelId: ss.WellKnownChIdSIP, FromSubscriber: "forged", ToSubscriber: ServiceSubscriberID,
		Ping: &ss.PingPongMsg{PingId: "probe-1", SequenceNumber: 7},
	}})
	reply := alice.next(t)
	if reply.C2CEv == nil || reply.C2CEv.Pong == nil {
		t.Fatalf("probe reply = %+v, want a c2c pong", reply)
	}
	if reply.From != f.provider.EPAddr() || reply.TTL != ss.DefaultTTL-1 ||
		reply.C2CEv.FromUserId != serviceIdentity().UserId || reply.C2CEv.FromSubscriber != ServiceSubscriberID ||
		reply.C2CEv.ToSubscriber != "alice@example.com" {
		t.Fatalf("pong addressing = %+v / %+v, want the service's identity to alice's", reply.From, reply.C2CEv)
	}
	if reply.C2CEv.Pong.PingId != "probe-1" || reply.C2CEv.Pong.AckSequenceNumber != 8 {
		t.Fatalf("pong = %+v, want the ping id and ack 8", reply.C2CEv.Pong)
	}
	if handler.disconnectCount() != 0 {
		t.Fatal("a probe created or ended a delivery")
	}
}

func TestClientCredentialRequests(t *testing.T) {
	f := newFakeSS(t, time.Minute)
	handler := newRecordingHandler()
	handler.credential = func(userID ss.UserId, request *CredentialRequest) *CredentialResponse {
		switch request.Op {
		case CredentialOpList:
			return &CredentialResponse{Status: 200, Credentials: []Credential{{ID: "cred-1", Username: "1001"}}}
		case CredentialOpCreate:
			return nil // the service failed; the client must still answer
		default:
			return &CredentialResponse{Status: 400, Err: "unknown credential operation"}
		}
	}
	startClient(t, f, handler, testConfig(nil))

	alice := f.connect(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}, "alice", "alice@example.com")
	alice.registerInSipChannel(t)
	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "d1", Hello: &Hello{}}))
	alice.waitEnvelope(t, "the ack for d1", func(env Envelope) bool { return env.HelloAck })

	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "d1", Credentials: &CredentialRequest{RequestID: "r1", Op: CredentialOpList}}))
	env := alice.waitEnvelope(t, "the list response", func(env Envelope) bool { return env.CredentialsResult != nil })
	if env.CredentialsResult.RequestID != "r1" || env.CredentialsResult.Status != 200 || len(env.CredentialsResult.Credentials) != 1 {
		t.Fatalf("list response = %+v, want the correlated credential list", env.CredentialsResult)
	}

	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "d1", Credentials: &CredentialRequest{RequestID: "r2", Op: CredentialOpCreate}}))
	env = alice.waitEnvelope(t, "the failure response", func(env Envelope) bool {
		return env.CredentialsResult != nil && env.CredentialsResult.RequestID == "r2"
	})
	if env.CredentialsResult.Status != 500 || env.CredentialsResult.Err == "" {
		t.Fatalf("nil handler response = %+v, want a 500 failure", env.CredentialsResult)
	}
}

func TestClientRegistrationRejectsForeignIdentity(t *testing.T) {
	f := newFakeSS(t, time.Minute)
	// The token's identity is not the service identity: the stamped
	// subscriber id differs and the client refuses to serve.
	serviceConn := f.connectAs(serviceIdentity(), "sip", "someone-else@example.com", false)
	client := NewClient(testConfig(serviceConn))
	client.SetHandler(newRecordingHandler())
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	err := client.Run(ctx)
	if err == nil || !strings.Contains(err.Error(), "want the service address") {
		t.Fatalf("Run error = %v, want a service identity mismatch", err)
	}
}

// scriptedTransport answers the registration with a fixed s2c reply and
// nothing else.
type scriptedTransport struct {
	reply func(*ss.SignallingEvent) *ss.SSToClientEv
}

func (s *scriptedTransport) Run(ctx context.Context, ssEvIn <-chan *ss.SignallingEvent, ssEvOut chan<- *ss.SignallingEvent) error {
	endpoint := serviceIdentity()
	select {
	case ssEvOut <- &ss.SignallingEvent{
		From: ss.EPAddr{ServiceId: "test-provider", LinkId: "provider-link"}, To: endpoint, TTL: ss.DefaultTTL, MsgId: "hello",
		S2CEv: &ss.SSToClientEv{Endpoint: &endpoint},
	}:
	case <-ctx.Done():
		return ctx.Err()
	}
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case ev := <-ssEvIn:
			if ev.C2SEv == nil || ev.C2SEv.Register == nil {
				continue
			}
			inReplyTo := ev.MsgId
			select {
			case ssEvOut <- &ss.SignallingEvent{
				From: ss.EPAddr{ServiceId: "test-provider", LinkId: "provider-link"}, To: endpoint, TTL: ss.DefaultTTL, MsgId: "reply", InReplyTo: &inReplyTo,
				S2CEv: s.reply(ev),
			}:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
	}
}

func TestClientRegistrationErrors(t *testing.T) {
	for _, tc := range []struct {
		name  string
		reply func(*ss.SignallingEvent) *ss.SSToClientEv
		want  string
	}{
		{
			name: "rejected by the relay",
			reply: func(*ss.SignallingEvent) *ss.SSToClientEv {
				return &ss.SSToClientEv{Err: &ss.SSToClientErrEv{ErrorCode: ss.ErrorCodeSubscriberIdIsRegistered, ErrorMsg: "taken"}}
			},
			want: "registration rejected",
		},
		{
			name: "no reply",
			reply: func(*ss.SignallingEvent) *ss.SSToClientEv {
				return &ss.SSToClientEv{Pong: &ss.PingPongMsg{PingId: "unrelated"}}
			},
			want: "timed out",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := testConfig(&scriptedTransport{reply: tc.reply})
			cfg.ReplyTimeout = 100 * time.Millisecond
			client := NewClient(cfg)
			client.SetHandler(newRecordingHandler())
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if err := client.Run(ctx); err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("Run error = %v, want %q", err, tc.want)
			}
		})
	}

	// A client without a handler, and one without a URL, never serve.
	if err := NewClient(testConfig(nil)).Run(context.Background()); err == nil {
		t.Fatal("Run without a handler succeeded")
	}
	if err := NewClient(Config{}).Run(context.Background()); err == nil {
		t.Fatal("Run without a URL succeeded")
	}
}

func TestClientDropsDeliveryTheRelayCannotResolve(t *testing.T) {
	f := newFakeSS(t, 40*time.Millisecond)
	handler := newRecordingHandler()
	cfg := testConfig(nil)
	cfg.KeepAliveInterval = 5 * time.Millisecond
	cfg.PingInterval = 10 * time.Millisecond
	cfg.PongTimeout = 3 * time.Second
	client, _ := startClient(t, f, handler, cfg)

	alice := f.connect(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}, "alice", "alice@example.com")
	alice.registerInSipChannel(t)
	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "d1", Hello: &Hello{}}))
	alice.waitEnvelope(t, "the ack for d1", func(env Envelope) bool { return env.HelloAck })

	// Alice goes silent: her registration ages out, and a service event
	// addressed to her is answered by the relay with SubscriberNotFound —
	// the delivery ends at once, long before the pong deadline.
	time.Sleep(120 * time.Millisecond)
	if delivered, err := client.SendSIP(context.Background(), "d1", nil, &SIPMessageEvent{MessageId: "m1"}); !delivered || err != nil {
		t.Fatalf("SendSIP = %v, %v, want the event queued", delivered, err)
	}
	handler.waitDisconnect(t, "d1")
	if ids, _ := client.FanoutSIP(context.Background(), "u-alice", &SIPCallEvent{CallId: "c"}, nil); len(ids) != 0 {
		t.Fatalf("FanoutSIP after the registration aged out = %v, want no delivery", ids)
	}
}

// stallingTransport stops draining the client's outbound events once stall
// is closed, so the client's queue fills up.
type stallingTransport struct {
	inner rtc.SignallingTransport
	stall chan struct{}
}

func (s *stallingTransport) Run(ctx context.Context, ssEvIn <-chan *ss.SignallingEvent, ssEvOut chan<- *ss.SignallingEvent) error {
	innerIn := make(chan *ss.SignallingEvent, 64)
	innerOut := make(chan *ss.SignallingEvent, 256)
	done := make(chan error, 1)
	go func() { done <- s.inner.Run(ctx, innerIn, innerOut) }()
	go func() {
		for {
			select {
			case <-ctx.Done():
				return
			case <-s.stall:
				return
			case ev, ok := <-ssEvIn:
				if !ok {
					return
				}
				select {
				case innerIn <- ev:
				case <-ctx.Done():
					return
				}
			}
		}
	}()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case err := <-done:
			return err
		case ev := <-innerOut:
			select {
			case ssEvOut <- ev:
			case <-ctx.Done():
				return ctx.Err()
			}
		}
	}
}

func TestClientQueueOverflowDropsDeliveries(t *testing.T) {
	f := newFakeSS(t, time.Minute)
	handler := newRecordingHandler()
	serviceConn := f.connectAs(serviceIdentity(), "sip", ServiceSubscriberID, false)
	transport := &stallingTransport{inner: serviceConn, stall: make(chan struct{})}
	cfg := testConfig(transport)
	cfg.QueueSize = 1
	client := NewClient(cfg)
	client.SetHandler(handler)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go func() { _ = client.Run(ctx) }()
	f.waitRegistered(t, newProbe(f), ServiceSubscriberID)

	alice := f.connect(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}, "alice", "alice@example.com")
	alice.registerInSipChannel(t)
	for _, id := range []string{"d1", "d2"} {
		alice.send(t, tunnelEvent("", Envelope{DeliveryID: id, Hello: &Hello{}}))
		alice.waitEnvelope(t, "the ack for "+id, func(env Envelope) bool { return env.HelloAck && env.DeliveryID == id })
	}

	// With the transport stalled, the queue fills; from then on deliveries
	// are dropped instead of blocking the service.
	close(transport.stall)
	overflowed := false
	for i := 0; i < 200 && !overflowed; i++ {
		delivered, err := client.SendSIP(context.Background(), "d1", nil, &SIPMessageEvent{MessageId: fmt.Sprintf("m%d", i)})
		if err != nil {
			t.Fatalf("SendSIP: %v", err)
		}
		overflowed = !delivered
	}
	if !overflowed {
		t.Fatal("the outbound queue never filled up")
	}
	handler.waitDisconnect(t, "d1")
	// The other delivery is dropped the same way once the queue is full
	// again; neither call blocks the service.
	overflowed = false
	for i := 0; i < 400 && !overflowed; i++ {
		delivered, err := client.SendSIP(context.Background(), "d2", nil, &SIPMessageEvent{MessageId: fmt.Sprintf("n%d", i)})
		if err != nil {
			t.Fatalf("SendSIP: %v", err)
		}
		overflowed = !delivered
	}
	if !overflowed {
		t.Fatal("the second delivery was never dropped")
	}
	handler.waitDisconnect(t, "d2")
}

func TestClientReconnectFlushesQueueAndPrunesSilentDeliveries(t *testing.T) {
	f := newFakeSS(t, time.Minute)
	handler := newRecordingHandler()
	serviceConn := f.connectAs(serviceIdentity(), "sip", ServiceSubscriberID, false)
	cfg := testConfig(serviceConn)
	cfg.PongTimeout = 80 * time.Millisecond
	client := NewClient(cfg)
	client.SetHandler(handler)
	probe := newProbe(f)

	ctx, cancel := context.WithCancel(context.Background())
	runDone := make(chan error, 1)
	go func() { runDone <- client.Run(ctx) }()
	f.waitRegistered(t, probe, ServiceSubscriberID)

	alice := f.connect(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}, "alice", "alice@example.com")
	alice.registerInSipChannel(t)
	alice.send(t, tunnelEvent("", Envelope{DeliveryID: "d1", Hello: &Hello{}}))
	alice.waitEnvelope(t, "the ack for d1", func(env Envelope) bool { return env.HelloAck })

	// The signalling connection drops; events produced meanwhile wait in the
	// queue instead of being lost.
	cancel()
	if err := <-runDone; !errors.Is(err, context.Canceled) {
		t.Fatalf("Run error = %v, want context.Canceled", err)
	}
	if delivered, err := client.SendSIP(context.Background(), "d1", nil, &SIPMessageEvent{MessageId: "queued"}); !delivered || err != nil {
		t.Fatalf("SendSIP while disconnected = %v, %v, want a queued delivery", delivered, err)
	}

	// Reconnecting quickly flushes the queued event to the delivery.
	ctx2, cancel2 := context.WithCancel(context.Background())
	t.Cleanup(cancel2)
	go func() { _ = client.Run(ctx2) }()
	f.waitRegistered(t, probe, ServiceSubscriberID)
	env := alice.waitEnvelope(t, "the queued event", func(env Envelope) bool { return env.SIPMessage != nil })
	if env.SIPMessage.MessageId != "queued" || env.DeliveryID != "d1" {
		t.Fatalf("flushed envelope = %+v, want the queued message for d1", env)
	}

	// A connection lost for longer than the liveness deadline ends the
	// deliveries when the next attempt starts.
	cancel2()
	time.Sleep(120 * time.Millisecond)
	ctx3, cancel3 := context.WithCancel(context.Background())
	t.Cleanup(cancel3)
	go func() { _ = client.Run(ctx3) }()
	f.waitRegistered(t, probe, ServiceSubscriberID)
	handler.waitDisconnect(t, "d1")
}

func TestClientDropDeliveriesEndsEveryDelivery(t *testing.T) {
	f := newFakeSS(t, time.Minute)
	handler := newRecordingHandler()
	client, _ := startClient(t, f, handler, testConfig(nil))
	alice := f.connect(ss.EPAddr{UserId: "u-alice", UserSessionId: "s-alice"}, "alice", "alice@example.com")
	alice.registerInSipChannel(t)
	for _, id := range []string{"d1", "d2"} {
		alice.send(t, tunnelEvent("", Envelope{DeliveryID: id, Hello: &Hello{}}))
		alice.waitEnvelope(t, "the ack for "+id, func(env Envelope) bool { return env.HelloAck && env.DeliveryID == id })
	}
	client.DropDeliveries()
	handler.waitDisconnect(t, "d1")
	handler.waitDisconnect(t, "d2")
	if ids, _ := client.FanoutSIP(context.Background(), "u-alice", &SIPCallEvent{CallId: "c"}, nil); len(ids) != 0 {
		t.Fatalf("FanoutSIP after DropDeliveries = %v, want none", ids)
	}
}
