package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	cryptorand "crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"math/big"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/quic-go/quic-go"
	"github.com/quic-go/quic-go/http3"
)

type testServingCertificate struct {
	certPEM []byte
	keyPEM  []byte
	cert    *x509.Certificate
}

func makeTestServingCertificate(t *testing.T, serial int64) testServingCertificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), cryptorand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now()
	template := &x509.Certificate{
		SerialNumber: big.NewInt(serial),
		Subject:      pkix.Name{CommonName: "localhost"},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     []string{"localhost"},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("::1")},
	}
	der, err := x509.CreateCertificate(cryptorand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	certificate, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return testServingCertificate{
		certPEM: pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}),
		keyPEM:  pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER}),
		cert:    certificate,
	}
}

// testCertificateFiles uses only portable file operations and gives each pair
// an explicit modification time, independent of the filesystem's time resolution.
type testCertificateFiles struct {
	certFile string
	keyFile  string
	version  int
}

func newTestCertificateFiles(t *testing.T, pair testServingCertificate) *testCertificateFiles {
	t.Helper()
	dir := t.TempDir()
	p := &testCertificateFiles{
		certFile: filepath.Join(dir, "tls.crt"),
		keyFile:  filepath.Join(dir, "tls.key"),
	}
	p.publish(t, pair.certPEM, pair.keyPEM)
	return p
}

func (p *testCertificateFiles) publish(t *testing.T, certPEM, keyPEM []byte) {
	t.Helper()
	p.version++
	if err := os.WriteFile(p.certFile, certPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p.keyFile, keyPEM, 0o600); err != nil {
		t.Fatal(err)
	}
	modTime := time.Unix(1_700_000_000+int64(p.version)*60, 0)
	for _, path := range []string{p.certFile, p.keyFile} {
		if err := os.Chtimes(path, modTime, modTime); err != nil {
			t.Fatal(err)
		}
	}
}

func currentCertificateSerial(t *testing.T, config *tls.Config) int64 {
	t.Helper()
	certificate, err := config.GetCertificate(&tls.ClientHelloInfo{ServerName: "localhost"})
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(certificate.Certificate[0])
	if err != nil {
		t.Fatal(err)
	}
	return leaf.SerialNumber.Int64()
}

func startTestCertificateReloader(t *testing.T, r *certificateReloader) {
	t.Helper()
	r.interval = 5 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		r.run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(time.Second):
			t.Error("certificate reloader did not stop after cancellation")
		}
	})
}

