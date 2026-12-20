package websocket_ss

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	cryptorand "crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"

	"personal-site/pkg/models/ss"
	pkgsession "personal-site/pkg/session"
	pkgutils "personal-site/pkg/utils"
)

type webTransportIntegrationServer struct {
	ctx       context.Context
	cancel    context.CancelFunc
	tickets   *TicketActor
	url       string
	origin    string
	certPool  *x509.CertPool
	wsServer  *httptest.Server
	wtServer  *webtransport.Server
	udp       net.PacketConn
	serveDone chan error
	returned  chan struct{}
}

func newLoopbackCertificate(t *testing.T) (tls.Certificate, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), cryptorand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "localhost"},
		NotBefore:    now.Add(-time.Minute), NotAfter: now.Add(24 * time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames: []string{"localhost"}, IPAddresses: []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")},
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(cryptorand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	certificate, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(certificate)
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, pool
}

func startWebTransportIntegrationServer(t *testing.T) *webTransportIntegrationServer {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	sm := pkgsession.NewOnMemorySessionManager()
	provider := ss.NewSimpleOnMemorySSProvider(testProviderAddr)
	inMsg := make(chan *ss.SignallingEvent, inMsgBufferSize)
	outMsg := make(chan *ss.SignallingEvent, outMsgBufferSize)
	sw := NewSwitch(NewChannelPort(provider.EPAddr(), inMsg, outMsg))
	hub := NewWebSocketSSHandler(ctx, sw, sm)
	go provider.Run(ctx, inMsg, outMsg)

	// The WS listener deliberately shares the exact same hub/Switch/Provider.
	wsHandler := pkgsession.WithSessionId(hub, sm)
	wsServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		withTestSessionHeaders(w, r, wsHandler)
	}))

	certificate, pool := newLoopbackCertificate(t)
	udp, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	h3 := &http3.Server{
		Addr:      udp.LocalAddr().String(),
		TLSConfig: http3.ConfigureTLSConfig(&tls.Config{Certificates: []tls.Certificate{certificate}}),
		QUICConfig: &quic.Config{
			EnableDatagrams: true, EnableStreamResetPartialDelivery: true,
		},
	}
	wtServer := &webtransport.Server{H3: h3}
	tickets := NewTicketActor(ctx)
	wtHandler := NewWebTransportSSHandler(hub, tickets, wtServer)
	s := &webTransportIntegrationServer{
		ctx: ctx, cancel: cancel, tickets: tickets, url: "https://" + udp.LocalAddr().String() + "/api/ss/wt",
		origin: "https://" + udp.LocalAddr().String(), certPool: pool, wsServer: wsServer,
		wtServer: wtServer, udp: udp, serveDone: make(chan error, 1), returned: make(chan struct{}, 16),
	}
	mux := http.NewServeMux()
	mux.Handle("/api/ss/wt", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		wtHandler.ServeHTTP(w, r)
		s.returned <- struct{}{}
	}))
	h3.Handler = mux
	go func() { s.serveDone <- wtServer.Serve(udp) }()
	t.Cleanup(func() {
		cancel()
		_ = wtServer.Close()
		_ = udp.Close()
		wsServer.Close()
		provider.Shutdown()
		select {
		case <-s.serveDone:
		case <-time.After(2 * time.Second):
			t.Error("WebTransport test server did not stop")
		}
	})
	return s
}

func withTestSessionHeaders(w http.ResponseWriter, r *http.Request, next http.Handler) {
	requestCtx := r.Context()
	if value := r.Header.Get(testUserIdHeader); value != "" {
		requestCtx = context.WithValue(requestCtx, pkgutils.CtxKeySubjectId, value)
	}
	if value := r.Header.Get(testUserSessionIdHeader); value != "" {
		requestCtx = context.WithValue(requestCtx, pkgutils.CtxKeySessionId, value)
	}
	if value := r.Header.Get(testUsernameHeader); value != "" {
		requestCtx = context.WithValue(requestCtx, pkgutils.CtxKeyUsername, value)
	}
	if value := r.Header.Get(testEmailHeader); value != "" {
		requestCtx = context.WithValue(requestCtx, pkgutils.CtxKeyEmail, value)
	}
	next.ServeHTTP(w, r.WithContext(requestCtx))
}

