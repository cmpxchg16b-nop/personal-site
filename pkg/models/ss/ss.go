// Package ss models the signalling server (SS) that lets the site's
// visitors discover each other and broker WebRTC session establishment.
// The wire types mirror the message prototype defined for the browser
// client in web/site/src/api/ss/types.ts and stay field-compatible with
// it (JSON keys included); RTC payloads (session descriptions and ICE
// candidates) reuse the types of github.com/pion/webrtc/v4.
//
// SignallingServiceProvider is the contract between the transport layer
// (HTTP/WebSocket handlers, which parse and serialize the wire format)
// and a signalling server implementation: a provider consumes parsed
// SignallingEvents from inMsg and emits replies and relayed events on
// outMsg. It handles messages, and messages only — a SignallingEvent IS
// a message, already parsed in memory.
//
// SimpleOnMemorySSProvider is an in-memory implementation that follows
// the CSP pattern: the single Run goroutine owns all state, so the data
// path needs no mutexes at all.
package ss

import (
	"context"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/pion/webrtc/v4"
)

// Opaque identifier types. Implementations must treat values of these
// types opaquely and must not guess or assume their formation.
type (
	// UserId globally and uniquely identifies a user.
	UserId string

	// UserSessionId globally and uniquely identifies a user session; a
	// user can have multiple sessions to the signalling server.
	UserSessionId string

	// ServiceId identifies an entity that is neither a user nor has a
	// "session" to the signalling server.
	ServiceId string

	// LinkId globally and uniquely identifies one L1 attachment. It is part
	// of every user and service EPAddr; equal user/session ids on two raw
	// connections therefore still have different complete L2 addresses.
	LinkId string

	// SubscriberId is local to a channel of a signalling server and
	// uniquely identifies an entity in that channel.
	SubscriberId string

	// ChannelId globally and uniquely identifies a channel.
	ChannelId string

	// MsgId uniquely identifies a message globally and correlates a
	// request with its reply.
	MsgId string
)

const (
	// DefaultTTL is the hop limit of a locally originated signalling event.
	// Every router forwarding hop decrements it exactly once.
	DefaultTTL uint8 = 64

	// WellKnownSvcIdFlood is the reserved service id of the layer-2 flood
	// address. It is not a routable service and cannot be learned in a CAM.
	WellKnownSvcIdFlood  ServiceId = "ff:ff:ff:ff:ff:ff"
	WellKnownLinkIdFlood LinkId    = "ff:ff:ff:ff:ff:ff"

	// WellKnownSvcId_MAIN_SS is the well-known service id of the main
	// signalling server. Only the SimpleOnMemorySSProvider constructor may
	// use it to select the provider's default address.
	WellKnownSvcId_MAIN_SS ServiceId = "253dc952-a55b-4d01-a885-c5e240e95fdb"

	// WellKnownChIdMain is the well-known channel id of the main channel;
	// a SS implementation should at least implement the main channel.
	WellKnownChIdMain ChannelId = "f887f5b0-7b78-4ceb-a051-f42879f9d98e"

	// WellKnownChIdSIP is the well-known channel id of the invisible sip
	// channel: the identity namespace through which browsers and the
	// independently deployed sip subcommand exchange opaque c2c payloads
	// (docs/user-sip-tunnel-design.md). The id was generated once and is
	// permanent.
	WellKnownChIdSIP ChannelId = "9d9c3749-01bb-4028-aaf7-f3497c5b112d"

	// WellKnownChIdSIPBot is the well-known channel id of the invisible
	// sip-bot identity channel: the separate identity namespace through which
	// the chat adapter and user-sip exchange opaque c2c control payloads. The
	// id was generated once and is permanent.
	WellKnownChIdSIPBot ChannelId = "1485d26b-f122-481e-ad62-2dd30c71764b"

	// WellKnownChIdCollaboration is the well-known channel id of the invisible
	// collaboration identity channel: the identity namespace through which
	// endpoints and the collaboration controller exchange opaque c2c payloads.
	// The id was generated once and is permanent.
	WellKnownChIdCollaboration ChannelId = "4df9c076-bff9-436a-ace6-fecf701caaed"
)

// IdentitySubscriberID returns a session's layer-3 subscriber id in an
// identity namespace: the session's email when its token carries one,
// otherwise its subject id. The transport derives it from the authenticated
// session and stamps it onto the session's registrations and c2c sources
// there; clients never choose it.
func IdentitySubscriberID(email, subjectID string) SubscriberId {
	if value := strings.ToLower(strings.TrimSpace(email)); value != "" {
		return SubscriberId(value)
	}
	return SubscriberId(strings.TrimSpace(subjectID))
}

// IsIdentityChannel reports whether id names a channel whose subscriber ids
// are authenticated identities. In such a channel a subscriber id is bound
// to one user and may be held by several of that user's sessions; the
// transport stamps the source addresses. Layer-3 to layer-2 resolution is
// still ARP: registration addresses are registration state, never a
// substitute for it.
func IsIdentityChannel(id ChannelId) bool {
	return id == WellKnownChIdSIP || id == WellKnownChIdSIPBot || id == WellKnownChIdCollaboration
}

// EPAddr is a packed address struct. When the message is constructed in
// the browser, the client can leave UserId/UserSessionId empty and the
// HTTP/WS server handler populates them from cookie, header, or JWT.
type EPAddr struct {
	UserId        UserId        `json:"userId,omitempty"`
	UserSessionId UserSessionId `json:"userSessionId,omitempty"`

	// ServiceId is set when the client is talking to a service.
	ServiceId ServiceId `json:"serviceId,omitempty"`
	LinkId    LinkId    `json:"linkId,omitempty"`
}

// NewLinkId returns a globally unique opaque link identifier for an adapter
// that was not given one explicitly.
func NewLinkId() LinkId { return LinkId(uuid.NewString()) }

// FloodEPAddr returns the reserved layer-2 flood destination. The zero EPAddr
// is the unknown address; neither is a valid unicast source or CAM entry.
func FloodEPAddr() EPAddr {
	return EPAddr{ServiceId: WellKnownSvcIdFlood, LinkId: WellKnownLinkIdFlood}
}

// IsZero reports whether a is the unknown layer-2 address.
func (a EPAddr) IsZero() bool { return a == (EPAddr{}) }

// IsFlood reports whether a is the reserved layer-2 flood address.
func (a EPAddr) IsFlood() bool { return a == FloodEPAddr() }

// IsUnicast reports whether a is exactly one complete user/session/link
// endpoint or one service/link endpoint. Mixed, partial, zero and flood addresses are not
// unicast and must not be learned or looked up as one.
func (a EPAddr) IsUnicast() bool {
	if a.IsZero() || a.IsFlood() {
		return false
	}
	userEndpoint := a.UserId != "" && a.UserSessionId != "" && a.LinkId != "" && a.ServiceId == ""
	serviceEndpoint := a.UserId == "" && a.UserSessionId == "" && a.ServiceId != "" && a.LinkId != ""
	return userEndpoint || serviceEndpoint
}

// ClientToSSRegEv registers a client with the server.
//
// A subscriber id is bound to zero or one (user id, user session id,
// channel id) tuple: re-registration of a live id by the same tuple is
// allowed and acts as a refresh — it renews lastActive and may update
// the username and public visibility; registration of an id bound to another tuple is
// rejected with ErrorCodeSubscriberIdIsRegistered.
type ClientToSSRegEv struct {
	// SubscriberId may be empty: the SS then assigns one sequentially
	// from the automatic assignment range 1000-1999 and echoes it in the
	// registerResult reply. An empty id always creates a fresh subscriber,
	// even from an already-registered tuple. Clients picking their own
	// subscriber ids are recommended to preserve that range for
	// automatic registration.
	SubscriberId SubscriberId `json:"subscriberId"`
	ChannelId    ChannelId    `json:"channelId"`

	// Visible controls whether the subscriber appears in public channel-member
	// listings. Nil selects the backwards-compatible default, true. An invisible
	// subscriber remains directly addressable for profile queries and c2c relay.
	Visible *bool `json:"visible,omitempty"`

	// Username is descriptive: lowercase, no-space, valid DNS label, for
	// displaying the subscriber in the UI. The WebSocket endpoint
	// overrides it with the caller's session username (the JWT's username
	// claim) before the event reaches the provider, so clients send it
	// empty; the value only matters to SS providers reached through other
	// transports.
	Username string `json:"username"`
}

