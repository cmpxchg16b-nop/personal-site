package e2e

import (
	"context"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/emiago/diago"
	"github.com/emiago/diago/media"
	"github.com/emiago/sipgo"
	"github.com/emiago/sipgo/sip"
)

// loopbackPBX is the simulated SIP network the e2e tests register to and
// call: a registrar (digest REGISTER), a UAS that answers the calls the sip
// subcommand places, a UAC that places inbound calls to a registered contact,
// and a pager-mode MESSAGE endpoint. Its media side echoes RTP, so one
// browser sender exercises both directions of the relay.

type pbxRegistration struct {
	kind    string // "register" or "unregister"
	from    string
	contact string
	source  string
}

type pbxMessage struct {
	from   string
	to     string
	body   string
	source string
}

type pbxCall struct {
	direction string // "outbound": the service dialled the PBX; "inbound": the PBX dialled the service
	inbound   bool

	rtpIn  atomic.Int64
	rtpOut atomic.Int64
	dtmf   chan uint8
	done   chan struct{}

	client *diago.DialogClientSession

	mu     sync.Mutex
	closed bool
}

func (c *pbxCall) end() {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.closed {
		c.closed = true
		close(c.done)
	}
}

type loopbackPBX struct {
	t       *testing.T
	address string

	client *sipgo.Client
	uac    *diago.Diago

	outboundCalls chan *pbxCall

	mu            sync.Mutex
	registrations []pbxRegistration
	messages      []pbxMessage
	calls         []*pbxCall
	lastInbound   *pbxCall
	lastError     string
}

func newLoopbackPBX(t *testing.T) *loopbackPBX {
	t.Helper()
	port := reserveUDPPort(t)
	address := net.JoinHostPort("127.0.0.1", strconv.Itoa(port))
	ua, err := sipgo.NewUA(sipgo.WithUserAgent("loopback-pbx"))
	if err != nil {
		t.Fatalf("PBX user agent: %v", err)
	}
	server, err := sipgo.NewServer(ua)
	if err != nil {
		t.Fatalf("PBX server: %v", err)
	}
	p := &loopbackPBX{t: t, address: address, outboundCalls: make(chan *pbxCall, 8)}
	server.OnRegister(p.onRegister)

	ctx, cancel := context.WithCancel(context.Background())
	dg := diago.NewDiago(ua,
		diago.WithServer(server),
		// diago installs its own MESSAGE handler, so the pager-mode endpoint
		// is registered through its option rather than on the server.
		diago.WithMessageHandler(func(request *sip.Request, transaction sip.ServerTransaction) error {
			p.onMessage(request, transaction)
			return nil
		}),
		diago.WithTransport(diago.Transport{Transport: "udp", BindHost: "127.0.0.1", BindPort: port}),
	)
	// The serve handler owns the dialog for its whole lifetime: returning
	// from it makes diago hang the call up, so it runs synchronously here.
	if err := dg.ServeBackground(ctx, p.serveOutbound); err != nil {
		cancel()
		_ = ua.Close()
		t.Fatalf("PBX listener: %v", err)
	}
	client, err := sipgo.NewClient(ua)
	if err != nil {
		cancel()
		_ = ua.Close()
		t.Fatalf("PBX client: %v", err)
	}
	p.client = client

	uacUA, err := sipgo.NewUA(sipgo.WithUserAgent("loopback-pbx-uac"))
	if err != nil {
		cancel()
		_ = ua.Close()
		t.Fatalf("PBX UAC user agent: %v", err)
	}
	p.uac = diago.NewDiago(uacUA, diago.WithTransport(diago.Transport{Transport: "udp", BindHost: "127.0.0.1", BindPort: 0}))

	t.Cleanup(func() {
		cancel()
		_ = ua.Close()
		_ = uacUA.Close()
	})
	return p
}

func (p *loopbackPBX) onRegister(request *sip.Request, transaction sip.ServerTransaction) {
	authorization := request.GetHeader("Authorization")
	if authorization == nil || !strings.Contains(authorization.Value(), `username="`) {
		response := sip.NewResponseFromRequest(request, sip.StatusUnauthorized, "Unauthorized", nil)
		response.AppendHeader(sip.NewHeader("WWW-Authenticate", `Digest realm="loopback", nonce="0123456789abcdef", algorithm=MD5`))
		_ = transaction.Respond(response)
		return
	}
	registration := pbxRegistration{kind: "register", from: request.From().Address.User, source: request.Source()}
	if contact := request.Contact(); contact != nil {
		registration.contact = contact.Address.String()
	}
	if expires := request.GetHeader("Expires"); expires != nil && strings.TrimSpace(expires.Value()) == "0" {
		registration.kind = "unregister"
	}
	p.mu.Lock()
	p.registrations = append(p.registrations, registration)
	p.mu.Unlock()
	// No Expires in the response: the UA keeps its requested lease.
	_ = transaction.Respond(sip.NewResponseFromRequest(request, 200, "OK", nil))
}

