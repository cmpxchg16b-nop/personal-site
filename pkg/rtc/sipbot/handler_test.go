package sipbot

import (
	"context"
	"errors"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pion/webrtc/v4"

	"personal-site/pkg/models/ss"
	"personal-site/pkg/rtc/msg_handler"
	"personal-site/pkg/sipbridge"
	"personal-site/pkg/siptunnel"
)

type fakeBackend struct {
	mu       sync.Mutex
	requests []sipbridge.Request
	handler  func(sipbridge.Request) (*sipbridge.Response, error)
	onEvent  func(sipbridge.Event)
}

func (b *fakeBackend) SetEventHandler(handler func(sipbridge.Event)) { b.onEvent = handler }

func (b *fakeBackend) Call(_ context.Context, request sipbridge.Request) (*sipbridge.Response, error) {
	b.mu.Lock()
	b.requests = append(b.requests, request)
	handler := b.handler
	b.mu.Unlock()
	if handler != nil {
		return handler(request)
	}
	return &sipbridge.Response{RequestID: request.RequestID, OK: true}, nil
}

func (b *fakeBackend) matching(op string) []sipbridge.Request {
	b.mu.Lock()
	defer b.mu.Unlock()
	var result []sipbridge.Request
	for _, request := range b.requests {
		if request.Op == op {
			result = append(result, request)
		}
	}
	return result
}

type sentOpaque struct {
	peer    ss.SubscriberId
	payload string
}

type fakeChat struct {
	mu      sync.Mutex
	owners  map[ss.SubscriberId]ss.UserId
	sent    []sentOpaque
	sendErr error
}

func (c *fakeChat) PeerUserID(peer ss.SubscriberId) ss.UserId {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.owners[peer]
}

func (c *fakeChat) SendOpaque(peer ss.SubscriberId, payload string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.sendErr != nil {
		return c.sendErr
	}
	c.sent = append(c.sent, sentOpaque{peer: peer, payload: payload})
	return nil
}

func (c *fakeChat) lastSent(t *testing.T) sentOpaque {
	t.Helper()
	c.mu.Lock()
	defer c.mu.Unlock()
	if len(c.sent) == 0 {
		t.Fatal("no opaque browser message was sent")
	}
	return c.sent[len(c.sent)-1]
}

type fakeWriter struct {
	mu      sync.Mutex
	replies []string
	reject  int
}

func (w *fakeWriter) Reply(text string) (ss.MsgId, error) {
	w.mu.Lock()
	w.replies = append(w.replies, text)
	w.mu.Unlock()
	return ss.MsgId(uuid.NewString()), nil
}
func (*fakeWriter) Amend(ss.MsgId, string) error { return nil }
func (*fakeWriter) Invite(msg_handler.MediaKind) (string, error) {
	return "", errors.New("not implemented")
}
func (*fakeWriter) Accept(...webrtc.TrackLocal) error      { return errors.New("not implemented") }
func (w *fakeWriter) Reject(code int, _ string) error      { w.reject = code; return nil }
func (*fakeWriter) Cancel(string) error                    { return nil }
func (*fakeWriter) Bye(string) error                       { return nil }
func (*fakeWriter) AttachMedia(...webrtc.TrackLocal) error { return errors.New("not implemented") }
func (*fakeWriter) AttachMediaWithCodecPreferences(webrtc.TrackLocal, []webrtc.RTPCodecParameters) error {
	return errors.New("not implemented")
}
func (*fakeWriter) DetachMedia(...webrtc.TrackLocal) error                 { return nil }
func (*fakeWriter) OnTrack(func(*webrtc.TrackRemote, *webrtc.RTPReceiver)) {}

func (w *fakeWriter) texts() []string {
	w.mu.Lock()
	defer w.mu.Unlock()
	return append([]string(nil), w.replies...)
}

