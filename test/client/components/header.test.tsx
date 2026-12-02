import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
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
  return renderToStaticMarkup(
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
      onConfigure={() => true}
      onConfigureModel={() => true}
      onRenameRoom={() => true}
    />,
  );
}

describe("Header branch context", () => {
  it("shows the room's configured branch", () => {
    expect(renderHeader()).toContain("feature/reconnect");
  });
});