func (p *loopbackPBX) onMessage(request *sip.Request, transaction sip.ServerTransaction) {
	p.mu.Lock()
	p.messages = append(p.messages, pbxMessage{
		from:   request.From().Address.User,
		to:     request.Recipient.String(),
		body:   string(request.Body()),
		source: request.Source(),
	})
	p.mu.Unlock()
	_ = transaction.Respond(sip.NewResponseFromRequest(request, 200, "OK", nil))
}

// serveOutbound answers one INVITE the sip subcommand placed: it rings,
// answers with its own media, and echoes RTP until the dialog ends.
func (p *loopbackPBX) serveOutbound(dialog *diago.DialogServerSession) {
	p.t.Logf("PBX outbound INVITE SDP:\n%s", dialog.InviteRequest.Body())
	call := &pbxCall{direction: "outbound", dtmf: make(chan uint8, 32), done: make(chan struct{})}
	defer call.end()
	p.mu.Lock()
	p.calls = append(p.calls, call)
	p.mu.Unlock()
	select {
	case p.outboundCalls <- call:
	default:
	}
	if err := dialog.Ringing(); err != nil {
		p.t.Logf("PBX ringing failed: %v", err)
		return
	}
	// The browser-like offer uses PT 126 for telephone-event. Match that
	// dynamic PT explicitly; diago's default static 101 would otherwise filter
	// the helper out of the answer before user-sip can negotiate it.
	dtmf := media.CodecTelephoneEvent8000
	dtmf.PayloadType = 126
	if err := dialog.AnswerOptions(diago.AnswerOptions{Codecs: []media.Codec{media.CodecAudioUlaw, media.CodecAudioAlaw, dtmf}}); err != nil {
		p.t.Logf("PBX answer failed: %v", err)
		return
	}
	p.t.Logf("PBX outbound answer SDP:\n%s", dialog.MediaSession().LocalSDP())
	p.echo(&dialog.DialogMedia, call)
}

// echo copies every RTP packet the dialog receives back to the sender.
func (p *loopbackPBX) echo(dialog *diago.DialogMedia, call *pbxCall) {
	reader, err := dialog.AudioReader()
	if err != nil {
		return
	}
	writer, err := dialog.AudioWriter()
	if err != nil {
		return
	}
	buffer := make([]byte, media.RTPBufSize)
	for {
		count, err := reader.Read(buffer)
		if count > 0 {
			call.rtpIn.Add(1)
			// RFC 4733's END packet carries the key in byte zero. The
			// ordinary PCMU fixture is 160 bytes, so this cannot confuse
			// its audio with a four-byte event.
			if count == 4 && buffer[1]&0x80 != 0 {
				select {
				case call.dtmf <- buffer[0]:
				default:
				}
			}
			if _, err := writer.Write(buffer[:count]); err != nil {
				return
			}
			call.rtpOut.Add(1)
		}
		if err != nil {
			return
		}
	}
}

// registration returns the latest binding of username, if any.
func (p *loopbackPBX) registration(username string) (pbxRegistration, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for index := len(p.registrations) - 1; index >= 0; index-- {
		if p.registrations[index].from == username && p.registrations[index].kind == "register" {
			return p.registrations[index], true
		}
	}
	return pbxRegistration{}, false
}

func (p *loopbackPBX) registrationCount(username string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	count := 0
	for _, registration := range p.registrations {
		if registration.from == username {
			count++
		}
	}
	return count
}