// ClientToSSChannelKeepAlive renews the subscriber's membership of a
// channel — its lastActive — and is sent periodically once registered.
// The SS answers nothing on success; an err reply
// (ErrorCodeChannelNotFound, or ErrorCodeSubscriberNotFound when the
// registration has expired or is bound to another (user id, user
// session id) tuple) means the membership is gone and the client should
// re-register.
type ClientToSSChannelKeepAlive struct {
	ChannelId    ChannelId    `json:"channelId"`
	SubscriberId SubscriberId `json:"subscriberId"`
}

// ClientToSSUserProfileQuery queries the user profile of another
// subscriber.
type ClientToSSUserProfileQuery struct {
	SubscriberId SubscriberId `json:"subscriberId"`
	ChannelId    ChannelId    `json:"channelId"`
}

// ClientToSSChannelProfileQuery queries the profile of a channel. The SS
// answers with a s2c channelProfile.
type ClientToSSChannelProfileQuery struct {
	ChannelId ChannelId `json:"channelId"`
}

// ClientToSSListChannelMembers lists the members of a channel. The SS
// answers with one or more s2c channelMbsListResult messages, all
// inReplyTo the request.
type ClientToSSListChannelMembers struct {
	ChannelId ChannelId `json:"channelId"`
}

// ClientToSSListChannels lists the channels of the server. It carries no
// fields. The SS answers with one or more s2c channelListResult
// messages, all inReplyTo the request.
type ClientToSSListChannels struct{}

// ClientToSSEv is a client-to-signalling-server event.
type ClientToSSEv struct {
	Register         *ClientToSSRegEv            `json:"register,omitempty"`
	UserProfileQuery *ClientToSSUserProfileQuery `json:"userProfileQuery,omitempty"`

	// ChannelKeepAlive renews the caller's membership of a channel; the
	// SS answers nothing on success, an err otherwise.
	ChannelKeepAlive *ClientToSSChannelKeepAlive `json:"channelKeepAlive,omitempty"`

	// ChannelProfileQuery asks for the profile of a channel; the SS
	// answers with a s2c channelProfile.
	ChannelProfileQuery *ClientToSSChannelProfileQuery `json:"channelProfileQuery,omitempty"`

	// Ping pings the signalling server itself (out of band
	// liveness/keepalive, e.g. from browsers, which cannot send
	// protocol-level WebSocket pings); the SS answers with a s2c pong.
	// No registration is needed first.
	Ping *PingPongMsg `json:"ping,omitempty"`

	// ListChannelMembers asks for the members of a channel.
	ListChannelMembers *ClientToSSListChannelMembers `json:"listChannelMembers,omitempty"`

	// ListChannels asks for the channels of the server.
	ListChannels *ClientToSSListChannels `json:"listChannels,omitempty"`
}

// ErrorCode is the well-defined code of an SSToClientErrEv.
type ErrorCode int

const (
	// ErrorCodeSubscriberIdIsRegistered: the subscriber id has already
	// been registered.
	ErrorCodeSubscriberIdIsRegistered ErrorCode = iota + 1

	// ErrorCodeSubscriberNotFound: the subscriber was not found in the
	// given channel.
	ErrorCodeSubscriberNotFound

	// ErrorCodeChannelNotFound: the channel was not found (or only the
	// main channel is implemented and a different one was specified).
	ErrorCodeChannelNotFound

	// ErrorCodeUsernameTaken: the requested username has already been
	// taken by someone else.
	ErrorCodeUsernameTaken

	// ErrorCodeNoSubscriberIdAvailable: no subscriber id is free in the
	// automatic assignment range 1000-1999 (all are registered).
	ErrorCodeNoSubscriberIdAvailable
)

// SSToClientErrEv carries a well-defined error code plus a descriptive,
// human-readable message.
type SSToClientErrEv struct {
	ErrorCode ErrorCode `json:"errorCode"`
	ErrorMsg  string    `json:"errorMsg"`
}

// SSToClientChannelMbsListResult is one page of a channel members list
// result. Multiple result messages can be sent per one
// listChannelMembers request, all correlated via InReplyTo; the client
// might decide a timeout on its own, or wait until HasMore is false.
type SSToClientChannelMbsListResult struct {
	ChannelId ChannelId `json:"channelId"`

	// Members holds the subscriber ids of (a page of) the members of the
	// channel; use ClientToSSUserProfileQuery to resolve a member's
	// profile.
	Members []SubscriberId `json:"members"`

	// HasMore is true when more result messages follow for the same
	// request.
	HasMore bool `json:"hasMore"`
}

// SSToClientChannelListResult is one page of a channel list result.
// Multiple result messages can be sent per one listChannels request, all
// correlated via InReplyTo; the client might decide a timeout on its
// own, or wait until HasMore is false.
type SSToClientChannelListResult struct {
	// Channels holds (a page of) the channel ids of the server; use
	// ClientToSSChannelProfileQuery to resolve a channel's profile.
	Channels []ChannelId `json:"channels"`

	// HasMore is true when more result messages follow for the same
	// request.
	HasMore bool `json:"hasMore"`
}

// SSToClientEv is a signalling-server-to-client event.
type SSToClientEv struct {
	// Endpoint identifies the authenticated user/session and unique linkId
	// of this connection in the server's initial hello event.
	Endpoint *EPAddr `json:"endpoint,omitempty"`

	// Err is present only when an error occurred.
	Err *SSToClientErrEv `json:"err,omitempty"`

	// RegisterResult carries the reply payload of a successful
	// registration.
	RegisterResult *RegisterResult `json:"registerResult,omitempty"`

	// Profile carries the reply payload of a user profile query.
	Profile *UserProfile `json:"profile,omitempty"`

	// ChannelProfile carries the reply payload of a channel profile
	// query.
	ChannelProfile *ChannelProfile `json:"channelProfile,omitempty"`

	// Pong answers a c2s ping: it keeps the ping id and answers
	// ack = ping's seq + 1.
	Pong *PingPongMsg `json:"pong,omitempty"`

	// ChannelMbsListResult is one page of the answer to a
	// listChannelMembers request.
	ChannelMbsListResult *SSToClientChannelMbsListResult `json:"channelMbsListResult,omitempty"`

	// ChannelListResult is one page of the answer to a listChannels
	// request.
	ChannelListResult *SSToClientChannelListResult `json:"channelListResult,omitempty"`
}

// UserProfile is the profile data the SS holds about a registered
// subscriber.
type UserProfile struct {
	SubscriberId SubscriberId `json:"subscriberId"`
	ChannelId    ChannelId    `json:"channelId"`
	Username     string       `json:"username"`
	Visible      bool         `json:"visible"`
}

// ChannelProfile is the profile data the SS holds about a channel.
type ChannelProfile struct {
	ChannelId   ChannelId `json:"channelId"`
	ChannelName string    `json:"channelName"`
	// Visible controls public discovery; the main channel is fixed to true.
	Visible bool `json:"visible"`
}

// RegisterResult is the SS's answer to a successful registration: the
// channel, subscriber id, and effective public visibility. The subscriber id
// is assigned by the SS when the request left it empty.
type RegisterResult struct {
	ChannelId    ChannelId    `json:"channelId"`
	SubscriberId SubscriberId `json:"subscriberId"`
	// Visible is the effective value confirmed by the SS. Nil identifies a
	// legacy SS that predates visibility; clients treat that as visible=true.
	Visible *bool `json:"visible,omitempty"`
}

// PingPongMsg is a ping or ping-reply message: between two clients
// (relayed by the SS), or between a client and the SS itself (the SS
// answers a c2s ping with a s2c pong).
type PingPongMsg struct {
	// PingId distinguishes multiple simultaneous ping sessions.
	PingId         string `json:"pingId"`
	SequenceNumber uint64 `json:"sequenceNumber"`

	// AckSequenceNumber is sent in a pong message and should be seq + 1.
	AckSequenceNumber uint64 `json:"ackSequenceNumber"`
}

// ARPOperation identifies an address-resolution request or reply.
type ARPOperation string

