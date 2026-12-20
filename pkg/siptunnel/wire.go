// Package siptunnel carries user-level SIP signalling between browsers and the
// independently deployed sip subcommand through the main process's signalling
// relay. Every payload here rides c2CEv.opaque: the main process relays the
// bytes without interpreting them, and only the browser and this package know
// their shape (docs/user-sip-tunnel-design.md).
//
// The package owns the wire types of the tunnel (the former c2s/s2c
// sipCall and sipMessage payloads plus the tunnel's own lifecycle and
// credential messages) and Client, the subcommand's signalling client: it
// registers the sip identity namespace's service address, tracks one delivery
// per browser tab, and implements the Bridge the SIP service delivers
// through.
package siptunnel

import (
	"encoding/json"

	"personal-site/pkg/models/ss"

	"github.com/pion/webrtc/v4"
)

// ServiceSubscriberID is the sip subcommand's well-known layer-3 address in
// the sip channel: (ss.WellKnownChIdSIP, ServiceSubscriberID). Browsers
// address the service by it and accept service events only from it. The
// service registers it and then uses whatever the relay stamped, so it never
// assumes the address from anything else.
const ServiceSubscriberID ss.SubscriberId = "72a47f35-462e-4dc9-9096-3014a89ec54b"

// ServiceUserID is the subject the service's session token is expected to
// carry — the service's layer-2 user id. It is a different address from
// ServiceSubscriberID: the identity namespace derives a session's layer-3
// address from its authenticated identity, but nothing else may equate the
// two.
const ServiceUserID ss.UserId = "72a47f35-462e-4dc9-9096-3014a89ec54b"

// SIPCallEvent carries a user-SIP call action or state, including WebRTC
// negotiation when the action or state requires it.
type SIPCallEvent struct {
	CallId string `json:"callId"`
	// OwnerID is the server-stamped JWT subject used by the bot event router.
	// Browsers never supply it as authority for an operation.
	OwnerID         string                     `json:"ownerId,omitempty"`
	CredentialId    string                     `json:"credentialId,omitempty"`
	Target          string                     `json:"target,omitempty"`
	Kind            string                     `json:"kind,omitempty"`
	Action          string                     `json:"action,omitempty"`
	Direction       string                     `json:"direction,omitempty"`
	State           string                     `json:"state,omitempty"`
	LocalUri        string                     `json:"localUri,omitempty"`
	RemoteUri       string                     `json:"remoteUri,omitempty"`
	RemoteName      string                     `json:"remoteName,omitempty"`
	Reason          string                     `json:"reason,omitempty"`
	SessionDesc     *webrtc.SessionDescription `json:"sessionDesc,omitempty"`
	RTCICECandidate *webrtc.ICECandidateInit   `json:"rtcICECandidate,omitempty"`
}

// Clone returns an independent copy of the event, including its SDP and ICE
// payloads, so every delivery queue owns its own bytes.
func (e *SIPCallEvent) Clone() *SIPCallEvent {
	if e == nil {
		return nil
	}
	out := *e
	if e.SessionDesc != nil {
		description := *e.SessionDesc
		out.SessionDesc = &description
	}
	if e.RTCICECandidate != nil {
		candidate := *e.RTCICECandidate
		if e.RTCICECandidate.SDPMid != nil {
			mid := *e.RTCICECandidate.SDPMid
			candidate.SDPMid = &mid
		}
		if e.RTCICECandidate.SDPMLineIndex != nil {
			line := *e.RTCICECandidate.SDPMLineIndex
			candidate.SDPMLineIndex = &line
		}
		out.RTCICECandidate = &candidate
	}
	return &out
}

// SIPMessageEvent carries a user-SIP MESSAGE action or delivery state.
// CreatedAt is Unix time in seconds, with a fractional part when available.
type SIPMessageEvent struct {
	MessageId string `json:"messageId"`
	// OwnerID is stamped by the service for bot routing, never accepted as
	// proof of ownership from a browser.
	OwnerID      string  `json:"ownerId,omitempty"`
	CredentialId string  `json:"credentialId,omitempty"`
	Target       string  `json:"target,omitempty"`
	Text         string  `json:"text,omitempty"`
	Action       string  `json:"action,omitempty"`
	Direction    string  `json:"direction,omitempty"`
	State        string  `json:"state,omitempty"`
	LocalUri     string  `json:"localUri,omitempty"`
	RemoteUri    string  `json:"remoteUri,omitempty"`
	Reason       string  `json:"reason,omitempty"`
	CreatedAt    float64 `json:"createdAt,omitempty"`
}

