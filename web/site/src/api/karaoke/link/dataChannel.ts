// The WebRTC side of the lyric channel: a DataChannel seen through the
// data module's LyricsChannel port.

import type { LyricsChannel } from "../data/channel";

/** The DataChannel's label. */
export const KARAOKE_DATA_CHANNEL = "karaoke-lyrics";

/** Presents a DataChannel as a LyricsChannel. */
export function lyricsChannelOf(channel: RTCDataChannel): LyricsChannel {
  const port: LyricsChannel = {
    get isOpen() {
      return channel.readyState === "open";
    },
    send: (text) => channel.send(text),
    onOpen: null,
    onClose: null,
    onMessage: null,
  };
  channel.onopen = () => port.onOpen?.();
  channel.onclose = () => port.onClose?.();
  channel.onmessage = (event: MessageEvent) => {
    if (typeof event.data === "string") port.onMessage?.(event.data);
  };
  return port;
}

/** Opens the lyric DataChannel on a connection (the sending end). */
export function openLyricsChannel(pc: RTCPeerConnection): LyricsChannel {
  return lyricsChannelOf(
    pc.createDataChannel(KARAOKE_DATA_CHANNEL, { ordered: true }),
  );
}
