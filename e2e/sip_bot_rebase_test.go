package e2e

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/pion/webrtc/v4"

	"personal-site/pkg/models/ss"
	"personal-site/pkg/rtc"
	"personal-site/pkg/rtc/msg_handler"
	"personal-site/pkg/sipbridge"
	"personal-site/pkg/siptunnel"
)

// botBrowserUA is a real Go WebRTC UA, not a browser mock of the SIP result. It
// speaks dcmsg to sip-bot, accepts the main-channel browser.dial control, and
// uses tunnelClient to create a real offer/ICE/RTP session with user-sip.
type botBrowserUA struct {
	t      *testing.T
	chat   *rtc.HeadlessRTCClient
	sip    *tunnelClient
	cancel context.CancelFunc

	botPeer ss.SubscriberId
	dc      *webrtc.DataChannel

	mu      sync.Mutex
	history []botChatText
	changed chan struct{}
	call    *browserCall
}

type botChatText struct {
	id        ss.MsgId
	inReplyTo ss.MsgId
	text      string
}

func startBotBrowserUA(t *testing.T, topo *userSipTopology) *botBrowserUA {
	t.Helper()
	token := issueSessionToken(t, "visitor:alice", "alice")
	sip := mustDialTunnel(t, topo, token)
	sip.hello()
	client, err := rtc.NewHeadlessRTCClient(rtc.PerfectNegotiatorFactory, rtc.RTCClientConfiguration{
		KeepAliveInterval:  200 * time.Millisecond,
		MemberListInterval: 200 * time.Millisecond,
		ReplyTimeout:       3 * time.Second,
		Logger:             slog.Default(),
	})
	if err != nil {
		t.Fatal(err)
	}
	ua := &botBrowserUA{t: t, chat: client, sip: sip, botPeer: sipbridge.AdapterChatSubscriberID, changed: make(chan struct{}, 1)}
	client.HandleDataChannel(msg_handler.DataChannelLabelMessages, rtc.DataChannelHandlerFunc(ua.serveChat))
	client.HandleOpaqueFunc(ua.handleControl)
	ctx, cancel := context.WithCancel(context.Background())
	ua.cancel = cancel
	t.Cleanup(cancel)
	transport := &rtc.WebSocketSignallingTransport{URL: topo.wsURL, Header: http.Header{"Authorization": []string{"Bearer " + token}}}
	toSS := make(chan *ss.SignallingEvent, 64)
	fromSS := make(chan *ss.SignallingEvent, 64)
	go transport.Run(ctx, toSS, fromSS)
	go func() {
		if err := client.Run(ctx, fromSS, toSS); err != nil && !errors.Is(err, context.Canceled) {
			t.Errorf("bot browser chat client: %v", err)
		}
	}()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if slices.Contains(client.Peers(), ua.botPeer) {
			ua.waitReady(t)
			return ua
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("the simulated browser never discovered sip-bot")
	return nil
}

func (u *botBrowserUA) serveChat(ctx context.Context, channelID ss.ChannelId, peer ss.SubscriberId, dc *webrtc.DataChannel) {
	u.mu.Lock()
	u.dc = dc
	u.mu.Unlock()
	dc.OnMessage(func(raw webrtc.DataChannelMessage) {
		if !raw.IsString {
			return
		}
		var fields map[string]any
		if json.Unmarshal(raw.Data, &fields) != nil {
			return
		}
		if echo, _ := fields["echo"].(bool); echo {
			return
		}
		if fields["mimeType"] != "text/plain" {
			return
		}
		text := botChatText{text: stringField(fields, "plaintext"), id: ss.MsgId(stringField(fields, "msgId")), inReplyTo: ss.MsgId(stringField(fields, "inReplyTo"))}
		u.mu.Lock()
		u.history = append(u.history, text)
		u.mu.Unlock()
		select {
		case u.changed <- struct{}{}:
		default:
		}
	})
}

func stringField(fields map[string]any, name string) string {
	value, _ := fields[name].(string)
	return value
}

func (u *botBrowserUA) waitReady(t *testing.T) {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		probe := u.sendChat(t, "/help")
		probeDeadline := time.Now().Add(250 * time.Millisecond)
		for time.Now().Before(probeDeadline) {
			u.mu.Lock()
			ready := false
			for _, text := range u.history {
				if text.inReplyTo == probe && strings.Contains(text.text, "Commands:") {
					ready = true
					break
				}
			}
			u.mu.Unlock()
			if ready {
				return
			}
			time.Sleep(10 * time.Millisecond)
		}
	}
	t.Fatal("sip-bot never answered the simulated browser's /help handshake")
}

