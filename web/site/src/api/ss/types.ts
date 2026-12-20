"use client";

// globally and uniquely identifies a user
// implementation must treat it opaquely and must not guess or assume its formation
export type UserId = string;

// globally and uniquely identifies a user session, a user can have multiple sessions to the signalling server
// implementation must treat it opaquely and must not guess or assume its formation
export type UserSessionId = string;

// A entity that is neither a user nor does it has a 'session' to signalling server
// implementation should treat it opaquely too.
export type ServiceId = string;

// Globally unique L1 attachment id; part of every complete user/service EPAddr.
export type LinkId = string;

// A subscriber identifier, local to a channel of a signalling server, opque. uniquely identifies an entity in a channel.
export type SubscriberId = string;

// A globally unique channel id
export type ChannelId = string;

// A msg id uniquely identify a message in global, and also for correlate request and reply. must be treated opaquely.
export type MsgId = string;

// Wellknown service id for signalling server
export const WELLKNOWN_SVC_ID_SS: ServiceId =
  "253dc952-a55b-4d01-a885-c5e240e95fdb";

// Wellknown channel id for main channel (a SS implementation should at least implement main channel)
export const WELLKNOWN_CH_ID_MAIN: ChannelId =
  "f887f5b0-7b78-4ceb-a051-f42879f9d98e";

// Wellknown channel id for the invisible sip channel: the identity namespace
// through which browsers and the independently deployed sip subcommand
// exchange opaque c2c payloads (docs/user-sip-tunnel-design.md).
export const WELLKNOWN_CH_ID_SIP: ChannelId =
  "9d9c3749-01bb-4028-aaf7-f3497c5b112d";

// The well-known identity of the sip subcommand: its subscriber id in the sip
// channel, and the only source browsers accept SIP service events from. The
// transport stamps it from the service's authenticated session.
export const WELLKNOWN_SIP_USER_ID: UserId =
  "72a47f35-462e-4dc9-9096-3014a89ec54b";

export const DEFAULT_TTL = 64;
export const L2_FLOOD_SERVICE_ID: ServiceId = "ff:ff:ff:ff:ff:ff";
export const L2_FLOOD_LINK_ID: LinkId = "ff:ff:ff:ff:ff:ff";
export const L2_FLOOD_ADDRESS: Readonly<EPAddr> = Object.freeze({
  serviceId: L2_FLOOD_SERVICE_ID,
  linkId: L2_FLOOD_LINK_ID,
});

// A packed address struct type
export interface EPAddr {
  /** in case the message is constructed at browser, the client can leave it empty, and the http/ws server handler populate it from cookie or http header or jwt. however the browser client code can still poplate it at will (for testing purpose). */
  userId?: UserId;

  /** in case the message is constructed at browser, the client can leave it empty, and the http/ws server handler populate it from cookie or http header or jwt. however the browser client code can still poplate it at will (for testing purpose). */
  userSessionId?: UserSessionId;

  /** in case the client is talking to a service */
  serviceId?: ServiceId;
  /** Server-generated per raw connection; never persist it as session identity. */
  linkId?: LinkId;
}

/** Complete L2 equality, including serviceId; identity-only helpers deliberately differ. */
export function sameEPAddr(a: EPAddr, b: EPAddr): boolean {
  return (
    (a.userId ?? "") === (b.userId ?? "") &&
    (a.userSessionId ?? "") === (b.userSessionId ?? "") &&
    (a.serviceId ?? "") === (b.serviceId ?? "") &&
    (a.linkId ?? "") === (b.linkId ?? "")
  );
}

export function isZeroEPAddr(a: EPAddr | null | undefined): boolean {
  return a == null || sameEPAddr(a, {});
}

export function isFloodEPAddr(a: EPAddr | null | undefined): boolean {
  return a != null && sameEPAddr(a, L2_FLOOD_ADDRESS);
}

export function isUnicastEPAddr(a: EPAddr | null | undefined): boolean {
  if (a == null || isZeroEPAddr(a) || isFloodEPAddr(a)) return false;
  const user = Boolean(a.userId) && Boolean(a.userSessionId) && Boolean(a.linkId) && !a.serviceId;
  const service = !a.userId && !a.userSessionId && Boolean(a.serviceId) && Boolean(a.linkId);
  return user || service;
}

