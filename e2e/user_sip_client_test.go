package e2e

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/pion/ice/v4"
	"github.com/pion/rtp"
	"github.com/pion/webrtc/v4"

	"personal-site/pkg/models/ss"
	"personal-site/pkg/rtc"
	"personal-site/pkg/siptunnel"
)

// userSipTopology is the real two-process production shape of the user-level
// SIP subsystem: the main `serve` process (which knows nothing about SIP) and
// the independent `sip` subcommand, plus the loopback PBX they talk to.
type userSipTopology struct {
	t       *testing.T
	baseURL string
	wsURL   string
	pbx     *loopbackPBX
	udpPort int
	// udpListenIP and udpPublicIP are the sip subcommand's WebRTC answerer
	// socket and the host candidate it advertises. The defaults keep every
	// automated test on loopback; the browser fixture publishes an address
	// the browser can reach.
	udpListenIP string
	udpPublicIP string

	mu      sync.Mutex
	started bool
	stop    func()
}

func startUserSipTopology(t *testing.T) *userSipTopology {
	t.Helper()
	topo := newUserSipTopology(t)
	topo.startService()
	return topo
}

// newUserSipTopology starts the main process and the PBX but not the sip
// subcommand, so a test can observe the SIP capability being unavailable.
func newUserSipTopology(t *testing.T, serveArgs ...string) *userSipTopology {
	t.Helper()
	pbx := newLoopbackPBX(t)
	addr := os.Getenv("PERSONAL_SITE_BROWSER_FIXTURE_ADDR")
	if addr == "" {
		listener, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			t.Fatalf("reserve a port: %v", err)
		}
		addr = listener.Addr().String()
		if err := listener.Close(); err != nil {
			t.Fatalf("release the reserved port: %v", err)
		}
	}
	baseURL := startServerOnAddr(t, addr, serveArgs...)
	return &userSipTopology{
		t:           t,
		baseURL:     baseURL,
		wsURL:       "ws://" + addr + "/api/ss/ws",
		pbx:         pbx,
		udpPort:     reserveUDPPort(t),
		udpListenIP: "127.0.0.1",
		udpPublicIP: "127.0.0.1",
	}
}

// startService launches the sip subcommand against this topology and waits
// until it is registered in the sip channel.
func (topo *userSipTopology) startService() {
	topo.mu.Lock()
	defer topo.mu.Unlock()
	if topo.started {
		return
	}
	topo.started = true
	t := topo.t
	token := issueSessionToken(t, string(siptunnel.ServiceUserID), "sip")
	document := fmt.Sprintf(`<serverConfig>
  <userSip url="%s" jwt="%s"
           keepAliveInterval="1s" replyTimeout="3s" reconnectInterval="500ms"
           pingInterval="500ms" pongTimeout="6s" />
</serverConfig>
`, topo.wsURL, token)
	path := filepath.Join(t.TempDir(), "userSip.xml")
	if err := os.WriteFile(path, []byte(document), 0o600); err != nil {
		t.Fatalf("write the sip configuration: %v", err)
	}

	var output bytes.Buffer
	cmd := exec.Command(serverBin, "sip",
		"--config-xml", path,
		fmt.Sprintf("--webrtc-udp-mux-listen-address=%s:%d", topo.udpListenIP, topo.udpPort),
		"--webrtc-public-ip="+topo.udpPublicIP,
	)
	cmd.Stdout = &output
	cmd.Stderr = &output
	if err := cmd.Start(); err != nil {
		t.Fatalf("start the sip subcommand: %v", err)
	}
	done := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(done)
	}()
	topo.stop = func() {
		_ = cmd.Process.Signal(syscall.SIGTERM)
		select {
		case <-done:
		case <-time.After(8 * time.Second):
			_ = cmd.Process.Kill()
			<-done
		}
	}
	t.Cleanup(func() {
		topo.stop()
		if t.Failed() {
			t.Logf("sip subcommand output:\n%s", output.String())
		}
	})
	topo.waitForService()
}

// stopService terminates the sip subcommand; it can be started again.
func (topo *userSipTopology) stopService() {
	topo.mu.Lock()
	stop := topo.stop
	topo.stop = nil
	topo.started = false
	topo.mu.Unlock()
	if stop != nil {
		stop()
	}
}

