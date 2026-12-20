package siptunnel

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"personal-site/pkg/models/ss"
	"personal-site/pkg/rtc"
)

// Defaults of the tunnel's operational knobs.
const (
	DefaultKeepAliveInterval = 5 * time.Second
	DefaultReplyTimeout      = 5 * time.Second
	DefaultPingInterval      = 5 * time.Second
	DefaultPongTimeout       = 15 * time.Second
	DefaultQueueSize         = 256
	DefaultCredentialWorkers = 16
)

const (
	maxDeliveryIDBytes   = 256
	maxPendingRelayIDs   = 1024
	keepAliveMsgIDPrefix = "sip-keepalive:"
)

var errPayload = errors.New("siptunnel: exactly one of SIP call and SIP message must be non-nil")

// Handler is the SIP side of the tunnel. HandleSIP and SIPDisconnected are
// the service's browser-facing entry points; HandleCredentials answers one
// credential-management request. Implementations must not block the caller:
// HandleSIP is called on the tunnel's read loop.
type Handler interface {
	HandleSIP(userID ss.UserId, deliveryID string, call *SIPCallEvent, message *SIPMessageEvent)
	SIPDisconnected(deliveryID string)
	HandleCredentials(userID ss.UserId, request *CredentialRequest) *CredentialResponse
}

// Config configures a Client. The zero value of every interval selects its
// default; Transport defaults to a WebSocket transport to URL with Token as
// the bearer credential.
type Config struct {
	// URL is the main process's signalling endpoint (ws:// or wss://).
	URL string
	// Token is the sip subcommand's static session token. Its subject must
	// be ServiceUserID: the transport derives the service's subscriber id
	// in the sip channel from the authenticated session.
	Token string
	// Transport overrides the production WebSocket transport (tests).
	Transport rtc.SignallingTransport

	Logger *slog.Logger

	KeepAliveInterval time.Duration
	ReplyTimeout      time.Duration
	PingInterval      time.Duration
	PongTimeout       time.Duration
	QueueSize         int
	CredentialWorkers int
}

// delivery is one browser tab's endpoint in the tunnel.
type delivery struct {
	id         string
	userID     ss.UserId
	addr       ss.EPAddr
	subscriber ss.SubscriberId

	pingID      string
	pingSeq     uint64
	pingSentAt  time.Time
	pingPending bool
	lastPong    time.Time
}

// Client is the sip subcommand's signalling client. It registers the service
// address in the sip identity namespace, tracks one delivery per browser tab,
// probes them for liveness, and implements the Bridge the SIP service
// delivers through. One Client outlives reconnects: its deliveries and its
// outbound queue survive a dropped signalling connection.
type Client struct {
	cfg    Config
	logger *slog.Logger

	handlerMu sync.RWMutex
	handler   Handler

	// mu guards the delivery tables and the pending relay-id ring. Outbound
	// events are enqueued while it is held, so a delivery's events reach the
	// queue in the order they were produced.
	mu           sync.Mutex
	self         ss.SubscriberId
	provider     ss.EPAddr
	deliveries   map[string]*delivery
	byUser       map[ss.UserId]map[string]struct{}
	pending      map[ss.MsgId]string
	pendingOrder []ss.MsgId

	out   chan *ss.SignallingEvent
	slots chan struct{}

	now   func() time.Time
	newID func() string
}

// NewClient constructs a Client. Install the Handler before Run.
func NewClient(cfg Config) *Client {
	logger := cfg.Logger
	if logger == nil {
		logger = slog.Default()
	}
	if cfg.KeepAliveInterval <= 0 {
		cfg.KeepAliveInterval = DefaultKeepAliveInterval
	}
	if cfg.ReplyTimeout <= 0 {
		cfg.ReplyTimeout = DefaultReplyTimeout
	}
	if cfg.PingInterval <= 0 {
		cfg.PingInterval = DefaultPingInterval
	}
	if cfg.PongTimeout <= 0 {
		cfg.PongTimeout = DefaultPongTimeout
	}
	if cfg.QueueSize <= 0 {
		cfg.QueueSize = DefaultQueueSize
	}
	if cfg.CredentialWorkers <= 0 {
		cfg.CredentialWorkers = DefaultCredentialWorkers
	}
	return &Client{
		cfg:        cfg,
		logger:     logger,
		deliveries: make(map[string]*delivery),
		byUser:     make(map[ss.UserId]map[string]struct{}),
		pending:    make(map[ss.MsgId]string),
		out:        make(chan *ss.SignallingEvent, cfg.QueueSize),
		slots:      make(chan struct{}, cfg.CredentialWorkers),
		now:        time.Now,
		newID:      uuid.NewString,
	}
}

