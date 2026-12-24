package websocket_ss

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	pkgauth "personal-site/pkg/auth"
	pkgsession "personal-site/pkg/session"
)

const (
	// WebTransportTicketTTL is intentionally short: the ticket only bridges the
	// protected ticket POST and the immediately following CONNECT.
	WebTransportTicketTTL = 30 * time.Second
	maxOutstandingTickets = 4096
	maxTicketsPerSession  = 8
	ticketEntropyBytes    = 32
)

var (
	// ErrInvalidTicket covers unknown, expired and already redeemed tickets.
	// Redemption deliberately does not reveal which condition applied.
	ErrInvalidTicket = errors.New("invalid or expired WebTransport ticket")
	// ErrTooManyTickets reports either the global or per-session issue limit.
	ErrTooManyTickets = errors.New("too many outstanding WebTransport tickets")
	// ErrTicketActorClosed reports that the ticket service is shutting down.
	ErrTicketActorClosed = errors.New("WebTransport ticket actor is closed")
	errTicketCollision   = errors.New("WebTransport ticket collision")
)

// TicketIdentity is the authenticated session snapshot bound to a ticket.
// Redeeming a ticket never trusts replacement identity fields from CONNECT.
type TicketIdentity struct {
	SubjectId string
	SessionId string
	Username  string
	Email     string
	Role      pkgauth.Role
}

