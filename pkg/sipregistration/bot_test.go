package sipregistration

import (
	"context"
	"errors"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/emiago/diago/media"
	"github.com/emiago/sipgo/sip"
	"github.com/google/uuid"

	"personal-site/pkg/models/ss"
	"personal-site/pkg/sipbridge"
	"personal-site/pkg/siptunnel"
)

func botRequest(op, owner string) sipbridge.Request {
	return sipbridge.Request{RequestID: uuid.NewString(), Op: op, Owner: owner}
}

func TestBotRegistrationsResolveAndExactDelete(t *testing.T) {
	manager, _, _ := newServiceLease(t)
	service := NewService(manager, slog.New(slog.DiscardHandler))
	t.Cleanup(func() { _ = service.Close() })
	server := &BotServer{manager: manager, credentials: NewCredentialAuthority(manager), service: service, subscriptions: make(map[string]struct{})}

	list := server.execute(context.Background(), botRequest(sipbridge.OpRegistrationList, "user-alice"))
	if list.Error != nil || len(list.Registrations) != 1 || list.Registrations[0].ID != "credential-one" {
		t.Fatalf("list = %+v", list)
	}
	foreign := server.execute(context.Background(), botRequest(sipbridge.OpRegistrationList, "user-mallory"))
	if foreign.Error != nil || len(foreign.Registrations) != 0 {
		t.Fatalf("foreign list = %+v", foreign)
	}
	for _, selector := range []string{"credential-one", "sip:1001@pbx.example", "1001@pbx.example"} {
		request := botRequest(sipbridge.OpRegistrationGet, "user-alice")
		request.Selector = selector
		response := server.execute(context.Background(), request)
		if response.Error != nil || response.Registration == nil || response.Registration.ID != "credential-one" {
			t.Fatalf("resolve %q = %+v", selector, response)
		}
	}
	request := botRequest(sipbridge.OpRegistrationGet, "user-mallory")
	request.Selector = "credential-one"
	if response := server.execute(context.Background(), request); response.Error == nil || response.Error.Code != sipbridge.ErrorNotFound {
		t.Fatalf("foreign resolve = %+v, want not_found", response)
	}

	deleteForeign := botRequest(sipbridge.OpRegistrationDel, "user-mallory")
	deleteForeign.Selector = "credential-one"
	if response := server.execute(context.Background(), deleteForeign); response.Error == nil {
		t.Fatal("foreign delete succeeded")
	}
	if len(manager.List("user-alice")) != 1 {
		t.Fatal("foreign delete removed the credential")
	}
	remove := botRequest(sipbridge.OpRegistrationDel, "user-alice")
	remove.Selector = "sip:1001@pbx.example"
	removed := server.execute(context.Background(), remove)
	if removed.Error != nil || removed.Registration == nil || removed.Registration.ID != "credential-one" {
		t.Fatalf("exact delete = %+v", removed)
	}
	if len(manager.List("user-alice")) != 0 {
		t.Fatal("the selected registration still exists")
	}
}

func TestBotDefaultAndExplicitRegistrationOrder(t *testing.T) {
	manager, _, _ := newServiceLease(t)
	second, err := normalizeInput(Input{Server: "pbx.example", Username: "1002", Password: "secret", Transport: TransportUDP, Enabled: true})
	if err != nil {
		t.Fatal(err)
	}
	second.OwnerID = "user-alice"
	second.ID = "credential-two"
	expiresAt := time.Now().Add(time.Hour)
	second.Registration = Registration{State: RegistrationRegistered, ExpiresAt: &expiresAt}
	key := credentialKey{ownerID: second.OwnerID, id: second.ID}
	manager.entries[key] = &entry{key: key, credential: second, revision: 1, runtime: newServiceFakeRuntime()}
	manager.aors[second.SIPURI] = key
	server := &BotServer{manager: manager, credentials: NewCredentialAuthority(manager), subscriptions: make(map[string]struct{})}

	response := server.execute(context.Background(), botRequest(sipbridge.OpRegistrationGet, "user-alice"))
	if response.Error != nil || response.Registration == nil || response.Registration.ID != "credential-one" {
		t.Fatalf("default registration = %+v, want the first usable list entry", response)
	}
	request := botRequest(sipbridge.OpRegistrationGet, "user-alice")
	request.Selector = "credential-two"
	response = server.execute(context.Background(), request)
	if response.Error != nil || response.Registration == nil || response.Registration.ID != "credential-two" {
		t.Fatalf("explicit registration = %+v", response)
	}
}

