package sipbridge

import (
	"strings"
	"testing"

	"github.com/google/uuid"

	"personal-site/pkg/siptunnel"
)

func validRequest() Request {
	return Request{RequestID: uuid.NewString(), Op: OpRegistrationList, Owner: "visitor:alice"}
}

func TestWireRoundTrip(t *testing.T) {
	request := validRequest()
	raw, err := Encode(Envelope{Protocol: Protocol, Request: &request})
	if err != nil {
		t.Fatal(err)
	}
	decoded, err := Decode(raw)
	if err != nil || decoded.Request == nil || decoded.Request.Owner != "visitor:alice" {
		t.Fatalf("Decode = %+v, %v", decoded, err)
	}

	response := Response{RequestID: request.RequestID, OK: true, Registrations: []siptunnel.Credential{}}
	raw, err = Encode(Envelope{Protocol: Protocol, Response: &response})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Decode(raw); err != nil {
		t.Fatal(err)
	}

	event := Event{EventID: uuid.NewString(), Owner: request.Owner, Call: &siptunnel.SIPCallEvent{CallId: uuid.NewString(), State: "accepted"}}
	raw, err = Encode(Envelope{Protocol: Protocol, Event: &event})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Decode(raw); err != nil {
		t.Fatal(err)
	}
}

func TestWireRejectsMalformedAndCrossChannelInput(t *testing.T) {
	request := validRequest()
	valid, err := Encode(Envelope{Protocol: Protocol, Request: &request})
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name string
		raw  string
	}{
		{"version", strings.Replace(valid, Protocol, "sip-bot/v2", 1)},
		{"unknown field", strings.Replace(valid, `"owner":"visitor:alice"`, `"owner":"visitor:alice","unknown":true`, 1)},
		{"trailing", valid + `{}`},
		{"not json", `{`},
		{"empty", ""},
		{"oversize", strings.Repeat(" ", MaxEnvelopeBytes+1)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := Decode(tc.raw); err == nil {
				t.Fatal("Decode succeeded, want a rejection")
			}
		})
	}

	for _, mutate := range []func(*Request){
		func(r *Request) { r.RequestID = "not-a-uuid" },
		func(r *Request) { r.Owner = "" },
		func(r *Request) { r.Op = "unknown" },
		func(r *Request) { r.Op = OpRegistrationDel },
		func(r *Request) { r.Op = OpBrowserDial },
		func(r *Request) {
			r.Op = OpBrowserDial
			r.Owner = ""
			r.Call = &CallRequest{CallID: uuid.NewString(), Target: "2002", Kind: "voice"}
		},
		func(r *Request) {
			r.Op = OpBrowserDTMF
			r.Owner = ""
			r.DTMF = &DTMFRequest{CallID: uuid.NewString(), Digit: "1"}
			r.Message = &siptunnel.SIPMessageEvent{}
		},
		func(r *Request) { r.Op = OpCallDTMF; r.DTMF = &DTMFRequest{CallID: uuid.NewString(), Digit: "1;drop"} },
	} {
		mutate(&request)
		if _, err := Encode(Envelope{Protocol: Protocol, Request: &request}); err == nil {
			t.Fatalf("Encode accepted invalid request %+v", request)
		}
		request = validRequest()
	}
}

func TestWireAcceptsBrowserOperationsWithoutDelegatedOwner(t *testing.T) {
	for _, request := range []Request{
		{RequestID: uuid.NewString(), Op: OpBrowserDial, Call: &CallRequest{CallID: uuid.NewString(), CredentialID: "credential-one", Target: "2002", Kind: "video"}},
		{RequestID: uuid.NewString(), Op: OpBrowserDTMF, DTMF: &DTMFRequest{CallID: uuid.NewString(), Digit: "#"}},
	} {
		raw, err := Encode(Envelope{Protocol: Protocol, Request: &request})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := Decode(raw); err != nil {
			t.Fatal(err)
		}
	}
}

func TestResponseOutcomeAndEventCardinality(t *testing.T) {
	id := uuid.NewString()
	for _, response := range []Response{
		{RequestID: id},
		{RequestID: id, OK: true, Error: &Error{Code: ErrorInternal, Message: "x"}},
		{RequestID: id, Error: &Error{Code: "", Message: "x"}},
	} {
		if _, err := Encode(Envelope{Protocol: Protocol, Response: &response}); err == nil {
			t.Fatalf("Encode accepted invalid response %+v", response)
		}
	}
	for _, event := range []Event{
		{EventID: uuid.NewString(), Owner: "visitor:alice"},
		{EventID: uuid.NewString(), Owner: "visitor:alice", Call: &siptunnel.SIPCallEvent{CallId: uuid.NewString()}, Message: &siptunnel.SIPMessageEvent{MessageId: uuid.NewString()}},
	} {
		if _, err := Encode(Envelope{Protocol: Protocol, Event: &event}); err == nil {
			t.Fatalf("Encode accepted invalid event %+v", event)
		}
	}
}
