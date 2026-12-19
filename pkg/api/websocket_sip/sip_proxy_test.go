package websocket_sip

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"

	"personal-site/pkg/api/websocket_ss"
	"personal-site/pkg/models/ss"
	pkgsession "personal-site/pkg/session"
	pkgutils "personal-site/pkg/utils"
)

type recordedSIP struct {
	userID     ss.UserId
	deliveryID string
	call       *ss.SIPCallEvent
	message    *ss.SIPMessageEvent
}

type recordingSIPHandler struct {
	events       chan recordedSIP
	disconnected chan string
}

func newRecordingSIPHandler() *recordingSIPHandler {
	return &recordingSIPHandler{events: make(chan recordedSIP, 16), disconnected: make(chan string, 16)}
}

func (h *recordingSIPHandler) HandleSIP(userID ss.UserId, deliveryID string, call *ss.SIPCallEvent, message *ss.SIPMessageEvent) {
	h.events <- recordedSIP{userID: userID, deliveryID: deliveryID, call: call, message: message}
}

func (h *recordingSIPHandler) SIPDisconnected(deliveryID string) { h.disconnected <- deliveryID }

func (h *recordingSIPHandler) nextEvent(t *testing.T) recordedSIP {
	t.Helper()
	select {
	case ev := <-h.events:
		return ev
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for SIP event")
		return recordedSIP{}
	}
}

func (h *recordingSIPHandler) nextDisconnect(t *testing.T) string {
	t.Helper()
	select {
	case id := <-h.disconnected:
		return id
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for SIP disconnect")
		return ""
	}
}

func startTestProxy(t *testing.T, handler SIPHandler) (*httptest.Server, *SIPProxyHandler) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	sm := pkgsession.NewOnMemorySessionManager()
	proxy := NewSIPProxyHandler(ctx, sm)
	proxy.SetSIPHandler(handler)
	sessionized := pkgsession.WithSessionId(proxy, sm)
	adapter := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx := r.Context()
		if value := r.Header.Get("X-Test-UserId"); value != "" {
			ctx = context.WithValue(ctx, pkgutils.CtxKeySubjectId, value)
		}
		if value := r.Header.Get("X-Test-SessionId"); value != "" {
			ctx = context.WithValue(ctx, pkgutils.CtxKeySessionId, value)
		}
		if value := r.Header.Get("X-Test-Username"); value != "" {
			ctx = context.WithValue(ctx, pkgutils.CtxKeyUsername, value)
		}
		sessionized.ServeHTTP(w, r.WithContext(ctx))
	})
	srv := httptest.NewServer(adapter)
	t.Cleanup(func() {
		srv.Close()
		cancel()
	})
	return srv, proxy
}

func dialProxy(t *testing.T, srv *httptest.Server, userID, sessionID string) *websocket.Conn {
	t.Helper()
	header := http.Header{}
	header.Set("X-Test-UserId", userID)
	header.Set("X-Test-SessionId", sessionID)
	header.Set("X-Test-Username", userID)
	url := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, _, err := websocket.DefaultDialer.Dial(url, header)
	if err != nil {
		t.Fatalf("dial SIP proxy: %v", err)
	}
	t.Cleanup(func() { conn.Close() })
	hello := readProxyEvent(t, conn)
	endpoint := ss.EPAddr{UserId: ss.UserId(userID), UserSessionId: ss.UserSessionId(sessionID)}
	if hello.From.ServiceId != ss.WellKnownSvcIdSIP || hello.To != endpoint ||
		hello.S2CEv == nil || hello.S2CEv.Endpoint == nil || *hello.S2CEv.Endpoint != endpoint {
		t.Fatalf("SIP hello = %+v, want SIP service and endpoint %+v", hello, endpoint)
	}
	return conn
}

func writeProxyEvent(t *testing.T, conn *websocket.Conn, ev *ss.SignallingEvent) {
	t.Helper()
	data, err := json.Marshal(ev)
	if err != nil {
		t.Fatal(err)
	}
	if err := conn.WriteMessage(websocket.TextMessage, data); err != nil {
		t.Fatal(err)
	}
}

func readProxyEvent(t *testing.T, conn *websocket.Conn) *ss.SignallingEvent {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, data, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("read SIP proxy event: %v", err)
	}
	var ev ss.SignallingEvent
	if err := json.Unmarshal(data, &ev); err != nil {
		t.Fatal(err)
	}
	return &ev
}