type webTransportTestClient struct {
	transport *webtransport.Transport
	session   *webtransport.Session
	stream    *webtransport.Stream
}

func (s *webTransportIntegrationServer) dial(t *testing.T, identity TicketIdentity) *webTransportTestClient {
	t.Helper()
	issued, err := s.tickets.Issue(s.ctx, identity)
	if err != nil {
		t.Fatal(err)
	}
	return s.dialTicket(t, issued.Ticket, s.origin, []string{WebTransportApplicationProtocol})
}

func (s *webTransportIntegrationServer) dialTicket(t *testing.T, ticket, origin string, protocols []string) *webTransportTestClient {
	t.Helper()
	transport := &webtransport.Transport{
		TLSClientConfig:      &tls.Config{RootCAs: s.certPool, MinVersion: tls.VersionTLS12},
		QUICConfig:           &quic.Config{EnableDatagrams: true, EnableStreamResetPartialDelivery: true},
		ApplicationProtocols: protocols,
	}
	header := http.Header{"Authorization": []string{"Bearer " + ticket}}
	if origin != "" {
		header.Set("Origin", origin)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	response, session, err := transport.Dial(ctx, s.url, header)
	if err != nil {
		t.Fatalf("real WebTransport Dial: %v (response %+v)", err, response)
	}
	stream, err := session.OpenStreamSync(ctx)
	if err != nil {
		t.Fatalf("open real WebTransport stream: %v", err)
	}
	// webtransport-go emits the WebTransport stream header on the first Write,
	// including a zero-length write. Browsers send it when the stream is opened.
	// Flush only that transport header here; no application frame is sent.
	if _, err := stream.Write(nil); err != nil {
		t.Fatalf("flush WebTransport stream header: %v", err)
	}
	client := &webTransportTestClient{transport: transport, session: session, stream: stream}
	t.Cleanup(func() {
		_ = stream.Close()
		_ = session.CloseWithError(0, "")
		_ = transport.Close()
	})
	return client
}

func (c *webTransportTestClient) readEvent(t *testing.T) *ss.SignallingEvent {
	t.Helper()
	_ = c.stream.SetReadDeadline(time.Now().Add(3 * time.Second))
	data, err := readWebTransportFrame(c.stream)
	if err != nil {
		t.Fatalf("read WebTransport frame: %v", err)
	}
	var event ss.SignallingEvent
	if err := json.Unmarshal(data, &event); err != nil {
		t.Fatalf("decode WebTransport event %q: %v", data, err)
	}
	return &event
}

func (c *webTransportTestClient) writeEvent(t *testing.T, event *ss.SignallingEvent) {
	t.Helper()
	out := event.DeepCopy()
	if out.TTL == 0 {
		out.TTL = ss.DefaultTTL
	}
	if (out.C2SEv != nil || out.C2CEv != nil) && out.To.IsZero() {
		out.To = testProviderAddr
	}
	data, err := json.Marshal(out)
	if err != nil {
		t.Fatal(err)
	}
	_ = c.stream.SetWriteDeadline(time.Now().Add(3 * time.Second))
	if err := writeWebTransportFrame(c.stream, data); err != nil {
		t.Fatalf("write WebTransport event: %v", err)
	}
}

func (c *webTransportTestClient) register(t *testing.T, id, channel, username string) *ss.SignallingEvent {
	t.Helper()
	c.writeEvent(t, &ss.SignallingEvent{MsgId: ss.MsgId("register-" + id), C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
		SubscriberId: ss.SubscriberId(id), ChannelId: ss.ChannelId(channel), Username: username,
	}}})
	ack := c.readEvent(t)
	if ack.S2CEv == nil || ack.S2CEv.Err != nil {
		t.Fatalf("WebTransport registration = %+v, want success", ack)
	}
	return ack
}

