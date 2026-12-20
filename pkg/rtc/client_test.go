package rtc

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/pion/webrtc/v4"

	"personal-site/pkg/models/ss"
)

// The client tests wire HeadlessRTCClients to a real
// SimpleOnMemorySSProvider over plain channel pairs — the transport seam
// — stamping From like the server-side WebSocket handler does. All state
// exchange between the clients flows through the provider's c2c relay.

// TestDefaultPeerConnectionFactoryAnsweringRole pins the DTLS role
// contract of the peer-connection factory: the polite peer — the
// session's initial offerer — is the DTLS server, so its answers must
// carry setup:passive; the impolite peer's answers carry setup:active.
// pion's defaults answer an actpass offer with active either way,
// flipping the polite peer's role on every renegotiation — which a
// browser refuses ("failed to set SSL role for the transport"), leaving
// it stuck in have-local-offer and breaking every later renegotiation.
func TestDefaultPeerConnectionFactoryAnsweringRole(t *testing.T) {
	for _, tc := range []struct {
		name   string
		polite bool
		want   string
	}{
		{"the polite peer answers passive", true, "a=setup:passive"},
		{"the impolite peer answers active", false, "a=setup:active"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			factory := defaultPeerConnectionFactory(nil)
			pc, err := factory(tc.polite)
			if err != nil {
				t.Fatalf("factory: %v", err)
			}
			defer pc.Close()
			probe, err := webrtc.NewPeerConnection(webrtc.Configuration{})
			if err != nil {
				t.Fatalf("probe: %v", err)
			}
			defer probe.Close()
			if _, err := probe.CreateDataChannel("probe", nil); err != nil {
				t.Fatalf("probe CreateDataChannel: %v", err)
			}
			offer, err := probe.CreateOffer(nil)
			if err != nil {
				t.Fatalf("probe CreateOffer: %v", err)
			}
			if err := pc.SetRemoteDescription(offer); err != nil {
				t.Fatalf("SetRemoteDescription: %v", err)
			}
			answer, err := pc.CreateAnswer(nil)
			if err != nil {
				t.Fatalf("CreateAnswer: %v", err)
			}
			if err := pc.SetLocalDescription(answer); err != nil {
				t.Fatalf("SetLocalDescription: %v", err)
			}
			if got := pc.LocalDescription(); got == nil || !strings.Contains(got.SDP, tc.want) {
				t.Fatalf("the answer carries no %q: %v", tc.want, got)
			}
		})
	}
}

