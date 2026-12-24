package websocket_ss

import (
	"context"
	cryptorand "crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	pkgauth "personal-site/pkg/auth"
	pkgsession "personal-site/pkg/session"
	pkgutils "personal-site/pkg/utils"
)

func TestTicketActorIssuesBoundSingleUseTicket(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	actor := newTicketActor(ctx, func() time.Time { return now }, cryptorand.Reader)
	t.Cleanup(cancel)
	identity := TicketIdentity{SubjectId: "user", SessionId: "session", Username: "display", Email: " User@Example.test ", Role: pkgauth.RoleAdmin}

	issued, err := actor.Issue(ctx, identity)
	if err != nil {
		t.Fatalf("Issue: %v", err)
	}
	raw, err := base64.RawURLEncoding.DecodeString(issued.Ticket)
	if err != nil || len(raw) != ticketEntropyBytes {
		t.Fatalf("ticket entropy = %d bytes, decode error %v; want 32 bytes", len(raw), err)
	}
	if !issued.ExpiresAt.Equal(now.Add(WebTransportTicketTTL)) {
		t.Fatalf("expiresAt = %s, want %s", issued.ExpiresAt, now.Add(WebTransportTicketTTL))
	}
	redeemed, err := actor.Redeem(ctx, issued.Ticket)
	if err != nil || !reflect.DeepEqual(redeemed, identity) {
		t.Fatalf("Redeem = %+v, %v; want %+v", redeemed, err, identity)
	}
	if _, err := actor.Redeem(ctx, issued.Ticket); !errors.Is(err, ErrInvalidTicket) {
		t.Fatalf("second Redeem error = %v, want ErrInvalidTicket", err)
	}
}

func TestTicketActorExpiryAndCapacityCleanup(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	actor := newTicketActor(ctx, func() time.Time { return now }, &sequentialRandom{})
	identity := TicketIdentity{SubjectId: "user", SessionId: "session"}
	issued, err := actor.Issue(ctx, identity)
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(WebTransportTicketTTL)
	if _, err := actor.Redeem(ctx, issued.Ticket); !errors.Is(err, ErrInvalidTicket) {
		t.Fatalf("expired Redeem error = %v, want ErrInvalidTicket", err)
	}

	for range maxTicketsPerSession {
		if _, err := actor.Issue(ctx, identity); err != nil {
			t.Fatalf("Issue within per-session limit: %v", err)
		}
	}
	if _, err := actor.Issue(ctx, identity); !errors.Is(err, ErrTooManyTickets) {
		t.Fatalf("ninth ticket error = %v, want ErrTooManyTickets", err)
	}
	if _, err := actor.Issue(ctx, TicketIdentity{SubjectId: "other", SessionId: "other-session"}); err != nil {
		t.Fatalf("another session was incorrectly limited: %v", err)
	}

	// The next Issue prunes all eight expired entries and frees the session's
	// quota without requiring a separate timer goroutine.
	now = now.Add(WebTransportTicketTTL)
	if _, err := actor.Issue(ctx, identity); err != nil {
		t.Fatalf("Issue after expiry did not reclaim per-session capacity: %v", err)
	}
}

func TestTicketActorGlobalCapacity(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	now := time.Date(2026, 12, 21, 12, 0, 0, 0, time.UTC)
	actor := newTicketActor(ctx, func() time.Time { return now }, &sequentialRandom{})
	for index := range maxOutstandingTickets {
		identity := TicketIdentity{
			SubjectId: fmt.Sprintf("user-%d", index/maxTicketsPerSession),
			SessionId: fmt.Sprintf("session-%d", index/maxTicketsPerSession),
		}
		if _, err := actor.Issue(ctx, identity); err != nil {
			t.Fatalf("Issue %d: %v", index, err)
		}
	}
	if _, err := actor.Issue(ctx, TicketIdentity{SubjectId: "overflow", SessionId: "overflow"}); !errors.Is(err, ErrTooManyTickets) {
		t.Fatalf("global overflow error = %v, want ErrTooManyTickets", err)
	}
}