const (
	ARPOperationRequest ARPOperation = "request"
	ARPOperationReply   ARPOperation = "reply"
)

// ARPEv resolves a layer-3 (ChannelId, SubscriberId) address to a layer-2
// EPAddr. Requests omit EPAddr; replies carry the answering endpoint's address.
type ARPEv struct {
	Operation    ARPOperation `json:"operation"`
	ChannelId    ChannelId    `json:"channelId"`
	SubscriberId SubscriberId `json:"subscriberId"`
	// SenderChannelId/SenderSubscriberId identify the ARP sender's L3
	// address. Switch DAI validates this tuple plus EPAddr and ingress Port
	// against DHCP-snooped bindings. Trusted Provider requests leave them empty.
	SenderChannelId    ChannelId    `json:"senderChannelId,omitempty"`
	SenderSubscriberId SubscriberId `json:"senderSubscriberId,omitempty"`
	EPAddr             *EPAddr      `json:"epAddr,omitempty"`
}

// BroadcastEv is the signalling domain's broadcast payload. The WebSocket
// handler floods requests but never answers ARP itself; only the endpoint
// holding the target layer-3 address may reply.
type BroadcastEv struct {
	ARP *ARPEv `json:"arp,omitempty"`
}

// ClientToClientCallSipResponse is a final response to a call INVITE.
// The supported pairs are 200/OK and 603/Decline.
type ClientToClientCallSipResponse struct {
	Code   int    `json:"code"`
	Phrase string `json:"phrase"`
}

// ClientToClientCallSip is one message of the call's SIP-subset dialog.
// Method is INVITE, CANCEL, BYE, or empty when Response is set. SDP is
// deliberately absent: SessionDesc and RTCICECandidate carry WebRTC
// negotiation on the same WebSocket relay.
type ClientToClientCallSip struct {
	CallId      string                         `json:"callId"`
	Method      string                         `json:"method,omitempty"`
	Response    *ClientToClientCallSipResponse `json:"response,omitempty"`
	XMedia      string                         `json:"X-Media,omitempty"`
	XCallStatus string                         `json:"X-Call-Status,omitempty"`
}

// ClientToClientCallChatControl amends the caller's INVITE history entry.
// It is call signalling, not dcmsg business data, and shares the dialog's
// ordered WebSocket path so the amendment cannot overtake the INVITE.
type ClientToClientCallChatControl struct {
	Subtype         string                 `json:"subtype"`
	TargetMessageId MsgId                  `json:"targetMessageId"`
	Sip             *ClientToClientCallSip `json:"sip,omitempty"`
}

// ClientToClientCallEv is the call-only subset of the application's
// historical DCMsg envelope. Keeping its ids and threading fields preserves
// the dialog and history semantics without using a DataChannel.
type ClientToClientCallEv struct {
	MimeVersion       string                         `json:"mimeVersion"`
	ChannelId         ChannelId                      `json:"channelId"`
	FromSubscriberId  SubscriberId                   `json:"fromSubscriberId"`
	ToSubscriberId    SubscriberId                   `json:"toSubscriberId"`
	CreationTimestamp float64                        `json:"creationTimestamp"`
	MsgId             MsgId                          `json:"msgId"`
	InReplyTo         MsgId                          `json:"inReplyTo,omitempty"`
	MimeType          string                         `json:"mimeType"`
	Plaintext         string                         `json:"plaintext"`
	ChatControl       *ClientToClientCallChatControl `json:"chatControl,omitempty"`
	Sip               *ClientToClientCallSip         `json:"sip,omitempty"`
}

// ClientToClientEv is a client-to-client signalling event; a signalling
// server simply passes it, rewriting only the envelope's To EPAddr to
// the address (ChannelId, ToSubscriber) resolves to.
type ClientToClientEv struct {
	// FromUserId is the authenticated subject of the original sender. The
	// WebSocket ingress stamps it and a router preserves it while replacing the
	// outer From with its own per-hop address. It is authorization metadata,
	// not an additional routing address or a client-supplied proof of ownership.
	FromUserId     UserId       `json:"fromUserId"`
	FromSubscriber SubscriberId `json:"fromSubscriber"`
	ToSubscriber   SubscriberId `json:"toSubscriber"`

	// ChannelId is the prefix of both inner signalling addresses. A
	// subscriber id alone does not determine an endpoint, only
	// (ChannelId, SubscriberId) does. There is deliberately a single
	// channel id, no from/to pair: caller and callee are expected to be
	// registered in the same channel.
	ChannelId ChannelId `json:"channelId"`

	// SessionDesc is a WebRTC/SIP-flavor session description, e.g.
	// {type: "answer", sdp: "..."}. It marshals to the same JSON shape
	// as the browser's RTCSessionDescription.
	SessionDesc *webrtc.SessionDescription `json:"sessionDesc,omitempty"`

	// RTCICECandidate is a trickle ICE candidate. It marshals to the
	// same JSON shape as the browser's RTCIceCandidateInit.
	RTCICECandidate *webrtc.ICECandidateInit `json:"rtcICECandidate,omitempty"`

	// ICERestartRequest asks the polite peer to originate an ICE-restart
	// offer. Automated recovery gives only that peer restart-offer ownership,
	// preventing simultaneous restarts from colliding.
	ICERestartRequest bool `json:"iceRestartRequest,omitempty"`

	// Call is a SIP-subset call dialog or call-status UI amendment.
	Call *ClientToClientCallEv `json:"call,omitempty"`

	// Opaque is a payload the signalling server relays without interpreting
	// it. It is deliberately a plain string, not a structured type: only the
	// communicating endpoints know what it encodes (the user-level SIP
	// tunnel's JSON envelope, docs/user-sip-tunnel-design.md), and the server
	// carries it verbatim.
	Opaque string `json:"opaque,omitempty"`

	// Ping is an out-of-band ping message.
	Ping *PingPongMsg `json:"ping,omitempty"`

	// Pong is an out-of-band ping reply message.
	Pong *PingPongMsg `json:"pong,omitempty"`
}

// ICMPType and code values deliberately reuse their standard ICMP meanings.
const (
	ICMPTypeTimeExceeded          uint8 = 11
	ICMPCodeTTLExceededInTransit  uint8 = 0
	ICMPTimeExceededInTransitText       = "time to live exceeded in transit"
)

// ICMPOriginalHeader is the signalling equivalent of the original IP header
// quoted by an ICMP error. It deliberately excludes application payloads.
type ICMPOriginalHeader struct {
	MsgId MsgId  `json:"msgId"`
	From  EPAddr `json:"from"`
	To    EPAddr `json:"to"`
	TTL   uint8  `json:"ttl"`
}

// ICMPErrorEv is one network-layer error. This version defines only Time
// Exceeded in transit.
type ICMPErrorEv struct {
	Type     uint8              `json:"type"`
	Code     uint8              `json:"code"`
	Message  string             `json:"message"`
	Original ICMPOriginalHeader `json:"original"`
}

// ICMPEv is the top-level ICMP payload slot.
type ICMPEv struct {
	Error *ICMPErrorEv `json:"error,omitempty"`
}

// NewICMPTimeExceeded builds the asynchronous error for an expired packet.
// The destination is the observed immediate layer-2 source, not a fresh ARP
// resolution. As in IP, errors never answer other ICMP events or L2 floods and
// cannot be sent to a zero, flood, or malformed source. Original.MsgId is the
// correlation key; outer InReplyTo is intentionally absent so RPC waiters do
// not consume a network error as their business reply.
func NewICMPTimeExceeded(ev *SignallingEvent, from EPAddr) *SignallingEvent {
	if ev == nil || ev.TTL != 0 || ev.ICMP != nil || ev.To.IsFlood() || !ev.From.IsUnicast() {
		return nil
	}
	return &SignallingEvent{
		From:  from,
		To:    ev.From,
		TTL:   DefaultTTL,
		MsgId: newMsgId(),
		ICMP: &ICMPEv{Error: &ICMPErrorEv{
			Type:    ICMPTypeTimeExceeded,
			Code:    ICMPCodeTTLExceededInTransit,
			Message: ICMPTimeExceededInTransitText,
			Original: ICMPOriginalHeader{
				MsgId: ev.MsgId, From: ev.From, To: ev.To, TTL: ev.TTL,
			},
		}},
	}
}

