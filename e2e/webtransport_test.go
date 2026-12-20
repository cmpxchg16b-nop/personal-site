package e2e

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	cryptorand "crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/quic-go/quic-go"
	"github.com/quic-go/webtransport-go"
)

type synchronizedOutput struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (b *synchronizedOutput) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.Write(p)
}

func (b *synchronizedOutput) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.String()
}

type webTransportBinaryFixture struct {
	baseURL  string
	certPool *x509.CertPool
	client   *http.Client
	output   *synchronizedOutput
}

func writeBinaryWebTransportCertificate(t *testing.T) (string, string, *x509.CertPool) {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), cryptorand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "localhost"},
		NotBefore: now.Add(-time.Minute), NotAfter: now.Add(24 * time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames: []string{"localhost"}, IPAddresses: []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")},
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(cryptorand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	certFile := filepath.Join(dir, "loopback-cert.pem")
	keyFile := filepath.Join(dir, "loopback-key.pem")
	if err := os.WriteFile(certFile, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(keyFile, pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}), 0o600); err != nil {
		t.Fatal(err)
	}
	certificate, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	pool := x509.NewCertPool()
	pool.AddCert(certificate)
	return certFile, keyFile, pool
}

func startWebTransportBinary(t *testing.T) *webTransportBinaryFixture {
	t.Helper()
	// Reserve one numeric port on both protocols while both sockets are open,
	// then release them immediately before the real server binds them.
	tcp, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := tcp.Addr().(*net.TCPAddr).Port
	udp, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.ParseIP("127.0.0.1"), Port: port})
	if err != nil {
		tcp.Close()
		t.Fatal(err)
	}
	addr := tcp.Addr().String()
	if err := tcp.Close(); err != nil {
		t.Fatal(err)
	}
	if err := udp.Close(); err != nil {
		t.Fatal(err)
	}
	certFile, keyFile, pool := writeBinaryWebTransportCertificate(t)
	output := &synchronizedOutput{}
	cmd := exec.Command(serverBin,
		"serve", "--addr", addr, "--webtransport-addr", addr, "--https",
		"--tls-cert-file", certFile, "--tls-key-file", keyFile,
	)
	cmd.Env = append(os.Environ(), "JWT_SECRET=personal-site-e2e-secret")
	cmd.Stdout = output
	cmd.Stderr = output
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	var waitErr error
	done := make(chan struct{})
	go func() {
		waitErr = cmd.Wait()
		close(done)
	}()
	t.Cleanup(func() {
		select {
		case <-done:
			if waitErr != nil {
				t.Errorf("real server exited: %v", waitErr)
			}
			if t.Failed() {
				t.Logf("server output:\n%s", output.String())
			}
			return
		default:
		}
		_ = cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-done:
			if waitErr != nil {
				t.Errorf("real server graceful shutdown: %v", waitErr)
			}
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
			<-done
			t.Error("real server did not stop after SIGTERM")
		}
		if t.Failed() {
			t.Logf("server output:\n%s", output.String())
		}
	})

	baseURL := "https://" + addr
	client := &http.Client{
		Timeout:   5 * time.Second,
		Transport: &http.Transport{TLSClientConfig: &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12}},
	}
	deadline := time.Now().Add(10 * time.Second)
	for {
		select {
		case <-done:
			t.Fatalf("server exited before HTTPS readiness: %v\n%s", waitErr, output.String())
		default:
		}
		response, err := client.Get(baseURL + "/api/healthz")
		if err == nil {
			response.Body.Close()
			if response.StatusCode == http.StatusOK {
				break
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("HTTPS server readiness: %v\n%s", err, output.String())
		}
		time.Sleep(25 * time.Millisecond)
	}

	// Exercise the actual HEALTHCHECK subcommand, including its explicit trust
	// of this short-lived loopback certificate rather than insecure TLS.
	probe := exec.Command(serverBin,
		"serve", "--addr", addr, "--https", "--tls-cert-file", certFile, "--healthz-probe",
	)
	if output, err := probe.CombinedOutput(); err != nil {
		t.Fatalf("self-signed HTTPS health probe: %v\n%s", err, output)
	}
	return &webTransportBinaryFixture{baseURL: baseURL, certPool: pool, client: client, output: output}
}