func TestBotRegistrationUpsert(t *testing.T) {
	manager := NewManager(slog.New(slog.DiscardHandler))
	t.Cleanup(func() { _ = manager.Close() })
	manager.newRuntime = func(context.Context, Credential, *Manager) (runtime, error) {
		return newServiceFakeRuntime(), nil
	}
	server := &BotServer{manager: manager, credentials: NewCredentialAuthority(manager), subscriptions: make(map[string]struct{})}
	enabled := true
	request := botRequest(sipbridge.OpRegistrationSave, "user-alice")
	request.Input = &siptunnel.CredentialInput{Server: "pbx.example", Username: "1001", Password: "first", Transport: "udp", Enabled: &enabled}
	created := server.execute(context.Background(), request)
	if created.Error != nil || created.Registration == nil || created.Registration.Registration.State == "" {
		t.Fatalf("create = %+v", created)
	}
	id := created.Registration.ID

	request = botRequest(sipbridge.OpRegistrationSave, "user-alice")
	request.Input = &siptunnel.CredentialInput{Server: "pbx.example", Username: "1001", Password: "second", Transport: "tcp"}
	updated := server.execute(context.Background(), request)
	if updated.Error != nil || updated.Registration == nil || updated.Registration.ID != id || updated.Registration.Transport != "tcp" {
		t.Fatalf("update = %+v", updated)
	}
	if len(manager.List("user-alice")) != 1 {
		t.Fatal("upsert created a duplicate AOR")
	}
	credential, err := manager.Get("user-alice", id)
	if err != nil || credential.Password != "second" {
		t.Fatalf("updated credential = %+v, %v", credential, err)
	}
}

func TestServiceSendMessageForBackend(t *testing.T) {
	service, _, _, runtime, _, _ := newServiceForTest(t, newServiceFakeBridge("origin"))
	result, err := service.SendMessage(context.Background(), "user-alice", &siptunnel.SIPMessageEvent{
		MessageId: uuid.NewString(), CredentialId: "credential-one", Target: "2002", Text: "hello from bot", Action: "send",
	})
	if err != nil || result.State != "sent" || result.OwnerID != "user-alice" || result.RemoteUri != "sip:2002@pbx.example" {
		t.Fatalf("SendMessage = %+v, %v", result, err)
	}
	if runtime.sendCalls != 1 || runtime.sendText != "hello from bot" {
		t.Fatalf("runtime MESSAGE = %+v", runtime)
	}

	foreign, err := service.SendMessage(context.Background(), "user-mallory", &siptunnel.SIPMessageEvent{
		MessageId: uuid.NewString(), CredentialId: "credential-one", Target: "2002", Text: "must not send", Action: "send",
	})
	if err != nil || foreign.State != "failed" || runtime.sendCalls != 1 {
		t.Fatalf("foreign MESSAGE = %+v, %v; calls=%d", foreign, err, runtime.sendCalls)
	}
}

func TestServiceSendDTMF(t *testing.T) {
	service, _, _, _, _, relay := newServiceForTest(t, newServiceFakeBridge("origin"))
	callID := uuid.NewString()
	ctx, cancel := context.WithCancel(context.Background())
	call := &serviceCall{id: callID, ownerID: "user-alice", ctx: ctx, cancel: cancel}
	service.insertCall(call)
	if err := service.SendDTMF("user-alice", callID, "5"); !errors.Is(err, ErrDTMFUnavailable) {
		t.Fatalf("DTMF before accepted = %v", err)
	}
	call.accepted = true
	call.relay = relay
	if err := service.SendDTMF("user-alice", callID, "5"); err != nil {
		t.Fatal(err)
	}
	if len(relay.digits) != 1 || relay.digits[0] != '5' {
		t.Fatalf("digits = %q", relay.digits)
	}
	if err := service.SendDTMF("user-mallory", callID, "5"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("foreign DTMF = %v", err)
	}
	if err := service.SendDTMF("user-alice", callID, "55"); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("invalid DTMF = %v", err)
	}
}

