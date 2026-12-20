package sipbot

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/google/uuid"

	"personal-site/pkg/models/ss"
	"personal-site/pkg/rtc/msg_handler"
	"personal-site/pkg/sipbridge"
	"personal-site/pkg/siptunnel"
)

const helpText = "I am the chat interface to user-sip. The browser and user-sip handle calls and media; I only translate commands and messages.\n" +
	"Commands:\n" +
	"/help — show this help\n" +
	"/register [--transport udp|tcp|tls|ws] <user@host> <password> — create or update a SIP registration\n" +
	"/unregister <registration-id|user@host> — delete exactly that registration\n" +
	"/list-registrations — list all your SIP registrations and their live state\n" +
	"/call [--from <registration-id|user@host>] <target> — ask this browser to place a voice call\n" +
	"/video-call [--from <registration-id|user@host>] <target> — ask this browser to place a video call\n" +
	"/send [--from <registration-id|user@host>] <target> <message> — send a SIP text message\n" +
	"Without --from, the first currently usable registration is used. Calls, incoming ringing, and media are owned by user-sip and the browser."

const (
	attachmentRefusal = "Attachments are not supported — I'm a SIP bot. Try /help."
	unknownCommand    = "Unrecognized command — try /help."
	ownerUnknown      = "Your authenticated user identity is not available yet; please try again."
	browserTimeout    = 15 * time.Second
	maxEventHistory   = 1024
	subscriptionQueue = 256
)

// Backend is the only user-sip dependency of the adapter.
type Backend interface {
	Call(context.Context, sipbridge.Request) (*sipbridge.Response, error)
	SetEventHandler(func(sipbridge.Event))
}

// chatClient is the generic signalling surface needed by the adapter. It does
// not expose SIP or media operations.
type chatClient interface {
	PeerUserID(ss.SubscriberId) ss.UserId
	SendOpaque(ss.SubscriberId, string) error
}

type writerSource interface {
	WriterFor(ss.SubscriberId) msg_handler.ResponseWriter
}

type callRoute struct {
	owner        ss.UserId
	peer         ss.SubscriberId
	writer       msg_handler.ResponseWriter
	target       string
	kind         string
	registration string
}

type pendingBrowser struct {
	callID   string
	peer     ss.SubscriberId
	timer    *time.Timer
	timedOut bool
}

type subscriptionRequest struct {
	owner  ss.UserId
	reset  bool
	result chan error
}

// Handler owns only adapter routing and request correlation. No SIP account or
// media state is stored here.
type Handler struct {
	client  chatClient
	backend Backend
	logger  *slog.Logger
	writers writerSource

	mu                     sync.Mutex
	peerOwners             map[ss.SubscriberId]ss.UserId
	ownerPeers             map[ss.UserId]map[ss.SubscriberId]struct{}
	calls                  map[string]callRoute
	pendingBrowser         map[string]pendingBrowser
	seenEvents             map[string]struct{}
	seenEventOrder         []string
	seenDTMF               map[string]struct{}
	seenDTMFOrder          []string
	subscriptionRequests   chan subscriptionRequest
	browserResponseTimeout time.Duration
}

func newHandler(client chatClient, backend Backend, logger *slog.Logger) *Handler {
	h := &Handler{
		client: client, backend: backend, logger: logger,
		peerOwners: make(map[ss.SubscriberId]ss.UserId), ownerPeers: make(map[ss.UserId]map[ss.SubscriberId]struct{}),
		calls: make(map[string]callRoute), pendingBrowser: make(map[string]pendingBrowser),
		seenEvents: make(map[string]struct{}), seenDTMF: make(map[string]struct{}),
		subscriptionRequests: make(chan subscriptionRequest, subscriptionQueue), browserResponseTimeout: browserTimeout,
	}
	go h.runSubscriptions()
	return h
}