// SignallingEvent is the single envelope type every SS message takes.
type SignallingEvent struct {
	From EPAddr `json:"from"`
	To   EPAddr `json:"to"`
	TTL  uint8  `json:"ttl"`

	// MsgId is generated uniquely, statelessly, independently per
	// message.
	MsgId MsgId `json:"msgId"`

	// InReplyTo holds the message id of the origin message being
	// answered.
	InReplyTo *MsgId `json:"inReplyTo,omitempty"`

	C2SEv *ClientToSSEv     `json:"c2SEv,omitempty"`
	S2CEv *SSToClientEv     `json:"s2CEv,omitempty"`
	C2CEv *ClientToClientEv `json:"c2CEv,omitempty"`

	Broadcast *BroadcastEv `json:"broadcast,omitempty"`
	ICMP      *ICMPEv      `json:"icmp,omitempty"`
}

// SignallingServiceProvider is a signalling server: it consumes parsed
// SignallingEvents from inMsg and emits replies and relayed events on
// outMsg. It handles messages, and messages only — all transport
// concerns (HTTP, WebSocket, serialization) belong to the caller.
//
// Run blocks until ctx is done, inMsg is closed, or the implementation
// is shut down, and closes outMsg when it returns; callers must not
// close outMsg themselves. Call Run exactly once per instance.
type SignallingServiceProvider interface {
	Run(ctx context.Context, inMsg <-chan *SignallingEvent, outMsg chan<- *SignallingEvent)
	// EPAddr returns the provider's own immutable layer-2 address.
	EPAddr() EPAddr
}

// SimpleOnMemorySSProvider is an in-memory SignallingServiceProvider
// that implements the main channel (WellKnownChIdMain) and the invisible
// sip, sip-bot and collaboration identity channels (WellKnownChIdSIP,
// WellKnownChIdSIPBot and WellKnownChIdCollaboration).
//
// It follows the CSP pattern: the single Run goroutine owns all state on
// its own stack and is fed exclusively by inMsg (the service channel),
// so the data path needs no mutexes. The only synchronization primitives
// are the channels themselves and a sync.Once that makes Shutdown
// idempotent.
//
// Registration state lives until it ages out or Run returns: the
// TypeScript prototype defines no unregister/leave event yet. Every
// subscriber carries a lastActive timestamp, refreshed by any activity
// from its address — including c2s liveness pings; a registration whose
// lastActive is longer ago than the aging interval is considered
// invalid. Expiration is lazy: there is no timer; the list-members
// operation does an all-at-once mark-and-sweep of a channel's expired
// entries, while every other operation just tests the validity of the
// specific subscriber before using it.
type SimpleOnMemorySSProvider struct {
	addr  EPAddr
	aging time.Duration
	// DHCPBinding retains dynamic L2→L3 leases while live. Set before Run;
	// the Switch separately snoops the resulting trusted registration ACKs.
	DHCPBinding  bool
	shutdownCh   chan struct{}
	shutdownOnce sync.Once
}

const (
	arpRequestRetryInterval = time.Second
	arpPendingLifetime      = 5 * time.Second
	maxPendingARPEvents     = 64
)

type arpKey struct {
	channelId    ChannelId
	subscriberId SubscriberId
}

type pendingARP struct {
	events      []*SignallingEvent
	requestId   MsgId
	lastRequest time.Time
	expires     time.Time
}

// DefaultSubscriberAging is the default aging interval of a
// SimpleOnMemorySSProvider. It leaves room for ordinary network roaming while
// still bounding how long a dead registration can remain discoverable.
const DefaultSubscriberAging = 30 * time.Second

// mainChannelName is the profile name of the well-known main channel.
const mainChannelName = "main"

// sipChannelName is the profile name of the invisible sip channel.
const sipChannelName = "sip"

// sipBotChannelName is the profile name of the invisible sip-bot channel.
const sipBotChannelName = "sip-bot"

// collaborationChannelName is the profile name of the invisible collaboration channel.
const collaborationChannelName = "collaboration"

// The automatic subscriber id assignment range: a registration with an
// empty subscriber id is assigned the next free id in
// [autoSubscriberIdRangeStart, autoSubscriberIdRangeEnd).
const (
	autoSubscriberIdRangeStart = 1000
	autoSubscriberIdRangeEnd   = 2000 // exclusive: ids run 1000-1999
)

// NewSimpleOnMemorySSProvider constructs a SimpleOnMemorySSProvider with
// the default subscriber aging. A zero addr selects the main SS address.
// Call Run to start processing events.
func NewSimpleOnMemorySSProvider(addr EPAddr) *SimpleOnMemorySSProvider {
	return NewSimpleOnMemorySSProviderWithAging(addr, DefaultSubscriberAging)
}

// NewSimpleOnMemorySSProviderWithAging constructs a
// SimpleOnMemorySSProvider whose subscriber registrations expire after
// aging without activity. A non-positive aging selects the default. A zero
// addr selects the main SS address; no other code needs the well-known id.
func NewSimpleOnMemorySSProviderWithAging(addr EPAddr, aging time.Duration) *SimpleOnMemorySSProvider {
	if addr == (EPAddr{}) {
		addr = EPAddr{ServiceId: WellKnownSvcId_MAIN_SS}
	}
	if addr.LinkId == "" {
		addr.LinkId = NewLinkId()
	}
	if aging <= 0 {
		aging = DefaultSubscriberAging
	}
	return &SimpleOnMemorySSProvider{addr: addr, aging: aging, shutdownCh: make(chan struct{})}
}

// EPAddr returns the provider's own immutable layer-2 address.
func (p *SimpleOnMemorySSProvider) EPAddr() EPAddr { return p.addr }

// Shutdown asks Run to stop. It is idempotent and safe to call before,
// during, or after Run; events still buffered in inMsg when Shutdown
// takes effect are left unprocessed.
func (p *SimpleOnMemorySSProvider) Shutdown() {
	p.shutdownOnce.Do(func() { close(p.shutdownCh) })
}

// Run implements SignallingServiceProvider.
func (p *SimpleOnMemorySSProvider) Run(ctx context.Context, inMsg <-chan *SignallingEvent, outMsg chan<- *SignallingEvent) {
	defer close(outMsg)

	// All provider state lives on this goroutine's stack and every event
	// is handled sequentially, so no mutex is needed anywhere.
	channels := map[ChannelId]*channelState{
		WellKnownChIdMain:          newChannelState(mainChannelName, true),
		WellKnownChIdSIP:           newIdentityChannelState(sipChannelName),
		WellKnownChIdSIPBot:        newIdentityChannelState(sipBotChannelName),
		WellKnownChIdCollaboration: newIdentityChannelState(collaborationChannelName),
	}
	pending := make(map[arpKey]*pendingARP)
	arpTicker := time.NewTicker(arpRequestRetryInterval)
	defer arpTicker.Stop()

	for {
		// Prioritize termination over pending input so Shutdown takes
		// effect even while inMsg holds buffered events.
		select {
		case <-ctx.Done():
			return
		case <-p.shutdownCh:
			return
		default:
		}
		select {
		case <-ctx.Done():
			return
		case <-p.shutdownCh:
			return
		case now := <-arpTicker.C:
			if !p.maintainARP(ctx, channels, pending, now, outMsg) {
				return
			}
		case ev, ok := <-inMsg:
			if !ok {
				return
			}
			if ev == nil {
				continue
			}
			ev = ev.DeepCopy()
			if ev.TTL == 0 {
				if report := NewICMPTimeExceeded(ev, p.addr); report != nil && !p.send(ctx, outMsg, report) {
					return
				}
				continue
			}
			touch(channels, ev, time.Now())
			if !p.handle(ctx, channels, pending, ev, outMsg) {
				return
			}
		}
	}
}