func (u *botBrowserUA) sendChat(t *testing.T, text string) ss.MsgId {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		u.mu.Lock()
		dc := u.dc
		u.mu.Unlock()
		if dc != nil && dc.ReadyState() == webrtc.DataChannelStateOpen {
			id := ss.MsgId(uuid.NewString())
			payload := map[string]any{
				"mimeVersion": "1.0", "channelId": ss.WellKnownChIdMain,
				"fromSubscriberId": u.chat.SubscriberId(), "toSubscriberId": u.botPeer,
				"creationTimestamp": float64(time.Now().UnixNano()) / 1e9,
				"msgId":             id, "mimeType": "text/plain", "plaintext": text,
			}
			data, err := json.Marshal(payload)
			if err != nil {
				t.Fatal(err)
			}
			if err := dc.SendText(string(data)); err != nil {
				t.Fatal(err)
			}
			return id
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("the chat DataChannel to sip-bot never opened")
	return ""
}

func (u *botBrowserUA) waitChat(t *testing.T, inReplyTo ss.MsgId, contains string) botChatText {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		u.mu.Lock()
		for _, text := range u.history {
			if (inReplyTo == "" || text.inReplyTo == inReplyTo) && bytes.Contains([]byte(text.text), []byte(contains)) {
				u.mu.Unlock()
				return text
			}
		}
		u.mu.Unlock()
		select {
		case <-u.changed:
		case <-time.After(20 * time.Millisecond):
		}
	}
	u.mu.Lock()
	history := append([]botChatText(nil), u.history...)
	u.mu.Unlock()
	t.Fatalf("no chat reply to %q contains %q: %+v", inReplyTo, contains, history)
	return botChatText{}
}

func (u *botBrowserUA) handleControl(ctx context.Context, _ ss.ChannelId, peer ss.SubscriberId, payload string) {
	envelope, err := sipbridge.Decode(payload)
	if err != nil {
		return
	}
	if envelope.Response != nil {
		if envelope.Response.Error != nil {
			u.t.Errorf("sip-bot control response: %+v", envelope.Response.Error)
		}
		return
	}
	if envelope.Request == nil {
		return
	}
	request := envelope.Request
	if request.Op != sipbridge.OpBrowserDial {
		return
	}
	call := u.sip.dialWithID(request.Call.CredentialID, request.Call.Target, request.Call.CallID)
	u.mu.Lock()
	u.call = call
	u.mu.Unlock()
	response := &sipbridge.Response{RequestID: request.RequestID, OK: true, Call: &siptunnel.SIPCallEvent{CallId: request.Call.CallID}}
	encoded, err := sipbridge.Encode(sipbridge.Envelope{Protocol: sipbridge.Protocol, Response: response})
	if err == nil {
		err = u.chat.SendOpaque(peer, encoded)
	}
	if err != nil {
		u.t.Errorf("answer browser.dial: %v", err)
	}
}

func (u *botBrowserUA) sendDTMF(t *testing.T, callID, digit string) {
	t.Helper()
	request := &sipbridge.Request{RequestID: uuid.NewString(), Op: sipbridge.OpBrowserDTMF, DTMF: &sipbridge.DTMFRequest{CallID: callID, Digit: digit}}
	payload, err := sipbridge.Encode(sipbridge.Envelope{Protocol: sipbridge.Protocol, Request: request})
	if err != nil {
		t.Fatal(err)
	}
	if err := u.chat.SendOpaque(u.botPeer, payload); err != nil {
		t.Fatal(err)
	}
}

