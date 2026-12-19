package e2e

import (
	"context"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"

	pkgauth "personal-site/pkg/auth"
	"personal-site/pkg/models/ss"
	"personal-site/pkg/siptunnel"
)

// sipSessionToken signs a session token for the user-level SIP tests. An
// empty email leaves the token without one, so the session's identity in the
// sip channel falls back to its subject id.
func sipSessionToken(t *testing.T, sub, username, email string) string {
	t.Helper()
	issuer := pkgauth.NewStaticKeyJWTIssuer(
		pkgauth.NewStaticSecretProvider([]byte("personal-site-e2e-secret")), "e2e")
	claims := jwt.MapClaims{
		"sub":      sub,
		"jti":      uuid.NewString(),
		"username": username,
		"exp":      time.Now().Add(time.Hour).Unix(),
	}
	if email != "" {
		claims["email"] = email
	}
	token, err := issuer.IssueToken(context.Background(), claims)
	if err != nil {
		t.Fatalf("issue a session token for %s: %v", sub, err)
	}
	return token
}

func TestUserSipTunnelOutboundCallAndMessages(t *testing.T) {
	topo := startUserSipTopology(t)
	alice := mustDialTunnel(t, topo, sipSessionToken(t, "visitor:alice", "alice", " Alice@Example.COM "))
	if alice.self != "alice@example.com" {
		t.Fatalf("alice's identity in the sip channel = %q, want her normalized email", alice.self)
	}
	alice.hello()

	// The credential is created through the tunnel, and the sip subcommand —
	// not the main process — registers it with the PBX.
	credentialID := alice.createCredential(topo.pbx.address, "1001", "secret")
	credential := alice.waitRegistered(credentialID)
	if credential.SIPURI != "sip:1001@127.0.0.1" || credential.Transport != "udp" {
		t.Fatalf("credential = %+v, want the PBX account", credential)
	}
	registration := topo.pbx.waitRegistration(t, "1001")
	if registration.contact == "" || registration.source == "" {
		t.Fatalf("PBX registration = %+v, want a Contact and a source", registration)
	}

	// Outbound call: browser offer/answer and ICE through the tunnel, real
	// SIP dialog with the PBX, RTP relayed both ways.
	call := alice.dial(credentialID, "2002")
	pbxCall := topo.pbx.waitOutboundCall(t)
	call.waitState("dialing")
	call.waitState("answering")
	call.waitState("accepted")
	call.startMedia()
	call.waitMedia()
	if got := pbxCall.rtpIn.Load(); got < 20 {
		t.Fatalf("the PBX received %d RTP packets from the browser leg", got)
	}

	call.control("hangup")
	call.waitState("ended")
	pbxCall.waitEnded(t)
	call.close()

	// Pager-mode MESSAGE, both directions.
	messageID := alice.sendMessage(credentialID, "2002", "hello from the tunnel")
	result := alice.waitMessage("the MESSAGE result", func(message *siptunnel.SIPMessageEvent) bool {
		return message.MessageId == messageID
	})
	if result.State != "sent" || result.Direction != "outgoing" {
		t.Fatalf("MESSAGE result = %+v, want a sent outgoing message", result)
	}
	if count := topo.pbx.messageCount("hello from the tunnel"); count != 1 {
		t.Fatalf("the PBX received %d MESSAGEs, want exactly one", count)
	}
	if status := mustSendMessage(t, topo.pbx, "1001", "hello from the PBX"); status != 200 {
		t.Fatalf("inbound MESSAGE status = %d, want 200", status)
	}
	incoming := alice.waitMessage("the inbound MESSAGE", func(message *siptunnel.SIPMessageEvent) bool {
		return message.Direction == "incoming"
	})
	if incoming.Text != "hello from the PBX" || incoming.State != "received" {
		t.Fatalf("inbound MESSAGE = %+v", incoming)
	}

	// Deleting the credential de-REGISTERs it from the PBX.
	if response := alice.request(siptunnel.CredentialRequest{
		Op: siptunnel.CredentialOpDelete, ID: credentialID,
	}); response.Status != 204 {
		t.Fatalf("delete credential = %+v, want 204", response)
	}
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if hasRegistrationKind(topo.pbx, "1001", "unregister") {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("the sip subcommand never de-REGISTERed the deleted credential")
}

func hasRegistrationKind(pbx *loopbackPBX, username, kind string) bool {
	pbx.mu.Lock()
	defer pbx.mu.Unlock()
	for _, registration := range pbx.registrations {
		if registration.from == username && registration.kind == kind {
			return true
		}
	}
	return false
}

func TestUserSipTunnelInboundParallelRinging(t *testing.T) {
	topo := startUserSipTopology(t)
	// Two tabs of one session and a second session of the same user: one
	// identity, three deliveries.
	tab1 := mustDialTunnel(t, topo, sipSessionToken(t, "visitor:alice", "alice", "alice@example.com"))
	tab2 := mustDialTunnel(t, topo, sipSessionToken(t, "visitor:alice", "alice", "alice@example.com"))
	tab3 := mustDialTunnel(t, topo, sipSessionToken(t, "visitor:alice", "alice", "alice@example.com"))
	for _, tab := range []*tunnelClient{tab1, tab2, tab3} {
		if tab.self != "alice@example.com" {
			t.Fatalf("identity = %q, want the shared email identity", tab.self)
		}
		tab.hello()
	}
	credentialID := tab1.createCredential(topo.pbx.address, "1001", "secret")
	tab1.waitRegistered(credentialID)
	topo.pbx.waitRegistration(t, "1001")

	// The PBX calls the registered AOR; every delivery rings.
	type dialResult struct {
		call *pbxCall
		err  error
	}
	results := make(chan dialResult, 1)
	go func() {
		call, err := topo.pbx.dial("1001")
		results <- dialResult{call: call, err: err}
	}()
	ringing1 := tab1.waitRinging()
	ringing2 := tab2.waitRinging()
	ringing3 := tab3.waitRinging()
	if ringing1.CallId != ringing2.CallId || ringing2.CallId != ringing3.CallId {
		t.Fatalf("the deliveries rang different calls: %s, %s, %s", ringing1.CallId, ringing2.CallId, ringing3.CallId)
	}

	// The second tab answers: it wins, the others are cancelled.
	call := tab2.accept(ringing2.CallId)
	call.waitState("answering")
	call.waitState("accepted")
	for _, tab := range []*tunnelClient{tab1, tab3} {
		event := tab.waitCallEvent("the cancellation of the losing delivery", func(event *siptunnel.SIPCallEvent) bool {
			return event.CallId == ringing1.CallId && event.State == "cancelled"
		})
		if !strings.Contains(event.Reason, "another delivery") {
			t.Fatalf("losing delivery cancellation = %+v, want the parallel-ringing reason", event)
		}
	}
	result := <-results
	if result.err != nil {
		t.Fatal(result.err)
	}
	call.startMedia()
	call.waitMedia()
	if got := result.call.rtpIn.Load(); got < 20 {
		t.Fatalf("the PBX received %d RTP packets from the browser leg", got)
	}

	// The PBX hangs up: the winning delivery sees the call end.
	result.call.hangup(t)
	call.waitState("ended")
	call.close()
}

func TestUserSipTunnelIsolationAndOpaqueRelay(t *testing.T) {
	topo := startUserSipTopology(t)
	alice := mustDialTunnel(t, topo, sipSessionToken(t, "visitor:alice", "alice", "alice@example.com"))
	mallory := mustDialTunnel(t, topo, sipSessionToken(t, "visitor:mallory", "mallory", "mallory@example.com"))
	alice.hello()
	mallory.hello()

	// The main process serves no SIP surface at all any more.
	for _, path := range []string{"/api/sip/ws", "/api/sip/credentials"} {
		response := getWithCookie(t, topo.baseURL+path, sipSessionToken(t, "visitor:alice", "alice", ""))
		response.Body.Close()
		if response.StatusCode != http.StatusNotFound {
			t.Fatalf("GET %s = %d, want 404", path, response.StatusCode)
		}
	}

	// Mallory writes a c2c that claims to come from the service and is
	// addressed to alice's identity. The transport stamps her own identity
	// as the source, so alice's client discards it.
	forged := siptunnel.Envelope{DeliveryID: alice.deliveryID, SIPCall: &siptunnel.SIPCallEvent{
		CallId: uuid.NewString(), Direction: "incoming", State: "ringing",
	}}
	if err := mallory.sendRawEnvelope("sip:1001@pbx.example", siptunnel.ServiceSubscriberID, forged); err != nil {
		t.Fatalf("send the forged service event: %v", err)
	}
	expectNoCallEvent(t, alice, "a forged service event")

	// Mallory cannot take over alice's delivery either: the service drops an
	// envelope that claims a delivery belonging to another user.
	if err := mallory.sendRawEnvelope(alice.self, siptunnel.ServiceSubscriberID, siptunnel.Envelope{
		DeliveryID: alice.deliveryID, Hello: &siptunnel.Hello{},
	}); err != nil {
		t.Fatalf("send the forged delivery hello: %v", err)
	}
	expectNoEnvelope(t, mallory, "an acknowledgement of a foreign delivery")

	// Credential ownership follows the authenticated session: mallory sees
	// none of alice's credentials and cannot dial with one of them.
	aliceCredential := alice.createCredential(topo.pbx.address, "1001", "secret")
	alice.waitRegistered(aliceCredential)
	list := mallory.request(siptunnel.CredentialRequest{Op: siptunnel.CredentialOpList})
	if list.Status != 200 || len(list.Credentials) != 0 {
		t.Fatalf("mallory's credential list = %+v, want empty", list)
	}
	if response := mallory.request(siptunnel.CredentialRequest{
		Op: siptunnel.CredentialOpGet, ID: aliceCredential,
	}); response.Status != 404 {
		t.Fatalf("mallory's read of alice's credential = %+v, want 404", response)
	}
	abuse := mallory.dial(aliceCredential, "2002")
	failed := abuse.waitEvent("the rejection of the foreign credential", func(event *siptunnel.SIPCallEvent) bool {
		return event.State == "failed"
	})
	if failed.Reason != "credential not found" {
		t.Fatalf("foreign dial = %+v, want credential not found", failed.Reason)
	}
	abuse.close()
}

func TestUserSipTunnelServiceUnavailableUntilRegistered(t *testing.T) {
	topo := newUserSipTopology(t)
	client := mustDialTunnel(t, topo, sipSessionToken(t, "visitor:alice", "alice", ""))

	// Without the sip subcommand the relay cannot resolve the service's
	// address: the presence probe is answered with SubscriberNotFound.
	err := client.probeError(3 * time.Second)
	if err == nil || err.ErrorCode != 2 {
		t.Fatalf("probe without the service = %+v, want SubscriberNotFound", err)
	}
	if err := client.sendEnvelope(siptunnel.Envelope{Hello: &siptunnel.Hello{}}); err != nil {
		t.Fatalf("send hello: %v", err)
	}
	select {
	case reply := <-client.replies:
		if reply.S2CEv.Err == nil || reply.S2CEv.Err.ErrorCode != 2 {
			t.Fatalf("opaque message without the service = %+v, want SubscriberNotFound", reply.S2CEv)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("the relay never answered the message addressed to the missing service")
	}

	// Once the service registers, the same probe is answered and the
	// delivery can be announced.
	topo.startService()
	if !client.probe(5 * time.Second) {
		t.Fatal("the service is still unreachable after it registered")
	}
	client.hello()
}

func getWithCookie(t *testing.T, url, token string) *http.Response {
	t.Helper()
	request, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	request.AddCookie(&http.Cookie{Name: "jwt", Value: token})
	response, err := http.DefaultClient.Do(request)
	if err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
	return response
}

func expectNoCallEvent(t *testing.T, client *tunnelClient, what string) {
	t.Helper()
	select {
	case event := <-client.calls:
		t.Fatalf("%s reached the client: %+v", what, event)
	case envelope := <-client.events:
		t.Fatalf("%s reached the client: %+v", what, envelope)
	case <-time.After(500 * time.Millisecond):
	}
}

func expectNoEnvelope(t *testing.T, client *tunnelClient, what string) {
	t.Helper()
	select {
	case envelope := <-client.events:
		t.Fatalf("%s reached the client: %+v", what, envelope)
	case event := <-client.calls:
		t.Fatalf("%s reached the client: %+v", what, event)
	case <-time.After(500 * time.Millisecond):
	}
}

// sendRawEnvelope writes a c2c with a caller-chosen source and destination —
// what a malicious client would send. The transport stamps what it stamps.
func (c *tunnelClient) sendRawEnvelope(toSubscriber ss.SubscriberId, fromSubscriber ss.SubscriberId, envelope siptunnel.Envelope) error {
	data, err := json.Marshal(envelope)
	if err != nil {
		return err
	}
	return c.write(&ss.SignallingEvent{
		From:  ss.EPAddr{UserId: "forged-user", UserSessionId: "forged-session"},
		To:    c.provider,
		MsgId: ss.MsgId(uuid.NewString()),
		C2CEv: &ss.ClientToClientEv{
			ChannelId:      ss.WellKnownChIdSIP,
			FromSubscriber: fromSubscriber,
			ToSubscriber:   toSubscriber,
			Opaque:         string(data),
		},
	})
}
