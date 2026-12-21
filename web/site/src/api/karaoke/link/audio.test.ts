import { describe, expect, it, vi } from "vitest";

import { FakePeerConnection, FakeTrack } from "../testing/fakeRtc";
import { addAudioSender, inboundAudioStats, onAudioTrack } from "./audio";
import { near } from "../testing/near";

function pc(): FakePeerConnection {
  return new FakePeerConnection();
}

describe("addAudioSender", () => {
  it("offers a send-only audio transceiver", () => {
    const connection = pc();
    const sender = addAudioSender(connection as unknown as RTCPeerConnection);
    expect(connection.transceivers).toHaveLength(1);
    expect(connection.transceivers[0]).toMatchObject({
      kind: "audio",
      direction: "sendonly",
    });
    expect(sender).toBe(connection.transceivers[0].sender);
  });
});

describe("onAudioTrack", () => {
  it("passes audio tracks on and leaves other kinds alone", () => {
    const connection = pc();
    const onTrack = vi.fn();
    onAudioTrack(connection as unknown as RTCPeerConnection, onTrack);
    const audio = new FakeTrack();
    connection.ontrack?.({ track: audio });
    connection.ontrack?.({ track: { kind: "video" } as unknown as FakeTrack });
    expect(onTrack).toHaveBeenCalledTimes(1);
    expect(onTrack).toHaveBeenCalledWith(audio);
  });
});

describe("inboundAudioStats", () => {
  it("finds nothing while no audio has arrived", async () => {
    expect(await inboundAudioStats(pc() as unknown as RTCPeerConnection)).toBeNull();
  });

  it("averages the jitter buffer delay and counts the packets", async () => {
    const connection = pc();
    vi.spyOn(connection, "getStats").mockResolvedValue(
      new Map<string, unknown>([
        ["video", { type: "inbound-rtp", kind: "video", packetsReceived: 9 }],
        [
          "audio",
          {
            type: "inbound-rtp",
            kind: "audio",
            jitterBufferDelay: 2,
            jitterBufferEmittedCount: 100,
            packetsReceived: 50,
            packetsLost: 1,
          },
        ],
        ["outbound", { type: "outbound-rtp", kind: "audio" }],
      ]),
    );
    expect(
      await inboundAudioStats(connection as unknown as RTCPeerConnection),
    ).toMatchObject({
      jitterBuffer: near(0.02),
      packetsReceived: 50,
      packetsLost: 1,
    });
  });

  it("copes with statistics that are missing or zero", async () => {
    const connection = pc();
    vi.spyOn(connection, "getStats").mockResolvedValue(
      new Map<string, unknown>([
        ["audio", { type: "inbound-rtp", kind: "audio" }],
      ]),
    );
    expect(
      await inboundAudioStats(connection as unknown as RTCPeerConnection),
    ).toMatchObject({
      jitterBuffer: near(0),
      packetsReceived: 0,
      packetsLost: 0,
    });
  });
});
