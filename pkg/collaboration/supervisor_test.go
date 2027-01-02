package collaboration

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"os"
	"os/signal"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.b.String()
}

type helperEvent struct {
	Action                  string `json:"action"`
	PID                     int    `json:"pid"`
	URL                     string `json:"url"`
	Token                   string `json:"token"`
	HeartbeatTimeout        string `json:"heartbeatTimeout"`
	SweepInterval           string `json:"sweepInterval"`
	ParticipantSyncInterval string `json:"participantSyncInterval"`
	KeepAliveInterval       string `json:"keepAliveInterval"`
	ReconnectInterval       string `json:"reconnectInterval"`
	MaxRooms                string `json:"maxRooms"`
	MaxChatMessagesPerRoom  string `json:"maxChatMessagesPerRoom"`
}

func validSupervisorConfig() SupervisorConfig {
	return SupervisorConfig{
		Node: os.Args[0], Entry: "-test.run=^TestCollaborationHelperProcess$",
		URL: "ws://127.0.0.1:18972/api/ss/ws", Token: "internal-test-token",
		MaxRooms: DefaultMaxRooms, MaxChatMessagesPerRoom: DefaultMaxChatMessagesPerRoom,
		HeartbeatTimeout: 15 * time.Second, SweepInterval: time.Second,
		ParticipantSyncInterval: 10 * time.Second, KeepAliveInterval: 5 * time.Second,
		ReconnectInterval: 2 * time.Second,
		RestartInterval:   20 * time.Millisecond, ShutdownGracePeriod: time.Second,
		Logger: slog.New(slog.NewTextHandler(io.Discard, nil)),
	}
}

func startTestSupervisor(t *testing.T, config SupervisorConfig) (context.CancelFunc, <-chan struct{}) {
	t.Helper()
	supervisor, err := NewSupervisor(config)
	if err != nil {
		t.Fatalf("NewSupervisor: %v", err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		defer close(done)
		supervisor.Run(ctx)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-done:
		case <-time.After(5 * time.Second):
			t.Error("supervisor did not stop during cleanup")
		}
	})
	return cancel, done
}