func waitForCertificateSerial(t *testing.T, want int64, handshake func() (int64, error)) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	var serial int64
	var err error
	for time.Now().Before(deadline) {
		serial, err = handshake()
		if err == nil && serial == want {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("certificate serial = %d, err = %v; want %d after hot reload", serial, err, want)
}

func TestCertificateReloaderValidatesAndRetainsLastGoodPair(t *testing.T) {
	first := makeTestServingCertificate(t, 1)
	second := makeTestServingCertificate(t, 2)
	third := makeTestServingCertificate(t, 3)
	files := newTestCertificateFiles(t, first)
	r, err := newCertificateReloader(files.certFile, files.keyFile)
	if err != nil {
		t.Fatal(err)
	}
	config := r.tlsConfig()
	if len(config.Certificates) != 0 || config.GetCertificate == nil {
		t.Fatalf("TLS config must use only dynamic GetCertificate: %#v", config)
	}
	if got := currentCertificateSerial(t, config); got != 1 {
		t.Fatalf("initial certificate serial = %d", got)
	}
	if changed, err := r.reload(); err != nil || changed {
		t.Fatalf("unchanged reload = %v, %v; want false, nil", changed, err)
	}

	files.publish(t, second.certPEM, second.keyPEM)
	if changed, err := r.reload(); err != nil || !changed {
		t.Fatalf("second certificate reload = %v, %v; want true, nil", changed, err)
	}
	if got := currentCertificateSerial(t, config); got != 2 {
		t.Fatalf("reloaded certificate serial = %d", got)
	}

	files.publish(t, []byte("not a PEM certificate"), second.keyPEM)
	if changed, err := r.reload(); err == nil || changed {
		t.Fatalf("malformed reload = %v, %v; want false, error", changed, err)
	}
	if got := currentCertificateSerial(t, config); got != 2 {
		t.Fatalf("malformed reload changed certificate serial to %d", got)
	}

	files.publish(t, third.certPEM, second.keyPEM)
	if changed, err := r.reload(); err == nil || changed {
		t.Fatalf("mismatched reload = %v, %v; want false, error", changed, err)
	}
	if got := currentCertificateSerial(t, config); got != 2 {
		t.Fatalf("mismatched reload changed certificate serial to %d", got)
	}

	files.publish(t, third.certPEM, third.keyPEM)
	if changed, err := r.reload(); err != nil || !changed {
		t.Fatalf("recovery reload = %v, %v; want true, nil", changed, err)
	}
	if got := currentCertificateSerial(t, config); got != 3 {
		t.Fatalf("recovered certificate serial = %d", got)
	}
}

func TestCertificateReloaderWatchesBothMetadataPaths(t *testing.T) {
	pair := makeTestServingCertificate(t, 4)
	files := newTestCertificateFiles(t, pair)
	r, err := newCertificateReloader(files.certFile, files.keyFile)
	if err != nil {
		t.Fatal(err)
	}
	initial := r.current.Load()
	if changed, err := r.reload(); err != nil || changed || r.current.Load() != initial {
		t.Fatalf("unchanged metadata published a new snapshot: changed=%v err=%v", changed, err)
	}
	for _, path := range []string{files.certFile, files.keyFile} {
		previous := r.current.Load()
		info, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		modTime := info.ModTime().Add(time.Minute)
		if err := os.Chtimes(path, modTime, modTime); err != nil {
			t.Fatal(err)
		}
		if changed, err := r.reload(); err != nil || !changed || r.current.Load() == previous {
			t.Fatalf("metadata-only update at %s was not loaded: changed=%v err=%v", path, changed, err)
		}
		if got := currentCertificateSerial(t, r.tlsConfig()); got != 4 {
			t.Fatalf("metadata-only reload changed certificate serial to %d", got)
		}
	}
}

func TestCertificateHotReloadHTTPS(t *testing.T) {
	first := makeTestServingCertificate(t, 11)
	second := makeTestServingCertificate(t, 12)
	files := newTestCertificateFiles(t, first)
	r, err := newCertificateReloader(files.certFile, files.keyFile)
	if err != nil {
		t.Fatal(err)
	}
	startTestCertificateReloader(t, r)

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &http.Server{
		Handler:   http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }),
		TLSConfig: r.tlsConfig(),
	}
	serveDone := make(chan error, 1)
	go func() { serveDone <- server.ServeTLS(listener, "", "") }()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), time.Second)
		defer cancel()
		if err := server.Shutdown(ctx); err != nil {
			t.Errorf("HTTPS shutdown: %v", err)
		}
		if err := <-serveDone; !errors.Is(err, http.ErrServerClosed) {
			t.Errorf("HTTPS serve error: %v", err)
		}
	})

	pool := x509.NewCertPool()
	pool.AddCert(first.cert)
	pool.AddCert(second.cert)
	transport := &http.Transport{
		TLSClientConfig:   &tls.Config{RootCAs: pool, MinVersion: tls.VersionTLS12},
		DisableKeepAlives: true,
	}
	client := &http.Client{Transport: transport, Timeout: 2 * time.Second}
	t.Cleanup(transport.CloseIdleConnections)
	handshake := func() (int64, error) {
		response, err := client.Get("https://" + listener.Addr().String() + "/")
		if err != nil {
			return 0, err
		}
		response.Body.Close()
		if response.TLS == nil || len(response.TLS.PeerCertificates) == 0 {
			return 0, errors.New("HTTPS response has no peer certificate")
		}
		return response.TLS.PeerCertificates[0].SerialNumber.Int64(), nil
	}
	waitForCertificateSerial(t, 11, handshake)
	files.publish(t, second.certPEM, second.keyPEM)
	waitForCertificateSerial(t, 12, handshake)
}

func TestCertificateHotReloadQUIC(t *testing.T) {
	first := makeTestServingCertificate(t, 21)
	second := makeTestServingCertificate(t, 22)
	files := newTestCertificateFiles(t, first)
	r, err := newCertificateReloader(files.certFile, files.keyFile)
	if err != nil {
		t.Fatal(err)
	}
	startTestCertificateReloader(t, r)

	packetConn, err := net.ListenPacket("udp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	server := &http3.Server{
		Handler:   http.NotFoundHandler(),
		TLSConfig: http3.ConfigureTLSConfig(r.tlsConfig()),
	}
	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		_ = server.Serve(packetConn)
	}()
	t.Cleanup(func() {
		_ = server.Close()
		_ = packetConn.Close()
		select {
		case <-serveDone:
		case <-time.After(time.Second):
			t.Error("HTTP/3 server did not stop")
		}
	})

	pool := x509.NewCertPool()
	pool.AddCert(first.cert)
	pool.AddCert(second.cert)
	dial := func() (*quic.Conn, int64, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		conn, err := quic.DialAddr(ctx, packetConn.LocalAddr().String(), &tls.Config{
			RootCAs:    pool,
			NextProtos: []string{"h3"},
			MinVersion: tls.VersionTLS13,
		}, nil)
		if err != nil {
			return nil, 0, err
		}
		peers := conn.ConnectionState().TLS.PeerCertificates
		if len(peers) == 0 {
			_ = conn.CloseWithError(0, "")
			return nil, 0, errors.New("QUIC connection has no peer certificate")
		}
		return conn, peers[0].SerialNumber.Int64(), nil
	}

	oldConn, serial, err := dial()
	if err != nil || serial != 21 {
		t.Fatalf("initial QUIC certificate serial = %d, err = %v", serial, err)
	}
	defer oldConn.CloseWithError(0, "")

	files.publish(t, second.certPEM, second.keyPEM)
	waitForCertificateSerial(t, 22, func() (int64, error) {
		conn, serial, err := dial()
		if conn != nil {
			_ = conn.CloseWithError(0, "")
		}
		return serial, err
	})
	select {
	case <-oldConn.Context().Done():
		t.Fatalf("certificate reload closed the existing QUIC connection: %v", oldConn.Context().Err())
	default:
	}
}