func TestDefaultPeerConnectionFactoryUsesEmptyICE(t *testing.T) {
	pc, err := defaultPeerConnectionFactory(nil)(false)
	if err != nil {
		t.Fatalf("defaultPeerConnectionFactory: %v", err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	if got := pc.GetConfiguration().ICEServers; len(got) != 0 {
		t.Fatalf("PeerConnection ICE servers = %#v, want none", got)
	}
}

func TestHeadlessRTCClientAnswersOnlyMatchingARP(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	client := &HeadlessRTCClient{channelId: ss.WellKnownChIdMain}
	out := make(chan *ss.SignallingEvent, 1)
	run := &clientRun{ctx: ctx, self: "self", out: out}
	provider := ss.EPAddr{ServiceId: "test-provider", LinkId: "test-provider-link"}
	request := &ss.SignallingEvent{
		From: provider, TTL: ss.DefaultTTL, MsgId: "arp-request",
		Broadcast: &ss.BroadcastEv{ARP: &ss.ARPEv{
			Operation: ss.ARPOperationRequest, ChannelId: ss.WellKnownChIdMain, SubscriberId: "self",
		}},
	}
	if err := client.handleInbound(run, request); err != nil {
		t.Fatalf("handleInbound: %v", err)
	}
	reply := <-out
	if reply.To != provider || reply.InReplyTo == nil || *reply.InReplyTo != request.MsgId ||
		reply.Broadcast == nil || reply.Broadcast.ARP == nil {
		t.Fatalf("ARP reply = %+v", reply)
	}
	arp := reply.Broadcast.ARP
	if arp.Operation != ss.ARPOperationReply || arp.ChannelId != "" ||
		arp.SubscriberId != "" || arp.SenderChannelId != ss.WellKnownChIdMain ||
		arp.SenderSubscriberId != "self" || arp.EPAddr != nil {
		t.Fatalf("ARP reply payload = %+v; transport must stamp epAddr", arp)
	}

	for _, mutate := range []func(*ss.SignallingEvent){
		func(ev *ss.SignallingEvent) { ev.Broadcast.ARP.SubscriberId = "other" },
		func(ev *ss.SignallingEvent) { ev.Broadcast.ARP.ChannelId = "other-channel" },
		func(ev *ss.SignallingEvent) { ev.Broadcast.ARP.Operation = ss.ARPOperationReply },
	} {
		copy := *request
		broadcast := *request.Broadcast
		arpCopy := *request.Broadcast.ARP
		broadcast.ARP = &arpCopy
		copy.Broadcast = &broadcast
		mutate(&copy)
		if err := client.handleInbound(run, &copy); err != nil {
			t.Fatalf("handleInbound non-target: %v", err)
		}
		select {
		case unexpected := <-out:
			t.Fatalf("non-target ARP produced %+v", unexpected)
		default:
		}
	}
}

func TestHeadlessRTCClientTTLExpiryAndICMPSuppression(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	out := make(chan *ss.SignallingEvent, 4)
	self := ss.EPAddr{UserId: "u-self", UserSessionId: "s-self", LinkId: "self-link"}
	peer := ss.EPAddr{UserId: "u-peer", UserSessionId: "s-peer", LinkId: "peer-link"}
	run := &clientRun{ctx: ctx, self: "self", endpoint: self, out: out, sessions: make(map[ss.SubscriberId]*peerSession)}
	called := make(chan struct{}, 2)
	client := &HeadlessRTCClient{channelId: ss.WellKnownChIdMain, opaqueHandler: func(context.Context, ss.ChannelId, ss.SubscriberId, string) { called <- struct{}{} }}
	event := &ss.SignallingEvent{From: peer, To: self, TTL: 0, MsgId: "expired", C2CEv: &ss.ClientToClientEv{
		FromUserId: "u-peer", ChannelId: ss.WellKnownChIdMain, FromSubscriber: "peer", ToSubscriber: "self", Opaque: "must-not-run",
	}}
	if err := client.handleInbound(run, event); err != nil {
		t.Fatalf("expired input: %v", err)
	}
	if len(called) != 0 || len(run.sessions) != 0 {
		t.Fatal("expired c2c reached business/session state")
	}
	report := <-out
	if report.ICMP == nil || report.ICMP.Error == nil || report.ICMP.Error.Type != ss.ICMPTypeTimeExceeded ||
		report.From != self || report.To != peer || report.TTL != ss.DefaultTTL ||
		report.ICMP.Error.Original.MsgId != event.MsgId || report.InReplyTo != nil {
		t.Fatalf("TTL error = %+v", report)
	}
	loop := report.DeepCopy()
	loop.TTL = 0
	if err := client.handleInbound(run, loop); err != nil {
		t.Fatalf("ICMP input: %v", err)
	}
	select {
	case unexpected := <-out:
		t.Fatalf("ICMP error triggered another packet: %+v", unexpected)
	default:
	}
	event.TTL = 1
	if err := client.handleInbound(run, event); err != nil {
		t.Fatalf("TTL 1 input: %v", err)
	}
	select {
	case <-called:
	case <-time.After(testTimeout):
		t.Fatal("TTL 1 opaque handler was not invoked")
	}
}

// clientTestNet routes between any number of clients and one
// SimpleOnMemorySSProvider, the way the real transport does: each
// client's outbound events are stamped with its address and forwarded to
// the provider, and the provider's outbound events are routed to the
// client whose registered address they are addressed to.
type clientTestNet struct {
	ctx     context.Context
	prov    *ss.SimpleOnMemorySSProvider
	provIn  chan *ss.SignallingEvent
	provOut chan *ss.SignallingEvent

	mu     sync.Mutex
	routes map[ss.EPAddr]chan *ss.SignallingEvent
}

// newClientTestNet starts the provider (with the given subscriber aging)
// and the router. Everything is torn down via t.Cleanup.
func newClientTestNet(t *testing.T, aging time.Duration) *clientTestNet {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	net := &clientTestNet{
		ctx: ctx,
		prov: ss.NewSimpleOnMemorySSProviderWithAging(ss.EPAddr{
			ServiceId: "rtc-client-test-provider", LinkId: "rtc-client-test-provider-link",
		}, aging),
		provIn:  make(chan *ss.SignallingEvent, 64),
		provOut: make(chan *ss.SignallingEvent, 64),
		routes:  map[ss.EPAddr]chan *ss.SignallingEvent{},
	}
	go net.prov.Run(ctx, net.provIn, net.provOut)
	t.Cleanup(net.prov.Shutdown)
	t.Cleanup(cancel)
	go func() {
		for ev := range net.provOut {
			if ev.Broadcast != nil {
				net.mu.Lock()
				routes := make([]chan *ss.SignallingEvent, 0, len(net.routes))
				for _, route := range net.routes {
					routes = append(routes, route)
				}
				net.mu.Unlock()
				for _, route := range routes {
					select {
					case route <- ev:
					case <-ctx.Done():
						return
					}
				}
				continue
			}
			net.mu.Lock()
			route := net.routes[ev.To]
			net.mu.Unlock()
			if route == nil {
				continue
			}
			select {
			case route <- ev:
			case <-ctx.Done():
				return
			}
		}
		// The provider ended: close every route so the clients' runs end.
		net.mu.Lock()
		for _, route := range net.routes {
			close(route)
		}
		net.mu.Unlock()
	}()
	return net
}

// connect attaches one client identity to the net and returns the channel
// pair the client Runs on: (client → server, server → client).
func (net *clientTestNet) connect(name string) (toSS chan<- *ss.SignallingEvent, fromSS <-chan *ss.SignallingEvent) {
	_, toSS, fromSS = net.connectWithAddress(name)
	return toSS, fromSS
}

// connectWithAddress also returns this attachment's complete address. A new
// link per call models reconnection of the same user/session without reusing
// the previous connection's layer-2 identity.
func (net *clientTestNet) connectWithAddress(name string) (addr ss.EPAddr, toSS chan<- *ss.SignallingEvent, fromSS <-chan *ss.SignallingEvent) {
	addr = ss.EPAddr{
		UserId: ss.UserId("u-" + name), UserSessionId: ss.UserSessionId("s-" + name), LinkId: ss.NewLinkId(),
	}
	to := make(chan *ss.SignallingEvent, 64)
	from := make(chan *ss.SignallingEvent, 64)
	net.mu.Lock()
	net.routes[addr] = from
	net.mu.Unlock()
	go func() {
		for {
			select {
			case ev, ok := <-to:
				if !ok {
					return
				}
				ev = ev.DeepCopy()
				ev.From = addr // populated server-side on the real transport
				if ev.TTL == 0 {
					ev.TTL = ss.DefaultTTL
				}
				if ev.C2CEv != nil {
					ev.C2CEv.FromUserId = addr.UserId
				}
				if (ev.C2SEv != nil || ev.C2CEv != nil) && ev.To == (ss.EPAddr{}) {
					ev.To = net.prov.EPAddr()
				}
				if ev.Broadcast != nil && ev.Broadcast.ARP != nil &&
					ev.Broadcast.ARP.Operation == ss.ARPOperationReply {
					ev.Broadcast.ARP.EPAddr = &addr
				}
				if ev.C2SEv != nil && ev.C2SEv.Register != nil {
					// ...and so is the registration's username: the
					// session's, here the client's name.
					ev.C2SEv.Register.Username = name
				}
				select {
				case net.provIn <- ev:
				case <-net.ctx.Done():
					return
				}
			case <-net.ctx.Done():
				return
			}
		}
	}()
	return addr, to, from
}

// handleClientTestARP is the raw test terminal's ARP responder. Production
// HeadlessRTCClient instances answer themselves in handleInbound.
func handleClientTestARP(net *clientTestNet, toSS chan<- *ss.SignallingEvent, ev *ss.SignallingEvent, self ss.SubscriberId, selfAddr ss.EPAddr) bool {
	if ev.Broadcast == nil || ev.Broadcast.ARP == nil {
		return false
	}
	arp := ev.Broadcast.ARP
	if arp.Operation == ss.ARPOperationRequest && arp.ChannelId == ss.WellKnownChIdMain && arp.SubscriberId == self {
		inReplyTo := ev.MsgId
		reply := &ss.SignallingEvent{
			To:        ev.From,
			MsgId:     newMsgId(),
			InReplyTo: &inReplyTo,
			Broadcast: &ss.BroadcastEv{ARP: &ss.ARPEv{
				Operation:          ss.ARPOperationReply,
				ChannelId:          arp.SenderChannelId,
				SubscriberId:       arp.SenderSubscriberId,
				SenderChannelId:    arp.ChannelId,
				SenderSubscriberId: arp.SubscriberId,
				EPAddr:             &selfAddr,
			}},
		}
		select {
		case toSS <- reply:
		case <-net.ctx.Done():
		}
	}
	return true
}

// startTestClient builds a HeadlessRTCClient, connects it to the net,
// and Runs it; the returned cancel ends the run. configure may adjust
// the configuration (e.g. a fixed subscriber id).
func startTestClient(t *testing.T, net *clientTestNet, name string, configure func(*RTCClientConfiguration)) (*HeadlessRTCClient, context.CancelFunc) {
	t.Helper()
	toSS, fromSS := net.connect(name)
	config := RTCClientConfiguration{
		KeepAliveInterval:  50 * time.Millisecond,
		MemberListInterval: 50 * time.Millisecond,
		ReplyTimeout:       2 * time.Second,
		Logger:             testLogger(t),
	}
	if configure != nil {
		configure(&config)
	}
	c, err := NewHeadlessRTCClient(PerfectNegotiatorFactory, config)
	if err != nil {
		t.Fatalf("NewHeadlessRTCClient(%s): %v", name, err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go func() {
		if err := c.Run(ctx, fromSS, toSS); err != nil && !errors.Is(err, context.Canceled) {
			t.Errorf("client %s: Run: %v", name, err)
		}
	}()
	return c, cancel
}

// waitFor fails the test unless cond becomes true within testTimeout.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(testTimeout)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// waitRegistered waits for the client's registration and returns its
// subscriber id.
func waitRegistered(t *testing.T, c *HeadlessRTCClient) ss.SubscriberId {
	t.Helper()
	waitFor(t, "client registration", func() bool { return c.SubscriberId() != "" })
	return c.SubscriberId()
}

// dcProbe is a DataChannelHandler that records every invocation, the
// channel once it opens, and every received text message, and echoes
// every text message back with an "echo:" prefix — so the other end
// observes the round trip.
type dcProbe struct {
	mu     sync.Mutex
	calls  map[ss.SubscriberId]int
	opened map[ss.SubscriberId]*webrtc.DataChannel
	got    map[ss.SubscriberId][]string
}

func newDCProbe() *dcProbe {
	return &dcProbe{
		calls:  map[ss.SubscriberId]int{},
		opened: map[ss.SubscriberId]*webrtc.DataChannel{},
		got:    map[ss.SubscriberId][]string{},
	}
}

func (p *dcProbe) handler() DataChannelHandler {
	return DataChannelHandlerFunc(func(ctx context.Context, channelId ss.ChannelId, peer ss.SubscriberId, dc *webrtc.DataChannel) {
		p.mu.Lock()
		p.calls[peer]++
		p.mu.Unlock()
		recordOpen := func() {
			p.mu.Lock()
			p.opened[peer] = dc
			p.mu.Unlock()
		}
		dc.OnOpen(recordOpen)
		if dc.ReadyState() == webrtc.DataChannelStateOpen {
			recordOpen()
		}
		dc.OnMessage(func(msg webrtc.DataChannelMessage) {
			if !msg.IsString {
				return
			}
			text := string(msg.Data)
			p.mu.Lock()
			p.got[peer] = append(p.got[peer], text)
			p.mu.Unlock()
			if !strings.HasPrefix(text, "echo:") {
				_ = dc.SendText("echo:" + text)
			}
		})
	})
}

// waitOpened waits until the probe's channel with peer has opened and
// returns it.
func (p *dcProbe) waitOpened(t *testing.T, peer ss.SubscriberId) *webrtc.DataChannel {
	t.Helper()
	waitFor(t, fmt.Sprintf("channel with %s to open", peer), func() bool {
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.opened[peer] != nil
	})
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.opened[peer]
}

// waitGot waits until the probe received the exact text from peer.
func (p *dcProbe) waitGot(t *testing.T, peer ss.SubscriberId, text string) {
	t.Helper()
	waitFor(t, fmt.Sprintf("message %q from %s", text, peer), func() bool {
		p.mu.Lock()
		defer p.mu.Unlock()
		return slices.Contains(p.got[peer], text)
	})
}

// waitCalls waits until the probe was invoked n times for peer.
func (p *dcProbe) waitCalls(t *testing.T, peer ss.SubscriberId, n int) {
	t.Helper()
	waitFor(t, fmt.Sprintf("%d handler invocations for %s", n, peer), func() bool {
		p.mu.Lock()
		defer p.mu.Unlock()
		return p.calls[peer] == n
	})
}

// empty reports whether the probe was never invoked.
func (p *dcProbe) empty() bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.calls) == 0
}

// assertPanics fails the test unless f panics.
func assertPanics(t *testing.T, what string, f func()) {
	t.Helper()
	defer func() {
		if r := recover(); r == nil {
			t.Fatalf("%s did not panic", what)
		}
	}()
	f()
}

// TestHeadlessRTCClientConnectsToPeersThroughSS is the full-stack happy
// path: two clients register, discover each other through the member
// listing, negotiate through the provider's c2c relay, and exchange data
// channel messages both ways.
func TestHeadlessRTCClientConnectsToPeersThroughSS(t *testing.T) {
	net := newClientTestNet(t, ss.DefaultSubscriberAging)
	bot, _ := startTestClient(t, net, "bot", nil)
	user, _ := startTestClient(t, net, "user", nil)
	botProbe := newDCProbe()
	userProbe := newDCProbe()
	bot.HandleDataChannel("dcmsg", botProbe.handler())
	user.HandleDataChannel("dcmsg", userProbe.handler())

	botId := waitRegistered(t, bot)
	userId := waitRegistered(t, user)
	waitFor(t, "bot to hold a session with the user", func() bool {
		return slices.Equal(bot.Peers(), []ss.SubscriberId{userId})
	})
	waitFor(t, "user to hold a session with the bot", func() bool {
		return slices.Equal(user.Peers(), []ss.SubscriberId{botId})
	})

	botDC := botProbe.waitOpened(t, userId)
	userDC := userProbe.waitOpened(t, botId)

	if err := botDC.SendText("hello from bot"); err != nil {
		t.Fatalf("bot SendText: %v", err)
	}
	userProbe.waitGot(t, botId, "hello from bot")
	botProbe.waitGot(t, userId, "echo:hello from bot")

	if err := userDC.SendText("hi from user"); err != nil {
		t.Fatalf("user SendText: %v", err)
	}
	botProbe.waitGot(t, userId, "hi from user")
	userProbe.waitGot(t, botId, "echo:hi from user")
}

// TestHeadlessRTCClientCallSignallingUsesWebSocket covers application call
// routing independently of SDP/ICE and without registering any DataChannel
// handler. The payload's ids survive while its addressing is bound to the
// authenticated registration and selected peer session.
func TestHeadlessRTCClientCallSignallingUsesWebSocket(t *testing.T) {
	net := newClientTestNet(t, ss.DefaultSubscriberAging)
	bot, _ := startTestClient(t, net, "bot", nil)
	user, _ := startTestClient(t, net, "user", nil)
	received := make(chan *ss.ClientToClientCallEv, 2)
	user.HandleCallSignallingFunc(func(_ context.Context, channelId ss.ChannelId, peer ss.SubscriberId, call *ss.ClientToClientCallEv) {
		if channelId != ss.WellKnownChIdMain {
			t.Errorf("call channel = %q", channelId)
		}
		if peer != bot.SubscriberId() {
			t.Errorf("call peer = %q, want %q", peer, bot.SubscriberId())
		}
		received <- call
	})
	botId := waitRegistered(t, bot)
	userId := waitRegistered(t, user)
	waitFor(t, "both call clients to hold a session", func() bool {
		return slices.Contains(bot.Peers(), userId) && slices.Contains(user.Peers(), botId)
	})

	call := &ss.ClientToClientCallEv{
		MimeVersion:       "1.0",
		ChannelId:         "forged-channel",
		FromSubscriberId:  "forged-from",
		ToSubscriberId:    "forged-to",
		CreationTimestamp: 1234.5,
		MsgId:             "call-message-id",
		MimeType:          "application/x-sip",
		Sip: &ss.ClientToClientCallSip{
			CallId: "call-id", Method: "INVITE", XMedia: "voice", XCallStatus: "inviting",
		},
	}
	if err := bot.SendCallSignalling(userId, call); err != nil {
		t.Fatalf("SendCallSignalling: %v", err)
	}
	select {
	case got := <-received:
		if got.ChannelId != ss.WellKnownChIdMain || got.FromSubscriberId != botId || got.ToSubscriberId != userId {
			t.Fatalf("call addressing = (%q, %q, %q)", got.ChannelId, got.FromSubscriberId, got.ToSubscriberId)
		}
		if got.MsgId != "call-message-id" || got.Sip == nil || got.Sip.CallId != "call-id" {
			t.Fatalf("call payload = %+v", got)
		}
	case <-time.After(testTimeout):
		t.Fatal("timed out waiting for WebSocket call signalling")
	}
	if err := bot.SendCallSignalling("missing-peer", call); !errors.Is(err, ErrNoPeerSession) {
		t.Fatalf("missing peer error = %v, want ErrNoPeerSession", err)
	}
	if err := bot.SendCallSignalling(userId, nil); !errors.Is(err, ErrNilCallSignalling) {
		t.Fatalf("nil call error = %v, want ErrNilCallSignalling", err)
	}
}

// TestHeadlessRTCClientCallHandlerCanAnswerUnderLoad crosses the old bounded
// queue capacity while the first handler is blocked, then lets every handler
// synchronously answer through the client hub. The eager call/output pumps
// must keep that reentrant path free of deadlocks.
func TestHeadlessRTCClientCallHandlerCanAnswerUnderLoad(t *testing.T) {
	net := newClientTestNet(t, ss.DefaultSubscriberAging)
	bot, _ := startTestClient(t, net, "bot", nil)
	user, _ := startTestClient(t, net, "user", nil)
	const count = 2 * sessionChannelBuffer
	entered := make(chan struct{})
	release := make(chan struct{})
	handlerErr := make(chan error, 1)
	done := make(chan struct{})
	var first sync.Once
	var finished sync.Once
	var handled atomic.Int32
	user.HandleCallSignallingFunc(func(_ context.Context, _ ss.ChannelId, peer ss.SubscriberId, call *ss.ClientToClientCallEv) {
		first.Do(func() {
			close(entered)
			<-release
		})
		if err := user.SendCallSignalling(peer, call); err != nil {
			select {
			case handlerErr <- err:
			default:
			}
			return
		}
		if handled.Add(1) == count {
			finished.Do(func() { close(done) })
		}
	})
	botId := waitRegistered(t, bot)
	userId := waitRegistered(t, user)
	waitFor(t, "both load-test clients to hold a session", func() bool {
		return slices.Contains(bot.Peers(), userId) && slices.Contains(user.Peers(), botId)
	})
	call := &ss.ClientToClientCallEv{MimeVersion: "1.0", MimeType: "application/x-sip", Sip: &ss.ClientToClientCallSip{CallId: "load", Method: "INVITE", XCallStatus: "inviting"}}
	for i := 0; i < count; i++ {
		call.MsgId = ss.MsgId(fmt.Sprintf("load-%02d", i))
		if err := bot.SendCallSignalling(userId, call); err != nil {
			t.Fatalf("send %d: %v", i, err)
		}
		if i == 0 {
			select {
			case <-entered:
			case <-time.After(testTimeout):
				t.Fatal("the first call handler was not entered")
			}
		}
	}
	// Let the provider and client hub deliver the whole burst while the first
	// application callback is still blocked.
	time.Sleep(100 * time.Millisecond)
	close(release)
	select {
	case err := <-handlerErr:
		t.Fatalf("synchronous handler answer: %v", err)
	case <-done:
	case <-time.After(testTimeout):
		t.Fatalf("only %d/%d call handlers completed", handled.Load(), count)
	}
}

// returningNegotiator exits immediately to prove sess.out is not owned or
// closed by the negotiator now that call signalling shares it.
type returningNegotiator struct{}

func (returningNegotiator) Negotiate(context.Context, <-chan *ss.SignallingEvent, chan<- *ss.SignallingEvent) error {
	return nil
}

func TestPeerSessionAcceptsCallOutputAfterNegotiatorReturns(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sink := make(chan *ss.SignallingEvent, 1)
	sess := &peerSession{
		in:     make(chan *ss.SignallingEvent),
		out:    make(chan *ss.SignallingEvent, sessionChannelBuffer),
		ctx:    ctx,
		cancel: cancel,
	}
	done := make(chan struct{})
	go func() {
		sess.run(returningNegotiator{}, sink, testLogger(t))
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(testTimeout):
		t.Fatal("returning negotiator did not return")
	}
	ev := &ss.SignallingEvent{MsgId: "after-negotiator"}
	sess.out <- ev
	select {
	case got := <-sink:
		if got != ev {
			t.Fatalf("output = %p, want %p", got, ev)
		}
	case <-time.After(testTimeout):
		t.Fatal("output did not flow after the negotiator returned")
	}
}

// TestHeadlessRTCClientRegistersSubscriberId covers registration: an
// empty configured subscriber id is assigned by the SS from the automatic
// assignment range; a configured id is kept. When the run ends, the
// subscriber id goes with it.
func TestHeadlessRTCClientRegistersSubscriberId(t *testing.T) {
	net := newClientTestNet(t, ss.DefaultSubscriberAging)
	auto, stopAuto := startTestClient(t, net, "auto", nil)
	fixed, _ := startTestClient(t, net, "fixed", func(c *RTCClientConfiguration) {
		c.SubscriberId = "bot-fixed"
	})

	if id := waitRegistered(t, auto); id != "" {
		n, err := strconv.Atoi(string(id))
		if err != nil || n < 1000 || n >= 2000 {
			t.Fatalf("auto-assigned subscriber id is %q, want one in 1000-1999", id)
		}
	}
	if id := waitRegistered(t, fixed); id != "bot-fixed" {
		t.Fatalf("fixed subscriber id is %q, want %q", id, "bot-fixed")
	}

	stopAuto()
	waitFor(t, "the auto client's id to go with its run", func() bool {
		return auto.SubscriberId() == ""
	})
}

func readClientRegistration(t *testing.T, toSS <-chan *ss.SignallingEvent) *ss.SignallingEvent {
	t.Helper()
	select {
	case ev := <-toSS:
		if ev.C2SEv == nil || ev.C2SEv.Register == nil {
			t.Fatalf("outbound event = %+v, want registration", ev)
		}
		return ev
	case <-time.After(testTimeout):
		t.Fatal("timed out waiting for registration")
		return nil
	}
}

func assertRegistrationVisible(t *testing.T, ev *ss.SignallingEvent, want bool) {
	t.Helper()
	visible := ev.C2SEv.Register.Visible
	if visible == nil || *visible != want {
		t.Fatalf("registration visible = %v, want %v", visible, want)
	}
}

// TestHeadlessRTCClientSendsVisibilityOnEveryRun covers the effective
// registration value: nil configuration defaults to true, explicit values
// survive, and every reconnecting Run sends a non-nil value.
func TestHeadlessRTCClientSendsVisibilityOnEveryRun(t *testing.T) {
	explicitTrue, explicitFalse := true, false
	for _, tc := range []struct {
		name    string
		visible *bool
		want    bool
	}{
		{name: "default", want: true},
		{name: "explicit true", visible: &explicitTrue, want: true},
		{name: "explicit false", visible: &explicitFalse, want: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			c, err := NewHeadlessRTCClient(PerfectNegotiatorFactory, RTCClientConfiguration{
				SubscriberId:       "bot",
				Visible:            tc.visible,
				KeepAliveInterval:  time.Hour,
				MemberListInterval: time.Hour,
				ReplyTimeout:       time.Second,
				Logger:             testLogger(t),
			})
			if err != nil {
				t.Fatalf("NewHeadlessRTCClient: %v", err)
			}

			for runNumber := 1; runNumber <= 2; runNumber++ {
				ctx, cancel := context.WithCancel(context.Background())
				defer cancel()
				toSS := make(chan *ss.SignallingEvent, 16)
				fromSS := make(chan *ss.SignallingEvent)
				done := make(chan error, 1)
				go func() { done <- c.Run(ctx, fromSS, toSS) }()

				registration := readClientRegistration(t, toSS)
				assertRegistrationVisible(t, registration, tc.want)
				registrationID := registration.MsgId
				fromSS <- &ss.SignallingEvent{
					TTL:       ss.DefaultTTL,
					InReplyTo: &registrationID,
					S2CEv: &ss.SSToClientEv{RegisterResult: &ss.RegisterResult{
						ChannelId: ss.WellKnownChIdMain, SubscriberId: "bot", Visible: &tc.want,
					}},
				}
				if id := waitRegistered(t, c); id != "bot" {
					t.Fatalf("run %d subscriber id = %q, want bot", runNumber, id)
				}

				cancel()
				select {
				case err := <-done:
					if !errors.Is(err, context.Canceled) {
						t.Fatalf("run %d ended with %v, want context.Canceled", runNumber, err)
					}
				case <-time.After(testTimeout):
					t.Fatalf("run %d did not end after cancellation", runNumber)
				}
			}
		})
	}
}

func TestHeadlessRTCClientRejectsUnconfirmedInvisibility(t *testing.T) {
	requested := false
	c, err := NewHeadlessRTCClient(PerfectNegotiatorFactory, RTCClientConfiguration{
		SubscriberId:       "bot",
		Visible:            &requested,
		KeepAliveInterval:  time.Hour,
		MemberListInterval: time.Hour,
		ReplyTimeout:       time.Second,
		Logger:             testLogger(t),
	})
	if err != nil {
		t.Fatalf("NewHeadlessRTCClient: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	toSS := make(chan *ss.SignallingEvent, 16)
	fromSS := make(chan *ss.SignallingEvent)
	done := make(chan error, 1)
	go func() { done <- c.Run(ctx, fromSS, toSS) }()

	registration := readClientRegistration(t, toSS)
	assertRegistrationVisible(t, registration, false)
	registrationID := registration.MsgId
	// A legacy server accepts the unknown field but omits effective visibility.
	fromSS <- &ss.SignallingEvent{
		TTL:       ss.DefaultTTL,
		InReplyTo: &registrationID,
		S2CEv: &ss.SSToClientEv{RegisterResult: &ss.RegisterResult{
			ChannelId: ss.WellKnownChIdMain, SubscriberId: "bot",
		}},
	}
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "requested visibility") {
			t.Fatalf("Run error = %v, want unconfirmed visibility", err)
		}
	case <-time.After(testTimeout):
		t.Fatal("Run did not reject an unconfirmed invisible registration")
	}
}

// TestHeadlessRTCClientRegistrationRetryPreservesVisibility covers the
// second registration attempt after a configured-id conflict: it uses a fresh
// id but the same effective visibility as the rejected attempt.
func TestHeadlessRTCClientRegistrationRetryPreservesVisibility(t *testing.T) {
	visible := false
	c, err := NewHeadlessRTCClient(PerfectNegotiatorFactory, RTCClientConfiguration{
		SubscriberId:       "duplicate",
		Visible:            &visible,
		KeepAliveInterval:  time.Hour,
		MemberListInterval: time.Hour,
		ReplyTimeout:       time.Second,
		Logger:             testLogger(t),
	})
	if err != nil {
		t.Fatalf("NewHeadlessRTCClient: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	toSS := make(chan *ss.SignallingEvent, 16)
	fromSS := make(chan *ss.SignallingEvent)
	done := make(chan error, 1)
	go func() { done <- c.Run(ctx, fromSS, toSS) }()

	first := readClientRegistration(t, toSS)
	if got := first.C2SEv.Register.SubscriberId; got != "duplicate" {
		t.Fatalf("first subscriber id = %q, want duplicate", got)
	}
	assertRegistrationVisible(t, first, false)
	firstID := first.MsgId
	fromSS <- &ss.SignallingEvent{
		TTL:       ss.DefaultTTL,
		InReplyTo: &firstID,
		S2CEv: &ss.SSToClientEv{Err: &ss.SSToClientErrEv{
			ErrorCode: ss.ErrorCodeSubscriberIdIsRegistered, ErrorMsg: "duplicate id",
		}},
	}

	second := readClientRegistration(t, toSS)
	if got := second.C2SEv.Register.SubscriberId; got != "" {
		t.Fatalf("retry subscriber id = %q, want empty", got)
	}
	assertRegistrationVisible(t, second, false)
	secondID := second.MsgId
	fromSS <- &ss.SignallingEvent{
		TTL:       ss.DefaultTTL,
		InReplyTo: &secondID,
		S2CEv: &ss.SSToClientEv{RegisterResult: &ss.RegisterResult{
			ChannelId: ss.WellKnownChIdMain, SubscriberId: "1000", Visible: &visible,
		}},
	}
	if id := waitRegistered(t, c); id != "1000" {
		t.Fatalf("registered subscriber id = %q, want 1000", id)
	}

	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Run ended with %v, want context.Canceled", err)
		}
	case <-time.After(testTimeout):
		t.Fatal("Run did not end after cancellation")
	}
}

// TestHeadlessRTCClientRetriesRegistrationWithFreshId covers the
// registration retry: a configured subscriber id that is already
// registered to another tuple is retried once with an empty id, which the
// SS assigns from the automatic range — mirroring the browser client.
func TestHeadlessRTCClientRetriesRegistrationWithFreshId(t *testing.T) {
	net := newClientTestNet(t, ss.DefaultSubscriberAging)
	first, _ := startTestClient(t, net, "first", func(c *RTCClientConfiguration) {
		c.SubscriberId = "dup"
	})
	if id := waitRegistered(t, first); id != "dup" {
		t.Fatalf("first client's id is %q, want %q", id, "dup")
	}
	second, _ := startTestClient(t, net, "second", func(c *RTCClientConfiguration) {
		c.SubscriberId = "dup"
	})
	id := waitRegistered(t, second)
	n, err := strconv.Atoi(string(id))
	if err != nil || n < 1000 || n >= 2000 {
		t.Fatalf("second client's id is %q, want an assigned one in 1000-1999", id)
	}
}

func TestHeadlessRTCClientReplaysOfferReceivedBeforeRegistrationReply(t *testing.T) {
	const (
		self = ss.SubscriberId("2-self")
		peer = ss.SubscriberId("1-peer")
	)
	c, err := NewHeadlessRTCClient(PerfectNegotiatorFactory, RTCClientConfiguration{
		SubscriberId:       self,
		KeepAliveInterval:  time.Hour,
		MemberListInterval: time.Hour,
		ReplyTimeout:       time.Second,
		Logger:             testLogger(t),
	})
	if err != nil {
		t.Fatalf("NewHeadlessRTCClient: %v", err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	toSS := make(chan *ss.SignallingEvent, 16)
	fromSS := make(chan *ss.SignallingEvent)
	done := make(chan error, 1)
	go func() { done <- c.Run(ctx, fromSS, toSS) }()

	var registration *ss.SignallingEvent
	select {
	case registration = <-toSS:
	case <-time.After(testTimeout):
		t.Fatal("timed out waiting for registration")
	}
	if registration.C2SEv == nil || registration.C2SEv.Register == nil {
		t.Fatalf("first outbound event = %+v, want registration", registration)
	}

	probe, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("NewPeerConnection: %v", err)
	}
	defer probe.Close()
	if _, err := probe.CreateDataChannel("early-offer", nil); err != nil {
		t.Fatalf("CreateDataChannel: %v", err)
	}
	offer, err := probe.CreateOffer(nil)
	if err != nil {
		t.Fatalf("CreateOffer: %v", err)
	}

	// Eager CAM learning makes this ordering possible: the old registration
	// still routes the peer's offer to this new connection before its ack.
	fromSS <- &ss.SignallingEvent{
		TTL:   ss.DefaultTTL,
		MsgId: "early-offer",
		C2CEv: &ss.ClientToClientEv{
			ChannelId:      ss.WellKnownChIdMain,
			FromSubscriber: peer,
			ToSubscriber:   self,
			SessionDesc:    &offer,
		},
	}
	registrationID := registration.MsgId
	fromSS <- &ss.SignallingEvent{
		TTL:       ss.DefaultTTL,
		InReplyTo: &registrationID,
		S2CEv: &ss.SSToClientEv{RegisterResult: &ss.RegisterResult{
			ChannelId: ss.WellKnownChIdMain, SubscriberId: self,
		}},
	}

	if id := waitRegistered(t, c); id != self {
		t.Fatalf("registered subscriber id = %q, want %q", id, self)
	}
	waitFor(t, "the pre-registration offer to create its peer session", func() bool {
		return slices.Contains(c.Peers(), peer)
	})

	for {
		select {
		case ev := <-toSS:
			if ev.C2CEv == nil || ev.C2CEv.SessionDesc == nil ||
				ev.C2CEv.SessionDesc.Type != webrtc.SDPTypeAnswer {
				continue
			}
			if ev.C2CEv.FromSubscriber != self || ev.C2CEv.ToSubscriber != peer {
				t.Fatalf("answer addressing = %q -> %q, want %q -> %q",
					ev.C2CEv.FromSubscriber, ev.C2CEv.ToSubscriber, self, peer)
			}
			return // the buffered offer was applied, not merely used to allocate a session
		case err := <-done:
			t.Fatalf("Run ended before answering the early offer: %v", err)
		case <-time.After(testTimeout):
			t.Fatal("timed out waiting for the answer to the pre-registration offer")
		}
	}
}

// TestHeadlessRTCClientReconcilesMemberDropout runs a client and a peer
// on a provider with short aging, stops the peer, and expects the
// client's session to be torn down once the peer's registration ages out
// and the listing sweeps it.
func TestHeadlessRTCClientReconcilesMemberDropout(t *testing.T) {
	net := newClientTestNet(t, 300*time.Millisecond)
	bot, _ := startTestClient(t, net, "bot", nil)
	peer, stopPeer := startTestClient(t, net, "peer", nil)

	botId := waitRegistered(t, bot)
	peerId := waitRegistered(t, peer)
	waitFor(t, "bot to hold a session with the peer", func() bool {
		return slices.Contains(bot.Peers(), peerId)
	})
	waitFor(t, "the peer to hold a session with the bot", func() bool {
		return slices.Contains(peer.Peers(), botId)
	})

	stopPeer()
	waitFor(t, "bot to drop the departed peer's session", func() bool {
		return !slices.Contains(bot.Peers(), peerId)
	})
}

// TestHeadlessRTCClientLateHandlerRegistrationOnPoliteSide covers
// HandleDataChannel after sessions exist, on the polite side (the smaller
// subscriber id creates the channels): no channel exists while the polite
// side has no handler for the label; registering it creates the channel
// on the existing session and delivers it on both ends.
func TestHeadlessRTCClientLateHandlerRegistrationOnPoliteSide(t *testing.T) {
	net := newClientTestNet(t, ss.DefaultSubscriberAging)
	bot, _ := startTestClient(t, net, "bot", func(c *RTCClientConfiguration) {
		c.SubscriberId = "1-bot" // the smaller id: polite
	})
	user, _ := startTestClient(t, net, "user", func(c *RTCClientConfiguration) {
		c.SubscriberId = "2-user"
	})
	userProbe := newDCProbe()
	user.HandleDataChannel("dcmsg", userProbe.handler())

	botId := waitRegistered(t, bot)
	userId := waitRegistered(t, user)
	waitFor(t, "both clients to hold a session", func() bool {
		return slices.Contains(bot.Peers(), userId) && slices.Contains(user.Peers(), botId)
	})

	// The polite side has no handler for the label: nothing was created,
	// so nothing was negotiated.
	time.Sleep(200 * time.Millisecond)
	if !userProbe.empty() {
		t.Fatal("the user's handler was invoked before the polite side registered one")
	}

	botProbe := newDCProbe()
	bot.HandleDataChannel("dcmsg", botProbe.handler())

	botDC := botProbe.waitOpened(t, userId)
	userProbe.waitOpened(t, botId)
	if err := botDC.SendText("created late"); err != nil {
		t.Fatalf("bot SendText: %v", err)
	}
	userProbe.waitGot(t, botId, "created late")
}

// TestHeadlessRTCClientLateHandlerRegistrationOnImpoliteSide covers the
// mirror image: the impolite side keeps a channel announced for a label
// without a handler, and registering the handler later delivers the kept
// channel — no new channel is created.
func TestHeadlessRTCClientLateHandlerRegistrationOnImpoliteSide(t *testing.T) {
	net := newClientTestNet(t, ss.DefaultSubscriberAging)
	user, _ := startTestClient(t, net, "user", func(c *RTCClientConfiguration) {
		c.SubscriberId = "1-user" // the smaller id: polite
	})
	bot, _ := startTestClient(t, net, "bot", func(c *RTCClientConfiguration) {
		c.SubscriberId = "2-bot"
	})
	userProbe := newDCProbe()
	user.HandleDataChannel("dcmsg", userProbe.handler())

	userId := waitRegistered(t, user)
	botId := waitRegistered(t, bot)
	waitFor(t, "both clients to hold a session", func() bool {
		return slices.Contains(bot.Peers(), userId) && slices.Contains(user.Peers(), botId)
	})

	// The polite user's channel comes up; the impolite bot receives the
	// announcement but has no handler — and must not be dispatched one.
	userProbe.waitOpened(t, botId)
	time.Sleep(200 * time.Millisecond)
	botProbe := newDCProbe()
	if !botProbe.empty() {
		t.Fatal("the bot's handler was invoked before it was registered")
	}

	bot.HandleDataChannel("dcmsg", botProbe.handler())
	userDC := userProbe.waitOpened(t, botId)
	botProbe.waitOpened(t, userId)
	if err := userDC.SendText("announced early"); err != nil {
		t.Fatalf("user SendText: %v", err)
	}
	botProbe.waitGot(t, userId, "announced early")
}

// TestHeadlessRTCClientSurvivesGlare stages the offer collision through
// the whole client: the bot (polite) has a pending offer out when the
// peer (impolite, a scripted raw client — not a HeadlessRTCClient) sends
// its own offer. The bot's negotiator rolls back on the same peer
// connection, the session's channels survive without re-delivery, and the
// original connection carries data.
func TestHeadlessRTCClientSurvivesGlare(t *testing.T) {
	net := newClientTestNet(t, ss.DefaultSubscriberAging)
	bot, _ := startTestClient(t, net, "bot", func(c *RTCClientConfiguration) {
		c.SubscriberId = "1-bot" // the smaller id: polite — the one that yields
	})
	botProbe := newDCProbe()
	bot.HandleDataChannel("dcmsg", botProbe.handler())
	botId := waitRegistered(t, bot)

	// The raw peer: registers by hand and drives the wire protocol
	// directly, so the test controls the collision exactly.
	peerAddr, toSS, fromSS := net.connectWithAddress("peer")
	sendC2S := func(payload *ss.ClientToSSEv) {
		t.Helper()
		select {
		case toSS <- &ss.SignallingEvent{
			To:    net.prov.EPAddr(),
			MsgId: newMsgId(),
			C2SEv: payload,
		}:
		case <-net.ctx.Done():
			t.Fatal("net ended")
		}
	}
	sendC2C := func(payload *ss.ClientToClientEv) {
		t.Helper()
		payload.FromSubscriber = "2-peer"
		payload.ToSubscriber = botId
		payload.ChannelId = ss.WellKnownChIdMain
		select {
		case toSS <- &ss.SignallingEvent{
			To:    net.prov.EPAddr(),
			MsgId: newMsgId(),
			C2CEv: payload,
		}:
		case <-net.ctx.Done():
			t.Fatal("net ended")
		}
	}
	sendC2S(&ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
		SubscriberId: "2-peer",
		ChannelId:    ss.WellKnownChIdMain,
		Username:     "peer",
	}})

	peerPC, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatalf("NewPeerConnection: %v", err)
	}
	t.Cleanup(func() { _ = peerPC.Close() })
	announced := make(chan *webrtc.DataChannel, 8)
	peerPC.OnDataChannel(func(dc *webrtc.DataChannel) { announced <- dc })
	peerPC.OnICECandidate(func(candidate *webrtc.ICECandidate) {
		init := webrtc.ICECandidateInit{}
		if candidate != nil {
			init = candidate.ToJSON()
		}
		sendC2C(&ss.ClientToClientEv{RTCICECandidate: &init})
	})

	// One loop drains the raw peer's inbound events: session descriptions
	// are scripted by the steps below, candidates are applied as they come
	// (stale ones — from the bot's replaced connection — fail and are
	// ignored, by design).
	descs := make(chan *webrtc.SessionDescription, 8)
	go func() {
		for {
			select {
			case ev := <-fromSS:
				if handleClientTestARP(net, toSS, ev, "2-peer", peerAddr) {
					continue
				}
				if ev.C2CEv == nil || ev.C2CEv.FromSubscriber != botId {
					continue
				}
				switch {
				case ev.C2CEv.SessionDesc != nil:
					descs <- ev.C2CEv.SessionDesc
				case ev.C2CEv.RTCICECandidate != nil:
					_ = peerPC.AddICECandidate(*ev.C2CEv.RTCICECandidate)
				}
			case <-net.ctx.Done():
				return
			}
		}
	}()
	nextDesc := func() *webrtc.SessionDescription {
		t.Helper()
		select {
		case desc := <-descs:
			return desc
		case <-time.After(testTimeout):
			t.Fatal("timed out waiting for a session description from the bot")
			return nil
		}
	}

	// Step 1: the bot discovers the peer through the listing, creates its
	// channel, and sends an offer. The raw peer is impolite: it ignores
	// the offer and answers with its own — the collision.
	offer := nextDesc()
	if offer.Type != webrtc.SDPTypeOffer {
		t.Fatalf("the bot's first session description is %s, want an offer", offer.Type)
	}
	if _, err := peerPC.CreateDataChannel("raw", nil); err != nil {
		t.Fatalf("CreateDataChannel: %v", err)
	}
	theirOffer, err := peerPC.CreateOffer(nil)
	if err != nil {
		t.Fatalf("CreateOffer: %v", err)
	}
	if err := peerPC.SetLocalDescription(theirOffer); err != nil {
		t.Fatalf("SetLocalDescription: %v", err)
	}
	sendC2C(&ss.ClientToClientEv{SessionDesc: peerPC.LocalDescription()})

	// Step 2: the bot yields by rolling back and answers the colliding offer
	// on the original connection.
	answer := nextDesc()
	if answer.Type != webrtc.SDPTypeAnswer {
		t.Fatalf("the bot's reply to the collision is %s, want an answer", answer.Type)
	}
	if err := peerPC.SetRemoteDescription(*answer); err != nil {
		t.Fatalf("SetRemoteDescription(answer): %v", err)
	}

	// Step 3: the original connection preserves the session's channel.
	// Whether the bot re-offers it depends on pion's negotiation-needed
	// timing — data channels multiplex over the single SCTP m-line the
	// answer already established, so the channel opens either way.
	// Answer the re-offer when it comes.
	reofferWindow := time.After(500 * time.Millisecond)
	for done := false; !done; {
		select {
		case desc := <-descs:
			if desc.Type != webrtc.SDPTypeOffer {
				continue
			}
			if err := peerPC.SetRemoteDescription(*desc); err != nil {
				t.Fatalf("SetRemoteDescription(reoffer): %v", err)
			}
			reanswer, err := peerPC.CreateAnswer(nil)
			if err != nil {
				t.Fatalf("CreateAnswer: %v", err)
			}
			if err := peerPC.SetLocalDescription(reanswer); err != nil {
				t.Fatalf("SetLocalDescription(reanswer): %v", err)
			}
			sendC2C(&ss.ClientToClientEv{SessionDesc: peerPC.LocalDescription()})
		case <-reofferWindow:
			done = true
		}
	}

	// Rollback preserves the session's original channel, so the handler is
	// invoked only once rather than being re-delivered a replacement channel.
	botProbe.waitCalls(t, "2-peer", 1)

	// And the original connection carries data end to end.
	var peerDC *webrtc.DataChannel
	select {
	case peerDC = <-announced:
		if peerDC.Label() != "dcmsg" {
			t.Fatalf("the announced channel is %q, want %q", peerDC.Label(), "dcmsg")
		}
	case <-time.After(testTimeout):
		t.Fatal("timed out waiting for the bot's preserved channel")
	}
	opened := make(chan struct{})
	peerDC.OnOpen(func() { close(opened) })
	gotEcho := make(chan string, 1)
	peerDC.OnMessage(func(msg webrtc.DataChannelMessage) {
		if msg.IsString {
			gotEcho <- string(msg.Data)
		}
	})
	select {
	case <-opened:
	case <-time.After(testTimeout):
		t.Fatal("timed out waiting for the announced channel to open")
	}
	if err := peerDC.SendText("survived the glare"); err != nil {
		t.Fatalf("peer SendText: %v", err)
	}
	botProbe.waitGot(t, "2-peer", "survived the glare")
	select {
	case text := <-gotEcho:
		if text != "echo:survived the glare" {
			t.Fatalf("echo is %q, want %q", text, "echo:survived the glare")
		}
	case <-time.After(testTimeout):
		t.Fatal("timed out waiting for the bot's echo")
	}
}

