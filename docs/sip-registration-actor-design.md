# SIP registration manager actor design

Status: **implemented and validated**. Last updated: 2026-12-20.

## Purpose

`pkg/sipregistration.Manager` coordinates credential configuration, the AOR
routing index, registration workers, runtime generations, inbound lookup, and
service shutdown. It previously combined a manager `RWMutex`, a mutex per
credential, and 256 hashed AOR mutexes. Updates held several of those locks
across de-REGISTER waits while registration workers called back into the same
lock domain.

This design replaces that distributed locking protocol with one actor
goroutine. The actor exclusively owns manager state; callers send operations
through its service channel and receive snapshots or completion results. The
purpose is to make ownership reviewable, not merely to move locks around.

The related call service and individual test doubles are outside this change's
scope. A registration worker still owns exactly one REGISTER transaction, as
required by diago.

## Ownership boundaries

| State or work | Owner | Access rule |
| --- | --- | --- |
| Credential entries and revisions | Manager actor | Commands only |
| Canonical AOR index and reservations | Manager actor | Commands only |
| Current runtime pointer and worker cancel/done handles | Manager actor | Install, snapshot, and completion commands |
| Installed call service and manager close state | Manager actor | Commands only |
| Pending lifecycle requests | Manager actor | Actor-owned queue; no condition variable |
| REGISTER, refresh, and de-REGISTER transactions | One credential worker | Never executed by the actor |
| INVITE, MESSAGE, and browser media operations | Call service and its operation workers | Acquire immutable runtime leases from the actor |
| Test configuration hooks | Setup only | Set before concurrent manager operations begin |

`entry` remains the record for one credential generation, but it is not an
independent synchronization domain. Its mutable fields belong to the actor.
Returned `Credential` values are clones, so callers cannot mutate actor state.

Runtime construction observes the worker's cancellation context only during
setup. Before the factory hands over the runtime, it detaches that cancellation
callback. Cancelling a live worker therefore does **not** close its listener
before the worker's best-effort de-REGISTER; final listener teardown still
happens after that transaction.

UDP setup has a second readiness boundary. Diago's `ListenReady` signal follows
the socket bind but precedes sipgo's connection-pool registration. The factory
therefore waits until the bound local address can be obtained from the live pool
before returning the runtime or allowing its first REGISTER/INVITE. The manager
uses sipgo v1.7.5, whose pool also performs local-address reuse and identity-
checked deletion; older cleanup could select or remove the wrong connection.

## Command channel

The manager has one command channel. Public API methods, inbound SIP callbacks,
registration workers, and lifecycle completion goroutines all use it. Commands
that need a result carry a buffered, single-result reply channel. Buffered
replies let the actor finish a close transition without depending on the
scheduler of every caller.

Command families are:

- queries: list/get, AOR resolution, operation lease acquisition, exact-runtime
  lookup, and inbound service lookup;
- mutations: create, begin/finish update, begin/finish delete;
- worker events: install a newly created runtime, publish registration state,
  clear an exited runtime, snapshot/clear worker handles;
- service events: install and detach the call service;
- shutdown: begin close, worker cleanup complete, and lifecycle completion.

Blocking network operations and calls into the external bridge never run inside
the actor. A worker that needs state asks the actor and then resumes its own
execution.

## Lifecycle protocol

### Create

1. Validate and normalize input before sending the command.
2. The actor checks close state, AOR reservations, conflicts, and quotas in one
   state domain.
3. If the AOR is reserved by an unfinished delete/update, the command remains
   in the actor's pending queue. It is retried when a lifecycle completion
   releases that identity.
4. Otherwise the actor inserts the credential and route and starts the enabled
   worker. The API result is a snapshot, not proof of remote registration.

### Update

1. The actor verifies that the entry and both old/target AORs are available,
   inherits password/enabled fields from the current snapshot, and reserves the
   entry and both identities. A conflicting live AOR still returns `ErrConflict`.
2. A lifecycle goroutine asks for the worker snapshot, cancels calls and SIP
   operations for that exact runtime, cancels the worker, and waits for its
   de-REGISTER and close. No actor state lock is held during this wait.
3. The lifecycle goroutine sends an update-completion command. The actor applies
   the new credential and increments the generation only if the manager is still
   open and the entry generation still matches. It then starts the replacement
   worker, releases reservations, responds to the caller, and retries pending
   commands.

