package e2e

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"

	"github.com/pion/webrtc/v4"
)

type iceServersResponse struct {
	URLs       []string           `json:"urls"`
	ICEServers []webrtc.ICEServer `json:"iceServers"`
}

// TestICEServers covers GET /api/iceServers end to end: it needs no
// session (the path is on the JWT whitelist). It answers both the
// concatenated, deduplicated URLs and the credential-preserving ICE server
// groups of the <iceServer/> entries matching the request's origin — entries
// without an allowedOrigin match every origin.
func TestICEServers(t *testing.T) {
	cfg := `<?xml version="1.0" encoding="UTF-8"?>
<serverConfig>
  <iceServer urls="stun:stun.global.example:3478" />
  <iceServer urls="stun:stun.global.example:3478,stun:stun.a.example:3478" allowedOrigin="http://a.example"
    username="a-user" credential="a-password" credentialType="password" />
  <iceServer urls="stun:stun.b.example:3478" allowedOrigin="http://b.example" />
</serverConfig>
`
	cfgPath := filepath.Join(t.TempDir(), "serverConfig.xml")
	if err := os.WriteFile(cfgPath, []byte(cfg), 0o600); err != nil {
		t.Fatalf("write the configuration document: %v", err)
	}
	baseURL := startServerWithArgs(t, "--config-xml", cfgPath)

	// get ICE servers; origin sets the Origin header ("" sends none). No
	// session cookie anywhere: the endpoint is on the JWT whitelist.
	get := func(origin string) iceServersResponse {
		t.Helper()
		req, err := http.NewRequest(http.MethodGet, baseURL+"/api/iceServers", nil)
		if err != nil {
			t.Fatalf("build GET /api/iceServers: %v", err)
		}
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("GET /api/iceServers: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET /api/iceServers (origin %q): status: got %d, want %d",
				origin, resp.StatusCode, http.StatusOK)
		}
		var body iceServersResponse
		if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
			t.Fatalf("GET /api/iceServers: decode response: %v", err)
		}
		return body
	}

	// A matching origin gets the unrestricted entry's URLs plus its own,
	// concatenated and deduplicated.
	a := get("http://a.example")
	if got, want := a.URLs,
		[]string{"stun:stun.global.example:3478", "stun:stun.a.example:3478"}; !slices.Equal(got, want) {
		t.Errorf("origin a.example: urls = %v, want %v", got, want)
	}
	if len(a.ICEServers) != 2 {
		t.Fatalf("origin a.example: %d ICE server groups, want 2: %+v", len(a.ICEServers), a.ICEServers)
	}
	if got := a.ICEServers[0]; !slices.Equal(got.URLs, []string{"stun:stun.global.example:3478"}) {
		t.Errorf("global ICE group = %+v, want only the global STUN URI", got)
	}
	if got := a.ICEServers[1]; !slices.Equal(got.URLs, []string{"stun:stun.global.example:3478", "stun:stun.a.example:3478"}) ||
		got.Username != "a-user" || got.Credential != "a-password" || got.CredentialType != webrtc.ICECredentialTypePassword {
		t.Errorf("origin a.example ICE group = %+v, want original URLs and intact password credentials", got)
	}
	if got, want := get("http://b.example").URLs,
		[]string{"stun:stun.global.example:3478", "stun:stun.b.example:3478"}; !slices.Equal(got, want) {
		t.Errorf("origin b.example: urls = %v, want %v", got, want)
	}
	// An unknown origin, or no Origin header at all, gets only the
	// unrestricted entry.
	for _, origin := range []string{"http://stranger.example", ""} {
		if got, want := get(origin).URLs, []string{"stun:stun.global.example:3478"}; !slices.Equal(got, want) {
			t.Errorf("origin %q: urls = %v, want %v", origin, got, want)
		}
	}
}
