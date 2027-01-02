package main

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/alecthomas/kong"
	"github.com/google/uuid"

	pkgauth "personal-site/pkg/auth"
	pkgcollaboration "personal-site/pkg/collaboration"
	pkgmodelsserverconfig "personal-site/pkg/models/serverconfig"
	pkgmodelsss "personal-site/pkg/models/ss"
)

func TestServeCollaborationFlags(t *testing.T) {
	var cli CLI
	parser, err := kong.New(&cli)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := parser.Parse([]string{"serve"}); err != nil {
		t.Fatalf("parse serve defaults: %v", err)
	}
	if cli.Serve.CollaborationNode != "node" ||
		cli.Serve.CollaborationEntry != "components/collaboration/dist/main.js" {
		t.Fatalf("collaboration defaults = %q / %q", cli.Serve.CollaborationNode, cli.Serve.CollaborationEntry)
	}

	cli = CLI{}
	parser, err = kong.New(&cli)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := parser.Parse([]string{
		"serve", "--collaboration-node=/opt/node/bin/node",
		"--collaboration-entry=/srv/collaboration/main.js",
	}); err != nil {
		t.Fatalf("parse collaboration flags: %v", err)
	}
	if cli.Serve.CollaborationNode != "/opt/node/bin/node" ||
		cli.Serve.CollaborationEntry != "/srv/collaboration/main.js" {
		t.Fatalf("collaboration flags = %q / %q", cli.Serve.CollaborationNode, cli.Serve.CollaborationEntry)
	}
}

func TestParseCollaborationConfigDefaultsAndCustomValues(t *testing.T) {
	config, err := parseCollaborationConfig(&pkgmodelsserverconfig.CollaborationXML{URL: "ws://site/api/ss/ws"})
	if err != nil {
		t.Fatalf("parse defaults: %v", err)
	}
	if config.MaxRooms != pkgcollaboration.DefaultMaxRooms ||
		config.MaxChatMessagesPerRoom != pkgcollaboration.DefaultMaxChatMessagesPerRoom ||
		config.HeartbeatTimeout != 15*time.Second || config.SweepInterval != time.Second ||
		config.ParticipantSyncInterval != 10*time.Second || config.KeepAliveInterval != 5*time.Second ||
		config.ReconnectInterval != 2*time.Second {
		t.Fatalf("collaboration duration defaults = %+v", config)
	}

	config, err = parseCollaborationConfig(&pkgmodelsserverconfig.CollaborationXML{
		URL: "wss://site/api/ss/ws", MaxRooms: "2048", HeartbeatTimeout: "1500ms", SweepInterval: "2s",
		MaxChatMessagesPerRoom:  "4096",
		ParticipantSyncInterval: "11s", KeepAliveInterval: "6s", ReconnectInterval: "250ms",
	})
	if err != nil {
		t.Fatalf("parse custom durations: %v", err)
	}
	if config.MaxRooms != 2048 || config.MaxChatMessagesPerRoom != 4096 ||
		config.HeartbeatTimeout != 1500*time.Millisecond || config.SweepInterval != 2*time.Second ||
		config.ParticipantSyncInterval != 11*time.Second || config.KeepAliveInterval != 6*time.Second ||
		config.ReconnectInterval != 250*time.Millisecond {
		t.Fatalf("custom collaboration durations = %+v", config)
	}
}

func TestParseCollaborationConfigRejectsInvalidCapacities(t *testing.T) {
	for _, field := range []struct {
		name string
		set  func(*pkgmodelsserverconfig.CollaborationXML, string)
	}{
		{name: "maxRooms", set: func(xml *pkgmodelsserverconfig.CollaborationXML, raw string) { xml.MaxRooms = raw }},
		{name: "maxChatMessagesPerRoom", set: func(xml *pkgmodelsserverconfig.CollaborationXML, raw string) { xml.MaxChatMessagesPerRoom = raw }},
	} {
		for _, raw := range []string{"0", "-1", "1.5", "1e3", "many", "9007199254740992"} {
			t.Run(field.name+"/"+raw, func(t *testing.T) {
				xml := &pkgmodelsserverconfig.CollaborationXML{}
				field.set(xml, raw)
				_, err := parseCollaborationConfig(xml)
				if err == nil || !strings.Contains(err.Error(), field.name) {
					t.Fatalf("parse %s %q error = %v, want a field validation error", field.name, raw, err)
				}
			})
		}
	}
}

func TestParseCollaborationConfigRejectsInvalidDurations(t *testing.T) {
	for _, tc := range []struct {
		name  string
		field string
		xml   *pkgmodelsserverconfig.CollaborationXML
	}{
		{name: "syntax", field: "heartbeatTimeout", xml: &pkgmodelsserverconfig.CollaborationXML{HeartbeatTimeout: "soon"}},
		{name: "zero", field: "sweepInterval", xml: &pkgmodelsserverconfig.CollaborationXML{SweepInterval: "0s"}},
		{name: "negative", field: "participantSyncInterval", xml: &pkgmodelsserverconfig.CollaborationXML{ParticipantSyncInterval: "-1s"}},
		{name: "sub-millisecond", field: "keepAliveInterval", xml: &pkgmodelsserverconfig.CollaborationXML{KeepAliveInterval: "1us"}},
		{name: "reconnect", field: "reconnectInterval", xml: &pkgmodelsserverconfig.CollaborationXML{ReconnectInterval: "0"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := parseCollaborationConfig(tc.xml)
			if err == nil || !strings.Contains(err.Error(), tc.field) {
				t.Fatalf("parse error = %v, want the %s field", err, tc.field)
			}
		})
	}
}