func waitForHelperEvents(t *testing.T, path string, count int) []helperEvent {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		data, err := os.ReadFile(path)
		if err != nil && !os.IsNotExist(err) {
			t.Fatalf("read helper events: %v", err)
		}
		lastNewline := bytes.LastIndexByte(data, '\n')
		if lastNewline >= 0 {
			lines := strings.Split(strings.TrimSpace(string(data[:lastNewline+1])), "\n")
			if len(lines) >= count {
				events := make([]helperEvent, 0, len(lines))
				for _, line := range lines {
					var event helperEvent
					if err := json.Unmarshal([]byte(line), &event); err != nil {
						t.Fatalf("decode helper event %q: %v", line, err)
					}
					events = append(events, event)
				}
				return events
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("timed out waiting for %d helper events", count)
	return nil
}

func waitForSupervisor(t *testing.T, done <-chan struct{}) {
	t.Helper()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for supervisor shutdown")
	}
}

func TestSupervisorRestartsAndPassesEnvironmentAndLogs(t *testing.T) {
	eventPath := t.TempDir() + "/events.jsonl"
	logs := &lockedBuffer{}
	config := validSupervisorConfig()
	config.MaxRooms = 7
	config.MaxChatMessagesPerRoom = 8
	config.Environment = []string{
		"COLLABORATION_HELPER=exit", "COLLABORATION_HELPER_EVENTS=" + eventPath,
		"COLLABORATION_MAX_ROOMS=invalid", "COLLABORATION_MAX_CHAT_MESSAGES_PER_ROOM=invalid",
	}
	config.Logger = slog.New(slog.NewTextHandler(logs, nil))
	cancel, done := startTestSupervisor(t, config)

	events := waitForHelperEvents(t, eventPath, 2)
	cancel()
	waitForSupervisor(t, done)
	if events[0].PID == events[1].PID {
		t.Fatalf("two controller exits used the same pid %d, want distinct restarted processes", events[0].PID)
	}
	for _, event := range events[:2] {
		if event.URL != config.URL || event.Token != config.Token ||
			event.HeartbeatTimeout != "15000" || event.SweepInterval != "1000" ||
			event.ParticipantSyncInterval != "10000" || event.KeepAliveInterval != "5000" ||
			event.ReconnectInterval != "2000" || event.MaxRooms != "7" || event.MaxChatMessagesPerRoom != "8" {
			t.Fatalf("helper environment = %+v, want the configured URL, token, millisecond values and capacities", event)
		}
	}
	output := logs.String()
	for _, want := range []string{"helper stdout", "helper stderr", "exit status 7"} {
		if !strings.Contains(output, want) {
			t.Errorf("supervisor logs do not contain %q:\n%s", want, output)
		}
	}
	if strings.Contains(output, config.Token) {
		t.Fatal("supervisor logs leaked the collaboration token")
	}
}

func TestSupervisorStopsWithSIGTERMAndWaits(t *testing.T) {
	eventPath := t.TempDir() + "/events.jsonl"
	config := validSupervisorConfig()
	config.Environment = []string{"COLLABORATION_HELPER=term", "COLLABORATION_HELPER_EVENTS=" + eventPath}
	cancel, done := startTestSupervisor(t, config)
	waitForHelperEvents(t, eventPath, 1)

	cancel()
	waitForSupervisor(t, done)
	events := waitForHelperEvents(t, eventPath, 2)
	if events[0].Action != "ready" || events[1].Action != "terminated" {
		t.Fatalf("graceful helper events = %+v, want ready then terminated", events)
	}
}

func TestSupervisorKillsAfterGracePeriodAndWaits(t *testing.T) {
	eventPath := t.TempDir() + "/events.jsonl"
	logs := &lockedBuffer{}
	config := validSupervisorConfig()
	config.Environment = []string{"COLLABORATION_HELPER=ignore", "COLLABORATION_HELPER_EVENTS=" + eventPath}
	config.ShutdownGracePeriod = 40 * time.Millisecond
	config.Logger = slog.New(slog.NewTextHandler(logs, nil))
	cancel, done := startTestSupervisor(t, config)
	waitForHelperEvents(t, eventPath, 1)

	started := time.Now()
	cancel()
	waitForSupervisor(t, done)
	if elapsed := time.Since(started); elapsed < config.ShutdownGracePeriod {
		t.Fatalf("supervisor returned after %s, before the %s grace period", elapsed, config.ShutdownGracePeriod)
	}
	if output := logs.String(); !strings.Contains(output, "killing") {
		t.Fatalf("supervisor logs = %s, want SIGTERM escalation to kill", output)
	}
}

func TestNewSupervisorValidatesConfig(t *testing.T) {
	for _, tc := range []struct {
		name   string
		change func(*SupervisorConfig)
	}{
		{name: "node", change: func(c *SupervisorConfig) { c.Node = "" }},
		{name: "entry", change: func(c *SupervisorConfig) { c.Entry = "" }},
		{name: "url", change: func(c *SupervisorConfig) { c.URL = " " }},
		{name: "token", change: func(c *SupervisorConfig) { c.Token = "" }},
		{name: "zero maxRooms", change: func(c *SupervisorConfig) { c.MaxRooms = 0 }},
		{name: "negative maxRooms", change: func(c *SupervisorConfig) { c.MaxRooms = -1 }},
		{name: "unsafe maxRooms", change: func(c *SupervisorConfig) { c.MaxRooms = MaxSafeInteger + 1 }},
		{name: "zero maxChatMessagesPerRoom", change: func(c *SupervisorConfig) { c.MaxChatMessagesPerRoom = 0 }},
		{name: "negative maxChatMessagesPerRoom", change: func(c *SupervisorConfig) { c.MaxChatMessagesPerRoom = -1 }},
		{name: "unsafe maxChatMessagesPerRoom", change: func(c *SupervisorConfig) { c.MaxChatMessagesPerRoom = MaxSafeInteger + 1 }},
		{name: "duration", change: func(c *SupervisorConfig) { c.HeartbeatTimeout = 0 }},
		{name: "sub-millisecond duration", change: func(c *SupervisorConfig) { c.SweepInterval = time.Microsecond }},
		{name: "restart", change: func(c *SupervisorConfig) { c.RestartInterval = -time.Second }},
		{name: "grace", change: func(c *SupervisorConfig) { c.ShutdownGracePeriod = -time.Second }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			config := validSupervisorConfig()
			tc.change(&config)
			if _, err := NewSupervisor(config); err == nil {
				t.Fatal("NewSupervisor accepted invalid config")
			}
		})
	}
	config := validSupervisorConfig()
	config.RestartInterval = 0
	config.ShutdownGracePeriod = 0
	supervisor, err := NewSupervisor(config)
	if err != nil {
		t.Fatalf("NewSupervisor with default lifecycle timings: %v", err)
	}
	if supervisor.config.RestartInterval != DefaultRestartInterval ||
		supervisor.config.ShutdownGracePeriod != DefaultShutdownGracePeriod {
		t.Fatalf("lifecycle defaults = %s/%s", supervisor.config.RestartInterval, supervisor.config.ShutdownGracePeriod)
	}
}

