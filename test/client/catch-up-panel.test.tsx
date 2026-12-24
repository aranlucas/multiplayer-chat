// @vitest-environment jsdom
import { useEffect } from "react";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App, type AppDependencies } from "@/client/app";
import { readSeen, seenStorageKey, writeSeen } from "@/client/catch-up-session";
import type { RoomState } from "@/client/use-room";
import type { PermissionRequest, TimelineEvent } from "@/shared/protocol";

const ok = () => true;

const bootstrap = {
  roomID: "room-1",
  controlOrigin: "https://control.example",
  identity: { id: "bob", name: "Bob", role: "contributor" as const },
};

const seenKey = seenStorageKey(bootstrap.controlOrigin, bootstrap.roomID, bootstrap.identity.id);

const permission: PermissionRequest = {
  id: "perm",
  sessionID: "ses",
  action: "git push",
  resources: ["origin/fix"],
  status: "pending",
  createdAt: 1,
};

const prompt = (seq: number): TimelineEvent => ({
  seq,
  id: `event-${seq}`,
  kind: "prompt",
  createdAt: seq,
  actor: { id: "alice", name: "Alice", role: "maintainer", color: "blue" },
  payload: { text: `Prompt ${seq}` },
});

const edit = (seq: number): TimelineEvent => ({
  seq,
  id: `event-${seq}`,
  kind: "opencode",
  createdAt: seq,
  payload: {
    type: "raw",
    event: { type: "session.tool.success", data: { tool: "edit", input: { path: `${seq}.ts` } } },
  },
});

function roomState(events: TimelineEvent[], extra: Partial<RoomState> = {}): RoomState {
  return {
    room: {
      id: "room-1",
      title: "Relay",
      titleAuto: true,
      repository: "owner/repo",
      branch: "main",
      workspaceStatus: "ready",
      agentStatus: "idle",
      model: "model",
      workspaceRevision: 0,
      publishedWorkspaceRevision: 0,
      autoPublishConfigured: false,
    },
    viewer: {
      participant: { id: "bob", name: "Bob", role: "contributor", color: "green" },
      canPrompt: true,
      canManage: false,
    },
    models: [],
    participants: [],
    events,
    olderEvents: false,
    permissions: [],
    queue: [],
    brief: {
      objective: "",
      constraints: [],
      validation: [],
      revision: 0,
      review: { status: "draft", round: 0 },
      reviewComments: [],
    },
    decisions: [],
    connection: "connected",
    synced: true,
    ...extra,
  };
}

const actions: ReturnType<AppDependencies["useRoom"]>["actions"] = {
  prompt: ok,
  reply: ok,
  answerQuestion: ok,
  dismissQuestion: ok,
  pause: ok,
  renameRoom: ok,
  configureRepository: ok,
  configureModel: ok,
  updateBrief: ok,
  createDecision: ok,
  startBriefReview: ok,
  commentOnBrief: ok,
  resolveBriefReview: ok,
};

const noHandoff: AppDependencies["usePreviewHandoff"] = () => ({
  transitioning: false,
  error: undefined,
  retry: () => {},
});

function app(state: RoomState, usePreviewHandoff = noHandoff) {
  const dependencies: AppDependencies = {
    useRoom: () => ({ state, actions }),
    usePreviewHandoff,
    useGitHub: () => ({
      state: { configured: false, authenticated: false, loading: false, creating: false },
      connect: () => {},
      createPullRequest: async () => {},
    }),
  };

  return <App bootstrap={bootstrap} dependencies={dependencies} />;
}

const panel = () => screen.getByRole("region", { name: "What you missed" });

const queryPanel = () => screen.queryByRole("region", { name: "What you missed" });

const scrollIntoView = vi.fn();

beforeEach(() => {
  // jsdom has neither.
  Element.prototype.scrollIntoView = scrollIntoView;
  vi.stubGlobal("matchMedia", () => ({ matches: true }));
});

afterEach(() => {
  cleanup();
  scrollIntoView.mockClear();
  vi.unstubAllGlobals();
  localStorage.clear();
  sessionStorage.clear();
});

it("counts later events without changing the summary, then folds them in on request", () => {
  const view = render(app(roomState([prompt(1), edit(2)])));
  fireEvent.change(screen.getByRole("textbox", { name: "Ask or steer the agent" }), {
    target: { value: "Half-written" },
  });
  const firstLine = within(panel()).getByRole("button", { name: "2.ts" });

  view.rerender(app(roomState([prompt(1), edit(2), prompt(3), edit(4)])));
  expect(within(panel()).getByText("2 new since this summary")).toBeTruthy();
  expect(within(panel()).queryByRole("button", { name: "4.ts" })).toBeNull();
  expect(panel().textContent).toContain("up to event 2");

  fireEvent.click(within(panel()).getByRole("button", { name: "Add to summary" }));
  expect(within(panel()).getByRole("button", { name: "4.ts" })).toBeTruthy();
  expect(within(panel()).queryByText(/new since this summary/)).toBeNull();
  expect(panel().textContent).toContain("up to event 4");
  // The line being read is the same element, and the vanished button does not drop focus.
  expect(within(panel()).getByRole("button", { name: "2.ts" })).toBe(firstLine);
  expect(document.activeElement?.textContent).toBe("What you missed");
  expect(screen.getByRole("textbox", { name: "Ask or steer the agent" })).toHaveProperty(
    "value",
    "Half-written",
  );
});

