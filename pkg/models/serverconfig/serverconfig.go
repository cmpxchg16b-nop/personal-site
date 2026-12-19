// Package serverconfig parses serverConfig.xml, the global server
// configuration document validated against serverConfig.xsd in the project
// root.
package serverconfig

import (
	"encoding/base64"
	"encoding/xml"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode"

	"personal-site/pkg/models/audiosource"
)

// ServerConfigXML mirrors the structure of serverConfig.xml (validated
// against serverConfig.xsd in the project root), the global server
// configuration document.
type ServerConfigXML struct {
	XMLName xml.Name `xml:"serverConfig"`
	// UnknownMessageFlood controls whether the signalling hub floods events
	// whose complete destination is absent from its CAM table. It defaults
	// to false; incomplete destinations are always dropped.
	UnknownMessageFlood bool                `xml:"unknownMessageFlood,attr"`
	OIDCLoginOptions    OIDCLoginOptionsXML `xml:"oidcLoginOptions"`
	// GithubOAuthLogin is nil when the document has no <githubOAuthLogin/>
	// element; the Github OAuth login handler is wired only when the element
	// is present.
	GithubOAuthLogin *GithubOAuthLoginXML `xml:"githubOAuthLogin"`
	LoginOptions     LoginOptionsXML      `xml:"loginOptions"`
	// AllowedOrigins holds every <allowedOrigin/> entry of the document: the
	// request origins trusted by the OAuth2/OIDC login handlers when their
	// configured redirect URL is relative (see pkg/api/common
	// ResolveRedirectURL).
	AllowedOrigins []string `xml:"allowedOrigin"`
	// HomeLiveWHEPURL is nil when the document has no <homeLiveWHEPURL/>
	// element; the home page's Live section (GET /api/homeLiveWHEPURL, see
	// pkg/api/homelive) is served only when the element is present.
	HomeLiveWHEPURL *HomeLiveWHEPURLXML `xml:"homeLiveWHEPURL"`
	// EchoBot is nil when the document has no <echoBot/> element; the
	// built-in echo bot is wired only when the element is present and
	// carries a url and a jwt (see cmd/server).
	EchoBot *BotClientXML `xml:"echoBot"`
	// MusicBot is nil when the document has no <musicBot/> element; the
	// built-in music bot is wired only when the element is present and
	// carries a url and a jwt (see cmd/server). Its audioSource children
	// are the bot's songbook.
	MusicBot *MusicBotXML `xml:"musicBot"`
	// SipBot is nil when the document has no <sipBot/> element; the
	// built-in sip bot is wired only when the element is present and
	// carries a url and a jwt (see cmd/server).
	SipBot *SipBotXML `xml:"sipBot"`
	// UserSip is nil when the document has no <userSip/> element; the
	// independently deployed user-level SIP service (the `sip` subcommand)
	// requires it with a non-empty url and jwt.
	UserSip *UserSipXML `xml:"userSip"`
}

// OIDCLoginOptionsXML mirrors the <oidcLoginOptions/> section of
// serverConfig.xml. Each <oidcLoginOption/> maps onto the configuration
// fields of GenericOIDCLoginHandler.
type OIDCLoginOptionsXML struct {
	Options []OIDCLoginOptionXML `xml:"oidcLoginOption"`
}

// OIDCLoginOptionXML mirrors a single <oidcLoginOption/> entry of the
// <oidcLoginOptions/> section of serverConfig.xml.
type OIDCLoginOptionXML struct {
	ProviderName            string `xml:"providerName,attr"`
	IssuerURL               string `xml:"issuerURL,attr"`
	ClientId                string `xml:"clientId,attr"`
	ClientSecret            string `xml:"clientSecret,attr"`
	RedirectURL             string `xml:"redirectURL,attr"`
	Scope                   string `xml:"scope,attr"`
	SessionLifespan         string `xml:"sessionLifespan,attr"`
	LoginSuccessRedirectURL string `xml:"loginSuccessRedirectURL,attr"`
}

