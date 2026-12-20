// Package sipbridge defines the sip-bot/v1 control protocol and its
// machine-to-machine transport. The main signalling process only relays these
// JSON documents as opaque strings; SIP credentials, calls, messages, and media
// remain owned by user-sip.
package sipbridge

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/google/uuid"

	"personal-site/pkg/models/ss"
	"personal-site/pkg/siptunnel"
)

const (
	// Protocol is the only version understood by this implementation.
	Protocol = "sip-bot/v1"
	// AdapterUserID is the privileged sip-bot machine identity. Only this
	// identity may delegate a real user's subject in Request.Owner.
	AdapterUserID ss.UserId = "bot:sip"
	// AdapterSubscriberID is the adapter's stamped address in the dedicated
	// backend identity channel.
	AdapterSubscriberID ss.SubscriberId = "bot:sip"
	// AdapterChatSubscriberID is its fixed, independently scoped address in
	// the ordinary chat channel used by browser control messages.
	AdapterChatSubscriberID ss.SubscriberId = "sipbot"

	// MaxEnvelopeBytes bounds one opaque JSON document.
	MaxEnvelopeBytes = 32 << 10
)

// Operation names. Backend operations are accepted only on the dedicated
// identity channel; browser operations only on the authenticated chat path.
const (
	OpEventsSubscribe   = "events.subscribe"
	OpEventsUnsubscribe = "events.unsubscribe"
	OpRegistrationList  = "registrations.list"
	OpRegistrationGet   = "registrations.resolve"
	OpRegistrationSave  = "registrations.upsert"
	OpRegistrationDel   = "registrations.delete"
	OpMessageSend       = "messages.send"
	OpCallDTMF          = "calls.dtmf"
	OpBrowserDial       = "browser.dial"
	OpBrowserDTMF       = "browser.dtmf"
)

// Error codes are stable machine-readable outcomes; Message is safe to show.
const (
	ErrorInvalid      = "invalid"
	ErrorUnauthorized = "unauthorized"
	ErrorNotFound     = "not_found"
	ErrorConflict     = "conflict"
	ErrorOffline      = "offline"
	ErrorQuota        = "quota"
	ErrorBusy         = "busy"
	ErrorUnavailable  = "unavailable"
	ErrorTimeout      = "timeout"
	ErrorInternal     = "internal"
)

// CallRequest describes an abstract call intent. CredentialID is filled after
// user-sip resolves the caller's registration for browser.dial.
type CallRequest struct {
	CallID       string `json:"callId"`
	CredentialID string `json:"credentialId,omitempty"`
	Target       string `json:"target"`
	Kind         string `json:"kind"`
}

// DTMFRequest is one abstract key press, not an RTP packet.
type DTMFRequest struct {
	CallID string `json:"callId"`
	Digit  string `json:"digit"`
}

// Request is one operation. Fields not belonging to Op must be absent.
type Request struct {
	RequestID string `json:"requestId"`
	Op        string `json:"op"`
	Owner     string `json:"owner,omitempty"`
	Selector  string `json:"selector,omitempty"`

	Input   *siptunnel.CredentialInput `json:"input,omitempty"`
	Call    *CallRequest               `json:"call,omitempty"`
	Message *siptunnel.SIPMessageEvent `json:"message,omitempty"`
	DTMF    *DTMFRequest               `json:"dtmf,omitempty"`
}

// Error is a structured operation failure.
type Error struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

// Response answers exactly one Request. Successful result fields depend on the
// operation; no response contains a credential password.
type Response struct {
	RequestID string `json:"requestId"`
	OK        bool   `json:"ok"`
	Error     *Error `json:"error,omitempty"`

	Registration  *siptunnel.Credential      `json:"registration,omitempty"`
	Registrations []siptunnel.Credential     `json:"registrations,omitempty"`
	Call          *siptunnel.SIPCallEvent    `json:"call,omitempty"`
	Message       *siptunnel.SIPMessageEvent `json:"message,omitempty"`
}

// Event is an asynchronous owner-scoped call state or inbound MESSAGE.
type Event struct {
	EventID string `json:"eventId"`
	Owner   string `json:"owner"`

	Call    *siptunnel.SIPCallEvent    `json:"call,omitempty"`
	Message *siptunnel.SIPMessageEvent `json:"message,omitempty"`
}

// Envelope is the opaque document. Exactly one payload slot is present.
type Envelope struct {
	Protocol string    `json:"protocol"`
	Request  *Request  `json:"request,omitempty"`
	Response *Response `json:"response,omitempty"`
	Event    *Event    `json:"event,omitempty"`
}

// Encode validates and serializes an envelope.
func Encode(envelope Envelope) (string, error) {
	if err := Validate(envelope); err != nil {
		return "", err
	}
	data, err := json.Marshal(envelope)
	if err != nil {
		return "", err
	}
	if len(data) > MaxEnvelopeBytes {
		return "", fmt.Errorf("sip-bot envelope exceeds %d bytes", MaxEnvelopeBytes)
	}
	return string(data), nil
}

// Decode strictly decodes and validates one opaque document. Errors never
// quote the input, which can contain a registration password.
func Decode(raw string) (Envelope, error) {
	var zero Envelope
	if raw == "" || len(raw) > MaxEnvelopeBytes || !utf8.ValidString(raw) {
		return zero, errors.New("invalid sip-bot envelope size or encoding")
	}
	decoder := json.NewDecoder(strings.NewReader(raw))
	decoder.DisallowUnknownFields()
	var envelope Envelope
	if err := decoder.Decode(&envelope); err != nil {
		return zero, errors.New("invalid sip-bot envelope JSON")
	}
	if err := decoder.Decode(&struct{}{}); err != io.EOF {
		return zero, errors.New("sip-bot envelope must contain one JSON object")
	}
	if err := Validate(envelope); err != nil {
		return zero, err
	}
	return envelope, nil
}