// SetHandler installs the SIP side of the tunnel. It must be called before
// Run; a later call replaces the handler for subsequent events.
func (c *Client) SetHandler(handler Handler) {
	c.handlerMu.Lock()
	defer c.handlerMu.Unlock()
	c.handler = handler
}

func (c *Client) currentHandler() Handler {
	c.handlerMu.RLock()
	defer c.handlerMu.RUnlock()
	return c.handler
}

// Run connects to the main process's signalling endpoint, registers the
// service address in the sip channel, and pumps the tunnel until ctx is done
// or the connection is lost. The caller reconnects by calling Run again;
// deliveries and queued outbound events are kept in the meantime.
func (c *Client) Run(ctx context.Context) error {
	if c.currentHandler() == nil {
		return errors.New("siptunnel: no handler installed")
	}
	transport := c.cfg.Transport
	if transport == nil {
		if c.cfg.URL == "" {
			return errors.New("siptunnel: URL is empty")
		}
		transport = &rtc.WebSocketSignallingTransport{
			URL:    c.cfg.URL,
			Header: http.Header{"Authorization": []string{"Bearer " + c.cfg.Token}},
		}
	}
	toSS := make(chan *ss.SignallingEvent, 64)
	fromSS := make(chan *ss.SignallingEvent, 64)
	runCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	transportDone := make(chan error, 1)
	go func() { transportDone <- transport.Run(runCtx, toSS, fromSS) }()

	self, buffered, err := c.register(runCtx, toSS, fromSS)
	if err != nil {
		return err
	}
	c.mu.Lock()
	c.self = self
	c.mu.Unlock()
	c.logger.Info("siptunnel: registered in the sip channel", "channelId", ss.WellKnownChIdSIP, "subscriberId", self)
	// A delivery that stayed silent through a disconnect longer than the
	// liveness deadline is gone, exactly as if its pong had timed out.
	c.pruneStale()
	// C2C events that arrived while registration was in flight are handled
	// in arrival order before anything new.
	for _, ev := range buffered {
		if err := c.handleInbound(ev); err != nil {
			return err
		}
	}

	keepAlive := time.NewTicker(c.cfg.KeepAliveInterval)
	defer keepAlive.Stop()
	ping := time.NewTicker(c.cfg.PingInterval)
	defer ping.Stop()
	for {
		select {
		case <-runCtx.Done():
			return runCtx.Err()
		case err := <-transportDone:
			return connectionError(err)
		case ev, ok := <-fromSS:
			if !ok {
				select {
				case err := <-transportDone:
					return connectionError(err)
				default:
					return errors.New("siptunnel: signalling connection closed")
				}
			}
			if err := c.handleInbound(ev); err != nil {
				return err
			}
		case ev := <-c.out:
			select {
			case toSS <- ev:
			case <-runCtx.Done():
				return runCtx.Err()
			}
		case <-keepAlive.C:
			// The keepalive's message id carries a per-client prefix, so a
			// membership-gone error is recognized however late it arrives.
			msgID := ss.MsgId(keepAliveMsgIDPrefix + c.newID())
			select {
			case toSS <- &ss.SignallingEvent{MsgId: msgID, C2SEv: &ss.ClientToSSEv{ChannelKeepAlive: &ss.ClientToSSChannelKeepAlive{
				ChannelId: ss.WellKnownChIdSIP, SubscriberId: self,
			}}}:
			case <-runCtx.Done():
				return runCtx.Err()
			}
		case <-ping.C:
			c.pingDeliveries()
		}
	}
}

func connectionError(err error) error {
	if err == nil {
		return errors.New("siptunnel: signalling connection closed")
	}
	return fmt.Errorf("siptunnel: signalling connection ended: %w", err)
}

