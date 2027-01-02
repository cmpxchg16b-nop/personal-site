# personal-site

[![Build](https://github.com/cmpxchg16b-nop/personal-site/actions/workflows/build.yml/badge.svg)](https://github.com/cmpxchg16b-nop/personal-site/actions/workflows/build.yml)
[![coverage](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/cmpxchg16b-nop/personal-site/main/.github/badges/coverage.json)](https://github.com/cmpxchg16b-nop/personal-site/actions/workflows/build.yml)

My personal site and blog, built with simplicity and brevity in mind.

## What it is

- **A purely client-rendered web app.** The frontend in `web/site/` is a
  Next.js static export: hero, live, about, posts, projects, and contact
  sections, all with placeholder copy ("My Name", example descriptions,
  example contacts) ready to be replaced.
- **Dark mode.** Light and dark themes that follow your system setting, or
  flip between them yourself with the toggle in the top bar.
- **Bilingual.** English and 中文 out of the box, with a language switcher in
  the top bar; all site copy lives in the two translation bundles.
- **A small Go backend.** The application embeds and serves the static export,
  and answers the site's API endpoints: `GET
/api/profile` (the caller's identity, from its JWT session), `GET
/api/healthz`, the dynamic blog data under `/api/dyn/` (see below), and
  short-link redirects under `/links/` (see below), and the live stream's
  WHEP endpoint at `GET /api/homeLiveWHEPURL` (see below).
- **Persistent channel comments.** Anonymous reads, authenticated appends,
  admin-only soft deletes, private creation/deletion audits, and MongoDB
  persistence. See [the comments design](docs/comments-system.md).

## Sign-in and sessions

The backend carries a JWT-based login system: a login endpoint issues a
signed session token into an HttpOnly cookie, and a whitelist middleware
(`pkg/auth`) requires a valid token for every `/api/` path except the
public ones (`/api/login/...`, `/api/logout`, `/api/healthz`, `/api/dyn/`,
`GET /api/homeLiveWHEPURL`, and `GET /api/comments/` — reads are open,
appends need a session, and deletes need the `admin` role).

- **Visitor login.** `GET /api/login/visitor` (`pkg/api/login/visitor`)
  signs an anonymous `visitor:`-prefixed session, paced by a shared ticket
  generator so registrations are rate-limited.
- **GitHub OAuth.** `/api/login/oauth2/github/` (`start` + `auth`) is wired
  when the configuration document carries a `<githubOAuthLogin/>` element
  with a non-empty `clientId`; the flow's `state` nonce is signed with the
  same key as the session tokens.
- **Generic OIDC.** Each `<oidcLoginOption/>` of the server configuration
  document mounts a provider at `/api/login/oidc/{providerName}/`
  (`pkg/api/login/oidc/general`). A relative `redirectURL` is resolved
  against the request's origin when it matches an `<allowedOrigin/>`
  entry.
- **Login options.** `GET /api/login/loginoptions`
  (`pkg/api/loginoptions`) serves the `<loginOptions/>` section of the
  configuration document as JSON, so the login page can render its IdP
  buttons; `POST /api/logout` (`pkg/api/logout`) clears the session
  cookies.

The JWT secret is required at startup: set the `JWT_SECRET` environment
variable (or point `--jwt-auth-secret-from-file` at a file, or change the
variable name with `--jwt-auth-secret-from-env`). Conventional `.env.local`
/ `.env` files are loaded before flag parsing, so a gitignored `.env.local`
is the place for local secrets.

Machine clients that cannot log in interactively — the built-in bots'
`<echoBot/>` and `<musicBot/>` elements are the examples — carry a static
session token instead.
Issue one with the server binary's `sign` subcommand, which signs with the
same secret indirection as the server itself:

```sh
go run ./cmd/server sign --sub bot:echo --username "Echo Bot" --validity 720h
```

The token alone is printed on stdout, so the command composes in a shell.
`--jti` defaults to a fresh random session id; `--validity 0` issues a token
without an expiry claim. `--role` accepts `user` (the default) or `admin`;
interactive logins always issue `user`, while an admin token can soft-delete
comments.

## Dynamic blog data

The lists a blog-style site changes often — post metadata, projects, author
contacts — are served by the Go backend from the global configuration
document, so they can be edited without rebuilding the frontend:

- **Authored in XML.** The `<dynBlogData/>` section of `serverConfig.xml`
  (validated against `serverConfig.xsd`) holds zero or more of each entry
  kind: `<postMetadata/>` (`id`, `href`, `title`, `description`, `creation`,
  optional `lastModified` — all dates ISO `YYYY-MM-DD` — and optional
  comma-separated `tags`), `<project/>` (`id`, `name`, `description`, `url`,
  optional comma-separated `tech`), and `<authorContact/>` (`id`, `kind`,
  `label`, `url`). Every entry carries a unique `id`. An optional
  `<entertain/>` element carries the entertain page's media shelves —
  `<live/>`, `<video/>`, and `<music/>` card entries (`id` — the media id —
  `name`, `displayName`, `description`, optional `thumbnail` — a data URL,
  an absolute URL, or a site-relative URL — and optional `href`: without
  one the card links to the site's play page). Zero or more `<playable/>`
  entries carry the media entries' playable sources (`id`, `mediaId` — the
  media entry's id; several playables may share one, e.g. a WHEP and an HLS
  variant of the same stream — `type` (`"whep"` or `"hls"`), and `url`,
  the endpoint to play from). An optional `<menu/>`
  element carries the top bar's navigation drawer entries — `<menuEntry/>`
  elements (`id`, `name` — the route slug: `/` for `home`, otherwise
  `/<name>` — `displayName` — the fallback caption — optional `description`,
  and `iconClassName`, which picks the icon from the frontend's icon map),
  each with optional `<i18nDisplayName key="…" value="…"/>` children
  overriding the caption per language (the key matches the frontend's
  `i18n.language`).
- **Served under `/api/dyn/`.** `DynamicBlogDataHandler` in `pkg/api/dyn`
  routes the subtree internally: `GET /api/dyn/posts`, `GET
/api/dyn/posts/{id}` (a single post's metadata, 404 when the id is
  unknown — post pages query it instead of downloading the whole list),
  `GET /api/dyn/projects`, `GET /api/dyn/authorcontacts`, `GET
/api/dyn/entertain` (the entertain page's Live, Video, and Music shelves in
  one object), `GET /api/dyn/menu` (the navigation drawer entries), and
  `GET /api/dyn/playables/{mediaId}` — the getPlayableByMediaId operation:
  a media entry's playable sources (an empty array when it has none). The
  list endpoints return JSON arrays.
- **Read on the fly.** The handler asks a `DynBlogDataProvider`
  (`pkg/models/dyn`) for the data on every request. The shipped
  implementation, `FSBasedDynBlogData`, keeps only the configuration file's
  path in memory and re-reads and re-parses the document per request — edits
  to `serverConfig.xml` apply without a server restart.
- **Wired unconditionally.** `main.go` mounts the handler at `/api/dyn/`
  even without `--config-xml`; the endpoints then serve empty lists.

The frontend's Posts, Projects, and Contact sections, the `/entertain`
page, and the top bar's navigation drawer fetch these endpoints at runtime,
so editing `serverConfig.xml` updates the rendered page with no frontend
rebuild and no server restart.

## Short links

Stable short paths that redirect to longer or changing destinations —
meant for sharing, so they are served without the `/api` prefix:

- **Authored in XML.** `<shortlink/>` entries of the `<dynBlogData/>`
  section of `serverConfig.xml`, each with an `id` (the path segment) and
  an `href` (the destination: a site-relative path like
  `/posts/hello-world` or an absolute URL).
- **Served under `/links/`.** `ShortLinkHandler` in `pkg/api/links`
  answers `GET /links/{id}` with a 302 redirect to the entry's `href`, and
  404 when the id is unknown. 302, not 301: the mapping can be edited at
  any time, and browsers cache permanent redirects beyond such edits.
- **Read on the fly.** The handler asks a `ShortLinkDataProvider`
  (`pkg/models/shortlink`) on every request. The shipped implementation,
  `FsShortLinkDataProvider`, keeps only the configuration file's path and
  re-reads and re-parses the document per request, so edits apply without
  a restart.
- **Wired unconditionally.** `main.go` mounts the handler at `/links/`
  even without `--config-xml`; every id then answers 404.

## WebRTC chat

The site also carries a chat subsystem: signed-in visitors discover each
other in a shared channel on the `/chat` page and then talk
**peer-to-peer** — text lines, file/image/video attachments with live
progress, and voice and video calls — with independently deployed echo,
music, and SIP bots.
`docs/signalling-server.md` is the full protocol write-up; the short
version:

- **Signalling over WebSocket.** `WebSocketSSHandler`
  (`pkg/api/websocket_ss`), mounted at `/api/ss/ws` on the in-memory
  `SimpleOnMemorySSProvider` (`pkg/models/ss`), registers each client as
  a channel subscriber and relays the WebRTC handshake — session
  descriptions and trickle ICE candidates — between subscribers.
  Discovery and establishment only: chat traffic itself never passes
  through the server. Identity comes from the caller's JWT session (the
  path is not whitelisted): the endpoint stamps the session's subject
  and session id onto every event and overrides the display name with
  the token's username claim. Registrations live in process memory and
  age out lazily (`--ss-aging`, default `30s`) unless the client keeps
  them alive. Every browser and Pion PeerConnection uses an empty ICE server
  list. Each server-side bot advertises public IPv4/IPv6 **host** candidates
  from its own fixed UDPMux socket; the client connects to that candidate and
  the server learns the client's actual **prflx** address from authenticated
  connectivity checks. No coturn, STUN, TURN, or Gateway UDP proxy is used.
- **Perfect negotiation.** Each end runs the MDN perfect-negotiation
  pattern over the relay — `web/site/src/api/ss/negotiate.ts` in the
  browser, `PerfectNegotiator` (`pkg/rtc`, on `pion/webrtc`) in Go —
  with the lexicographically smaller subscriber id as the polite peer.
- **Two data channels per pair.** Once connected, the peers talk
  directly and in-band: `dcmsg` carries JSON frames — plain text,
  file-transfer status, chat-control edits (delete/amend, own messages
  only), and a SIP subset (`INVITE` / `200 OK` / `603 Decline` /
  `CANCEL` / `BYE`) driving the calls — while `dcbin` carries the file
  bytes as compact binary frames (16 KiB chunks under a 64-frame sliding
  window, cumulative acknowledgements, strict reassembly). Ordinary
  messages echo back to the sender so both sides build the same history;
  call dialog messages, like real SIP, never echo.
- **Calls ride the same connection.** Accepting a call attaches the
  microphone — and the camera, for a video call — to the pair's existing
  peer connection, and the negotiators renegotiate on their own. All
  call audio runs through one shared `AudioContext` graph (per-call
  volumes, FFT visualizations); remote videos render in floating,
  draggable cards.
- **Independent headless Go bots.** `HeadlessRTCClient` (`pkg/rtc`) is the Go
  counterpart of the browser client. The shared application image exposes `bot
  echo`, `bot music`, and `bot sip` Kong subcommands, but each bot runs as a
  separate process with its own XML document, container, and fixed dual-stack UDPMux port;
  `serve` never embeds one. The echo bot (`pkg/rtc/echobot`) answers text
  verbatim, declines calls, and hashes received files; the music bot
  (`pkg/rtc/musicbot`) answers its chat CLI and calls with configured songs;
  the SIP bot (`pkg/rtc/sipbot`) is only the user-sip chat/browser-control
  adapter. It translates registration/MESSAGE commands, asks the originating
  browser to execute the existing dial flow, and routes events back to chat;
  user-sip alone owns SIP and external-call media.
  A song is an `<audioSource/>` child of the music bot's independent document,
  modeled by `pkg/models/audiosource`'s `AudioSourceData` — inline
  (base64) or at a url, optionally FLAC compressed or Ogg-framed, with
  three accepted format combinations: μ-law 8 kHz mono (played as PCMU,
  byte for byte), linear PCM 48 kHz stereo (played as opus, nothing
  downmixed; integer sources encode through libopus's 16-bit API, float
  sources through its float API — the encoder is libopus via cgo, so
  pure-Go builds carry a stub that refuses linear PCM songs), and
  Ogg-framed opus 48 kHz (played as-is: the packets pass through with
  no decoding or re-encoding — the one linear-quality family a pure-Go
  build plays). Sample data loads lazily as a stream and loops by
  rewinding; the shipped example song (`assets/chiptune.ulaw`) is
  regenerated with `go run ./cmd/synthchiptune`. Their static session
  tokens are issued with the `sign` subcommand (see _Sign-in and
  sessions_).
- **User-level SIP as its own process.** `personal-site sip` owns every
  user's SIP credentials, their server-side REGISTER lifecycle, outbound and
  inbound calls, SIP MESSAGEs, and the browser WebRTC answerers with their
  RTP relay. It is an ordinary signalling client of `/api/ss/ws` and reaches
  browsers only through opaque `c2CEv.opaque` payloads in the invisible sip
  channel: the main process relays those strings without interpreting them
  and serves no `/api/sip/*` routes. `docs/user-sip-tunnel-design.md` is the
  design; `docs/user-sip-subsystem.md` the SIP business.
  `docs/sip-bot-user-sip-rebase.md` documents the shared bot protocol and the
  removal of sip-bot's former parallel SIP/RTP implementation.

## Collaboration control plane

The first collaboration phase provides a UI-less control plane for creating and
ending rooms, serialized endpoint joins, heartbeat-timeout removal, participant
object snapshots and `text/plain` room chat. The NestJS 12 / TypeScript package
lives in `components/collaboration`; its single actor owns all room state and
communicates with endpoints through versioned `c2CEv.opaque` envelopes in the
invisible collaboration identity channel. The Go process remains a transparent
relay and supervises the Node child when `<collaboration/>` is present.

Notification-based active leave (`room.leave`) is unconditional and produces a
`reason=leave` participant snapshot with the optional `leavingParticippant`.
Each room owns a separate chat-store actor and a bounded in-memory history;
messages carry a room-local `serialNo`, and current members read newest-first
pages with cursors. `maxRooms` (1024) and `maxChatMessagesPerRoom` (1000) are
positive-integer capacity settings in XML and the child environment. See
`docs/collaboration-control-system.md` for the permanent identities, protocol,
heartbeat semantics and mediasoup roadmap.

Build the controller and enable it in the main configuration:

```sh
cd components/collaboration && npm ci && npm run build && cd ../..
```

```xml
<collaboration url="ws://127.0.0.1:8080/api/ss/ws" />
```

The main process signs the child's internal service token itself. The optional
`--collaboration-node` and `--collaboration-entry` flags select another Node
executable or entry point; heartbeat, sweep, participant-sync, keepalive and
reconnect intervals are optional XML attributes. Run the real multi-process,
multi-endpoint acceptance flow with `cd components/collaboration && npm run
test:e2e`.

## Live streaming

The home page carries a Live section under the hero: a video element
reading the owner's live stream over WHEP (WebRTC HTTP Egress Protocol)
from a stream server — MediaMTX, for instance, serves a path's stream at
`http://host:8889/<path>/whep`. The endpoint is public bootstrap data
from the global configuration document: its `<homeLiveWHEPURL/>`
element is served by `GET /api/homeLiveWHEPURL` (`pkg/api/homelive`, on
the JWT whitelist), and a document without the element simply has no
Live section. The browser client (`web/site/src/api/whep.ts`) POSTs a
recvonly SDP offer to the endpoint, takes the answer and the session
Location back, trickles its ICE candidates by PATCH and tears the
session down by DELETE; while the stream is offline it reconnects on its
own. The configured URL may be relative (`/mystream/whep`): the frontend
resolves it against the site's own origin, for deployments that proxy the
stream server behind it. The client shares no code or configuration with
the chat subsystem's peer-to-peer WebRTC.

## Layout

- `cmd/server/` — the Go server entrypoint: the `serve` subcommand
  (`main.go`) serves the static export and wires the login/auth stack,
  `/api/profile`, `/api/healthz`, the `/api/dyn/` mount, the `/links/`
  mount and the signalling endpoint; `bot.go` defines the independent
  `bot echo` / `bot music` / `bot sip` processes, `sip.go` the independent
  user-level SIP service, and the `sign` subcommand (`sign.go`) issues
  session JWTs for machine clients.
- `cmd/synthchiptune/` — the one-off synthesizer of the music bot's
  example song: renders the chiptune loop to `assets/chiptune.ulaw`
  (8 kHz mono μ-law, byte-deterministic).
- `assets/` — the music bot's example audio asset
  (`chiptune.ulaw`), pointed at by the sample configuration's
  `<audioSource/>` entry.
- `pkg/` — the Go packages behind the server's endpoints:
  - `pkg/models/audiosource/` — `AudioSourceData` and its streaming
    `Open`/`Rewind` access to lazily loaded, lazily decoded sample data
    (the music bot's songbook model).
  - `pkg/models/dyn/` — `DynBlogData`, the `DynBlogDataProvider` interface,
    and `FSBasedDynBlogData`.
  - `pkg/models/shortlink/` — the `ShortLinkDataProvider` interface and
    `FsShortLinkDataProvider`.
  - `pkg/models/serverconfig/` — the parser of the global configuration
    document's login sections (`<loginOptions/>`, `<oidcLoginOptions/>`,
    `<allowedOrigin/>`).
  - `pkg/api/dyn/` — `DynamicBlogDataHandler` and `HealthzHandler`.
  - `pkg/api/links/` — `ShortLinkHandler`, wired at `/links/`.
  - `pkg/api/profile/` — `ProfileHandler`, wired at `/api/profile`.
  - `pkg/api/login/` — the login handlers: `visitor/`, `oauth2/github/`,
    `oauth2/google/`, and `oidc/` (`general/` plus the Cloudflare Access
    JWT validator under `idTokenHeader/cloudflare/`).
  - `pkg/api/loginoptions/`, `pkg/api/logout/` — the login page's IdP list
    and the logout handler.
  - `pkg/api/common/` — the cookie names and the request-origin / redirect
    URL resolution shared by the login handlers.
  - `pkg/auth/` — the JWT issuer/validator, the whitelist auth middleware,
    the subject blacklist, the OAuth nonce issuer and the visitor ticket
    generator.
  - `pkg/cookie/` — the session/nonce cookie builder.
  - `pkg/github/`, `pkg/google/`, `pkg/oidc/` — the token/profile types and
    OIDC helpers behind the OAuth2/OIDC login handlers.
  - `pkg/session/` — the session model and the middleware that builds the
    request-scoped session from the JWT middleware's context values.
  - `pkg/log/` — the HTTP logging middleware wrapping the mux.
- `web/site/` — the Next.js frontend (see its README).
- `components/collaboration/` — the NestJS collaboration controller, strict
  opaque protocol, actor, SS adapter, headless client and programmatic E2E.
- `webfs.go` — embeds the frontend's static export (`web/site/out`) into the
  Go binary.
- `serverConfig.xml` / `serverConfig.xsd` / `serverConfig.xml.example` — the
  global configuration document, its schema, and a sample.

## Running it

Build the frontend, then run the server:

```sh
cd web/site && npm ci && npm run build && cd ../..
go run ./cmd/server serve --config-xml=serverConfig.xml
```

The server needs a JWT secret at startup (it signs the login session
tokens): export `JWT_SECRET`, or keep it in a gitignored `.env.local` —
conventional dotenv files are loaded before flag parsing. Then open
<http://localhost:8080>. `--config-xml` is optional; without it the
`/api/dyn/` endpoints serve empty lists.

Run each bot in its own terminal or container, with a document containing only
its corresponding element. For example, a local echo bot can use:

```sh
go run ./cmd/server bot echo --config-xml=echoBot.xml \
  --webrtc-udp-mux-listen-address=127.0.0.1:18973 \
  --webrtc-public-ip=127.0.0.1
```

Public deployments repeat `--webrtc-public-ip` for IPv4 and IPv6. The address
must be reachable on the same fixed UDP port through a one-to-one hostPort or
DNAT; do not place an ICE proxy between the client and bot.

For frontend development with hot reload, run the two side by side:

```sh
cd web/site && npm run dev   # http://localhost:3000, /api proxied to :8080
go run ./cmd/server serve --config-xml=serverConfig.xml   # in another terminal
```

## Container image and Compose

```sh
docker build -t personal-site .
docker run --rm -e JWT_SECRET -p 8080:8080 personal-site serve
```

Set `JWT_SECRET` in the environment before running the container.
The Dockerfile builds the Next.js static export and the collaboration package
in their own stages, so neither `web/site/out` nor
`components/collaboration/dist` needs to exist beforehand.

The image defines a `HEALTHCHECK` probing `GET /api/healthz`. The probe is the
static server binary itself: `--healthz-probe` GETs the endpoint over the
loopback interface and exits non-zero on failure. The final runtime is a
minimal Node image because `serve` may supervise the collaboration child; the
Go server remains fully static.

Mount a configuration document to serve your dynamic blog data from the
container, e.g. `-v "$PWD/serverConfig.xml:/app/serverConfig.xml"` and
`serve --config-xml=serverConfig.xml` appended to the entrypoint arguments.

### Full Compose stack

The root `docker-compose.yaml` mirrors the five top-level application services:
`personal-site` (`serve`), `echo-bot`, `music-bot`, `sip-bot`, and `user-sip`.
They share one application image but have independent commands, XML documents,
lifecycles, and WebRTC UDPMux sockets. The main service can additionally run
its supervised collaboration child. A small Nginx `edge` service terminates
TCP HTTPS and proxies HTTP/WebSocket to `personal-site`, taking the place of the
Kubernetes deployment's external Gateway. The main process still terminates
WebTransport TLS itself. The public TCP and UDP paths share `PUBLIC_PORT` (443
by default), so the default same-origin WebTransport URL works unchanged.

Prepare the gitignored operator files:

```sh
cp serverConfig.xml.example serverConfig.xml
cp deployment/compose/.env.example .env
cp deployment/compose/echoBot.xml.example echoBot.xml
cp deployment/compose/musicBot.xml.example musicBot.xml
cp deployment/compose/sipBot.xml.example sipBot.xml
cp deployment/compose/userSip.xml.example userSip.xml
mkdir -p certs/ca
```

Set a strong `JWT_SECRET` and the public IPv4/IPv6 addresses in `.env`. Provide
your own certificate and private key as `certs/tls.crt` and `certs/tls.key`;
the certificate must cover the public hostname. UID/GID 65532 must be able to
read every mounted XML file and the TLS pair; token-bearing XML and the private
key can be owned by `root:65532` with mode 0640 rather than made world-readable.
`PUBLIC_PORT` may be changed (for example, to 8443), but its TCP and UDP
mappings must stay together so the site's default same-origin WebTransport URL
remains valid.

The stack also runs MongoDB for persistent comments. The main process connects
to `mongodb://mongodb:27017` and uses the `personal-site` database by default;
`MONGODB_URI` and `MONGODB_DATABASE` override both values. MongoDB has no host
port and stores data in the `mongodb-data` named volume, so restarting or
recreating the application does not discard comments. Starting the main process
outside Compose without `MONGODB_URI` retains the non-persistent memory backend
for local development and tests.

If obtaining a publicly trusted certificate is impractical for a self-hosted
deployment, a self-signed certificate or private CA is also supported; clients
must trust that certificate or CA.

For outbound TLS, optional custom CA roots are supported through
`SSL_CERT_FILE` (for example, `/ca/ca-bundle.crt`) or `SSL_CERT_DIR` (for
example, `/ca`, with colon-separated directories also accepted). Compose passes
them to all five application services and mounts `certs/ca` at `/ca:ro`. This
covers any current or future client using Go's system root pool, including
WSS/WebTransport signalling, HTTPS music resources, SIP over TLS, OIDC/OAuth,
and other outbound connections. Leaving both unset preserves the normal public
CA behavior; setting them overrides Go's default locations, so include public
roots too when needed. These variables configure client trust, not the Nginx or
WebTransport serving certificate.

Build the shared image, then issue a token for each independent machine client:

```sh
docker compose build
docker run --rm --env-file .env personal-site:local sign --sub bot:echo --username "Echo Bot"
docker run --rm --env-file .env personal-site:local sign --sub bot:music --username "Music Bot"
docker run --rm --env-file .env personal-site:local sign --sub bot:sip --username "SIP Bot"
docker run --rm --env-file .env personal-site:local sign --sub 72a47f35-462e-4dc9-9096-3014a89ec54b --username sip --validity=0
# Optional: issue an administrator token for comment soft deletion.
docker run --rm --env-file .env personal-site:local sign --sub admin:operations --username "Comment Admin" --role admin
```

Paste each output into the `jwt` attribute of its corresponding XML file. The
Compose file mounts these documents directly: unlike the Kubernetes init
containers, it does **not** expand `${...}` placeholders inside XML. Each bot or
user-SIP document should contain only that process's token.

Start the stack and inspect it:

```sh
docker compose up -d --wait
docker compose ps
```

Publish TCP and UDP `PUBLIC_PORT`, plus UDP 18973, 18974, 18975, and 18976
one-to-one through the host firewall and any upstream NAT, without a STUN/TURN
or ICE proxy. The Compose sample does not create the separate MediaMTX/WHEP
subsystem or Kubernetes Gateway routes.

## Making it yours

- Site copy (name, tagline, about paragraphs):
  `web/site/src/i18n/locales/en.json` and `zh.json`.
- Posts, projects, and author contacts: the `<dynBlogData/>` section of
  `serverConfig.xml`, served live under `/api/dyn/`.
- Short links: the `<shortlink/>` entries of that same section, served live
  under `/links/`.
- The home page's live stream: the `<homeLiveWHEPURL/>` element of
  `serverConfig.xml`, served by `GET /api/homeLiveWHEPURL`; like the login
  options it is read at startup, so a server restart applies an edit.
- The hard-coded visitor identity: `pkg/session`
  (`StaticVisitorSessionManager`).
- The favicons: `web/site/public/logo-light.png` and `logo-dark.png`.

## Todos

1. Icons (for dark and bright variant)
2. Math rendering (example MathML post)
3. Support listing updates from MCP, RSS

### WebRTC sub-system todos

1. Audio-inline message
2. Message unreads display
3. LLM chat bot integration
4. SIP 子系统 web 前端的麦克风选择和摄像头选择概念