func TestBotSubscriptionConnectionGenerations(t *testing.T) {
	server := &BotServer{subscriptions: make(map[string]struct{})}
	first := server.beginRun()
	subscribe := botRequest(sipbridge.OpEventsSubscribe, "user-alice")
	if response := server.executeGeneration(context.Background(), first, subscribe); response.Error != nil {
		t.Fatal(response.Error)
	}
	server.endRun(first)
	second := server.beginRun()
	// A handler from the old connection cannot restore its owner after the new
	// connection has established a fresh authority snapshot.
	stale := server.executeGeneration(context.Background(), first, subscribe)
	if stale.Error == nil {
		t.Fatal("stale-generation subscribe succeeded")
	}
	delivered, err := server.SendBotSIP(context.Background(), ss.UserId("user-alice"), nil, &siptunnel.SIPMessageEvent{MessageId: uuid.NewString()})
	if err != nil || delivered {
		t.Fatalf("stale owner on a fresh connection = %v, %v", delivered, err)
	}
	if !server.currentGeneration(second) || server.currentGeneration(first) {
		t.Fatal("connection generation did not advance")
	}
}

func TestBotEventRequiresSubscription(t *testing.T) {
	server := &BotServer{subscriptions: make(map[string]struct{})}
	delivered, err := server.SendBotSIP(context.Background(), ss.UserId("user-alice"), nil, &siptunnel.SIPMessageEvent{MessageId: uuid.NewString()})
	if err != nil || delivered {
		t.Fatalf("unsubscribed event = %v, %v", delivered, err)
	}
}

type fakeBotEventSink struct {
	mu     sync.Mutex
	events []siptunnel.SIPCallEvent
}

func (s *fakeBotEventSink) SendBotSIP(_ context.Context, _ ss.UserId, call *siptunnel.SIPCallEvent, _ *siptunnel.SIPMessageEvent) (bool, error) {
	s.mu.Lock()
	s.events = append(s.events, *call.Clone())
	s.mu.Unlock()
	return true, nil
}

func TestEarlyDialFailureReachesBot(t *testing.T) {
	service, _, _, _, _, _ := newServiceForTest(t, newServiceFakeBridge("origin"))
	sink := &fakeBotEventSink{}
	service.SetBotEvents(sink)
	callID := uuid.NewString()
	event := serviceDialEvent(callID)
	event.CredentialId = "deleted-before-offer-arrived"
	service.HandleSIP("user-alice", "origin", event, nil)
	serviceWait(t, "bot terminal failure", func() bool {
		sink.mu.Lock()
		defer sink.mu.Unlock()
		return len(sink.events) == 1
	})
	sink.mu.Lock()
	got := sink.events[0]
	sink.mu.Unlock()
	if got.CallId != callID || got.OwnerID != "user-alice" || got.State != "failed" {
		t.Fatalf("bot failure event = %+v", got)
	}
}

func TestAcceptedFollowsRelayInstallation(t *testing.T) {
	bridge := newServiceFakeBridge("origin")
	service, _, _, _, _, relay := newServiceForTest(t, bridge)
	callID := uuid.NewString()
	service.newRelay = func(sipDialog, browserMediaHandle, negotiatedSelection) (mediaRelayHandle, error) {
		call := service.lookupCall(callID)
		if call != nil {
			call.mu.Lock()
			accepted := call.accepted
			call.mu.Unlock()
			if accepted {
				t.Fatal("accepted was published before relay installation")
			}
		}
		return relay, nil
	}
	dialog := newServiceFakeClientDialog(serviceTestSIPAudio)
	service.inviteOutbound = func(context.Context, operationRuntime, Credential, sip.Uri, *media.MediaSession, func(int)) (outboundDialog, error) {
		return dialog, nil
	}
	service.HandleSIP("user-alice", "origin", serviceDialEvent(callID), nil)
	bridge.waitEvent(t, "accepted after relay installation", callStateEvent(callID, "origin", "accepted"))
	call := service.lookupCall(callID)
	if call == nil || call.relay != relay || !call.accepted {
		t.Fatalf("accepted call has no ready relay: %+v", call)
	}
}
