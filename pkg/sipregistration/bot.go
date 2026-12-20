package sipregistration

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/google/uuid"

	"personal-site/pkg/models/ss"
	"personal-site/pkg/sipbridge"
	"personal-site/pkg/siptunnel"
)

// BotServer exposes the existing user-sip capabilities to the authenticated
// sip-bot machine identity. It owns no SIP or media state of its own.
type BotServer struct {
	manager     *Manager
	credentials *CredentialAuthority
	service     *Service
	conn        *sipbridge.Conn
	logger      *slog.Logger

	slots chan struct{}
	mu    sync.Mutex
	// subscriptions is owner-only because Conn authenticates the single
	// configured bot:sip peer and owns its return address.
	subscriptions map[string]struct{}
	generation    uint64
}

func NewBotServer(manager *Manager, service *Service, conn *sipbridge.Conn, logger *slog.Logger) *BotServer {
	if logger == nil {
		logger = slog.Default()
	}
	server := &BotServer{
		manager: manager, credentials: NewCredentialAuthority(manager), service: service,
		conn: conn, logger: logger, slots: make(chan struct{}, 32), subscriptions: make(map[string]struct{}),
	}
	if service != nil {
		service.SetBotEvents(server)
	}
	return server
}

// Run serves one signalling connection attempt.
func (s *BotServer) Run(ctx context.Context) error {
	if s.conn == nil {
		return errors.New("user-sip bot server has no connection")
	}
	generation := s.beginRun()
	defer s.endRun(generation)
	return s.conn.Run(ctx, func(ctx context.Context, message sipbridge.Message) {
		s.handleGeneration(ctx, generation, message)
	})
}

func (s *BotServer) beginRun() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.generation++
	// Every connection starts with no subscriptions. The adapter replays its
	// authoritative current-owner set on OnReady; stale owners cannot survive.
	s.subscriptions = make(map[string]struct{})
	return s.generation
}

func (s *BotServer) endRun(generation uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if generation == s.generation {
		s.subscriptions = make(map[string]struct{})
	}
}

func (s *BotServer) currentGeneration(generation uint64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return generation == s.generation
}

func (s *BotServer) handleGeneration(ctx context.Context, generation uint64, message sipbridge.Message) {
	request := message.Envelope.Request
	if request == nil || !s.currentGeneration(generation) {
		return
	}
	select {
	case s.slots <- struct{}{}:
	default:
		s.reply(ctx, sipbridge.Response{RequestID: request.RequestID, Error: &sipbridge.Error{Code: sipbridge.ErrorBusy, Message: "SIP service busy"}})
		return
	}
	go func() {
		defer func() { <-s.slots }()
		response := s.executeGeneration(ctx, generation, *request)
		if !s.currentGeneration(generation) {
			return
		}
		s.reply(ctx, response)
	}()
}

func (s *BotServer) executeGeneration(ctx context.Context, generation uint64, request sipbridge.Request) sipbridge.Response {
	if request.Op == sipbridge.OpEventsSubscribe || request.Op == sipbridge.OpEventsUnsubscribe {
		s.mu.Lock()
		defer s.mu.Unlock()
		if generation != s.generation {
			return sipbridge.Response{RequestID: request.RequestID, Error: &sipbridge.Error{Code: sipbridge.ErrorUnavailable, Message: "stale bot connection"}}
		}
		if request.Op == sipbridge.OpEventsSubscribe {
			s.subscriptions[request.Owner] = struct{}{}
		} else {
			delete(s.subscriptions, request.Owner)
		}
		return sipbridge.Response{RequestID: request.RequestID}
	}
	return s.execute(ctx, request)
}

func (s *BotServer) reply(ctx context.Context, response sipbridge.Response) {
	response.OK = response.Error == nil
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	if err := sipbridge.SendResponse(ctx, s.conn, response); err != nil {
		s.logger.Warn("send sip-bot response failed", "request_id", response.RequestID, "err", err)
	}
}