// waitForService blocks until a signalling-layer c2c ping to the service's
// address is answered — the presence check the browser uses.
func (topo *userSipTopology) waitForService() {
	t := topo.t
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		probe, err := dialTunnel(t, topo, issueSessionToken(t, "visitor:probe-"+uuid.NewString(), "probe"))
		if err == nil {
			answered := probe.probe(2 * time.Second)
			probe.close()
			if answered {
				return
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	t.Fatal("the sip subcommand never became reachable in the sip channel")
}

// tunnelClient is a browser-shaped client of the tunnel: it speaks the real
// signalling wire to /api/ss/ws, answers ARP for its own identity, and
// exchanges opaque envelopes with the service.
type tunnelClient struct {
	t          *testing.T
	conn       *websocket.Conn
	provider   ss.EPAddr
	endpoint   ss.EPAddr
	self       ss.SubscriberId
	deliveryID string

	events  chan siptunnel.Envelope
	replies chan *ss.SignallingEvent
	pongs   chan *ss.SignallingEvent
	calls   chan *siptunnel.SIPCallEvent

	mu        sync.Mutex
	pending   map[string]chan *siptunnel.CredentialResponse
	callChans map[string]chan *siptunnel.SIPCallEvent

	writeMu   sync.Mutex
	closeOnce sync.Once
}

func dialTunnel(t *testing.T, topo *userSipTopology, token string) (*tunnelClient, error) {
	t.Helper()
	header := http.Header{}
	header.Set("Cookie", "jwt="+token)
	conn, _, err := websocket.DefaultDialer.Dial(topo.wsURL, header)
	if err != nil {
		return nil, err
	}
	c := &tunnelClient{
		t:          t,
		conn:       conn,
		deliveryID: uuid.NewString(),
		events:     make(chan siptunnel.Envelope, 256),
		replies:    make(chan *ss.SignallingEvent, 64),
		pongs:      make(chan *ss.SignallingEvent, 16),
		calls:      make(chan *siptunnel.SIPCallEvent, 256),
		pending:    make(map[string]chan *siptunnel.CredentialResponse),
		callChans:  make(map[string]chan *siptunnel.SIPCallEvent),
	}
	if err := conn.SetReadDeadline(time.Now().Add(5 * time.Second)); err != nil {
		conn.Close()
		return nil, err
	}
	_, data, err := conn.ReadMessage()
	if err != nil {
		conn.Close()
		return nil, fmt.Errorf("endpoint hello: %w", err)
	}
	var hello ss.SignallingEvent
	if err := json.Unmarshal(data, &hello); err != nil || hello.S2CEv == nil || hello.S2CEv.Endpoint == nil {
		conn.Close()
		return nil, errors.New("the first frame is not an endpoint hello")
	}
	_ = conn.SetReadDeadline(time.Time{})
	c.provider = hello.From
	c.endpoint = *hello.S2CEv.Endpoint
	if !c.endpoint.IsUnicast() || c.endpoint.LinkId == "" {
		conn.Close()
		return nil, fmt.Errorf("endpoint hello has invalid complete address %+v", c.endpoint)
	}
	go c.readLoop()
	if err := c.register(); err != nil {
		c.close()
		return nil, err
	}
	return c, nil
}

func mustDialTunnel(t *testing.T, topo *userSipTopology, token string) *tunnelClient {
	t.Helper()
	client, err := dialTunnel(t, topo, token)
	if err != nil {
		t.Fatalf("dial the signalling endpoint: %v", err)
	}
	t.Cleanup(client.close)
	return client
}

func (c *tunnelClient) close() {
	c.closeOnce.Do(func() { _ = c.conn.Close() })
}

func (c *tunnelClient) write(ev *ss.SignallingEvent) error {
	ev = ev.DeepCopy()
	if ev.TTL == 0 {
		ev.TTL = ss.DefaultTTL
	}
	if (ev.C2SEv != nil || ev.C2CEv != nil) && ev.To.IsZero() {
		ev.To = c.provider
	}
	data, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.conn.WriteMessage(websocket.TextMessage, data)
}

func (c *tunnelClient) readLoop() {
	for {
		_, data, err := c.conn.ReadMessage()
		if err != nil {
			c.close()
			return
		}
		var ev ss.SignallingEvent
		if json.Unmarshal(data, &ev) != nil {
			continue
		}
		c.dispatch(&ev)
	}
}

func (c *tunnelClient) dispatch(ev *ss.SignallingEvent) {
	if broadcast := ev.Broadcast; broadcast != nil && broadcast.ARP != nil {
		// A terminal answers ARP only for the layer-3 address it holds.
		arp := broadcast.ARP
		if arp.Operation == ss.ARPOperationRequest && arp.ChannelId == ss.WellKnownChIdSIP && arp.SubscriberId == c.self {
			inReplyTo := ev.MsgId
			_ = c.write(&ss.SignallingEvent{
				To:        ev.From,
				MsgId:     ss.MsgId(uuid.NewString()),
				InReplyTo: &inReplyTo,
				Broadcast: &ss.BroadcastEv{ARP: &ss.ARPEv{
					Operation:          ss.ARPOperationReply,
					ChannelId:          arp.SenderChannelId,
					SubscriberId:       arp.SenderSubscriberId,
					SenderChannelId:    arp.ChannelId,
					SenderSubscriberId: arp.SubscriberId,
				}},
			})
		}
		return
	}
	if ev.S2CEv != nil {
		c.replies <- ev
		return
	}
	c2c := ev.C2CEv
	if c2c == nil || c2c.ChannelId != ss.WellKnownChIdSIP {
		return
	}
	if c2c.Pong != nil {
		c.pongs <- ev
		return
	}
	// Only the service's own stamped identity may speak to this delivery.
	if c2c.FromSubscriber != siptunnel.ServiceSubscriberID || c2c.Opaque == "" {
		return
	}
	var envelope siptunnel.Envelope
	if json.Unmarshal([]byte(c2c.Opaque), &envelope) != nil || envelope.DeliveryID != c.deliveryID {
		return
	}
	switch {
	case envelope.Ping != nil:
		_ = c.sendEnvelope(siptunnel.Envelope{DeliveryID: c.deliveryID, Pong: &siptunnel.PingPong{
			PingId:            envelope.Ping.PingId,
			SequenceNumber:    envelope.Ping.SequenceNumber,
			AckSequenceNumber: envelope.Ping.SequenceNumber + 1,
		}})
	case envelope.CredentialsResult != nil:
		c.mu.Lock()
		pending := c.pending[envelope.CredentialsResult.RequestID]
		delete(c.pending, envelope.CredentialsResult.RequestID)
		c.mu.Unlock()
		if pending != nil {
			pending <- envelope.CredentialsResult
		}
	case envelope.SIPCall != nil:
		c.mu.Lock()
		routed := c.callChans[envelope.SIPCall.CallId]
		c.mu.Unlock()
		if routed != nil {
			routed <- envelope.SIPCall
		} else {
			c.calls <- envelope.SIPCall
		}
	case envelope.SIPMessage != nil:
		c.events <- envelope
	default:
		c.events <- envelope
	}
}

func (c *tunnelClient) register() error {
	visible := false
	if err := c.write(&ss.SignallingEvent{
		To:    c.provider,
		MsgId: ss.MsgId(uuid.NewString()),
		C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
			ChannelId: ss.WellKnownChIdSIP,
			Visible:   &visible,
		}},
	}); err != nil {
		return err
	}
	select {
	case reply := <-c.replies:
		if reply.S2CEv.Err != nil || reply.S2CEv.RegisterResult == nil {
			return fmt.Errorf("sip channel registration: %+v", reply.S2CEv)
		}
		c.self = reply.S2CEv.RegisterResult.SubscriberId
		return nil
	case <-time.After(5 * time.Second):
		return errors.New("sip channel registration timed out")
	}
}

