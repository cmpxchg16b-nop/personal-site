// Package sipbot is the chat-facing adapter of user-sip. It contains no SIP
// client, registrar, SDP, codec, RTP relay, or credential store. Chat commands
// become sip-bot/v1 operations; the originating browser executes external calls
// through user-sip, and incoming SIP MESSAGE events are rendered back as chat.
package sipbot

import (
	"log/slog"

	"personal-site/pkg/rtc"
	"personal-site/pkg/rtc/msg_handler"
)

// Configuration configures only the adapter's diagnostics.
type Configuration struct {
	Logger *slog.Logger
}

// New wires the chat adapter to its ordinary headless chat client and the
// authenticated user-sip backend. The caller runs and reconnects backend.
func New(client *rtc.HeadlessRTCClient, backend Backend, config Configuration) *Handler {
	logger := config.Logger
	if logger == nil {
		logger = slog.Default()
	}
	h := newHandler(client, backend, logger)
	h.writers = msg_handler.NewServer(client, h, msg_handler.Configuration{Logger: logger})
	client.HandleOpaqueFunc(h.handleOpaque)
	if backend != nil {
		backend.SetEventHandler(h.handleBackendEvent)
	}
	return h
}
