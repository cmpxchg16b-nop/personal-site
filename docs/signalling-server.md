# Signalling server

The signalling sub-system lets the site's visitors discover each other and
broker WebRTC session establishment (session descriptions and trickle ICE
candidates) between them. Client identity comes from the caller's JWT
session (see _Identity_). It is a prototype: the main channel and the invisible
sip/sip-bot/collaboration identity channels exist, and all state lives in process memory.

## Components

| Layer            | Location                           | Role                                                                                                                                                                                                      |
| ---------------- | ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Wire prototype   | `web/site/src/api/ss/types.ts`     | The browser-side TypeScript prototype; the source of truth for the wire format.                                                                                                                           |
| Model            | `pkg/models/ss`                    | Go wire types (field- and JSON-compatible with the prototype), the `SignallingServiceProvider` interface, and `SimpleOnMemorySSProvider`.                                                                 |
| Negotiator       | `web/site/src/api/ss/negotiate.ts` | Browser-side MDN perfect negotiation over the c2c relay (the prototype).                                                                                                                                  |
| Negotiator       | `pkg/rtc`                          | The Go counterpart of `negotiate.ts` on `pion/webrtc`: `Negotiator` interface + `PerfectNegotiator`, reading from and writing to Go channels.                                                             |
| Recovery guide   | `docs/webrtc-reconnect.md`         | Browser and bot WebSocket reconnect, registration roaming, peer-session lifecycle, and ICE auto-restart policy.                                                                                           |
| Headless client  | `pkg/rtc` (`client.go`)            | `HeadlessRTCClient` — the Go counterpart of `useSignalling` + `usePeerSessions`: a bot peer driving one session per channel member, over a caller-supplied channel pair (see below).                      |
| Client transport | `pkg/rtc` (`transport.go`)         | `SignallingTransport`, the client's SSProxy: pumps a channel pair to/from the SS; `WebSocketSignallingTransport` is the production one.                                                                   |
| Browser connector | `web/site/src/api/ss/connector_*.ts` | Dedicated Worker owns the physical connection; local frame submissions receive ACK/NACK. WebTransport is preferred and WS is the fallback. See [the connector design](signalling-connector-webtransport.md). |
| Echo bot         | `pkg/rtc/echobot`                  | The reference data-channel stack of an echo-purpose bot on `HeadlessRTCClient`: serves the well-known `dcmsg`/`dcbin` labels (see below).                                                                 |
| Bot DC layer     | `pkg/rtc/msg_handler`              | The data-channel layer of a bot: `Server` serves `dcmsg`/`dcbin` (echo rule, transfer reassembly and acks, the call log's status amends) and distills frames into bot messages for a `BotMessageHandler`. |
| Music bot        | `pkg/rtc/musicbot`                 | A music-purpose `BotMessageHandler`: chat CLI (`/help`, `/list-songs`, `/play`), voice calls answered with a song of the injected songbook (PCMU or opus, see `pkg/models/audiosource`), video declined.  |
| Transport        | `pkg/api/websocket_ss`             | `WebSocketSSHandler` upgrades WS; `WebTransportSSHandler` redeems a one-time ticket and upgrades HTTP/3 sessions. Both Port types share identity normalization, hello, bounded output and cleanup.       |
| User SIP tunnel  | `pkg/siptunnel`                    | The `sip` subcommand's signalling client: registers the service address in the invisible sip channel, answers ARP, owns user-SIP delivery IDs and implements `sipregistration.Bridge`. See [the tunnel design](user-sip-tunnel-design.md). |
| Bot SIP bridge   | `pkg/sipbridge`                    | Strict sip-bot/v1 messages between the adapter and user-sip over the separate invisible sip-bot identity channel. |
| Collaboration   | `components/collaboration`, `pkg/collaboration` | The supervised NestJS controller: registers in the invisible collaboration identity channel, answers ARP and exchanges collaboration/v1 opaque envelopes with endpoint instances. See [the collaboration design](collaboration-control-system.md). |
| Switch           | `pkg/api/websocket_ss` (`switch.go`, `snooping.go`, `client_port.go`, `websocket_port.go`, `webtransport_port.go`) | Complete-EPAddr CAM, direct unicast, explicit flood, optional DHCP-snooped bindings, DAI and source guard; WS, WT and Provider Go-channel ports share the public interface. |
| Wiring           | `cmd/server/main.go`, `cmd/server/transport.go` | Mounts WS at `/api/ss/ws`; with `--webtransport-addr` plus TLS cert/key, serves `/api/ss/wt` on UDP/HTTP3 and `/api/ss/wt/ticket` through the existing authenticated HTTP stack. `--https` optionally enables HTTPS on the TCP listener. |
| E2E tests        | `e2e/websocket_ss_test.go`, `e2e/webtransport_test.go`, `e2e/user_sip_tunnel_test.go` | Drives the real server binary over WS and actual QUIC/HTTP3 WebTransport, plus the real `sip` subcommand and a loopback PBX. |

```mermaid
graph TD
    A[browser client A] <-->|Worker: WebTransport or WebSocket| W["WS/WT Port: one independent Port per connection"]
    B[browser client B] <-->|Worker: WebTransport or WebSocket| W
    C["echo bot (cmd/server, pkg/rtc/echobot)"] <-->|raw WebSocket| W
    D["music bot (cmd/server, pkg/rtc/musicbot)"] <-->|raw WebSocket| W
    H["WS/WT handlers: ticket/auth/Origin + Port factory"] -.->|construct + inject identity| W
    W <-->|independent Ports + normalized input| S["Switch: generic Ports + CAM"]
    S -->|ChannelPort inMsg| P["SimpleOnMemorySSProvider: single Run goroutine owns all state"]
    P -->|ChannelPort outMsg| S
```

## Wire protocol

Every message is a single envelope, `SignallingEvent`:

- **`from` / `to` (`EPAddr`)** — packed addresses holding `userId`,
  `userSessionId`, `linkId`, or `serviceId`. Every complete user or service
  unicast address includes its globally unique `linkId`. A client may leave `from` empty — and
  anything it does send is discarded: the server handler overrides `from`
  with the request's session identity (see _Identity_).
- **Physical transport and authentication** — The browser never exposes a raw
  socket to business code. A Dedicated Worker wraps only the main-thread hop in
  a local submission/ACK/NACK protocol. WS authenticates with the existing
  session cookie; WT CONNECT uses a 30-second single-use bearer ticket issued by
  `POST /api/ss/wt/ticket`, because browser WT credentials mode is `omit`.
  Both endpoints verify Origin and stamp the same authenticated identity.
  Neither local connector messages nor tickets alter `SignallingEvent`.
- **Immutability** — Go components deep-copy an event and every nested mutable
  field before identity normalization, address stamping, registration, or relay
  rewriting. Switch forwarding and WS JSON writers treat events as read-only.
- **`msgId`** — generated uniquely, statelessly, independently per message.
- **`inReplyTo`** — correlates a reply with the message it answers.
- **`ttl`** — required wire integer (0–255); local events start at 64, each
  Provider forwarding hop decrements once, and L3 endpoints reject zero with
  the ICMP error rules below. There is no legacy missing-TTL mode.
- **One payload slot**: `c2SEv` (client → SS), `s2CEv` (SS → client),
  `c2CEv` (client ↔ client, routed or directly switched), `broadcast`
  (currently ARP), or `icmp` (currently Time Exceeded).

All identifier types (`UserId`, `UserSessionId`, `ServiceId`, `LinkId`,
`SubscriberId`, `ChannelId`, `MsgId`) are opaque strings: implementations
must not guess or assume their formation. Well-known ids include the default
main SS service (`253dc952-a55b-4d01-a885-c5e240e95fdb`), the main channel
(`f887f5b0-7b78-4ceb-a051-f42879f9d98e`) — the channel every implementation
must provide — and the invisible sip channel
(`9d9c3749-01bb-4028-aaf7-f3497c5b112d`) and collaboration channel
(`4df9c076-bff9-436a-ace6-fecf701caaed`). The main SS id is only the
Provider constructor's default; a Provider instance may be constructed with a
different `EPAddr`.

### Client → SS (`c2SEv`)

- **`register {subscriberId, channelId, visible, username}`** — registers the client
  as a subscriber of a channel. Answered by a
  `registerResult {channelId, subscriberId, visible}` on success or an `err`
  otherwise. An **empty `subscriberId`** asks the SS to assign one,
  sequentially, from the automatic assignment range **1000-1999** (the
  assigned id comes back in `registerResult`; empty always creates a fresh
  subscriber when DHCP L2 binding is disabled. With `dhcpSnooping=true`, the
  Provider retains a live dynamic `(channelId,EPAddr)` lease and reuses its
  subscriber id on another empty-id registration. Clients picking
  their own subscriber ids are recommended to **preserve the 1000-1999
  range** for automatic registration. A subscriber id is bound to zero or
  one (user id, user session id, channel id) tuple: re-registration of a
  live id by the same tuple is a refresh (renewing `lastActive` and replacing
  `visible` and `username`), while another tuple is rejected with
  `SubscriberIdIsRegistered`. **`visible`** controls public member discovery;
  omission defaults to `true` for backwards compatibility. The result echoes
  the effective `visible`; an old SS that omits it only supports `true`. See
  _Public visibility_ below.
  **A fresh registration starts a new incarnation**: a browser page load
  mints a fresh, empty `subscriberId`, while a replacement WebSocket in the
  same page re-registers its current id as a roaming refresh. Any _other_
  live registration of the registrar's own (user id, user session id) tuple
  is therefore a previous, dead incarnation — the SS evicts it on the spot,
  freeing its subscriber id and username for the successor. This makes an
  incarnation change immediately visible to `listChannelMembers` (peers
  rebuild their stale peer sessions at once, instead of after the aging interval) and keeps
  a dead registration from lingering on its successor's
  address-matched activity. The **`username`** is the subscriber's
  display name, but it is never the client's to choose: the WebSocket
  endpoint overrides it with the session's username (the JWT's username
  claim) before the event reaches the SS, so clients send it empty and
  `UsernameTaken` can only fire when two live sessions carry the same
  username claim.
  In the sip channel the subscriber id is not the client's to choose: the
  transport stamps the session's authenticated identity (JWT email, else
  subject id) onto it, an empty id is rejected, there is no automatic
  assignment, and one id may be held by several sessions of the same user.
