"use client";

import { useState } from "react";
import { Paper } from "@mui/material";
import { useTranslation } from "react-i18next";
import type {
  ChannelId,
  ChatChannel,
  ChatUser,
  SubscriberId,
} from "@/api/ss/types";
import type { PeerConnectionStates } from "@/api/ss/peersessions";
import type { DialerHandle } from "@/api/dtmf";
import {
  isExternalSIPCallActive,
  type UseExternalSIPResult,
} from "@/api/ss/sip";
import ChatSidebar, { type ChatSidebarTab } from "./ChatSidebar";
import ConversationView from "./ConversationView";
import ExternalSIPConversationView from "./ExternalSIPConversationView";
import {
  externalSIPConversationForCall,
  sameExternalSIPConversation,
  type ExternalSIPConversationRef,
} from "./externalSipConversation";
import PhoneContactView from "./PhoneContactView";
import DeviceSettings from "./DeviceSettings";
import SipRegistrationSettings from "./SipRegistrationSettings";
import { IncomingCallWindow } from "./IncomingCallWindow";
import { externalSIPCallerIdentity } from "./incomingCallIdentity";
import { VideoWindow } from "./VideoWindow";
import { DialPad } from "./DialPad";
import { ExternalSIPCallOverlay } from "./ExternalSIPCallOverlay";
import {
  conversationKey,
  type ActivePhoneCall,
  type ChatMessage,
  type Conversation,
  type ConversationRef,
  type PhoneCallKind,
  type TransferKind,
} from "./types";

// ChatApp is the chat page's root: it lays out the sidebar next to the
// conversation inside one rounded surface filling the viewport below the top
// bar.
//
// Layout math: the surface is as tall as the viewport minus the 48px dense
// TopBar and the root layout's vertical padding (16px per side on xs, 24px
// on sm and up — see app/layout.tsx).
//
// On phone-sized viewports the sidebar and the conversation take turns
// filling the surface (mobileListOpen picks which); on sm and up both are
// visible side by side.
//
// ChatApp is a pure controlled component: every piece of data — channels,
// users, the selection, messages, unread counts — arrives via props, and
// every user action is reported back through a callback (onSelect, onSend)
// for the parent to handle (see chat/page.tsx). The only state ChatApp owns
// is mobileListOpen, pure viewport chrome.
type ChatAppProps = {
  // The sidebar's channel list; a channel's members are the DM targets.
  channels: ChatChannel[];
  // True until the first complete channel/member listing has resolved.
  membersLoading: boolean;
  // All known users by id, including the current user.
  users: Record<string, ChatUser>;
  // The local chatter's identity — the author of your sent messages.
  currentUserId: string;
  // The open conversation, or null when none is selected — the pane shows
  // a placeholder then.
  selected: ConversationRef | null;
  onSelect: (ref: ConversationRef) => void;
  // Messages per conversation, keyed by conversationKey (see types.ts),
  // oldest first.
  messages: Record<string, ChatMessage[]>;
  // Unseen-message counts per conversation key.
  unread: Record<string, number>;
  // Reports a message the user sent; the parent owns appending it (and any
  // reply) to `messages`.
  onSend: (content: string) => void;
  // Reports the files the user attached in the composer, with the
  // picker's kind; the parent owns the resulting messages.
  onAttachFile: (files: File[], kind: TransferKind) => void;
  // Reports a click on a completed file-transfer card: the user wants the
  // file's bytes.
  onRequestFile: (fileId: string) => void;
  // Resolves a completed transfer's bytes locally by fileId (the media
  // cards render from it — see MediaMessageItem).
  getFileByFileId: (fileId: string) => Blob | undefined;
  // The live voice calls, keyed by conversation key (see usePhoneCalls):
  // the sidebar shows their state pills, an open conversation its call
  // strip, and a ringing incoming call pops the global answer window.
  calls: Record<string, ActivePhoneCall>;
  // The peer sessions' live connection states, by channel and peer (see
  // usePeerSessions): the open conversation's presence line renders its
  // peer's state.
  connectionStates: PeerConnectionStates;
  // Rings a conversation's peer with a call of the given kind.
  onStartCall: (ref: ConversationRef, kind: PhoneCallKind) => void;
  // Picks up / declines a ringing incoming call (the popup's buttons).
  onAcceptCall: (call: ActivePhoneCall) => void;
  onRejectCall: (call: ActivePhoneCall) => void;
  // Hangs a live call up — a cancel while ringing, an end in call.
  onEndCall: (call: ActivePhoneCall) => void;
  // FFT taps of the two voices while in call (see useCallMedia).
  localAnalyser: AnalyserNode | null;
  remoteAnalyserFor: (
    channelId: ChannelId,
    peer: SubscriberId,
  ) => AnalyserNode | null;
  // The local camera's stream while an accepted video call holds it —
  // the "me" view (see useCallMedia).
  localCamera: MediaStream | null;
  // One pair's incoming camera stream while its accepted video call
  // carries it — the peer view (see useCallMedia).
  remoteVideoFor: (
    channelId: ChannelId,
    peer: SubscriberId,
  ) => MediaStream | null;
  // One pair's DTMF dialer while its call negotiated telephone-event
  // (see useCallMedia): the dial pad's existence test.
  dtmfFor: (channelId: ChannelId, peer: SubscriberId) => DialerHandle | null;
  // External SIP is intentionally separate from channel conversations/calls.
  externalSIP: UseExternalSIPResult;
  externalRemoteAnalyserFor: (callId: string) => AnalyserNode | null;
};

