package main

import (
	"encoding/base64"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/alecthomas/kong"

	"personal-site/pkg/siptunnel"
)

func TestStereoOpusPCFactoryUsesEmptyICE(t *testing.T) {
	pc, err := stereoOpusPCFactory(nil)(false)
	if err != nil {
		t.Fatalf("stereoOpusPCFactory: %v", err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	if got := pc.GetConfiguration().ICEServers; len(got) != 0 {
		t.Fatalf("PeerConnection ICE servers = %#v, want none", got)
	}
}

func TestBotCommandsParseIndependentRuntimeConfig(t *testing.T) {
	configPath := filepath.Join(t.TempDir(), "bot.xml")
	if err := os.WriteFile(configPath, []byte(`<serverConfig/>`), 0o600); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"echo", "music", "sip"} {
		t.Run(name, func(t *testing.T) {
			var cli CLI
			parser, err := kong.New(&cli)
			if err != nil {
				t.Fatal(err)
			}
			_, err = parser.Parse([]string{
				"bot", name,
				"--config-xml=" + configPath,
				"--webrtc-udp-mux-listen-address=:18973",
				"--webrtc-public-ip=192.0.2.10",
				"--webrtc-public-ip=2001:db8::10",
			})
			if err != nil {
				t.Fatalf("parse bot %s: %v", name, err)
			}
			var runtime *BotRuntimeCmd
			switch name {
			case "echo":
				runtime = &cli.Bot.Echo.BotRuntimeCmd
			case "music":
				runtime = &cli.Bot.Music.BotRuntimeCmd
			case "sip":
				runtime = &cli.Bot.Sip.BotRuntimeCmd
			}
			if runtime.ConfigXML != configPath || runtime.WebRTCUDPMuxListenAddress != ":18973" ||
				len(runtime.WebRTCPublicIPs) != 2 || runtime.WebRTCPublicIPs[1] != "2001:db8::10" {
				t.Fatalf("bot runtime config = %#v", runtime)
			}
		})
	}
}

func TestServeCommandParsesWebTransportAndHTTPSFlags(t *testing.T) {
	var cli CLI
	parser, err := kong.New(&cli)
	if err != nil {
		t.Fatal(err)
	}
	_, err = parser.Parse([]string{
		"serve", "--addr=127.0.0.1:9443", "--webtransport-addr=127.0.0.1:9443",
		"--https", "--tls-cert-file=loopback.pem", "--tls-key-file=loopback-key.pem",
	})
	if err != nil {
		t.Fatal(err)
	}
	serve := cli.Serve
	if serve.Addr != "127.0.0.1:9443" || serve.WebTransportAddr != serve.Addr || !serve.HTTPS ||
		serve.TLSCertFile != "loopback.pem" || serve.TLSKeyFile != "loopback-key.pem" {
		t.Fatalf("WebTransport serve config = %#v", serve)
	}
}

func TestConfigureServeTLSValidation(t *testing.T) {
	for _, tc := range []struct {
		name string
		cmd  ServeCmd
		want string
	}{
		{name: "HTTPS without pair", cmd: ServeCmd{HTTPS: true}, want: "requires --tls-cert-file"},
		{name: "WebTransport without pair", cmd: ServeCmd{WebTransportAddr: "127.0.0.1:9443"}, want: "requires --tls-cert-file"},
		{name: "certificate without key", cmd: ServeCmd{TLSCertFile: "cert.pem"}, want: "both --tls-cert-file"},
		{name: "key without certificate", cmd: ServeCmd{TLSKeyFile: "key.pem"}, want: "both --tls-cert-file"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			config, reloader, err := configureServeTLS(&tc.cmd)
			if err == nil || !strings.Contains(err.Error(), tc.want) || config != nil || reloader != nil {
				t.Fatalf("configureServeTLS = %#v, %#v, %v; want error containing %q", config, reloader, err, tc.want)
			}
		})
	}
	config, reloader, err := configureServeTLS(&ServeCmd{})
	if err != nil || config != nil || reloader != nil {
		t.Fatalf("plain HTTP TLS config = %#v, %#v, %v; want nil, nil, nil", config, reloader, err)
	}
}