- **`channelKeepAlive {channelId, subscriberId}`** — renews the caller's
  membership of a channel: the SS refreshes the subscriber's
  `lastActive`. Sent periodically once registered. **Nothing is answered
  on success**; an `err` is answered otherwise — `ChannelNotFound`, or
  `SubscriberNotFound` when the registration has expired or is bound to
  another (user id, user session id) tuple — meaning the membership is
  gone and the client should re-register.
- **`userProfileQuery {subscriberId, channelId}`** — answered with a
  `profile {subscriberId, channelId, username, visible}` reply. Visibility does
  not restrict this direct query.
- **`listChannelMembers {channelId}`** — answered with **one or more**
  `channelMbsListResult {channelId, members, hasMore}` messages, all
  `inReplyTo` the request. `members` is a page of subscriber ids (resolve
  them via `userProfileQuery`). The client may time out on its own, or
  keep reading until `hasMore` is `false`; even an empty channel yields
  one final empty page. Invisible members are omitted; an invisible channel
  returns an empty public member page.
- **`listChannels {}`** — dynamic channel discovery; carries no fields.
  Answered with **one or more** `channelListResult {channels, hasMore}`
  messages, all `inReplyTo` the request, with the same paging semantics
  as `listChannelMembers`. Resolve a channel's profile via
  `channelProfileQuery`. Invisible channels are omitted.
- **`channelProfileQuery {channelId}`** — answered with a
  `channelProfile {channelId, channelName, visible}` reply; an unknown channel
  yields `ChannelNotFound`.
- **`ping {pingId, sequenceNumber, ackSequenceNumber}`** — out-of-band
  liveness ping to the SS itself (browsers cannot send protocol-level
  WebSocket pings). All three fields are present in the wire type; clients
  send `ackSequenceNumber: 0` in a new ping. **No registration is needed
  first.** Answered with a `pong` that keeps the ping id and carries
  `ackSequenceNumber = sequenceNumber + 1`; the pong's own sequence number
  is 0 (the SS keeps no per-session sequence space).

### SS → client (`s2CEv`)

Carries `endpoint`, `err`, `registerResult`, `profile`, `channelProfile`, `pong`,
`channelMbsListResult`, or `channelListResult`. **Every upgraded SS WebSocket
starts with a connection-local endpoint hello**: its `from` is the SS service,
`to` and `s2CEv.endpoint` are the same complete
  `{userId,userSessionId,linkId}` assigned to this exact raw connection, and its
`msgId` is fresh. The hello is queued before any provider event can reach the
connection and never goes through the CAM/flood path. Browser and Go transports
validate it before registration and then discard c2c/s2c events whose complete
`to` pair does not match it. The browser also persists the pair as one
localStorage value; that value is only a pre-dial hint, and every valid hello
atomically replaces it. A 401 or explicit logout clears it.

Every ordinary reply comes `from` the Provider's own configured `EPAddr`, is addressed
`to` the origin's `from`, and is correlated via `inReplyTo`. Errors pair a well-defined
`errorCode` with a descriptive `errorMsg`:

| Code | Name                       | Meaning                                                  |
| ---- | -------------------------- | -------------------------------------------------------- |
| 1    | `SubscriberIdIsRegistered` | subscriber id already registered                         |
| 2    | `SubscriberNotFound`       | subscriber not found in the given channel                |
| 3    | `ChannelNotFound`          | channel not found                                        |
| 4    | `UsernameTaken`            | username already taken in the channel                    |
| 5    | `NoSubscriberIdAvailable`  | no subscriber id free in the 1000-1999 auto-assign range |

### The sip channel (user-level SIP tunnel)

