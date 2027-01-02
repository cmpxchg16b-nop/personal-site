package main

import (
	"context"
	"fmt"
	"os"
	"os/exec"
	"strconv"
	"time"

	pkgauth "personal-site/pkg/auth"
	pkgcollaboration "personal-site/pkg/collaboration"
	pkgmodelsserverconfig "personal-site/pkg/models/serverconfig"

	"github.com/golang-jwt/jwt/v5"
	"github.com/google/uuid"
)

// prepareCollaboration performs all enabled-controller validation before any
// listener or child is started. The internal token exists only in the child
// environment; it is never read from XML or exposed through command arguments.
func prepareCollaboration(ctx context.Context, cmd *ServeCmd, serverCfg *pkgmodelsserverconfig.ServerConfigXML, issuer pkgauth.JWTIssuer) (*pkgcollaboration.Supervisor, error) {
	if serverCfg == nil || serverCfg.Collaboration == nil {
		return nil, nil
	}
	config, err := parseCollaborationConfig(serverCfg.Collaboration)
	if err != nil {
		return nil, err
	}
	node, err := exec.LookPath(cmd.CollaborationNode)
	if err != nil {
		return nil, fmt.Errorf("collaboration: locate node executable %q: %w", cmd.CollaborationNode, err)
	}
	entry, err := os.Stat(cmd.CollaborationEntry)
	if err != nil {
		return nil, fmt.Errorf("collaboration: inspect entry %q: %w", cmd.CollaborationEntry, err)
	}
	if !entry.Mode().IsRegular() {
		return nil, fmt.Errorf("collaboration: entry %q is not a regular file", cmd.CollaborationEntry)
	}
	token, err := issueCollaborationToken(ctx, issuer)
	if err != nil {
		return nil, err
	}
	config.Node = node
	config.Entry = cmd.CollaborationEntry
	config.Token = token
	config.Logger = logger
	supervisor, err := pkgcollaboration.NewSupervisor(config)
	if err != nil {
		return nil, fmt.Errorf("collaboration: %w", err)
	}
	return supervisor, nil
}

func parseCollaborationConfig(xml *pkgmodelsserverconfig.CollaborationXML) (pkgcollaboration.SupervisorConfig, error) {
	config := pkgcollaboration.SupervisorConfig{
		URL: xml.URL, MaxRooms: pkgcollaboration.DefaultMaxRooms,
		MaxChatMessagesPerRoom: pkgcollaboration.DefaultMaxChatMessagesPerRoom,
	}
	for _, field := range []struct {
		name        string
		raw         string
		destination *int64
	}{
		{name: "maxRooms", raw: xml.MaxRooms, destination: &config.MaxRooms},
		{name: "maxChatMessagesPerRoom", raw: xml.MaxChatMessagesPerRoom, destination: &config.MaxChatMessagesPerRoom},
	} {
		if field.raw == "" {
			continue
		}
		value, err := strconv.ParseInt(field.raw, 10, 64)
		if err != nil || value <= 0 || value > pkgcollaboration.MaxSafeInteger {
			return pkgcollaboration.SupervisorConfig{}, fmt.Errorf("collaboration %s %q must be a positive safe integer", field.name, field.raw)
		}
		*field.destination = value
	}
	for _, field := range []struct {
		name        string
		raw         string
		fallback    time.Duration
		destination *time.Duration
	}{
		{name: "heartbeatTimeout", raw: xml.HeartbeatTimeout, fallback: pkgcollaboration.DefaultHeartbeatTimeout, destination: &config.HeartbeatTimeout},
		{name: "sweepInterval", raw: xml.SweepInterval, fallback: pkgcollaboration.DefaultSweepInterval, destination: &config.SweepInterval},
		{name: "participantSyncInterval", raw: xml.ParticipantSyncInterval, fallback: pkgcollaboration.DefaultParticipantSyncInterval, destination: &config.ParticipantSyncInterval},
		{name: "keepAliveInterval", raw: xml.KeepAliveInterval, fallback: pkgcollaboration.DefaultKeepAliveInterval, destination: &config.KeepAliveInterval},
		{name: "reconnectInterval", raw: xml.ReconnectInterval, fallback: pkgcollaboration.DefaultReconnectInterval, destination: &config.ReconnectInterval},
	} {
		duration, err := pkgmodelsserverconfig.ParseDuration(field.raw, field.fallback)
		if err != nil {
			return pkgcollaboration.SupervisorConfig{}, fmt.Errorf("collaboration %s: %w", field.name, err)
		}
		if duration < time.Millisecond {
			return pkgcollaboration.SupervisorConfig{}, fmt.Errorf("collaboration %s must be at least 1ms", field.name)
		}
		*field.destination = duration
	}
	return config, nil
}

// issueCollaborationToken creates one non-expiring internal session per main
// process invocation. The jti becomes the controller's userSessionId; the fixed
// subject becomes both its userId and, with no email claim, its subscriberId.
func issueCollaborationToken(ctx context.Context, issuer pkgauth.JWTIssuer) (string, error) {
	customClaims := &pkgauth.CustomClaimType{
		RegisteredClaims: jwt.RegisteredClaims{
			ID:        uuid.NewString(),
			Subject:   string(pkgcollaboration.ServiceUserID),
			Audience:  jwt.ClaimStrings{pkgauth.AudSession},
			NotBefore: jwt.NewNumericDate(time.Now()),
		},
		Username: "collaboration",
		Role:     pkgauth.RoleUser,
	}
	claims, err := pkgauth.NewMapClaims(customClaims)
	if err != nil {
		return "", fmt.Errorf("collaboration: build internal token claims: %w", err)
	}
	token, err := issuer.IssueToken(ctx, claims)
	if err != nil {
		return "", fmt.Errorf("collaboration: sign internal token: %w", err)
	}
	return token, nil
}
