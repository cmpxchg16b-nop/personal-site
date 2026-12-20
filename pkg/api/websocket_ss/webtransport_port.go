package websocket_ss

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"time"
	"unicode/utf8"

	"github.com/quic-go/webtransport-go"

	"personal-site/pkg/models/ss"
)

const (
	// MaxWebTransportPayloadSize bounds each length-prefixed JSON payload.
	MaxWebTransportPayloadSize = 1 << 20
	webTransportHeaderSize     = 4
)

// ErrWebTransportFrame identifies a framing violation. Any such error closes
// the session rather than attempting to resynchronize an unreliable boundary.
var ErrWebTransportFrame = errors.New("invalid WebTransport signalling frame")

type webTransportStream interface {
	io.ReadWriteCloser
	SetWriteDeadline(time.Time) error
	CancelRead(webtransport.StreamErrorCode)
	CancelWrite(webtransport.StreamErrorCode)
}

// WebTransportPort adapts one client-created reliable bidirectional stream to
// the same bounded Port and authenticated identity policy as WebSocket.
type WebTransportPort struct {
	clientPortState
	session *webtransport.Session
	stream  webTransportStream
}

func NewWebTransportPort(session *webtransport.Session, stream *webtransport.Stream, identity ss.EPAddr, username string, identitySubscriberID ss.SubscriberId, writeTimeout time.Duration) *WebTransportPort {
	return newWebTransportPort(session, stream, identity, username, identitySubscriberID, writeTimeout)
}

func newWebTransportPort(session *webtransport.Session, stream webTransportStream, identity ss.EPAddr, username string, identitySubscriberID ss.SubscriberId, writeTimeout time.Duration) *WebTransportPort {
	return &WebTransportPort{
		clientPortState: newClientPortState(identity, username, identitySubscriberID, writeTimeout),
		session:         session,
		stream:          stream,
	}
}

// readWebTransportFrame reads exactly one frame, including when the reliable
// stream splits or coalesces the application's writes.
func readWebTransportFrame(r io.Reader) ([]byte, error) {
	var header [webTransportHeaderSize]byte
	if _, err := io.ReadFull(r, header[:]); err != nil {
		if errors.Is(err, io.EOF) {
			return nil, io.EOF
		}
		return nil, fmt.Errorf("%w: truncated length header: %v", ErrWebTransportFrame, err)
	}
	length := binary.BigEndian.Uint32(header[:])
	if length == 0 {
		return nil, fmt.Errorf("%w: empty payload", ErrWebTransportFrame)
	}
	if length > MaxWebTransportPayloadSize {
		return nil, fmt.Errorf("%w: payload length %d exceeds %d", ErrWebTransportFrame, length, MaxWebTransportPayloadSize)
	}
	payload := make([]byte, int(length))
	if _, err := io.ReadFull(r, payload); err != nil {
		return nil, fmt.Errorf("%w: truncated payload: %v", ErrWebTransportFrame, err)
	}
	if !utf8.Valid(payload) {
		return nil, fmt.Errorf("%w: payload is not UTF-8", ErrWebTransportFrame)
	}
	return payload, nil
}

// ReadEvent skips malformed JSON exactly like WebSocket, but treats framing
// and UTF-8 violations as fatal protocol errors.
func (p *WebTransportPort) ReadEvent() (*ss.SignallingEvent, error) {
	for {
		data, err := readWebTransportFrame(p.stream)
		if err != nil {
			return nil, err
		}
		var parsed ss.SignallingEvent
		if err := json.Unmarshal(data, &parsed); err != nil {
			continue
		}
		return p.Normalize(&parsed), nil
	}
}

// RunInput connects this Port directly to the Switch without a Handler data path.
func (p *WebTransportPort) RunInput(ctx context.Context, sw *Switch) {
	for {
		ev, err := p.ReadEvent()
		if err != nil {
			return
		}
		if !sw.Input(ctx, p, ev) {
			return
		}
	}
}

func writeAll(w io.Writer, data []byte) error {
	for len(data) > 0 {
		n, err := w.Write(data)
		if err != nil {
			return err
		}
		if n <= 0 || n > len(data) {
			return io.ErrShortWrite
		}
		data = data[n:]
	}
	return nil
}

func writeWebTransportFrame(w io.Writer, payload []byte) error {
	if len(payload) == 0 || len(payload) > MaxWebTransportPayloadSize || !utf8.Valid(payload) {
		return fmt.Errorf("%w: invalid outbound payload length %d or encoding", ErrWebTransportFrame, len(payload))
	}
	var header [webTransportHeaderSize]byte
	binary.BigEndian.PutUint32(header[:], uint32(len(payload)))
	if err := writeAll(w, header[:]); err != nil {
		return err
	}
	return writeAll(w, payload)
}

// WritePump is the sole owner of stream writes. It handles short writes and
// applies one deadline to the complete header+payload frame.
func (p *WebTransportPort) WritePump(ctx context.Context) {
	defer p.closeTransport()
	defer p.CloseQueue()
	for {
		select {
		case <-ctx.Done():
			return
		case <-p.done:
			return
		case ev := <-p.queue:
			data, err := json.Marshal(ev)
			if err != nil {
				continue
			}
			if len(data) > MaxWebTransportPayloadSize {
				return
			}
			if err := p.stream.SetWriteDeadline(time.Now().Add(p.writeTimeout)); err != nil {
				return
			}
			if err := writeWebTransportFrame(p.stream, data); err != nil {
				return
			}
		}
	}
}

// closeTransport runs only in transport goroutines, never in the hub actor.
// Cancelling both directions is necessary to release a peer blocked in Read or
// AcceptStream; Stream.Close alone closes only the send direction.
func (p *WebTransportPort) closeTransport() {
	if p.stream != nil {
		p.stream.CancelRead(0)
		p.stream.CancelWrite(0)
		_ = p.stream.Close()
	}
	if p.session != nil {
		_ = p.session.CloseWithError(0, "")
	}
}

var _ Port = (*WebTransportPort)(nil)
var _ clientPort = (*WebTransportPort)(nil)