The external **user-level SIP service** runs as the independent `sip`
subcommand and is an ordinary client of this endpoint: it registers
`(WellKnownChIdSIP, 72a47f35-462e-4dc9-9096-3014a89ec54b)` with a static
session token, and browsers exchange SIP signalling with it as **opaque c2c
payloads** — `c2CEv.opaque`, a plain string the server relays without
interpreting. The server has no SIP wire types and no `/api/sip/*` routes.

The sip channel is an **identity namespace**: the transport stamps a session's
authenticated identity (its JWT email, else its subject id) onto the
registration's subscriber id and onto `c2CEv.fromSubscriber`, so a client can
neither choose its address nor claim another's. A subscriber id there is bound
to one user and may be held by several of that user's sessions at once;
`fromSubscriber` must be one of the sender's own registered sessions. Layer-3
to layer-2 resolution is ARP exactly as in the main channel — registration
addresses are registration state, never a substitute — and every session that
has answered receives its own copy. See
[the tunnel design](user-sip-tunnel-design.md).

sip-bot remains an ordinary chat-channel client for dcmsg and direct browser
control. Its backend calls use the separate invisible sip-bot identity channel;
external calls no longer travel in bot-owned `c2CEv.call` or media. See
[User-level SIP subsystem](user-sip-subsystem.md) and
[sip-bot-user-sip-rebase.md](sip-bot-user-sip-rebase.md).

### The collaboration channel

The collaboration channel is another invisible identity namespace. The
supervised Node controller has the well-known subscriber id
`e7bcfed3-0163-4746-8523-d688109c61ef`; its outer `userId` is the same string,
while `userSessionId` and `linkId` are learned from each connection hello.
Endpoints address only the `(channelId, subscriberId)` pair. Authentication,
source stamping and multi-link ARP are identical to the sip identity channel.

The opaque collaboration/v1 envelope additionally carries `endpointId` so one
user's several sessions or tabs can hold independent room memberships and can
discard fan-out copies addressed to another endpoint. The main process never
parses rooms, heartbeats, participants or chat bodies. See
[Collaboration control system](collaboration-control-system.md).

### Client ↔ client relay (`c2CEv`)

Addressed by the required `{channelId, fromUserId, fromSubscriber,
toSubscriber}` fields. `fromUserId` is overwritten with the authenticated
subject at WS ingress. It is end-to-end authorization metadata, not a routing
address: Provider relay preserves it while replacing the outer per-hop `from`.
Its optional payload fields are:

- **`sessionDesc {type, sdp}`** — an SDP offer/answer, modelled by pion's
  `webrtc.SessionDescription` and the browser's
  `RTCSessionDescriptionInit`.
- **`rtcICECandidate {candidate, sdpMid, sdpMLineIndex, usernameFragment}`** —
  a trickle ICE candidate, modelled by pion's `webrtc.ICECandidateInit` and
  the browser's `RTCIceCandidateInit`. The latter three fields may be null
  or omitted, depending on the client. An empty `candidate` string marks
  end-of-candidates.
- **`iceRestartRequest`** — a boolean; `true` asks the polite peer to
  originate an ICE-restart offer. False/absent carries no request.
- **`call`** — the SIP-subset call dialog or `chatControl.sip` history
  amendment described under _Phone sessions_. Its envelope retains
  `mimeVersion/channelId/fromSubscriberId/toSubscriberId/creationTimestamp/
msgId/inReplyTo/mimeType/plaintext`; those three address fields must match
  the outer c2c addresses. See [transport map](signalling-transports.md).
- **`ping` / `pong`** — out-of-band messages, each with the full
  `{pingId, sequenceNumber, ackSequenceNumber}` shape described above.
- **`opaque`** — a string the server relays verbatim. Only the communicating
  endpoints know what it encodes (a user-level SIP or collaboration JSON envelope);
  the Provider copies it and never inspects it.

The SDP and ICE structures use `github.com/pion/webrtc/v4` types, which
marshal to the corresponding browser JSON shapes. The call structures mirror
`ClientToClientCallEv` in `pkg/models/ss/ss.go` and `types.ts`.

`channelId` is the prefix of both inner signalling addresses: a subscriber id
alone does not determine an endpoint, only `(channelId, subscriberId)` does.
There is deliberately a single channel id — no from/to pair — because caller
and callee are expected to be registered in the same channel. The main channel
is the default one; the invisible sip and collaboration channels are identity
namespaces of their respective services.

By default the sender addresses the event **to the SS**. A caller that already
knows a terminal's full L2 address may instead address it directly; the Switch
then unicasts without a Provider hop, L2-source rewrite, or TTL decrement. With
source guard enabled, DHCP-snooped L2/L3/Port bindings authenticate direct c2c
sources. The Provider resolves
`(channel, subscriber)` to an `EPAddr` through its ARP cache and **rewrites the
envelope's `to`** to the resolved destination. Registration alone does not
populate that cache. On a miss, the Provider queues the event and emits an ARP
request; the target endpoint's reply completes resolution and releases the
queue. During Provider relay, the outer `from` becomes the Provider, `to` the
resolved next hop, and TTL decreases exactly once; the inner L3 source and
payload pass through unchanged. An
unknown channel yields a `ChannelNotFound` error; an
unknown subscriber in it yields `SubscriberNotFound`. Public visibility is not
a routing rule: an invisible subscriber remains reachable by its known
`(channelId, subscriberId)` address.

### Broadcast ARP (`broadcast`)

`broadcast.arp` resolves a layer-3 `(channelId,subscriberId)` to a layer-2
`EPAddr`. Requests carry `operation:"request"`, the target `channelId` and
`subscriberId`, the Provider's `epAddr`, empty sender-L3 fields, and outer
`to={serviceId:"ff:ff:ff:ff:ff:ff",linkId:"ff:ff:ff:ff:ff:ff"}`. The Switch floods only that explicit L2
address (excluding ingress) and never answers. Only the endpoint holding the
target address replies directly to the request's outer source. A reply swaps
the ARP roles: the answering tuple is in `senderChannelId/senderSubscriberId`,
the original requester tuple (empty for the Provider) is in
`channelId/subscriberId`, `epAddr` belongs to the sender, and `inReplyTo` is the
request's `msgId`.

Pending requests retry once per second and expire after five seconds; at most
64 events wait per target address. Overflow and expired pending events are
dropped without a new error code. Resolved mappings are reused for the live
registration; a fresh incarnation or expiration removes them. The full design and layer boundaries
are in [Signalling addressing design](signalling-addressing-design.md).

### ICMP Time Exceeded (`icmp`)

TTL-zero input is discarded before registration activity or business handling.
The detecting L3 endpoint emits a fresh-TTL unicast
`icmp.error {type:11,code:0,message,original}` directly to the observed outer
L2 source. `original` quotes only `msgId/from/to/ttl`; `original.msgId` is the
correlation key and outer `inReplyTo` is deliberately absent. No error is sent
for another ICMP event, an L2 flood, or a zero/flood/malformed source. The
Switch is TTL- and ICMP-unaware. See
[the IP-alignment design](signalling-ip-alignment.md).

