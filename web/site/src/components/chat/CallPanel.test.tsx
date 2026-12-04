import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("./AudioSpectrum", () => ({ AudioSpectrum: () => null }));

import { CallPanel } from "./CallPanel";
import type { ActivePhoneCall } from "./types";

function acceptedCall(callId: string, userId: string): ActivePhoneCall {
  return {
    ref: { kind: "dm", channelId: "main", userId },
    messageId: `message-${callId}`,
    callId,
    kind: "voice",
    status: "accepted",
    incoming: false,
    since: 900,
    acceptedAt: 1000,
  };
}

function render(call: ActivePhoneCall): string {
  return renderToStaticMarkup(
    <CallPanel
      call={call}
      peerName={call.ref.userId}
      localAnalyser={null}
      remoteAnalyser={null}
      onEnd={() => {}}
    />,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("CallPanel duration", () => {
  it("restores the call's elapsed time after switching conversations", () => {
    vi.spyOn(Date, "now").mockReturnValue(1_037_000);
    const originalCall = acceptedCall("call-alice", "alice");

    expect(render(originalCall)).toContain("0:37");
    render(acceptedCall("call-bob", "bob"));
    expect(render(originalCall)).toContain("0:37");
  });

  it("uses a replacement call's accept time after the previous call ends", () => {
    const now = vi.spyOn(Date, "now");
    now.mockReturnValue(1_030_000);
    expect(render(acceptedCall("call-alice-old", "alice"))).toContain("0:30");

    now.mockReturnValue(2_030_000);
    const replacement = {
      ...acceptedCall("call-alice-new", "alice"),
      since: 1900,
      acceptedAt: 2010,
    };
    expect(render(replacement)).toContain("0:20");
    expect(render(replacement)).not.toContain("17:10");
  });

  it("does not show a negative duration when the accept timestamp is ahead", () => {
    vi.spyOn(Date, "now").mockReturnValue(999_000);

    expect(render(acceptedCall("call-alice", "alice"))).toContain("0:00");
  });
});
