package websocket_ss

import (
	"reflect"
	"testing"

	"personal-site/pkg/models/ss"
)

func TestWebSocketPortNormalizeUsesInjectedIdentity(t *testing.T) {
	identity := ss.EPAddr{UserId: "real-user", UserSessionId: "real-session"}
	port := NewWebSocketPort(nil, identity, "real-name", 0)
	if port.identity != identity || port.username != "real-name" || port.queue == nil {
		t.Fatalf("constructed port = %+v, want injected identity and a queue", port)
	}
	forged := ss.EPAddr{UserId: "forged-user", UserSessionId: "forged-session"}
	original := &ss.SignallingEvent{
		From:  forged,
		MsgId: "event",
		C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{Username: "forged-name"}},
		S2CEv: &ss.SSToClientEv{Pong: &ss.PingPongMsg{PingId: "forged-pong"}},
		Broadcast: &ss.BroadcastEv{ARP: &ss.ARPEv{
			Operation: ss.ARPOperationReply, ChannelId: ss.WellKnownChIdMain,
			SubscriberId: "self", EPAddr: &forged,
		}},
	}
	before := original.DeepCopy()
	normalized := port.Normalize(original)
	if normalized == original || normalized.From != identity || normalized.S2CEv != nil ||
		normalized.C2SEv.Register.Username != "real-name" ||
		normalized.Broadcast.ARP.EPAddr == nil || *normalized.Broadcast.ARP.EPAddr != identity {
		t.Fatalf("normalized event = %+v, want injected identity on a private copy", normalized)
	}
	if !reflect.DeepEqual(original, before) {
		t.Fatalf("Normalize mutated input: got %+v, want %+v", original, before)
	}

	request := original.DeepCopy()
	request.Broadcast.ARP.Operation = ss.ARPOperationRequest
	if got := port.Normalize(request); got.Broadcast.ARP.EPAddr != nil {
		t.Fatalf("ARP request retained forged epAddr: %+v", got)
	}
}
