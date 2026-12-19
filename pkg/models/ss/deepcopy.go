package ss

import (
	"slices"

	"github.com/pion/webrtc/v4"
)

// DeepCopy returns a completely independent copy of a signalling event. Go
// components must modify only their private copy, keeping received packets
// immutable for callers, pending queues, and alternate transport paths.
func (ev *SignallingEvent) DeepCopy() *SignallingEvent {
	if ev == nil {
		return nil
	}
	out := *ev
	out.InReplyTo = copyPtr(ev.InReplyTo)
	out.C2SEv = deepCopyC2S(ev.C2SEv)
	out.S2CEv = deepCopyS2C(ev.S2CEv)
	out.C2CEv = deepCopyC2C(ev.C2CEv)
	if ev.Broadcast != nil {
		broadcast := *ev.Broadcast
		broadcast.ARP = copyPtr(ev.Broadcast.ARP)
		if broadcast.ARP != nil {
			broadcast.ARP.EPAddr = copyPtr(ev.Broadcast.ARP.EPAddr)
		}
		out.Broadcast = &broadcast
	}
	return &out
}

func copyPtr[T any](p *T) *T {
	if p == nil {
		return nil
	}
	out := *p
	return &out
}

func deepCopyC2S(ev *ClientToSSEv) *ClientToSSEv {
	if ev == nil {
		return nil
	}
	out := *ev
	out.Register = copyPtr(ev.Register)
	if out.Register != nil {
		out.Register.Visible = copyPtr(ev.Register.Visible)
	}
	out.UserProfileQuery = copyPtr(ev.UserProfileQuery)
	out.ChannelKeepAlive = copyPtr(ev.ChannelKeepAlive)
	out.ChannelProfileQuery = copyPtr(ev.ChannelProfileQuery)
	out.Ping = copyPtr(ev.Ping)
	out.ListChannelMembers = copyPtr(ev.ListChannelMembers)
	out.ListChannels = copyPtr(ev.ListChannels)
	out.SIPCall = deepCopySIPCall(ev.SIPCall)
	out.SIPMessage = copyPtr(ev.SIPMessage)
	return &out
}

func deepCopyS2C(ev *SSToClientEv) *SSToClientEv {
	if ev == nil {
		return nil
	}
	out := *ev
	out.Endpoint = copyPtr(ev.Endpoint)
	out.Err = copyPtr(ev.Err)
	out.RegisterResult = copyPtr(ev.RegisterResult)
	if out.RegisterResult != nil {
		out.RegisterResult.Visible = copyPtr(ev.RegisterResult.Visible)
	}
	out.Profile = copyPtr(ev.Profile)
	out.ChannelProfile = copyPtr(ev.ChannelProfile)
	out.Pong = copyPtr(ev.Pong)
	out.ChannelMbsListResult = copyPtr(ev.ChannelMbsListResult)
	if out.ChannelMbsListResult != nil {
		out.ChannelMbsListResult.Members = slices.Clone(ev.ChannelMbsListResult.Members)
	}
	out.ChannelListResult = copyPtr(ev.ChannelListResult)
	if out.ChannelListResult != nil {
		out.ChannelListResult.Channels = slices.Clone(ev.ChannelListResult.Channels)
	}
	out.SIPCall = deepCopySIPCall(ev.SIPCall)
	out.SIPMessage = copyPtr(ev.SIPMessage)
	return &out
}

func deepCopyC2C(ev *ClientToClientEv) *ClientToClientEv {
	if ev == nil {
		return nil
	}
	out := *ev
	out.SessionDesc = copyPtr(ev.SessionDesc)
	out.RTCICECandidate = deepCopyICECandidate(ev.RTCICECandidate)
	out.Call = deepCopyCall(ev.Call)
	out.Ping = copyPtr(ev.Ping)
	out.Pong = copyPtr(ev.Pong)
	return &out
}

func deepCopySIPCall(ev *SIPCallEvent) *SIPCallEvent {
	out := copyPtr(ev)
	if out != nil {
		out.SessionDesc = copyPtr(ev.SessionDesc)
		out.RTCICECandidate = deepCopyICECandidate(ev.RTCICECandidate)
	}
	return out
}

func deepCopyICECandidate(ev *webrtc.ICECandidateInit) *webrtc.ICECandidateInit {
	out := copyPtr(ev)
	if out != nil {
		out.SDPMid = copyPtr(ev.SDPMid)
		out.SDPMLineIndex = copyPtr(ev.SDPMLineIndex)
	}
	return out
}

func deepCopyCall(ev *ClientToClientCallEv) *ClientToClientCallEv {
	out := copyPtr(ev)
	if out == nil {
		return nil
	}
	out.ChatControl = copyPtr(ev.ChatControl)
	if out.ChatControl != nil {
		out.ChatControl.Sip = deepCopyCallSIP(ev.ChatControl.Sip)
	}
	out.Sip = deepCopyCallSIP(ev.Sip)
	return out
}

// DeepCopy returns an independent call payload for address normalization.
func (ev *ClientToClientCallEv) DeepCopy() *ClientToClientCallEv {
	return deepCopyCall(ev)
}

func deepCopyCallSIP(ev *ClientToClientCallSip) *ClientToClientCallSip {
	out := copyPtr(ev)
	if out != nil {
		out.Response = copyPtr(ev.Response)
	}
	return out
}