func (h *Handler) HandleChatMessage(ctx context.Context, msg *msg_handler.ChatMessage, w msg_handler.ResponseWriter) {
	if msg == nil {
		return
	}
	owner := h.client.PeerUserID(msg.From)
	h.bindPeer(msg.From, owner)
	fields := strings.Fields(msg.Text)
	if len(fields) == 0 {
		h.say(w, unknownCommand)
		return
	}
	switch fields[0] {
	case "/help":
		h.say(w, helpText)
	case "/register":
		h.register(ctx, msg.From, owner, fields[1:], w)
	case "/unregister":
		h.unregister(ctx, owner, fields[1:], w)
	case "/list-registrations":
		h.listRegistrations(ctx, owner, fields[1:], w)
	case "/call":
		h.dial(ctx, msg.From, owner, fields[1:], "voice", w)
	case "/video-call":
		h.dial(ctx, msg.From, owner, fields[1:], "video", w)
	case "/send":
		h.send(ctx, owner, msg.Text, w)
	default:
		h.say(w, unknownCommand)
	}
}

func (h *Handler) HandleFileChunk(context.Context, *msg_handler.FileAnnouncement, *msg_handler.FileChunk, msg_handler.ResponseWriter) {
}

func (h *Handler) HandleAttachment(_ context.Context, _ *msg_handler.FileAnnouncement, _ *msg_handler.Attachment, w msg_handler.ResponseWriter) {
	h.say(w, attachmentRefusal)
}

// HandleCalling only declines an internal call addressed to the bot itself.
// External SIP calls never enter this interface.
func (h *Handler) HandleCalling(_ context.Context, call *msg_handler.SipMessage, w msg_handler.ResponseWriter) {
	if call.Method == msg_handler.SipMethodInvite {
		if err := w.Reject(msg_handler.SipCodeDecline, msg_handler.SipPhraseDecline); err != nil {
			h.logger.Warn("sip-bot: decline internal call failed", "err", err)
		}
	}
}

func (h *Handler) HandlePeerSessionStart(_ context.Context, peer ss.SubscriberId) {
	h.bindPeer(peer, h.client.PeerUserID(peer))
}

func (h *Handler) HandlePeerSessionEnd(_ context.Context, peer ss.SubscriberId) {
	h.mu.Lock()
	owner := h.peerOwners[peer]
	delete(h.peerOwners, peer)
	last := h.removePeerLocked(owner, peer)
	for id, pending := range h.pendingBrowser {
		if pending.peer == peer {
			pending.timer.Stop()
			delete(h.pendingBrowser, id)
			delete(h.calls, pending.callID)
		}
	}
	for id, route := range h.calls {
		if route.peer == peer {
			delete(h.calls, id)
		}
	}
	h.mu.Unlock()
	if last && owner != "" {
		h.requestSubscriptionAsync(owner)
	}
}

// Resubscribe replays the current owner set after a backend reconnect.
func (h *Handler) Resubscribe() {
	h.mu.Lock()
	owners := make([]ss.UserId, 0, len(h.ownerPeers))
	for owner := range h.ownerPeers {
		owners = append(owners, owner)
	}
	h.mu.Unlock()
	if err := h.requestSubscription("", true); err != nil {
		h.logger.Warn("sip-bot: reset subscriptions failed", "err", err)
		return
	}
	for _, owner := range owners {
		h.requestSubscriptionAsync(owner)
	}
}

func (h *Handler) register(ctx context.Context, peer ss.SubscriberId, owner ss.UserId, args []string, w msg_handler.ResponseWriter) {
	transport, positional, err := commandFlag(args, "--transport")
	if err != nil || len(positional) != 2 {
		h.say(w, "Usage: /register [--transport udp|tcp|tls|ws] <user@host> <password>.")
		return
	}
	server, username, schemeTransport, err := registrationAddress(positional[0])
	if err != nil {
		h.say(w, "Could not register: "+err.Error())
		return
	}
	if transport == "" {
		transport = schemeTransport
	}
	if schemeTransport == string(TransportTLS) && transport != "" && transport != string(TransportTLS) {
		h.say(w, "A sips: registration requires TLS transport.")
		return
	}
	enabled := true
	input := &siptunnel.CredentialInput{Server: server, Username: username, Password: positional[1], Transport: transport, Enabled: &enabled}
	response, err := h.callBackend(ctx, owner, sipbridge.Request{Op: sipbridge.OpRegistrationSave, Input: input})
	if err == nil && response != nil && response.Error == nil && response.Registration != nil {
		h.say(w, formatRegistration("Registration saved", *response.Registration))
		return
	}
	h.say(w, "Registration failed: "+responseError(response, err))
}

