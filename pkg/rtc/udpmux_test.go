package rtc

import (
	"context"
	"fmt"
	"net"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

func TestNormalizePublicIPs(t *testing.T) {
	got, err := normalizePublicIPs([]string{
		"192.0.2.10", " 2001:0db8::10 ", "192.0.2.10", "::ffff:192.0.2.10",
	})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"192.0.2.10", "2001:db8::10"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("public IPs = %v, want %v", got, want)
	}
	for _, input := range [][]string{
		nil, {""}, {"not-an-ip"}, {"0.0.0.0"}, {"::"},
		{"224.0.0.1"}, {"fe80::1%eth0"},
	} {
		if _, err := normalizePublicIPs(input); err == nil {
			t.Fatalf("normalizePublicIPs(%v) succeeded", input)
		}
	}
}

func TestUDPMuxPublishesDualStackHostCandidatesOnFixedPort(t *testing.T) {
	port := unusedUDPPort(t, "udp", "")
	mux, err := NewUDPMux(fmt.Sprintf(":%d", port), []string{
		"192.0.2.10", "2001:db8::10",
	})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mux.Close() })
	if got := mux.LocalAddr().(*net.UDPAddr).Port; got != port {
		t.Fatalf("UDPMux port = %d, want %d", got, port)
	}

	server, err := defaultPeerConnectionFactory(mux)(true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })
	client, err := webrtc.NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	if _, err := client.CreateDataChannel("candidate-probe", nil); err != nil {
		t.Fatal(err)
	}
	offer, err := client.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	if err := server.SetRemoteDescription(offer); err != nil {
		t.Fatal(err)
	}
	answer, err := server.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	gathered := webrtc.GatheringCompletePromise(server)
	if err := server.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	select {
	case <-gathered:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	local := server.LocalDescription()
	if local == nil {
		t.Fatal("server has no local answer")
	}
	for _, publicIP := range []string{"192.0.2.10", "2001:db8::10"} {
		candidate := fmt.Sprintf(" %s %d typ host", publicIP, port)
		if !strings.Contains(local.SDP, candidate) {
			t.Fatalf("answer does not advertise %q on the mux port", candidate)
		}
	}
	if strings.Contains(local.SDP, " typ relay") || strings.Contains(local.SDP, " typ srflx") {
		t.Fatal("answer unexpectedly contains relay or server-reflexive candidates")
	}
	if len(server.GetConfiguration().ICEServers) != 0 || len(client.GetConfiguration().ICEServers) != 0 {
		t.Fatal("UDPMux test unexpectedly configured ICE servers")
	}
}

// TestUDPMuxConnectsWithoutSignallingClientCandidates exercises the production
// direction: the client uses the server's advertised host candidate, while the
// server learns the client's actual source as a peer-reflexive remote candidate.
// Deliberately no client OnICECandidate handler or AddIceCandidate call exists.
func TestUDPMuxConnectsWithoutSignallingClientCandidates(t *testing.T) {
	port := unusedUDPPort(t, "udp4", "127.0.0.1")
	mux, err := NewUDPMux(fmt.Sprintf("127.0.0.1:%d", port), []string{"127.0.0.1"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mux.Close() })
	server, err := defaultPeerConnectionFactory(mux)(true)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = server.Close() })

	clientSettings := webrtc.SettingEngine{}
	clientSettings.SetIPFilter(func(ip net.IP) bool { return ip.IsLoopback() })
	clientSettings.SetIncludeLoopbackCandidate(true)
	clientSettings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	client, err := webrtc.NewAPI(webrtc.WithSettingEngine(clientSettings)).NewPeerConnection(webrtc.Configuration{})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = client.Close() })
	if len(client.GetConfiguration().ICEServers) != 0 {
		t.Fatal("client unexpectedly has ICE servers")
	}

	clientOpen := make(chan struct{})
	serverOpen := make(chan struct{})
	channel, err := client.CreateDataChannel("prflx-probe", nil)
	if err != nil {
		t.Fatal(err)
	}
	channel.OnOpen(func() { close(clientOpen) })
	server.OnDataChannel(func(dc *webrtc.DataChannel) {
		dc.OnOpen(func() { close(serverOpen) })
	})
	offer, err := client.CreateOffer(nil)
	if err != nil {
		t.Fatal(err)
	}
	if err := client.SetLocalDescription(offer); err != nil {
		t.Fatal(err)
	}
	if err := server.SetRemoteDescription(offer); err != nil {
		t.Fatal(err)
	}
	answer, err := server.CreateAnswer(nil)
	if err != nil {
		t.Fatal(err)
	}
	serverGathered := webrtc.GatheringCompletePromise(server)
	if err := server.SetLocalDescription(answer); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	select {
	case <-serverGathered:
	case <-ctx.Done():
		t.Fatal(ctx.Err())
	}
	if err := client.SetRemoteDescription(*server.LocalDescription()); err != nil {
		t.Fatal(err)
	}
	for name, opened := range map[string]<-chan struct{}{
		"client": clientOpen, "server": serverOpen,
	} {
		select {
		case <-opened:
		case <-ctx.Done():
			t.Fatalf("%s DataChannel did not open: %v", name, ctx.Err())
		}
	}

	serverPair, err := server.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	if err != nil || serverPair == nil {
		t.Fatalf("server selected pair = %#v, err = %v", serverPair, err)
	}
	if serverPair.Local.Typ != webrtc.ICECandidateTypeHost ||
		serverPair.Local.Address != "127.0.0.1" || int(serverPair.Local.Port) != port {
		t.Fatalf("server local candidate = %#v, want host 127.0.0.1:%d", serverPair.Local, port)
	}
	if serverPair.Remote.Typ != webrtc.ICECandidateTypePrflx {
		t.Fatalf("server remote candidate = %#v, want prflx", serverPair.Remote)
	}
	clientPair, err := client.SCTP().Transport().ICETransport().GetSelectedCandidatePair()
	if err != nil || clientPair == nil {
		t.Fatalf("client selected pair = %#v, err = %v", clientPair, err)
	}
	if clientPair.Remote.Typ != webrtc.ICECandidateTypeHost ||
		clientPair.Remote.Address != "127.0.0.1" || int(clientPair.Remote.Port) != port {
		t.Fatalf("client remote candidate = %#v, want server host 127.0.0.1:%d", clientPair.Remote, port)
	}
}

func TestUDPMuxRejectsUnfixedOrOccupiedPort(t *testing.T) {
	if _, err := NewUDPMux("127.0.0.1:0", []string{"192.0.2.10"}); err == nil {
		t.Fatal("ephemeral port was accepted")
	}
	port := unusedUDPPort(t, "udp4", "127.0.0.1")
	address := fmt.Sprintf("127.0.0.1:%d", port)
	mux, err := NewUDPMux(address, []string{"192.0.2.10"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = mux.Close() })
	if _, err := NewUDPMux(address, []string{"192.0.2.10"}); err == nil {
		t.Fatal("occupied port was accepted")
	}
}

func unusedUDPPort(t *testing.T, network, ip string) int {
	t.Helper()
	connection, err := net.ListenUDP(network, &net.UDPAddr{IP: net.ParseIP(ip)})
	if err != nil {
		t.Fatal(err)
	}
	port := connection.LocalAddr().(*net.UDPAddr).Port
	if err := connection.Close(); err != nil {
		t.Fatal(err)
	}
	return port
}
