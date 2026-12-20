package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/quic-go/webtransport-go"
)

// configureServeTLS validates the certificate flags before either listener is
// started and loads one key pair for independent TCP and QUIC TLS configs.
func configureServeTLS(cmd *ServeCmd) (*tls.Config, error) {
	if (cmd.TLSCertFile == "") != (cmd.TLSKeyFile == "") {
		return nil, errors.New("TLS requires both --tls-cert-file and --tls-key-file")
	}
	required := cmd.HTTPS || cmd.WebTransportAddr != ""
	if required && cmd.TLSCertFile == "" {
		return nil, errors.New("HTTPS/WebTransport requires --tls-cert-file and --tls-key-file")
	}
	if cmd.TLSCertFile == "" {
		return nil, nil
	}
	certificate, err := tls.LoadX509KeyPair(cmd.TLSCertFile, cmd.TLSKeyFile)
	if err != nil {
		return nil, fmt.Errorf("load TLS certificate pair: %w", err)
	}
	return &tls.Config{Certificates: []tls.Certificate{certificate}, MinVersion: tls.VersionTLS12}, nil
}

type listenerResult struct {
	name string
	err  error
}

// serveHTTPAndWebTransport runs independent TCP and UDP listeners. Binding is
// synchronous so startup errors are returned directly; after startup, either
// listener ending terminates the other and both are drained before return.
func serveHTTPAndWebTransport(ctx context.Context, server *http.Server, wtServer *webtransport.Server, https bool) error {
	tcpListener, err := net.Listen("tcp", server.Addr)
	if err != nil {
		return fmt.Errorf("TCP listener %q: %w", server.Addr, err)
	}
	defer tcpListener.Close()

	var udpListener net.PacketConn
	if wtServer != nil {
		udpListener, err = net.ListenPacket("udp", wtServer.H3.Addr)
		if err != nil {
			return fmt.Errorf("WebTransport UDP listener %q: %w", wtServer.H3.Addr, err)
		}
		defer udpListener.Close()
	}

	listenerCount := 1
	results := make(chan listenerResult, 2)
	go func() {
		var err error
		if https {
			err = server.ServeTLS(tcpListener, "", "")
		} else {
			err = server.Serve(tcpListener)
		}
		results <- listenerResult{name: "TCP HTTP", err: err}
	}()
	logger.Info("listening", "addr", tcpListener.Addr().String(), "https", https)
	if wtServer != nil {
		listenerCount++
		go func() {
			results <- listenerResult{name: "UDP WebTransport", err: wtServer.Serve(udpListener)}
		}()
		logger.Info("WebTransport listening", "addr", udpListener.LocalAddr().String(), "protocol", "h3")
	}

	var cause error
	select {
	case <-ctx.Done():
		logger.Info("shutting down")
	case result := <-results:
		cause = result.err
		if cause == nil {
			cause = errors.New("listener stopped without an error")
		}
		cause = fmt.Errorf("%s listener failed: %w", result.name, cause)
	}

	shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelShutdown()
	var shutdownErrors []error
	if wtServer != nil {
		// Close sends QUIC CONNECTION_CLOSE to active sessions and interrupts
		// long-lived stream I/O. The caller owns and closes the UDP socket.
		if err := wtServer.Close(); err != nil {
			shutdownErrors = append(shutdownErrors, fmt.Errorf("WebTransport shutdown: %w", err))
		}
		_ = udpListener.Close()
	}
	if err := server.Shutdown(shutdownCtx); err != nil {
		_ = server.Close()
		shutdownErrors = append(shutdownErrors, fmt.Errorf("HTTP server shutdown: %w", err))
	}

	// One result may already have been consumed as the cause. Every other
	// listener must finish before this function returns.
	for range listenerCount - 1 {
		select {
		case <-results:
		case <-shutdownCtx.Done():
			shutdownErrors = append(shutdownErrors, fmt.Errorf("listener shutdown: %w", shutdownCtx.Err()))
		}
	}
	if cause != nil {
		shutdownErrors = append([]error{cause}, shutdownErrors...)
	}
	return errors.Join(shutdownErrors...)
}

// runHealthzProbe GETs the server's health endpoint over loopback. For HTTPS,
// certFile is added to the trust pool so a loopback self-signed certificate is
// verified normally rather than bypassing TLS verification.
func runHealthzProbe(addr string, https bool, certFile string) error {
	_, port, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("health probe: invalid listening address %q: %w", addr, err)
	}
	scheme := "http"
	transport := http.DefaultTransport.(*http.Transport).Clone()
	if https {
		scheme = "https"
		tlsConfig := &tls.Config{MinVersion: tls.VersionTLS12}
		if certFile != "" {
			pem, err := os.ReadFile(certFile)
			if err != nil {
				return fmt.Errorf("health probe: read TLS certificate: %w", err)
			}
			// Keep public-CA roots for ordinary certificates and additionally trust
			// the configured leaf for a loopback self-signed test certificate.
			pool, poolErr := x509.SystemCertPool()
			if poolErr != nil {
				pool = x509.NewCertPool()
			}
			if !pool.AppendCertsFromPEM(pem) {
				return errors.New("health probe: TLS certificate file contains no certificates")
			}
			tlsConfig.RootCAs = pool
		}
		transport.TLSClientConfig = tlsConfig
	}
	url := scheme + "://127.0.0.1:" + port + "/api/healthz"
	client := &http.Client{Timeout: 5 * time.Second, Transport: transport}
	defer transport.CloseIdleConnections()
	resp, err := client.Get(url)
	if err != nil {
		return fmt.Errorf("health probe: %s: %w", url, err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return fmt.Errorf("health probe: %s returned %s", url, resp.Status)
	}
	return nil
}