func (c *tunnelClient) sendEnvelope(envelope siptunnel.Envelope) error {
	envelope.DeliveryID = c.deliveryID
	data, err := json.Marshal(envelope)
	if err != nil {
		return err
	}
	return c.write(&ss.SignallingEvent{
		To:    c.provider,
		MsgId: ss.MsgId(uuid.NewString()),
		C2CEv: &ss.ClientToClientEv{
			ChannelId:      ss.WellKnownChIdSIP,
			FromSubscriber: c.self,
			ToSubscriber:   siptunnel.ServiceSubscriberID,
			Opaque:         string(data),
		},
	})
}

// probe sends one signalling-layer c2c ping to the service address and
// reports whether it was answered. A relay error means the service is not
// registered there; silence means it does not respond.
func (c *tunnelClient) probe(timeout time.Duration) bool {
	if err := c.write(&ss.SignallingEvent{
		To:    c.provider,
		MsgId: ss.MsgId(uuid.NewString()),
		C2CEv: &ss.ClientToClientEv{
			ChannelId:      ss.WellKnownChIdSIP,
			FromSubscriber: c.self,
			ToSubscriber:   siptunnel.ServiceSubscriberID,
			Ping:           &ss.PingPongMsg{PingId: uuid.NewString(), SequenceNumber: 1},
		},
	}); err != nil {
		return false
	}
	select {
	case <-c.pongs:
		return true
	case reply := <-c.replies:
		return reply.S2CEv.Err == nil
	case <-time.After(timeout):
		return false
	}
}

