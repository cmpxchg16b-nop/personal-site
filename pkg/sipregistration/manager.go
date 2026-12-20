package sipregistration

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"sync"
	"time"
)

const (
	defaultAttemptTimeout     = 5 * time.Second
	defaultUnregisterTimeout  = 5 * time.Second
	defaultRegistrationExpiry = 5 * time.Minute
	defaultRetryMin           = 5 * time.Second
	defaultRetryMax           = time.Minute
	defaultMaxPerUser         = 8
	defaultMaxCredentials     = 64
)

// runtime is one SIP protocol stack and one REGISTER transaction. A runtime is
// owned by exactly one worker goroutine: diago transactions mutate their origin
// request and are not safe for concurrent Register/Qualify/Unregister calls.
type runtime interface {
	Register(context.Context) error
	Refresh(context.Context) error
	Unregister(context.Context) error
	Expiry() time.Duration
	Close() error
}

// runtimeFactory receives the worker's setup context. Implementations must
// honor cancellation during construction, but a successfully returned runtime
// owns an independent serving lifetime so de-REGISTER can run before Close.
type runtimeFactory func(context.Context, Credential, *Manager) (runtime, error)

type credentialKey struct {
	ownerID string
	id      string
}

// entry is actor-owned state. Tests may seed one before concurrent operations;
// runtime code must use manager commands instead of accessing these fields.
type entry struct {
	key        credentialKey
	credential Credential
	revision   uint64
	runtime    runtime
	cancel     context.CancelFunc
	done       chan struct{}
}

// Manager is the in-memory authority for credentials, observed registration
// state, and the canonical AOR → user/credential routing table. All mutable
// fields below the worker group belong to runActor. Blocking SIP work is done
// by credential workers and lifecycle goroutines, never by the actor itself.
type Manager struct {
	logger *slog.Logger

	commands  chan managerCommand
	actorDone chan struct{}
	closeOnce sync.Once
	workers   sync.WaitGroup

	newRuntime         runtimeFactory
	now                func() time.Time
	attemptTimeout     time.Duration
	unregisterTimeout  time.Duration
	registrationExpiry time.Duration
	retryMin           time.Duration
	retryMax           time.Duration
	jitter             func() float64

	maxPerUser     int
	maxCredentials int

	// Actor-owned state. Keeping these records in Manager preserves the package's
	// test fixtures; production access goes through managerCommand messages.
	entries         map[credentialKey]*entry
	aors            map[string]credentialKey
	reservedAORs    map[string]credentialKey
	busyEntries     map[credentialKey]bool
	pending         []managerCommand
	activeLifecycle int
	closed          bool
	resourcesClosed bool
	closeReply      chan managerResult
	stopActor       bool
	service         *Service
}

// NewManager constructs an empty in-memory manager and starts its state actor.
func NewManager(logger *slog.Logger) *Manager {
	if logger == nil {
		logger = slog.Default()
	}
	m := &Manager{
		logger:             logger,
		commands:           make(chan managerCommand),
		actorDone:          make(chan struct{}),
		entries:            make(map[credentialKey]*entry),
		aors:               make(map[string]credentialKey),
		reservedAORs:       make(map[string]credentialKey),
		busyEntries:        make(map[credentialKey]bool),
		now:                time.Now,
		attemptTimeout:     defaultAttemptTimeout,
		unregisterTimeout:  defaultUnregisterTimeout,
		registrationExpiry: defaultRegistrationExpiry,
		retryMin:           defaultRetryMin,
		retryMax:           defaultRetryMax,
		jitter:             rand.Float64,
		maxPerUser:         defaultMaxPerUser,
		maxCredentials:     defaultMaxCredentials,
	}
	m.newRuntime = func(ctx context.Context, credential Credential, manager *Manager) (runtime, error) {
		return newDiagoRuntimeContext(ctx, credential, manager)
	}
	go m.runActor()
	return m
}

func canonicalURI(raw string) (string, error) {
	uri, err := sipUriForLookup(raw)
	if err != nil {
		return "", err
	}
	if uri.User == "" || uri.Host == "" {
		return "", errors.New("SIP URI has no user or host")
	}
	return canonicalAOR(uri.User, uri.Host), nil
}

// startWorker starts one generation. It is called only by runActor, which also
// guarantees that Close cannot race a WaitGroup Add against Wait.
func (m *Manager) startWorker(current *entry) {
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	current.cancel = cancel
	current.done = done
	revision := current.revision
	credential := cloneCredential(current.credential)
	m.workers.Add(1)
	go func() {
		defer m.workers.Done()
		defer close(done)
		m.runWorker(ctx, current, revision, credential)
	}()
}

func (m *Manager) cancelWorker(current *entry) {
	snapshot := m.request(managerCommand{kind: managerCommandWorkerSnapshot, current: current})
	if operations, ok := snapshot.workerRuntime.(operationRuntime); ok && snapshot.service != nil {
		// Match the exact runtime pointer, not a newly installed generation with
		// the same credential ID. Delete/Close may already have bumped revision.
		snapshot.service.cancelCallsForRuntime(operations)
	}
	if operations, ok := snapshot.workerRuntime.(interface{ StopOperations() }); ok {
		operations.StopOperations()
	}
	if snapshot.cancel != nil {
		snapshot.cancel()
	}
}