// handle dispatches a single event and reports whether the Run loop
// should continue (false means the provider is terminating mid-reply).
func (p *SimpleOnMemorySSProvider) handle(ctx context.Context, channels map[ChannelId]*channelState, pending map[arpKey]*pendingARP, ev *SignallingEvent, outMsg chan<- *SignallingEvent) bool {
	switch {
	case ev == nil:
		return true
	case ev.C2SEv != nil && ev.C2SEv.Register != nil:
		return p.handleRegister(ctx, channels, ev, outMsg)
	case ev.C2SEv != nil && ev.C2SEv.ChannelKeepAlive != nil:
		return p.handleChannelKeepAlive(ctx, channels, ev, outMsg)
	case ev.C2SEv != nil && ev.C2SEv.UserProfileQuery != nil:
		return p.handleQueryProfile(ctx, channels, ev, outMsg)
	case ev.C2SEv != nil && ev.C2SEv.Ping != nil:
		return p.handlePing(ctx, ev, outMsg)
	case ev.C2SEv != nil && ev.C2SEv.ListChannelMembers != nil:
		return p.handleListChannelMembers(ctx, channels, ev, outMsg)
	case ev.C2SEv != nil && ev.C2SEv.ListChannels != nil:
		return p.handleListChannels(ctx, channels, ev, outMsg)
	case ev.C2SEv != nil && ev.C2SEv.ChannelProfileQuery != nil:
		return p.handleQueryChannelProfile(ctx, channels, ev, outMsg)
	case ev.Broadcast != nil && ev.Broadcast.ARP != nil && ev.Broadcast.ARP.Operation == ARPOperationReply:
		return p.handleARPReply(ctx, channels, pending, ev, outMsg)
	case ev.C2CEv != nil:
		return p.handleRelay(ctx, channels, pending, ev, outMsg)
	default:
		// The TypeScript prototype defines no error code for malformed
		// events, so they are dropped silently.
		return true
	}
}

func (p *SimpleOnMemorySSProvider) handleRegister(ctx context.Context, channels map[ChannelId]*channelState, ev *SignallingEvent, outMsg chan<- *SignallingEvent) bool {
	reg := ev.C2SEv.Register
	visible := reg.Visible == nil || *reg.Visible
	ch, ok := channels[reg.ChannelId]
	if !ok {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeChannelNotFound,
			"channel not found, please specify the correct channel id"))
	}
	if ch.identity {
		return p.handleIdentityRegister(ctx, ch, ev, outMsg)
	}
	now := time.Now()
	dynamic := reg.SubscriberId == ""
	if dynamic && p.DHCPBinding {
		if leased := ch.leases[ev.From]; leased != "" {
			if existing := ch.live(leased, now, p.aging); existing != nil && sameRegistrationTuple(existing.addr, ev.From) {
				reg.SubscriberId = leased
			} else {
				delete(ch.leases, ev.From)
			}
		}
	}
	// An empty subscriber id asks the SS to assign one, sequentially,
	// from the automatic assignment range; the assigned id is echoed in
	// the registerResult reply. Empty always creates a fresh subscriber,
	// even from an already-registered tuple.
	if reg.SubscriberId == "" {
		reg.SubscriberId = ch.assignSubscriberId(now, p.aging)
		if reg.SubscriberId == "" {
			return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeNoSubscriberIdAvailable,
				"no subscriber id is available in the automatic assignment range 1000-1999"))
		}
	}
	// Registration identity is already authenticated by the WebSocket
	// handler. Preserve the existing same-tuple refresh and incarnation
	// replacement rules.
	for id, sub := range ch.subscribers {
		if id != reg.SubscriberId && sameRegistrationTuple(sub.addr, ev.From) {
			ch.evict(id)
		}
	}
	if existing := ch.live(reg.SubscriberId, now, p.aging); existing != nil {
		if !sameRegistrationTuple(existing.addr, ev.From) {
			return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeSubscriberIdIsRegistered,
				"subscriber id has already been registered by another (user id, user session id, channel id) tuple"))
		}
		if existing.addr != ev.From {
			// A roaming registration may keep its L3 id, but a new linkId is a
			// new L2 attachment: never reuse the previous link's ARP resolution.
			existing.arpAddr = EPAddr{}
			if p.DHCPBinding && ch.leases[existing.addr] == reg.SubscriberId {
				delete(ch.leases, existing.addr)
				ch.leases[ev.From] = reg.SubscriberId
			}
			existing.addr = ev.From
		}
		if reg.Username != existing.username {
			if existingId, taken := ch.idsByUsername[reg.Username]; taken &&
				ch.live(existingId, now, p.aging) != nil {
				return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeUsernameTaken,
					"the requested username has already been taken by someone else"))
			}
			delete(ch.idsByUsername, existing.username)
			ch.idsByUsername[reg.Username] = existing.id
			existing.username = reg.Username
		}
		existing.visible = visible
		existing.lastActive = now
		if dynamic && p.DHCPBinding {
			ch.leases[ev.From] = reg.SubscriberId
		}
		return p.send(ctx, outMsg, p.reply(ev, &SSToClientEv{RegisterResult: &RegisterResult{
			ChannelId:    reg.ChannelId,
			SubscriberId: reg.SubscriberId,
			Visible:      &visible,
		}}))
	}
	if existingId, taken := ch.idsByUsername[reg.Username]; taken &&
		ch.live(existingId, now, p.aging) != nil {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeUsernameTaken,
			"the requested username has already been taken by someone else"))
	}
	ch.subscribers[reg.SubscriberId] = &subscriberState{
		id:         reg.SubscriberId,
		username:   reg.Username,
		visible:    visible,
		addr:       ev.From,
		lastActive: now,
	}
	ch.idsByUsername[reg.Username] = reg.SubscriberId
	if dynamic && p.DHCPBinding {
		ch.leases[ev.From] = reg.SubscriberId
	}
	return p.send(ctx, outMsg, p.reply(ev, &SSToClientEv{RegisterResult: &RegisterResult{
		ChannelId:    reg.ChannelId,
		SubscriberId: reg.SubscriberId,
		Visible:      &visible,
	}}))
}

// handleIdentityRegister registers or refreshes one link of an identity
// subscriber. The transport has already stamped the subscriber id from the
// authenticated session; the provider binds it to the session's user, lets
// several links of that user hold it at once, and applies no username
// uniqueness rule — the id itself is the identity. Registering resolves
// nothing: a link's layer-2 address is learned by ARP when a relay first
// needs it, exactly as in any other channel.
func (p *SimpleOnMemorySSProvider) handleIdentityRegister(ctx context.Context, ch *channelState, ev *SignallingEvent, outMsg chan<- *SignallingEvent) bool {
	reg := ev.C2SEv.Register
	if reg.SubscriberId == "" || ev.From.UserId == "" || ev.From.UserSessionId == "" {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeSubscriberNotFound,
			"an identity channel requires an authenticated subscriber id"))
	}
	visible := reg.Visible == nil || *reg.Visible
	now := time.Now()
	sub := ch.subscribers[reg.SubscriberId]
	if sub != nil && sub.userID != ev.From.UserId {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeSubscriberIdIsRegistered,
			"subscriber id has already been registered by another user"))
	}
	if sub == nil {
		sub = &subscriberState{
			id:       reg.SubscriberId,
			userID:   ev.From.UserId,
			sessions: make(map[LinkId]*identitySession),
		}
		ch.subscribers[reg.SubscriberId] = sub
	}
	if previous := sub.sessions[ev.From.LinkId]; previous != nil && previous.addr != ev.From {
		delete(sub.arpAddrs, ev.From.LinkId)
	}
	sub.sessions[ev.From.LinkId] = &identitySession{addr: ev.From, lastActive: now}
	sub.username = reg.Username
	sub.visible = visible
	return p.send(ctx, outMsg, p.reply(ev, &SSToClientEv{RegisterResult: &RegisterResult{
		ChannelId:    reg.ChannelId,
		SubscriberId: reg.SubscriberId,
		Visible:      &visible,
	}}))
}

