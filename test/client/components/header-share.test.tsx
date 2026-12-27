// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RoomInfo } from "@/shared/protocol";
import { Header } from "@/client/components/header";

const room: RoomInfo = {
  id: "room-1",
  title: "Investigate reconnect loop",
  titleAuto: false,
  repository: "aranlucas/multiplayer-chat",
  branch: "feature/reconnect",
  workspaceStatus: "ready",
  agentStatus: "idle",
  model: "anthropic/claude",
  workspaceRevision: 1,
  publishedWorkspaceRevision: 1,
  autoPublishConfigured: false,
};

function renderHeader() {
  return render(
    <Header
      room={room}
      models={[]}
      participants={[]}
      connection="connected"
      githubConfigured
      creatingPullRequest={false}
      onPullRequest={() => {}}
      onNewThread={() => {}}
      onPause={() => {}}
      canConfigure
      canPublish
      canPause
      onConfigure={() => true}
      onConfigureModel={() => true}
      onRenameRoom={() => true}
    />,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Header share", () => {
  it("clears a failed copy error after a later copy succeeds", async () => {
    const writeText = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValue();

    Object.defineProperty(navigator, "clipboard", {
      value: { writeText },
      configurable: true,
    });
    renderHeader();

    fireEvent.click(screen.getByRole("button", { name: "Share room" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Unable to copy the link");

    fireEvent.click(screen.getByRole("button", { name: "Share room" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(screen.getByRole("button", { name: "Room link copied" })).toBeTruthy();
  });
});