// GithubOAuthLoginXML mirrors the <githubOAuthLogin/> section of
// serverConfig.xml: the single Github OAuth login provider. Attribute names
// mirror the fields of GithubOAuthLoginHandler (pkg/api/login/oauth2/github)
// with the redundant GithubOAuth prefix dropped, and map directly onto the
// constructor parameters of NewGithubOAuthLoginHandler.
type GithubOAuthLoginXML struct {
	ClientId                string `xml:"clientId,attr"`
	AppSecret               string `xml:"appSecret,attr"`
	RedirectURL             string `xml:"redirectURL,attr"`
	LoginPage               string `xml:"loginPage,attr"`
	Scope                   string `xml:"scope,attr"`
	TokenEndpoint           string `xml:"tokenEndpoint,attr"`
	SessionLifespan         string `xml:"sessionLifespan,attr"`
	LoginSuccessRedirectURL string `xml:"loginSuccessRedirectURL,attr"`
}

// LoginOptionsXML mirrors the <loginOptions/> section of serverConfig.xml:
// the login page's configurable IdP list, served to the frontend as JSON by
// the login options API handler (pkg/api/loginoptions).
type LoginOptionsXML struct {
	Options []LoginOptionXML `xml:"loginOption"`
}

// LoginOptionXML mirrors a single <loginOption/> entry of the
// <loginOptions/> section of serverConfig.xml.
type LoginOptionXML struct {
	Kind        string `xml:"kind,attr"`
	Name        string `xml:"name,attr"`
	DisplayName string `xml:"displayName,attr"`
	Label       string `xml:"label,attr"`
	LoginURL    string `xml:"loginURL,attr"`
	// AllowedOrigins is the raw comma-separated allowedOrigins attribute;
	// an empty string means no origin restriction. Split it with
	// loginoptions.ParseAllowedOrigins.
	AllowedOrigins string `xml:"allowedOrigins,attr"`
}

// BotClientXML mirrors a bot client section of serverConfig.xml
// (<echoBot/>, <musicBot/>): a built-in bot (pkg/rtc/echobot,
// pkg/rtc/musicbot on a pkg/rtc HeadlessRTCClient), which lives in the
// server process as a plain signalling client of the WebSocket endpoint
// URL points at — typically this server's own /api/ss/ws. JWT is the
// bot's session token, sent as a bearer token on the WebSocket handshake
// (the endpoint is not on the JWT whitelist); the token is the bot's
// whole identity — the endpoint stamps its subject/session onto the bot's
// events, and its username claim is the registration's display name, like
// every client's. The remaining attribute names mirror the fields of
// rtc.RTCClientConfiguration with a lowercased first letter.
type BotClientXML struct {
	URL string `xml:"url,attr"`
	JWT string `xml:"jwt,attr"`
	// ChannelId is the channel the bot registers in; empty selects the
	// well-known main channel.
	ChannelId string `xml:"channelId,attr"`
	// SubscriberId is the bot's subscriber id; empty asks the SS to
	// assign one from the automatic assignment range.
	SubscriberId string `xml:"subscriberId,attr"`
	// Visible is the raw visible attribute; empty selects the default (true)
	// in VisibleOrDefault.
	Visible string `xml:"visible,attr"`
	// The duration attributes are Go time.Duration strings, parsed with
	// ParseDuration; empty selects the wiring's default.
	KeepAliveInterval  string `xml:"keepAliveInterval,attr"`
	MemberListInterval string `xml:"memberListInterval,attr"`
	ReplyTimeout       string `xml:"replyTimeout,attr"`
	ReconnectInterval  string `xml:"reconnectInterval,attr"`
}

// VisibleOrDefault reports whether the bot appears in public channel member
// listings. It defaults to true. Invisible bots remain reachable by direct
// signalling.
func (x *BotClientXML) VisibleOrDefault() (bool, error) {
	if x.Visible == "" {
		return true, nil
	}
	visible, err := strconv.ParseBool(x.Visible)
	if err != nil {
		return false, fmt.Errorf("visible %q is not a boolean", x.Visible)
	}
	return visible, nil
}

// MusicBotXML mirrors the <musicBot/> section of serverConfig.xml: a
// bot client (the embedded BotClientXML attributes) carrying the music
// bot's songbook — zero or more <audioSource/> entries, mirrored by
// AudioSourceXML and converted with its AudioSourceData method.
type MusicBotXML struct {
	BotClientXML
	AudioSources []AudioSourceXML `xml:"audioSource"`
}

