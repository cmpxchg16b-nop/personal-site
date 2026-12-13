package iceservers

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"testing"

	"github.com/pion/webrtc/v4"
)

func TestParseURLs(t *testing.T) {
	for _, tc := range []struct {
		in   string
		want []string
	}{
		{"", nil},
		{"stun:a:3478", []string{"stun:a:3478"}},
		{"stun:a:3478,turn:b:3478", []string{"stun:a:3478", "turn:b:3478"}},
		{" stun:a:3478 , , turn:b:3478 ", []string{"stun:a:3478", "turn:b:3478"}},
	} {
		if got := ParseURLs(tc.in); !slices.Equal(got, tc.want) {
			t.Errorf("ParseURLs(%q) = %v, want %v", tc.in, got, tc.want)
		}
	}
}

func testHandler() *IceServersHandler {
	return NewIceServersHandler([]IceServerEntry{
		// No allowedOrigin: matches every request origin.
		{ICEServer: webrtc.ICEServer{URLs: []string{"stun:stun.global.example:3478"}}},
		// Two entries share an origin: their URLs are concatenated, and
		// the duplicate global URL is dropped.
		{ICEServer: webrtc.ICEServer{
			URLs:     []string{"stun:stun.global.example:3478", "turn:turn.a.example:3478"},
			Username: "a-user", Credential: "a-password", CredentialType: webrtc.ICECredentialTypePassword,
		}, AllowedOrigin: "http://a.example"},
		{ICEServer: webrtc.ICEServer{URLs: []string{"stun:stun.b.example:3478"}}, AllowedOrigin: "http://b.example"},
	})
}

func getBody(t *testing.T, h *IceServersHandler, r *http.Request) responseBody {
	t.Helper()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, r)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusOK)
	}
	var body responseBody
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	return body
}

func getURLs(t *testing.T, h *IceServersHandler, r *http.Request) []string {
	t.Helper()
	return getBody(t, h, r).URLs
}

func TestIceServersHandler(t *testing.T) {
	h := testHandler()

	for _, tc := range []struct {
		name string
		req  *http.Request
		want []string
	}{
		// The Origin header drives the match.
		{"origin a", httptest.NewRequest(http.MethodGet, "http://a.example/api/iceServers", nil),
			[]string{"stun:stun.global.example:3478", "turn:turn.a.example:3478"}},
		{"origin b", httptest.NewRequest(http.MethodGet, "http://b.example/api/iceServers", nil),
			[]string{"stun:stun.global.example:3478", "stun:stun.b.example:3478"}},
		// An unknown origin gets only the unrestricted entry.
		{"unknown origin", httptest.NewRequest(http.MethodGet, "http://stranger.example/api/iceServers", nil),
			[]string{"stun:stun.global.example:3478"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := getURLs(t, h, tc.req); !slices.Equal(got, tc.want) {
				t.Errorf("urls = %v, want %v", got, tc.want)
			}
		})
	}

	// httptest.NewRequest sets no Origin header; set one explicitly: the
	// browser sends it on cross-site requests.
	r := httptest.NewRequest(http.MethodGet, "http://server.example/api/iceServers", nil)
	r.Header.Set("Origin", "http://a.example")
	if got, want := getURLs(t, h, r), []string{"stun:stun.global.example:3478", "turn:turn.a.example:3478"}; !slices.Equal(got, want) {
		t.Errorf("Origin-header request: urls = %v, want %v", got, want)
	}

	// Only GET is allowed.
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, "/api/iceServers", nil))
	if rec.Code != http.StatusMethodNotAllowed {
		t.Errorf("POST status = %d, want %d", rec.Code, http.StatusMethodNotAllowed)
	}
}

func TestIceServersHandlerPreservesCredentialGroups(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "http://server.example/api/iceServers", nil)
	req.Header.Set("Origin", "http://a.example")
	body := getBody(t, testHandler(), req)
	want := []webrtc.ICEServer{
		{URLs: []string{"stun:stun.global.example:3478"}},
		{
			URLs: []string{"stun:stun.global.example:3478", "turn:turn.a.example:3478"}, Username: "a-user",
			Credential: "a-password", CredentialType: webrtc.ICECredentialTypePassword,
		},
	}
	if !reflect.DeepEqual(body.ICEServers, want) {
		t.Fatalf("iceServers = %#v, want %#v", body.ICEServers, want)
	}
}

func TestIceServersHandlerKeepsSameURIWithDifferentCredentials(t *testing.T) {
	h := NewIceServersHandler([]IceServerEntry{
		{ICEServer: webrtc.ICEServer{URLs: []string{"turn:shared.example:3478?transport=udp"}}},
		{ICEServer: webrtc.ICEServer{
			URLs:     []string{"turn:shared.example:3478?transport=udp"},
			Username: "a-user", Credential: "a-password", CredentialType: webrtc.ICECredentialTypePassword,
		}, AllowedOrigin: "http://a.example"},
	})
	req := httptest.NewRequest(http.MethodGet, "http://server.example/api/iceServers", nil)
	req.Header.Set("Origin", "http://a.example")
	body := getBody(t, h, req)
	if want := []string{"turn:shared.example:3478?transport=udp"}; !slices.Equal(body.URLs, want) {
		t.Fatalf("flat urls = %v, want deduplicated %v", body.URLs, want)
	}
	if len(body.ICEServers) != 2 {
		t.Fatalf("structured groups = %d, want both credential groups: %#v", len(body.ICEServers), body.ICEServers)
	}
	if got := body.ICEServers[1]; got.Username != "a-user" || got.Credential != "a-password" ||
		!slices.Equal(got.URLs, []string{"turn:shared.example:3478?transport=udp"}) {
		t.Fatalf("credentialed duplicate URI group = %#v, want intact URLs and credentials", got)
	}
}

// TestIceServersHandlerEmpty checks that an unconfigured handler answers
// an empty JSON array, never null.
func TestIceServersHandlerEmpty(t *testing.T) {
	h := NewIceServersHandler(nil)
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/api/iceServers", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want %d", rec.Code, http.StatusOK)
	}
	var body map[string]json.RawMessage
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode response: %v", err)
	}
	if got := string(body["urls"]); got != "[]" {
		t.Errorf("urls = %s, want []", got)
	}
	if got := string(body["iceServers"]); got != "[]" {
		t.Errorf("iceServers = %s, want []", got)
	}
}