// handleChannelKeepAlive renews the named subscriber's membership. Only the
// authenticated registration tuple may renew it; unknown or mismatched
// registrations tell the caller that it must register again.
func (p *SimpleOnMemorySSProvider) handleChannelKeepAlive(ctx context.Context, channels map[ChannelId]*channelState, ev *SignallingEvent, outMsg chan<- *SignallingEvent) bool {
	ka := ev.C2SEv.ChannelKeepAlive
	ch, ok := channels[ka.ChannelId]
	if !ok {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeChannelNotFound, "channel not found"))
	}
	if ch.identity {
		sub := ch.liveIdentity(ka.SubscriberId, time.Now(), p.aging)
		if sub == nil || !sub.holdsSession(ev.From) {
			return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeSubscriberNotFound,
				"subscriber not found in the given channel"))
		}
		sub.touchSession(ev.From, time.Now())
		return true
	}
	sub := ch.live(ka.SubscriberId, time.Now(), p.aging)
	if sub == nil {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeSubscriberNotFound,
			"subscriber not found in the given channel"))
	}
	if sub.addr != ev.From {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeSubscriberNotFound,
			"the subscriber's registration is bound to another (user id, user session id) tuple"))
	}
	sub.lastActive = time.Now()
	return true
}

func sameRegistrationTuple(registered, from EPAddr) bool {
	return from.UserId != "" && from.UserSessionId != "" &&
		registered.UserId == from.UserId && registered.UserSessionId == from.UserSessionId
}

func (p *SimpleOnMemorySSProvider) handleQueryProfile(ctx context.Context, channels map[ChannelId]*channelState, ev *SignallingEvent, outMsg chan<- *SignallingEvent) bool {
	query := ev.C2SEv.UserProfileQuery
	ch, ok := channels[query.ChannelId]
	if !ok {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeChannelNotFound, "channel not found"))
	}
	sub := ch.resolve(query.SubscriberId, time.Now(), p.aging)
	if sub == nil {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeSubscriberNotFound,
			"subscriber not found in the given channel"))
	}
	return p.send(ctx, outMsg, p.reply(ev, &SSToClientEv{Profile: &UserProfile{
		SubscriberId: sub.id,
		ChannelId:    query.ChannelId,
		Username:     sub.username,
		Visible:      sub.visible,
	}}))
}

// handleQueryChannelProfile answers a channel profile query with the
// channel's profile; an unknown channel is rejected with
// ErrorCodeChannelNotFound.
func (p *SimpleOnMemorySSProvider) handleQueryChannelProfile(ctx context.Context, channels map[ChannelId]*channelState, ev *SignallingEvent, outMsg chan<- *SignallingEvent) bool {
	query := ev.C2SEv.ChannelProfileQuery
	ch, ok := channels[query.ChannelId]
	if !ok {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeChannelNotFound, "channel not found"))
	}
	return p.send(ctx, outMsg, p.reply(ev, &SSToClientEv{ChannelProfile: &ChannelProfile{
		ChannelId:   query.ChannelId,
		ChannelName: ch.name,
		Visible:     ch.visible,
	}}))
}

// handlePing answers a client-to-SS ping with an SS-to-client pong,
// keeping the ping id and answering ack = seq + 1. The pong's own
// sequence number is left 0: the SS keeps no per-session sequence space.
// The ping is a liveness probe between the client and the SS itself, so
// the subscriber does not need to be registered first.
func (p *SimpleOnMemorySSProvider) handlePing(ctx context.Context, ev *SignallingEvent, outMsg chan<- *SignallingEvent) bool {
	ping := ev.C2SEv.Ping
	return p.send(ctx, outMsg, p.reply(ev, &SSToClientEv{Pong: &PingPongMsg{
		PingId:            ping.PingId,
		AckSequenceNumber: ping.SequenceNumber + 1,
	}}))
}

// channelMembersPageSize bounds the number of members carried by one
// channelMbsListResult message; a larger member list is paged over
// multiple messages.
const channelMembersPageSize = 64

// handleListChannelMembers answers a listChannelMembers request with one
// or more channelMbsListResult messages, paged by channelMembersPageSize
// and each carrying a fresh MsgId with InReplyTo pointing at the
// request. Even an empty channel yields one (empty, final) page, so the
// client always observes hasMore=false. Invisible members are omitted, and an
// invisible channel has an empty public member list. Members are listed sorted
// by subscriber id, so pages are stable.
func (p *SimpleOnMemorySSProvider) handleListChannelMembers(ctx context.Context, channels map[ChannelId]*channelState, ev *SignallingEvent, outMsg chan<- *SignallingEvent) bool {
	req := ev.C2SEv.ListChannelMembers
	ch, ok := channels[req.ChannelId]
	if !ok {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeChannelNotFound, "channel not found"))
	}
	ch.sweep(time.Now(), p.aging)
	members := make([]SubscriberId, 0, len(ch.subscribers))
	if ch.visible {
		for id, sub := range ch.subscribers {
			if sub.visible {
				members = append(members, id)
			}
		}
	}
	sort.Slice(members, func(i, j int) bool { return members[i] < members[j] })
	for start := 0; ; start += channelMembersPageSize {
		end := min(start+channelMembersPageSize, len(members))
		hasMore := end < len(members)
		if !p.send(ctx, outMsg, p.reply(ev, &SSToClientEv{ChannelMbsListResult: &SSToClientChannelMbsListResult{
			ChannelId: req.ChannelId,
			Members:   members[start:end],
			HasMore:   hasMore,
		}})) {
			return false
		}
		if !hasMore {
			return true
		}
	}
}

// channelListPageSize bounds the number of channel ids carried by one
// channelListResult message; a larger channel list is paged over
// multiple messages.
const channelListPageSize = 64

// handleListChannels answers a listChannels request with one or more
// channelListResult messages, paged by channelListPageSize and each
// carrying a fresh MsgId with InReplyTo pointing at the request. Even an
// empty channel list yields one (empty, final) page, so the client
// client always observes hasMore=false. Invisible channels are omitted.
// Channels are listed sorted by channel id, so pages are stable. No
// registration is needed first.
func (p *SimpleOnMemorySSProvider) handleListChannels(ctx context.Context, channels map[ChannelId]*channelState, ev *SignallingEvent, outMsg chan<- *SignallingEvent) bool {
	ids := make([]ChannelId, 0, len(channels))
	for id, ch := range channels {
		if ch.visible {
			ids = append(ids, id)
		}
	}
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for start := 0; ; start += channelListPageSize {
		end := min(start+channelListPageSize, len(ids))
		hasMore := end < len(ids)
		if !p.send(ctx, outMsg, p.reply(ev, &SSToClientEv{ChannelListResult: &SSToClientChannelListResult{
			Channels: ids[start:end],
			HasMore:  hasMore,
		}})) {
			return false
		}
		if !hasMore {
			return true
		}
	}
}

func (p *SimpleOnMemorySSProvider) handleRelay(ctx context.Context, channels map[ChannelId]*channelState, pending map[arpKey]*pendingARP, ev *SignallingEvent, outMsg chan<- *SignallingEvent) bool {
	c2c := ev.C2CEv
	// Both subscribers are resolved in the event's channel: a subscriber
	// id is only meaningful within its channel.
	ch, ok := channels[c2c.ChannelId]
	if !ok {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeChannelNotFound,
			"channel not found, please specify the correct channel id"))
	}
	if ch.identity {
		return p.handleIdentityRelay(ctx, pending, ch, ev, outMsg)
	}
	now := time.Now()
	from := ch.live(c2c.FromSubscriber, now, p.aging)
	if from == nil || !from.holdsSession(ev.From) {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeSubscriberNotFound,
			"from subscriber not found in the given channel"))
	}
	to := ch.live(c2c.ToSubscriber, now, p.aging)
	if to == nil {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeSubscriberNotFound,
			"to subscriber not found in the given channel"))
	}
	if to.arpAddr == (EPAddr{}) {
		key := arpKey{channelId: c2c.ChannelId, subscriberId: c2c.ToSubscriber}
		entry := pending[key]
		if entry == nil {
			entry = &pendingARP{expires: now.Add(arpPendingLifetime)}
			pending[key] = entry
		}
		if len(entry.events) >= maxPendingARPEvents {
			return true
		}
		entry.events = append(entry.events, ev)
		if entry.requestId != "" {
			return true
		}
		return p.sendARPRequest(ctx, key, entry, now, outMsg)
	}
	// ARP has resolved the layer-3 destination to its layer-2 EPAddr.
	// Rewrite only the outer destination; the switch's CAM performs the
	// separate layer-2 → layer-1 forwarding step.
	return p.send(ctx, outMsg, p.forward(ev, to.arpAddr))
}

