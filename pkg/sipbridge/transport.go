package sipbridge

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"

	"personal-site/pkg/models/ss"
	"personal-site/pkg/rtc"
)

const (
	DefaultKeepAliveInterval = 5 * time.Second
	DefaultReplyTimeout      = 5 * time.Second
	DefaultCallTimeout       = 15 * time.Second
)

var (
	ErrNotConnected = errors.New("sip-bot bridge is not connected")
	ErrQueueFull    = errors.New("sip-bot bridge queue is full")
	ErrDisconnected = errors.New("sip-bot bridge disconnected")
)

// Config configures one authenticated machine endpoint. PeerUserID and
// PeerSubscriberID are both mandatory: channel, outer user, and layer-3 source
// are checked independently.
type Config struct {
	URL   string
	Token string

	ChannelID         ss.ChannelId
	SelfID            ss.SubscriberId
	PeerUserID        ss.UserId
	PeerSubscriberID  ss.SubscriberId
	Transport         rtc.SignallingTransport // tests; nil selects WebSocket
	Logger            *slog.Logger
	KeepAliveInterval time.Duration
	ReplyTimeout      time.Duration
	// OnReady runs after each successful registration, before normal traffic.
	// It must return quickly; use it to schedule subscription restoration.
	OnReady func()
}

// Message is one authenticated, decoded peer payload.
type Message struct {
	FromUserID     ss.UserId
	FromSubscriber ss.SubscriberId
	Envelope       Envelope
}

// Handler is called on the signalling read loop and must return quickly.
type Handler func(context.Context, Message)

// Conn is one machine endpoint. It does not implement SIP or browser delivery;
// it only registers, answers ARP, keeps membership alive, and relays protocol
// envelopes to one configured machine peer.
type Conn struct {
	cfg    Config
	logger *slog.Logger

	mu       sync.Mutex
	self     ss.SubscriberId
	provider ss.EPAddr
	out      chan<- *ss.SignallingEvent
	newID    func() string
}

func NewConn(cfg Config) *Conn {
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
	return &Conn{cfg: cfg, logger: logger, newID: uuid.NewString}
}

// Run serves one connection attempt. The caller may call Run again to reconnect.
func (c *Conn) Run(ctx context.Context, handler Handler) error {
	if handler == nil {
		return errors.New("sip-bot bridge requires a handler")
	}
	if c.cfg.ChannelID == "" || c.cfg.SelfID == "" || c.cfg.PeerUserID == "" || c.cfg.PeerSubscriberID == "" {
		return errors.New("sip-bot bridge requires channel, self, and both peer identities")
	}
	transport := c.cfg.Transport
	if transport == nil {
		if c.cfg.URL == "" {
			return errors.New("sip-bot bridge URL is empty")
		}
		transport = &rtc.WebSocketSignallingTransport{
			URL: c.cfg.URL, Header: http.Header{"Authorization": []string{"Bearer " + c.cfg.Token}},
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
	c.setRun(self, toSS)
	defer c.setRun("", nil)
	c.logger.Info("sip-bot bridge registered", "channelId", c.cfg.ChannelID, "subscriberId", self)
	keepAlivePrefix := "sip-bot-keepalive:" + c.newID() + ":"
	for _, ev := range buffered {
		if err := c.handleInbound(runCtx, ev, handler, self, keepAlivePrefix); err != nil {
			return err
		}
	}
	if c.cfg.OnReady != nil {
		go c.cfg.OnReady()
	}

	keepAlive := time.NewTicker(c.cfg.KeepAliveInterval)
	defer keepAlive.Stop()
	for {
		select {
		case <-runCtx.Done():
			return runCtx.Err()
		case err := <-transportDone:
			return bridgeConnectionError(err)
		case ev, ok := <-fromSS:
			if !ok {
				select {
				case err := <-transportDone:
					return bridgeConnectionError(err)
				default:
					return ErrDisconnected
				}
			}
			if err := c.handleInbound(runCtx, ev, handler, self, keepAlivePrefix); err != nil {
				return err
			}
		case <-keepAlive.C:
			msgID := ss.MsgId(keepAlivePrefix + c.newID())
			select {
			case toSS <- &ss.SignallingEvent{MsgId: msgID, C2SEv: &ss.ClientToSSEv{ChannelKeepAlive: &ss.ClientToSSChannelKeepAlive{
				ChannelId: c.cfg.ChannelID, SubscriberId: self,
			}}}:
			case <-runCtx.Done():
				return runCtx.Err()
			}
		}
	}
}

func bridgeConnectionError(err error) error {
	if err == nil {
		return ErrDisconnected
	}
	return fmt.Errorf("sip-bot bridge signalling ended: %w", err)
}

func (c *Conn) register(ctx context.Context, toSS chan<- *ss.SignallingEvent, fromSS <-chan *ss.SignallingEvent) (ss.SubscriberId, []*ss.SignallingEvent, error) {
	msgID := ss.MsgId(c.newID())
	visible := false
	select {
	case toSS <- &ss.SignallingEvent{MsgId: msgID, C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
		SubscriberId: c.cfg.SelfID, ChannelId: c.cfg.ChannelID, Visible: &visible,
	}}}:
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
			return "", nil, fmt.Errorf("sip-bot bridge registration timed out after %s", c.cfg.ReplyTimeout)
		case ev, ok := <-fromSS:
			if !ok {
				return "", nil, errors.New("sip-bot bridge input ended before registration")
			}
			if ev.TTL == 0 {
				if report := ss.NewICMPTimeExceeded(ev, ev.To); report != nil {
					select {
					case toSS <- report:
					case <-ctx.Done():
						return "", nil, ctx.Err()
					}
				}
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
				if result.ChannelId != c.cfg.ChannelID || result.SubscriberId != c.cfg.SelfID {
					return "", nil, fmt.Errorf("sip-bot bridge registered as (%q,%q), want (%q,%q); check the token subject",
						result.ChannelId, result.SubscriberId, c.cfg.ChannelID, c.cfg.SelfID)
				}
				return result.SubscriberId, buffered, nil
			}
			if failure := ev.S2CEv.Err; failure != nil {
				return "", nil, fmt.Errorf("sip-bot bridge registration rejected: %s (error code %d)", failure.ErrorMsg, failure.ErrorCode)
			}
		}
	}
}