// TestNewHeadlessRTCClientRejectsMisuse covers the constructor guard, the
// Run channel guard, and the http.ServeMux-style panics of
// HandleDataChannel.
func TestNewHeadlessRTCClientRejectsMisuse(t *testing.T) {
	if _, err := NewHeadlessRTCClient(nil, RTCClientConfiguration{}); !errors.Is(err, ErrNilNegotiatorFactory) {
		t.Fatalf("nil factory: got %v, want %v", err, ErrNilNegotiatorFactory)
	}

	c, err := NewHeadlessRTCClient(PerfectNegotiatorFactory, RTCClientConfiguration{})
	if err != nil {
		t.Fatalf("NewHeadlessRTCClient: %v", err)
	}
	if err := c.Run(context.Background(), nil, nil); !errors.Is(err, ErrNilSignallingChannels) {
		t.Fatalf("nil channels: got %v, want %v", err, ErrNilSignallingChannels)
	}

	noop := func(context.Context, ss.ChannelId, ss.SubscriberId, *webrtc.DataChannel) {}
	c.HandleDataChannelFunc("dcmsg", noop)
	assertPanics(t, "a duplicate label registration", func() { c.HandleDataChannelFunc("dcmsg", noop) })
	assertPanics(t, "a nil handler", func() { c.HandleDataChannel("dcbin", nil) })
	if err := c.SendCallSignalling("nobody", &ss.ClientToClientCallEv{}); !errors.Is(err, ErrNoSignallingConnection) {
		t.Fatalf("send without Run: got %v, want ErrNoSignallingConnection", err)
	}
	callNoop := func(context.Context, ss.ChannelId, ss.SubscriberId, *ss.ClientToClientCallEv) {}
	c.HandleCallSignallingFunc(callNoop)
	assertPanics(t, "a duplicate call handler", func() { c.HandleCallSignallingFunc(callNoop) })
	assertPanics(t, "a nil call handler", func() { c.HandleCallSignalling(nil) })
}