// Message for a client register itself to the server, send from client to SS.
// A subscriber id is bound to zero or one (user id, user session id, channel id)
// tuple: re-registration of a live id by the same tuple is allowed and acts as a
// refresh (it may update the username and public visibility); registration of an
// id bound to another tuple is rejected with ErrorCode.SubscriberIdIsRegistered.
export interface ClientToSSRegEv {
  /** if empty, the SS assigns a subscriber id sequentially from the
   * automatic assignment range 1000-1999 and echoes it in the
   * registerResult reply; an empty id always mints a fresh subscriber,
   * even from an already-registered tuple. Clients picking their own
   * subscriber ids are recommended to preserve that range for automatic
   * registration. */
  subscriberId: SubscriberId;
  channelId: ChannelId;
  /** Whether the member appears in public channel-member listings. Omission
   * selects the backwards-compatible default, true. Invisible members remain
   * directly addressable for profile queries and c2c signalling. */
  visible?: boolean;
  // The subscriber's display name — descriptive, lowercase, no-space, valid
  // dns label. The server never trusts the wire value: the WS endpoint
  // stamps the session's username (the JWT's username claim) onto every
  // registration, so clients send it empty.
  username: string;
}

// Message for a subscriber to renew its membership of a channel — its
// lastActive — sent from client to SS, periodically, once registered.
// The SS answers nothing on success; an err reply (ChannelNotFound, or
// SubscriberNotFound when the registration has expired or is bound to
// another (user id, user session id) tuple) means the membership is
// gone and the client should re-register.
export interface ClientToSSChannelKeepAlive {
  channelId: ChannelId;
  subscriberId: SubscriberId;
}

// Message for a subscriber query the user profile of another subscriber, send from client to SS
export interface ClientToSSUserProfileQuery {
  subscriberId: SubscriberId;
  channelId: ChannelId;
}

// Message for querying the profile of a channel, send from client to SS.
// The SS answers with a s2c channelProfile reply.
export interface ClientToSSChannelProfileQuery {
  channelId: ChannelId;
}

// Message for listing the members of a channel, send from client to SS.
// The SS answers with one or more s2c channelMbsListResult messages, all
// inReplyTo the request's msg id.
export interface ClientToSSListChannelMembers {
  channelId: ChannelId;
}

// Message for listing the channels of the signalling server, send from
// client to SS. It carries no fields. The SS answers with one or more s2c
// channelListResult messages, all inReplyTo the request's msg id.
export type ClientToSSListChannels = Record<string, never>;

// Client to signalling server event
export interface ClientToSSEv {
  register?: ClientToSSRegEv;

  /** renew the caller's membership of a channel (see ClientToSSChannelKeepAlive); the SS answers nothing on success, an err otherwise */
  channelKeepAlive?: ClientToSSChannelKeepAlive;

  userProfileQuery?: ClientToSSUserProfileQuery;

  /** query the profile of a channel; the SS answers with a s2c channelProfile */
  channelProfileQuery?: ClientToSSChannelProfileQuery;

  /** ping the signalling server itself (out of band liveness/keepalive, e.g. from browsers, which cannot send protocol-level WebSocket pings); the SS answers with a s2c pong */
  ping?: PingPongMsg;

  /** list the members of a channel; the SS answers with one or more channelMbsListResult messages */
  listChannelMembers?: ClientToSSListChannelMembers;

  /** list the channels of the server; the SS answers with one or more channelListResult messages */
  listChannels?: ClientToSSListChannels;
}

export enum ErrorCode {
  // subscriber id has been registered
  SubscriberIdIsRegistered = 1,

  // subscriber not found in the given channel
  SubscriberNotFound,

  // channel not found, or only main channel is implemented, please specify the correct channel id
  ChannelNotFound,

  // the username you requested in the registration has already been taken by someone else.
  UsernameTaken,

  // no subscriber id is free in the automatic assignment range 1000-1999 (all are registered)
  NoSubscriberIdAvailable,
}

export interface SSToClientErrEv {
  // error code must be well-defined
  errorCode: ErrorCode;

  // while error message is descriptive.
  errorMsg: string;
}

// The profile data the SS holds about a registered subscriber.
export interface UserProfile {
  subscriberId: SubscriberId;
  channelId: ChannelId;
  username: string;
  visible: boolean;
}

// The profile data the SS holds about a channel.
export interface ChannelProfile {
  channelId: ChannelId;
  channelName: string;
  visible: boolean;
}