func (p *loopbackPBX) waitRegistration(t *testing.T, username string) pbxRegistration {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if registration, ok := p.registration(username); ok {
			return registration
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("the sip subcommand never registered %s with the PBX", username)
	return pbxRegistration{}
}

func (p *loopbackPBX) messageCount(body string) int {
	p.mu.Lock()
	defer p.mu.Unlock()
	count := 0
	for _, message := range p.messages {
		if message.body == body {
			count++
		}
	}
	return count
}

// dial places an inbound call to username's registered contact and returns
// once the call is answered. The returned call echoes RTP until hangup. It
// reports failures instead of failing a test, so the browser fixture can
// drive it from an HTTP handler.
func (p *loopbackPBX) dial(username string) (*pbxCall, error) {
	registration, ok := p.registration(username)
	if !ok {
		return nil, fmt.Errorf("no registration for %s", username)
	}
	contact, err := parseContact(registration.contact)
	if err != nil {
		return nil, err
	}
	recipient := sip.Uri{Scheme: "sip", User: username, Host: contact.Host, Port: contact.Port}
	dialog, err := p.uac.NewDialog(recipient, diago.NewDialogOptions{Transport: "udp"})
	if err != nil {
		return nil, fmt.Errorf("PBX dialog: %w", err)
	}
	from := &sip.FromHeader{
		Address: sip.Uri{Scheme: "sip", User: "2002", Host: "pbx.example"},
		Params:  sip.NewParams(),
	}
	from.Params.Add("tag", sip.GenerateTagN(16))
	dialog.InviteRequest.SetDestination(registration.source)

	call := &pbxCall{direction: "inbound", inbound: true, done: make(chan struct{}), client: dialog}
	p.mu.Lock()
	p.calls = append(p.calls, call)
	p.lastInbound = call
	p.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if err := dialog.Invite(ctx, diago.InviteClientOptions{Headers: []sip.Header{from}}); err != nil {
		call.end()
		return nil, fmt.Errorf("PBX INVITE to %s: %w", username, err)
	}
	if err := dialog.Ack(ctx); err != nil {
		call.end()
		return nil, fmt.Errorf("PBX ACK: %w", err)
	}
	go func() {
		defer call.end()
		p.echo(&dialog.DialogMedia, call)
	}()
	return call, nil
}

// mustDial is dial for a test.
func mustDial(t *testing.T, pbx *loopbackPBX, username string) *pbxCall {
	t.Helper()
	call, err := pbx.dial(username)
	if err != nil {
		t.Fatal(err)
	}
	return call
}

// inboundCall returns the most recent call the PBX placed to the service.
func (p *loopbackPBX) inboundCall() *pbxCall {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.lastInbound
}

// state is the PBX's observable state, as JSON.
func (p *loopbackPBX) state() map[string]any {
	p.mu.Lock()
	defer p.mu.Unlock()
	registrations := make([]pbxRegistration, len(p.registrations))
	copy(registrations, p.registrations)
	messages := make([]pbxMessage, len(p.messages))
	copy(messages, p.messages)
	calls := make([]map[string]any, 0, len(p.calls))
	for _, call := range p.calls {
		calls = append(calls, map[string]any{
			"direction": call.direction,
			"rtpIn":     call.rtpIn.Load(),
			"rtpOut":    call.rtpOut.Load(),
			"ended":     call.isEnded(),
		})
	}
	return map[string]any{
		"registrations": registrations,
		"messages":      messages,
		"calls":         calls,
		"lastError":     p.lastError,
	}
}

// recordError keeps the last failure of a control-driven action, so the
// browser fixture can show it without failing the test process.
func (p *loopbackPBX) recordError(err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.lastError = err.Error()
}

func (c *pbxCall) isEnded() bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.closed
}

func (c *pbxCall) hangup(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := c.client.Hangup(ctx); err != nil {
		t.Fatalf("PBX BYE: %v", err)
	}
}

// sendMessage delivers a pager-mode MESSAGE to username's registered contact
// and returns the response status. Like dial it reports failures instead of
// failing a test.
func (p *loopbackPBX) sendMessage(username, body string) (int, error) {
	registration, ok := p.registration(username)
	if !ok {
		return 0, fmt.Errorf("no registration for %s", username)
	}
	contact, err := parseContact(registration.contact)
	if err != nil {
		return 0, err
	}
	recipient := sip.Uri{Scheme: "sip", User: username, Host: contact.Host, Port: contact.Port}
	request := sip.NewRequest(sip.MESSAGE, recipient)
	request.SetDestination(registration.source)
	from := &sip.FromHeader{
		Address: sip.Uri{Scheme: "sip", User: "2002", Host: "pbx.example"},
		Params:  sip.NewParams(),
	}
	from.Params.Add("tag", sip.GenerateTagN(16))
	request.AppendHeader(from)
	request.AppendHeader(&sip.ToHeader{Address: sip.Uri{Scheme: "sip", User: username, Host: "127.0.0.1"}})
	contentType := sip.ContentTypeHeader("text/plain")
	request.AppendHeader(&contentType)
	request.SetBody([]byte(body))
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	response, err := p.client.Do(ctx, request)
	if err != nil {
		return 0, fmt.Errorf("PBX MESSAGE to %s: %w", username, err)
	}
	return response.StatusCode, nil
}

// mustSendMessage is sendMessage for a test.
func mustSendMessage(t *testing.T, pbx *loopbackPBX, username, body string) int {
	t.Helper()
	status, err := pbx.sendMessage(username, body)
	if err != nil {
		t.Fatal(err)
	}
	return status
}

func (p *loopbackPBX) waitOutboundCall(t *testing.T) *pbxCall {
	t.Helper()
	select {
	case call := <-p.outboundCalls:
		return call
	case <-time.After(15 * time.Second):
		t.Fatal("the PBX never received an INVITE from the sip subcommand")
		return nil
	}
}

func (c *pbxCall) waitEnded(t *testing.T) {
	t.Helper()
	select {
	case <-c.done:
	case <-time.After(10 * time.Second):
		t.Fatal("the PBX call never ended")
	}
}

// parseContact reads the host and port out of a registered Contact URI.
func parseContact(raw string) (sip.Uri, error) {
	var uri sip.Uri
	if err := sip.ParseUri(raw, &uri); err != nil {
		return sip.Uri{}, fmt.Errorf("registered Contact %q: %w", raw, err)
	}
	return uri, nil
}

func reserveUDPPort(t *testing.T) int {
	t.Helper()
	connection, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.ParseIP("127.0.0.1")})
	if err != nil {
		t.Skipf("UDP loopback unavailable: %v", err)
	}
	port := connection.LocalAddr().(*net.UDPAddr).Port
	if err := connection.Close(); err != nil {
		t.Fatal(err)
	}
	return port
}