// TestCollaborationHelperProcess is executed by the supervisor tests as a
// child of the current Go test binary, not as part of the ordinary test run.
func TestCollaborationHelperProcess(t *testing.T) {
	mode := os.Getenv("COLLABORATION_HELPER")
	if mode == "" {
		return
	}
	writeEvent := func(action string) {
		file, err := os.OpenFile(os.Getenv("COLLABORATION_HELPER_EVENTS"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(98)
		}
		event := helperEvent{
			Action: action, PID: os.Getpid(),
			URL: os.Getenv("COLLABORATION_SS_URL"), Token: os.Getenv("COLLABORATION_JWT"),
			HeartbeatTimeout:        os.Getenv("COLLABORATION_HEARTBEAT_TIMEOUT_MS"),
			SweepInterval:           os.Getenv("COLLABORATION_SWEEP_INTERVAL_MS"),
			ParticipantSyncInterval: os.Getenv("COLLABORATION_PARTICIPANT_SYNC_INTERVAL_MS"),
			KeepAliveInterval:       os.Getenv("COLLABORATION_KEEP_ALIVE_INTERVAL_MS"),
			ReconnectInterval:       os.Getenv("COLLABORATION_RECONNECT_INTERVAL_MS"),
			MaxRooms:                os.Getenv("COLLABORATION_MAX_ROOMS"),
			MaxChatMessagesPerRoom:  os.Getenv("COLLABORATION_MAX_CHAT_MESSAGES_PER_ROOM"),
		}
		if err := json.NewEncoder(file).Encode(event); err != nil {
			fmt.Fprintln(os.Stderr, err)
			_ = file.Close()
			os.Exit(98)
		}
		if err := file.Close(); err != nil {
			os.Exit(98)
		}
	}

	switch mode {
	case "exit":
		writeEvent("exit")
		fmt.Fprintln(os.Stdout, "helper stdout")
		fmt.Fprintln(os.Stderr, "helper stderr")
		os.Exit(7)
	case "term":
		signals := make(chan os.Signal, 1)
		signal.Notify(signals, syscall.SIGTERM)
		writeEvent("ready")
		<-signals
		writeEvent("terminated")
		os.Exit(0)
	case "ignore":
		signal.Ignore(syscall.SIGTERM)
		writeEvent("ready")
		for {
			time.Sleep(time.Second)
		}
	default:
		os.Exit(99)
	}
}