func (s *BotServer) execute(ctx context.Context, request sipbridge.Request) (response sipbridge.Response) {
	response.RequestID = request.RequestID
	owner := request.Owner
	switch request.Op {
	case sipbridge.OpEventsSubscribe:
		s.mu.Lock()
		s.subscriptions[owner] = struct{}{}
		s.mu.Unlock()
		return response
	case sipbridge.OpEventsUnsubscribe:
		s.mu.Lock()
		delete(s.subscriptions, owner)
		s.mu.Unlock()
		return response
	case sipbridge.OpRegistrationList:
		result := s.credentials.HandleCredentials(ss.UserId(owner), &siptunnel.CredentialRequest{Op: siptunnel.CredentialOpList})
		response.Registrations = result.Credentials
		response.Error = botCredentialError(result)
		return response
	case sipbridge.OpRegistrationGet:
		credential, err := s.resolveRegistration(owner, request.Selector, true)
		if err != nil {
			response.Error = botError(err)
			return response
		}
		converted := tunnelCredentialOf(credential)
		response.Registration = &converted
		return response
	case sipbridge.OpRegistrationSave:
		return s.saveRegistration(request, response)
	case sipbridge.OpRegistrationDel:
		credential, err := s.resolveRegistration(owner, request.Selector, false)
		if err != nil {
			response.Error = botError(err)
			return response
		}
		converted := tunnelCredentialOf(credential)
		response.Registration = &converted
		result := s.credentials.HandleCredentials(ss.UserId(owner), &siptunnel.CredentialRequest{Op: siptunnel.CredentialOpDelete, ID: credential.ID})
		response.Error = botCredentialError(result)
		return response
	case sipbridge.OpMessageSend:
		if s.service == nil {
			response.Error = &sipbridge.Error{Code: sipbridge.ErrorUnavailable, Message: "SIP service unavailable"}
			return response
		}
		input := *request.Message
		input.Action = "send"
		input.OwnerID = owner
		result, err := s.service.SendMessage(ctx, ss.UserId(owner), &input)
		response.Message = result
		if err != nil {
			response.Error = botError(err)
		} else if result.State != "sent" {
			reason := result.Reason
			if reason == "" {
				reason = "SIP MESSAGE failed"
			}
			response.Error = &sipbridge.Error{Code: sipbridge.ErrorOffline, Message: reason}
		}
		return response
	case sipbridge.OpCallDTMF:
		if s.service == nil {
			response.Error = &sipbridge.Error{Code: sipbridge.ErrorUnavailable, Message: "SIP service unavailable"}
			return response
		}
		response.Error = botError(s.service.SendDTMF(ss.UserId(owner), request.DTMF.CallID, request.DTMF.Digit))
		return response
	default:
		response.Error = &sipbridge.Error{Code: sipbridge.ErrorInvalid, Message: "operation is not available on the user-sip bot channel"}
		return response
	}
}

func (s *BotServer) saveRegistration(request sipbridge.Request, response sipbridge.Response) sipbridge.Response {
	input := *request.Input
	normalized, err := normalizeInput(Input{
		Server: input.Server, Username: input.Username, Password: input.Password,
		Transport: Transport(input.Transport), Enabled: true,
	})
	if err != nil {
		response.Error = botError(err)
		return response
	}
	op := siptunnel.CredentialOpCreate
	for _, existing := range s.manager.List(request.Owner) {
		if existing.SIPURI == normalized.SIPURI {
			op = siptunnel.CredentialOpUpdate
			break
		}
	}
	raw, err := json.Marshal(input)
	if err != nil {
		response.Error = botError(err)
		return response
	}
	rpc := &siptunnel.CredentialRequest{Op: op, Input: raw}
	if op == siptunnel.CredentialOpUpdate {
		for _, existing := range s.manager.List(request.Owner) {
			if existing.SIPURI == normalized.SIPURI {
				rpc.ID = existing.ID
				break
			}
		}
	}
	result := s.credentials.HandleCredentials(ss.UserId(request.Owner), rpc)
	response.Registration = result.Credential
	response.Error = botCredentialError(result)
	return response
}

