package main

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"personal-site/pkg/models/serverconfig"
	"personal-site/pkg/models/ss"
	"personal-site/pkg/rtc"
	"personal-site/pkg/sipbridge"
	"personal-site/pkg/sipregistration"
	"personal-site/pkg/siptunnel"
)

// SipCmd runs the user-level SIP service as an independent process: every
// user's SIP credentials and REGISTER lifecycle, outbound and inbound calls,
// pager-mode MESSAGEs, and the browser WebRTC answerers with their RTP relay.
// It is an ordinary signalling client of the main process's /api/ss/ws and
// reaches browsers only through opaque c2c payloads in the invisible sip
// channel (docs/user-sip-tunnel-design.md); the main process is a pipe.
type SipCmd struct {
	ConfigXML                 string   `name:"config-xml" help:"Path to this service's independent serverConfig XML document." env:"CONFIG_XML" type:"existingfile" required:""`
	WebRTCUDPMuxListenAddress string   `name:"webrtc-udp-mux-listen-address" help:"Fixed dual-stack UDP listen address shared by this service's browser WebRTC sessions." required:""`
	WebRTCPublicIPs           []string `name:"webrtc-public-ip" help:"Public IPv4 or IPv6 address advertised as this service's host candidate; repeat for dual stack." required:""`
}

func (cmd *SipCmd) Run(cli *CLI) error {
	cfg, err := serverconfig.LoadServerConfig(cmd.ConfigXML)
	if err != nil {
		return fmt.Errorf("sip: load independent config: %w", err)
	}
	if cfg.UserSip == nil || cfg.UserSip.URL == "" || cfg.UserSip.JWT == "" {
		return fmt.Errorf("sip: independent config must contain a userSip with non-empty url and jwt")
	}
	if err := checkSipServiceToken(cfg.UserSip.JWT); err != nil {
		return err
	}
	keepAliveInterval, err := serverconfig.ParseDuration(cfg.UserSip.KeepAliveInterval, siptunnel.DefaultKeepAliveInterval)
	if err != nil {
		return fmt.Errorf("sip: keepAliveInterval: %w", err)
	}
	replyTimeout, err := serverconfig.ParseDuration(cfg.UserSip.ReplyTimeout, siptunnel.DefaultReplyTimeout)
	if err != nil {
		return fmt.Errorf("sip: replyTimeout: %w", err)
	}
	reconnectInterval, err := serverconfig.ParseDuration(cfg.UserSip.ReconnectInterval, defaultBotReconnectInterval)
	if err != nil {
		return fmt.Errorf("sip: reconnectInterval: %w", err)
	}
	pingInterval, err := serverconfig.ParseDuration(cfg.UserSip.PingInterval, siptunnel.DefaultPingInterval)
	if err != nil {
		return fmt.Errorf("sip: pingInterval: %w", err)
	}
	pongTimeout, err := serverconfig.ParseDuration(cfg.UserSip.PongTimeout, siptunnel.DefaultPongTimeout)
	if err != nil {
		return fmt.Errorf("sip: pongTimeout: %w", err)
	}

	mux, err := rtc.NewUDPMux(cmd.WebRTCUDPMuxListenAddress, cmd.WebRTCPublicIPs)
	if err != nil {
		return fmt.Errorf("sip: configure WebRTC UDP mux: %w", err)
	}
	defer mux.Close()
	ctx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSignals()

	// The manager owns the credentials, their REGISTER workers and the AOR
	// routing table; the service owns calls and MESSAGEs; the tunnel client
	// is the only way either reaches a browser.
	manager := sipregistration.NewManager(logger)
	defer manager.Close()
	service := sipregistration.NewService(manager, logger, sipregistration.WithUDPMux(mux))
	tunnel := siptunnel.NewClient(siptunnel.Config{
		URL:               cfg.UserSip.URL,
		Token:             cfg.UserSip.JWT,
		Logger:            logger,
		KeepAliveInterval: keepAliveInterval,
		ReplyTimeout:      replyTimeout,
		PingInterval:      pingInterval,
		PongTimeout:       pongTimeout,
	})
	service.SetBridge(tunnel)
	botConn := sipbridge.NewConn(sipbridge.Config{
		URL: cfg.UserSip.URL, Token: cfg.UserSip.JWT, ChannelID: ss.WellKnownChIdSIPBot,
		SelfID: siptunnel.ServiceSubscriberID, PeerUserID: sipbridge.AdapterUserID,
		PeerSubscriberID: sipbridge.AdapterSubscriberID, Logger: logger,
		KeepAliveInterval: keepAliveInterval, ReplyTimeout: replyTimeout,
	})
	botServer := sipregistration.NewBotServer(manager, service, botConn, logger)
	tunnel.SetHandler(&sipTunnelHandler{
		service:     service,
		credentials: sipregistration.NewCredentialAuthority(manager),
	})

	go func() {
		var lostSince time.Time
		for ctx.Err() == nil {
			err := tunnel.Run(ctx)
			if ctx.Err() != nil {
				return
			}
			if lostSince.IsZero() {
				lostSince = time.Now()
			}
			logger.Warn("sip: signalling connection ended, reconnecting", "err", err, "retryIn", reconnectInterval)
			select {
			case <-time.After(reconnectInterval):
			case <-ctx.Done():
				return
			}
			// A connection lost for longer than the liveness deadline ends
			// every delivery: no browser can be reached any more, and their
			// calls must not linger on the SIP side.
			if time.Since(lostSince) >= pongTimeout {
				tunnel.DropDeliveries()
				lostSince = time.Time{}
			}
		}
	}()
	go func() {
		for ctx.Err() == nil {
			err := botServer.Run(ctx)
			if ctx.Err() != nil {
				return
			}
			logger.Warn("sip: bot bridge ended, reconnecting", "err", err, "retryIn", reconnectInterval)
			select {
			case <-time.After(reconnectInterval):
			case <-ctx.Done():
				return
			}
		}
	}()
	logger.Info("sip running as an independent process",
		"configXML", cmd.ConfigXML,
		"url", cfg.UserSip.URL,
		"udpMux", mux.LocalAddr(),
		"publicIPs", cmd.WebRTCPublicIPs)
	<-ctx.Done()
	logger.Info("sip shutting down")
	return nil
}