it("keeps the visible lines in place when a long list grows", () => {
  const events = [prompt(1), ...Array.from({ length: 8 }, (_, index) => edit(index + 2))];
  const view = render(app(roomState(events)));
  expect(within(panel()).queryByRole("button", { name: "2.ts" })).toBeNull();

  view.rerender(app(roomState([...events, edit(10)])));
  fireEvent.click(within(panel()).getByRole("button", { name: "Add to summary" }));
  // 5.ts was the first of the five on screen. It must not be pushed out by the newer one.
  expect(within(panel()).getByRole("button", { name: "5.ts" })).toBeTruthy();
  expect(within(panel()).getByRole("button", { name: "10.ts" })).toBeTruthy();

  fireEvent.click(within(panel()).getByRole("button", { name: "Show 3 earlier" }));
  expect(within(panel()).getByRole("button", { name: "2.ts" })).toBeTruthy();
});

it("opens the event behind a line, again when it is followed twice", () => {
  render(app(roomState([prompt(1), edit(2)])));
  const line = within(panel()).getByRole("button", { name: "2.ts" });
  fireEvent.click(line);
  expect(document.querySelector(".transcript-event.is-selected")?.textContent).toContain("2.ts");
  expect(scrollIntoView).toHaveBeenCalledTimes(1);

  fireEvent.click(line);
  expect(scrollIntoView).toHaveBeenCalledTimes(2);
});

it("marks a listed request as resolved as soon as someone handles it", () => {
  const events = [prompt(1)];
  const view = render(app(roomState(events, { permissions: [permission] })));
  expect(within(panel()).queryByText("Resolved")).toBeNull();

  view.rerender(app(roomState(events, { permissions: [{ ...permission, status: "approved" }] })));
  expect(within(panel()).getByText("Resolved")).toBeTruthy();
});

it("says when the loaded history is incomplete for this reader", () => {
  const events = [prompt(101), prompt(102), prompt(103)];
  const view = render(app(roomState(events, { olderEvents: true })));
  expect(within(panel()).getByRole("note").textContent).toContain(
    "Incomplete: only history from event 101",
  );
  view.unmount();

  // Someone who left at event 102 has everything since then.
  writeSeen(seenKey, { seq: 102, at: 102 });
  render(app(roomState(events, { olderEvents: true })));
  expect(within(panel()).getByRole("note").textContent).not.toContain("Incomplete");
});

it("remembers a dismissal, returns focus, and reopens on demand", () => {
  render(app(roomState([prompt(1)])));
  expect(readSeen(seenKey)).toBeUndefined();
  fireEvent.click(within(panel()).getByRole("button", { name: "Dismiss catch-up" }));
  expect(queryPanel()).toBeNull();
  expect(readSeen(seenKey)?.seq).toBe(1);
  expect(document.activeElement?.textContent).toContain("Catch up");

  fireEvent.click(screen.getAllByRole("button", { name: "Catch up" })[0]);
  expect(document.activeElement).toBe(within(panel()).getByRole("heading", { level: 2 }));
});

it("records the event that starts a preview handoff before the handoff copies the mark", () => {
  const carried: Array<number | undefined> = [];

  const useHandoffProbe: AppDependencies["usePreviewHandoff"] = ({ revision }) => {
    useEffect(() => {
      if (revision) {
        carried.push(readSeen(seenKey)?.seq);
      }
    }, [revision]);

    return noHandoff({ ...bootstrap, draft: "", mobileTab: "transcript" });
  };

  writeSeen(seenKey, { seq: 1, at: 1 });
  const before = roomState([prompt(1)]);
  const view = render(app(before, useHandoffProbe));

  const ready: TimelineEvent = {
    seq: 2,
    id: "deployment:r1:ready",
    kind: "system",
    createdAt: 2,
    payload: { type: "deployment", status: "ready", text: "Revision 1 preview is ready" },
  };

  const room = before.room && {
    ...before.room,
    latestRevision: {
      id: "r1",
      sequence: 1,
      workspaceRevision: 1,
      commitSHA: "abc",
      status: "ready" as const,
      previewURL: "https://preview.example",
      createdAt: 2,
      updatedAt: 2,
    },
  };

  view.rerender(app(roomState([prompt(1), ready], { room }), useHandoffProbe));

  expect(carried).toEqual([2]);
});