func (h *Handler) unregister(ctx context.Context, owner ss.UserId, args []string, w msg_handler.ResponseWriter) {
	if len(args) != 1 {
		h.say(w, "Usage: /unregister <registration-id|user@host>.")
		return
	}
	response, err := h.callBackend(ctx, owner, sipbridge.Request{Op: sipbridge.OpRegistrationDel, Selector: args[0]})
	if err == nil && response != nil && response.Error == nil {
		if response.Registration != nil {
			h.say(w, "Unregistered "+response.Registration.SIPURI+".")
		} else {
			h.say(w, "Unregistered "+args[0]+".")
		}
		return
	}
	h.say(w, "Unregister failed: "+responseError(response, err))
}

func (h *Handler) listRegistrations(ctx context.Context, owner ss.UserId, args []string, w msg_handler.ResponseWriter) {
	if len(args) != 0 {
		h.say(w, "Usage: /list-registrations.")
		return
	}
	response, err := h.callBackend(ctx, owner, sipbridge.Request{Op: sipbridge.OpRegistrationList})
	if err == nil && response != nil && response.Error == nil {
		h.say(w, formatRegistrations(response.Registrations))
		return
	}
	h.say(w, "Could not list registrations: "+responseError(response, err))
}

func (h *Handler) dial(ctx context.Context, peer ss.SubscriberId, owner ss.UserId, args []string, kind string, w msg_handler.ResponseWriter) {
	selector, positional, err := commandFlag(args, "--from")
	if err != nil || len(positional) != 1 {
		h.say(w, "Usage: /"+map[bool]string{false: "call", true: "video-call"}[kind == "video"]+" [--from <registration-id|user@host>] <target>.")
		return
	}
	h.mu.Lock()
	pending := false
	for _, existing := range h.pendingBrowser {
		if existing.peer == peer {
			pending = true
			break
		}
	}
	h.mu.Unlock()
	if pending {
		h.say(w, "A previous browser dial request is still pending; do not retry it blindly.")
		return
	}
	response, err := h.callBackend(ctx, owner, sipbridge.Request{Op: sipbridge.OpRegistrationGet, Selector: selector})
	if err != nil || response == nil || response.Error != nil || response.Registration == nil {
		h.say(w, "Cannot choose a SIP registration: "+responseError(response, err))
		return
	}
	callID := uuid.NewString()
	requestID := uuid.NewString()
	route := callRoute{owner: owner, peer: peer, writer: w, target: positional[0], kind: kind, registration: response.Registration.SIPURI}
	timer := time.AfterFunc(h.browserResponseTimeout, func() {
		h.mu.Lock()
		if current, ok := h.pendingBrowser[requestID]; ok {
			current.timedOut = true
			h.pendingBrowser[requestID] = current
		}
		h.mu.Unlock()
		h.say(w, "The browser response is delayed; the call may still be created. Do not retry blindly; further status will follow.")
	})
	h.mu.Lock()
	h.calls[callID] = route
	h.pendingBrowser[requestID] = pendingBrowser{callID: callID, peer: peer, timer: timer}
	h.mu.Unlock()
	payload, err := sipbridge.Encode(sipbridge.Envelope{Protocol: sipbridge.Protocol, Request: &sipbridge.Request{
		RequestID: requestID, Op: sipbridge.OpBrowserDial,
		Call: &sipbridge.CallRequest{CallID: callID, CredentialID: response.Registration.ID, Target: positional[0], Kind: kind},
	}})
	if err == nil {
		err = h.client.SendOpaque(peer, payload)
	}
	if err != nil {
		timer.Stop()
		h.mu.Lock()
		delete(h.pendingBrowser, requestID)
		delete(h.calls, callID)
		h.mu.Unlock()
		h.say(w, "Could not signal the browser: "+err.Error())
	}
}

