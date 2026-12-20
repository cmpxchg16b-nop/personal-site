package sipregistration

import (
	"context"
	"fmt"
	"sort"

	"github.com/google/uuid"
)

// managerCommand is the only way to access mutable Manager state. Replies are
// buffered so the actor can finish a state transition without depending on the
// caller being scheduled at the same instant.
type managerCommand struct {
	kind managerCommandKind

	key             credentialKey
	credential      Credential
	status          Registration
	current         *entry
	revision        uint64
	runtime         runtime
	diago           *diagoRuntime
	workerCtx       context.Context
	done            chan struct{}
	service         *Service
	oldAOR          string
	preserveEnabled bool
	reply           chan managerResult
}

type managerCommandKind uint8

const (
	managerCommandList managerCommandKind = iota
	managerCommandGet
	managerCommandLookupAOR
	managerCommandAcquire
	managerCommandLeaseRuntime
	managerCommandResolveRuntime
	managerCommandCreate
	managerCommandUpdate
	managerCommandUpdateDone
	managerCommandDelete
	managerCommandDeleteDone
	managerCommandClose
	managerCommandResourcesDone
	managerCommandInstallService
	managerCommandDetachService
	managerCommandService
	managerCommandInstallRuntime
	managerCommandClearRuntime
	managerCommandPublish
	managerCommandWorkerSnapshot
	managerCommandClearWorker
)

type managerResult struct {
	credentials   []Credential
	credential    Credential
	operations    operationRuntime
	revision      uint64
	service       *Service
	previous      *Service
	cancel        context.CancelFunc
	done          chan struct{}
	workerRuntime runtime
	ok            bool
	closed        bool
	err           error
}

func (m *Manager) request(command managerCommand) managerResult {
	if command.reply == nil {
		command.reply = make(chan managerResult, 1)
	}
	select {
	case m.commands <- command:
	case <-m.actorDone:
		return m.closedResult(command)
	}
	select {
	case result := <-command.reply:
		return result
	case <-m.actorDone:
		// A final reply may already be buffered when actorDone is closed.
		select {
		case result := <-command.reply:
			return result
		default:
		}
		return m.closedResult(command)
	}
}

func (m *Manager) notify(command managerCommand) {
	select {
	case m.commands <- command:
	case <-m.actorDone:
	}
}

func (m *Manager) closedResult(command managerCommand) managerResult {
	result := managerResult{}
	switch command.kind {
	case managerCommandList:
		result.credentials = []Credential{}
	case managerCommandGet, managerCommandAcquire:
		result.err = ErrNotFound
	case managerCommandCreate, managerCommandUpdate:
		result.err = ErrClosed
	case managerCommandDelete:
		result.err = ErrNotFound
	case managerCommandInstallService:
		result.closed = true
	}
	return result
}

func answerManager(command managerCommand, result managerResult) {
	if command.reply != nil {
		command.reply <- result
	}
}

// runActor is the sole owner of entries, AORs, reservations, worker handles,
// the installed service, and close state. It never waits on network I/O or a
// worker; those completions arrive as later commands.
func (m *Manager) runActor() {
	defer close(m.actorDone)
	for command := range m.commands {
		if m.executeActor(command) {
			m.pending = append(m.pending, command)
		}
		if m.stopActor {
			return
		}
	}
}