func TestRealWebTransportHelloAndAuthenticatedIdentity(t *testing.T) {
	server := startWebTransportIntegrationServer(t)
	client := server.dial(t, TicketIdentity{
		SubjectId: "wt-user", SessionId: "wt-session", Username: "real-name", Email: " User@Example.TEST ",
	})
	if got := client.session.SessionState().ApplicationProtocol; got != WebTransportApplicationProtocol {
		t.Fatalf("application protocol = %q, want %q", got, WebTransportApplicationProtocol)
	}
	hello := client.readEvent(t)
	if hello.S2CEv == nil || hello.S2CEv.Endpoint == nil || hello.To.UserId != "wt-user" ||
		hello.To.UserSessionId != "wt-session" || hello.To.LinkId == "" || *hello.S2CEv.Endpoint != hello.To {
		t.Fatalf("first WebTransport frame = %+v, want connection-local authenticated hello", hello)
	}
	ack := client.register(t, "forged-subscriber", string(ss.WellKnownChIdSIP), "forged-name")
	if ack.S2CEv.RegisterResult == nil || ack.S2CEv.RegisterResult.SubscriberId != "user@example.test" {
		t.Fatalf("identity registration = %+v, want stamped email identity", ack.S2CEv)
	}
	if ack.To != hello.To {
		t.Fatalf("registration destination = %+v, want WT hello endpoint %+v", ack.To, hello.To)
	}
}

func TestRealWebTransportAndWebSocketShareProviderRelay(t *testing.T) {
	server := startWebTransportIntegrationServer(t)
	wt := server.dial(t, TicketIdentity{SubjectId: "wt-user", SessionId: "wt-session", Username: "wt-real"})
	wtHello := wt.readEvent(t)
	wt.register(t, "wt", string(ss.WellKnownChIdMain), "forged")
	ws, wsEndpoint := dial(t, server.wsServer, "ws-user", "ws-session", "ws-real")
	mustRegister(t, ws, "ws", "forged")

	wt.writeEvent(t, &ss.SignallingEvent{MsgId: "wt-to-ws", C2CEv: &ss.ClientToClientEv{
		ChannelId: ss.WellKnownChIdMain, FromSubscriber: "wt", ToSubscriber: "ws", Opaque: `{"plain":"signalling-event"}`,
	}})
	wtARP := wt.readEvent(t)
	wsARP := readEvent(t, ws)
	if wtARP.MsgId != wsARP.MsgId || wtARP.Broadcast == nil || wtARP.Broadcast.ARP == nil {
		t.Fatalf("mixed-transport ARP requests = %+v / %+v", wtARP, wsARP)
	}
	request := wsARP.Broadcast.ARP
	replyTo := wsARP.From
	inReplyTo := wsARP.MsgId
	writeEvent(t, ws, &ss.SignallingEvent{To: replyTo, MsgId: "ws-arp-reply", InReplyTo: &inReplyTo, Broadcast: &ss.BroadcastEv{ARP: &ss.ARPEv{
		Operation: ss.ARPOperationReply, ChannelId: request.SenderChannelId, SubscriberId: request.SenderSubscriberId,
		SenderChannelId: request.ChannelId, SenderSubscriberId: request.SubscriberId, EPAddr: &wsEndpoint,
	}}})
	relayed := readEvent(t, ws)
	if relayed.C2CEv == nil || relayed.C2CEv.Opaque != `{"plain":"signalling-event"}` ||
		relayed.C2CEv.FromUserId != "wt-user" || relayed.To != wsEndpoint {
		t.Fatalf("WS received mixed-transport relay = %+v, want stamped WT event", relayed)
	}
	if wtHello.To.LinkId == "" {
		t.Fatal("WT connection did not receive a unique link id")
	}
}

