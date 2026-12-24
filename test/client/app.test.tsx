// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomInfo, RoomViewer } from "@/shared/protocol";
import { resolveRelayBootstrap, type RelayBootstrap } from "@/client/room-bootstrap";
import { useRoom, type RoomState } from "@/client/use-room";
import { App, type AppDependencies } from "@/client/app";
import { draftStorageKey } from "@/client/draft-storage";

const ok = () => true;

const maintainerView: RoomViewer = {
  participant: { id: "github:qa", name: "QA", role: "maintainer", color: "blue" },
  canPrompt: true,
  canManage: true,
};

const harness = (() => {
  const createPullRequest = vi.fn((_workspaceRevision: number): Promise<string | undefined> =>
    Promise.resolve<string | undefined>(undefined),
  );

  const roomState: RoomState = {
    room: undefined,
    models: [],
    participants: [],
    events: [],
    olderEvents: false,
    permissions: [],
    queue: [],
    brief: {
      objective: "",
      constraints: [],
      validation: [],
      revision: 0,
      review: { status: "draft" as const, round: 0 },
      reviewComments: [],
    },
    decisions: [],
    connection: "connected" as const,
    synced: true,
  };

  const githubState: ReturnType<AppDependencies["useGitHub"]>["state"] = {
    configured: true,
    authenticated: true,
    loading: false,
    creating: false,
    user: { login: "octocat" },
    error: undefined,
  };

  return {
    createPullRequest,
    github: {
      state: githubState,
      connect: vi.fn(),
      createPullRequest,
    },
    actions: {
      prompt: vi.fn(ok),
      reply: vi.fn(ok),
      answerQuestion: vi.fn(ok),
      dismissQuestion: vi.fn(ok),
      pause: vi.fn(ok),
      renameRoom: vi.fn(ok),
      configureRepository: vi.fn(ok),
      configureModel: vi.fn(ok),
      updateBrief: vi.fn(ok),
      createDecision: vi.fn(ok),
      startBriefReview: vi.fn(ok),
      commentOnBrief: vi.fn(ok),
      resolveBriefReview: vi.fn(ok),
    },
    roomState,
  };
})();

const dependencies: AppDependencies = {
  useGitHub: () => harness.github,
  useRoom: () => ({ state: harness.roomState, actions: harness.actions }),
  usePreviewHandoff: () => ({ transitioning: false, error: undefined, retry: () => {} }),
};

const bootstrap: RelayBootstrap = {
  roomID: "room-1",
  controlOrigin: "https://control.example",
  identity: { id: "person-1", name: "QA", role: "maintainer" },
};

function unpublishedRoom(overrides: Partial<RoomInfo> = {}): RoomInfo {
  return {
    id: "room-1",
    title: "Relay",
    titleAuto: true,
    repository: "aranlucas/multiplayer-chat",
    branch: "main",
    workspaceStatus: "ready",
    agentStatus: "idle",
    model: "gpt",
    workspaceRevision: 2,
    publishedWorkspaceRevision: 1,
    autoPublishConfigured: false,
    ...overrides,
  };
}

const composer = () => screen.getByRole("textbox", { name: "Ask or steer the agent" });

function redeemDraft(draft: string) {
  window.history.replaceState(null, "", "/r/room-1?control=https://control.example#handoff=ticket");
  vi.stubGlobal(
    "fetch",
    vi
      .fn()
      .mockResolvedValue(
        Response.json({ participant: bootstrap.identity, clientState: { draft } }),
      ),
  );

  return resolveRelayBootstrap();
}

function failDraftWrites() {
  const saveSession = sessionStorage.setItem.bind(sessionStorage);
  const saveLocal = localStorage.setItem.bind(localStorage);

  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, name, value) {
    if (name.startsWith("relay:draft:")) {
      throw new DOMException("Quota exhausted", "QuotaExceededError");
    }

    const save = this === sessionStorage ? saveSession : saveLocal;
    save(name, value);
  });
}

function renderApp() {
  return render(<App bootstrap={bootstrap} dependencies={dependencies} />);
}

beforeEach(() => {
  harness.createPullRequest.mockClear();
  harness.github.state.authenticated = true;
  harness.github.state.creating = false;
  harness.github.state.error = undefined;
  harness.roomState.room = unpublishedRoom();
  harness.roomState.viewer = maintainerView;
  harness.roomState.rejection = undefined;
  harness.actions.prompt.mockReset().mockReturnValue(true);
  harness.github.connect.mockClear();
});

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const signOutButton = () => screen.queryByRole("button", { name: "Sign out" });