// forward applies one routing hop. Run has already rejected TTL zero, so the
// decrement cannot underflow. The L3 source and payload stay unchanged while
// both L2 header addresses describe the new hop.
func (p *SimpleOnMemorySSProvider) forward(ev *SignallingEvent, to EPAddr) *SignallingEvent {
	out := ev.DeepCopy()
	out.From = p.addr
	out.To = to
	out.TTL--
	return out
}

// handleIdentityRelay relays one c2c event between identity subscribers. The
// source must be one of the sender's own registered sessions. The destination
// is resolved by ARP exactly like any other subscriber — registration
// addresses are registration state, never a substitute for it — and every
// layer-2 address the identity's sessions have answered with receives its own
// independent copy.
func (p *SimpleOnMemorySSProvider) handleIdentityRelay(ctx context.Context, pending map[arpKey]*pendingARP, ch *channelState, ev *SignallingEvent, outMsg chan<- *SignallingEvent) bool {
	c2c := ev.C2CEv
	now := time.Now()
	from := ch.liveIdentity(c2c.FromSubscriber, now, p.aging)
	if from == nil || from.userID != ev.From.UserId || !from.holdsSession(ev.From) {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeSubscriberNotFound,
			"from subscriber not found in the given channel"))
	}
	from.touchSession(ev.From, now)
	to := ch.liveIdentity(c2c.ToSubscriber, now, p.aging)
	if to == nil {
		return p.send(ctx, outMsg, p.replyErr(ev, ErrorCodeSubscriberNotFound,
			"to subscriber not found in the given channel"))
	}
	learned := to.learned()
	key := arpKey{channelId: c2c.ChannelId, subscriberId: c2c.ToSubscriber}
	entry := pending[key]
	if len(learned) == len(to.sessions) {
		// Every registered session is resolved; nothing is left to ask for.
		delete(pending, key)
		return p.deliverTo(ctx, ev, learned, outMsg)
	}
	if entry == nil {
		entry = &pendingARP{expires: now.Add(arpPendingLifetime)}
		pending[key] = entry
	}
	if len(entry.events) < maxPendingARPEvents {
		entry.events = append(entry.events, ev)
	}
	// Sessions that are already resolved receive the event now; it stays
	// pending only for the sessions whose layer-2 address is still unknown.
	if len(learned) > 0 && !p.deliverTo(ctx, ev, learned, outMsg) {
		return false
	}
	if entry.requestId != "" {
		return true
	}
	return p.sendARPRequest(ctx, key, entry, now, outMsg)
}

// deliverTo emits one independent copy of ev per resolved layer-2 address.
func (p *SimpleOnMemorySSProvider) deliverTo(ctx context.Context, ev *SignallingEvent, addrs []EPAddr, outMsg chan<- *SignallingEvent) bool {
	for _, addr := range addrs {
		if !p.send(ctx, outMsg, p.forward(ev, addr)) {
			return false
		}
	}
	return true
}

func (p *SimpleOnMemorySSProvider) sendARPRequest(ctx context.Context, key arpKey, entry *pendingARP, now time.Time, outMsg chan<- *SignallingEvent) bool {
	request := &SignallingEvent{
		From:  p.addr,
		To:    FloodEPAddr(),
		TTL:   DefaultTTL,
		MsgId: newMsgId(),
		Broadcast: &BroadcastEv{ARP: &ARPEv{
			Operation:    ARPOperationRequest,
			ChannelId:    key.channelId,
			SubscriberId: key.subscriberId,
		}},
	}
	entry.requestId = request.MsgId
	entry.lastRequest = now
	request.Broadcast.ARP.EPAddr = &p.addr
	return p.send(ctx, outMsg, request)
}

func (p *SimpleOnMemorySSProvider) handleARPReply(ctx context.Context, channels map[ChannelId]*channelState, pending map[arpKey]*pendingARP, ev *SignallingEvent, outMsg chan<- *SignallingEvent) bool {
	arp := ev.Broadcast.ARP
	// A reply's sender is the originally requested target; its target fields
	// name the requester. Provider requests have an empty requester L3 address.
	key := arpKey{channelId: arp.SenderChannelId, subscriberId: arp.SenderSubscriberId}
	entry := pending[key]
	if entry == nil || ev.InReplyTo == nil || *ev.InReplyTo != entry.requestId ||
		arp.EPAddr == nil || *arp.EPAddr != ev.From {
		return true
	}
	ch, ok := channels[key.channelId]
	if !ok {
		return true
	}
	now := time.Now()
	to := ch.resolve(key.subscriberId, now, p.aging)
	if to == nil || !to.holdsSession(ev.From) {
		return true
	}
	to.touchSession(ev.From, now)
	if !ch.identity {
		to.arpAddr = *arp.EPAddr
		events := entry.events
		delete(pending, key)
		for _, queued := range events {
			if !p.handleRelay(ctx, channels, pending, queued, outMsg) {
				return false
			}
		}
		return true
	}
	if !to.learn(ev.From) {
		return true // a retransmitted answer from an already resolved session
	}
	// The events that were waiting go to the session that just answered. The
	// entry stays until every registered session has answered (or it
	// expires), so a session that answers later still receives them.
	events := entry.events
	if len(to.arpAddrs) >= len(to.sessions) {
		delete(pending, key)
	}
	for _, queued := range events {
		if !p.send(ctx, outMsg, p.forward(queued, *arp.EPAddr)) {
			return false
		}
	}
	return true
}

func (p *SimpleOnMemorySSProvider) maintainARP(ctx context.Context, channels map[ChannelId]*channelState, pending map[arpKey]*pendingARP, now time.Time, outMsg chan<- *SignallingEvent) bool {
	for key, entry := range pending {
		ch, channelOK := channels[key.channelId]
		var to *subscriberState
		if channelOK {
			to = ch.resolve(key.subscriberId, now, p.aging)
		}
		if !channelOK || to == nil || !now.Before(entry.expires) {
			delete(pending, key)
			continue
		}
		if ch.identity && len(to.arpAddrs) >= len(to.sessions) {
			delete(pending, key) // every session of the identity is resolved
			continue
		}
		if now.Sub(entry.lastRequest) >= arpRequestRetryInterval {
			if !p.sendARPRequest(ctx, key, entry, now, outMsg) {
				return false
			}
		}
	}
	return true
}

// send emits ev on outMsg, applying backpressure. It returns false when
// the provider is terminating (ctx done or shut down) before the event
// could be handed over.
func (p *SimpleOnMemorySSProvider) send(ctx context.Context, outMsg chan<- *SignallingEvent, ev *SignallingEvent) bool {
	select {
	case outMsg <- ev:
		return true
	case <-ctx.Done():
		return false
	case <-p.shutdownCh:
		return false
	}
}

// reply builds the provider's answer to ev: From its own address, To the
// event's origin, correlated via InReplyTo.
func (p *SimpleOnMemorySSProvider) reply(ev *SignallingEvent, s2c *SSToClientEv) *SignallingEvent {
	inReplyTo := ev.MsgId
	return &SignallingEvent{
		From:      p.addr,
		To:        ev.From,
		TTL:       DefaultTTL,
		MsgId:     newMsgId(),
		InReplyTo: &inReplyTo,
		S2CEv:     s2c,
	}
}

func (p *SimpleOnMemorySSProvider) replyErr(ev *SignallingEvent, code ErrorCode, msg string) *SignallingEvent {
	return p.reply(ev, &SSToClientEv{Err: &SSToClientErrEv{ErrorCode: code, ErrorMsg: msg}})
}

// newMsgId generates a message id uniquely, statelessly, independently.
func newMsgId() MsgId {
	return MsgId(uuid.NewString())
}

// subscriberState is what the provider knows about one registered
// subscriber of a channel.
type subscriberState struct {
	id       SubscriberId
	username string
	visible  bool

	// userID and sessions are identity-channel state: the subscriber id is
	// an authenticated identity, so one user may hold it from several
	// sessions at once. addr and lastActive below describe the single
	// registration tuple of a client-chosen subscriber id.
	userID   UserId
	sessions map[LinkId]*identitySession

	// arpAddr is the learned layer-3 → layer-2 resolution. Its zero value
	// is unresolved; registration alone does not populate it.
	arpAddr EPAddr

	// arpAddrs is the learned layer-3 → layer-2 resolution of an identity
	// subscriber: one entry per independently registered link.
	arpAddrs map[LinkId]EPAddr

	// addr is the authenticated registration EPAddr supplied by the
	// WebSocket handler. It is used only for registration rules, not as a
	// substitute for an ARP resolution.
	addr EPAddr

	// lastActive is the last time the subscriber did anything — any
	// event from its address counts, including c2s liveness pings.
	lastActive time.Time
}