func TestBotCommandsRejectMissingWrongOrEmptySections(t *testing.T) {
	for _, tc := range []struct {
		name     string
		document string
		wantErr  string
		run      func(string) error
	}{
		{
			name: "echo missing", document: `<serverConfig/>`, wantErr: "echo bot: independent config",
			run: func(path string) error {
				cmd := BotEchoCmd{BotRuntimeCmd: BotRuntimeCmd{ConfigXML: path}}
				return cmd.Run()
			},
		},
		{
			name: "music wrong section", document: `<serverConfig><echoBot url="ws://site/api/ss/ws" jwt="token"/></serverConfig>`, wantErr: "music bot: independent config",
			run: func(path string) error {
				cmd := BotMusicCmd{BotRuntimeCmd: BotRuntimeCmd{ConfigXML: path}}
				return cmd.Run()
			},
		},
		{
			name: "sip empty identity", document: `<serverConfig><sipBot url="" jwt=""/></serverConfig>`, wantErr: "sip bot: independent config",
			run: func(path string) error {
				cmd := BotSipCmd{BotRuntimeCmd: BotRuntimeCmd{ConfigXML: path}}
				return cmd.Run()
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "bot.xml")
			if err := os.WriteFile(path, []byte(tc.document), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := tc.run(path); err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("Run error = %v, want text %q", err, tc.wantErr)
			}
		})
	}
}
func TestSipCommandParsesIndependentRuntimeConfig(t *testing.T) {
	configPath := filepath.Join(t.TempDir(), "userSip.xml")
	if err := os.WriteFile(configPath, []byte(`<serverConfig/>`), 0o600); err != nil {
		t.Fatal(err)
	}
	var cli CLI
	parser, err := kong.New(&cli)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := parser.Parse([]string{
		"sip",
		"--config-xml=" + configPath,
		"--webrtc-udp-mux-listen-address=:18976",
		"--webrtc-public-ip=192.0.2.10",
		"--webrtc-public-ip=2001:db8::10",
	}); err != nil {
		t.Fatalf("parse sip: %v", err)
	}
	if cli.Sip.ConfigXML != configPath || cli.Sip.WebRTCUDPMuxListenAddress != ":18976" ||
		len(cli.Sip.WebRTCPublicIPs) != 2 || cli.Sip.WebRTCPublicIPs[1] != "2001:db8::10" {
		t.Fatalf("sip runtime config = %#v", cli.Sip)
	}
}

func TestSipCommandRejectsMissingWrongOrEmptySections(t *testing.T) {
	for _, tc := range []struct {
		name     string
		document string
	}{
		{"missing", `<serverConfig/>`},
		{"wrong section", `<serverConfig><echoBot url="ws://site/api/ss/ws" jwt="token"/></serverConfig>`},
		{"empty identity", `<serverConfig><userSip url="" jwt=""/></serverConfig>`},
		{"empty jwt", `<serverConfig><userSip url="ws://site/api/ss/ws" jwt=""/></serverConfig>`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "userSip.xml")
			if err := os.WriteFile(path, []byte(tc.document), 0o600); err != nil {
				t.Fatal(err)
			}
			cmd := SipCmd{ConfigXML: path}
			if err := cmd.Run(&CLI{}); err == nil || !strings.Contains(err.Error(), "sip: independent config") {
				t.Fatalf("Run error = %v, want an independent config error", err)
			}
		})
	}
}

func TestCheckSipServiceToken(t *testing.T) {
	token := func(payload string) string {
		encode := func(s string) string { return base64.RawURLEncoding.EncodeToString([]byte(s)) }
		return encode(`{"alg":"HS256"}`) + "." + encode(payload) + "." + encode("signature")
	}
	service := string(siptunnel.ServiceUserID)
	for _, tc := range []struct {
		name    string
		token   string
		wantErr string
	}{
		{"service identity", token(`{"sub":"` + service + `","username":"sip"}`), ""},
		{"no expiry", token(`{"sub":"` + service + `","exp":0}`), ""},
		{"foreign identity", token(`{"sub":"bot:sip"}`), "must be signed with --sub " + service},
		{"expired", token(`{"sub":"` + service + `","exp":` + "1" + `}`), "expired"},
		{"not a jwt", "opaque-token", "is not a JWT"},
		{"payload not base64url", "a.!!!.c", "not base64url"},
		{"payload not json", token("not json"), "not JSON"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			err := checkSipServiceToken(tc.token)
			if tc.wantErr == "" {
				if err != nil {
					t.Fatalf("checkSipServiceToken = %v, want nil", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("checkSipServiceToken = %v, want %q", err, tc.wantErr)
			}
		})
	}
	// A token whose expiry is still ahead passes.
	expiry := time.Now().Add(time.Hour).Unix()
	if err := checkSipServiceToken(token(`{"sub":"` + service + `","exp":` + strconv.FormatInt(expiry, 10) + `}`)); err != nil {
		t.Fatalf("valid token rejected: %v", err)
	}
}