Consequently a replacement REGISTER cannot pass the old de-REGISTER, and no
other mutation can claim either AOR during that interval.

### Delete

The actor reserves the entry/AOR and removes routing reachability immediately.
The same asynchronous worker-stop protocol runs outside the actor. Completion
releases the reservation, allowing a queued create of that AOR to proceed.

### Queries and leases

Queries execute in the actor even while an unrelated credential is waiting on
network teardown. Operation leases validate the owner, exact current runtime,
enabled state, revision, and unexpired registration binding. A stale runtime
cannot acquire the replacement generation's credential.

## Close and reentrancy

Close is itself an actor transition:

1. Mark the manager closed, remove all routes, invalidate revisions, and answer
   queued/new public mutations with their closed-state result (`ErrClosed` for
   create/update; deleted entries are already absent).
2. Close the installed call service outside the actor. Its detach command is
   still accepted while closing; the actor must not wait on itself.
3. Snapshot and cancel every worker before waiting for any de-REGISTER. Worker
   cleanup then runs outside the actor and reports completion through the
   channel.
4. Let already-started update/delete completions drain. They can release their
   reservations and answer their callers but cannot install a new generation.
5. Once worker cleanup and active lifecycle operations are both complete, answer
   the close caller and terminate the actor. Later API calls receive the same
   closed-state result without sending to a dead channel.

The actor is never closed by closing its input channel: late senders would panic.
Its termination signal is separate, and request helpers always select between a
reply and actor termination.

## Required invariants

- No mutex protects actor-owned maps or entry fields.
- No AOR hashed lock table or per-entry lifecycle mutex remains.
- The actor performs no REGISTER, de-REGISTER, INVITE, MESSAGE, bridge call, or
  wait on a worker.
- Every reservation is released on success, stale-generation failure, and close.
- Only the actor starts a worker or changes its published runtime generation.
- Closing the manager does not strand pending callers or permit a late worker to
  publish into a replacement generation.

## Failure reproductions outside the actor

The CI log and repeated stress validation exposed independent timing/resource defects:

- the fake DNS helper bound an ephemeral UDP port and assumed that the same TCP
  port was free. UDP and TCP port namespaces are independent. Production and
  test DNS setup now share a paired-bind helper with explicit partial-setup
  cleanup: on TCP `EADDRINUSE`, it closes that attempt's UDP socket and retries
  a fresh pair; other errors return immediately;
- `TestDiagoRuntimeInviteDialogFailureClosesMediaOnce` read Diago's listener
  list before asynchronous startup completed. It now waits for the listener,
  matching adjacent tests;
- repeated Pion media tests gathered every host interface plus mDNS and timed
  out while checking unusable candidate pairs. The test peer and the
  `newBrowserMedia` nil-mux/local-only path now allow only loopback candidates
  and disable mDNS. Explicit production UDPMux policy is unchanged.

These fixes do not substitute for actor race testing and are tracked separately
in the session record.

## Validation

Observed passing results on the final implementation:

- Manager lifecycle selections, including Close×Update/Delete, pending create,
  same-ID delete semantics, factory cancellation, and exact-runtime leases:
  100 consecutive `-race` iterations;
- redirected INVITE plus outbound REGISTER/MESSAGE socket lifecycle: 100
  consecutive `-race` iterations;
- DNS paired-bind cleanup and filtering resolver: 20 consecutive `-race`
  iterations; `TestSipBotIPPreference` also passed three iterations;
- previously timing-out Pion media selections: 10 consecutive `-race`
  iterations; the short inbound ring-timeout test: 100 iterations;
- real UDP register/refresh/route/unregister and setup-cancellation selections:
  20 consecutive `-race` iterations;
- complete `pkg/sipregistration`: five consecutive `-race` iterations (39.128s);
- `go test ./... -coverpkg=./... -coverprofile=coverage.out -timeout 10m`:
  passed, including e2e and sipbot after the sipgo upgrade;
- `go vet ./...` and `git diff --check`: passed.

The full stress/failure history, including intermediate defects and the exact
validation scope, is recorded in `.ai/memory/sessions/89.md`. Reliable-transport
SIP wire coverage remains a pre-existing blind spot documented in
[user-sip-subsystem.md](user-sip-subsystem.md); this work does not claim to add
TCP/TLS/WS interoperability tests or to run the race detector over every package.
