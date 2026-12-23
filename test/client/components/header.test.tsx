// @vitest-environment jsdom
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

function renderHeader(overrides: Partial<Parameters<typeof Header>[0]> = {}) {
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
      canPublish
      canPause
      onConfigure={() => true}
      onConfigureModel={() => true}
      onRenameRoom={() => true}
      {...overrides}
    />,
  );
}

function pullRequestButton(markup: string) {
  const document = new DOMParser().parseFromString(markup, "text/html");

  return document.querySelector<HTMLButtonElement>("button.pr-button");
}

describe("Header branch context", () => {
  it("shows partial repository coverage while ready", () => {
    expect(
      renderHeader({ room: { ...room, workspaceError: "Search covers a partial workspace." } }),
    ).toContain("Partial workspace");
  });
  it("shows the room's configured branch", () => {
    expect(renderHeader()).toContain("feature/reconnect");
  });
});

describe("Header publication", () => {
  const unpublished = { ...room, workspaceRevision: 3, publishedWorkspaceRevision: 2 };
  const pullRequestURL = "https://github.com/aranlucas/multiplayer-chat/pull/7";

  it("offers a new PR after closure while keeping the last published revision visible", () => {
    const button = pullRequestButton(
      renderHeader({
        room: { ...unpublished, pullRequestURL, pullRequestState: "closed" },
        pullRequestURL,
        githubLogin: "maya",
      }),
    );

    expect(button?.getAttribute("aria-label")).toBe("Create pull request");
    expect(button?.textContent).toContain("Closed · r2");
  });

  it("offers maintainers an explicit push of the revision on screen", () => {
    const button = pullRequestButton(
      renderHeader({ room: unpublished, pullRequestURL, githubLogin: "maya" }),
    );

    expect(button?.textContent).toBe("Push to PR");
    expect(button?.disabled).toBe(false);
    expect(button?.title).toBe("Push workspace revision 3 to GitHub as @maya");
  });

  it("lets everyone else only open the existing pull request", () => {
    const button = pullRequestButton(
      renderHeader({
        room: unpublished,
        pullRequestURL,
        githubLogin: "octocat",
        canPublish: false,
      }),
    );

    expect(button?.textContent).toBe("View PR");
    expect(button?.disabled).toBe(false);
  });

  it("has nothing to publish for a contributor without a pull request", () => {
    const button = pullRequestButton(
      renderHeader({ room: unpublished, githubLogin: "octocat", canPublish: false }),
    );

    expect(button?.disabled).toBe(true);
  });
});