// One page of a channel members list result. Multiple result messages can be
// sent per one listChannelMembers request, all correlated via inReplyTo; the
// client might decide a timeout on its own, or wait until hasMore is false.
export interface SSToClientChannelMbsListResult {
  channelId: ChannelId;
  // the subscriber ids of (a page of) the members of the channel; use
  // userProfileQuery to resolve a member's profile
  members: SubscriberId[];
  // true when more result messages follow for the same request
  hasMore: boolean;
}

// One page of a channel list result. Multiple result messages can be
// sent per one listChannels request, all correlated via inReplyTo; the
// client might decide a timeout on its own, or wait until hasMore is false.
export interface SSToClientChannelListResult {
  // (a page of) the channel ids of the server; use channelProfileQuery to
  // resolve a channel's profile
  channels: ChannelId[];
  // true when more result messages follow for the same request
  hasMore: boolean;
}

// The result of a successful registration, echoed back by the SS: the
// channel, subscriber id, and effective public visibility. The subscriber id
// is assigned by the SS when the request left it empty.
export interface RegisterResult {
  channelId: ChannelId;
  subscriberId: SubscriberId;
  /** Effective visibility confirmed by the SS. Omission identifies a legacy
   * server, whose only behavior is equivalent to visible=true. */
  visible?: boolean;
}

// Signalling server to Client event
export interface SSToClientEv {
  // The first frame on every WebSocket is a hello carrying the complete
  // session endpoint, duplicated in the event's `to` address.
  endpoint?: EPAddr;

  // err is present only when there IS an error occurred, null or undefined otherwise.
  err?: SSToClientErrEv;

  // carries the reply payload of a successful registration.
  registerResult?: RegisterResult;

  // carries the reply payload of a user profile query; present only on profile query replies.
  profile?: UserProfile;

  // carries the reply payload of a channel profile query; present only on channel profile query replies.
  channelProfile?: ChannelProfile;

  // pong answering a c2s ping: keeps the ping id, ack = ping's seq + 1
  pong?: PingPongMsg;

  // one page of the answer to a listChannelMembers request
  channelMbsListResult?: SSToClientChannelMbsListResult;

  // one page of the answer to a listChannels request
  channelListResult?: SSToClientChannelListResult;
}

// A ping or ping-reply message: between two clients (relayed by the SS), or
// between a client and the SS itself (the SS answers a c2s ping with a s2c pong).
export interface PingPongMsg {
  // ping id for distinguish multiple simultaneous ping sessions
  pingId: string;
  sequenceNumber: number;
  // send in pong message, should be seq + 1
  ackSequenceNumber: number;
}

// The call protocol's request methods and final INVITE responses.
export type ClientToClientCallSipMethod = "INVITE" | "CANCEL" | "BYE";
export type ClientToClientCallStatus =
  "inviting" | "accepted" | "rejected" | "cancelled" | "ended";
export type ClientToClientCallKind = "voice" | "video";

export interface ClientToClientCallSipResponse {
  code: 200 | 603;
  phrase: "OK" | "Decline";
}

// One message of the call's SIP-subset dialog. SDP is deliberately absent:
// WebRTC offer/answer and ICE use their own c2c fields below.
export interface ClientToClientCallSip {
  callId: string;
  method?: ClientToClientCallSipMethod;
  response?: ClientToClientCallSipResponse;
  "X-Media"?: ClientToClientCallKind;
  "X-Call-Status"?: ClientToClientCallStatus;
}

// A call-status amendment keeps the caller's INVITE history entry in sync.
// It rides the same ordered WebSocket path as the dialog, never dcmsg.
export interface ClientToClientCallChatControl {
  subtype: "delete" | "amend";
  targetMessageId: MsgId;
  sip?: ClientToClientCallSip;
}

// The call-signalling payload relayed over WebSocket. Its shape is the
// call-only subset of the application's historical DCMsg envelope, retaining
// message ids and threading so existing dialog/history semantics do not move
// to a second set of identifiers.
export interface ClientToClientCallEv {
  mimeVersion: string;
  channelId: ChannelId;
  fromSubscriberId: SubscriberId;
  toSubscriberId: SubscriberId;
  creationTimestamp: number;
  msgId: MsgId;
  inReplyTo?: MsgId;
  mimeType: string;
  plaintext: string;
  chatControl?: ClientToClientCallChatControl;
  sip?: ClientToClientCallSip;
}