// TestHeadlessRTCClientRunIsSingleFlight covers the double-Run guard.
func TestHeadlessRTCClientRunIsSingleFlight(t *testing.T) {
	net := newClientTestNet(t, ss.DefaultSubscriberAging)
	c, _ := startTestClient(t, net, "bot", nil)
	waitRegistered(t, c)

	toSS, fromSS := net.connect("intruder")
	if err := c.Run(context.Background(), fromSS, toSS); !errors.Is(err, ErrAlreadyRunning) {
		t.Fatalf("second Run: got %v, want %v", err, ErrAlreadyRunning)
	}
}

func TestHeadlessRTCClientRunRejectsLostMembership(t *testing.T) {
	for _, code := range []ss.ErrorCode{ss.ErrorCodeSubscriberNotFound, ss.ErrorCodeChannelNotFound} {
		t.Run(fmt.Sprintf("error-code-%d", code), func(t *testing.T) {
			c, err := NewHeadlessRTCClient(PerfectNegotiatorFactory, RTCClientConfiguration{
				KeepAliveInterval:  20 * time.Millisecond,
				MemberListInterval: time.Hour,
				ReplyTimeout:       time.Second,
				Logger:             testLogger(t),
			})
			if err != nil {
				t.Fatalf("NewHeadlessRTCClient: %v", err)
			}
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			toSS := make(chan *ss.SignallingEvent, 16)
			fromSS := make(chan *ss.SignallingEvent, 8)
			done := make(chan error, 1)
			go func() { done <- c.Run(ctx, fromSS, toSS) }()

			nextOutbound := func() *ss.SignallingEvent {
				t.Helper()
				select {
				case ev := <-toSS:
					return ev
				case <-time.After(testTimeout):
					t.Fatal("timed out waiting for client signalling")
					return nil
				}
			}
			registration := nextOutbound()
			if registration.C2SEv == nil || registration.C2SEv.Register == nil {
				t.Fatalf("first event=%+v, want registration", registration)
			}
			registrationID := registration.MsgId
			fromSS <- &ss.SignallingEvent{
				TTL:       ss.DefaultTTL,
				InReplyTo: &registrationID,
				S2CEv: &ss.SSToClientEv{RegisterResult: &ss.RegisterResult{
					ChannelId: ss.WellKnownChIdMain, SubscriberId: "bot",
				}},
			}

			var keepAliveIDs []ss.MsgId
			for len(keepAliveIDs) < 17 {
				ev := nextOutbound()
				if ev.C2SEv != nil && ev.C2SEv.ChannelKeepAlive != nil {
					keepAliveIDs = append(keepAliveIDs, ev.MsgId)
				}
			}

			// The same error code for an unrelated c2c write (for example, its target
			// left) must not tear down this client's own registration.
			unrelatedID := ss.MsgId("unrelated-c2c")
			fromSS <- &ss.SignallingEvent{
				TTL:       ss.DefaultTTL,
				InReplyTo: &unrelatedID,
				S2CEv: &ss.SSToClientEv{Err: &ss.SSToClientErrEv{
					ErrorCode: ss.ErrorCodeSubscriberNotFound, ErrorMsg: "to subscriber not found",
				}},
			}
			select {
			case err := <-done:
				t.Fatalf("unrelated c2c error ended Run: %v", err)
			case <-time.After(30 * time.Millisecond):
			}

			// K1's failure remains authoritative even after enough later requests
			// to exceed any fixed correlation-history window.
			fromSS <- &ss.SignallingEvent{
				TTL:       ss.DefaultTTL,
				InReplyTo: &keepAliveIDs[0],
				S2CEv: &ss.SSToClientEv{Err: &ss.SSToClientErrEv{
					ErrorCode: code, ErrorMsg: "membership is gone",
				}},
			}
			select {
			case err := <-done:
				if err == nil || errors.Is(err, context.DeadlineExceeded) {
					t.Fatalf("Run error=%v, want lost membership to trigger an outer reconnect", err)
				}
			case <-time.After(200 * time.Millisecond):
				t.Fatal("delayed keepalive membership error was logged but never re-registered")
			}
		})
	}
}

// TestHeadlessRTCClientRunEndsWhenInputCloses covers the clean end: the
// provider shuts down, the inbound channel closes, and Run returns nil.
func TestHeadlessRTCClientRunEndsWhenInputCloses(t *testing.T) {
	net := newClientTestNet(t, ss.DefaultSubscriberAging)
	toSS, fromSS := net.connect("bot")
	c, err := NewHeadlessRTCClient(PerfectNegotiatorFactory, RTCClientConfiguration{
		KeepAliveInterval:  50 * time.Millisecond,
		MemberListInterval: 50 * time.Millisecond,
		ReplyTimeout:       2 * time.Second,
		Logger:             testLogger(t),
	})
	if err != nil {
		t.Fatalf("NewHeadlessRTCClient: %v", err)
	}
	done := make(chan error, 1)
	go func() { done <- c.Run(context.Background(), fromSS, toSS) }()
	waitRegistered(t, c)

	net.prov.Shutdown()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Run returned %v, want nil on a clean shutdown", err)
		}
	case <-time.After(testTimeout):
		t.Fatal("Run did not return after the provider shut down")
	}
	waitFor(t, "the subscriber id to go with the run", func() bool {
		return c.SubscriberId() == ""
	})
}