func (c *Conn) handleInbound(ctx context.Context, ev *ss.SignallingEvent, handler Handler, self ss.SubscriberId, keepAlivePrefix string) error {
	if ev == nil {
		return nil
	}
	if ev.TTL == 0 {
		if report := ss.NewICMPTimeExceeded(ev, ev.To); report != nil {
			return c.write(ctx, report)
		}
		return nil
	}
	if ev.Broadcast != nil && ev.Broadcast.ARP != nil {
		arp := ev.Broadcast.ARP
		if arp.Operation != ss.ARPOperationRequest || arp.ChannelId != c.cfg.ChannelID || arp.SubscriberId != self {
			return nil
		}
		inReplyTo := ev.MsgId
		return c.write(ctx, &ss.SignallingEvent{To: ev.From, MsgId: ss.MsgId(c.newID()), InReplyTo: &inReplyTo,
			Broadcast: &ss.BroadcastEv{ARP: &ss.ARPEv{Operation: ss.ARPOperationReply,
				ChannelId: arp.SenderChannelId, SubscriberId: arp.SenderSubscriberId,
				SenderChannelId: arp.ChannelId, SenderSubscriberId: arp.SubscriberId}}})
	}
	if ev.S2CEv != nil && ev.S2CEv.Err != nil && ev.InReplyTo != nil {
		code := ev.S2CEv.Err.ErrorCode
		if (code == ss.ErrorCodeSubscriberNotFound || code == ss.ErrorCodeChannelNotFound) &&
			strings.HasPrefix(string(*ev.InReplyTo), keepAlivePrefix) {
			return fmt.Errorf("sip-bot bridge membership lost: %s (error code %d)", ev.S2CEv.Err.ErrorMsg, code)
		}
	}
	c2c := ev.C2CEv
	c.mu.Lock()
	provider := c.provider
	c.mu.Unlock()
	if c2c == nil || c2c.ChannelId != c.cfg.ChannelID || c2c.ToSubscriber != self ||
		c2c.FromSubscriber != c.cfg.PeerSubscriberID || c2c.FromUserId != c.cfg.PeerUserID ||
		((provider.IsZero() || ev.From != provider) && (ev.From.UserId != c.cfg.PeerUserID || ev.From.UserSessionId == "")) {
		return nil
	}
	if c2c.Ping != nil {
		return c.replyPing(ctx, self, c2c)
	}
	if c2c.Opaque == "" {
		return nil
	}
	envelope, err := Decode(c2c.Opaque)
	if err != nil {
		c.logger.Warn("sip-bot bridge dropped an invalid envelope", "err", err)
		return nil
	}
	handler(ctx, Message{FromUserID: c2c.FromUserId, FromSubscriber: c2c.FromSubscriber, Envelope: envelope})
	return nil
}

func (c *Conn) replyPing(ctx context.Context, self ss.SubscriberId, c2c *ss.ClientToClientEv) error {
	return c.write(ctx, &ss.SignallingEvent{MsgId: ss.MsgId(c.newID()), C2CEv: &ss.ClientToClientEv{
		ChannelId: c.cfg.ChannelID, FromSubscriber: self, ToSubscriber: c2c.FromSubscriber,
		Pong: &ss.PingPongMsg{PingId: c2c.Ping.PingId, AckSequenceNumber: c2c.Ping.SequenceNumber + 1},
	}})
}

func (c *Conn) write(ctx context.Context, ev *ss.SignallingEvent) error {
	c.mu.Lock()
	out := c.out
	c.mu.Unlock()
	if out == nil {
		return ErrNotConnected
	}
	select {
	case out <- ev:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	default:
		return ErrQueueFull
	}
}

// Send transmits one envelope to the configured machine peer.
func (c *Conn) Send(ctx context.Context, envelope Envelope) error {
	payload, err := Encode(envelope)
	if err != nil {
		return err
	}
	c.mu.Lock()
	self := c.self
	c.mu.Unlock()
	if self == "" {
		return ErrNotConnected
	}
	return c.write(ctx, &ss.SignallingEvent{MsgId: ss.MsgId(c.newID()), C2CEv: &ss.ClientToClientEv{
		ChannelId: c.cfg.ChannelID, FromSubscriber: self, ToSubscriber: c.cfg.PeerSubscriberID, Opaque: payload,
	}})
}

func (c *Conn) setRun(self ss.SubscriberId, out chan<- *ss.SignallingEvent) {
	c.mu.Lock()
	c.self = self
	c.out = out
	c.mu.Unlock()
}
