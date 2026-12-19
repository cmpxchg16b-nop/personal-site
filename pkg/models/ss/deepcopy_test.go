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
	endpoint := EPAddr{UserId: "user", UserSessionId: "session"}
	original := &SignallingEvent{
		InReplyTo: &replyTo,
		C2SEv: &ClientToSSEv{
			Register: &ClientToSSRegEv{Visible: &visible},
			SIPCall: &SIPCallEvent{
				SessionDesc:     &webrtc.SessionDescription{SDP: "original-sdp"},
				RTCICECandidate: &webrtc.ICECandidateInit{SDPMid: &mid, SDPMLineIndex: &line},
			},
		},
		S2CEv: &SSToClientEv{
			Endpoint:             &endpoint,
			RegisterResult:       &RegisterResult{Visible: &visible},
			ChannelMbsListResult: &SSToClientChannelMbsListResult{Members: []SubscriberId{"alice", "bob"}},
			ChannelListResult:    &SSToClientChannelListResult{Channels: []ChannelId{WellKnownChIdMain}},
		},
		C2CEv: &ClientToClientEv{
			SessionDesc: &webrtc.SessionDescription{SDP: "c2c-sdp"},
			Call: &ClientToClientCallEv{ChatControl: &ClientToClientCallChatControl{
				Sip: &ClientToClientCallSip{Response: &ClientToClientCallSipResponse{Phrase: "original"}},
			}},
		},
		Broadcast: &BroadcastEv{ARP: &ARPEv{EPAddr: &endpoint}},
	}
	clone := original.DeepCopy()
	if clone == original || !reflect.DeepEqual(clone, original) {
		t.Fatalf("DeepCopy = %+v, want an independent equal event", clone)
	}

	*clone.InReplyTo = "changed"
	*clone.C2SEv.Register.Visible = false
	clone.C2SEv.SIPCall.SessionDesc.SDP = "changed"
	*clone.C2SEv.SIPCall.RTCICECandidate.SDPMid = "changed"
	*clone.C2SEv.SIPCall.RTCICECandidate.SDPMLineIndex = 9
	*clone.S2CEv.RegisterResult.Visible = false
	clone.S2CEv.Endpoint.UserId = "changed"
	clone.S2CEv.ChannelMbsListResult.Members[0] = "changed"
	clone.S2CEv.ChannelListResult.Channels[0] = "changed"
	clone.C2CEv.SessionDesc.SDP = "changed"
	clone.C2CEv.Call.ChatControl.Sip.Response.Phrase = "changed"
	clone.Broadcast.ARP.EPAddr.UserId = "changed"

	if *original.InReplyTo != "original-reply" || !*original.C2SEv.Register.Visible ||
		original.C2SEv.SIPCall.SessionDesc.SDP != "original-sdp" ||
		*original.C2SEv.SIPCall.RTCICECandidate.SDPMid != "0" ||
		*original.C2SEv.SIPCall.RTCICECandidate.SDPMLineIndex != 1 ||
		!*original.S2CEv.RegisterResult.Visible || original.S2CEv.Endpoint.UserId != "user" ||
		original.S2CEv.ChannelMbsListResult.Members[0] != "alice" ||
		original.S2CEv.ChannelListResult.Channels[0] != WellKnownChIdMain ||
		original.C2CEv.SessionDesc.SDP != "c2c-sdp" ||
		original.C2CEv.Call.ChatControl.Sip.Response.Phrase != "original" ||
		original.Broadcast.ARP.EPAddr.UserId != "user" {
		t.Fatalf("DeepCopy mutations leaked into original: %+v", original)
	}
	if (*SignallingEvent)(nil).DeepCopy() != nil {
		t.Fatal("nil DeepCopy returned a non-nil event")
	}
}