export default function ChatApp({
  channels,
  membersLoading,
  users,
  currentUserId,
  selected,
  onSelect,
  messages,
  unread,
  onSend,
  onAttachFile,
  onRequestFile,
  getFileByFileId,
  calls,
  connectionStates,
  onStartCall,
  onAcceptCall,
  onRejectCall,
  onEndCall,
  localAnalyser,
  remoteAnalyserFor,
  localCamera,
  remoteVideoFor,
  dtmfFor,
  externalSIP,
  externalRemoteAnalyserFor,
}: ChatAppProps) {
  const { t } = useTranslation();
  const [mobileListOpen, setMobileListOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<ChatSidebarTab>("chat");
  const [phoneContact, setPhoneContact] = useState<{
    ref: ConversationRef;
    messageId: string;
  } | null>(null);
  const [settingsPage, setSettingsPage] = useState<"sip" | "devices" | null>(
    null,
  );
  const [externalConversation, setExternalConversation] =
    useState<ExternalSIPConversationRef | null>(null);
  // The dial pad's visibility — viewport chrome like mobileListOpen:
  // the pad EXISTS while the open conversation's call negotiated DTMF
  // (activeDialer below), and SHOWS on the user's toggle.
  const [dialPadOpen, setDialPadOpen] = useState(false);

  const conversation: Conversation | null =
    selected === null
      ? null
      : {
          kind: "dm",
          channelId: selected.channelId,
          user: users[selected.userId] ?? users[currentUserId],
        };

  const phoneContactUser =
    phoneContact === null ? undefined : users[phoneContact.ref.userId];
  const externalConversationVisible =
    activeTab === "phone" &&
    phoneContactUser === undefined &&
    externalConversation !== null;

  const activeKey = selected === null ? null : conversationKey(selected);
  const activeMessages = activeKey === null ? [] : (messages[activeKey] ?? []);

  // The open conversation's live call, and the ringing incoming call the
  // global window answers (the latest, in the unlikely case of several).
  const activeCall = activeKey === null ? null : (calls[activeKey] ?? null);
  const activeExternalCall =
    externalConversation === null
      ? null
      : (Object.values(externalSIP.calls)
          .filter((call) => {
            if (!isExternalSIPCallActive(call)) return false;
            const ref = externalSIPConversationForCall(call);
            return (
              ref !== null &&
              sameExternalSIPConversation(
                ref,
                externalConversation,
                call.localUri,
              )
            );
          })
          .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null);
  const incomingCall =
    Object.values(calls)
      .filter((call) => call.status === "inviting" && call.incoming)
      .sort((a, b) => b.since - a.since)[0] ?? null;
  const incomingExternalCall =
    Object.values(externalSIP.calls)
      .filter(
        (call) => call.direction === "incoming" && call.state === "ringing",
      )
      .sort((a, b) => b.updatedAt - a.updatedAt)[0] ?? null;
  const incomingExternalName =
    incomingExternalCall === null
      ? ""
      : externalSIPCallerIdentity(incomingExternalCall).name;
  const incomingExternalUser: ChatUser | undefined =
    incomingExternalCall === null
      ? undefined
      : {
          id: `external:incoming:${incomingExternalCall.callId}`,
          name: incomingExternalName,
          online: true,
          visible: true,
        };

  // The open conversation's peer connection state, for the header's
  // presence line; null when no session exists (yet).
  const peerConnectionState =
    selected === null
      ? null
      : (connectionStates[selected.channelId]?.[selected.userId] ?? null);

  // The accepted video calls show their floating views: one peer view
  // per call (its camera stream may not have arrived yet), and the one
  // shared "me" view while the camera is sending.
  const videoCalls = Object.values(calls).filter(
    (call) => call.status === "accepted" && call.kind === "video",
  );

  // The visible conversation's DTMF dialer: its call must be accepted and
  // telephone-event negotiated. Null hides both the composer's toggle and
  // the pad itself. An external selection left behind by a tab/contact switch
  // never lends its dialer to the currently visible view.
  const activeDialer = externalConversationVisible
    ? activeExternalCall?.state === "accepted"
      ? externalSIP.dtmfFor(activeExternalCall.callId)
      : null
    : selected === null || activeCall?.status !== "accepted"
      ? null
      : dtmfFor(selected.channelId, selected.userId);
  const dialPad =
    activeDialer === null
      ? undefined
      : {
          open: dialPadOpen,
          onToggle: () => setDialPadOpen((open) => !open),
        };

  const handleSelect = (ref: ConversationRef) => {
    onSelect(ref);
    setExternalConversation(null);
    setPhoneContact(null);
    setSettingsPage(null);
    setMobileListOpen(false);
  };

  const openInternalConversation = (ref: ConversationRef) => {
    // Sidebar selection toggles; call/contact actions instead ensure that the
    // intended conversation is open, including when it already is selected.
    if (
      selected === null ||
      conversationKey(selected) !== conversationKey(ref)
    ) {
      onSelect(ref);
    }
    setExternalConversation(null);
    setPhoneContact(null);
    setSettingsPage(null);
    setMobileListOpen(false);
  };

  const handleTabChange = (tab: ChatSidebarTab) => {
    setActiveTab(tab);
    setPhoneContact(null);
    setSettingsPage(null);
  };

  const handleSelectContact = (ref: ConversationRef, messageId: string) => {
    setExternalConversation(null);
    setPhoneContact({ ref, messageId });
    setSettingsPage(null);
    setMobileListOpen(false);
  };

  const openExternalConversation = (ref: ExternalSIPConversationRef) => {
    setExternalConversation(ref);
    setActiveTab("phone");
    setPhoneContact(null);
    setSettingsPage(null);
    setMobileListOpen(false);
  };

  const acceptExternalCall = (call: (typeof externalSIP.calls)[string]) => {
    const ref = externalSIPConversationForCall(call);
    if (ref !== null) openExternalConversation(ref);
    void externalSIP.accept(call.callId);
  };

  const acceptInternalCall = (call: ActivePhoneCall) => {
    openInternalConversation(call.ref);
    onAcceptCall(call);
  };

  const startContactCall = (kind: PhoneCallKind) => {
    if (phoneContact === null) return;
    const ref = phoneContact.ref;
    openInternalConversation(ref);
    onStartCall(ref, kind);
  };

  return (
    <>
      <Paper
        elevation={0}
        sx={{
          display: "flex",
          height: { xs: "calc(100dvh - 80px)", sm: "calc(100dvh - 96px)" },
          minHeight: 360,
          border: 1,
          borderColor: "divider",
          // borderRadius: 2 = 24px (2 × theme.shape.borderRadius) — one step
          // rounder than the site's plain cards, quieter than the first cut's
          // 36px.
          borderRadius: 2,
          overflow: "hidden",
        }}
      >
        <ChatSidebar
          channels={channels}
          membersLoading={membersLoading}
          unread={unread}
          selected={selected}
          onSelect={handleSelect}
          calls={calls}
          tab={activeTab}
          onTabChange={handleTabChange}
          messages={messages}
          users={users}
          currentUserId={currentUserId}
          selectedCallId={phoneContact?.messageId ?? null}
          onSelectContact={handleSelectContact}
          onOpenExternalConversation={openExternalConversation}
          selectedExternalConversation={externalConversation}
          sipSelected={activeTab === "settings" && settingsPage === "sip"}
          onOpenSip={() => {
            setSettingsPage("sip");
            setMobileListOpen(false);
          }}
          deviceSelected={
            activeTab === "settings" && settingsPage === "devices"
          }
          onOpenDevices={() => {
            setSettingsPage("devices");
            setMobileListOpen(false);
          }}
          sip={externalSIP}
          sx={{ display: { xs: mobileListOpen ? "flex" : "none", sm: "flex" } }}
        />
        {activeTab === "settings" && settingsPage === "sip" ? (
          <SipRegistrationSettings
            onBack={() => setMobileListOpen(true)}
            sx={{
              display: { xs: mobileListOpen ? "none" : "flex", sm: "flex" },
            }}
          />
        ) : activeTab === "settings" && settingsPage === "devices" ? (
          <DeviceSettings
            onBack={() => {
              setSettingsPage(null);
              setMobileListOpen(true);
            }}
            sx={{
              display: { xs: mobileListOpen ? "none" : "flex", sm: "flex" },
            }}
          />
        ) : activeTab === "phone" && phoneContactUser !== undefined ? (
          <PhoneContactView
            user={phoneContactUser}
            onBack={() => setMobileListOpen(true)}
            onVoiceCall={() => startContactCall("voice")}
            onVideoCall={() => startContactCall("video")}
            onMessage={() =>
              phoneContact !== null &&
              openInternalConversation(phoneContact.ref)
            }
            sx={{
              display: { xs: mobileListOpen ? "none" : "flex", sm: "flex" },
            }}
          />
        ) : activeTab === "phone" && externalConversation !== null ? (
          <ExternalSIPConversationView
            conversation={externalConversation}
            call={activeExternalCall}
            sip={externalSIP}
            localAnalyser={localAnalyser}
            remoteAnalyser={
              activeExternalCall === null
                ? null
                : externalRemoteAnalyserFor(activeExternalCall.callId)
            }
            dialPad={dialPad}
            onBack={() => setMobileListOpen(true)}
            sx={{
              display: { xs: mobileListOpen ? "none" : "flex", sm: "flex" },
            }}
          />
        ) : (
          <ConversationView
            conversation={conversation}
            messages={activeMessages}
            usersById={users}
            currentUserId={currentUserId}
            onSend={onSend}
            onAttachFile={onAttachFile}
            onRequestFile={onRequestFile}
            getFileByFileId={getFileByFileId}
            call={activeCall}
            connectionState={peerConnectionState}
            onStartCall={() =>
              selected !== null && onStartCall(selected, "voice")
            }
            onStartVideoCall={() =>
              selected !== null && onStartCall(selected, "video")
            }
            onEndCall={() => activeCall !== null && onEndCall(activeCall)}
            localAnalyser={localAnalyser}
            remoteAnalyser={
              selected === null
                ? null
                : remoteAnalyserFor(selected.channelId, selected.userId)
            }
            dialPad={dialPad}
            onBack={() => setMobileListOpen(true)}
            sx={{
              display: { xs: mobileListOpen ? "none" : "flex", sm: "flex" },
            }}
          />
        )}
      </Paper>
      {/* The global incoming-call popup — the one place calls are
          answered. */}
      {incomingCall !== null &&
      (incomingExternalCall === null ||
        incomingCall.since * 1000 >= incomingExternalCall.since) ? (
        <IncomingCallWindow
          call={incomingCall}
          caller={users[incomingCall.ref.userId]}
          onAccept={acceptInternalCall}
          onReject={onRejectCall}
        />
      ) : (
        <IncomingCallWindow
          call={incomingExternalCall}
          caller={incomingExternalUser}
          onAccept={acceptExternalCall}
          onReject={(call) => void externalSIP.decline(call.callId)}
        />
      )}
      <ExternalSIPCallOverlay sip={externalSIP} />
      {/* The video calls' floating views: our own camera while it
          sends, then the peers' cameras — rendered later at the same
          z-index, a peer view always covers the "me" view, never the
          other way round. */}
      {videoCalls.length > 0 && localCamera !== null && (
        <VideoWindow
          title={t("chat.call.me")}
          stream={localCamera}
          mirrored
          home={{ bottom: 60, right: 48 }}
          width={200}
        />
      )}
      {videoCalls.map((call) => {
        const stream = remoteVideoFor(call.ref.channelId, call.ref.userId);
        if (stream === null) return null;
        return (
          <VideoWindow
            key={conversationKey(call.ref)}
            title={users[call.ref.userId]?.name ?? call.ref.userId}
            stream={stream}
            home={{ top: 120, right: 48 }}
          />
        );
      })}
      {/* The dial pad: the open conversation's in-call keypad, floated
          like the video windows while the user keeps it open. */}
      {dialPadOpen && activeDialer !== null && (
        <DialPad
          home={{ bottom: 120, left: 48 }}
          onDigit={activeDialer.insert}
          onClose={() => setDialPadOpen(false)}
        />
      )}
    </>
  );
}