func TestTicketActorConcurrentRedeemHasOneWinner(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	actor := NewTicketActor(ctx)
	issued, err := actor.Issue(ctx, TicketIdentity{SubjectId: "user", SessionId: "session"})
	if err != nil {
		t.Fatal(err)
	}
	const contenders = 24
	start := make(chan struct{})
	var wg sync.WaitGroup
	var successes atomic.Int32
	for range contenders {
		wg.Go(func() {
			<-start
			if _, err := actor.Redeem(context.Background(), issued.Ticket); err == nil {
				successes.Add(1)
			} else if !errors.Is(err, ErrInvalidTicket) {
				t.Errorf("Redeem error = %v", err)
			}
		})
	}
	close(start)
	wg.Wait()
	if got := successes.Load(); got != 1 {
		t.Fatalf("successful redemptions = %d, want exactly one", got)
	}
}

func TestTicketActorShutdownRejectsOperations(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	actor := NewTicketActor(ctx)
	cancel()
	<-actor.done
	if _, err := actor.Issue(context.Background(), TicketIdentity{SubjectId: "u", SessionId: "s"}); !errors.Is(err, ErrTicketActorClosed) {
		t.Fatalf("Issue after shutdown = %v, want ErrTicketActorClosed", err)
	}
	if _, err := actor.Redeem(context.Background(), "unknown"); !errors.Is(err, ErrTicketActorClosed) {
		t.Fatalf("Redeem after shutdown = %v, want ErrTicketActorClosed", err)
	}
}

func TestWebTransportTicketHandler(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	actor := NewTicketActor(ctx)
	sm := pkgsession.NewOnMemorySessionManager()
	handler := pkgsession.WithSessionId(NewWebTransportTicketHandler(sm, actor), sm)
	withIdentity := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestCtx := context.WithValue(r.Context(), pkgutils.CtxKeySubjectId, "user")
		requestCtx = context.WithValue(requestCtx, pkgutils.CtxKeySessionId, "session")
		requestCtx = context.WithValue(requestCtx, pkgutils.CtxKeyUsername, "display")
		requestCtx = context.WithValue(requestCtx, pkgutils.CtxKeyEmail, "user@example.test")
		requestCtx = context.WithValue(requestCtx, pkgutils.CtxKeyRole, pkgauth.RoleAdmin)
		handler.ServeHTTP(w, r.WithContext(requestCtx))
	})

	request := httptest.NewRequest(http.MethodPost, "/api/ss/wt/ticket", nil)
	response := httptest.NewRecorder()
	withIdentity.ServeHTTP(response, request)
	if response.Code != http.StatusOK || response.Header().Get("Cache-Control") != "no-store" {
		t.Fatalf("ticket response = %d, Cache-Control %q", response.Code, response.Header().Get("Cache-Control"))
	}
	var issued IssuedTicket
	if err := json.Unmarshal(response.Body.Bytes(), &issued); err != nil || issued.Ticket == "" {
		t.Fatalf("ticket body = %q, decode error %v", response.Body.String(), err)
	}
	identity, err := actor.Redeem(ctx, issued.Ticket)
	if err != nil || identity.SubjectId != "user" || identity.SessionId != "session" || identity.Username != "display" || identity.Email != "user@example.test" || identity.Role != pkgauth.RoleAdmin {
		t.Fatalf("bound identity = %+v, error %v", identity, err)
	}

	response = httptest.NewRecorder()
	withIdentity.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/api/ss/wt/ticket", nil))
	if response.Code != http.StatusMethodNotAllowed || response.Header().Get("Allow") != http.MethodPost {
		t.Fatalf("GET ticket = %d, Allow %q; want 405 POST", response.Code, response.Header().Get("Allow"))
	}
	response = httptest.NewRecorder()
	handler.ServeHTTP(response, httptest.NewRequest(http.MethodPost, "/api/ss/wt/ticket", nil))
	if response.Code != http.StatusBadRequest {
		t.Fatalf("identity-less ticket POST = %d, want 400", response.Code)
	}
}

// sequentialRandom is a deterministic 256-bit source used only to make ticket
// collision/capacity tests inexpensive and reproducible.
type sequentialRandom struct{ counter uint64 }

func (r *sequentialRandom) Read(p []byte) (int, error) {
	for index := range p {
		if index%8 == 0 {
			r.counter++
		}
		p[index] = byte(r.counter >> (index % 8 * 8))
	}
	return len(p), nil
}
