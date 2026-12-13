package main

import (
	"context"
	"log/slog"
	"os"
	"strings"
	"testing"
	"time"

	pkgmodelsserverconfig "personal-site/pkg/models/serverconfig"
	pkgmodelsss "personal-site/pkg/models/ss"
	"personal-site/pkg/rtc"
)

// TestCoturnRelayCandidates is an opt-in live check of the bot's complete
// configuration-to-PeerConnection path. It uses the production negotiator, so
// every gathered trickle candidate is also logged by negotiate.go. No credential
// is stored in the repository. Set TURN_URLS, TURN_USERNAME, TURN_PASSWORD, and
// TURN_RELAY_ADDRESSES (comma-separated) to run it against a real TURN service.
func TestCoturnRelayCandidates(t *testing.T) {
	rawURLs := os.Getenv("TURN_URLS")
	if rawURLs == "" {
		t.Skip("TURN_URLS is not set; skipping the live TURN relay check")
	}
	username := os.Getenv("TURN_USERNAME")
	password := os.Getenv("TURN_PASSWORD")
	if username == "" || password == "" {
		t.Fatal("TURN_USERNAME and TURN_PASSWORD are required with TURN_URLS")
	}
	var wantRelays []string
	for _, address := range strings.Split(os.Getenv("TURN_RELAY_ADDRESSES"), ",") {
		if address = strings.TrimSpace(address); address != "" {
			wantRelays = append(wantRelays, address)
		}
	}
	if len(wantRelays) == 0 {
		t.Fatal("TURN_RELAY_ADDRESSES must name at least one expected relay address")
	}

	servers, err := botICEServers(&pkgmodelsserverconfig.BotClientXML{
		IceServers: []pkgmodelsserverconfig.IceServerXML{{
			URLs: rawURLs, Username: username, Credential: password,
			CredentialType: "password", AllowedOrigin: "https://ignored-by-the-bot.example",
		}},
	})
	if err != nil {
		t.Fatalf("botICEServers: %v", err)
	}
	pc, err := stereoOpusPCFactory(servers, false)(false)
	if err != nil {
		t.Fatalf("create the bot PeerConnection: %v", err)
	}
	t.Cleanup(func() { _ = pc.Close() })

	negotiator, err := rtc.NewPerfectNegotiator(pc, rtc.PerfectNegotiatorOptions{
		SelfSubscriber: "turn-bot",
		PeerSubscriber: "turn-probe",
		Logger:         slog.New(slog.NewTextHandler(os.Stdout, nil)),
	})
	if err != nil {
		t.Fatalf("NewPerfectNegotiator: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	in := make(chan *pkgmodelsss.SignallingEvent)
	out := make(chan *pkgmodelsss.SignallingEvent, 64)
	done := make(chan error, 1)
	finished := false
	go func() { done <- negotiator.Negotiate(ctx, in, out) }()
	t.Cleanup(func() {
		if finished {
			return
		}
		close(in)
		cancel()
		select {
		case err := <-done:
			if err != nil && err != context.Canceled {
				t.Errorf("Negotiate: %v", err)
			}
		case <-time.After(5 * time.Second):
			t.Error("Negotiate did not stop")
		}
	})
	if _, err := pc.CreateDataChannel("turn-probe", nil); err != nil {
		t.Fatalf("CreateDataChannel: %v", err)
	}

	seen := make(map[string]bool, len(wantRelays))
	timer := time.NewTimer(45 * time.Second)
	defer timer.Stop()
	for len(seen) < len(wantRelays) {
		select {
		case event := <-out:
			if event == nil || event.C2CEv == nil || event.C2CEv.RTCICECandidate == nil {
				continue
			}
			candidate := event.C2CEv.RTCICECandidate.Candidate
			if candidate == "" {
				continue // end-of-candidates
			}
			t.Logf("trickle ICE candidate: %s", candidate)
			if !strings.Contains(candidate, " typ relay ") {
				continue
			}
			for _, address := range wantRelays {
				if strings.Contains(candidate, " "+address+" ") {
					seen[address] = true
				}
			}
		case err := <-done:
			finished = true
			t.Fatalf("Negotiate ended before gathering every TURN relay: %v", err)
		case <-timer.C:
			t.Fatalf("timed out waiting for TURN relay candidates; saw %v", seen)
		}
	}
}
