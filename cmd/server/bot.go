package main

import (
	"context"
	"fmt"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"personal-site/pkg/models/serverconfig"
	"personal-site/pkg/rtc"
)

// BotCmd selects exactly one bot for this process. The commands share the RTC
// implementation, but each has its own configuration, lifecycle and UDPMux.
type BotCmd struct {
	Echo  BotEchoCmd  `cmd:"" help:"Run the echo bot."`
	Music BotMusicCmd `cmd:"" help:"Run the music bot."`
	Sip   BotSipCmd   `cmd:"" help:"Run the SIP bot."`
}

// BotRuntimeCmd is embedded by every bot subcommand so Kong accepts the
// operational flags after the bot name, for example:
// personal-site bot echo --config-xml=/rendered/echo.xml ...
type BotRuntimeCmd struct {
	ConfigXML                 string   `name:"config-xml" help:"Path to this bot's independent serverConfig XML document." env:"CONFIG_XML" type:"existingfile" required:""`
	WebRTCUDPMuxListenAddress string   `name:"webrtc-udp-mux-listen-address" help:"Fixed dual-stack UDP listen address shared by this bot's WebRTC sessions." required:""`
	WebRTCPublicIPs           []string `name:"webrtc-public-ip" help:"Public IPv4 or IPv6 address advertised as this bot's host candidate; repeat for dual stack." required:""`
}

type BotEchoCmd struct {
	BotRuntimeCmd `embed:""`
}

type BotMusicCmd struct {
	BotRuntimeCmd `embed:""`
}

type BotSipCmd struct {
	BotRuntimeCmd `embed:""`
}

func (cmd *BotEchoCmd) Run() error {
	cfg, err := cmd.loadConfig()
	if err != nil {
		return err
	}
	if cfg.EchoBot == nil || cfg.EchoBot.URL == "" || cfg.EchoBot.JWT == "" {
		return fmt.Errorf("echo bot: independent config must contain an echoBot with non-empty url and jwt")
	}
	return cmd.run("echo bot", func(ctx context.Context, mux *rtc.UDPMux) error {
		return startEchoBot(ctx, cfg.EchoBot, mux)
	})
}

func (cmd *BotMusicCmd) Run() error {
	cfg, err := cmd.loadConfig()
	if err != nil {
		return err
	}
	if cfg.MusicBot == nil || cfg.MusicBot.URL == "" || cfg.MusicBot.JWT == "" {
		return fmt.Errorf("music bot: independent config must contain a musicBot with non-empty url and jwt")
	}
	return cmd.run("music bot", func(ctx context.Context, mux *rtc.UDPMux) error {
		return startMusicBot(ctx, cfg.MusicBot, filepath.Dir(cmd.ConfigXML), mux)
	})
}

func (cmd *BotSipCmd) Run() error {
	cfg, err := cmd.loadConfig()
	if err != nil {
		return err
	}
	if cfg.SipBot == nil || cfg.SipBot.URL == "" || cfg.SipBot.JWT == "" {
		return fmt.Errorf("sip bot: independent config must contain a sipBot with non-empty url and jwt")
	}
	return cmd.run("sip bot", func(ctx context.Context, mux *rtc.UDPMux) error {
		return startSipBot(ctx, cfg.SipBot, mux)
	})
}

func (cmd *BotRuntimeCmd) loadConfig() (*serverconfig.ServerConfigXML, error) {
	cfg, err := serverconfig.LoadServerConfig(cmd.ConfigXML)
	if err != nil {
		return nil, fmt.Errorf("load independent bot config: %w", err)
	}
	return cfg, nil
}

// run starts exactly one bot and keeps its process alive until a termination
// signal. Unlike the old serve-time wiring, this method owns the mux for the
// whole process and does not return merely because a signalling socket dropped.
func (cmd *BotRuntimeCmd) run(name string, start func(context.Context, *rtc.UDPMux) error) error {
	mux, err := rtc.NewUDPMux(cmd.WebRTCUDPMuxListenAddress, cmd.WebRTCPublicIPs)
	if err != nil {
		return fmt.Errorf("%s: configure WebRTC UDP mux: %w", name, err)
	}
	defer mux.Close()
	ctx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSignals()
	if err := start(ctx, mux); err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	logger.Info(name+" running as an independent process",
		"configXML", cmd.ConfigXML,
		"udpMux", mux.LocalAddr(),
		"publicIPs", cmd.WebRTCPublicIPs)
	<-ctx.Done()
	logger.Info(name + " shutting down")
	return nil
}
