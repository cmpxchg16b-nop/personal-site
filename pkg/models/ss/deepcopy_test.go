package ss

import (
	"reflect"
	"testing"

	"github.com/pion/webrtc/v4"
)

func TestSignallingEventDeepCopy(t *testing.T) {
	visible := true
	mid := "0"
	line := uint16(1)
	replyTo := MsgId("original-reply")
	endpoint := testUserAddr("user", "session", "link-user-session")
	original := &SignallingEvent{
		InReplyTo: &replyTo,
		C2SEv: &ClientToSSEv{
			Register: &ClientToSSRegEv{Visible: &visible},
		},
		S2CEv: &SSToClientEv{
			Endpoint:             &endpoint,
			RegisterResult:       &RegisterResult{Visible: &visible},
			ChannelMbsListResult: &SSToClientChannelMbsListResult{Members: []SubscriberId{"alice", "bob"}},
			ChannelListResult:    &SSToClientChannelListResult{Channels: []ChannelId{WellKnownChIdMain}},
		},
		C2CEv: &ClientToClientEv{
			SessionDesc: &webrtc.SessionDescription{SDP: "c2c-sdp"},
			RTCICECandidate: &webrtc.ICECandidateInit{
				Candidate: "candidate:1 1 udp 1 192.0.2.1 9 typ host", SDPMid: &mid, SDPMLineIndex: &line,
			},
			Call: &ClientToClientCallEv{ChatControl: &ClientToClientCallChatControl{
				Sip: &ClientToClientCallSip{Response: &ClientToClientCallSipResponse{Phrase: "original"}},
			}},
			Opaque: `{"deliveryId":"original"}`,
		},
		Broadcast: &BroadcastEv{ARP: &ARPEv{EPAddr: &endpoint}},
		ICMP: &ICMPEv{Error: &ICMPErrorEv{Original: ICMPOriginalHeader{
			MsgId: "original-expired", From: endpoint, To: testProviderAddr, TTL: 0,
		}}},
	}
	clone := original.DeepCopy()
	if clone == original || !reflect.DeepEqual(clone, original) {
		t.Fatalf("DeepCopy = %+v, want an independent equal event", clone)
	}

	*clone.InReplyTo = "changed"
	*clone.C2SEv.Register.Visible = false
	*clone.S2CEv.RegisterResult.Visible = false
	clone.S2CEv.Endpoint.UserId = "changed"
	clone.S2CEv.ChannelMbsListResult.Members[0] = "changed"
	clone.S2CEv.ChannelListResult.Channels[0] = "changed"
	clone.C2CEv.SessionDesc.SDP = "changed"
	*clone.C2CEv.RTCICECandidate.SDPMid = "changed"
	*clone.C2CEv.RTCICECandidate.SDPMLineIndex = 9
	clone.C2CEv.RTCICECandidate.Candidate = "changed"
	clone.C2CEv.Call.ChatControl.Sip.Response.Phrase = "changed"
	clone.C2CEv.Opaque = "changed"
	clone.Broadcast.ARP.EPAddr.UserId = "changed"
	clone.ICMP.Error.Original.MsgId = "changed"
	clone.ICMP.Error.Original.From.UserId = "changed"

	if *original.InReplyTo != "original-reply" || !*original.C2SEv.Register.Visible ||
		!*original.S2CEv.RegisterResult.Visible || original.S2CEv.Endpoint.UserId != "user" ||
		original.S2CEv.ChannelMbsListResult.Members[0] != "alice" ||
		original.S2CEv.ChannelListResult.Channels[0] != WellKnownChIdMain ||
		original.C2CEv.SessionDesc.SDP != "c2c-sdp" ||
		*original.C2CEv.RTCICECandidate.SDPMid != "0" ||
		*original.C2CEv.RTCICECandidate.SDPMLineIndex != 1 ||
		original.C2CEv.RTCICECandidate.Candidate != "candidate:1 1 udp 1 192.0.2.1 9 typ host" ||
		original.C2CEv.Call.ChatControl.Sip.Response.Phrase != "original" ||
		original.C2CEv.Opaque != `{"deliveryId":"original"}` ||
		original.Broadcast.ARP.EPAddr.UserId != "user" ||
		original.ICMP.Error.Original.MsgId != "original-expired" ||
		original.ICMP.Error.Original.From.UserId != "user" {
		t.Fatalf("DeepCopy mutations leaked into original: %+v", original)
	}
	if (*SignallingEvent)(nil).DeepCopy() != nil {
		t.Fatal("nil DeepCopy returned a non-nil event")
	}
}