// register performs the sip-channel registration and returns the subscriber
// id the relay stamped plus the events that arrived before its reply, in
// arrival order.
func (c *Client) register(ctx context.Context, toSS chan<- *ss.SignallingEvent, fromSS <-chan *ss.SignallingEvent) (ss.SubscriberId, []*ss.SignallingEvent, error) {
	msgID := ss.MsgId(c.newID())
	visible := false
	select {
	case toSS <- &ss.SignallingEvent{MsgId: msgID, C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
		SubscriberId: ServiceSubscriberID,
		ChannelId:    ss.WellKnownChIdSIP,
		Visible:      &visible,
	}}}: // The endpoint stamps the session's username; the wire value stays empty.
	case <-ctx.Done():
		return "", nil, ctx.Err()
	}
	timer := time.NewTimer(c.cfg.ReplyTimeout)
	defer timer.Stop()
	var buffered []*ss.SignallingEvent
	for {
		select {
		case <-ctx.Done():
			return "", nil, ctx.Err()
		case <-timer.C:
			return "", nil, fmt.Errorf("siptunnel: registration reply timed out after %s", c.cfg.ReplyTimeout)
		case ev, ok := <-fromSS:
			if !ok {
				return "", nil, errors.New("siptunnel: signalling input ended before the registration reply")
			}
			if c.rejectExpired(ev) {
				continue
			}
			if ev.S2CEv == nil || ev.InReplyTo == nil || *ev.InReplyTo != msgID {
				if ev.C2CEv != nil || ev.Broadcast != nil {
					buffered = append(buffered, ev)
				}
				continue
			}
			c.mu.Lock()
			c.provider = ev.From
			c.mu.Unlock()
			if result := ev.S2CEv.RegisterResult; result != nil {
				if result.ChannelId != ss.WellKnownChIdSIP || result.SubscriberId != ServiceSubscriberID {
					return "", nil, fmt.Errorf("siptunnel: registered as (%q, %q), want the service address (%q, %q) (is the token signed with --sub %s?)",
						result.ChannelId, result.SubscriberId, ss.WellKnownChIdSIP, ServiceSubscriberID, ServiceUserID)
				}
				return result.SubscriberId, buffered, nil
			}
			if e := ev.S2CEv.Err; e != nil {
				return "", nil, fmt.Errorf("siptunnel: sip channel registration rejected: %s (error code %d)", e.ErrorMsg, e.ErrorCode)
			}
		}
	}
}

// handleInbound routes one inbound signalling event. A non-nil error means
// the connection itself is unusable and Run must end.
func (c *Client) handleInbound(ev *ss.SignallingEvent) error {
	if ev == nil {
		return nil
	}
	if c.rejectExpired(ev) {
		return nil
	}
	if ev.Broadcast != nil && ev.Broadcast.ARP != nil {
		c.handleARP(ev)
		return nil
	}
	if ev.S2CEv != nil && ev.S2CEv.Err != nil && ev.InReplyTo != nil {
		code := ev.S2CEv.Err.ErrorCode
		if code != ss.ErrorCodeSubscriberNotFound && code != ss.ErrorCodeChannelNotFound {
			return nil
		}
		if strings.HasPrefix(string(*ev.InReplyTo), keepAliveMsgIDPrefix) {
			return fmt.Errorf("siptunnel: sip channel membership lost: %s (error code %d)", ev.S2CEv.Err.ErrorMsg, code)
		}
		// The relay could not resolve a delivery this client addressed: it
		// is gone (its registration expired or was replaced).
		if id, ok := c.takePending(*ev.InReplyTo); ok {
			c.logger.Info("siptunnel: dropping an unresolvable delivery", "delivery_id", id, "error_code", code)
			c.dropDelivery(id, "")
		}
		return nil
	}
	c2c := ev.C2CEv
	if c2c == nil || c2c.ChannelId != ss.WellKnownChIdSIP || c2c.ToSubscriber != c.registeredID() {
		return nil
	}
	if c2c.Ping != nil {
		// A signalling-layer c2c ping: browsers use it to tell whether the
		// service is registered and responsive, so it is answered from the
		// service address alone, without any delivery.
		c.replyPing(c2c.FromSubscriber, c2c.Ping)
		return nil
	}
	if c2c.Opaque == "" {
		return nil
	}
	// WebSocket ingress stamps the original subject into FromUserId. Router
	// forwarding preserves it while replacing the outer per-hop L2 source.
	// A direct-L2 packet must additionally come from that same outer user.
	userID := c2c.FromUserId
	c.mu.Lock()
	provider := c.provider
	c.mu.Unlock()
	if userID == "" || c2c.FromSubscriber == "" ||
		((provider.IsZero() || ev.From != provider) &&
			(ev.From.UserId != userID || ev.From.UserSessionId == "")) {
		return nil
	}
	var env Envelope
	if err := json.Unmarshal([]byte(c2c.Opaque), &env); err != nil {
		c.logger.Warn("siptunnel: dropping an undecodable opaque payload", "user_id", userID, "err", err)
		return nil
	}
	c.handleEnvelope(userID, ev.From, c2c.FromSubscriber, &env)
	return nil
}

