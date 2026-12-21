import { beforeEach, describe, expect, it, vi } from "vitest";

import { FakePeerConnection } from "../testing/fakeRtc";
import {
  KARAOKE_DATA_CHANNEL,
  lyricsChannelOf,
  openLyricsChannel,
} from "./dataChannel";

/** The parts of an RTCDataChannel the adapter touches. */
function fakeDataChannel() {
  return {
    readyState: "connecting" as RTCDataChannelState,
    sent: [] as string[],
    onopen: null as (() => void) | null,
    onclose: null as (() => void) | null,
    onmessage: null as ((event: MessageEvent) => void) | null,
    send(text: string) {
      this.sent.push(text);
    },
  };
}

beforeEach(() => {
  FakePeerConnection.reset();
  vi.stubGlobal("RTCPeerConnection", FakePeerConnection);
});

describe("lyricsChannelOf", () => {
  it("reports whether the channel is open", () => {
    const channel = fakeDataChannel();
    const port = lyricsChannelOf(channel as unknown as RTCDataChannel);
    expect(port.isOpen).toBe(false);
    channel.readyState = "open";
    expect(port.isOpen).toBe(true);
    channel.readyState = "closed";
    expect(port.isOpen).toBe(false);
  });

  it("sends text as it is", () => {
    const channel = fakeDataChannel();
    const port = lyricsChannelOf(channel as unknown as RTCDataChannel);
    port.send('{"type":"clock","at":1}\n');
    expect(channel.sent).toEqual(['{"type":"clock","at":1}\n']);
  });

  it("passes open, close and text messages on", () => {
    const channel = fakeDataChannel();
    const port = lyricsChannelOf(channel as unknown as RTCDataChannel);
    const events: string[] = [];
    port.onOpen = () => events.push("open");
    port.onClose = () => events.push("close");
    port.onMessage = (text) => events.push(`message:${text}`);

    channel.onopen?.();
    channel.onmessage?.({ data: "hello" } as MessageEvent);
    // Binary and empty frames are not lyric text.
    channel.onmessage?.({ data: new ArrayBuffer(2) } as MessageEvent);
    channel.onclose?.();

    expect(events).toEqual(["open", "message:hello", "close"]);
  });

  it("calls whichever handlers are installed at the time", () => {
    const channel = fakeDataChannel();
    const port = lyricsChannelOf(channel as unknown as RTCDataChannel);
    const first = vi.fn();
    const second = vi.fn();
    port.onMessage = first;
    channel.onmessage?.({ data: "one" } as MessageEvent);
    port.onMessage = second;
    channel.onmessage?.({ data: "two" } as MessageEvent);
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
  });
});

describe("openLyricsChannel", () => {
  it("opens an ordered DataChannel under the lyric label", () => {
    const pc = new FakePeerConnection();
    const port = openLyricsChannel(pc as unknown as RTCPeerConnection);
    expect(pc.localChannels).toHaveLength(1);
    expect(pc.localChannels[0].label).toBe(KARAOKE_DATA_CHANNEL);
    expect(pc.localChannels[0].ordered).toBe(true);
    expect(port.isOpen).toBe(false);
  });
});
