package main

import (
	"reflect"
	"strings"
	"testing"

	"github.com/pion/webrtc/v4"

	pkgmodelsserverconfig "personal-site/pkg/models/serverconfig"
)

func TestIceServerOfPassword(t *testing.T) {
	got, err := iceServerOf(pkgmodelsserverconfig.IceServerXML{
		URLs:           " turn:152.53.46.158:3478?transport=udp , turn:[2a0a:4cc0:0:2573:48bc:85ff:fe51:e967]:3478?transport=udp ",
		Username:       "bot-user",
		Credential:     "bot-password",
		CredentialType: "password",
		AllowedOrigin:  "https://browser-only.example",
	})
	if err != nil {
		t.Fatalf("iceServerOf: %v", err)
	}
	want := webrtc.ICEServer{
		URLs: []string{
			"turn:152.53.46.158:3478?transport=udp",
			"turn:[2a0a:4cc0:0:2573:48bc:85ff:fe51:e967]:3478?transport=udp",
		},
		Username:       "bot-user",
		Credential:     "bot-password",
		CredentialType: webrtc.ICECredentialTypePassword,
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("iceServerOf = %#v, want %#v", got, want)
	}
}

func TestIceServerOfDefaultsCredentialTypeAndRejectsOthers(t *testing.T) {
	got, err := iceServerOf(pkgmodelsserverconfig.IceServerXML{URLs: "stun:stun.example"})
	if err != nil {
		t.Fatalf("default iceServerOf: %v", err)
	}
	if got.CredentialType != webrtc.ICECredentialTypePassword {
		t.Fatalf("default credentialType = %v, want password", got.CredentialType)
	}
	if _, err := iceServerOf(pkgmodelsserverconfig.IceServerXML{
		URLs: "turn:turn.example", CredentialType: "oauth",
	}); err == nil || !strings.Contains(err.Error(), `unsupported credentialType "oauth"`) {
		t.Fatalf("oauth error = %v, want unsupported credentialType", err)
	}
}

func TestBotICEServersConvertsChildrenIgnoringOrigin(t *testing.T) {
	got, err := botICEServers(&pkgmodelsserverconfig.BotClientXML{
		IceServers: []pkgmodelsserverconfig.IceServerXML{
			{
				URLs: "turn:turn.example?transport=udp", Username: "u", Credential: "p",
				AllowedOrigin: "https://does-not-match-the-bot",
			},
			{URLs: "stun:child.example", AllowedOrigin: "https://also-ignored.example"},
		},
	})
	if err != nil {
		t.Fatalf("botICEServers: %v", err)
	}
	want := []webrtc.ICEServer{
		{URLs: []string{"turn:turn.example?transport=udp"}, Username: "u", Credential: "p", CredentialType: webrtc.ICECredentialTypePassword},
		{URLs: []string{"stun:child.example"}, CredentialType: webrtc.ICECredentialTypePassword},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("botICEServers = %#v, want %#v", got, want)
	}
}

func TestStereoOpusPCFactoryUsesCompleteICEServers(t *testing.T) {
	servers := []webrtc.ICEServer{
		{URLs: []string{"stun:stun.example"}},
		{URLs: []string{"turn:turn.example?transport=udp"}, Username: "u", Credential: "p"},
	}
	pc, err := stereoOpusPCFactory(servers, false)(false)
	if err != nil {
		t.Fatalf("stereoOpusPCFactory: %v", err)
	}
	t.Cleanup(func() { _ = pc.Close() })
	if got := pc.GetConfiguration().ICEServers; !reflect.DeepEqual(got, servers) {
		t.Fatalf("PeerConnection ICE servers = %#v, want %#v", got, servers)
	}
}