// Clone returns an independent copy of the event.
func (e *SIPMessageEvent) Clone() *SIPMessageEvent {
	if e == nil {
		return nil
	}
	out := *e
	return &out
}

// Hello announces a browser delivery to the service. Replaces names the
// delivery this one supersedes (a reconnect of the same tab), which the
// service ends at once.
type Hello struct {
	Replaces string `json:"replaces,omitempty"`
}

// PingPong is one liveness probe of a delivery. The service sends ping and
// the browser answers pong with AckSequenceNumber = SequenceNumber + 1.
type PingPong struct {
	PingId            string `json:"pingId"`
	SequenceNumber    uint64 `json:"sequenceNumber"`
	AckSequenceNumber uint64 `json:"ackSequenceNumber,omitempty"`
}

// Credential operations carried by CredentialRequest.Op.
const (
	CredentialOpList   = "list"
	CredentialOpGet    = "get"
	CredentialOpCreate = "create"
	CredentialOpUpdate = "update"
	CredentialOpDelete = "delete"
)

// CredentialRequest is one credential-management request. Input is the raw
// JSON of a CredentialInput; the service decodes it strictly.
type CredentialRequest struct {
	RequestID string          `json:"requestId"`
	Op        string          `json:"op"`
	ID        string          `json:"id,omitempty"`
	Input     json.RawMessage `json:"input,omitempty"`
}

// CredentialInput is the desired credential configuration. On update, an
// empty Password preserves the stored password and an omitted Enabled
// preserves the stored flag.
type CredentialInput struct {
	Server    string `json:"server"`
	Username  string `json:"username"`
	Password  string `json:"password"`
	Transport string `json:"transport"`
	Enabled   *bool  `json:"enabled,omitempty"`
}

// Registration is the server-observed REGISTER state of a credential.
type Registration struct {
	State        string  `json:"state"`
	LastError    string  `json:"last_error,omitempty"`
	Attempts     int     `json:"attempts"`
	RegisteredAt *string `json:"registered_at,omitempty"`
	ExpiresAt    *string `json:"expires_at,omitempty"`
	RetryAt      *string `json:"retry_at,omitempty"`
}

// Credential is one SIP account as the browser sees it. It never carries the
// password.
type Credential struct {
	ID           string       `json:"id"`
	SIPURI       string       `json:"sip_uri"`
	Server       string       `json:"server"`
	Username     string       `json:"username"`
	Transport    string       `json:"transport"`
	Enabled      bool         `json:"enabled"`
	Registration Registration `json:"registration"`
}

// CredentialResponse answers one CredentialRequest. Status is an HTTP-like
// status code (200, 201, 204, 400, 404, 409, 429, 500, 503) and Err the
// human-readable failure.
type CredentialResponse struct {
	RequestID   string       `json:"requestId"`
	Status      int          `json:"status"`
	Credential  *Credential  `json:"credential,omitempty"`
	Credentials []Credential `json:"credentials,omitempty"`
	Err         string       `json:"err,omitempty"`
}

// Envelope is the JSON object carried in c2CEv.opaque. Exactly one of its
// message fields is set; DeliveryID is always set.
type Envelope struct {
	// DeliveryID identifies one browser tab's delivery. The service keeps
	// one entry per delivery and targets or fans out by it.
	DeliveryID string `json:"deliveryId"`

	SIPCall    *SIPCallEvent    `json:"sipCall,omitempty"`
	SIPMessage *SIPMessageEvent `json:"sipMessage,omitempty"`

	Hello    *Hello    `json:"hello,omitempty"`
	HelloAck bool      `json:"helloAck,omitempty"`
	Bye      bool      `json:"bye,omitempty"`
	Ping     *PingPong `json:"ping,omitempty"`
	Pong     *PingPong `json:"pong,omitempty"`

	Credentials       *CredentialRequest  `json:"credentials,omitempty"`
	CredentialsResult *CredentialResponse `json:"credentialsResult,omitempty"`
}