// probeError sends a probe and returns the relay's answer: nil for a pong,
// the signalling error for an unresolvable service address.
func (c *tunnelClient) probeError(timeout time.Duration) *ss.SSToClientErrEv {
	if err := c.write(&ss.SignallingEvent{
		To:    c.provider,
		MsgId: ss.MsgId(uuid.NewString()),
		C2CEv: &ss.ClientToClientEv{
			ChannelId:      ss.WellKnownChIdSIP,
			FromSubscriber: c.self,
			ToSubscriber:   siptunnel.ServiceSubscriberID,
			Ping:           &ss.PingPongMsg{PingId: uuid.NewString(), SequenceNumber: 1},
		},
	}); err != nil {
		return nil
	}
	select {
	case <-c.pongs:
		return nil
	case reply := <-c.replies:
		return reply.S2CEv.Err
	case <-time.After(timeout):
		return nil
	}
}

// hello announces this delivery and waits for the service's acknowledgement.
func (c *tunnelClient) hello() {
	c.t.Helper()
	if err := c.sendEnvelope(siptunnel.Envelope{Hello: &siptunnel.Hello{}}); err != nil {
		c.t.Fatalf("send hello: %v", err)
	}
	deadline := time.After(10 * time.Second)
	for {
		select {
		case envelope := <-c.events:
			if envelope.HelloAck {
				return
			}
		case <-deadline:
			c.t.Fatal("the service never acknowledged the delivery")
		}
	}
}

func (c *tunnelClient) request(request siptunnel.CredentialRequest) *siptunnel.CredentialResponse {
	c.t.Helper()
	if request.RequestID == "" {
		request.RequestID = uuid.NewString()
	}
	pending := make(chan *siptunnel.CredentialResponse, 1)
	c.mu.Lock()
	c.pending[request.RequestID] = pending
	c.mu.Unlock()
	if err := c.sendEnvelope(siptunnel.Envelope{Credentials: &request}); err != nil {
		c.t.Fatalf("send credential request: %v", err)
	}
	select {
	case response := <-pending:
		return response
	case <-time.After(15 * time.Second):
		c.t.Fatalf("credential request %q timed out", request.Op)
		return nil
	}
}

// createCredential saves an enabled credential and returns its id.
func (c *tunnelClient) createCredential(server, username, password string) string {
	c.t.Helper()
	response := c.request(siptunnel.CredentialRequest{
		Op: siptunnel.CredentialOpCreate,
		Input: mustJSON(c.t, siptunnel.CredentialInput{
			Server: server, Username: username, Password: password, Transport: "udp",
		}),
	})
	if response.Status != 201 || response.Credential == nil {
		c.t.Fatalf("create credential = %+v", response)
	}
	return response.Credential.ID
}

func mustJSON(t *testing.T, value any) json.RawMessage {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatalf("marshal %T: %v", value, err)
	}
	return data
}