func (u *botBrowserUA) currentCall(t *testing.T) *browserCall {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		u.mu.Lock()
		call := u.call
		u.mu.Unlock()
		if call != nil {
			return call
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("browser.dial did not create a real user-sip call")
	return nil
}

func startSipBotProcess(t *testing.T, topo *userSipTopology) {
	t.Helper()
	token := issueSessionToken(t, string(sipbridge.AdapterUserID), "sipbot")
	document := fmt.Sprintf(`<serverConfig><sipBot url="%s" jwt="%s" subscriberId="sipbot" keepAliveInterval="200ms" memberListInterval="200ms" replyTimeout="3s" reconnectInterval="200ms"/></serverConfig>`, topo.wsURL, token)
	path := filepath.Join(t.TempDir(), "sipBot.xml")
	if err := os.WriteFile(path, []byte(document), 0o600); err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	cmd := exec.Command(serverBin, "bot", "sip", "--config-xml", path,
		fmt.Sprintf("--webrtc-udp-mux-listen-address=127.0.0.1:%d", reserveUDPPort(t)),
		"--webrtc-public-ip=127.0.0.1")
	cmd.Stdout = &output
	cmd.Stderr = &output
	if err := cmd.Start(); err != nil {
		t.Fatalf("start bot sip: %v", err)
	}
	done := make(chan struct{})
	go func() { _ = cmd.Wait(); close(done) }()
	t.Cleanup(func() {
		_ = cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-done:
		case <-time.After(8 * time.Second):
			_ = cmd.Process.Kill()
			<-done
		}
		if t.Failed() {
			t.Logf("bot sip output:\n%s", output.String())
		}
	})
}

func TestSipBotRebaseEndToEnd(t *testing.T) {
	topo := startUserSipTopology(t)
	startSipBotProcess(t, topo)
	ua := startBotBrowserUA(t, topo)

	for _, username := range []string{"1001", "1002"} {
		command := ua.sendChat(t, "/register "+username+"@"+topo.pbx.address+" secret")
		ua.waitChat(t, command, "Registration saved")
		topo.pbx.waitRegistration(t, username)
	}
	list := ua.sendChat(t, "/list-registrations")
	ua.waitChat(t, list, "sip:1001@127.0.0.1")
	ua.waitChat(t, list, "sip:1002@127.0.0.1")

	callCommand := ua.sendChat(t, "/call --from sip:1001@127.0.0.1 2002")
	ua.waitChat(t, callCommand, "Dialing 2002")
	call := ua.currentCall(t)
	pbxCall := topo.pbx.waitOutboundCall(t)
	call.waitState("answering")
	call.waitState("accepted")
	call.startMedia()
	call.waitMedia()
	if pbxCall.rtpIn.Load() < 20 {
		t.Fatalf("PBX received only %d RTP packets", pbxCall.rtpIn.Load())
	}

	ua.sendDTMF(t, call.callID, "5")
	select {
	case digit := <-pbxCall.dtmf:
		if digit != 5 {
			t.Fatalf("PBX DTMF digit = %d, want 5", digit)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the browser → sip-bot → user-sip DTMF path did not reach the PBX")
	}

	messageCommand := ua.sendChat(t, "/send --from sip:1002@127.0.0.1 2002 hello   from   bot")
	ua.waitChat(t, messageCommand, "Message sent")
	if count := topo.pbx.messageCount("hello   from   bot"); count != 1 {
		t.Fatalf("PBX MESSAGE count = %d, want one with internal whitespace intact", count)
	}
	if status := mustSendMessage(t, topo.pbx, "1001", "hello from SIP"); status != 200 {
		t.Fatalf("inbound MESSAGE status = %d", status)
	}
	ua.waitChat(t, "", "Message from sip:")

	call.control("hangup")
	call.waitState("ended")
	pbxCall.waitEnded(t)

	unregister := ua.sendChat(t, "/unregister sip:1002@127.0.0.1")
	ua.waitChat(t, unregister, "Unregistered sip:1002@127.0.0.1")
	deadline := time.Now().Add(10 * time.Second)
	for !hasRegistrationKind(topo.pbx, "1002", "unregister") && time.Now().Before(deadline) {
		time.Sleep(20 * time.Millisecond)
	}
	if !hasRegistrationKind(topo.pbx, "1002", "unregister") {
		t.Fatal("the selected registration was not de-REGISTERed")
	}
}