// SipBotXML mirrors the <sipBot/> section of serverConfig.xml: a bot
// client (the embedded BotClientXML attributes) carrying the sip bot's
// test callee, its presumed WebRTC codec list, its credential pool, and
// its yellow page.
type SipBotXML struct {
	BotClientXML
	// TestSIPContact is the raw testSIPContact attribute: the SIP
	// address the bot CLI's /test-call command dials (e.g.
	// "9664@192.168.1.2") — a known-good callee on the SIP network the
	// deployment tests against. Empty disables /test-call.
	TestSIPContact string `xml:"testSIPContact,attr"`
	// WebRTCCodecs is the raw webrtcCodecs attribute: the presumed
	// WebRTC codec list as a comma-separated list of codec names
	// ("opus,g722,pcmu,pcma" — empty selects the default): the outbound
	// SIP offer's codec list, and the inbound call's selection order
	// among the caller's offer. Parsed and validated at wiring time with
	// sipbot.ParseWebRTCCodecs (see cmd/server).
	WebRTCCodecs string `xml:"webrtcCodecs,attr"`
	// WebRTCVideoCodecs is the raw webrtcVideoCodecs attribute: the
	// presumed WebRTC video codec list as a comma-separated list of
	// video codec names ("vp8,h264" — empty selects the default): the
	// /video-call offer's video codec list, and the inbound video call's
	// selection order among the caller's offer. Parsed and validated at
	// wiring time with sipbot.ParseWebRTCVideoCodecs (see cmd/server).
	WebRTCVideoCodecs string `xml:"webrtcVideoCodecs,attr"`
	// MaxMessageBytes is the raw maxMessageBytes attribute: the
	// byte-size cap of one /send message's body — a SIP MESSAGE rides
	// UDP, so the body must leave room for the SIP header block inside
	// one datagram (docs/sip-bot.md §10 carries the arithmetic). Zero
	// (unset) selects the default. Validated at wiring time with
	// sipbot.ParseMaxMessageBytes (see cmd/server).
	MaxMessageBytes int `xml:"maxMessageBytes,attr"`
	// IPPreference is the raw ipPreference attribute: the address family
	// every DNS resolution in the sip leg honors — "v6Only", "v4Only",
	// or "default" (empty, the default). Validated at wiring time with
	// sipbot.ParseIPPreference (see cmd/server).
	IPPreference string `xml:"ipPreference,attr"`
	// UpstreamDNSResolver is the raw upstreamDNSResolver attribute: the
	// upstream DNS resolver (host[:port], the port defaulting to 53) the
	// bot's filtering DNS proxy relays to — required with a non-default
	// ipPreference, rejected with the default.
	UpstreamDNSResolver string `xml:"upstreamDNSResolver,attr"`
	// CredentialPool is nil when the element carries no
	// <sipCredentialPool/> child; the sip bot then has no accounts to
	// lend, and a /call from a user without a registration always
	// answers with the register hint.
	CredentialPool *SipCredentialPoolXML `xml:"sipCredentialPool"`
	// YellowPage is nil when the element carries no <yellowPage/> child;
	// the bot's /yellow-page command then answers that the page is empty.
	YellowPage *YellowPageXML `xml:"yellowPage"`
}

// UserSipXML mirrors the <userSip/> section of serverConfig.xml: the
// user-level SIP service's own independent document. It is an ordinary
// signalling client of the WebSocket endpoint URL points at — typically
// the main server's /api/ss/ws — authenticated with a static session token
// whose subject is the well-known sip service identity
// (pkg/siptunnel.ServiceUserID). The duration attributes are Go
// time.Duration strings parsed with ParseDuration; empty selects the
// wiring's default.
type UserSipXML struct {
	URL string `xml:"url,attr"`
	JWT string `xml:"jwt,attr"`
	// KeepAliveInterval renews the service's membership of the sip
	// channel; ReplyTimeout bounds the registration reply.
	KeepAliveInterval string `xml:"keepAliveInterval,attr"`
	ReplyTimeout      string `xml:"replyTimeout,attr"`
	// ReconnectInterval is how long to wait before re-establishing a lost
	// signalling connection.
	ReconnectInterval string `xml:"reconnectInterval,attr"`
	// PingInterval is how often every browser delivery is probed for
	// liveness; PongTimeout is how long a delivery may stay silent before
	// the service ends it.
	PingInterval string `xml:"pingInterval,attr"`
	PongTimeout  string `xml:"pongTimeout,attr"`
}