// executeActor reports whether command must remain pending for an AOR/entry
// reservation. Internal completion commands are accepted while closing.
func (m *Manager) executeActor(command managerCommand) bool {
	switch command.kind {
	case managerCommandClose:
		m.beginActorClose(command)
		return false
	case managerCommandResourcesDone:
		m.resourcesClosed = true
		m.maybeFinishActorClose()
		return false
	case managerCommandUpdateDone:
		m.finishActorUpdate(command)
		return false
	case managerCommandDeleteDone:
		m.finishActorDelete(command)
		return false
	case managerCommandDetachService:
		if m.service == command.service {
			m.service = nil
		}
		answerManager(command, managerResult{})
		return false
	case managerCommandWorkerSnapshot:
		answerManager(command, managerResult{
			cancel:        command.current.cancel,
			done:          command.current.done,
			workerRuntime: command.current.runtime,
			service:       m.service,
		})
		return false
	case managerCommandClearWorker:
		if command.current.done == command.done {
			command.current.cancel = nil
			command.current.done = nil
		}
		answerManager(command, managerResult{})
		return false
	case managerCommandClearRuntime:
		if command.current.runtime == command.runtime {
			command.current.runtime = nil
		}
		answerManager(command, managerResult{})
		return false
	}

	if m.closed {
		answerManager(command, m.closedResult(command))
		return false
	}

	switch command.kind {
	case managerCommandList:
		credentials := make([]Credential, 0)
		for _, current := range m.entries {
			if current.key.ownerID == command.key.ownerID {
				credentials = append(credentials, cloneCredential(current.credential))
			}
		}
		sort.Slice(credentials, func(i, j int) bool {
			if credentials[i].SIPURI == credentials[j].SIPURI {
				return credentials[i].ID < credentials[j].ID
			}
			return credentials[i].SIPURI < credentials[j].SIPURI
		})
		answerManager(command, managerResult{credentials: credentials})
	case managerCommandGet:
		current := m.entries[command.key]
		if current == nil {
			answerManager(command, managerResult{err: ErrNotFound})
		} else {
			answerManager(command, managerResult{credential: cloneCredential(current.credential)})
		}
	case managerCommandLookupAOR:
		key, ok := m.aors[command.oldAOR]
		current := m.entries[key]
		if !ok || current == nil {
			answerManager(command, managerResult{})
		} else {
			answerManager(command, managerResult{credential: cloneCredential(current.credential), ok: true})
		}
	case managerCommandAcquire:
		current := m.entries[command.key]
		if current == nil {
			answerManager(command, managerResult{err: ErrNotFound})
			return false
		}
		credential, operations, revision, ok := m.operationLease(current, m.now())
		if !ok {
			answerManager(command, managerResult{err: ErrOffline})
		} else {
			answerManager(command, managerResult{credential: credential, operations: operations, revision: revision})
		}
	case managerCommandLeaseRuntime:
		for _, current := range m.entries {
			if current.runtime == command.diago {
				credential, operations, revision, ok := m.operationLease(current, m.now())
				answerManager(command, managerResult{credential: credential, operations: operations, revision: revision, ok: ok})
				return false
			}
		}
		answerManager(command, managerResult{})
	case managerCommandResolveRuntime:
		for _, current := range m.entries {
			if current.runtime == command.diago {
				answerManager(command, managerResult{credential: cloneCredential(current.credential), ok: true})
				return false
			}
		}
		answerManager(command, managerResult{})
	case managerCommandCreate:
		return m.beginActorCreate(command)
	case managerCommandUpdate:
		return m.beginActorUpdate(command)
	case managerCommandDelete:
		return m.beginActorDelete(command)
	case managerCommandInstallService:
		previous := m.service
		m.service = command.service
		answerManager(command, managerResult{previous: previous})
	case managerCommandService:
		answerManager(command, managerResult{service: m.service})
	case managerCommandInstallRuntime:
		currentGeneration := command.workerCtx.Err() == nil && m.entries[command.current.key] == command.current && command.current.revision == command.revision
		if currentGeneration {
			command.current.runtime = command.runtime
		}
		answerManager(command, managerResult{ok: currentGeneration})
	case managerCommandPublish:
		if m.entries[command.current.key] == command.current && command.current.revision == command.revision {
			command.current.credential.Registration = cloneRegistration(command.status)
		}
		answerManager(command, managerResult{})
	}
	return false
}

// List returns only owner's credentials, ordered deterministically.
func (m *Manager) List(ownerID string) []Credential {
	return m.request(managerCommand{kind: managerCommandList, key: credentialKey{ownerID: ownerID}}).credentials
}

// Get returns one credential only when it belongs to ownerID.
func (m *Manager) Get(ownerID, id string) (Credential, error) {
	result := m.request(managerCommand{kind: managerCommandGet, key: credentialKey{ownerID: ownerID, id: id}})
	return result.credential, result.err
}

// LookupAOR resolves a SIP URI to its owning user and credential.
func (m *Manager) LookupAOR(rawURI string) (Credential, bool) {
	aor, err := canonicalURI(rawURI)
	if err != nil {
		return Credential{}, false
	}
	result := m.request(managerCommand{kind: managerCommandLookupAOR, oldAOR: aor})
	return result.credential, result.ok
}

