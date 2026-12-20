package websocket_ss

import (
	"bytes"
	"context"
	"encoding/binary"
	"errors"
	"io"
	"strconv"
	"testing"
	"time"

	"personal-site/pkg/models/ss"
)

func framedPayload(payload []byte) []byte {
	frame := make([]byte, webTransportHeaderSize, webTransportHeaderSize+len(payload))
	binary.BigEndian.PutUint32(frame, uint32(len(payload)))
	return append(frame, payload...)
}

func TestWebTransportFrameReadHandlesSplitAndCoalescedWrites(t *testing.T) {
	wire := append(framedPayload([]byte(`{"msgId":"first"}`)), framedPayload([]byte(`{"msgId":"second"}`))...)
	for _, chunkSize := range []int{1, 2, 3, 4, 7, len(wire)} {
		t.Run("chunk-"+strconv.Itoa(chunkSize), func(t *testing.T) {
			reader := io.NopCloser(&chunkReader{data: wire, chunkSize: chunkSize})
			for _, want := range []string{`{"msgId":"first"}`, `{"msgId":"second"}`} {
				got, err := readWebTransportFrame(reader)
				if err != nil || string(got) != want {
					t.Fatalf("read frame = %q, %v; want %q", got, err, want)
				}
			}
		})
	}
}

func TestWebTransportFrameRejectsProtocolViolations(t *testing.T) {
	oversizeHeader := make([]byte, webTransportHeaderSize)
	binary.BigEndian.PutUint32(oversizeHeader, MaxWebTransportPayloadSize+1)
	for _, tc := range []struct {
		name string
		wire []byte
	}{
		{name: "truncated header", wire: []byte{0, 0, 1}},
		{name: "empty", wire: framedPayload(nil)},
		{name: "oversize", wire: oversizeHeader},
		{name: "truncated body", wire: []byte{0, 0, 0, 8, '{', '}'}},
		{name: "invalid UTF-8", wire: framedPayload([]byte{0xff, 0xfe})},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := readWebTransportFrame(bytes.NewReader(tc.wire)); !errors.Is(err, ErrWebTransportFrame) {
				t.Fatalf("read error = %v, want ErrWebTransportFrame", err)
			}
		})
	}
	if _, err := readWebTransportFrame(bytes.NewReader(nil)); !errors.Is(err, io.EOF) {
		t.Fatalf("clean EOF = %v, want io.EOF", err)
	}
}

func TestWebTransportFrameWriteHandlesShortWrites(t *testing.T) {
	writer := &shortWriter{max: 2}
	payload := []byte(`{"msgId":"short-writes"}`)
	if err := writeWebTransportFrame(writer, payload); err != nil {
		t.Fatalf("write frame: %v", err)
	}
	got, err := readWebTransportFrame(bytes.NewReader(writer.Bytes()))
	if err != nil || !bytes.Equal(got, payload) {
		t.Fatalf("round trip = %q, %v; want %q", got, err, payload)
	}
	if writer.calls < 2+len(payload)/2 {
		t.Fatalf("Write calls = %d, short writer was not exercised", writer.calls)
	}
}

func TestWebTransportFrameWriteRejectsInvalidPayload(t *testing.T) {
	for _, payload := range [][]byte{nil, make([]byte, MaxWebTransportPayloadSize+1), {0xff}} {
		if err := writeWebTransportFrame(io.Discard, payload); !errors.Is(err, ErrWebTransportFrame) {
			t.Fatalf("write payload length %d error = %v, want ErrWebTransportFrame", len(payload), err)
		}
	}
}

func TestWebTransportPortUsesSharedIdentityNormalization(t *testing.T) {
	identity := ss.EPAddr{UserId: "user", UserSessionId: "session", LinkId: "wt-link"}
	port := NewWebTransportPort(nil, nil, identity, "authenticated-name", "authenticated-subscriber", 0)
	event := &ss.SignallingEvent{
		From: ss.EPAddr{UserId: "forged", UserSessionId: "forged", LinkId: "forged"},
		C2SEv: &ss.ClientToSSEv{Register: &ss.ClientToSSRegEv{
			ChannelId: ss.WellKnownChIdSIP, SubscriberId: "forged", Username: "forged",
		}},
		C2CEv: &ss.ClientToClientEv{ChannelId: ss.WellKnownChIdSIP, FromSubscriber: "forged"},
	}
	got := port.Normalize(event)
	if got.From != identity || got.C2SEv.Register.Username != "authenticated-name" ||
		got.C2SEv.Register.SubscriberId != "authenticated-subscriber" ||
		got.C2CEv.FromSubscriber != "authenticated-subscriber" || got.C2CEv.FromUserId != identity.UserId {
		t.Fatalf("normalized WT event = %+v, want authenticated identity", got)
	}
}

func TestHubOnRemovedCleansWebSocketAndWebTransportPorts(t *testing.T) {
	for _, transport := range []string{"websocket", "webtransport"} {
		t.Run(transport, func(t *testing.T) {
			ctx, cancel := context.WithCancel(context.Background())
			providerIn := make(chan *ss.SignallingEvent, 1)
			providerOut := make(chan *ss.SignallingEvent)
			sw := NewSwitch(NewChannelPort(testProviderAddr, providerIn, providerOut))
			h := NewWebSocketSSHandler(ctx, sw, nil)
			t.Cleanup(func() {
				cancel()
				<-h.hubDone
			})
			source := newForwardTestConn(ss.EPAddr{UserId: "source", UserSessionId: "source", LinkId: "source"})
			var target clientPort
			identity := ss.EPAddr{UserId: "target", UserSessionId: "target", LinkId: "target"}
			if transport == "websocket" {
				target = newForwardTestConn(identity)
			} else {
				wt := newWebTransportPort(nil, nil, identity, "", "", 0)
				wt.queue = make(chan *ss.SignallingEvent, 1)
				target = wt
			}
			if !h.register(source) || !h.register(target) {
				t.Fatal("register test ports")
			}
			// Force direct forwarding to fail. Switch detaches the slow target and
			// invokes OnRemoved outside its actor; the hub must then close either
			// transport's queue rather than recognizing only WebSocketPort.
			if !target.Send(ctx, &ss.SignallingEvent{MsgId: "fill"}) {
				t.Fatal("fill target queue")
			}
			if !sw.Input(ctx, source, &ss.SignallingEvent{From: source.Endpoint(), To: target.Endpoint(), MsgId: "overflow"}) {
				t.Fatal("input failed")
			}
			select {
			case <-targetClosed(target):
			case <-time.After(time.Second):
				t.Fatal("removed port was not closed by the shared hub")
			}
			if sw.Attached(target) {
				t.Fatal("removed port remains attached to Switch")
			}
		})
	}
}

func targetClosed(port clientPort) <-chan struct{} {
	switch p := port.(type) {
	case *WebSocketPort:
		return p.done
	case *WebTransportPort:
		return p.done
	default:
		panic("unknown test client port")
	}
}

type chunkReader struct {
	data      []byte
	chunkSize int
}

func (r *chunkReader) Read(p []byte) (int, error) {
	if len(r.data) == 0 {
		return 0, io.EOF
	}
	n := min(len(p), len(r.data), r.chunkSize)
	copy(p, r.data[:n])
	r.data = r.data[n:]
	return n, nil
}

type shortWriter struct {
	bytes.Buffer
	max   int
	calls int
}

func (w *shortWriter) Write(p []byte) (int, error) {
	w.calls++
	if len(p) > w.max {
		p = p[:w.max]
	}
	return w.Buffer.Write(p)
}
