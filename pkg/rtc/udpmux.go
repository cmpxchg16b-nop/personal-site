package rtc

import (
	"fmt"
	"net"
	"net/netip"
	"strings"

	"github.com/pion/ice/v4"
	"github.com/pion/webrtc/v4"
)

// UDPMux is one process-wide, dual-stack UDP socket shared by every Pion
// PeerConnection in that process. The configured public addresses replace the
// socket's private host-candidate addresses; deployments must publish the same
// UDP port one-to-one, without a proxy that hides the client's source address.
type UDPMux struct {
	mux       *ice.UniversalUDPMuxDefault
	publicIPs []string
}

// NewUDPMux listens on listenAddress and prepares publicIPs for advertisement
// as host candidates. A fixed port and at least one public IP are mandatory:
// an ephemeral socket cannot be republished reliably after a process restart.
func NewUDPMux(listenAddress string, publicIPs []string) (*UDPMux, error) {
	if strings.TrimSpace(listenAddress) == "" {
		return nil, fmt.Errorf("rtc: WebRTC UDP mux listen address is required")
	}
	addresses, err := normalizePublicIPs(publicIPs)
	if err != nil {
		return nil, err
	}
	listen, err := net.ResolveUDPAddr("udp", listenAddress)
	if err != nil {
		return nil, fmt.Errorf("rtc: resolve WebRTC UDP mux listen address: %w", err)
	}
	if listen.Port == 0 {
		return nil, fmt.Errorf("rtc: WebRTC UDP mux listen port must be fixed and non-zero")
	}
	connection, err := net.ListenUDP("udp", listen)
	if err != nil {
		return nil, fmt.Errorf("rtc: listen for WebRTC UDP mux traffic: %w", err)
	}
	return &UDPMux{
		mux: ice.NewUniversalUDPMuxDefault(ice.UniversalUDPMuxParams{
			UDPConn: connection,
		}),
		publicIPs: addresses,
	}, nil
}

// SettingEngine returns a fresh SettingEngine backed by the same mux. Each
// caller can still apply its own DTLS role without mutating another peer's
// settings. A nil receiver returns an unconfigured engine for local-only use.
func (m *UDPMux) SettingEngine() webrtc.SettingEngine {
	var settings webrtc.SettingEngine
	if m == nil {
		return settings
	}
	settings.SetICEUDPMux(m.mux)
	settings.SetNAT1To1IPs(append([]string(nil), m.publicIPs...), webrtc.ICECandidateTypeHost)
	settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	return settings
}

// LocalAddr reports the mux's actual UDP listening address.
func (m *UDPMux) LocalAddr() net.Addr {
	if m == nil || m.mux == nil {
		return nil
	}
	return m.mux.LocalAddr()
}

// Close closes the mux and its underlying UDP socket. Existing peer
// connections lose their transport; a replacement process must create a new
// mux and negotiate fresh sessions.
func (m *UDPMux) Close() error {
	if m == nil || m.mux == nil {
		return nil
	}
	return m.mux.Close()
}

func normalizePublicIPs(input []string) ([]string, error) {
	if len(input) == 0 {
		return nil, fmt.Errorf("rtc: at least one WebRTC public IP is required")
	}
	output := make([]string, 0, len(input))
	seen := make(map[netip.Addr]struct{}, len(input))
	for _, raw := range input {
		address, err := netip.ParseAddr(strings.TrimSpace(raw))
		if err != nil || address.Zone() != "" || address.IsUnspecified() || address.IsMulticast() {
			return nil, fmt.Errorf("rtc: invalid WebRTC public IP %q", raw)
		}
		address = address.Unmap()
		if _, exists := seen[address]; exists {
			continue
		}
		seen[address] = struct{}{}
		output = append(output, address.String())
	}
	return output, nil
}