// sipTunnelHandler composes the SIP service and the credential authority into
// the tunnel's Handler.
type sipTunnelHandler struct {
	service     *sipregistration.Service
	credentials *sipregistration.CredentialAuthority
}

func (h *sipTunnelHandler) HandleSIP(userID ss.UserId, deliveryID string, call *siptunnel.SIPCallEvent, message *siptunnel.SIPMessageEvent) {
	h.service.HandleSIP(userID, deliveryID, call, message)
}

func (h *sipTunnelHandler) SIPDisconnected(deliveryID string) {
	h.service.SIPDisconnected(deliveryID)
}

func (h *sipTunnelHandler) HandleCredentials(userID ss.UserId, request *siptunnel.CredentialRequest) *siptunnel.CredentialResponse {
	return h.credentials.HandleCredentials(userID, request)
}

// checkSipServiceToken verifies the configured token's subject before the
// process starts serving. The transport derives the service's subscriber id
// in the sip channel from the authenticated session and browsers authenticate
// the service by that identity, so a token with any other subject would make
// every service event untrustworthy. The signature itself is the main
// process's business; only the claims are read here.
func checkSipServiceToken(token string) error {
	return checkStaticSessionToken(token, siptunnel.ServiceUserID, "sip")
}

// checkStaticSessionToken checks a machine token's subject and expiry before
// serving. Signature verification remains the main process's responsibility.
func checkStaticSessionToken(token string, wantSubject ss.UserId, command string) error {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return fmt.Errorf("%s: the machine jwt is not a JWT", command)
	}
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return fmt.Errorf("%s: the machine jwt payload is not base64url: %w", command, err)
	}
	var claims struct {
		Subject string `json:"sub"`
		Expiry  int64  `json:"exp"`
	}
	if err := json.Unmarshal(payload, &claims); err != nil {
		return fmt.Errorf("%s: the machine jwt payload is not JSON: %w", command, err)
	}
	if ss.UserId(claims.Subject) != wantSubject {
		return fmt.Errorf("%s: the machine jwt must be signed with --sub %s (got %q)", command, wantSubject, claims.Subject)
	}
	if claims.Expiry != 0 && time.Now().Unix() >= claims.Expiry {
		return fmt.Errorf("%s: the machine jwt expired at %s", command, time.Unix(claims.Expiry, 0).UTC().Format(time.RFC3339))
	}
	return nil
}