// rejectExpired is the tunnel endpoint's L3 TTL gate. The enclosing WebSocket
// transport deliberately does not consume TTL as well.
func (c *Client) rejectExpired(ev *ss.SignallingEvent) bool {
	if ev == nil || ev.TTL != 0 {
		return false
	}
	if report := ss.NewICMPTimeExceeded(ev, ev.To); report != nil {
		c.enqueue(report)
	}
	return true
}

// handleARP answers an ARP request for this client's own layer-3 address —
// and only for it. The transport stamps this connection's layer-2 address
// into the reply.
func (c *Client) handleARP(ev *ss.SignallingEvent) {
	arp := ev.Broadcast.ARP
	if arp.Operation != ss.ARPOperationRequest || arp.ChannelId != ss.WellKnownChIdSIP || arp.SubscriberId != c.registeredID() {
		return
	}
	inReplyTo := ev.MsgId
	c.enqueue(&ss.SignallingEvent{
		To:        ev.From,
		MsgId:     ss.MsgId(c.newID()),
		InReplyTo: &inReplyTo,
		Broadcast: &ss.BroadcastEv{ARP: &ss.ARPEv{
			Operation:          ss.ARPOperationReply,
			ChannelId:          arp.SenderChannelId,
			SubscriberId:       arp.SenderSubscriberId,
			SenderChannelId:    arp.ChannelId,
			SenderSubscriberId: arp.SubscriberId,
		}},
	})
}

// registeredID is the layer-3 address the relay stamped on this client's
// registration.
func (c *Client) registeredID() ss.SubscriberId {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.self
}

// replyPing answers one signalling-layer c2c ping addressed to the service.
func (c *Client) replyPing(to ss.SubscriberId, ping *ss.PingPongMsg) {
	if to == "" || ping == nil {
		return
	}
	c.enqueue(&ss.SignallingEvent{
		MsgId: ss.MsgId(c.newID()),
		C2CEv: &ss.ClientToClientEv{
			ChannelId:      ss.WellKnownChIdSIP,
			FromSubscriber: c.registeredID(),
			ToSubscriber:   to,
			Pong: &ss.PingPongMsg{
				PingId:            ping.PingId,
				AckSequenceNumber: ping.SequenceNumber + 1,
			},
		},
	})
}

func (c *Client) handleEnvelope(userID ss.UserId, addr ss.EPAddr, subscriber ss.SubscriberId, env *Envelope) {
	id := env.DeliveryID
	if !validDeliveryID(id) {
		return
	}
	c.mu.Lock()
	if d, ok := c.deliveries[id]; ok && d.userID != userID {
		c.mu.Unlock()
		c.logger.Warn("siptunnel: dropping an event claiming another user's delivery", "user_id", userID, "delivery_id", id)
		return
	}
	c.mu.Unlock()

	messages := 0
	if env.SIPCall != nil {
		messages++
	}
	if env.SIPMessage != nil {
		messages++
	}
	switch {
	case env.Hello != nil:
		c.upsertDelivery(id, userID, addr, subscriber)
		if replaces := env.Hello.Replaces; replaces != "" && replaces != id {
			c.dropDelivery(replaces, userID)
		}
		c.sendTo(id, userID, Envelope{DeliveryID: id, HelloAck: true})
	case env.Bye:
		c.dropDelivery(id, userID)
	case env.Pong != nil:
		c.markPong(id, userID, env.Pong)
	case messages == 1:
		c.upsertDelivery(id, userID, addr, subscriber)
		c.currentHandler().HandleSIP(userID, id, env.SIPCall, env.SIPMessage)
	case env.Credentials != nil:
		c.upsertDelivery(id, userID, addr, subscriber)
		c.dispatchCredentials(userID, id, env.Credentials)
	}
}

func validDeliveryID(id string) bool {
	return id != "" && len(id) <= maxDeliveryIDBytes && utf8.ValidString(id) && !strings.ContainsAny(id, "\r\n\x00")
}

func (c *Client) upsertDelivery(id string, userID ss.UserId, addr ss.EPAddr, subscriber ss.SubscriberId) {
	now := c.now()
	c.mu.Lock()
	defer c.mu.Unlock()
	d, ok := c.deliveries[id]
	if !ok {
		d = &delivery{id: id, userID: userID}
		c.deliveries[id] = d
		if c.byUser[userID] == nil {
			c.byUser[userID] = make(map[string]struct{})
		}
		c.byUser[userID][id] = struct{}{}
		c.logger.Info("siptunnel: delivery registered", "user_id", userID, "delivery_id", id, "subscriber", subscriber)
	}
	d.addr = addr
	d.subscriber = subscriber
	d.lastPong = now
	d.pingPending = false
}