// SipCredentialPoolXML mirrors the <sipCredentialPool/> child of the
// <sipBot/> section: the pool of SIP accounts the bot lends to chat
// users who bring no credential of their own — zero or more
// <sipCredential/> entries, then zero or more <sipCredentialRange/>
// entries. Converted to the bot's pool with sipbot.NewSIPCredentialPool
// at wiring time (see cmd/server).
type SipCredentialPoolXML struct {
	Credentials []SipCredentialXML      `xml:"sipCredential"`
	Ranges      []SipCredentialRangeXML `xml:"sipCredentialRange"`
}

// SipCredentialXML mirrors one <sipCredential/> entry: one SIP account,
// the full URI (sipUri, e.g. "sip:1001@sip.example.com") and its
// password.
type SipCredentialXML struct {
	URI      string `xml:"sipUri,attr"`
	Password string `xml:"password,attr"`
}

// SipCredentialRangeXML mirrors one <sipCredentialRange/> entry: every
// username in usernameRange ("<integer>-<integer>", both ends inclusive
// — "1101-1120" is the twenty accounts 1101…1120) registering on
// sipServer (host[:port]) with the shared password. The schema marks
// sipServer optional so a range can be sketched without it; the wiring
// rejects an empty one at startup.
type SipCredentialRangeXML struct {
	UsernameRange string `xml:"usernameRange,attr"`
	Password      string `xml:"password,attr"`
	SIPServer     string `xml:"sipServer,attr"`
}

// YellowPageXML mirrors the <yellowPage/> child of the <sipBot/>
// section: the bot's phone book of example callable numbers, printed
// into the chat by the CLI's /yellow-page command — zero or more
// <section/> elements. Converted to the bot's Configuration.YellowPage
// at wiring time (see cmd/server).
type YellowPageXML struct {
	Sections []YellowPageSectionXML `xml:"section"`
}

// YellowPageSectionXML mirrors one <section/> of the yellow page: a
// named group of contacts. ID is an opaque string uniquely identifying
// the section in the document; Name is the display caption the
// /yellow-page listing prints.
type YellowPageSectionXML struct {
	ID       string                 `xml:"id,attr"`
	Name     string                 `xml:"name,attr"`
	Contacts []YellowPageContactXML `xml:"contact"`
}

// YellowPageContactXML mirrors one <contact/> of a yellow-page section:
// one example callable number. ID is an opaque string uniquely
// identifying the contact in the document; Name the display name; AOR
// the dial target — anything the bot CLI's /call accepts (a bare user
// "9196", user@host, or a full SIP URI), deliberately unvalidated;
// Description an optional one-line note the listing prints beside the
// entry.
type YellowPageContactXML struct {
	ID          string `xml:"id,attr"`
	Name        string `xml:"name,attr"`
	AOR         string `xml:"aor,attr"`
	Description string `xml:"description,attr"`
}

// AudioSourceXML mirrors a single <audioSource/> entry of the
// <musicBot/> section: one audio source as pkg/models/audiosource
// models it. The element's text content is the source's inline data,
// base64 encoded; absent, url locates the data. The defaults the XSD
// carries (compression "none", interleaved true) are applied by
// AudioSourceData, since encoding/xml knows nothing of XSD defaults.
type AudioSourceXML struct {
	Id               string `xml:"id,attr"`
	Name             string `xml:"name,attr"`
	Description      string `xml:"description,attr"`
	Author           string `xml:"author,attr"`
	SampleFormatType string `xml:"sampleFormatType,attr"`
	BitDepth         int    `xml:"bitDepth,attr"`
	NumericType      string `xml:"numericType,attr"`
	NumChannels      int    `xml:"numChannels,attr"`
	// Interleaved is the raw interleaved attribute; the empty string
	// selects the default (true) in AudioSourceData.
	Interleaved string `xml:"interleaved,attr"`
	// InlineData is the element's base64 text content; empty when the
	// entry carries no inline data.
	InlineData string `xml:",chardata"`
	URL        string `xml:"url,attr"`
	// Compression is the raw compression attribute; the empty string
	// selects the default ("none") in AudioSourceData.
	Compression     string `xml:"compression,attr"`
	SampleRate      int    `xml:"sampleRate,attr"`
	NumTotalSamples int    `xml:"numTotalSamples,attr"`
}