In an identity channel one target address can resolve to several
sessions: each session that has answered receives its own independent copy of
every waiting event, and a session that joins later is resolved by its own ARP
round on the next relay. An answer is accepted only from a session registered
under that identity.

`sessionDesc`/`rtcICECandidate` traffic is produced and consumed by the
perfect negotiators on each end (`negotiate.ts` in the browser,
`pkg/rtc` in Go). The pattern is the MDN perfect negotiation — the
lexicographically smaller subscriber id is the polite peer.

ICE auto-recovery gives automated restart offers a single owner: either side
can detect a dead transport, but only the polite peer originates the restart.
An impolite peer sends `iceRestartRequest` and retries that request with capped
backoff until ICE reconnects; the polite peer answers the request with its
normal restart-offer path. This avoids a simultaneous-restart glare rebuilding
only one side of an established pion session. See
[WebSocket and ICE auto-reconnect](webrtc-reconnect.md) for the state machine,
retry timing, and interaction with socket reconnects.

Two Go-side points the pattern leaves to the implementation:

- **Yielding to a colliding offer**: the local Pion submodule implements
  standard local and remote rollback. The polite Go peer rolls its pending
  offer back and answers on the **same peer connection**, restoring the
  previous stable ICE credentials if the abandoned offer restarted ICE. This
  preserves the ICE/DTLS identity required by Firefox and other browsers; an
  ordinary answer never introduces credentials from a replacement connection.