// Client to Client signalling event, a signalling server will just simply pass it.
export interface ClientToClientEv {
  /** Authenticated original subject, stamped by WS ingress and preserved by routers. */
  fromUserId: UserId;
  fromSubscriber: SubscriberId;

  toSubscriber: SubscriberId;

  /**
   * The prefix of both inner signalling addresses. A subscriber id alone
   * does not determine an endpoint, only (channelId, subscriberId) does.
   * There is deliberately a single channel id, no from/to pair: caller and
   * callee are expected to be registered in the same channel.
   */
  channelId: ChannelId;

  /**
   * A WebRTC/SIP-flavor session description object, for example
   * { type: 'answer', sdp: SDP }. This is the JSON wire shape shared by the
   * browser's RTCSessionDescription (what JSON.stringify produces from it via
   * toJSON()) and pion's webrtc.SessionDescription on the server side; it can
   * be passed straight to RTCPeerConnection.setRemoteDescription().
   */
  sessionDesc?: RTCSessionDescriptionInit;

  /**
   * Trickle ICE candidate, in the JSON wire shape shared by the browser's
   * RTCIceCandidate (via toJSON()) and pion's webrtc.ICECandidateInit on the
   * server side; it can be passed straight to
   * RTCPeerConnection.addIceCandidate(). An empty candidate string signals
   * end-of-candidates.
   */
  rtcICECandidate?: RTCIceCandidateInit;

  /** Asks the polite peer to originate an ICE-restart offer. */
  iceRestartRequest?: boolean;

  /** SIP-subset call dialog or call-status UI amendment, over WebSocket. */
  call?: ClientToClientCallEv;

  /**
   * An opaque payload the signalling server relays without interpreting it.
   * It is deliberately a plain string: only the communicating endpoints know
   * what it encodes (the user-level SIP tunnel's JSON envelope, see
   * ./siptunnel), and the server carries it verbatim.
   */
  opaque?: string;

  /** out of band ping message */
  ping?: PingPongMsg;

  /** out of band ping reply message */
  pong?: PingPongMsg;
}

export interface ICMPOriginalHeader {
  msgId: MsgId;
  from: EPAddr;
  to: EPAddr;
  ttl: number;
}

export interface ICMPErrorEv {
  /** This version uses standard Time Exceeded type 11, code 0. */
  type: 11;
  code: 0;
  message: string;
  original: ICMPOriginalHeader;
}

export interface ICMPEv {
  error?: ICMPErrorEv;
}

export interface SignallingEvent {
  from: EPAddr;
  to: EPAddr;
  /** Required on the wire; locally originated events start at DEFAULT_TTL. */
  ttl: number;

  /** generated uniquely, statelessly, independently per message. */
  msgId: MsgId;

  /** holds the message id of the origin message being answered. */
  inReplyTo?: MsgId;

  c2SEv?: ClientToSSEv;
  s2CEv?: SSToClientEv;
  c2CEv?: ClientToClientEv;
  broadcast?: {
    arp?: {
      operation: "request" | "reply";
      channelId: ChannelId;
      subscriberId: SubscriberId;
      /** ARP sender L3, checked with epAddr and ingress port by switch DAI. */
      senderChannelId?: ChannelId;
      senderSubscriberId?: SubscriberId;
      epAddr?: EPAddr;
    };
  };
  icmp?: ICMPEv;
}

// ChatUser is the chat UI's view of a user: the app-level identity (id,
// display name, presence) plus the user's signalling subscription
// (channelId + subscriberId), when known.
export type ChatUser = {
  // The id is currently the user's signalling subscriber id: it is
  // guaranteed unique within its channel (see channelId), but NOT
  // globally — the same subscriber id can identify different users in
  // different channels, so a ChatUser is only addressable as
  // (channelId, id).
  id: string;
  name: string;
  online: boolean;
  // Public-listing visibility is independent of transport/session presence.
  visible: boolean;
  // The signalling channel the user's subscription lives in — the scope
  // of subscriberId — when known.
  channelId?: ChannelId;
  // The user's signalling subscriber id (channel-local, assigned by the
  // SS on registration), when known.
  subscriberId?: SubscriberId;
};

// ChatChannel is the chat UI's view of a channel: its members form the
// sidebar tree's second level (excludes the current user — you don't
// open a direct message with yourself).
export type ChatChannel = {
  id: string;
  name: string;
  visible: boolean;
  members: ChatUser[];
};
