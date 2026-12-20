package sipbridge

import (
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestFailPendingDoesNotBlockBehindAnExistingResponse(t *testing.T) {
	client := NewClient(Config{}, nil)
	waiter := make(chan callResult, 1)
	// The response arrived before disconnect cleanup, but the caller selected
	// its own timeout and has not read it. This used to deadlock Run forever.
	waiter <- callResult{response: &Response{RequestID: uuid.NewString(), OK: true}}
	client.pending["request"] = waiter
	done := make(chan struct{})
	go func() {
		client.failPending()
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(time.Second):
		t.Fatal("disconnect cleanup blocked behind an already answered waiter")
	}
	if len(client.pending) != 0 {
		t.Fatal("pending waiters were not released")
	}
}