func requestBinaryWebTransportTicket(t *testing.T, fixture *webTransportBinaryFixture, jwt string) (string, time.Time) {
	t.Helper()
	request, err := http.NewRequest(http.MethodPost, fixture.baseURL+"/api/ss/wt/ticket", nil)
	if err != nil {
		t.Fatal(err)
	}
	if jwt != "" {
		request.Header.Set("Authorization", "Bearer "+jwt)
	}
	response, err := fixture.client.Do(request)
	if err != nil {
		t.Fatal(err)
	}
	defer response.Body.Close()
	if jwt == "" {
		if response.StatusCode != http.StatusUnauthorized {
			t.Fatalf("unauthenticated ticket POST = %s, want 401", response.Status)
		}
		return "", time.Time{}
	}
	if response.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(response.Body)
		t.Fatalf("ticket POST = %s: %s", response.Status, body)
	}
	if response.Header.Get("Cache-Control") != "no-store" {
		t.Fatalf("ticket Cache-Control = %q, want no-store", response.Header.Get("Cache-Control"))
	}
	var body struct {
		Ticket    string    `json:"ticket"`
		ExpiresAt time.Time `json:"expiresAt"`
	}
	if err := json.NewDecoder(response.Body).Decode(&body); err != nil || body.Ticket == "" {
		t.Fatalf("ticket response: %+v, %v", body, err)
	}
	if ttl := time.Until(body.ExpiresAt); ttl <= 25*time.Second || ttl > 30*time.Second {
		t.Fatalf("ticket TTL = %s, want (25s, 30s]", ttl)
	}
	return body.Ticket, body.ExpiresAt
}

type binaryWTClient struct {
	t         *testing.T
	transport *webtransport.Transport
	session   *webtransport.Session
	stream    *webtransport.Stream
	provider  epAddrView
	endpoint  epAddrView
}

func (c *binaryWTClient) readRaw(t *testing.T) ([]byte, *signallingEventView) {
	t.Helper()
	_ = c.stream.SetReadDeadline(time.Now().Add(5 * time.Second))
	var header [4]byte
	if _, err := io.ReadFull(c.stream, header[:]); err != nil {
		t.Fatalf("read real WT length: %v", err)
	}
	length := binary.BigEndian.Uint32(header[:])
	if length == 0 || length > 1<<20 {
		t.Fatalf("real WT payload length = %d", length)
	}
	payload := make([]byte, int(length))
	if _, err := io.ReadFull(c.stream, payload); err != nil {
		t.Fatalf("read real WT body: %v", err)
	}
	var event signallingEventView
	if err := json.Unmarshal(payload, &event); err != nil {
		t.Fatalf("decode real WT payload %q: %v", payload, err)
	}
	return payload, &event
}

func (c *binaryWTClient) read(t *testing.T) *signallingEventView {
	_, event := c.readRaw(t)
	return event
}

func (c *binaryWTClient) send(t *testing.T, event *signallingEventView) {
	t.Helper()
	if event.TTL == 0 {
		event.TTL = 64
	}
	if (event.C2SEv != nil || event.C2CEv != nil) && event.To == (epAddrView{}) {
		event.To = c.provider
	}
	payload, err := json.Marshal(event)
	if err != nil {
		t.Fatal(err)
	}
	wire := make([]byte, 4, 4+len(payload))
	binary.BigEndian.PutUint32(wire, uint32(len(payload)))
	wire = append(wire, payload...)
	_ = c.stream.SetWriteDeadline(time.Now().Add(5 * time.Second))
	for len(wire) > 0 {
		n, err := c.stream.Write(wire)
		if err != nil {
			t.Fatalf("write real WT frame: %v", err)
		}
		if n == 0 {
			t.Fatal("write real WT frame: short write made no progress")
		}
		wire = wire[n:]
	}
}