func (h *Handler) send(ctx context.Context, owner ss.UserId, line string, w msg_handler.ResponseWriter) {
	selector, target, text, ok := parseSend(line)
	if !ok {
		h.say(w, "Usage: /send [--from <registration-id|user@host>] <target> <message>.")
		return
	}
	resolved, err := h.callBackend(ctx, owner, sipbridge.Request{Op: sipbridge.OpRegistrationGet, Selector: selector})
	if err != nil || resolved == nil || resolved.Error != nil || resolved.Registration == nil {
		h.say(w, "Cannot choose a SIP registration: "+responseError(resolved, err))
		return
	}
	response, err := h.callBackend(ctx, owner, sipbridge.Request{Op: sipbridge.OpMessageSend, Message: &siptunnel.SIPMessageEvent{
		MessageId: uuid.NewString(), CredentialId: resolved.Registration.ID, Target: target, Text: text, Action: "send",
	}})
	if err == nil && response != nil && response.Error == nil && response.Message != nil && response.Message.State == "sent" {
		h.say(w, fmt.Sprintf("Message sent to %s using %s.", response.Message.RemoteUri, resolved.Registration.SIPURI))
		return
	}
	h.say(w, "Message failed: "+responseError(response, err))
}

func (h *Handler) callBackend(ctx context.Context, owner ss.UserId, request sipbridge.Request) (*sipbridge.Response, error) {
	if owner == "" {
		return nil, errors.New(ownerUnknown)
	}
	if h.backend == nil {
		return nil, errors.New("the user-sip service is unavailable")
	}
	if err := h.ensureSubscription(owner); err != nil {
		return nil, err
	}
	request.Owner = string(owner)
	if request.RequestID == "" {
		request.RequestID = uuid.NewString()
	}
	return h.backend.Call(ctx, request)
}

// runSubscriptions serializes all subscription mutations. After every network
// operation it re-reads the latest desired owner set, so a delayed unsubscribe
// can never overwrite a newer rejoin.
func (h *Handler) runSubscriptions() {
	actual := make(map[ss.UserId]bool)
	for request := range h.subscriptionRequests {
		if request.reset {
			actual = make(map[ss.UserId]bool)
		}
		var err error
		if !request.reset {
			err = h.reconcileSubscription(request.owner, actual)
		}
		if request.result != nil {
			request.result <- err
		}
	}
}

func (h *Handler) reconcileSubscription(owner ss.UserId, actual map[ss.UserId]bool) error {
	for {
		h.mu.Lock()
		desired := len(h.ownerPeers[owner]) != 0
		h.mu.Unlock()
		if actual[owner] == desired {
			return nil
		}
		if h.backend == nil {
			return errors.New("the user-sip service is unavailable")
		}
		op := sipbridge.OpEventsUnsubscribe
		if desired {
			op = sipbridge.OpEventsSubscribe
		}
		response, err := h.backend.Call(context.Background(), sipbridge.Request{RequestID: uuid.NewString(), Op: op, Owner: string(owner)})
		if err != nil {
			return err
		}
		if response == nil {
			return errors.New("empty subscription response")
		}
		if response.Error != nil {
			return errors.New(response.Error.Message)
		}
		if desired {
			actual[owner] = true
		} else {
			delete(actual, owner)
		}
		// Desired state may have changed while the backend answered. Loop
		// until the actual operation stream reaches its latest value.
	}
}

func (h *Handler) ensureSubscription(owner ss.UserId) error {
	result := make(chan error, 1)
	request := subscriptionRequest{owner: owner, result: result}
	select {
	case h.subscriptionRequests <- request:
	default:
		return errors.New("subscription queue is full")
	}
	return <-result
}