// Create stores a credential and starts its asynchronous registration worker.
func (m *Manager) Create(ownerID string, input Input) (Credential, error) {
	if ownerID == "" {
		return Credential{}, fmt.Errorf("%w: owner is required", ErrInvalidInput)
	}
	normalized, err := normalizeInput(input)
	if err != nil {
		return Credential{}, err
	}
	key := credentialKey{ownerID: ownerID, id: uuid.NewString()}
	normalized.OwnerID = ownerID
	normalized.ID = key.id
	normalized.Registration = Registration{State: RegistrationDisabled}
	if normalized.Enabled {
		normalized.Registration.State = RegistrationRegistering
	}
	result := m.request(managerCommand{kind: managerCommandCreate, key: key, credential: normalized})
	return result.credential, result.err
}

func (m *Manager) beginActorCreate(command managerCommand) bool {
	if _, reserved := m.reservedAORs[command.credential.SIPURI]; reserved {
		return true
	}
	if _, exists := m.aors[command.credential.SIPURI]; exists {
		answerManager(command, managerResult{err: ErrConflict})
		return false
	}
	ownerCredentials := 0
	for existingKey := range m.entries {
		if existingKey.ownerID == command.key.ownerID {
			ownerCredentials++
		}
	}
	if ownerCredentials >= m.maxPerUser || len(m.entries) >= m.maxCredentials {
		answerManager(command, managerResult{err: ErrQuota})
		return false
	}
	current := &entry{key: command.key, credential: command.credential, revision: 1}
	m.entries[command.key] = current
	m.aors[current.credential.SIPURI] = command.key
	if current.credential.Enabled {
		m.startWorker(current)
	}
	answerManager(command, managerResult{credential: cloneCredential(current.credential)})
	return false
}

// Update replaces configuration only after the previous runtime has finished
// its best-effort de-REGISTER. The old and target AORs stay actor-reserved.
func (m *Manager) Update(ownerID, id string, input Input) (Credential, error) {
	normalized, err := normalizeInput(input)
	if err != nil {
		return Credential{}, err
	}
	normalized.OwnerID = ownerID
	result := m.request(managerCommand{
		kind: managerCommandUpdate, key: credentialKey{ownerID: ownerID, id: id}, credential: normalized, preserveEnabled: input.PreserveEnabled,
	})
	return result.credential, result.err
}

func (m *Manager) beginActorUpdate(command managerCommand) bool {
	current := m.entries[command.key]
	if current == nil {
		answerManager(command, managerResult{err: ErrNotFound})
		return false
	}
	if m.busyEntries[command.key] {
		return true
	}
	oldAOR := current.credential.SIPURI
	if m.aorReserved(oldAOR) || m.aorReserved(command.credential.SIPURI) {
		return true
	}
	if owner, conflict := m.aors[command.credential.SIPURI]; conflict && owner != command.key {
		answerManager(command, managerResult{err: ErrConflict})
		return false
	}
	if command.credential.Password == "" {
		command.credential.Password = current.credential.Password
	}
	if command.preserveEnabled {
		command.credential.Enabled = current.credential.Enabled
	}
	command.current = current
	command.revision = current.revision
	command.oldAOR = oldAOR
	m.reserveActorLifecycle(command)
	go func() {
		m.stopWorker(current)
		m.notify(managerCommand{
			kind: managerCommandUpdateDone, key: command.key, credential: command.credential,
			current: current, revision: command.revision, oldAOR: oldAOR, reply: command.reply,
		})
	}()
	return false
}

func (m *Manager) finishActorUpdate(command managerCommand) {
	result := managerResult{err: ErrClosed}
	if !m.closed && m.entries[command.key] == command.current && command.current.revision == command.revision {
		normalized := command.credential
		normalized.ID = command.key.id
		normalized.Registration = Registration{State: RegistrationDisabled}
		if normalized.Enabled {
			normalized.Registration.State = RegistrationRegistering
		}
		delete(m.aors, command.oldAOR)
		m.aors[normalized.SIPURI] = command.key
		command.current.credential = normalized
		command.current.revision++
		if normalized.Enabled {
			m.startWorker(command.current)
		}
		result = managerResult{credential: cloneCredential(normalized)}
	} else if !m.closed {
		result.err = ErrNotFound
	}
	answerManager(command, result)
	m.releaseActorLifecycle(command)
}

