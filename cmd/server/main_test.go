package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alecthomas/kong"
)

func TestStereoOpusPCFactoryUsesEmptyICE(t *testing.T) {
	pc, err := stereoOpusPCFactory(nil, false)(false)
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