func (h *Handler) requestSubscription(owner ss.UserId, reset bool) error {
	request := subscriptionRequest{owner: owner, reset: reset}
	select {
	case h.subscriptionRequests <- request:
		return nil
	default:
		return errors.New("subscription queue is full")
	}
}

func (h *Handler) requestSubscriptionAsync(owner ss.UserId) {
	go func() {
		if err := h.ensureSubscription(owner); err != nil {
			h.logger.Warn("sip-bot: subscription reconciliation failed", "owner", owner, "err", err)
		}
	}()
}

func (h *Handler) bindPeer(peer ss.SubscriberId, owner ss.UserId) {
	h.mu.Lock()
	previous := h.peerOwners[peer]
	if previous == owner {
		h.mu.Unlock()
		return
	}
	lastPrevious := h.removePeerLocked(previous, peer)
	h.peerOwners[peer] = owner
	if owner != "" {
		if h.ownerPeers[owner] == nil {
			h.ownerPeers[owner] = make(map[ss.SubscriberId]struct{})
		}
		h.ownerPeers[owner][peer] = struct{}{}
	}
	h.mu.Unlock()
	if previous != "" && lastPrevious {
		h.requestSubscriptionAsync(previous)
	}
	if owner != "" {
		h.requestSubscriptionAsync(owner)
	}
}

func (h *Handler) removePeerLocked(owner ss.UserId, peer ss.SubscriberId) bool {
	if owner == "" {
		return false
	}
	peers := h.ownerPeers[owner]
	delete(peers, peer)
	if len(peers) == 0 {
		delete(h.ownerPeers, owner)
		return true
	}
	return false
}

func (h *Handler) handleOpaque(_ context.Context, _ ss.ChannelId, peer ss.SubscriberId, payload string) {
	envelope, err := sipbridge.Decode(payload)
	if err != nil {
		return
	}
	if envelope.Response != nil {
		h.handleBrowserResponse(peer, envelope.Response)
		return
	}
	if envelope.Request != nil && envelope.Request.Op == sipbridge.OpBrowserDTMF {
		request := *envelope.Request
		go h.handleBrowserDTMF(peer, request)
	}
}

func (h *Handler) handleBrowserResponse(peer ss.SubscriberId, response *sipbridge.Response) {
	h.mu.Lock()
	pending, ok := h.pendingBrowser[response.RequestID]
	if ok {
		delete(h.pendingBrowser, response.RequestID)
		pending.timer.Stop()
	}
	route := h.calls[pending.callID]
	if !ok || pending.peer != peer || route.peer != peer || h.client.PeerUserID(peer) != route.owner {
		h.mu.Unlock()
		return
	}
	if response.Error != nil {
		delete(h.calls, pending.callID)
	}
	h.mu.Unlock()
	if response.Error != nil {
		h.say(route.writer, "Could not start call: "+response.Error.Message)
		return
	}
	h.say(route.writer, fmt.Sprintf("Dialing %s using %s (call %s).", route.target, route.registration, pending.callID))
}