// waitRegistered polls the credential list until the credential is registered.
func (c *tunnelClient) waitRegistered(credentialID string) siptunnel.Credential {
	c.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		response := c.request(siptunnel.CredentialRequest{Op: siptunnel.CredentialOpList})
		if response.Status != 200 {
			c.t.Fatalf("list credentials = %+v", response)
		}
		for _, credential := range response.Credentials {
			if credential.ID == credentialID && credential.Registration.State == "registered" {
				return credential
			}
		}
		time.Sleep(100 * time.Millisecond)
	}
	c.t.Fatalf("credential %s never reached the registered state", credentialID)
	return siptunnel.Credential{}
}

// browserCall is one call's browser side: a Pion peer connection whose offer
// and ICE travel through the tunnel, and whose RTP is relayed to SIP.
type browserCall struct {
	t      *testing.T
	client *tunnelClient
	callID string
	pc     *webrtc.PeerConnection
	track  *webrtc.TrackLocalStaticRTP
	events chan *siptunnel.SIPCallEvent

	inbound  atomic.Int64
	outbound atomic.Int64

	mu            sync.Mutex
	states        []string
	history       []*siptunnel.SIPCallEvent
	remoteSet     bool
	pendingRemote []webrtc.ICECandidateInit
	pendingLocal  []webrtc.ICECandidateInit
	offerSent     bool

	stop     chan struct{}
	stopOnce sync.Once
}

func newBrowserPeerConnection() (*webrtc.PeerConnection, error) {
	settings := webrtc.SettingEngine{}
	settings.SetIncludeLoopbackCandidate(true)
	settings.SetICEMulticastDNSMode(ice.MulticastDNSModeDisabled)
	engine := &webrtc.MediaEngine{}
	if err := engine.RegisterDefaultCodecs(); err != nil {
		return nil, err
	}
	// Browsers offer telephone-event; Pion's defaults intentionally omit it.
	if err := engine.RegisterCodec(rtc.TelephoneEventCodec, webrtc.RTPCodecTypeAudio); err != nil {
		return nil, err
	}
	return webrtc.NewAPI(webrtc.WithMediaEngine(engine), webrtc.WithSettingEngine(settings)).NewPeerConnection(webrtc.Configuration{})
}

// startCall registers a local call object for callID: the peer connection,
// its audio track and the event pump. The caller then sends the offer.
func (c *tunnelClient) startCall(callID string) *browserCall {
	c.t.Helper()
	pc, err := newBrowserPeerConnection()
	if err != nil {
		c.t.Fatalf("browser peer connection: %v", err)
	}
	track, err := webrtc.NewTrackLocalStaticRTP(webrtc.RTPCodecParameters{
		RTPCodecCapability: webrtc.RTPCodecCapability{
			MimeType: webrtc.MimeTypePCMU, ClockRate: 8000, Channels: 1,
		},
		PayloadType: 0,
	}.RTPCodecCapability, "audio", "browser")
	if err != nil {
		c.t.Fatalf("browser audio track: %v", err)
	}
	if _, err := pc.AddTrack(track); err != nil {
		c.t.Fatalf("add the browser audio track: %v", err)
	}
	call := &browserCall{
		t: c.t, client: c, callID: callID, pc: pc, track: track,
		events: make(chan *siptunnel.SIPCallEvent, 128),
		stop:   make(chan struct{}),
	}
	c.mu.Lock()
	c.callChans[callID] = call.events
	c.mu.Unlock()

	pc.OnICECandidate(func(candidate *webrtc.ICECandidate) {
		var wire webrtc.ICECandidateInit
		if candidate != nil {
			wire = candidate.ToJSON()
		} else {
			wire = webrtc.ICECandidateInit{Candidate: ""}
		}
		call.mu.Lock()
		sent := call.offerSent
		if !sent {
			call.pendingLocal = append(call.pendingLocal, wire)
		}
		call.mu.Unlock()
		if sent {
			call.sendCandidate(wire)
		}
	})
	pc.OnTrack(func(remote *webrtc.TrackRemote, _ *webrtc.RTPReceiver) {
		go func() {
			for {
				if _, _, err := remote.ReadRTP(); err != nil {
					return
				}
				call.inbound.Add(1)
			}
		}()
	})
	go call.pump()
	return call
}

func (call *browserCall) pump() {
	for {
		select {
		case <-call.stop:
			return
		case event := <-call.events:
			call.handle(event)
		}
	}
}