// resolveRegistration uses the Manager's stable list order. With an empty
// selector it chooses the first currently usable registration; an explicit
// selector is exact and never falls back to another identity.
func (s *BotServer) resolveRegistration(owner, selector string, requireUsable bool) (Credential, error) {
	credentials := s.manager.List(owner)
	if selector != "" {
		canonical := ""
		if uri, err := canonicalURI(selector); err == nil {
			canonical = uri
		}
		for _, credential := range credentials {
			if credential.ID != selector && (canonical == "" || credential.SIPURI != canonical) {
				continue
			}
			if requireUsable && !registrationUsable(credential) {
				return Credential{}, ErrOffline
			}
			return credential, nil
		}
		return Credential{}, ErrNotFound
	}
	for _, credential := range credentials {
		if registrationUsable(credential) {
			return credential, nil
		}
	}
	if len(credentials) == 0 {
		return Credential{}, ErrNotFound
	}
	return Credential{}, ErrOffline
}

func registrationUsable(credential Credential) bool {
	return credential.Enabled && credential.Registration.ExpiresAt != nil && time.Now().Before(*credential.Registration.ExpiresAt)
}

func botCredentialError(response *siptunnel.CredentialResponse) *sipbridge.Error {
	if response == nil || response.Err == "" {
		return nil
	}
	code := sipbridge.ErrorInternal
	switch response.Status {
	case http.StatusBadRequest:
		code = sipbridge.ErrorInvalid
	case http.StatusUnauthorized:
		code = sipbridge.ErrorUnauthorized
	case http.StatusNotFound:
		code = sipbridge.ErrorNotFound
	case http.StatusConflict:
		code = sipbridge.ErrorConflict
	case http.StatusTooManyRequests:
		code = sipbridge.ErrorQuota
	case http.StatusServiceUnavailable:
		code = sipbridge.ErrorUnavailable
	}
	return &sipbridge.Error{Code: code, Message: response.Err}
}

func botError(err error) *sipbridge.Error {
	if err == nil {
		return nil
	}
	code := sipbridge.ErrorInternal
	switch {
	case errors.Is(err, ErrInvalidInput):
		code = sipbridge.ErrorInvalid
	case errors.Is(err, ErrNotFound):
		code = sipbridge.ErrorNotFound
	case errors.Is(err, ErrConflict):
		code = sipbridge.ErrorConflict
	case errors.Is(err, ErrQuota):
		code = sipbridge.ErrorQuota
	case errors.Is(err, ErrOffline), errors.Is(err, ErrDTMFUnavailable):
		code = sipbridge.ErrorOffline
	case errors.Is(err, ErrClosed):
		code = sipbridge.ErrorUnavailable
	case errors.Is(err, context.DeadlineExceeded):
		code = sipbridge.ErrorTimeout
	case errors.Is(err, context.Canceled):
		code = sipbridge.ErrorUnavailable
	}
	return &sipbridge.Error{Code: code, Message: err.Error()}
}

// SendBotSIP implements Service's BotEventSink. No subscription means no queue
// and no claim of delivery; an accepted event is still only queue-accepted.
func (s *BotServer) SendBotSIP(ctx context.Context, owner ss.UserId, call *siptunnel.SIPCallEvent, message *siptunnel.SIPMessageEvent) (bool, error) {
	if (call == nil) == (message == nil) {
		return false, fmt.Errorf("exactly one bot event payload is required")
	}
	s.mu.Lock()
	_, subscribed := s.subscriptions[string(owner)]
	s.mu.Unlock()
	if !subscribed {
		return false, nil
	}
	event := sipbridge.Event{EventID: uuid.NewString(), Owner: string(owner), Call: call.Clone(), Message: message.Clone()}
	if err := sipbridge.SendEvent(ctx, s.conn, event); err != nil {
		return false, err
	}
	return true, nil
}