// Delete removes routing reachability before waiting for de-REGISTER.
func (m *Manager) Delete(ownerID, id string) error {
	return m.request(managerCommand{kind: managerCommandDelete, key: credentialKey{ownerID: ownerID, id: id}}).err
}

func (m *Manager) beginActorDelete(command managerCommand) bool {
	current := m.entries[command.key]
	if current == nil {
		answerManager(command, managerResult{err: ErrNotFound})
		return false
	}
	if m.busyEntries[command.key] {
		return true
	}
	aor := current.credential.SIPURI
	if m.aorReserved(aor) {
		return true
	}
	command.current = current
	command.oldAOR = aor
	m.reserveActorLifecycle(command)
	delete(m.entries, command.key)
	delete(m.aors, aor)
	current.revision++
	go func() {
		m.stopWorker(current)
		m.notify(managerCommand{kind: managerCommandDeleteDone, key: command.key, current: current, oldAOR: aor, reply: command.reply})
	}()
	return false
}

func (m *Manager) finishActorDelete(command managerCommand) {
	answerManager(command, managerResult{})
	m.releaseActorLifecycle(command)
}

func (m *Manager) aorReserved(aor string) bool {
	_, reserved := m.reservedAORs[aor]
	return reserved
}

func (m *Manager) reserveActorLifecycle(command managerCommand) {
	m.busyEntries[command.key] = true
	m.reservedAORs[command.oldAOR] = command.key
	if aor := command.credential.SIPURI; aor != "" {
		m.reservedAORs[aor] = command.key
	}
	m.activeLifecycle++
}

func (m *Manager) releaseActorLifecycle(command managerCommand) {
	delete(m.busyEntries, command.key)
	if m.reservedAORs[command.oldAOR] == command.key {
		delete(m.reservedAORs, command.oldAOR)
	}
	if aor := command.credential.SIPURI; aor != "" && m.reservedAORs[aor] == command.key {
		delete(m.reservedAORs, aor)
	}
	m.activeLifecycle--
	m.retryActorPending()
	m.maybeFinishActorClose()
}

func (m *Manager) retryActorPending() {
	pending := m.pending
	m.pending = nil
	for _, command := range pending {
		if m.executeActor(command) {
			m.pending = append(m.pending, command)
		}
	}
}

// Close prevents new work, cancels all workers before waiting, and terminates
// the actor only after resource cleanup and active lifecycle completions.
func (m *Manager) Close() error {
	var closeErr error
	m.closeOnce.Do(func() {
		closeErr = m.request(managerCommand{kind: managerCommandClose}).err
	})
	return closeErr
}

func (m *Manager) beginActorClose(command managerCommand) {
	if m.closed {
		answerManager(command, managerResult{})
		return
	}
	m.closed = true
	m.closeReply = command.reply
	for _, pending := range m.pending {
		answerManager(pending, m.closedResult(pending))
	}
	m.pending = nil
	entries := make([]*entry, 0, len(m.entries))
	for key, current := range m.entries {
		current.revision++
		entries = append(entries, current)
		delete(m.entries, key)
	}
	clear(m.aors)
	service := m.service
	go m.closeActorResources(entries, service)
}

func (m *Manager) closeActorResources(entries []*entry, service *Service) {
	if service != nil {
		_ = service.Close()
	}
	for _, current := range entries {
		m.cancelWorker(current)
	}
	for _, current := range entries {
		m.stopWorker(current)
	}
	m.workers.Wait()
	m.notify(managerCommand{kind: managerCommandResourcesDone})
}

func (m *Manager) maybeFinishActorClose() {
	if !m.closed || !m.resourcesClosed || m.activeLifecycle != 0 || m.stopActor {
		return
	}
	if m.closeReply != nil {
		m.closeReply <- managerResult{}
	}
	m.stopActor = true
}

func (m *Manager) installService(service *Service) (previous *Service, closed bool) {
	result := m.request(managerCommand{kind: managerCommandInstallService, service: service})
	return result.previous, result.closed
}

func (m *Manager) detachService(service *Service) {
	m.request(managerCommand{kind: managerCommandDetachService, service: service})
}

func (m *Manager) serviceSnapshot() *Service {
	return m.request(managerCommand{kind: managerCommandService}).service
}