func (c *Client) markPong(id string, userID ss.UserId, pong *PingPong) {
	c.mu.Lock()
	defer c.mu.Unlock()
	d := c.deliveries[id]
	if d == nil || d.userID != userID || !d.pingPending || pong.PingId != d.pingID || pong.AckSequenceNumber != d.pingSeq+1 {
		return
	}
	d.pingPending = false
	d.lastPong = c.now()
}

// dropDelivery removes one delivery and tells the service. A non-empty owner
// limits the removal to that user's delivery.
func (c *Client) dropDelivery(id string, owner ss.UserId) {
	c.mu.Lock()
	d, ok := c.deliveries[id]
	if !ok || (owner != "" && d.userID != owner) {
		c.mu.Unlock()
		return
	}
	c.forgetLocked(d)
	c.mu.Unlock()
	c.logger.Info("siptunnel: delivery ended", "user_id", d.userID, "delivery_id", id)
	c.currentHandler().SIPDisconnected(id)
}

func (c *Client) forgetLocked(d *delivery) {
	delete(c.deliveries, d.id)
	if set := c.byUser[d.userID]; set != nil {
		delete(set, d.id)
		if len(set) == 0 {
			delete(c.byUser, d.userID)
		}
	}
}

// DropDeliveries ends every delivery, e.g. when the signalling connection
// stayed lost past the liveness deadline.
func (c *Client) DropDeliveries() {
	c.mu.Lock()
	ended := make([]*delivery, 0, len(c.deliveries))
	for _, d := range c.deliveries {
		ended = append(ended, d)
	}
	for _, d := range ended {
		c.forgetLocked(d)
	}
	c.mu.Unlock()
	handler := c.currentHandler()
	for _, d := range ended {
		c.logger.Info("siptunnel: delivery ended", "user_id", d.userID, "delivery_id", d.id)
		handler.SIPDisconnected(d.id)
	}
}

func (c *Client) pruneStale() {
	now := c.now()
	c.mu.Lock()
	var stale []*delivery
	for _, d := range c.deliveries {
		if now.Sub(d.lastPong) > c.cfg.PongTimeout {
			stale = append(stale, d)
		}
	}
	for _, d := range stale {
		c.forgetLocked(d)
	}
	c.mu.Unlock()
	handler := c.currentHandler()
	for _, d := range stale {
		c.logger.Info("siptunnel: delivery ended after a silent disconnect", "user_id", d.userID, "delivery_id", d.id)
		handler.SIPDisconnected(d.id)
	}
}

// pingDeliveries sends one liveness probe to every idle delivery and ends
// those whose pong is overdue.
func (c *Client) pingDeliveries() {
	now := c.now()
	type probe struct {
		id string
		ev *ss.SignallingEvent
	}
	var probes []probe
	var overdue []*delivery
	c.mu.Lock()
	for _, d := range c.deliveries {
		if d.pingPending {
			if now.Sub(d.pingSentAt) > c.cfg.PongTimeout {
				overdue = append(overdue, d)
			}
			continue
		}
		d.pingSeq++
		d.pingID = c.newID()
		d.pingSentAt = now
		d.pingPending = true
		probes = append(probes, probe{id: d.id, ev: c.eventLocked(d, Envelope{
			DeliveryID: d.id,
			Ping:       &PingPong{PingId: d.pingID, SequenceNumber: d.pingSeq},
		})})
	}
	for _, d := range overdue {
		c.forgetLocked(d)
	}
	c.mu.Unlock()
	handler := c.currentHandler()
	for _, d := range overdue {
		c.logger.Info("siptunnel: delivery timed out", "user_id", d.userID, "delivery_id", d.id)
		handler.SIPDisconnected(d.id)
	}
	for _, p := range probes {
		if !c.enqueue(p.ev) {
			c.dropDelivery(p.id, "")
		}
	}
}

