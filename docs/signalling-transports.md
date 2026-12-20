# WebRTC signalling and transport map

This document distinguishes **session signalling** from application data and
media. The rule is deliberately not “everything JSON is signalling” and not
“everything on a DataChannel is signalling”: SDP, ICE and call control are
signalling; business payloads and their direct flow control are not.

## Transport matrix

| Exchange                               | Path                                                   | Current use                                                                                                             |
| -------------------------------------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Browser ↔ signalling server            | Dedicated Worker; WebTransport `/api/ss/wt` preferred, WebSocket `/api/ss/ws` fallback; unchanged JSON `SignallingEvent` | Registration, roaming, member/channel discovery, keepalive, SS ping/pong                                                |
| Browser ↔ user SIP service             | The same selected SS connection, `c2CEv.opaque` in the invisible sip channel | External user-level SIP service in the independent `sip` subcommand; the main process relays the opaque string without interpreting it (see [tunnel design](user-sip-tunnel-design.md)) |
| Provider ↔ terminals                   | `broadcast.arp` on the same selected SS path, outer L2 flood | Layer-3 `(channelId,subscriberId)` → layer-2 `EPAddr`; the Switch floods only the explicit flood address and never answers |
| Browser ↔ browser                      | The same SS relay, `c2CEv`                             | SDP offer/answer, Trickle ICE, ICE-restart request, SIP-subset call dialog, call-status amendments                      |
| Browser ↔ echo/music bot              | Exactly the same SS c2c relay                          | Ordinary authenticated `HeadlessRTCClient` call/negotiation paths                                                       |
| Browser ↔ sip-bot                     | Main-channel dcmsg + `c2CEv.opaque`                    | Chat commands plus direct `browser.dial` / bot-call DTMF control; no external SIP or RTP in the bot                    |
| sip-bot ↔ user SIP service            | `c2CEv.opaque` in the invisible sip-bot identity channel | Versioned bot requests/events; authenticated delegation of the real user owner; ARP still resolves L3→L2                |
| Go UA / test UA ↔ bot or another Go UA | `WebSocketSignallingTransport` + the same SS c2c relay | Same wire types and negotiation rules as the browser                                                                    |
| Chat and file metadata                 | `dcmsg` on the pair's existing RTCPeerConnection       | Plain text, file-transfer status, ordinary text/file chat-control and their business echoes                             |
| File bytes and chunk ACKs              | `dcbin`                                                | `FILE` chunks and `FACK` cumulative acknowledgements; ACK is part of the file-transfer protocol, not session signalling |
| Audio/video                            | RTP over the existing RTCPeerConnection                | Media tracks added/removed after call acceptance; SDP for those changes is still on the selected SS transport            |
| DTMF                                   | RFC 4733 RTP `telephone-event`                         | Not WebSocket, not DataChannel                                                                                          |
| User SIP service ↔ external SIP UA/PBX | sipgo/diago SIP sockets + RTP                          | REGISTER, INVITE, ACK, CANCEL, BYE, MESSAGE and RTP exist only in the independent `sip` subcommand                       |
| WHEP playback                          | HTTP POST/PATCH/DELETE                                 | A separate HTTP signalling API, not part of the SS/DataChannel subsystem                                                |

## SS wire protocol (WebTransport and WebSocket)

The browser's real connection is owned only by a Dedicated Worker. Main-thread
`SSProxy` serializes the original event before adding a local submission
envelope; the Worker unwraps it and sends only that original JSON. Dedicated
ACK/NACK messages settle local writes and never enter the network or the SS read
streams. WebTransport uses one reliable client-created bidirectional stream with
a four-byte big-endian length per JSON frame; WebSocket retains one text message
per frame. See [Worker and WebTransport design](signalling-connector-webtransport.md)
for queue expiry, one-time WT tickets, TLS and fallback rules.

Every SS message is a JSON `SignallingEvent` with `from`, `to`, required `ttl`,
`msgId`, optional `inReplyTo`, and one of `c2SEv`, `s2CEv`, `c2CEv`,
`broadcast`, `icmp`. `EPAddr{}` is the unknown L2 address;
`{serviceId:"ff:ff:ff:ff:ff:ff",linkId:"ff:ff:ff:ff:ff:ff"}` is the reserved L2 flood address. Complete
user/session/link and service/link addresses are independent, one-Port CAM keys.

The first server frame on every connection is an endpoint hello:
`s2CEv.endpoint` and the envelope `to` both carry the authenticated
`{userId,userSessionId,linkId}` of that exact connection. Browser and Go transports
validate it before registration. Thereafter they accept unicast c2c/s2c/ICMP
only when the complete destination `EPAddr` matches; explicit L2 flood reaches
L3 consumers for their own inner-L3 filtering. Unknown L2 unicast destinations
are always dropped by the Switch, never flooded. Browser identity is also cached in localStorage as a non-
authoritative pre-dial hint, replaced by every valid hello and cleared on
401/logout. Both transports also learn the Provider's own address from hello's
`from`; ordinary outbound events with an empty `to` use that learned address.
Go transports learn afresh from every connection's hello.