func TestRealWebTransportMalformedJSONIsSkipped(t *testing.T) {
	server := startWebTransportIntegrationServer(t)
	client := server.dial(t, TicketIdentity{SubjectId: "user", SessionId: "session", Username: "name"})
	client.readEvent(t)
	registrationEvent := registerEvent("after-malformed", "subscriber", "claimed")
	registrationEvent.To = testProviderAddr
	registrationEvent.TTL = ss.DefaultTTL
	registration, err := json.Marshal(registrationEvent)
	if err != nil {
		t.Fatal(err)
	}
	wire := append(framedPayload([]byte(`{"not-json"`)), framedPayload(registration)...)
	for len(wire) > 0 {
		n := min(3, len(wire))
		if _, err := client.stream.Write(wire[:n]); err != nil {
			t.Fatal(err)
		}
		wire = wire[n:]
	}
	ack := client.readEvent(t)
	if ack.InReplyTo == nil || *ack.InReplyTo != "after-malformed" || ack.S2CEv == nil || ack.S2CEv.Err != nil {
		t.Fatalf("event after malformed JSON = %+v, want successful registration", ack)
	}
}

func TestRealWebTransportFrameErrorsCloseSession(t *testing.T) {
	server := startWebTransportIntegrationServer(t)
	oversize := make([]byte, 4)
	oversize[3] = 1
	// 0x00100001 is exactly one byte over the 1 MiB limit.
	oversize[1] = 0x10
	for _, tc := range []struct {
		name       string
		wire       []byte
		closeWrite bool
	}{
		{name: "empty", wire: make([]byte, 4)},
		{name: "over limit", wire: oversize},
		{name: "invalid UTF-8", wire: framedPayload([]byte{0xff})},
		{name: "truncated header", wire: []byte{0, 0}, closeWrite: true},
		{name: "truncated body", wire: []byte{0, 0, 0, 4, '{', '}'}, closeWrite: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			client := server.dial(t, TicketIdentity{SubjectId: "user-" + tc.name, SessionId: "session", Username: "name"})
			client.readEvent(t)
			if _, err := client.stream.Write(tc.wire); err != nil {
				t.Fatal(err)
			}
			if tc.closeWrite {
				_ = client.stream.Close()
			}
			select {
			case <-client.session.Context().Done():
			case <-time.After(3 * time.Second):
				t.Fatal("framing violation did not close the real WebTransport session")
			}
		})
	}
}

func TestRealWebTransportCloseBeforeStreamReleasesAccept(t *testing.T) {
	server := startWebTransportIntegrationServer(t)
	issued, err := server.tickets.Issue(server.ctx, TicketIdentity{SubjectId: "user", SessionId: "session"})
	if err != nil {
		t.Fatal(err)
	}
	transport := &webtransport.Transport{
		TLSClientConfig: &tls.Config{RootCAs: server.certPool}, QUICConfig: &quic.Config{EnableDatagrams: true, EnableStreamResetPartialDelivery: true},
		ApplicationProtocols: []string{WebTransportApplicationProtocol},
	}
	defer transport.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, session, err := transport.Dial(ctx, server.url, http.Header{"Authorization": []string{"Bearer " + issued.Ticket}})
	if err != nil {
		t.Fatal(err)
	}
	if err := session.CloseWithError(0, "normal close before first stream"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-server.returned:
	case <-time.After(3 * time.Second):
		t.Fatal("server AcceptStream remained blocked after normal close")
	}
}