// IssuedTicket is returned by the protected ticket endpoint. Ticket values are
// opaque base64url strings containing 256 bits of cryptographic randomness.
type IssuedTicket struct {
	Ticket    string    `json:"ticket"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type ticketRecord struct {
	identity  TicketIdentity
	expiresAt time.Time
}

type ticketSession struct {
	subject string
	session string
}

type ticketRequestKind uint8

const (
	ticketIssue ticketRequestKind = iota + 1
	ticketRedeem
)

type ticketRequest struct {
	kind     ticketRequestKind
	identity TicketIdentity
	token    string
	reply    chan ticketReply
}

type ticketReply struct {
	issued   IssuedTicket
	identity TicketIdentity
	err      error
}

// TicketActor exclusively owns all outstanding ticket state. Its request
// channel is unbuffered, so shutdown cannot leave accepted requests queued.
// Randomness is read before entering the actor, keeping external I/O outside
// its state-owning goroutine.
type TicketActor struct {
	requests chan ticketRequest
	done     chan struct{}
	now      func() time.Time
	random   io.Reader
}

// NewTicketActor starts a ticket actor whose lifecycle follows ctx.
func NewTicketActor(ctx context.Context) *TicketActor {
	return newTicketActor(ctx, time.Now, rand.Reader)
}

func newTicketActor(ctx context.Context, now func() time.Time, random io.Reader) *TicketActor {
	a := &TicketActor{
		requests: make(chan ticketRequest),
		done:     make(chan struct{}),
		now:      now,
		random:   random,
	}
	go a.run(ctx)
	return a
}

func (a *TicketActor) run(ctx context.Context) {
	defer close(a.done)
	tickets := make(map[string]ticketRecord)
	perSession := make(map[ticketSession]int)

	prune := func(now time.Time) {
		for token, record := range tickets {
			if now.Before(record.expiresAt) {
				continue
			}
			delete(tickets, token)
			key := ticketSession{subject: record.identity.SubjectId, session: record.identity.SessionId}
			perSession[key]--
			if perSession[key] == 0 {
				delete(perSession, key)
			}
		}
	}

	for {
		select {
		case <-ctx.Done():
			return
		case request := <-a.requests:
			if ctx.Err() != nil {
				request.reply <- ticketReply{err: ErrTicketActorClosed}
				continue
			}
			now := a.now()
			prune(now)
			switch request.kind {
			case ticketIssue:
				if len(tickets) >= maxOutstandingTickets || perSession[ticketSession{
					subject: request.identity.SubjectId, session: request.identity.SessionId,
				}] >= maxTicketsPerSession {
					request.reply <- ticketReply{err: ErrTooManyTickets}
					continue
				}
				if _, exists := tickets[request.token]; exists {
					request.reply <- ticketReply{err: errTicketCollision}
					continue
				}
				expiresAt := now.Add(WebTransportTicketTTL)
				tickets[request.token] = ticketRecord{identity: request.identity, expiresAt: expiresAt}
				perSession[ticketSession{subject: request.identity.SubjectId, session: request.identity.SessionId}]++
				request.reply <- ticketReply{issued: IssuedTicket{Ticket: request.token, ExpiresAt: expiresAt}}
			case ticketRedeem:
				record, ok := tickets[request.token]
				if !ok {
					request.reply <- ticketReply{err: ErrInvalidTicket}
					continue
				}
				// Validation and deletion are one actor operation: concurrent
				// redemptions cannot both succeed.
				delete(tickets, request.token)
				key := ticketSession{subject: record.identity.SubjectId, session: record.identity.SessionId}
				perSession[key]--
				if perSession[key] == 0 {
					delete(perSession, key)
				}
				request.reply <- ticketReply{identity: record.identity}
			}
		}
	}
}

func (a *TicketActor) request(ctx context.Context, request ticketRequest) (ticketReply, error) {
	request.reply = make(chan ticketReply, 1)
	select {
	case a.requests <- request:
	case <-ctx.Done():
		return ticketReply{}, ctx.Err()
	case <-a.done:
		return ticketReply{}, ErrTicketActorClosed
	}
	select {
	case reply := <-request.reply:
		return reply, reply.err
	case <-ctx.Done():
		return ticketReply{}, ctx.Err()
	case <-a.done:
		return ticketReply{}, ErrTicketActorClosed
	}
}

// Issue creates one short-lived ticket bound to identity.
func (a *TicketActor) Issue(ctx context.Context, identity TicketIdentity) (IssuedTicket, error) {
	// A collision is vanishingly unlikely, but retrying keeps correctness
	// independent of that probabilistic assumption. A broken deterministic
	// reader still terminates instead of looping forever.
	for range 4 {
		raw := make([]byte, ticketEntropyBytes)
		if _, err := io.ReadFull(a.random, raw); err != nil {
			return IssuedTicket{}, fmt.Errorf("generate WebTransport ticket: %w", err)
		}
		token := base64.RawURLEncoding.EncodeToString(raw)
		reply, err := a.request(ctx, ticketRequest{kind: ticketIssue, identity: identity, token: token})
		if errors.Is(err, errTicketCollision) {
			continue
		}
		return reply.issued, err
	}
	return IssuedTicket{}, errors.New("generate WebTransport ticket: repeated random collision")
}

// Redeem atomically validates and consumes token, returning its bound identity.
func (a *TicketActor) Redeem(ctx context.Context, token string) (TicketIdentity, error) {
	if token == "" {
		return TicketIdentity{}, ErrInvalidTicket
	}
	reply, err := a.request(ctx, ticketRequest{kind: ticketRedeem, token: token})
	return reply.identity, err
}

// WebTransportTicketHandler issues tickets from an already authenticated
// session. It must remain behind the normal JWT/session middleware chain.
type WebTransportTicketHandler struct {
	Sessions pkgsession.SessionManager
	Tickets  *TicketActor
}

func NewWebTransportTicketHandler(sm pkgsession.SessionManager, tickets *TicketActor) *WebTransportTicketHandler {
	return &WebTransportTicketHandler{Sessions: sm, Tickets: tickets}
}

func (h *WebTransportTicketHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	identity, ok := ticketIdentityFromRequest(r, h.Sessions)
	if !ok {
		http.Error(w, "session carries no identity (subject id or session id is empty)", http.StatusBadRequest)
		return
	}
	ticket, err := h.Tickets.Issue(r.Context(), identity)
	if err != nil {
		switch {
		case errors.Is(err, ErrTooManyTickets):
			http.Error(w, "too many outstanding tickets", http.StatusTooManyRequests)
		case errors.Is(err, ErrTicketActorClosed), errors.Is(err, context.Canceled):
			http.Error(w, "ticket service unavailable", http.StatusServiceUnavailable)
		default:
			http.Error(w, "could not issue ticket", http.StatusInternalServerError)
		}
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(ticket)
}

func ticketIdentityFromRequest(r *http.Request, sm pkgsession.SessionManager) (TicketIdentity, bool) {
	if sess, ok := sm.GetSessionFromContext(r.Context()); ok {
		identity := TicketIdentity{
			SubjectId: sess.SubjectId(),
			SessionId: sess.Id(),
			Username:  sess.Username(),
			Email:     sess.Email(),
			Role:      sess.Role(),
		}
		return identity, identity.SubjectId != "" && identity.SessionId != ""
	}
	return TicketIdentity{}, false
}

var _ http.Handler = (*WebTransportTicketHandler)(nil)