func (call *browserCall) handle(event *siptunnel.SIPCallEvent) {
	call.mu.Lock()
	call.history = append(call.history, event)
	if event.State != "" {
		call.states = append(call.states, event.State)
	}
	call.mu.Unlock()
	if event.SessionDesc != nil && event.SessionDesc.Type == webrtc.SDPTypeAnswer {
		if err := call.pc.SetRemoteDescription(*event.SessionDesc); err != nil {
			call.t.Errorf("apply the service's answer: %v", err)
			return
		}
		call.mu.Lock()
		call.remoteSet = true
		pending := call.pendingRemote
		call.pendingRemote = nil
		call.mu.Unlock()
		for _, candidate := range pending {
			call.addRemoteCandidate(candidate)
		}
		return
	}
	if event.Action == "ice" && event.RTCICECandidate != nil {
		call.mu.Lock()
		ready := call.remoteSet
		if !ready {
			call.pendingRemote = append(call.pendingRemote, *event.RTCICECandidate)
		}
		call.mu.Unlock()
		if ready {
			call.addRemoteCandidate(*event.RTCICECandidate)
		}
	}
}

func (call *browserCall) addRemoteCandidate(candidate webrtc.ICECandidateInit) {
	if err := call.pc.AddICECandidate(candidate); err != nil {
		call.t.Errorf("add the service's ICE candidate: %v", err)
	}
}

func (call *browserCall) sendCandidate(candidate webrtc.ICECandidateInit) {
	_ = call.client.sendEnvelope(siptunnel.Envelope{SIPCall: &siptunnel.SIPCallEvent{
		CallId: call.callID, Action: "ice", RTCICECandidate: &candidate,
	}})
}

// sendOffer creates the browser's SDP offer and sends it as action.
func (call *browserCall) sendOffer(action string, credentialID, target string) {
	call.t.Helper()
	offer, err := call.pc.CreateOffer(nil)
	if err != nil {
		call.t.Fatalf("browser offer: %v", err)
	}
	if err := call.pc.SetLocalDescription(offer); err != nil {
		call.t.Fatalf("set the browser's local description: %v", err)
	}
	local := call.pc.LocalDescription()
	if err := call.client.sendEnvelope(siptunnel.Envelope{SIPCall: &siptunnel.SIPCallEvent{
		CallId:       call.callID,
		Action:       action,
		CredentialId: credentialID,
		Target:       target,
		Kind:         "voice",
		SessionDesc:  &webrtc.SessionDescription{Type: local.Type, SDP: local.SDP},
	}}); err != nil {
		call.t.Fatalf("send the browser offer: %v", err)
	}
	call.mu.Lock()
	call.offerSent = true
	pending := call.pendingLocal
	call.pendingLocal = nil
	call.mu.Unlock()
	for _, candidate := range pending {
		call.sendCandidate(candidate)
	}
}

func (call *browserCall) control(action string) {
	if err := call.client.sendEnvelope(siptunnel.Envelope{SIPCall: &siptunnel.SIPCallEvent{
		CallId: call.callID, Action: action,
	}}); err != nil {
		call.t.Errorf("send %s: %v", action, err)
	}
}

// startMedia sends PCMU packets on the browser's track every 20 ms.
func (call *browserCall) startMedia() {
	go func() {
		ticker := time.NewTicker(20 * time.Millisecond)
		defer ticker.Stop()
		payload := make([]byte, 160)
		for index := range payload {
			payload[index] = 0xFF
		}
		var sequence uint16
		var timestamp uint32
		for {
			select {
			case <-call.stop:
				return
			case <-ticker.C:
				packet := &rtp.Packet{
					Header: rtp.Header{
						Version: 2, PayloadType: 0, SequenceNumber: sequence,
						Timestamp: timestamp, SSRC: 0x0BADC0DE,
					},
					Payload: payload,
				}
				if err := call.track.WriteRTP(packet); err != nil {
					return
				}
				call.outbound.Add(1)
				sequence++
				timestamp += 160
			}
		}
	}()
}