describe("sign-out", () => {
  const relayBootstrap = { ...bootstrap, controlOrigin: window.location.origin };

  it("is offered to a signed-in person on Relay itself", () => {
    harness.roomState.viewer = {
      ...maintainerView,
      participant: { ...maintainerView.participant, id: "sidequest:person" },
    };
    render(<App bootstrap={relayBootstrap} dependencies={dependencies} />);
    expect(signOutButton()).not.toBeNull();
  });

  it("is not offered to a guest, who has no session", () => {
    harness.roomState.viewer = {
      ...maintainerView,
      participant: { ...maintainerView.participant, id: "guest:person" },
    };
    render(<App bootstrap={relayBootstrap} dependencies={dependencies} />);
    expect(signOutButton()).toBeNull();
  });
});

describe("GitHub publication", () => {
  it("never publishes on its own, however the room changes", () => {
    const { rerender } = renderApp();

    harness.roomState.room = unpublishedRoom({ workspaceRevision: 3, title: "Ticked title" });
    rerender(<App bootstrap={bootstrap} dependencies={dependencies} />);
    expect(harness.createPullRequest).not.toHaveBeenCalled();
  });

  it("publishes the revision on screen when a maintainer confirms", () => {
    renderApp();
    fireEvent.click(screen.getByRole("button", { name: "Create pull request" }));
    expect(harness.createPullRequest).toHaveBeenCalledExactlyOnceWith(2);
  });

  it("shows contributors the room's notice and offers no prompt or publication", () => {
    harness.roomState.viewer = {
      participant: { ...maintainerView.participant, role: "contributor" },
      canPrompt: false,
      canManage: false,
      notice: "Only room maintainers can prompt the live agent or approve its requests.",
    };
    renderApp();

    expect(screen.getByRole("note").textContent).toBe(
      "Only room maintainers can prompt the live agent or approve its requests.",
    );
    expect(composer()).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Create pull request" })).toHaveProperty(
      "disabled",
      true,
    );
  });

  it("asks a signed-out visitor to sign in when the room refuses them", () => {
    harness.roomState.rejection = {
      reason: "sign-in-required",
      message: "Sign in with Sidequest to join this live room",
    };
    renderApp();

    expect(screen.getByText("Sign in with Sidequest to join this live room")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Sign in with Sidequest" }).getAttribute("href"),
    ).toContain("/api/auth/start?return=");
    expect(screen.queryByRole("textbox", { name: "Ask or steer the agent" })).toBeNull();
  });
});