// AudioSourceData converts the entry into the audiosource model it
// mirrors: the base64 text becomes the inline data, the empty
// compression and interleaved fall back to their defaults, and a url
// that is neither an http(s) URL nor an absolute path resolves against
// the configuration document's directory. The result is validated — an
// entry the model rejects is an error, a wiring-time one.
func (x *AudioSourceXML) AudioSourceData(configDir string) (*audiosource.AudioSourceData, error) {
	inline, err := decodeBase64Text(x.InlineData)
	if err != nil {
		return nil, fmt.Errorf("audioSource %s: the inline data is not valid base64: %w", x.Id, err)
	}
	interleaved := true
	if x.Interleaved != "" {
		interleaved, err = strconv.ParseBool(x.Interleaved)
		if err != nil {
			return nil, fmt.Errorf("audioSource %s: interleaved %q is not a boolean", x.Id, x.Interleaved)
		}
	}
	compression := x.Compression
	if compression == "" {
		compression = audiosource.CompressionNone
	}
	url := x.URL
	if url != "" && !strings.HasPrefix(url, "http://") && !strings.HasPrefix(url, "https://") && !filepath.IsAbs(url) {
		url = filepath.Join(configDir, url)
	}
	s := &audiosource.AudioSourceData{
		Id:               x.Id,
		Name:             x.Name,
		Description:      x.Description,
		Author:           x.Author,
		SampleFormatType: x.SampleFormatType,
		BitDepth:         x.BitDepth,
		NumericType:      x.NumericType,
		NumChannels:      x.NumChannels,
		Interleaved:      interleaved,
		InlineData:       inline,
		URL:              url,
		Compression:      compression,
		SampleRate:       x.SampleRate,
		NumTotalSamples:  x.NumTotalSamples,
	}
	if err := s.Validate(); err != nil {
		return nil, fmt.Errorf("audioSource %s: %w", x.Id, err)
	}
	return s, nil
}

// decodeBase64Text base64-decodes an XML element's text content, whose
// lexical space may wrap the encoding across lines (surrounding and
// embedded whitespace is not part of the encoding).
func decodeBase64Text(s string) ([]byte, error) {
	if strings.TrimSpace(s) == "" {
		return nil, nil
	}
	return base64.StdEncoding.DecodeString(strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		return r
	}, s))
}

// HomeLiveWHEPURLXML mirrors the <homeLiveWHEPURL/> element of
// serverConfig.xml: the WHEP endpoint of the live stream the home page's
// Live section plays, served to the frontend as JSON by GET
// /api/homeLiveWHEPURL (see pkg/api/homelive).
type HomeLiveWHEPURLXML struct {
	URL string `xml:"url,attr"`
}

// LoadServerConfig parses the global server configuration XML document.
func LoadServerConfig(path string) (*ServerConfigXML, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("failed to read server config file %s: %w", path, err)
	}
	var cfg ServerConfigXML
	if err := xml.Unmarshal(data, &cfg); err != nil {
		return nil, fmt.Errorf("failed to parse server config file %s: %w", path, err)
	}
	return &cfg, nil
}

// ParseSessionLifespan parses a Go time.Duration string, falling back to the
// given default when the input is empty.
func ParseSessionLifespan(s string, fallback time.Duration) (time.Duration, error) {
	return ParseDuration(s, fallback)
}

// ParseDuration parses a Go time.Duration string, falling back to the
// given default when the input is empty.
func ParseDuration(s string, fallback time.Duration) (time.Duration, error) {
	if s == "" {
		return fallback, nil
	}
	d, err := time.ParseDuration(s)
	if err != nil {
		return 0, fmt.Errorf("invalid duration %q: %w", s, err)
	}
	return d, nil
}