ARP uses the top-level `broadcast` slot. On a layer-3 destination cache miss,
the Provider emits an outer-flood `broadcast.arp` request with the target tuple,
its own `epAddr`, and empty sender-L3 fields. Only the matching terminal replies
directly to the request's outer source. A reply exchanges target/sender fields:
`senderChannelId/senderSubscriberId` name the answering terminal and `epAddr`
its L2 address. The Provider learns that mapping and releases queued c2c events.
Switch DAI can validate the sender L3/L2/Port tuple on untrusted ports. See
[Signalling addressing design](signalling-addressing-design.md).

Locally originated events start with TTL 64. A Provider routing hop rewrites
the outer `from` to its own address and decrements TTL once; direct L2 switching
does neither. Every L3 endpoint drops an input with TTL zero and, except for
another ICMP event, an L2 flood, or an unusable source, returns a fresh
`icmp.error {type:11,code:0,message,original:{msgId,from,to,ttl}}`. The quoted
header carries no application payload, and `original.msgId` rather than outer
`inReplyTo` correlates this asynchronous error. Provider-local replies use the
observed input L2 source directly, with fresh TTL and no new ARP exchange.

The WebRTC/call `c2CEv` addressing fields are `channelId`, `fromSubscriber`
and `toSubscriber`. Required `fromUserId` is stamped from the authenticated
session at WS ingress and preserved by routers; it identifies the original user
for authorization after the outer L2 source becomes the Provider. Its payload alternatives include:

- `sessionDesc {type,sdp}` — SDP offer/answer and renegotiation;
- `rtcICECandidate` — Trickle ICE, including end-of-candidates;
- `iceRestartRequest` — asks the polite peer to own an ICE-restart offer;
- `call` — a call dialog or call-status amendment;
- `ping` / `pong` — the reserved c2c liveness shape (not used by the current
  browser or headless call implementation; the user-SIP tunnel uses it as the
  presence probe of the `sip` subcommand);
- `opaque` — a string the server relays verbatim; the user-SIP tunnel's JSON
  envelope travels in it.

`call` retains the useful fields of the application's historical message
envelope: `mimeVersion`, `channelId`, `fromSubscriberId`, `toSubscriberId`,
`creationTimestamp`, `msgId`, optional `inReplyTo`, `mimeType`, `plaintext`,
and the body. Clients validate that its three addressing fields exactly match
the outer `c2CEv`; the outer WebSocket endpoint also stamps the authenticated
session address.

### Call dialog

`call.mimeType = application/x-sip` carries a JSON SIP subset with no SDP body:

- `INVITE` opens a voice/video dialog and rings the callee;
- `200 OK` accepts it; `603 Decline` rejects it;
- `CANCEL` aborts ringing; `BYE` ends an accepted call;
- `callId` identifies the dialog; `X-Media` is `voice` or `video`;
- `X-Call-Status` is the history entry's UI state.

There is no SIP ACK, CSeq or SDP body in this subset. WebRTC renegotiation is
performed independently by `PerfectNegotiator` using `sessionDesc` and ICE on
the same WS relay.

`call.mimeType = application/x-chat-control` with `chatControl.sip` is also
signalling: it amends the caller's INVITE history entry as the dialog becomes
accepted, rejected, cancelled or ended. It shares the dialog's ordered WS path,
so the amendment cannot overtake the INVITE on a different transport. Ordinary
text/file chat-control remains dcmsg business data.

Call messages are not bounced. Each sender folds its own copy after the WS
write succeeds; each receiver folds the relayed event. Browser peer sessions
route `call` before the SDP/ICE negotiator. Go `HeadlessRTCClient` likewise
uses a separate `CallSignallingHandler` instead of passing it to `Negotiator`.

Early call events are held by the browser until the matching
`(channelId, selfSubscriber, peerSubscriber)` session exists. Events addressed
to another subscriber incarnation are discarded; pending events expire after
the same two complete membership omissions used for early offers.

## DataChannel boundary

`dcmsg` and `dcbin` still exist, but they carry no SDP, ICE, SIP-subset dialog
or `chatControl.sip`. Receivers deliberately drop legacy DataChannel call
frames; there is no WS-preferred/DC-fallback dual stack.

The deployment consequence is intentional: old clients that only understand
SIP on `dcmsg` cannot complete calls with this version. Browser, Go UA and bots
must be deployed together. Chat/file compatibility is unaffected.

## Implementation references

- Wire types: `web/site/src/api/ss/types.ts`, `pkg/models/ss/ss.go`
- WS endpoint/SIP adaptation: `pkg/api/websocket_ss/websocket_ss.go`
- Raw WS Port and identity normalization: `pkg/api/websocket_ss/websocket_port.go`
- User-SIP tunnel: `pkg/siptunnel` (subcommand client) and
  `web/site/src/api/ss/siptunnel.ts` (browser); the wire slot is
  `c2CEv.opaque` in `pkg/models/ss/ss.go` / `types.ts`
- Switch and Port/CAM relay: `pkg/api/websocket_ss/switch.go`, `pkg/api/websocket_ss/port.go`, `pkg/models/ss/ss.go`
- Browser demux/output: `web/site/src/api/ss/peersessions.tsx`
- Browser call store/dialog: `web/site/src/api/ss/datachannel.tsx`,
  `web/site/src/components/chat/usePhoneCalls.ts`
- Go transport/client: `pkg/rtc/transport.go`, `pkg/rtc/client.go`
- Bot call adapter: `pkg/rtc/msg_handler/`
- Bot wiring: `cmd/server/main.go`
- Reconnect behavior: `docs/webrtc-reconnect.md`