func (m *Manager) stopWorker(current *entry) {
	m.cancelWorker(current)
	snapshot := m.request(managerCommand{kind: managerCommandWorkerSnapshot, current: current})
	if snapshot.done != nil {
		<-snapshot.done
	}
	m.request(managerCommand{kind: managerCommandClearWorker, current: current, done: snapshot.done})
}

func (m *Manager) runWorker(ctx context.Context, current *entry, revision uint64, credential Credential) {
	var rt runtime
	registerAttempted := false
	registeredOnce := false
	failures := 0
	var registeredAt, expiresAt *time.Time
	defer func() {
		m.request(managerCommand{kind: managerCommandClearRuntime, current: current, runtime: rt})
		if rt == nil {
			return
		}
		if registerAttempted {
			// A registrar can apply a REGISTER before its response is lost. Expire
			// only our Contact even when no successful response was observed.
			unregisterCtx, cancel := context.WithTimeout(context.Background(), m.unregisterTimeout)
			if err := rt.Unregister(unregisterCtx); err != nil {
				m.logger.Warn("SIP de-REGISTER failed", "aor", credential.SIPURI, "user_id", credential.OwnerID, "credential_id", credential.ID, "err", err)
			}
			cancel()
		}
		if err := rt.Close(); err != nil {
			m.logger.Warn("SIP stack close failed", "aor", credential.SIPURI, "user_id", credential.OwnerID, "credential_id", credential.ID, "err", err)
		}
	}()

	for ctx.Err() == nil {
		if rt == nil {
			var err error
			rt, err = m.newRuntime(ctx, credential, m)
			if err != nil {
				if ctx.Err() != nil {
					rt = nil
					return
				}
				failures++
				delay := m.retryDelay(failures)
				m.publishFailure(current, revision, credential, failures, delay, fmt.Errorf("start SIP stack: %w", err), registeredAt, expiresAt)
				if !waitContext(ctx, delay) {
					return
				}
				rt = nil
				continue
			}
			installed := m.request(managerCommand{
				kind: managerCommandInstallRuntime, current: current, revision: revision, runtime: rt, workerCtx: ctx,
			}).ok
			if !installed {
				return
			}
		}

		m.publish(current, revision, Registration{State: RegistrationRegistering, Attempts: failures, RegisteredAt: registeredAt, ExpiresAt: expiresAt})
		attemptCtx, cancel := context.WithTimeout(ctx, m.attemptTimeout)
		var err error
		if registeredOnce {
			err = rt.Refresh(attemptCtx)
		} else {
			registerAttempted = true
			err = rt.Register(attemptCtx)
		}
		cancel()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			failures++
			delay := m.retryDelay(failures)
			m.publishFailure(current, revision, credential, failures, delay, err, registeredAt, expiresAt)
			if !waitContext(ctx, delay) {
				return
			}
			continue
		}

		expiry := rt.Expiry()
		if expiry <= 0 {
			failures++
			delay := m.retryDelay(failures)
			m.publishFailure(current, revision, credential, failures, delay, errors.New("registrar granted no positive registration expiry"), registeredAt, expiresAt)
			if !waitContext(ctx, delay) {
				return
			}
			continue
		}
		now := m.now().UTC()
		registered := now
		expires := now.Add(expiry)
		registeredAt = &registered
		expiresAt = &expires
		registeredOnce = true
		failures = 0
		m.publish(current, revision, Registration{State: RegistrationRegistered, RegisteredAt: registeredAt, ExpiresAt: expiresAt})
		m.logger.Info("SIP registration succeeded", "aor", credential.SIPURI, "user_id", credential.OwnerID, "credential_id", credential.ID, "transport", credential.Transport, "expires_in", expiry)
		if !waitContext(ctx, refreshDelay(expiry)) {
			return
		}
	}
}

func refreshDelay(expiry time.Duration) time.Duration {
	delay := expiry * 3 / 4
	if delay <= 0 {
		return 30 * time.Second
	}
	return delay
}

func (m *Manager) publishFailure(current *entry, revision uint64, credential Credential, failures int, delay time.Duration, err error, registeredAt, expiresAt *time.Time) {
	retryAt := m.now().UTC().Add(delay)
	m.publish(current, revision, Registration{
		State:        RegistrationFailed,
		LastError:    err.Error(),
		Attempts:     failures,
		RegisteredAt: registeredAt,
		ExpiresAt:    expiresAt,
		RetryAt:      &retryAt,
	})
	m.logger.Warn("SIP registration attempt failed; retry scheduled", "aor", credential.SIPURI, "user_id", credential.OwnerID, "credential_id", credential.ID, "attempt", failures, "retry_in", delay, "err", err)
}

func (m *Manager) publish(current *entry, revision uint64, status Registration) {
	m.request(managerCommand{kind: managerCommandPublish, current: current, revision: revision, status: status})
}

func (m *Manager) retryDelay(failures int) time.Duration {
	if failures < 1 {
		failures = 1
	}
	delay := m.retryMin
	for attempt := 1; attempt < failures && delay < m.retryMax; attempt++ {
		delay *= 2
		if delay > m.retryMax {
			delay = m.retryMax
		}
	}
	if delay > m.retryMax {
		delay = m.retryMax
	}
	if delay <= 0 {
		return time.Millisecond
	}
	// ±20% jitter avoids a fleet of credentials retrying in lockstep.
	factor := 0.8 + 0.4*m.jitter()
	return time.Duration(float64(delay) * factor)
}

func waitContext(ctx context.Context, delay time.Duration) bool {
	timer := time.NewTimer(delay)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}