describe("Unsent room drafts", () => {
  const key = draftStorageKey(bootstrap.controlOrigin, bootstrap.roomID, bootstrap.identity.id);

  it.each(["Transferred draft", ""])(
    "restores a redeemed draft of %j on reload before the first render",
    async (draft) => {
      sessionStorage.setItem(key, "Earlier draft");
      await redeemDraft(draft);
      render(<App bootstrap={await resolveRelayBootstrap()} dependencies={dependencies} />);

      expect(screen.getByRole("textbox", { name: "Ask or steer the agent" })).toHaveProperty(
        "value",
        draft,
      );
    },
  );

  it("shows the transferred draft and a warning when redemption cannot save it", async () => {
    failDraftWrites();
    render(<App bootstrap={await redeemDraft("Unsaved transfer")} dependencies={dependencies} />);
    expect(composer()).toHaveProperty("value", "Unsaved transfer");
    expect(screen.getByRole("status").textContent).toContain("copy it before reloading");
  });

  it("switches drafts with the participant and preserves an intentional clear", () => {
    const other = { ...bootstrap, identity: { ...bootstrap.identity, id: "person-2" } };
    const view = renderApp();
    fireEvent.change(composer(), { target: { value: "First draft" } });
    view.rerender(<App bootstrap={other} dependencies={dependencies} />);
    expect(composer()).toHaveProperty("value", "");
    fireEvent.change(composer(), { target: { value: "Second draft" } });
    view.rerender(<App bootstrap={bootstrap} dependencies={dependencies} />);
    expect(composer()).toHaveProperty("value", "First draft");
    fireEvent.change(composer(), { target: { value: "" } });
    view.rerender(<App bootstrap={other} dependencies={dependencies} />);
    expect(composer()).toHaveProperty("value", "Second draft");
    view.rerender(<App bootstrap={bootstrap} dependencies={dependencies} />);
    expect(composer()).toHaveProperty("value", "");
  });

  it("reconnects each same-name preview tab with its own identity and unsent draft", async () => {
    vi.useFakeTimers();
    const sockets: EventTarget[] = [];
    const connections: string[] = [];

    class RoomSocket extends EventTarget {
      constructor(url: URL) {
        super();
        sockets.push(this);
        connections.push(url.searchParams.get("participant") ?? "");
      }

      close() {
        this.dispatchEvent(new Event("close"));
      }
    }

    vi.stubGlobal("WebSocket", RoomSocket);
    const liveDependencies = { ...dependencies, useRoom };

    async function handoff(id: string, draft: string) {
      sessionStorage.clear();
      window.history.replaceState(
        null,
        "",
        `/r/room-1?control=https://control.example#handoff=${id}`,
      );
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          Response.json({
            participant: { ...bootstrap.identity, id },
            clientState: { draft },
          }),
        ),
      );

      const view = render(
        <App bootstrap={await resolveRelayBootstrap()} dependencies={liveDependencies} />,
      );

      expect(screen.getByRole("textbox", { name: "Ask or steer the agent" })).toHaveProperty(
        "value",
        draft,
      );
      view.unmount();
      // Each tab has its own session storage but shares the local name lookup.
      const tab = Object.entries<string>(sessionStorage);

      return async () => {
        sessionStorage.clear();

        for (const [name, value] of tab) {
          sessionStorage.setItem(name, value);
        }

        connections.length = 0;

        const reloaded = render(
          <App bootstrap={await resolveRelayBootstrap()} dependencies={liveDependencies} />,
        );

        act(() => {
          sockets.at(-1)?.dispatchEvent(new Event("close"));
          vi.runOnlyPendingTimers();

          sockets.at(-1)?.dispatchEvent(new Event("open"));
          sockets.at(-1)?.dispatchEvent(
            new MessageEvent("message", {
              data: JSON.stringify({
                type: "event",
                event: {
                  seq: 1,
                  id: "event-1",
                  kind: "prompt",
                  createdAt: 1,
                  actor: { ...bootstrap.identity, id: "first", color: "#fff" },
                  payload: { text: "Shared prompt", delivery: "steer" },
                },
              }),
            }),
          );
        });
        expect(screen.getAllByText("Shared prompt").length).toBeGreaterThan(0);
        expect(connections).toEqual([id, id]);
        expect(screen.getByRole("textbox", { name: "Ask or steer the agent" })).toHaveProperty(
          "value",
          draft,
        );
        reloaded.unmount();
      };
    }

    const reconnectFirst = await handoff("first", "First private draft");
    const reconnectSecond = await handoff("second", "Second private draft");

    await reconnectFirst();
    await reconnectSecond();
  });

  it("restores typed text after remount and clears storage after an accepted send", () => {
    const first = renderApp();
    fireEvent.change(screen.getByRole("textbox", { name: "Ask or steer the agent" }), {
      target: { value: "Synthetic unsent draft" },
    });
    first.unmount();
    renderApp();
    expect(screen.getByRole("textbox", { name: "Ask or steer the agent" })).toHaveProperty(
      "value",
      "Synthetic unsent draft",
    );
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(harness.actions.prompt).toHaveBeenCalledWith("Synthetic unsent draft", "steer");
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it("retains the draft when the room rejects a send", () => {
    harness.actions.prompt.mockReturnValue(false);
    renderApp();
    fireEvent.change(screen.getByRole("textbox", { name: "Ask or steer the agent" }), {
      target: { value: "Keep on rejected send" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    expect(sessionStorage.getItem(key)).toBe("Keep on rejected send");
  });

  it("isolates stored drafts by control origin, room and participant", () => {
    sessionStorage.setItem(key, "Private synthetic draft");

    for (const other of [
      { ...bootstrap, roomID: "room-2" },
      { ...bootstrap, controlOrigin: "https://other.example" },
      { ...bootstrap, identity: { ...bootstrap.identity, id: "person-2" } },
    ]) {
      const view = render(<App bootstrap={other} dependencies={dependencies} />);
      expect(screen.getByRole("textbox", { name: "Ask or steer the agent" })).toHaveProperty(
        "value",
        "",
      );
      view.unmount();
    }

    expect(sessionStorage.getItem(key)).toBe("Private synthetic draft");
  });

  it("keeps typing in memory and explains recovery when draft storage fails", () => {
    failDraftWrites();
    renderApp();
    fireEvent.change(screen.getByRole("textbox", { name: "Ask or steer the agent" }), {
      target: { value: "Still typing" },
    });
    expect(screen.getByRole("textbox", { name: "Ask or steer the agent" })).toHaveProperty(
      "value",
      "Still typing",
    );
    expect(screen.getByRole("status").textContent).toContain("copy it before reloading");
  });
});