func (w *fakeWriter) waitText(t *testing.T, contains string) string {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		for _, text := range w.texts() {
			if strings.Contains(text, contains) {
				return text
			}
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatalf("no reply contains %q; replies=%q", contains, w.texts())
	return ""
}

type fakeWriters map[ss.SubscriberId]*fakeWriter

func (w fakeWriters) WriterFor(peer ss.SubscriberId) msg_handler.ResponseWriter { return w[peer] }

func testHandler(owner ss.UserId) (*Handler, *fakeBackend, *fakeChat, *fakeWriter) {
	backend := &fakeBackend{}
	chat := &fakeChat{owners: map[ss.SubscriberId]ss.UserId{"peer-alice": owner}}
	writer := &fakeWriter{}
	h := newHandler(chat, backend, slog.New(slog.DiscardHandler))
	h.writers = fakeWriters{"peer-alice": writer}
	return h, backend, chat, writer
}

func testChat(text string) *msg_handler.ChatMessage {
	return &msg_handler.ChatMessage{Message: msg_handler.Message{From: "peer-alice", MsgId: ss.MsgId(uuid.NewString())}, Text: text}
}

func TestAdapterRegistrationCommands(t *testing.T) {
	h, backend, _, writer := testHandler("visitor:alice")
	credential := siptunnel.Credential{ID: "credential-two", SIPURI: "sip:1002@pbx.example:5070", Transport: "tcp", Enabled: true, Registration: siptunnel.Registration{State: "registered"}}
	backend.handler = func(request sipbridge.Request) (*sipbridge.Response, error) {
		response := &sipbridge.Response{RequestID: request.RequestID, OK: true}
		switch request.Op {
		case sipbridge.OpRegistrationSave:
			response.Registration = &credential
		case sipbridge.OpRegistrationList:
			response.Registrations = []siptunnel.Credential{credential}
		case sipbridge.OpRegistrationDel:
			response.Registration = &credential
		}
		return response, nil
	}

	h.HandleChatMessage(context.Background(), testChat("/register --transport tcp 1002@pbx.example:5070 secret"), writer)
	saved := backend.matching(sipbridge.OpRegistrationSave)
	if len(saved) != 1 || saved[0].Owner != "visitor:alice" || saved[0].Input.Server != "pbx.example:5070" || saved[0].Input.Username != "1002" || saved[0].Input.Transport != "tcp" || saved[0].Input.Enabled == nil || !*saved[0].Input.Enabled {
		t.Fatalf("register request = %+v", saved)
	}
	if strings.Contains(writer.texts()[0], "secret") || !strings.Contains(writer.texts()[0], "Registration saved") {
		t.Fatalf("register reply leaked the password or missed success: %q", writer.texts())
	}

	h.HandleChatMessage(context.Background(), testChat("/list-registrations"), writer)
	writer.waitText(t, "credential-two")
	h.HandleChatMessage(context.Background(), testChat("/unregister credential-two"), writer)
	deleted := backend.matching(sipbridge.OpRegistrationDel)
	if len(deleted) != 1 || deleted[0].Selector != "credential-two" || deleted[0].Owner != "visitor:alice" {
		t.Fatalf("delete request = %+v", deleted)
	}
	writer.waitText(t, "Unregistered sip:1002@pbx.example:5070")

	h.HandleChatMessage(context.Background(), testChat("/unregister"), writer)
	writer.waitText(t, "Usage: /unregister")
}

func TestAdapterCallSignalsOriginatingBrowser(t *testing.T) {
	h, backend, chat, writer := testHandler("visitor:alice")
	registration := &siptunnel.Credential{ID: "credential-two", SIPURI: "sip:1002@pbx.example"}
	backend.handler = func(request sipbridge.Request) (*sipbridge.Response, error) {
		response := &sipbridge.Response{RequestID: request.RequestID, OK: true}
		if request.Op == sipbridge.OpRegistrationGet {
			response.Registration = registration
		}
		return response, nil
	}
	h.HandleChatMessage(context.Background(), testChat("/video-call --from sip:1002@pbx.example 2002"), writer)
	if got := backend.matching("calls.start"); len(got) != 0 {
		t.Fatal("the adapter created a backend SIP call instead of signalling the browser")
	}
	sent := chat.lastSent(t)
	envelope, err := sipbridge.Decode(sent.payload)
	if err != nil {
		t.Fatal(err)
	}
	request := envelope.Request
	if sent.peer != "peer-alice" || request.Op != sipbridge.OpBrowserDial || request.Owner != "" || request.Call.Kind != "video" || request.Call.CredentialID != registration.ID || request.Call.Target != "2002" {
		t.Fatalf("browser dial = %+v to %q", request, sent.peer)
	}
	callID := request.Call.CallID
	response := &sipbridge.Response{RequestID: request.RequestID, OK: true, Call: &siptunnel.SIPCallEvent{CallId: callID}}
	h.handleBrowserResponse("peer-alice", response)
	writer.waitText(t, "Dialing 2002")
	// ICE-only events have no state and must not become blank chat messages.
	beforeEmpty := len(writer.texts())
	h.handleBackendEvent(sipbridge.Event{EventID: uuid.NewString(), Owner: "visitor:alice", Call: &siptunnel.SIPCallEvent{CallId: callID, Direction: "outgoing"}})
	time.Sleep(10 * time.Millisecond)
	if len(writer.texts()) != beforeEmpty {
		t.Fatal("an ICE-only event produced an empty chat status")
	}

	event := sipbridge.Event{EventID: uuid.NewString(), Owner: "visitor:alice", Call: &siptunnel.SIPCallEvent{CallId: callID, Direction: "outgoing", State: "accepted"}}
	h.handleBackendEvent(event)
	writer.waitText(t, "accepted")
	// A duplicate event and a foreign-owner event cannot produce more output.
	before := len(writer.texts())
	event.EventID = uuid.NewString()
	event.Owner = "visitor:mallory"
	h.handleBackendEvent(event)
	time.Sleep(10 * time.Millisecond)
	if len(writer.texts()) != before {
		t.Fatal("foreign owner event reached the chat")
	}
}

func TestAdapterForwardsBrowserDTMF(t *testing.T) {
	h, backend, chat, writer := testHandler("visitor:alice")
	backend.handler = func(request sipbridge.Request) (*sipbridge.Response, error) {
		response := &sipbridge.Response{RequestID: request.RequestID, OK: true}
		if request.Op == sipbridge.OpRegistrationGet {
			response.Registration = &siptunnel.Credential{ID: "credential-one", SIPURI: "sip:1001@pbx.example"}
		}
		return response, nil
	}
	h.HandleChatMessage(context.Background(), testChat("/call 2002"), writer)
	request := chat.lastSent(t)
	dial, err := sipbridge.Decode(request.payload)
	if err != nil {
		t.Fatal(err)
	}
	callID := dial.Request.Call.CallID
	h.handleBackendEvent(sipbridge.Event{EventID: uuid.NewString(), Owner: "visitor:alice", Call: &siptunnel.SIPCallEvent{CallId: callID, Direction: "outgoing", State: "accepted"}})

	digitRequest := sipbridge.Request{RequestID: uuid.NewString(), Op: sipbridge.OpBrowserDTMF, DTMF: &sipbridge.DTMFRequest{CallID: callID, Digit: "5"}}
	payload, err := sipbridge.Encode(sipbridge.Envelope{Protocol: sipbridge.Protocol, Request: &digitRequest})
	if err != nil {
		t.Fatal(err)
	}
	h.handleOpaque(context.Background(), ss.WellKnownChIdMain, "peer-alice", payload)
	deadline := time.Now().Add(2 * time.Second)
	for len(backend.matching(sipbridge.OpCallDTMF)) == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	forwarded := backend.matching(sipbridge.OpCallDTMF)
	if len(forwarded) != 1 || forwarded[0].Owner != "visitor:alice" || forwarded[0].DTMF.CallID != callID || forwarded[0].DTMF.Digit != "5" {
		t.Fatalf("DTMF request = %+v", forwarded)
	}
	// Duplicate request ids are idempotent and do not emit another key.
	h.handleOpaque(context.Background(), ss.WellKnownChIdMain, "peer-alice", payload)
	time.Sleep(10 * time.Millisecond)
	if len(backend.matching(sipbridge.OpCallDTMF)) != 1 {
		t.Fatal("duplicate DTMF request was forwarded twice")
	}
}

func TestAdapterIncomingMessageFanout(t *testing.T) {
	h, _, chat, alice := testHandler("visitor:alice")
	aliceTwo := &fakeWriter{}
	mallory := &fakeWriter{}
	chat.owners["peer-alice-2"] = "visitor:alice"
	chat.owners["peer-mallory"] = "visitor:mallory"
	h.writers = fakeWriters{"peer-alice": alice, "peer-alice-2": aliceTwo, "peer-mallory": mallory}
	h.bindPeer("peer-alice", "visitor:alice")
	h.bindPeer("peer-alice-2", "visitor:alice")
	h.bindPeer("peer-mallory", "visitor:mallory")

	h.handleBackendEvent(sipbridge.Event{EventID: uuid.NewString(), Owner: "visitor:alice", Message: &siptunnel.SIPMessageEvent{
		MessageId: uuid.NewString(), Direction: "incoming", RemoteUri: "sip:2002@pbx.example", LocalUri: "sip:1001@pbx.example", Text: "hello from SIP",
	}})
	alice.waitText(t, "Message from sip:2002@pbx.example to sip:1001@pbx.example:\n\nhello from SIP")
	aliceTwo.waitText(t, "hello from SIP")
	if len(mallory.texts()) != 0 {
		t.Fatalf("foreign peer received %+v", mallory.texts())
	}
}

func TestAdapterGuards(t *testing.T) {
	h, backend, _, writer := testHandler("")
	h.HandleChatMessage(context.Background(), testChat("/list-registrations"), writer)
	writer.waitText(t, ownerUnknown)
	if len(backend.requests) != 0 {
		t.Fatal("an unknown owner reached the backend")
	}
	for _, command := range []string{"/my-number", "/yellow-page", "/test-call", "/hangup", "/unknown"} {
		h.HandleChatMessage(context.Background(), testChat(command), writer)
		writer.waitText(t, unknownCommand)
	}

	h.HandleCalling(context.Background(), &msg_handler.SipMessage{Method: msg_handler.SipMethodInvite}, writer)
	if writer.reject != msg_handler.SipCodeDecline {
		t.Fatalf("internal INVITE response = %d, want 603", writer.reject)
	}
}

func TestAdapterSubscriptionLeaveRejoinIsSerialized(t *testing.T) {
	h, backend, _, _ := testHandler("visitor:alice")
	h.HandlePeerSessionStart(context.Background(), "peer-alice")
	deadline := time.Now().Add(2 * time.Second)
	for len(backend.matching(sipbridge.OpEventsSubscribe)) == 0 && time.Now().Before(deadline) {
		time.Sleep(time.Millisecond)
	}
	if len(backend.matching(sipbridge.OpEventsSubscribe)) != 1 {
		t.Fatal("initial subscription was not established")
	}

	started := make(chan struct{})
	release := make(chan struct{})
	actual := true
	backend.handler = func(request sipbridge.Request) (*sipbridge.Response, error) {
		backend.mu.Lock()
		if request.Op == sipbridge.OpEventsSubscribe {
			actual = true
		}
		backend.mu.Unlock()
		if request.Op == sipbridge.OpEventsUnsubscribe {
			close(started)
			<-release
			backend.mu.Lock()
			actual = false
			backend.mu.Unlock()
		}
		return &sipbridge.Response{RequestID: request.RequestID, OK: true}, nil
	}
	h.HandlePeerSessionEnd(context.Background(), "peer-alice")
	select {
	case <-started:
	case <-time.After(2 * time.Second):
		t.Fatal("the leave unsubscribe did not start")
	}
	// Rejoin while the old unsubscribe is still in flight. The actor must
	// reconcile this newer desired state after the old operation completes.
	h.HandlePeerSessionStart(context.Background(), "peer-alice")
	close(release)
	if err := h.ensureSubscription("visitor:alice"); err != nil {
		t.Fatal(err)
	}
	backend.mu.Lock()
	got := actual
	backend.mu.Unlock()
	if !got {
		t.Fatal("delayed unsubscribe won over the newer rejoin subscription")
	}
}

func TestAdapterLateBrowserResponseAfterTimeout(t *testing.T) {
	h, backend, chat, writer := testHandler("visitor:alice")
	h.browserResponseTimeout = 20 * time.Millisecond
	backend.handler = func(request sipbridge.Request) (*sipbridge.Response, error) {
		response := &sipbridge.Response{RequestID: request.RequestID, OK: true}
		if request.Op == sipbridge.OpRegistrationGet {
			response.Registration = &siptunnel.Credential{ID: "credential-one", SIPURI: "sip:1001@pbx.example"}
		}
		return response, nil
	}
	h.HandleChatMessage(context.Background(), testChat("/call 2002"), writer)
	writer.waitText(t, "response is delayed")
	if len(chat.sent) != 1 {
		t.Fatalf("browser dial sends = %d, want one", len(chat.sent))
	}
	h.HandleChatMessage(context.Background(), testChat("/call 2002"), writer)
	writer.waitText(t, "do not retry it blindly")
	if len(chat.sent) != 1 {
		t.Fatal("a timed-out request was blindly sent again")
	}

	envelope, err := sipbridge.Decode(chat.sent[0].payload)
	if err != nil {
		t.Fatal(err)
	}
	callID := envelope.Request.Call.CallID
	h.handleBrowserResponse("peer-alice", &sipbridge.Response{RequestID: envelope.Request.RequestID, OK: true, Call: &siptunnel.SIPCallEvent{CallId: callID}})
	writer.waitText(t, "Dialing 2002")
	h.handleBackendEvent(sipbridge.Event{EventID: uuid.NewString(), Owner: "visitor:alice", Call: &siptunnel.SIPCallEvent{CallId: callID, Direction: "outgoing", State: "accepted"}})
	writer.waitText(t, "accepted")
}
