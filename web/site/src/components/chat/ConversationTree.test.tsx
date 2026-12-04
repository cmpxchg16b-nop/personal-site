import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import type { ChatChannel } from "@/api/ss/types";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import ConversationTree from "./ConversationTree";

const emptyChannel: ChatChannel = {
  id: "main",
  name: "main",
  visible: true,
  members: [],
};

function render(channels: ChatChannel[], membersLoading: boolean) {
  return renderToStaticMarkup(
    <ConversationTree
      channels={channels}
      membersLoading={membersLoading}
      openChannels={{}}
      onToggleChannel={() => {}}
      selectedKey={null}
      onSelect={() => {}}
      unread={{}}
      calls={{}}
    />,
  );
}

describe("ConversationTree member list states", () => {
  it("shows a progress indicator while the initial listing is loading", () => {
    const html = render([], true);

    expect(html).toContain('role="status"');
    expect(html).toContain("chat.membersLoading");
    expect(html).toContain("MuiCircularProgress-root");
    expect(html).not.toContain("chat.membersEmpty");
  });

  it("shows an explicit empty state after an empty listing completes", () => {
    const html = render([], false);

    expect(html).toContain('role="status"');
    expect(html).toContain("chat.membersEmpty");
    expect(html).not.toContain("chat.membersLoading");
    expect(html).not.toContain("MuiCircularProgress-root");
  });

  it("shows a loading row under a channel whose members are not ready", () => {
    const html = render([emptyChannel], true);

    expect(html).toContain("main");
    expect(html).toContain("chat.membersLoading");
    expect(html).toContain("MuiCircularProgress-root");
  });

  it("shows an empty row under a loaded channel without members", () => {
    const html = render([emptyChannel], false);

    expect(html).toContain("main");
    expect(html).toContain("chat.membersEmpty");
    expect(html).not.toContain("chat.membersLoading");
  });

  it("does not show a status row when members are available", () => {
    const html = render(
      [
        {
          ...emptyChannel,
          members: [
            {
              id: "peer",
              name: "Peer",
              online: true,
              visible: true,
              channelId: "main",
            },
          ],
        },
      ],
      false,
    );

    expect(html).toContain("Peer");
    expect(html).not.toContain('role="status"');
    expect(html).not.toContain("chat.membersLoading");
    expect(html).not.toContain("chat.membersEmpty");
  });
});