// Validate checks the version, payload cardinality, and operation-specific
// fields without executing any business operation.
func Validate(envelope Envelope) error {
	if envelope.Protocol != Protocol {
		return errors.New("unsupported sip-bot protocol")
	}
	count := 0
	if envelope.Request != nil {
		count++
	}
	if envelope.Response != nil {
		count++
	}
	if envelope.Event != nil {
		count++
	}
	if count != 1 {
		return errors.New("exactly one sip-bot payload is required")
	}
	switch {
	case envelope.Request != nil:
		return validateRequest(envelope.Request)
	case envelope.Response != nil:
		return validateResponse(envelope.Response)
	default:
		return validateEvent(envelope.Event)
	}
}

func validateRequest(request *Request) error {
	if !validUUID(request.RequestID) || !validOperation(request.Op) {
		return errors.New("invalid sip-bot request id or operation")
	}
	backend := !strings.HasPrefix(request.Op, "browser.")
	if backend != validOwner(request.Owner) {
		return errors.New("sip-bot request owner is missing or not allowed")
	}
	if backend == false && request.Selector != "" {
		return errors.New("browser request cannot contain a registration selector")
	}

	var fields []bool
	for _, present := range []bool{request.Input != nil, request.Call != nil, request.Message != nil, request.DTMF != nil} {
		if present {
			fields = append(fields, true)
		}
	}
	allowed := ""
	switch request.Op {
	case OpRegistrationSave:
		allowed = "input"
	case OpBrowserDial:
		allowed = "call"
	case OpMessageSend:
		allowed = "message"
	case OpCallDTMF, OpBrowserDTMF:
		allowed = "dtmf"
	}
	actual := ""
	for index, present := range []bool{request.Input != nil, request.Call != nil, request.Message != nil, request.DTMF != nil} {
		if present {
			actual = []string{"input", "call", "message", "dtmf"}[index]
		}
	}
	if actual != allowed || len(fields) > 1 {
		return errors.New("sip-bot request fields do not match its operation")
	}
	if request.Op != OpRegistrationGet && request.Op != OpRegistrationDel && request.Selector != "" {
		return errors.New("registration selector is not valid for this operation")
	}
	if (request.Op == OpRegistrationGet || request.Op == OpRegistrationDel) && request.Selector == "" && request.Op == OpRegistrationDel {
		return errors.New("exact registration selector is required")
	}

	switch {
	case request.Call != nil:
		if !validUUID(request.Call.CallID) || request.Call.Target == "" || (request.Call.Kind != "voice" && request.Call.Kind != "video") {
			return errors.New("invalid call request")
		}
		if request.Op == OpBrowserDial && !validText(request.Call.CredentialID, 256) {
			return errors.New("browser dial requires a resolved credential")
		}
	case request.Message != nil:
		if !validUUID(request.Message.MessageId) || request.Message.CredentialId == "" || request.Message.Target == "" || request.Message.Text == "" {
			return errors.New("invalid message request")
		}
	case request.DTMF != nil:
		if !validUUID(request.DTMF.CallID) || !ValidDTMFDigit(request.DTMF.Digit) {
			return errors.New("invalid DTMF request")
		}
	case request.Input != nil:
		if request.Input.Server == "" || request.Input.Username == "" {
			return errors.New("registration server and username are required")
		}
	}
	return nil
}

func validateResponse(response *Response) error {
	if !validUUID(response.RequestID) {
		return errors.New("invalid sip-bot response id")
	}
	if response.OK == (response.Error != nil) {
		return errors.New("sip-bot response must have exactly one outcome")
	}
	if response.Error != nil && (response.Error.Code == "" || response.Error.Message == "") {
		return errors.New("invalid sip-bot error")
	}
	return nil
}

func validateEvent(event *Event) error {
	if !validUUID(event.EventID) || !validOwner(event.Owner) || (event.Call == nil) == (event.Message == nil) {
		return errors.New("invalid sip-bot event")
	}
	if event.Call != nil && !validUUID(event.Call.CallId) {
		return errors.New("invalid call event id")
	}
	if event.Message != nil && !validUUID(event.Message.MessageId) {
		return errors.New("invalid message event id")
	}
	return nil
}

func validOperation(op string) bool {
	switch op {
	case OpEventsSubscribe, OpEventsUnsubscribe, OpRegistrationList, OpRegistrationGet,
		OpRegistrationSave, OpRegistrationDel, OpMessageSend, OpCallDTMF, OpBrowserDial, OpBrowserDTMF:
		return true
	default:
		return false
	}
}

func validUUID(value string) bool {
	_, err := uuid.Parse(value)
	return err == nil
}

func validOwner(value string) bool { return validText(value, 256) }

func validText(value string, max int) bool {
	return value != "" && len(value) <= max && utf8.ValidString(value) && !strings.ContainsFunc(value, unicode.IsControl)
}

// ValidDTMFDigit reports whether value is exactly one supported key.
func ValidDTMFDigit(value string) bool {
	if len(value) != 1 {
		return false
	}
	return strings.ContainsRune("0123456789ABCD*#", rune(value[0]))
}