func (c *binaryWTClient) register(t *testing.T, subscriber string) {
	t.Helper()
	c.send(t, &signallingEventView{MsgId: "wt-register", C2SEv: &clientToSSEvView{Register: &registerEvView{
		SubscriberId: subscriber, ChannelId: ssMainChannelId, Username: "forged-name",
	}}})
	ack := c.read(t)
	if ack.InReplyTo != "wt-register" || ack.S2CEv == nil || ack.S2CEv.Err != nil || ack.S2CEv.RegisterResult == nil {
		t.Fatalf("real binary WT register = %+v, want success", ack)
	}
}

func dialBinaryWebTransport(t *testing.T, fixture *webTransportBinaryFixture, ticket string) *binaryWTClient {
	t.Helper()
	transport := &webtransport.Transport{
		TLSClientConfig:      &tls.Config{RootCAs: fixture.certPool, MinVersion: tls.VersionTLS12},
		QUICConfig:           &quic.Config{EnableDatagrams: true, EnableStreamResetPartialDelivery: true},
		ApplicationProtocols: []string{"personal-site.signalling/v1"},
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	header := http.Header{"Authorization": []string{"Bearer " + ticket}, "Origin": []string{fixture.baseURL}}
	response, session, err := transport.Dial(ctx, fixture.baseURL+"/api/ss/wt", header)
	if err != nil {
		t.Fatalf("real server WebTransport Dial: %v (response %+v)", err, response)
	}
	if got := session.SessionState().ApplicationProtocol; got != "personal-site.signalling/v1" {
		t.Fatalf("negotiated protocol = %q", got)
	}
	stream, err := session.OpenStreamSync(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := stream.Write(nil); err != nil {
		t.Fatal(err)
	}
	client := &binaryWTClient{t: t, transport: transport, session: session, stream: stream}
	t.Cleanup(func() {
		_ = stream.Close()
		_ = session.CloseWithError(0, "")
		_ = transport.Close()
	})
	return client
}

func TestE2E_RealBinaryWebTransportWithHTTPSAndWebSocket(t *testing.T) {
	fixture := startWebTransportBinary(t)
	// The ticket endpoint itself remains behind JWT authentication.
	requestBinaryWebTransportTicket(t, fixture, "")
	wtToken := runSign(t, "--sub", "wt-e2e-user", "--jti", "wt-e2e-session", "--username", "wt-real-name")
	wsToken := runSign(t, "--sub", "ws-e2e-user", "--jti", "ws-e2e-session", "--username", "ws-real-name")
	ticket, _ := requestBinaryWebTransportTicket(t, fixture, wtToken)
	wt := dialBinaryWebTransport(t, fixture, ticket)
	helloBytes, hello := wt.readRaw(t)
	if hello.To.UserId != "wt-e2e-user" || hello.To.UserSessionId != "wt-e2e-session" || hello.To.LinkId == "" ||
		hello.S2CEv == nil || hello.S2CEv.Endpoint == nil || *hello.S2CEv.Endpoint != hello.To {
		t.Fatalf("real binary WT hello = %+v", hello)
	}
	var connectorCheck map[string]any
	if err := json.Unmarshal(helloBytes, &connectorCheck); err != nil {
		t.Fatal(err)
	}
	for _, field := range []string{"protocol", "connectionId", "commandId", "op"} {
		if _, present := connectorCheck[field]; present {
			t.Fatalf("connector envelope field %q leaked onto signalling wire: %s", field, helloBytes)
		}
	}
	wt.provider = hello.From
	wt.endpoint = hello.To
	wt.register(t, "wt-e2e")

	// A long-lived JWT cannot be used directly as a WT ticket, and a redeemed
	// ticket cannot be replayed. Both failures happen on real HTTP/3 CONNECT.
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	response, _, err := wt.transport.Dial(ctx, fixture.baseURL+"/api/ss/wt", http.Header{
		"Authorization": []string{"Bearer " + wtToken}, "Origin": []string{fixture.baseURL},
	})
	if err == nil || response == nil || response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("long-lived JWT CONNECT response = %+v, error %v; want 401", response, err)
	}
	response.Body.Close()
	response, _, err = wt.transport.Dial(ctx, fixture.baseURL+"/api/ss/wt", http.Header{
		"Authorization": []string{"Bearer " + ticket}, "Origin": []string{fixture.baseURL},
	})
	if err == nil || response == nil || response.StatusCode != http.StatusUnauthorized {
		t.Fatalf("replayed ticket CONNECT response = %+v, error %v; want 401", response, err)
	}
	response.Body.Close()
	otherTicket, _ := requestBinaryWebTransportTicket(t, fixture, wtToken)
	response, _, err = wt.transport.Dial(ctx, fixture.baseURL+"/api/ss/wt", http.Header{
		"Authorization": []string{"Bearer " + otherTicket}, "Origin": []string{"https://evil.example"},
	})
	if err == nil || response == nil || response.StatusCode != http.StatusForbidden {
		t.Fatalf("bad Origin CONNECT response = %+v, error %v; want 403", response, err)
	}
	response.Body.Close()

	// Open a real WSS connection through the self-signed HTTPS listener. Use
	// the suite's independent wire views and registration/ARP helpers.
	dialer := websocket.Dialer{TLSClientConfig: &tls.Config{RootCAs: fixture.certPool, MinVersion: tls.VersionTLS12}}
	wsConn, _, err := dialer.Dial("wss://"+fixture.baseURL[len("https://"):]+"/api/ss/ws", http.Header{
		"Authorization": []string{"Bearer " + wsToken}, "Origin": []string{fixture.baseURL},
	})
	if err != nil {
		t.Fatalf("coexisting real WSS Dial: %v", err)
	}
	ws := &ssWSClient{t: t, conn: wsConn, bearerToken: wsToken}
	t.Cleanup(func() { wsConn.Close() })
	wsHello := ws.recvRaw()
	ws.userId = wsHello.To.UserId
	ws.sessionId = wsHello.To.UserSessionId
	ws.linkId = wsHello.To.LinkId
	ws.provider = wsHello.From
	ws.register("ws-register", "ws-e2e", "forged-name")

	wt.send(t, &signallingEventView{MsgId: "wt-c2c", C2CEv: &clientToClientEvView{
		FromSubscriber: "wt-e2e", ToSubscriber: "ws-e2e", ChannelId: ssMainChannelId,
		Ping: &pingPongView{PingId: "real-wt-to-wss", SequenceNumber: 1},
	}})
	// Consume WT's ARP flood copy. The WSS recv helper consumes its copy and
	// answers it before returning the subsequent relayed application event.
	wtARP := wt.read(t)
	if wtARP.Broadcast == nil || wtARP.Broadcast.ARP == nil || wtARP.Broadcast.ARP.Operation != "request" {
		t.Fatalf("WT did not receive shared provider ARP request: %+v", wtARP)
	}
	relayed := ws.recv()
	if relayed.C2CEv == nil || relayed.C2CEv.Ping == nil || relayed.C2CEv.Ping.PingId != "real-wt-to-wss" ||
		relayed.C2CEv.FromUserId != "wt-e2e-user" || relayed.To.LinkId != ws.linkId {
		t.Fatalf("WSS received real WT relay = %+v", relayed)
	}

	// Normal WT close must not disturb the independent WSS attachment.
	if err := wt.stream.Close(); err != nil {
		t.Fatal(err)
	}
	if err := wt.session.CloseWithError(0, "normal e2e close"); err != nil {
		t.Fatal(err)
	}
	ws.register("ws-after-wt-close", "ws-e2e", "still-real-name")
	if bytes.Contains(fixture.output.Bytes(), []byte(ticket)) {
		t.Fatal("opaque ticket value appeared in server logs")
	}
}

func (b *synchronizedOutput) Bytes() []byte {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]byte(nil), b.b.Bytes()...)
}