// eventLocked builds the c2c event carrying env to d. c.mu must be held.
func (c *Client) eventLocked(d *delivery, env Envelope) *ss.SignallingEvent {
	data, err := json.Marshal(env)
	if err != nil {
		// Envelope holds only JSON-marshalable values.
		data = []byte(`{"deliveryId":""}`)
	}
	ev := &ss.SignallingEvent{
		MsgId: ss.MsgId(c.newID()),
		C2CEv: &ss.ClientToClientEv{
			ChannelId:      ss.WellKnownChIdSIP,
			FromSubscriber: c.self,
			ToSubscriber:   d.subscriber,
			Opaque:         string(data),
		},
	}
	c.rememberPendingLocked(ev.MsgId, d.id)
	return ev
}

func (c *Client) rememberPendingLocked(msgID ss.MsgId, deliveryID string) {
	c.pending[msgID] = deliveryID
	c.pendingOrder = append(c.pendingOrder, msgID)
	if len(c.pendingOrder) > maxPendingRelayIDs {
		oldest := c.pendingOrder[0]
		c.pendingOrder = c.pendingOrder[1:]
		delete(c.pending, oldest)
	}
}

func (c *Client) takePending(msgID ss.MsgId) (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	id, ok := c.pending[msgID]
	if ok {
		delete(c.pending, msgID)
	}
	return id, ok
}

// enqueue queues one outbound event without blocking. A false result means
// the queue is full: the caller drops the delivery rather than stall the
// others.
func (c *Client) enqueue(ev *ss.SignallingEvent) bool {
	if ev == nil {
		return false
	}
	select {
	case c.out <- ev:
		return true
	default:
		return false
	}
}

// sendTo queues one envelope for an exact delivery.
func (c *Client) sendTo(id string, userID ss.UserId, env Envelope) {
	c.mu.Lock()
	d, ok := c.deliveries[id]
	if !ok || d.userID != userID {
		c.mu.Unlock()
		return
	}
	ev := c.eventLocked(d, env)
	queued := c.enqueue(ev)
	c.mu.Unlock()
	if !queued {
		c.dropDelivery(id, userID)
	}
}

func (c *Client) dispatchCredentials(userID ss.UserId, deliveryID string, request *CredentialRequest) {
	select {
	case c.slots <- struct{}{}:
	default:
		c.sendTo(deliveryID, userID, Envelope{DeliveryID: deliveryID, CredentialsResult: &CredentialResponse{
			RequestID: request.RequestID, Status: 503, Err: "SIP service busy",
		}})
		return
	}
	go func() {
		defer func() { <-c.slots }()
		response := c.currentHandler().HandleCredentials(userID, request)
		if response == nil {
			response = &CredentialResponse{Status: 500, Err: "SIP service error"}
		}
		response.RequestID = request.RequestID
		c.sendTo(deliveryID, userID, Envelope{DeliveryID: deliveryID, CredentialsResult: response})
	}()
}

// FanoutSIP queues an independent copy of the event on every delivery of
// userID and returns the deliveries that accepted it. A delivery whose queue
// is full is dropped.
func (c *Client) FanoutSIP(ctx context.Context, userID ss.UserId, call *SIPCallEvent, message *SIPMessageEvent) ([]string, error) {
	if (call == nil) == (message == nil) {
		return nil, errPayload
	}
	c.mu.Lock()
	ids := make([]string, 0, len(c.byUser[userID]))
	for id := range c.byUser[userID] {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	accepted := make([]string, 0, len(ids))
	var dropped []string
	for _, id := range ids {
		d := c.deliveries[id]
		if c.enqueue(c.eventLocked(d, Envelope{DeliveryID: id, SIPCall: call.Clone(), SIPMessage: message.Clone()})) {
			accepted = append(accepted, id)
		} else {
			dropped = append(dropped, id)
		}
	}
	c.mu.Unlock()
	for _, id := range dropped {
		c.dropDelivery(id, userID)
	}
	return accepted, ctx.Err()
}

// SendSIP queues an independent copy of the event on the exact delivery. It
// reports false when the delivery is unknown or could not be queued.
func (c *Client) SendSIP(ctx context.Context, deliveryID string, call *SIPCallEvent, message *SIPMessageEvent) (bool, error) {
	if (call == nil) == (message == nil) {
		return false, errPayload
	}
	c.mu.Lock()
	d, ok := c.deliveries[deliveryID]
	if !ok {
		c.mu.Unlock()
		return false, ctx.Err()
	}
	userID := d.userID
	queued := c.enqueue(c.eventLocked(d, Envelope{DeliveryID: deliveryID, SIPCall: call.Clone(), SIPMessage: message.Clone()}))
	c.mu.Unlock()
	if !queued {
		c.dropDelivery(deliveryID, userID)
	}
	return queued, ctx.Err()
}