// waitEvent waits for the first event of this call matching pred.
func (call *browserCall) waitEvent(what string, pred func(*siptunnel.SIPCallEvent) bool) *siptunnel.SIPCallEvent {
	call.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		call.mu.Lock()
		for _, event := range call.history {
			if pred(event) {
				call.mu.Unlock()
				return event
			}
		}
		call.mu.Unlock()
		time.Sleep(10 * time.Millisecond)
	}
	call.t.Fatalf("call %s never produced %s", call.callID, what)
	return nil
}

func (call *browserCall) waitState(state string) {
	call.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		call.mu.Lock()
		for _, seen := range call.states {
			if seen == state {
				call.mu.Unlock()
				return
			}
		}
		call.mu.Unlock()
		time.Sleep(10 * time.Millisecond)
	}
	call.mu.Lock()
	states := append([]string(nil), call.states...)
	call.mu.Unlock()
	call.t.Fatalf("call %s never reached %q (states %v)", call.callID, state, states)
}

func (call *browserCall) waitMedia() {
	call.t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for time.Now().Before(deadline) {
		if call.inbound.Load() >= 20 && call.outbound.Load() >= 20 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	call.t.Fatalf("call %s carried no two-way media (inbound %d, outbound %d packets)",
		call.callID, call.inbound.Load(), call.outbound.Load())
}

func (call *browserCall) close() {
	call.stopOnce.Do(func() {
		close(call.stop)
		_ = call.pc.Close()
		call.client.mu.Lock()
		delete(call.client.callChans, call.callID)
		call.client.mu.Unlock()
	})
}

// dial places an outbound call through the tunnel and returns its browser side.
func (c *tunnelClient) dial(credentialID, target string) *browserCall {
	c.t.Helper()
	return c.dialWithID(credentialID, target, uuid.NewString())
}

// dialWithID is also the browser fixture for a sip-bot browser.dial request:
// the bot assigns the resource id, while the real browser offer stays here.
func (c *tunnelClient) dialWithID(credentialID, target, callID string) *browserCall {
	c.t.Helper()
	call := c.startCall(callID)
	c.t.Cleanup(call.close)
	call.sendOffer("dial", credentialID, target)
	return call
}

// accept answers the ringing inbound callID with a browser offer.
func (c *tunnelClient) accept(callID string) *browserCall {
	c.t.Helper()
	call := c.startCall(callID)
	c.t.Cleanup(call.close)
	call.sendOffer("accept", "", "")
	return call
}

// waitRinging waits for the next unrouted call event in the ringing state
// and returns it.
func (c *tunnelClient) waitRinging() *siptunnel.SIPCallEvent {
	c.t.Helper()
	deadline := time.After(20 * time.Second)
	for {
		select {
		case event := <-c.calls:
			if event.State == "ringing" && event.Direction == "incoming" {
				return event
			}
		case <-deadline:
			c.t.Fatal("no inbound call rang this delivery")
			return nil
		}
	}
}

// waitCallEvent waits for the next unrouted call event matching pred.
func (c *tunnelClient) waitCallEvent(what string, pred func(*siptunnel.SIPCallEvent) bool) *siptunnel.SIPCallEvent {
	c.t.Helper()
	deadline := time.After(20 * time.Second)
	for {
		select {
		case event := <-c.calls:
			if pred(event) {
				return event
			}
		case <-deadline:
			c.t.Fatalf("timed out waiting for %s", what)
			return nil
		}
	}
}

func (c *tunnelClient) sendMessage(credentialID, target, text string) string {
	c.t.Helper()
	messageID := uuid.NewString()
	if err := c.sendEnvelope(siptunnel.Envelope{SIPMessage: &siptunnel.SIPMessageEvent{
		MessageId: messageID, CredentialId: credentialID, Target: target, Text: text, Action: "send",
	}}); err != nil {
		c.t.Fatalf("send SIP MESSAGE: %v", err)
	}
	return messageID
}

func (c *tunnelClient) waitMessage(what string, pred func(*siptunnel.SIPMessageEvent) bool) *siptunnel.SIPMessageEvent {
	c.t.Helper()
	deadline := time.After(20 * time.Second)
	for {
		select {
		case envelope := <-c.events:
			if envelope.SIPMessage != nil && pred(envelope.SIPMessage) {
				return envelope.SIPMessage
			}
		case <-deadline:
			c.t.Fatalf("timed out waiting for %s", what)
			return nil
		}
	}
}