func (h *Handler) handleBrowserDTMF(peer ss.SubscriberId, request sipbridge.Request) {
	response := sipbridge.Response{RequestID: request.RequestID, OK: true}
	owner := h.client.PeerUserID(peer)
	h.mu.Lock()
	route, ok := h.calls[request.DTMF.CallID]
	_, duplicate := h.seenDTMF[request.RequestID]
	if !duplicate {
		h.seenDTMF[request.RequestID] = struct{}{}
		h.seenDTMFOrder = append(h.seenDTMFOrder, request.RequestID)
		if len(h.seenDTMFOrder) > maxEventHistory {
			oldest := h.seenDTMFOrder[0]
			h.seenDTMFOrder = h.seenDTMFOrder[1:]
			delete(h.seenDTMF, oldest)
		}
	}
	h.mu.Unlock()
	if duplicate {
		return
	}
	if !ok || route.peer != peer || route.owner != owner || owner == "" {
		response.OK = false
		response.Error = &sipbridge.Error{Code: sipbridge.ErrorNotFound, Message: "call is not active for this chat peer"}
	} else {
		backendResponse, err := h.callBackend(context.Background(), owner, sipbridge.Request{
			RequestID: request.RequestID, Op: sipbridge.OpCallDTMF, DTMF: request.DTMF,
		})
		if err != nil {
			response.OK = false
			response.Error = &sipbridge.Error{Code: sipbridge.ErrorUnavailable, Message: err.Error()}
		} else if backendResponse == nil {
			response.OK = false
			response.Error = &sipbridge.Error{Code: sipbridge.ErrorInternal, Message: "empty user-sip response"}
		} else if backendResponse.Error != nil {
			response.OK = false
			response.Error = backendResponse.Error
		}
	}
	if !response.OK {
		h.logger.Warn("sip-bot: DTMF rejected", "call_id", request.DTMF.CallID, "err", response.Error.Message)
		h.say(route.writer, "DTMF failed: "+response.Error.Message)
	}
	payload, err := sipbridge.Encode(sipbridge.Envelope{Protocol: sipbridge.Protocol, Response: &response})
	if err == nil {
		_ = h.client.SendOpaque(peer, payload)
	}
}

func (h *Handler) handleBackendEvent(event sipbridge.Event) {
	h.mu.Lock()
	if _, exists := h.seenEvents[event.EventID]; exists {
		h.mu.Unlock()
		return
	}
	h.seenEvents[event.EventID] = struct{}{}
	h.seenEventOrder = append(h.seenEventOrder, event.EventID)
	if len(h.seenEventOrder) > maxEventHistory {
		oldest := h.seenEventOrder[0]
		h.seenEventOrder = h.seenEventOrder[1:]
		delete(h.seenEvents, oldest)
	}
	if event.Call != nil {
		route, ok := h.calls[event.Call.CallId]
		if !ok || route.owner != ss.UserId(event.Owner) || event.Call.Direction != "outgoing" || event.Call.State == "" || h.client.PeerUserID(route.peer) != route.owner {
			h.mu.Unlock()
			return
		}
		terminal := event.Call.State == "ended" || event.Call.State == "cancelled" || event.Call.State == "rejected" || event.Call.State == "failed"
		if terminal {
			delete(h.calls, event.Call.CallId)
			for requestID, pending := range h.pendingBrowser {
				if pending.callID == event.Call.CallId {
					pending.timer.Stop()
					delete(h.pendingBrowser, requestID)
				}
			}
		}
		h.mu.Unlock()
		text := fmt.Sprintf("Call %s (%s): %s", event.Call.CallId, route.target, event.Call.State)
		if event.Call.Reason != "" {
			text += " — " + event.Call.Reason
		}
		go h.say(route.writer, text)
		return
	}
	if event.Message == nil || event.Message.Direction != "incoming" {
		h.mu.Unlock()
		return
	}
	peers := make([]ss.SubscriberId, 0, len(h.ownerPeers[ss.UserId(event.Owner)]))
	for peer := range h.ownerPeers[ss.UserId(event.Owner)] {
		if h.client.PeerUserID(peer) == ss.UserId(event.Owner) {
			peers = append(peers, peer)
		}
	}
	h.mu.Unlock()
	for _, peer := range peers {
		peer := peer
		go h.say(h.writers.WriterFor(peer), formatIncomingMessage(event.Message))
	}
}

func formatIncomingMessage(message *siptunnel.SIPMessageEvent) string {
	return fmt.Sprintf("Message from %s to %s:\n\n%s", message.RemoteUri, message.LocalUri, message.Text)
}

