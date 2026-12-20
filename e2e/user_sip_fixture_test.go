package e2e

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// TestUserSipBrowserFixture is not an assertion: with
// PERSONAL_SITE_BROWSER_FIXTURE=<dir> it brings the whole user-level SIP
// topology up — the main process, the sip subcommand and the loopback PBX —
// serves a small control API for the simulated SIP network, writes the
// connection details into <dir>/fixture.json, and then blocks until the
// process is terminated. It is the fixture a browser-driven session (for
// example through Playwright) runs against.
func TestUserSipBrowserFixture(t *testing.T) {
	dir := os.Getenv("PERSONAL_SITE_BROWSER_FIXTURE")
	if dir == "" {
		t.Skip("set PERSONAL_SITE_BROWSER_FIXTURE=<dir> to run the browser fixture")
	}
	// The browser talks to the main process through the frontend dev
	// server's /api proxy, whose origin the signalling endpoint must trust.
	var serveArgs []string
	if origins := os.Getenv("PERSONAL_SITE_BROWSER_FIXTURE_ALLOWED_ORIGIN"); origins != "" {
		document := "<serverConfig"
		if os.Getenv("PERSONAL_SITE_BROWSER_FIXTURE_SWITCH_SECURITY") == "1" {
			document += ` dhcpSnooping="true" antiARPSpoof="true" sourceGuard="true"`
		}
		document += ">\n"
		for _, origin := range strings.Split(origins, ",") {
			document += fmt.Sprintf("  <allowedOrigin>%s</allowedOrigin>\n", strings.TrimSpace(origin))
		}
		document += "</serverConfig>\n"
		path := filepath.Join(dir, "serve.xml")
		if err := os.WriteFile(path, []byte(document), 0o600); err != nil {
			t.Fatalf("write %s: %v", path, err)
		}
		serveArgs = append(serveArgs, "--config-xml", path)
	}
	webTransportURL := ""
	if addr := os.Getenv("PERSONAL_SITE_BROWSER_FIXTURE_WEBTRANSPORT_ADDR"); addr != "" {
		certFile := os.Getenv("PERSONAL_SITE_BROWSER_FIXTURE_TLS_CERT_FILE")
		keyFile := os.Getenv("PERSONAL_SITE_BROWSER_FIXTURE_TLS_KEY_FILE")
		if certFile == "" || keyFile == "" {
			t.Fatal("browser fixture WebTransport requires both TLS certificate and key files")
		}
		serveArgs = append(serveArgs,
			"--webtransport-addr", addr,
			"--tls-cert-file", certFile,
			"--tls-key-file", keyFile,
		)
		webTransportURL = browserFixtureWebTransportURL(t, addr, fixturePublicIP(t))
	}
	topo := newUserSipTopology(t, serveArgs...)
	// The browser reaches the sip subcommand's WebRTC answerer on a routable
	// host address, not on loopback.
	topo.udpListenIP = "0.0.0.0"
	topo.udpPublicIP = fixturePublicIP(t)
	topo.startService()
	// Browser sessions that exercise /call through sip-bot opt into the third
	// process; the ordinary user-sip fixture stays two-process.
	if os.Getenv("PERSONAL_SITE_BROWSER_FIXTURE_SIP_BOT") == "1" {
		startSipBotProcess(t, topo)
	}

	control := startPBXControl(t, topo)
	info := map[string]any{
		"baseURL":   topo.baseURL,
		"control":   control,
		"pbxServer": topo.pbx.address,
		"publicIP":  topo.udpPublicIP,
	}
	if webTransportURL != "" {
		info["webTransportURL"] = webTransportURL
	}
	data, err := json.MarshalIndent(info, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "fixture.json")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatalf("write %s: %v", path, err)
	}
	t.Logf("browser fixture ready: %s", data)

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()
	t.Log("browser fixture stopping")
}

func browserFixtureWebTransportURL(t *testing.T, listenAddr, publicIP string) string {
	t.Helper()
	host, port, err := net.SplitHostPort(listenAddr)
	if err != nil {
		t.Fatalf("browser fixture WebTransport address %q: %v", listenAddr, err)
	}
	if host == "" || net.ParseIP(host) != nil && net.ParseIP(host).IsUnspecified() {
		host = publicIP
	}
	return "https://" + net.JoinHostPort(host, port) + "/api/ss/wt"
}