func TestSIPProxyInboundIdentityAndDisconnect(t *testing.T) {
	recorder := newRecordingSIPHandler()
	srv, _ := startTestProxy(t, recorder)
	alice := dialProxy(t, srv, "alice", "session-a")
	writeProxyEvent(t, alice, &ss.SignallingEvent{
		From:  ss.EPAddr{UserId: "forged", UserSessionId: "forged-session"},
		C2SEv: &ss.ClientToSSEv{SIPCall: &ss.SIPCallEvent{CallId: "call-1", Action: "dial"}},
	})
	got := recorder.nextEvent(t)
	if got.userID != "alice" || got.deliveryID == "" || got.call == nil || got.call.CallId != "call-1" {
		t.Fatalf("SIP callback = %+v, want authenticated alice and call-1", got)
	}
	writeProxyEvent(t, alice, &ss.SignallingEvent{C2SEv: &ss.ClientToSSEv{Ping: &ss.PingPongMsg{PingId: "not-sip"}}})
	select {
	case unexpected := <-recorder.events:
		t.Fatalf("ordinary SS event reached SIP service: %+v", unexpected)
	case <-time.After(100 * time.Millisecond):
	}
	alice.Close()
	if id := recorder.nextDisconnect(t); id != got.deliveryID {
		t.Fatalf("disconnect id = %q, want %q", id, got.deliveryID)
	}
}

func TestSIPProxyFanoutUsesUserAndEndpoint(t *testing.T) {
	srv, proxy := startTestProxy(t, newRecordingSIPHandler())
	alice1 := dialProxy(t, srv, "alice", "session-1")
	alice2 := dialProxy(t, srv, "alice", "session-2")
	bob := dialProxy(t, srv, "bob", "session-3")
	call := &ss.SIPCallEvent{CallId: "incoming", State: "ringing"}
	ids, err := proxy.FanoutSIP(context.Background(), "alice", call, nil)
	if err != nil || len(ids) != 2 {
		t.Fatalf("FanoutSIP = %v, %v, want two deliveries", ids, err)
	}
	for _, tc := range []struct {
		conn      *websocket.Conn
		sessionID string
	}{{alice1, "session-1"}, {alice2, "session-2"}} {
		ev := readProxyEvent(t, tc.conn)
		if ev.From.ServiceId != ss.WellKnownSvcIdSIP || ev.To.UserId != "alice" ||
			ev.To.UserSessionId != ss.UserSessionId(tc.sessionID) ||
			ev.S2CEv == nil || ev.S2CEv.SIPCall == nil || ev.S2CEv.SIPCall.CallId != "incoming" {
			t.Fatalf("fanout event = %+v", ev)
		}
	}
	_ = bob.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
	if _, _, err := bob.ReadMessage(); err == nil {
		t.Fatal("bob received alice's SIP fanout")
	}
}

func TestSIPProxySendExactDelivery(t *testing.T) {
	srv, proxy := startTestProxy(t, newRecordingSIPHandler())
	alice := dialProxy(t, srv, "alice", "session-a")
	ids, err := proxy.FanoutSIP(context.Background(), "alice", &ss.SIPCallEvent{CallId: "first"}, nil)
	if err != nil || len(ids) != 1 {
		t.Fatalf("initial fanout = %v, %v", ids, err)
	}
	_ = readProxyEvent(t, alice)
	delivered, err := proxy.SendSIP(context.Background(), ids[0], nil, &ss.SIPMessageEvent{MessageId: "message-1"})
	if err != nil || !delivered {
		t.Fatalf("SendSIP = %v, %v", delivered, err)
	}
	ev := readProxyEvent(t, alice)
	if ev.S2CEv == nil || ev.S2CEv.SIPMessage == nil || ev.S2CEv.SIPMessage.MessageId != "message-1" {
		t.Fatalf("exact delivery = %+v", ev)
	}
	delivered, err = proxy.SendSIP(context.Background(), "stale", &ss.SIPCallEvent{CallId: "stale"}, nil)
	if delivered || (err != nil && !errors.Is(err, context.Canceled)) {
		t.Fatalf("stale SendSIP = %v, %v", delivered, err)
	}
}

func TestSIPProxyRejectsMissingIdentity(t *testing.T) {
	srv, _ := startTestProxy(t, newRecordingSIPHandler())
	url := "ws" + strings.TrimPrefix(srv.URL, "http")
	conn, resp, err := websocket.DefaultDialer.Dial(url, nil)
	if conn != nil {
		conn.Close()
		t.Fatal("dial without identity succeeded")
	}
	if err == nil || resp == nil || resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("identity rejection = %+v, %v, want 400", resp, err)
	}
}

func TestSIPProxyConcurrentDeliveryAndDisconnect(t *testing.T) {
	proxy := NewSIPProxyHandler(context.Background(), nil)
	endpoint := ss.EPAddr{UserId: "alice", UserSessionId: "session"}
	conn := &sipConn{
		id: "delivery", userID: "alice", endpoint: endpoint,
		port: websocket_ss.NewWebSocketPort(nil, endpoint, "", 0),
	}
	proxy.conns[conn.id] = conn
	var wg sync.WaitGroup
	for range 32 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, _ = proxy.SendSIP(context.Background(), conn.id, &ss.SIPCallEvent{CallId: "call"}, nil)
		}()
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		proxy.dropConn(conn)
	}()
	wg.Wait()
}
