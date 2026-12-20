package sipbridge

import (
	"context"
	"errors"
	"sync"

	"github.com/google/uuid"
)

type callResult struct {
	response *Response
	err      error
}

// Client is the sip-bot side of the backend protocol. It correlates responses
// by request id and exposes unsolicited events separately.
type Client struct {
	conn *Conn

	handlerMu sync.RWMutex
	onEvent   func(Event)

	mu      sync.Mutex
	pending map[string]chan callResult
}

func NewClient(cfg Config, onEvent func(Event)) *Client {
	return &Client{conn: NewConn(cfg), onEvent: onEvent, pending: make(map[string]chan callResult)}
}

// SetEventHandler replaces the asynchronous event consumer before or between
// connection attempts.
func (c *Client) SetEventHandler(handler func(Event)) {
	c.handlerMu.Lock()
	c.onEvent = handler
	c.handlerMu.Unlock()
}

// Run serves one connection attempt and fails all calls still pending when it
// ends. The process wiring is responsible for reconnecting and resubscribing.
func (c *Client) Run(ctx context.Context) error {
	err := c.conn.Run(ctx, c.handle)
	c.failPending()
	return err
}

func (c *Client) failPending() {
	c.mu.Lock()
	pending := c.pending
	c.pending = make(map[string]chan callResult)
	c.mu.Unlock()
	for _, waiter := range pending {
		select {
		case waiter <- callResult{err: ErrDisconnected}:
		default:
			// A response already occupies the waiter. Its receiver owns the
			// result; disconnect cleanup must never stop the reconnect loop.
		}
	}
}

// Call executes one request. A non-nil Response with OK=false is an operation
// failure; a Go error means encoding, transport, disconnection, or timeout.
func (c *Client) Call(ctx context.Context, request Request) (*Response, error) {
	if request.RequestID == "" {
		request.RequestID = uuid.NewString()
	}
	if _, err := Encode(Envelope{Protocol: Protocol, Request: &request}); err != nil {
		return nil, err
	}
	waiter := make(chan callResult, 1)
	c.mu.Lock()
	if c.pending[request.RequestID] != nil {
		c.mu.Unlock()
		return nil, errors.New("duplicate sip-bot request id")
	}
	c.pending[request.RequestID] = waiter
	c.mu.Unlock()
	defer func() {
		c.mu.Lock()
		delete(c.pending, request.RequestID)
		c.mu.Unlock()
	}()

	if err := c.conn.Send(ctx, Envelope{Protocol: Protocol, Request: &request}); err != nil {
		return nil, err
	}
	if _, hasDeadline := ctx.Deadline(); !hasDeadline {
		var cancel context.CancelFunc
		ctx, cancel = context.WithTimeout(ctx, DefaultCallTimeout)
		defer cancel()
	}
	select {
	case result := <-waiter:
		return result.response, result.err
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

func (c *Client) handle(_ context.Context, message Message) {
	switch {
	case message.Envelope.Response != nil:
		response := message.Envelope.Response
		c.mu.Lock()
		waiter := c.pending[response.RequestID]
		c.mu.Unlock()
		if waiter != nil {
			select {
			case waiter <- callResult{response: response}:
			default:
			}
		}
	case message.Envelope.Event != nil:
		c.handlerMu.RLock()
		handler := c.onEvent
		c.handlerMu.RUnlock()
		if handler != nil {
			// The adapter must enqueue or spawn slow chat output; the read loop
			// cannot wait for a WebRTC data-channel writer.
			handler(*message.Envelope.Event)
		}
	}
}

// SendEvent is used by the user-sip endpoint, not by the Client. It is defined
// on Conn so a service adapter can share the same tested wire path.
func SendEvent(ctx context.Context, conn *Conn, event Event) error {
	return conn.Send(ctx, Envelope{Protocol: Protocol, Event: &event})
}

// SendResponse is the service-side counterpart of Client.Call.
func SendResponse(ctx context.Context, conn *Conn, response Response) error {
	return conn.Send(ctx, Envelope{Protocol: Protocol, Response: &response})
}