func TestBrowserFixtureWebTransportURL(t *testing.T) {
	if got := browserFixtureWebTransportURL(t, ":9443", "192.0.2.10"); got != "https://192.0.2.10:9443/api/ss/wt" {
		t.Fatalf("wildcard WebTransport URL = %q", got)
	}
	if got := browserFixtureWebTransportURL(t, "127.0.0.1:9443", "192.0.2.10"); got != "https://127.0.0.1:9443/api/ss/wt" {
		t.Fatalf("loopback WebTransport URL = %q", got)
	}
}

// fixturePublicIP picks the address the browser can reach: the
// PERSONAL_SITE_BROWSER_FIXTURE_PUBLIC_IP override, else the first
// non-loopback IPv4 address of the host.
func fixturePublicIP(t *testing.T) string {
	t.Helper()
	if override := os.Getenv("PERSONAL_SITE_BROWSER_FIXTURE_PUBLIC_IP"); override != "" {
		return override
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		t.Fatalf("list interfaces: %v", err)
	}
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addresses, err := iface.Addrs()
		if err != nil {
			continue
		}
		for _, address := range addresses {
			network, ok := address.(*net.IPNet)
			if !ok || network.IP.IsLoopback() {
				continue
			}
			if ipv4 := network.IP.To4(); ipv4 != nil {
				return ipv4.String()
			}
		}
	}
	t.Fatal("no non-loopback IPv4 address; set PERSONAL_SITE_BROWSER_FIXTURE_PUBLIC_IP")
	return ""
}

// startPBXControl serves the control API of the fixture:
//
//	GET  /state            registrations, MESSAGEs and calls the PBX observed
//	POST /call             place an inbound call to the registered AOR
//	POST /hangup           hang up the most recent inbound call
//	POST /message?body=..  deliver an inbound SIP MESSAGE
//	POST /service/stop     terminate the sip subcommand
//	POST /service/start    start the sip subcommand again
func startPBXControl(t *testing.T, topo *userSipTopology) string {
	t.Helper()
	pbx := topo.pbx
	mux := http.NewServeMux()
	mux.HandleFunc("GET /state", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, http.StatusOK, pbx.state())
	})
	mux.HandleFunc("POST /call", func(w http.ResponseWriter, _ *http.Request) {
		go func() {
			if _, err := pbx.dial("1001"); err != nil {
				pbx.recordError(err)
			}
		}()
		writeJSON(w, http.StatusAccepted, map[string]string{"status": "calling"})
	})
	mux.HandleFunc("POST /hangup", func(w http.ResponseWriter, _ *http.Request) {
		call := pbx.inboundCall()
		if call == nil || call.client == nil {
			writeJSON(w, http.StatusConflict, map[string]string{"error": "no inbound call"})
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		if err := call.client.Hangup(ctx); err != nil {
			writeJSON(w, http.StatusBadGateway, map[string]string{"error": err.Error()})
			return
		}
		writeJSON(w, http.StatusOK, map[string]string{"status": "hung up"})
	})
	mux.HandleFunc("POST /message", func(w http.ResponseWriter, request *http.Request) {
		body := request.URL.Query().Get("body")
		if body == "" {
			writeJSON(w, http.StatusBadRequest, map[string]string{"error": "body is required"})
			return
		}
		go func() {
			if _, err := pbx.sendMessage("1001", body); err != nil {
				pbx.recordError(err)
			}
		}()
		writeJSON(w, http.StatusAccepted, map[string]string{"status": "sent"})
	})
	mux.HandleFunc("POST /service/stop", func(w http.ResponseWriter, _ *http.Request) {
		topo.stopService()
		writeJSON(w, http.StatusOK, map[string]string{"status": "stopped"})
	})
	mux.HandleFunc("POST /service/start", func(w http.ResponseWriter, _ *http.Request) {
		topo.startService()
		writeJSON(w, http.StatusOK, map[string]string{"status": "started"})
	})
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("control listener: %v", err)
	}
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 5 * time.Second}
	go func() { _ = server.Serve(listener) }()
	t.Cleanup(func() { _ = server.Close() })
	return "http://" + listener.Addr().String()
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}
