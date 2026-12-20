package main

import (
	"context"
	"net"
	"net/http"
	"strings"
	"testing"

	"github.com/quic-go/quic-go/http3"
	"github.com/quic-go/webtransport-go"
)

func TestServeListenersRejectOccupiedAddresses(t *testing.T) {
	t.Run("TCP", func(t *testing.T) {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer listener.Close()
		server := &http.Server{Addr: listener.Addr().String(), Handler: http.NotFoundHandler()}
		err = serveHTTPAndWebTransport(context.Background(), server, nil, false)
		if err == nil || !strings.Contains(err.Error(), "TCP listener") {
			t.Fatalf("occupied TCP listener error = %v", err)
		}
	})

	t.Run("UDP", func(t *testing.T) {
		listener, err := net.ListenPacket("udp", "127.0.0.1:0")
		if err != nil {
			t.Fatal(err)
		}
		defer listener.Close()
		server := &http.Server{Addr: "127.0.0.1:0", Handler: http.NotFoundHandler()}
		wtServer := &webtransport.Server{H3: &http3.Server{Addr: listener.LocalAddr().String()}}
		err = serveHTTPAndWebTransport(context.Background(), server, wtServer, false)
		if err == nil || !strings.Contains(err.Error(), "WebTransport UDP listener") {
			t.Fatalf("occupied UDP listener error = %v", err)
		}
	})
}