func TestWebTransportHandlerRejectsBeforeUpgrade(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	now := time.Now()
	actor := newTicketActor(ctx, func() time.Time { return now }, cryptorand.Reader)
	hub := &WebSocketSSHandler{}
	server := &webtransport.Server{}
	handler := NewWebTransportSSHandler(hub, actor, server)
	handler.CheckOrigin = CheckOriginAllowing([]string{"https://allowed.example"})
	issued, err := actor.Issue(ctx, TicketIdentity{SubjectId: "user", SessionId: "session"})
	if err != nil {
		t.Fatal(err)
	}

	request := func(ticket, origin string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodConnect, "/api/ss/wt", nil)
		r.Host = "server.example"
		if ticket != "" {
			r.Header.Set("Authorization", "Bearer "+ticket)
		}
		if origin != "" {
			r.Header.Set("Origin", origin)
		}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		return w
	}
	if got := request("", "").Code; got != http.StatusUnauthorized {
		t.Fatalf("missing ticket status = %d, want 401", got)
	}
	if got := request(issued.Ticket, "https://evil.example").Code; got != http.StatusForbidden {
		t.Fatalf("bad Origin status = %d, want 403", got)
	}
	// Origin rejection happens before redemption and does not burn a ticket.
	if _, err := actor.Redeem(ctx, issued.Ticket); err != nil {
		t.Fatalf("Origin rejection consumed ticket: %v", err)
	}
	now = now.Add(WebTransportTicketTTL)
	expired, err := actor.Issue(ctx, TicketIdentity{SubjectId: "user", SessionId: "session"})
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(WebTransportTicketTTL)
	if got := request(expired.Ticket, "https://allowed.example").Code; got != http.StatusUnauthorized {
		t.Fatalf("expired ticket status = %d, want 401", got)
	}
}

func TestRealWebTransportNormalCloseStopsPortReadAndWrite(t *testing.T) {
	certificate, pool := newLoopbackCertificate(t)
	udp, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	h3 := &http3.Server{
		TLSConfig: http3.ConfigureTLSConfig(&tls.Config{Certificates: []tls.Certificate{certificate}}),
		QUICConfig: &quic.Config{
			EnableDatagrams: true, EnableStreamResetPartialDelivery: true,
		},
	}
	server := &webtransport.Server{H3: h3, ApplicationProtocols: []string{WebTransportApplicationProtocol}}
	type lifecycle struct {
		readDone  chan error
		writeDone chan struct{}
	}
	attached := make(chan lifecycle, 1)
	mux := http.NewServeMux()
	mux.HandleFunc("/api/ss/wt", func(w http.ResponseWriter, r *http.Request) {
		session, err := server.Upgrade(w, r)
		if err != nil {
			return
		}
		stream, err := session.AcceptStream(context.Background())
		if err != nil {
			return
		}
		port := NewWebTransportPort(session, stream, ss.EPAddr{UserId: "user", UserSessionId: "session"}, "", "", 0)
		current := lifecycle{readDone: make(chan error, 1), writeDone: make(chan struct{})}
		attached <- current
		go func() {
			_, err := port.ReadEvent()
			current.readDone <- err
			// This is the same hub cleanup action taken after RunInput returns.
			port.CloseQueue()
		}()
		go func() {
			port.WritePump(context.Background())
			close(current.writeDone)
		}()
	})
	h3.Handler = mux
	serveDone := make(chan error, 1)
	go func() { serveDone <- server.Serve(udp) }()
	t.Cleanup(func() {
		_ = server.Close()
		_ = udp.Close()
		select {
		case <-serveDone:
		case <-time.After(2 * time.Second):
			t.Error("raw WebTransport server did not stop")
		}
	})

	transport := &webtransport.Transport{
		TLSClientConfig: &tls.Config{RootCAs: pool}, QUICConfig: &quic.Config{EnableDatagrams: true, EnableStreamResetPartialDelivery: true},
		ApplicationProtocols: []string{WebTransportApplicationProtocol},
	}
	defer transport.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	url := "https://" + udp.LocalAddr().String() + "/api/ss/wt"
	_, session, err := transport.Dial(ctx, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	stream, err := session.OpenStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := stream.Write(nil); err != nil {
		t.Fatal(err)
	}
	var current lifecycle
	select {
	case current = <-attached:
	case <-time.After(3 * time.Second):
		t.Fatal("server did not attach the real WebTransport stream")
	}
	if err := stream.Close(); err != nil {
		t.Fatal(err)
	}
	if err := session.CloseWithError(0, "normal client close"); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-current.readDone:
		if err == nil {
			t.Error("server ReadEvent returned nil error on closed stream")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("server ReadEvent remained blocked after normal close")
	}
	select {
	case <-current.writeDone:
	case <-time.After(3 * time.Second):
		t.Fatal("server WritePump remained blocked after normal close")
	}
}