func TestPrepareCollaborationPreflight(t *testing.T) {
	entry := filepath.Join(t.TempDir(), "main.js")
	if err := os.WriteFile(entry, []byte("// helper placeholder"), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := &ServeCmd{CollaborationNode: os.Args[0], CollaborationEntry: entry}
	issuer := pkgauth.NewStaticKeyJWTIssuer(pkgauth.NewStaticSecretProvider([]byte("test-secret")), "test")
	serverCfg := &pkgmodelsserverconfig.ServerConfigXML{Collaboration: &pkgmodelsserverconfig.CollaborationXML{
		URL: "ws://127.0.0.1:18972/api/ss/ws",
	}}
	supervisor, err := prepareCollaboration(context.Background(), cmd, serverCfg, issuer)
	if err != nil || supervisor == nil {
		t.Fatalf("prepareCollaboration = %p, %v; want a supervisor", supervisor, err)
	}
	for _, disabled := range []*pkgmodelsserverconfig.ServerConfigXML{nil, {}} {
		supervisor, err := prepareCollaboration(context.Background(), cmd, disabled, issuer)
		if err != nil || supervisor != nil {
			t.Fatalf("disabled collaboration = %p, %v; want nil, nil", supervisor, err)
		}
	}

	for _, tc := range []struct {
		name string
		cmd  ServeCmd
		cfg  *pkgmodelsserverconfig.ServerConfigXML
		want string
	}{
		{name: "executable", cmd: ServeCmd{CollaborationNode: filepath.Join(t.TempDir(), "missing-node"), CollaborationEntry: entry}, cfg: serverCfg, want: "locate node executable"},
		{name: "entry", cmd: ServeCmd{CollaborationNode: os.Args[0], CollaborationEntry: filepath.Join(t.TempDir(), "missing.js")}, cfg: serverCfg, want: "inspect entry"},
		{name: "directory entry", cmd: ServeCmd{CollaborationNode: os.Args[0], CollaborationEntry: t.TempDir()}, cfg: serverCfg, want: "not a regular file"},
		{name: "empty url", cmd: *cmd, cfg: &pkgmodelsserverconfig.ServerConfigXML{Collaboration: &pkgmodelsserverconfig.CollaborationXML{}}, want: "url is empty"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			supervisor, err := prepareCollaboration(context.Background(), &tc.cmd, tc.cfg, issuer)
			if err == nil || supervisor != nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("prepareCollaboration = %p, %v; want error containing %q", supervisor, err, tc.want)
			}
		})
	}
}

func TestIssueCollaborationToken(t *testing.T) {
	secret := []byte("collaboration-test-secret")
	issuer := pkgauth.NewStaticKeyJWTIssuer(pkgauth.NewStaticSecretProvider(secret), "test-issuer")
	validator := pkgauth.NewStaticKeyJWTValidator(pkgauth.NewStaticSecretProvider(secret), pkgauth.NewNullBlackListProvider(), false)
	issue := func() (string, string) {
		t.Helper()
		token, err := issueCollaborationToken(context.Background(), issuer)
		if err != nil {
			t.Fatalf("issueCollaborationToken: %v", err)
		}
		registered, customValue, err := validator.ParseToken(context.Background(), token)
		if err != nil {
			t.Fatalf("validate internal token: %v", err)
		}
		custom, ok := customValue.(*pkgauth.CustomClaimType)
		if !ok {
			t.Fatalf("custom claims type = %T", customValue)
		}
		if registered.Subject != string(pkgcollaboration.ServiceUserID) ||
			pkgcollaboration.ServiceSubscriberID != pkgmodelsss.SubscriberId(registered.Subject) {
			t.Fatalf("service identity = sub %q / subscriber %q", registered.Subject, pkgcollaboration.ServiceSubscriberID)
		}
		if _, err := uuid.Parse(registered.ID); err != nil {
			t.Fatalf("jti = %q, want a UUID: %v", registered.ID, err)
		}
		if registered.ExpiresAt != nil || registered.NotBefore == nil ||
			!slices.Contains(registered.Audience, pkgauth.AudSession) {
			t.Fatalf("registered claims = %+v, want no expiry, nbf and session audience", registered)
		}
		if custom.Username != "collaboration" || custom.Role != pkgauth.RoleUser || custom.Email != "" {
			t.Fatalf("custom claims = %+v, want collaboration user without email", custom)
		}
		return token, registered.ID
	}
	token1, session1 := issue()
	token2, session2 := issue()
	if token1 == token2 || session1 == session2 {
		t.Fatalf("two issues returned token/session %q / %q and %q / %q, want fresh sessions", token1, session1, token2, session2)
	}
}
