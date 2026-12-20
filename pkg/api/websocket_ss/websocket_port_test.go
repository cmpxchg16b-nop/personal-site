package websocket_ss

import (
	"reflect"
	"testing"

	"personal-site/pkg/models/ss"
)

func TestWebSocketPortNormalizeUsesInjectedIdentity(t *testing.T) {
	identity := ss.EPAddr{UserId: "real-user", UserSessionId: "real-session", LinkId: "real-link"}
	port := NewWebSocketPort(nil, identity, "real-name", "real-identity", 0)
	if port.identity != identity || port.username != "real-name" || port.queue == nil {
		t.Fatalf("constructed port = %+v, want injected identity and a queue", port)
	}
	forged := ss.EPAddr{UserId: "forged-user", UserSessionId: "forged-session", LinkId: "forged-link"}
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
	if got := port.Normalize(request); got.Broadcast.ARP.EPAddr == nil || *got.Broadcast.ARP.EPAddr != identity {
		t.Fatalf("ARP request did not stamp the authenticated sender epAddr: %+v", got)
	}
}

// TestWebSocketPortNormalizeStampsIdentityNamespace checks that in an
// identity namespace the session's identity replaces a client-claimed
// registration id and c2c source, the way it replaces the envelope's From —
// while an ordinary channel keeps its client-chosen subscriber ids.
func TestWebSocketPortNormalizeStampsIdentityNamespace(t *testing.T) {
	identity := ss.EPAddr{UserId: "real-user", UserSessionId: "real-session", LinkId: "real-link"}
	port := NewWebSocketPort(nil, identity, "real-name", "real-identity", 0)
	original := &ss.SignallingEvent{
		From:  ss.EPAddr{UserId: "forged-user", UserSessionId: "forged-session", LinkId: "forged-link"},
		MsgId: "event",
		C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
			ChannelId: ss.WellKnownChIdSIP, SubscriberId: "forged-subscriber", Username: "forged-name",
		}},
		C2CEv: &ss.ClientToClientEv{
			ChannelId: ss.WellKnownChIdSIP, FromSubscriber: "forged-source", ToSubscriber: "service",
		},
	}
	before := original.DeepCopy()
	normalized := port.Normalize(original)
	if normalized.C2SEv.Register.SubscriberId != "real-identity" ||
		normalized.C2SEv.Register.Username != "real-name" ||
		normalized.C2CEv.FromSubscriber != "real-identity" ||
		normalized.C2CEv.FromUserId != "real-user" ||
		normalized.C2CEv.ToSubscriber != "service" {
		t.Fatalf("normalized identity-channel event = %+v, want the session identity as source", normalized)
	}
	if !reflect.DeepEqual(original, before) {
		t.Fatalf("Normalize mutated input: got %+v, want %+v", original, before)
	}

	sipBot := original.DeepCopy()
	sipBot.C2SEv.Register.ChannelId = ss.WellKnownChIdSIPBot
	sipBot.C2CEv.ChannelId = ss.WellKnownChIdSIPBot
	normalized = port.Normalize(sipBot)
	if normalized.C2SEv.Register.SubscriberId != "real-identity" || normalized.C2CEv.FromSubscriber != "real-identity" {
		t.Fatalf("normalized sip-bot identity-channel event = %+v, want the session identity as source", normalized)
	}

	// The main channel keeps client-chosen subscriber ids.
	main := original.DeepCopy()
	main.C2SEv.Register.ChannelId = ss.WellKnownChIdMain
	main.C2CEv.ChannelId = ss.WellKnownChIdMain
	normalized = port.Normalize(main)
	if normalized.C2SEv.Register.SubscriberId != "forged-subscriber" ||
		normalized.C2CEv.FromSubscriber != "forged-source" {
		t.Fatalf("normalized main-channel event = %+v, want client-chosen ids untouched", normalized)
	}
}

func TestPortLinkIDUsesInjectedValue(t *testing.T) {
	wsAddr := ss.EPAddr{UserId: "user", UserSessionId: "session", LinkId: "ws-link"}
	ws := NewWebSocketPort(nil, wsAddr, "user", "", 0)
	if got := ws.LinkId(); got != wsAddr.LinkId || ws.Endpoint().LinkId != wsAddr.LinkId {
		t.Fatalf("WebSocket Port link = %q (endpoint %+v), want %q", got, ws.Endpoint(), wsAddr.LinkId)
	}

	channelAddr := ss.EPAddr{ServiceId: "service", LinkId: "channel-link"}
	channel := NewChannelPort(channelAddr, make(chan *ss.SignallingEvent, 1), make(chan *ss.SignallingEvent))
	if got := channel.LinkId(); got != channelAddr.LinkId || channel.EPAddr().LinkId != channelAddr.LinkId {
		t.Fatalf("Channel Port link = %q (endpoint %+v), want %q", got, channel.EPAddr(), channelAddr.LinkId)
	}
}

func TestPortLinkIDGeneratedNonEmptyAndUnique(t *testing.T) {
	wsAddr := ss.EPAddr{UserId: "user", UserSessionId: "session"}
	wsA := NewWebSocketPort(nil, wsAddr, "user", "", 0)
	wsB := NewWebSocketPort(nil, wsAddr, "user", "", 0)
	if wsA.LinkId() == "" || wsB.LinkId() == "" || wsA.LinkId() == wsB.LinkId() {
		t.Fatalf("generated WebSocket links = %q and %q, want non-empty distinct values", wsA.LinkId(), wsB.LinkId())
	}

	channelAddr := ss.EPAddr{ServiceId: "service"}
	channelA := NewChannelPort(channelAddr, make(chan *ss.SignallingEvent, 1), make(chan *ss.SignallingEvent))
	channelB := NewChannelPort(channelAddr, make(chan *ss.SignallingEvent, 1), make(chan *ss.SignallingEvent))
	if channelA.LinkId() == "" || channelB.LinkId() == "" || channelA.LinkId() == channelB.LinkId() {
		t.Fatalf("generated Channel links = %q and %q, want non-empty distinct values", channelA.LinkId(), channelB.LinkId())
	}
}