func formatRegistration(prefix string, credential siptunnel.Credential) string {
	label := credential.SIPURI
	if prefix != "" {
		label = prefix + ": " + label
	}
	text := fmt.Sprintf("%s\nID: %s\nTransport: %s\nEnabled: %t\nState: %s", label, credential.ID, credential.Transport, credential.Enabled, credential.Registration.State)
	if credential.Registration.ExpiresAt != nil {
		text += "\nExpires at: " + *credential.Registration.ExpiresAt
	}
	if credential.Registration.LastError != "" {
		text += "\nLast error: " + credential.Registration.LastError
	}
	return text
}

func formatRegistrations(registrations []siptunnel.Credential) string {
	if len(registrations) == 0 {
		return "No SIP registrations. Use /register <user@host> <password> first."
	}
	var text strings.Builder
	text.WriteString("SIP registrations:")
	for index, registration := range registrations {
		fmt.Fprintf(&text, "\n%d. %s", index+1, formatRegistration("", registration))
	}
	return text.String()
}

func registrationAddress(raw string) (server, username, transport string, err error) {
	value := strings.TrimSpace(raw)
	switch {
	case strings.HasPrefix(strings.ToLower(value), "sips:"):
		transport = "tls"
		value = value[5:]
	case strings.HasPrefix(strings.ToLower(value), "sip:"):
		value = value[4:]
	}
	at := strings.LastIndex(value, "@")
	if at <= 0 || at == len(value)-1 {
		return "", "", "", errors.New("use a complete user@host SIP address")
	}
	return value[at+1:], value[:at], transport, nil
}

func commandFlag(args []string, name string) (value string, positional []string, err error) {
	for len(args) > 0 {
		if args[0] == name {
			if len(args) < 2 || args[1] == "" {
				return "", nil, errors.New("missing flag value")
			}
			if value != "" {
				return "", nil, errors.New("duplicate flag")
			}
			value = args[1]
			args = args[2:]
			continue
		}
		if strings.HasPrefix(args[0], name+"=") {
			if value != "" || strings.TrimPrefix(args[0], name+"=") == "" {
				return "", nil, errors.New("invalid flag")
			}
			value = strings.TrimPrefix(args[0], name+"=")
			args = args[1:]
			continue
		}
		if strings.HasPrefix(args[0], "-") {
			return "", nil, errors.New("unknown flag")
		}
		break
	}
	if len(args) > 0 && args[0] == "--" {
		args = args[1:]
	}
	return value, args, nil
}

func parseSend(line string) (selector, target, text string, ok bool) {
	rest := strings.TrimSpace(strings.TrimPrefix(line, "/send"))
	invalidSelector := false
	if strings.HasPrefix(rest, "--from=") {
		var value string
		value, rest = nextToken(rest)
		selector = strings.TrimPrefix(value, "--from=")
		invalidSelector = selector == ""
	} else if rest == "--from" || strings.HasPrefix(rest, "--from ") {
		_, rest = nextToken(rest)
		selector, rest = nextToken(rest)
		invalidSelector = selector == ""
	}
	target, rest = nextToken(rest)
	text = strings.TrimSpace(rest)
	return strings.TrimSpace(selector), target, text, !invalidSelector && target != "" && text != ""
}

func nextToken(value string) (token, rest string) {
	value = strings.TrimSpace(value)
	cut := strings.IndexFunc(value, unicode.IsSpace)
	if cut < 0 {
		return value, ""
	}
	return value[:cut], strings.TrimSpace(value[cut:])
}

func responseError(response *sipbridge.Response, err error) string {
	if err != nil {
		return err.Error()
	}
	if response == nil {
		return "empty user-sip response"
	}
	if response.Error != nil {
		return response.Error.Message
	}
	return "operation returned no result"
}

func (h *Handler) say(writer msg_handler.ResponseWriter, text string) {
	if writer == nil {
		return
	}
	if _, err := writer.Reply(text); err != nil {
		h.logger.Warn("sip-bot: chat reply failed", "err", err)
	}
}

// Transport names are local aliases only; validation remains user-sip's job.
type Transport string

const TransportTLS Transport = "tls"