- **The answering DTLS role**: pion's defaults answer an `actpass`
  offer with `setup:active` — wrong for the initial offerer, which is
  already the DTLS server. A browser rejects that role flip outright
  ("Failed to set SSL role for the transport") and its state machine
  wedges in `have-local-offer`, breaking every later renegotiation. So
  the peer-connection factories take the session's politeness and pin
  the answering role with `SettingEngine.SetAnsweringDTLSRole`: passive
  (server) for the polite side, active (client) for the impolite one
  (see `pkg/rtc/client.go`'s `defaultPeerConnectionFactory`).

Ping sessions between clients follow the sequence rules: a `pong` keeps
the `pingId` and answers `ackSequenceNumber = sequenceNumber + 1`; the
next `ping`'s `sequenceNumber` is the ack of the last reply.

## In-band peer messaging (data channels)

Discovery and all session signalling go through the SS; business chat and
file traffic do not. Once the c2c relay has brokered the WebRTC handshake,
the peers exchange those business payloads directly over their point-to-point
peer connection, while call dialogs continue on the WS relay. See
[WebRTC signalling and transport map](signalling-transports.md) for the full
browser/bot/UA matrix. The browser-side session management lives in
`web/site/src/api/ss/peersessions.tsx`: `usePeerSessions` owns the peer
connections and hands their data channels out by label. Two sibling
consumers build on it, decoupled from each other: `useDataChannel` in
`datachannel.tsx` (the source of truth for the messaging frame format,
and the owner of the message store) subscribes `dcmsg`, and
`useBinaryDataChannel` in `binarydatachannel.tsx` subscribes `dcbin`
(see _Binary file transfer_). `usePeerSessions` also returns every
session's live `connectionState` (channel → peer → state); the
conversation header renders it — the presence line (Unconnected /
Connecting / Connected / Disconnected) and the avatar dot (green only
while connected) — in place of the listing's online flag, which only says
the peer's registration is still live and can remain so briefly after a
socket disconnect.

The Go side's counterpart is `HeadlessRTCClient` (`pkg/rtc/client.go`) —
a headless peer, more of a bot than a full client. Its `Run` mirrors
`Negotiator.Negotiate` and `SignallingServiceProvider.Run`: it serves a
caller-supplied pair of channels (inbound/outbound `SignallingEvent`s),
so the client knows nothing about WebSockets or authentication. It
registers as a channel subscriber (SS-assigned or configured id, retrying
a configured-id conflict once with an empty id), keeps the membership
alive, renews the member listing, and reconciles one peer session per
member. Data channels are dispatched by label to handlers registered with
`HandleDataChannel` — the `http.ServeMux.Handle` shape; like the
browser's `usePeerSessions`, the client hardcodes no label: `dcmsg`,
`dcbin`, and any other protocol belong to the caller. Media mirrors the
browser too: `AddTrack`/`RemoveTrack` attach and detach a session's
local tracks (the negotiator renegotiates on its own, and a glare
rebuild re-adds the tracks to the rebuilt connection), and remote tracks
arrive at the handler registered with `HandleTrack` — the counterpart of
`PeerSessions.subscribeTracks`.

A bot built on the client is three layers. The client is the bot client
(above). `pkg/rtc/msg_handler` is the messaging layer: its `Server` serves
the two well-known DataChannels plus the WS call relay and owns the
sub-message mechanics — the dcmsg business echo rule, strict FILE-frame
reassembly and per-frame acknowledgement, and the call log's conditioning:
the Server sniffs WS call dialogs and amends the INVITEs of its own outgoing
calls as their status moves (the caller's X-Call-Status duty). It
distills the raw frames into bot messages — a plain-text chat line, one
accepted chunk of a file transfer, a completely transferred file
attachment, a call dialog message — and hands them to a
`BotMessageHandler`, which answers through the invocation's
`ResponseWriter`: a chat reply, an amendment of an earlier message, a
call's final response (Accept/Reject), an outgoing call (`Invite`), and
the call's media — local tracks offered with Accept/AttachMedia (pion
`TrackLocal`s on the pair's existing peer connection), the peer's inbound
media arriving at the registered OnTrack callback. The reference
`BotMessageHandler` is `pkg/rtc/echobot`:
an echo-purpose policy that answers a plain-text chat line with a fresh
message of identical content, declines every incoming call — voice or
video — with a `603 Decline`, and reports every inbound file's running
sha256 over the session's messaging channel: a `sha256:<hex>` chat
message opened at the first chunk (referring back to the transfer's
announcement) and amended via chat control, throttled to one amend per
500 chunks except that the first and the final chunk always report, so
the report opens immediately and ends on the complete digest. The file's
bytes are never retained — the hash is the deliverable, and it is
complete the moment the last chunk lands.

The second handler is `pkg/rtc/musicbot`, the music bot: chat with it is
a CLI — `/help`, `/list-songs`, and `/play <song>`, which phones the
user (the bot's own voice INVITE) and plays the song once accepted, or
switches it mid-call. An incoming voice call is accepted and answered
with the music; a video call is declined on the spot; an attachment of
any kind is refused with a chat reply.

The songbook is injected — the `<musicBot/>` element's `<audioSource/>`
children, modeled by `pkg/models/audiosource`'s `AudioSourceData`:
sample data in a declared format (two combinations accepted — linear
PCM at 48 kHz stereo, or G.711 μ-law at 8 kHz mono), inline (base64
text) or at a url (a filesystem path or an http URL), optionally FLAC
compressed (the file header's stream info taking precedence over the
declared metadata), with a `numTotalSamples` of 0 denoting a streaming
source of unknown length. Sample data loads lazily, as a stream: a
call's player opens the song when it first plays it and reads each
20 ms frame on demand, rewinding the stream at its end so the song
plays indefinitely. The track's codec follows the song — a μ-law song
rides PCMU, its bytes becoming the RTP payload as they are; a linear
PCM song rides opus (48 kHz stereo, among the codecs every browser
offers), encoded frame by frame with nothing downmixed or resampled
(the opus encoder is libopus through cgo; pure-Go builds compile a
stub whose μ-law songs play unaffected). The shipped example song is
`assets/chiptune.ulaw` — an eight-bar pentatonic loop, synthesized to
8 kHz mono μ-law by the one-off `go run ./cmd/synthchiptune`. The
peer's own audio is drained and discarded.

The `bot echo` and `bot music` subcommands host the bots independently of
`serve`. Each bot process reads its own configuration document carrying only
its `<echoBot/>` or `<musicBot/>` element (see `serverConfig.xsd`) and owns its
own lifecycle and UDPMux. `cmd/server` drives the bot over a
`WebSocketSignallingTransport` to the configured endpoint — typically the main
server's `/api/ss/ws` — with the configured session token as its credential,
reconnecting when the connection drops. The token doubles as the bot's whole
identity: the endpoint stamps its subject/session onto the bot's events, and its
username claim is the registration's display name, like every client's.
To the signalling server the bot is an ordinary authenticated client and
needs no special casing anywhere; the element's attributes (channel,
subscriber id and periodic knobs) map onto
`RTCClientConfiguration`.

- **One peer connection, two data channels per pair.** A consumer
  subscribes a data-channel label and every session brings one up: the
  polite peer (the smaller subscriber id) creates it — the first
  creation starts perfect negotiation over the c2c relay — the impolite
  peer receives it via `ondatachannel`, dispatched by label. `dcmsg`
  carries the JSON DCMsgs below, `dcbin` carries compact binary frames
  (see _Binary file transfer_). Sessions track the channel membership:
  they appear as the listing discovers members and are torn down when a
  member drops out. Because a page reload is a **new incarnation** with a
  fresh subscriber id (see the signalling server's roaming notes), a
  reloaded peer is a new member — its old session is torn down and a
  fresh one negotiated, which is what makes reloads reconnect instead of
  deadlocking on a stale session keyed by a resurrected id. In contrast,
  a replacement WebSocket in the same browser page re-registers the same
  id and preserves the existing peer connections, tracks, data channels,
  and call state while signalling output waits for registration; see
  [WebSocket and ICE auto-reconnect](webrtc-reconnect.md).
- **ICE uses no server list.** Browser and Pion PeerConnections have empty ICE
  configuration. Each independently deployed server bot advertises public
  IPv4/IPv6 host candidates from its fixed UDPMux port; the client connects to
  one and the server discovers the client's real prflx source from valid
  connectivity checks. coturn and the former `/api/iceServers` endpoint are gone.
- **Business echo.** A data channel does not echo; the recipient bounces
  every accepted dcmsg business message with `echo: true`, never bouncing
  an echo again. Call signalling is different: it travels on WS, has no
  bounce, and each sender records its own successful write locally.

Every frame is one JSON `DCMsg`: `mimeVersion` (`1.0`), `channelId`,
`fromSubscriberId`, `toSubscriberId`, `creationTimestamp` (Unix seconds),
`msgId`, optional `inReplyTo`, optional `echo`, a `mimeType` body-kind
tag, and the body. Malformed frames are dropped silently, mirroring the
SS's rule for malformed events.

| `mimeType`                           | Body                                                                                                               | Meaning                                                                                                                                                                                                   |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `text/plain`                         | `plaintext`                                                                                                        | A plain-text chat line.                                                                                                                                                                                   |
| `application/x-file-transfer-status` | `fileTransfer {fileId, kind, filename, fileMIMEType, fileSizeTotalBytes, fileSizeTransferred, fileTransferStatus}` | The UI state of a file transfer (`pending` → `running` → `done`). The file's bytes never travel in the message; the opaque, globally unique `fileId` is the handle a recipient passes back to fetch them. |
| `application/x-chat-control`         | `chatControl {subtype, targetMessageId, text?, fileTransfer?}`                                                     | Mutates the UI state of an earlier business message. `chatControl.sip` is not accepted on dcmsg; call-status amendments use `c2CEv.call` on WS.                                                           |

Chat-control semantics: `delete` drops the target message; `amend`
rewrites the target's body — `text` for a text message or `fileTransfer`
for a file-transfer status — while keeping its `msgId` and
`creationTimestamp`, so an amendment never moves
or reattributes a message. Only the sender's own messages can be
targeted; unknown targets and body-kind mismatches are no-ops. A chat
control only ever mutates **UI state**: it is how one end tells the
other "display this differently now", the _result_ of something that
already happened — a file transfer's acknowledgements advancing — never
the _cause_; the actions themselves are their own frames (the `dcbin`
acknowledgement frames). Call-status amendments use the separate WS call
path described below. The receiver applies a business control message on
arrival, the sender when its echo comes back, so both histories stay
identical; control messages themselves are never stored.

### Binary file transfer (`dcbin`)

The second data channel of every pair carries compact binary frames; the
source of truth for the format is `web/site/src/api/ss/binaryframes.ts`
(the codec), and the transfer engine is `useBinaryDataChannel` in
`binarydatachannel.tsx`, which owns the `dcbin` label and builds its
transport directly on `usePeerSessions`' sessions — not on
`useDataChannel`. All multi-byte integers are big-endian.
Two frame kinds exist, selected by the 4-byte ASCII `frame_type`:

`FILE` — one (possibly fragmented) block of a file, sender → receiver; a
48-byte header followed by the payload:

| Offset | Size | Field                                                                                          |
| ------ | ---- | ---------------------------------------------------------------------------------------------- |
| 0      | 4    | `frame_type` — ASCII `FILE`                                                                    |
| 4      | 16   | `file_id` — the file's UUID, packed into 16 bytes                                              |
| 20     | 4    | `seq` — uint32, per-`file_id` frame sequence from 0 (a `file_id` is a stream; files multiplex) |
| 24     | 8    | `offset` — uint64 byte offset of the payload in the original file (the first frame's is 0)     |
| 32     | 8    | `total` — uint64 size of the whole file in bytes                                               |
| 40     | 8    | `payload_size` — uint64 size of the payload; must equal the remaining frame length             |
| 48     | var  | `payload` — the (possibly fragmented) file content                                             |

`FACK` — receiver → sender acknowledgement of the contiguous prefix of a
file's stream received so far; 32 bytes, no payload:

| Offset | Size | Field                                                                                   |
| ------ | ---- | --------------------------------------------------------------------------------------- |
| 0      | 4    | `frame_type` — ASCII `FACK`                                                             |
| 4      | 16   | `file_id` — the file's UUID, packed into 16 bytes                                       |
| 20     | 4    | `ack_seq` — uint32, cumulative: the next expected seq (one past the highest contiguous) |
| 24     | 8    | `acked_bytes` — uint64, cumulative: the contiguously received byte count                |

The sender streams a file in 16 KiB chunks with at most 64 frames
(1 MiB) unacknowledged — a sliding window over the per-file frame
sequence, which is also the send-side flow control — and the receiver
acknowledges every accepted frame. SCTP delivery is ordered and
reliable, so reassembly is strict concatenation: a gap, an overlap or a
mismatched `total` marks the stream corrupt and the transfer is dropped.
An empty file is one `FILE` frame with an empty payload.

The transfer's status rides `dcmsg`, never `dcbin`: `sendFile` returns a
reader yielding the transfer's status (`pending` → `running` → `done`)
as the receiver's acknowledgements advance — throttled to a few updates
per second — and the caller forwards every status as a chat-control
amend of the original file-transfer-status message, whose echo updates
the sender's own history; both UIs therefore render what the receiver
actually holds, in real time. Completed files stay in memory on both
ends: the receiver hands its reassembled Blob out by
`getFileByFileId(fileId)`, the sender registers the original File under
the same id, so a completed card downloads from whichever side clicks it.

A transfer message's render kind is the sender's explicit choice,
carried in the body's `kind` field — `file` renders the download card,
`image` / `video` render inline media cards (a progress doughnut while
transferring, a borderless card opening a preview dialog once done). It
is chosen by the composer's attach menu (attachment / photo / video,
whose only other effect is the file dialog's `accept` filter) and is
never derived from the file's MIME type; the transfer path over `dcbin`
is the same for all three.

### Phone sessions (voice and video calls)

A call — voice or video — is a phone session between one (channel,
subscriber) pair, managed per pair and deliberately decoupled from the
peer connection's own signalling state: it rides the same per-pair
connection as the messaging and binary channels — no dedicated
connection is created for a call. Two deliberately separate layers:

- **The session protocol — the cause.** The actions are a SIP subset
  with the SDP body stripped, carried by `c2CEv.call` on WebSocket as
  `application/x-sip` payloads (body `sip`), never on a DataChannel. The
  caller opens the dialog with an INVITE —
  stored on both ends as the call's log entry; its arrival is what
  rings the callee. The callee answers the INVITE with a final
  response — `200 OK` (accept) or `603 Decline` (reject); the caller
  aborts the ring with a CANCEL (before the answer); either party hangs
  an established call up with a BYE. The body carries the dialog's
  identifier (`callId` — SIP's Call-ID) and its start line (a request
  `method` XOR a `response` status line); what cannot be expressed in
  standard SIP terms rides as extension headers (X-*): `X-Media` says
  what the call carries — `voice` (the default when absent) attaches
  the microphones only, `video` additionally the cameras (see _Media
  and audio_) — standing in for the stripped SDP body's `m=` lines; and
  `X-Call-Status` carries the UI state (below). The SDP body is
  stripped because this system's actual SDP offer/answer lives
  elsewhere: it rides the SS's client-to-client relay between the two
  ends' PerfectNegotiators as the pair's peer connection negotiates and
  renegotiates — these messages are pure dialog verbs. The subset also
  omits SIP's ACK and CSeq (the per-peer WS output is ordered, and the
  state fold is order-independent). A dialog message is **never echoed**:
  each end advances state from its own successful WS writes (recorded
  locally) and the peer's relayed messages, never from a bounce. Each end
  folds the dialog's messages into its protocol state (`usePhoneCalls`)
  as the precedence maximum over `inviting` < `accepted` < `ended` <
  `cancelled` < `rejected`, so a cancel/accept race settles identically
  on both ends and a terminal session is never revived. Media attach
  and the live indicators (the answer popup, the sidebar pills, the
  conversation strip) read this state.
- **The session's UI state — the dependent variable.** The INVITE's
  stored `X-Call-Status` header is what the history's log entry
  displays; it only ever follows the protocol state. When a session's
  protocol state has moved on from its logged status, the session's
  owner — the caller, the INVITE's author — reports the new UI state
  with a `chatControl.sip` amendment in another `c2CEv.call` event on the
  same ordered WS path (the INVITE again, `X-Call-Status` updated). This
  avoids an amendment overtaking the INVITE on dcmsg. The receiver applies
  the amendment; the caller applies its own after the write succeeds. The
  dialog itself never depends on these UI amendments.

Media and audio:

- When a session reaches `accepted`, both ends attach their microphone
  track to the pair's existing peer connection (`useCallMedia` via
  `PeerSessions.addTrack`); the PerfectNegotiator renegotiates on its
  own, resolving the glare of the two near-simultaneous offers. Leaving
  `accepted` removes the track — and the mic capture itself stops when
  the last accepted call detaches, so the browser's recording indicator
  lights exactly while a call is sending. Remote tracks arrive via
  `ontrack` (`PeerSessions.subscribeTracks`).
- A video call additionally attaches the local camera track — a plain
  `getUserMedia({ video: true })` capture in `useCallMedia`,
  reference-counted between concurrent video calls exactly like the
  mic — and keeps the peer's incoming video track as its own
  MediaStream. The videos render in floating, draggable, borderless
  cards scoped to the chat app, not the conversation (`VideoWindow`):
  one peer view per accepted video call, captioned with the peer's
  name, plus one mirrored "me" preview while the camera sends. The
  cards' video elements are muted: the call's audio keeps flowing
  through the audio graph below, so the volume menu and the FFT taps
  apply unchanged. A denied camera degrades the call, never fails it —
  a video call without a camera is a voice call.
- All call audio runs through one shared `AudioContext`
  (`web/site/src/api/audio/audiograph.tsx`, provided like the SSProxy
  singleton): the microphone passes a gain node (the mic send volume)
  and an analyser (the local FFT) into a
  `MediaStreamAudioDestinationNode` whose track goes on the wire; every
  peer's incoming stream passes an analyser (the remote FFT) into one
  shared gain node (the speaker volume) feeding the output — several
  accepted calls mux there. The capture states the voice-processing
  constraints (echo cancellation, noise suppression, auto gain)
  explicitly — browsers turn the processing on when they are merely
  omitted, so "off" says false — and falls back to a plain
  `{ audio: true }` capture when the constraint solver rejects them
  (Firefox answers even `false` with `NotFoundError` on a backend
  lacking the named capability). The call audio menu's
  echo-cancellation toggle switches the processing on, live via
  `applyConstraints` and for future captures (headphones assumed while
  it is off). Autoplay policies only let the `AudioContext` start
  inside a user gesture: `resume()` runs from the call UI's click
  handlers (call, accept), and a context found suspended by a
  gesture-less path (a peer's track off the wire) is resumed by an
  unlock listener on the next gesture anywhere in the document. Every
  remote stream is additionally attached to a muted `<audio>` element:
  Chrome never decodes a WebRTC-received stream that is only attached
  to WebAudio (chromium issue 40094084, unfixed since M56 — Safari and
  Firefox decode such streams natively), so without the media element
  pulling it the track stays muted and the graph sees silence; the
  graph alone carries the audible path.
- A peer dropping out mid-call ends the session locally (a dead-session
  overlay — there is nobody left to exchange the dialog with); the log
  entry keeps its last logged status.

### Magic commands

The composer intercepts three debugging commands on send — a message
matching one is never sent as text but turned into the corresponding
chat-control message (`web/site/src/components/chat/magic.ts`):

- `/magic a90926e3-c768-45b7-ab93-4709c5f4aa91 <target_msg_id>` — delete
  the target message.
- `/magic 1f734b69-9c46-4629-9e73-0aed96166f7c <target_msg_id> <content>` —
  amend a text chat message (`content` may contain spaces).
- `/magic 7f8d9d4e-f41e-4e18-958e-ebc990690666 <target_msg_id> <status> <transferred> <total>` —
  amend a file-transfer status message (`status` is `pending`, `running`
  or `done`; the sizes are byte counts).

Amendments copy the target's immutable fields (a file transfer's
`fileId`, name and MIME type) from the local history, so an unknown
target id or a kind mismatch makes the command a no-op.

## Public visibility

Channels and subscribers each carry a concrete `visible` flag in their profile;
the main channel is currently fixed at `visible=true`. Registration accepts an
optional member `visible`, defaulting to `true` when omitted so older clients
remain publicly discoverable. Re-registering the same live subscriber id from
the same authenticated tuple replaces the flag in either direction without
creating a new subscriber incarnation. `registerResult.visible` confirms the
effective value. When a legacy SS omits that confirmation, the browser falls
back to Online rather than falsely claiming Invisible; a Go bot configured with
`visible=false` reports an unconfirmed-visibility error instead of silently
appearing in the public list.

`listChannels` and `listChannelMembers` are the public-square views: they omit
invisible channels and members, respectively. Asking for the member list of a
known invisible channel produces an empty final page. This is deliberately not
an access-control or unsubscribe mechanism: direct channel/user profile queries
and the c2c relay still resolve known invisible entities. Clients that reconcile
peer sessions from the public member list will nevertheless tear down a session
after the peer disappears from that list; visibility does not provide a hidden,
persistent-peer mode.

The browser exposes the flag as an **Online / Invisible** switch in the chat
TopBar. It stores the choice under the `personal-site-ss-visibility`
localStorage key and reads it before the first registration after a page load,
so an invisible preference is never briefly registered as visible. Switching
re-registers the same subscriber id; socket roaming also retains the choice.
Unavailable or corrupt storage falls back to visible. Go bots use the shared
`visible` XML attribute (default `true`), applied on every registration and
reconnect; changing the XML requires a process restart.

## Addressing and routing

- The provider is the server-side component that routes subscriber addresses;
  it resolves `(channel, subscriberId)` → `EPAddr` through ARP while retaining
  all existing registration and membership rules.
- The WebSocket handler does not own subscriber registrations. It resolves session
  identity and injects it into an opaque `WebSocketPort`; each raw connection
  has its own Port directly attached to Switch, rather than one aggregated
  Handler-to-Switch data line. The port normalizes input, including ARP reply
  `epAddr`, before the Switch sees it. The Switch eagerly learns the authenticated
  complete `EPAddr` before the connection's hello is written and
  retains source learning from subsequent inbound `from` fields.
- Provider ARP requests use the explicit L2 flood address and are sent to every
  other attached Port when flooding is supported and allowed. The handler never
  synthesizes an ARP reply; terminal replies return through the normal inbound
  path to the Provider.
- The Switch routes by complete `to` EPAddr, including `linkId`, to exactly one
  Port. The Handler generates a fresh globally unique linkId for every raw WS;
  user/session equality never makes two connections L2 aliases. A duplicate
  complete address cannot create another CAM entry. Disconnect purges that
  link's addresses and binding (link-down aging).
- A unicast destination missing from the CAM is **always dropped**. Zero,
  partial and mixed EPAddr values are invalid, not flood requests. Only the
  reserved flood destination can flood, and only when `allowFlood=true` on a
  flood-capable Switch. Floods exclude the ingress Port; a known-unicast send
  failure never falls back to flood. Slow consumers are disconnected rather
  than blocking the hub, and there is no offline queue.
- `dhcpSnooping=true` treats terminal WS ports as untrusted and the Provider
  Port as trusted. Matching successful registration ACKs build
  `(channelId,EPAddr) → subscriberId,ingress Port,expiresAt` bindings and enable sticky
  dynamic leases in the Provider. `antiARPSpoof=true` adds DAI checks on ARP
  sender L3/L2/Port; `sourceGuard=true` adds IPSG-style checks on c2c source
  L3/L2/Port and `fromUserId`. Both require snooping. Non-empty subscriber ids
  are Provider-acknowledged manual allocations, so fixed bot identities still
  receive bindings. Each complete EPAddr/link has one Port and one lease;
  disconnect or lease expiry removes it. Keepalive renewal commits only
  after actual Provider delivery and retains bounded late-error correlation.
  A newer registration ACK supersedes old lease/renewal generations.

**Roaming.** Registrations outlive connections (the prototype has no
unregister message), so a client that quickly disconnects and reconnects
with the same identity **and the same subscriber id** keeps its
registration, and its profile stays queryable even while it is offline —
as long as it reconnects within the aging interval (below). The replacement
link is CAM-learned at upgrade for direct L2 delivery, but routed c2c resumes
only after the same-id registration refresh invalidates the old link's ARP and
the new link answers ARP. A liveness-only reconnect is insufficient. Ping-session state is client-side; the
browser currently starts a fresh SS ping id and sequence on each socket,
so its previous in-flight ping does not automatically resume. A client
that instead registers a **fresh** subscriber id (a new incarnation —
every browser page load) replaces the tuple's previous registration on
the spot (see `register`). Roaming is for the same incarnation's
connection blips, reincarnation for everything that rebuilds the
client's peer connections — peers key their sessions by subscriber id,
so resurrecting a dead page incarnation's id would leave both sides
waiting forever (the polite peer already negotiated; the impolite fresh
peer never offers). The browser's exact preservation/queueing behavior
and the Go bot's rebuild behavior are covered in
[WebSocket and ICE auto-reconnect](webrtc-reconnect.md).

## Subscriber aging

Every subscriber carries a `lastActive` timestamp, refreshed by activity from
its exact registered EPAddr/link — including c2s liveness pings — and
explicitly by `channelKeepAlive`, so a client that pings periodically
keeps its registration alive. A
registration whose `lastActive` is longer ago than the aging interval
(the `--ss-aging` server flag, default `30s`) is considered invalid:
profile queries answer `SubscriberNotFound`, relays fail, and the
subscriber id and username are free again. The default leaves room for an
ordinary WiFi/network switch without a membership flap; its tradeoff is
that a genuinely departed subscriber can remain listed for that long.
Registration expiration is **lazy** — there is no registration-expiry timer:
the list-members operation does an all-at-once
mark-and-sweep of a channel's expired entries, while every other
operation just tests the validity of the specific subscriber before
using it (evicting that single entry if it has expired).

## Concurrency model

Provider, Switch and Handler use serialized goroutines with explicit channel
boundaries:

- **Provider** (`SimpleOnMemorySSProvider`): the single `Run` goroutine
  owns all state (channels → subscribers and pending ARP) on its own stack and
  is fed by `inMsg` plus the ARP retry ticker; replies and relays go to `outMsg`,
  which `Run` closes on return. `Shutdown` is idempotent (`sync.Once`) and takes
  priority over buffered input. Buffered channels provide natural backpressure.
- **Switch** (`Switch`): one actor exclusively owns generic attachments, CAM,
  DHCP-snooped bindings and pending correlations. Concurrent Port input and
  Handler forwarding are request/reply messages; the actor returns target
  snapshots and never performs Port I/O or transport callbacks. Callers send
  outside the actor and report failures through Detach/RenewalResult messages.
  It has no HTTP, JWT, SIP, routing or registration-business logic.
  Its `ProviderPort` is independently owned: currently a local `ChannelPort`,
  later a loopback-WS adapter can attach a Provider in another process.
- **Handler** (`WebSocketSSHandler`): one protocol-coordination goroutine owns
  WS lifecycle. `WebSocketPort.RunInput` sends input directly to Switch and uses
  the Handler only for lifecycle. The port itself owns raw WS
  parsing, MITM normalization, its outbound queue and write pump (write deadline
  configurable via `WriteTimeout`, default 10s). Connection registration is acknowledged
  by the hub before the pumps start, which orders eager CAM learning before
  the already-queued endpoint hello. A full queue makes a slow consumer get dropped rather than
  stall the hub. The hub exits on its own context cancellation, closing every
  client queue, which cascades to connection closure.
  WS connections and the Provider's bidirectional Go channel both implement the
  independent public `Port` interface; `inMsg`/`outMsg` are the two directions
  of that `ChannelPort`.

`cmd/server` constructs and runs the Provider separately from the Handler.
Provider shutdown closes only its ProviderPort and does not stop the Handler;
Handler shutdown does not stop the Provider. The future remote-Provider adapter
therefore needs no Handler lifecycle change.

The user-level SIP service is not part of this process at all: the `sip`
subcommand connects to `/api/ss/ws` like any other client and keeps its own
delivery table. Its lifecycle and delivery IDs never appear in the Switch or
the Provider.

One integration detail: `pkg/log`'s logging `responseWriter` implements
`Hijack` explicitly, because `gorilla/websocket`'s upgrader type-asserts
`http.Hijacker` directly instead of going through
`http.ResponseController` — without the passthrough, every upgrade behind
the logging middleware would fail with 500.

## Identity

Client identity comes from the caller's session — the JWT cookie of the
site's login system (see the README's _Sign-in and sessions_): the
session's subject id is the user id and the session id is the user
session id. The endpoint is **not** on the server's JWT whitelist, so
every connection belongs to an authenticated session: a request without
one never reaches the handler (the auth middleware answers `401`), and a
session carrying no identity (an empty subject or session id) is
rejected with `400` before the upgrade.

The session is trusted, the wire is not: the handler injects the connection's
session identity into `WebSocketPort`, whose `Normalize` method **overrides** the
`from` EPAddr and ARP reply `epAddr` of every inbound message. A client-supplied
address is untrusted input and is discarded. The same discipline applies to the
register event's `username`, overridden with the session's username (the JWT's
username claim), so a client never picks its own display name. Machine clients that cannot log
in interactively (the built-in bots) carry a static session token issued
by the server binary's `sign` subcommand; to the endpoint they are
ordinary authenticated sessions.

In an identity namespace the same discipline covers the layer-3 source: the
endpoint overrides `register.subscriberId` and `c2CEv.fromSubscriber` with the
session's identity (JWT email, else subject id), so a client can neither choose
its address there nor claim another's as the source of a relay.

## Current limitations

- **In-memory only.** Registrations are lost on restart.
- **No unregister/leave message** in the prototype — registration state
  lives until a same-tuple new incarnation evicts it, it ages out (see
  _Subscriber aging_), or the provider's `Run` returns.
- **Malformed events are dropped silently** — the prototype defines no
  error code for them.
- **Username format** (lowercase, no-space, valid DNS label) is declared
  by the prototype but not validated server-side.
- Channel member pages are fixed at 64 members.

## Testing

- `pkg/models/ss` and `pkg/api/websocket_ss` carry `-race`-clean unit
  suites: registration and its error codes, profile query, c2s ping/pong
  session rules, channel-keepalive renewal and its error codes, relay
  ARP resolution and pending release, cached relay with `to` rewriting,
  member-list paging, shutdown/close
  semantics, handshake rejection when the session carries no identity,
  forged-`from` and forged-username overriding, unicast routing, and
  address re-learning across reconnects, ARP broadcast flooding, and forged
  ARP `epAddr` replacement. (The suite drives identity
  through test-only headers mapped onto the session middleware's context
  values, keeping the dial sites unchanged.)
- `web/site/src/api/ss/peersessions.test.tsx` covers browser roaming,
  registration/EOF races, ordered signalling queues, and identity/membership
  teardown; `web/site/src/api/ss/ice_restart.test.ts` and
  `pkg/rtc/ice_restart_test.go` cover the matching ICE recovery state machines,
  restart ownership, pending offers, backoff, and cancellation.
- The sip identity channel adds: multi-session registration of one identity,
  ARP resolution and per-session delivery, forged ARP answers and foreign
  relay sources being rejected, session-granular aging, the identity stamping
  through the real handler, and the `opaque` wire shape
  (`pkg/models/ss/identity_test.go`, `pkg/api/websocket_ss`,
  `pkg/siptunnel`).
- `e2e/websocket_ss_test.go` exercises the real built server binary:
  ARP request/flood/reply and cached resolution, register + profile,
  visibility defaults/updates/filtering with direct relay,
  a 3-round c2c ping/pong session (seq/ack chaining), RTC payload pass-through,
  the members list, c2s ping before
  registration, and handshake rejection without a session — all dialled
  with real issued session tokens. Its wire views are deliberately
  independent copies, so accidental drift in the covered wire fields fails
  there.
- `e2e/user_sip_tunnel_test.go` runs the real two-process shape — the main
  binary plus the `sip` subcommand — against a loopback registrar/UAS:
  credential management and REGISTER through the tunnel, an outbound call
  with real Pion offer/answer/ICE and two-way RTP, parallel ringing across
  three deliveries of one identity, MESSAGE in both directions, identity
  stamping against forged sources, and the relay's `SubscriberNotFound`
  answer while the service is not registered. `TestUserSipBrowserFixture` in
  the same package serves that topology to a browser-driven session.
- `e2e/sip_bot_rebase_test.go` adds the real bot process and a Go WebRTC UA:
  chat commands, direct browser control, real user-sip offer/ICE/RTP, DTMF,
  MESSAGE fan-out and exact registration deletion run without a browser.