// identitySession is one authenticated session holding an identity
// subscriber id, with its own activity clock.
type identitySession struct {
	addr       EPAddr
	lastActive time.Time
}

// expired reports whether the registration is too long ago to be valid.
func (s *subscriberState) expired(now time.Time, aging time.Duration) bool {
	return now.Sub(s.lastActive) > aging
}

// holdsSession reports whether addr is one of the subscriber's registered
// sessions — the registration binding a relay source and an ARP reply are
// checked against.
func (s *subscriberState) holdsSession(addr EPAddr) bool {
	if s.sessions != nil {
		sess := s.sessions[addr.LinkId]
		return sess != nil && sess.addr == addr
	}
	return s.addr == addr
}

// touchSession refreshes the activity clock of the session addr belongs to.
func (s *subscriberState) touchSession(addr EPAddr, now time.Time) {
	if s.sessions != nil {
		if sess := s.sessions[addr.LinkId]; sess != nil && sess.addr == addr {
			sess.lastActive = now
		}
		return
	}
	if s.addr == addr {
		s.lastActive = now
	}
}

// learn records the ARP resolution of one session of an identity subscriber
// and reports whether it was new.
func (s *subscriberState) learn(addr EPAddr) bool {
	if s.arpAddrs == nil {
		s.arpAddrs = make(map[LinkId]EPAddr)
	}
	if _, known := s.arpAddrs[addr.LinkId]; known {
		return false
	}
	s.arpAddrs[addr.LinkId] = addr
	return true
}

// learned returns the ARP-resolved layer-2 addresses of an identity
// subscriber, ordered by session id.
func (s *subscriberState) learned() []EPAddr {
	linkIDs := make([]LinkId, 0, len(s.arpAddrs))
	for id := range s.arpAddrs {
		linkIDs = append(linkIDs, id)
	}
	sort.Slice(linkIDs, func(i, j int) bool { return linkIDs[i] < linkIDs[j] })
	addrs := make([]EPAddr, 0, len(linkIDs))
	for _, id := range linkIDs {
		addrs = append(addrs, s.arpAddrs[id])
	}
	return addrs
}

// channelState holds what the provider knows about one channel: its
// profile name and its subscribers, indexed by id and (uniquely) by
// username.
type channelState struct {
	name    string
	visible bool
	// identity marks an identity namespace: subscriber ids are
	// authenticated identities (see IsIdentityChannel).
	identity      bool
	subscribers   map[SubscriberId]*subscriberState
	idsByUsername map[string]SubscriberId
	// leases is the optional DHCP-style dynamic L2→L3 binding database.
	leases map[EPAddr]SubscriberId

	// nextAutoId is where the next automatic subscriber id assignment
	// scan starts.
	nextAutoId int
}

func newChannelState(name string, visible bool) *channelState {
	return &channelState{
		name:          name,
		visible:       visible,
		subscribers:   make(map[SubscriberId]*subscriberState),
		idsByUsername: make(map[string]SubscriberId),
		leases:        make(map[EPAddr]SubscriberId),
		nextAutoId:    autoSubscriberIdRangeStart,
	}
}

// newIdentityChannelState builds an invisible identity namespace: no public
// listing, no automatic subscriber ids, no username uniqueness.
func newIdentityChannelState(name string) *channelState {
	ch := newChannelState(name, false)
	ch.identity = true
	return ch
}

// resolve returns the live subscriber with the given id, using the channel's
// own expiry rules.
func (ch *channelState) resolve(id SubscriberId, now time.Time, aging time.Duration) *subscriberState {
	if ch.identity {
		return ch.liveIdentity(id, now, aging)
	}
	return ch.live(id, now, aging)
}

// liveIdentity returns the identity subscriber with the given id when at
// least one of its sessions is still live, evicting expired sessions on the
// way and the subscriber itself when none remain.
func (ch *channelState) liveIdentity(id SubscriberId, now time.Time, aging time.Duration) *subscriberState {
	sub, ok := ch.subscribers[id]
	if !ok {
		return nil
	}
	for linkID, sess := range sub.sessions {
		if now.Sub(sess.lastActive) > aging {
			delete(sub.sessions, linkID)
			delete(sub.arpAddrs, linkID)
		}
	}
	if len(sub.sessions) == 0 {
		ch.evict(id)
		return nil
	}
	return sub
}

// assignSubscriberId picks the next free subscriber id in the automatic
// assignment range, scanning sequentially from where the last assignment
// left off and wrapping around at most once; expired ids on the way are
// freed by live. It returns "" when every id in the range is taken.
func (ch *channelState) assignSubscriberId(now time.Time, aging time.Duration) SubscriberId {
	for i := 0; i < autoSubscriberIdRangeEnd-autoSubscriberIdRangeStart; i++ {
		id := SubscriberId(strconv.Itoa(ch.nextAutoId))
		ch.nextAutoId++
		if ch.nextAutoId >= autoSubscriberIdRangeEnd {
			ch.nextAutoId = autoSubscriberIdRangeStart
		}
		if ch.live(id, now, aging) == nil {
			return id
		}
	}
	return ""
}

// sweep evicts every expired subscriber of the channel, freeing its
// subscriber id and username. Only the list-members operation does this
// all-at-once mark-and-sweep; other operations use live instead.
func (ch *channelState) sweep(now time.Time, aging time.Duration) {
	for id, sub := range ch.subscribers {
		if ch.identity {
			// An identity subscriber expires session by session.
			ch.liveIdentity(id, now, aging)
			continue
		}
		if sub.expired(now, aging) {
			ch.evict(id)
		}
	}
}

// live returns the valid subscriber with the given id, or nil. An
// expired entry is not a live subscriber: it is evicted on the spot,
// freeing its subscriber id and username.
func (ch *channelState) live(id SubscriberId, now time.Time, aging time.Duration) *subscriberState {
	sub, ok := ch.subscribers[id]
	if !ok {
		return nil
	}
	if sub.expired(now, aging) {
		ch.evict(id)
		return nil
	}
	return sub
}

// evict removes a subscriber of the channel. The username is freed only
// while it still resolves to this subscriber: an incarnation replacement
// (see handleRegister) may have re-bound it to the successor's fresh
// registration, whose binding must survive this eviction.
func (ch *channelState) evict(id SubscriberId) {
	if sub, ok := ch.subscribers[id]; ok {
		if ch.leases[sub.addr] == id {
			delete(ch.leases, sub.addr)
		}
		if ch.idsByUsername[sub.username] == id {
			delete(ch.idsByUsername, sub.username)
		}
		delete(ch.subscribers, id)
	}
}

// touch refreshes the lastActive timestamp of every subscriber whose
// learned address matches the event's From, and of a c2c event's
// FromSubscriber in the event's own channel. Any activity counts —
// including c2s liveness pings — so a subscriber that sends something at
// least every aging interval keeps its registration valid. It is
// O(channels × subscribers) per event, which is fine at prototype scale.
func touch(channels map[ChannelId]*channelState, ev *SignallingEvent, now time.Time) {
	for _, ch := range channels {
		if ch.identity {
			for _, sub := range ch.subscribers {
				sub.touchSession(ev.From, now)
			}
			continue
		}
		for _, sub := range ch.subscribers {
			if sub.addr == ev.From {
				sub.lastActive = now
			}
		}
	}
	if c2c := ev.C2CEv; c2c != nil {
		if ch, ok := channels[c2c.ChannelId]; ok {
			if ch.identity {
				return
			}
			if sub, ok := ch.subscribers[c2c.FromSubscriber]; ok && sub.holdsSession(ev.From) {
				sub.lastActive = now
			}
		}
	}
}

var _ SignallingServiceProvider = (*SimpleOnMemorySSProvider)(nil)
