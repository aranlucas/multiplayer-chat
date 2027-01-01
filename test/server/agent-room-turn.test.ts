import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientMessage, ServerMessage } from "@/shared/protocol";
import type {
  EmbeddedOpenCodeRunner,
  EmbeddedTurnResult,
  NativeRunnerEvent,
} from "@/server/embedded-opencode";
import { roomContext, simulationEnv, TestRoom } from "@test/server/fixtures/room";

const execution = {
  turn: vi.fn<EmbeddedOpenCodeRunner["turn"]>(),
  interrupt: vi.fn<EmbeddedOpenCodeRunner["interrupt"]>(),
  replyToForm: vi.fn<EmbeddedOpenCodeRunner["replyToForm"]>(),
  cancelForm: vi.fn<EmbeddedOpenCodeRunner["cancelForm"]>(),
  models: vi.fn<EmbeddedOpenCodeRunner["models"]>().mockResolvedValue([]),
};

import { AgentRoomCore, type RoomSocket } from "@/server/agent-room-core";
import { GitHubPullRequestClient } from "@/server/github-pull-request";
import { VIEWER_HEADER } from "@/server/room-access";
import { RepositoryWorkspace } from "@/server/workspace";
import { parseServerMessage } from "@/shared/protocol";

type WorkspaceContentRow = { content: string };

type EventCursorRow = { opencode_event_cursor: string };

const info = {
  repository: "owner/repo",
  branch: "main",
  commitSHA: "base",
};

beforeEach(() => {
  execution.turn.mockReset();
  execution.interrupt.mockReset().mockResolvedValue(undefined);
  vi.spyOn(RepositoryWorkspace.prototype, "ensureReady").mockResolvedValue(info);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function createRoom(mode: "live" | "simulation" = "live") {
  const messages: ServerMessage[] = [];

  const socket: RoomSocket = {
    close: () => {},
    serializeAttachment: () => {},
    deserializeAttachment: () => ({
      participant: { id: "sidequest:maya", name: "maya", role: "maintainer", color: "blue" },
      admitted: "sidequest",
    }),
    send: (message: string) => {
      messages.push(parseServerMessage(message));
    },
  };

  const { context, database, pending } = roomContext("room-1", [socket]);

  const env = {
    ...simulationEnv,
    OPENCODE_MODE: mode,
    RELAY_MAINTAINER_SUBS: "maya",
    OPENCODE_ZEN_API_KEY: "mock-only",
  };

  const room = new AgentRoomCore(context, env, mode === "live" ? { runner: execution } : {});
  await Promise.all(pending);
  await room.create({ roomID: "room-1", creator: "maya" });
  await Promise.all(pending);

  return {
    context,
    database,
    messages,
    room,
    send: (message: ClientMessage) => room.webSocketMessage(socket, JSON.stringify(message)),
    snapshot: async () => {
      const request = new Request("https://room.test", {
        headers: {
          [VIEWER_HEADER]: JSON.stringify({ name: "maya", sub: "maya", sessionId: "test" }),
        },
      });

      const message = parseServerMessage(await (await room.fetch(request)).text());

      if (message.type !== "snapshot") {
        throw new Error("Expected room snapshot");
      }

      return message;
    },
    changes: () =>
      database.sql
        .exec<WorkspaceContentRow>("SELECT content FROM relay_workspace_changes ORDER BY path")
        .toArray()
        .map((row) => row.content),
  };
}

function controlledTurn() {
  const completion = Promise.withResolvers<EmbeddedTurnResult>();
  const started = Promise.withResolvers<void>();
  let callback: Parameters<EmbeddedOpenCodeRunner["turn"]>[1];
  execution.turn.mockImplementationOnce((_request, onEvent) => {
    callback = onEvent;
    started.resolve();

    return completion.promise;
  });

  return {
    result: completion,
    started: started.promise,
    emit: (event: NativeRunnerEvent) => callback?.(event),
  };
}

function result(
  sessionID: string,
  content: string,
  status: EmbeddedTurnResult["status"] = "succeeded",
): EmbeddedTurnResult {
  return { sessionID, cursor: sessionID, changes: [{ path: "feature.ts", content }], status };
}

describe("room turn ownership", () => {
  it("ignores old callbacks, checkpoints and completion after a newer turn succeeds", async () => {
    const fixture = await createRoom();
    const old = controlledTurn();
    const oldRequest = fixture.send({ type: "prompt", text: "old", delivery: "steer" });
    await old.started;
    const current = controlledTurn();
    const newRequest = fixture.send({ type: "prompt", text: "new", delivery: "steer" });
    await current.started;
    current.result.resolve(result("new", "new edits"));
    await newRequest;
    await old.emit({ type: "session", sessionID: "old" });
    await old.emit({
      type: "opencode",
      cursor: "old",
      event: { type: "message.updated", data: { text: "obsolete" } },
    });
    await old.emit({ type: "changes", changes: result("old", "old edits").changes });
    old.result.resolve(result("old", "old edits"));
    await oldRequest;
    const snapshot = await fixture.snapshot();
    expect(snapshot.room).toMatchObject({
      agentStatus: "idle",
      opencodeSessionID: "new",
      workspaceRevision: 1,
    });
    expect(
      fixture.database.sql
        .exec<EventCursorRow>("SELECT opencode_event_cursor FROM relay_room")
        .one().opencode_event_cursor,
    ).toBe("new");
    expect(fixture.changes()).toEqual(["new edits"]);
    expect(snapshot.events.some((event) => event.kind === "opencode")).toBe(false);
  });

  it("suppresses an obsolete runner failure without changing the current room", async () => {
    const fixture = await createRoom();
    const old = controlledTurn();
    const oldRequest = fixture.send({ type: "prompt", text: "old", delivery: "steer" });
    await old.started;
    const current = controlledTurn();
    const newRequest = fixture.send({ type: "prompt", text: "new", delivery: "steer" });
    await current.started;
    old.result.reject(new Error("Obsolete failure"));
    await oldRequest;
    expect((await fixture.snapshot()).room.agentStatus).toBe("running");
    expect(fixture.messages.some((message) => message.type === "error")).toBe(false);
    current.result.resolve(result("new", "new edits"));
    await newRequest;
  });

  it("pauses immediately, saves interrupted edits and never publishes a late success", async () => {
    const fixture = await createRoom();
    const publish = vi.spyOn(GitHubPullRequestClient.prototype, "publish");
    const turn = controlledTurn();
    const request = fixture.send({ type: "prompt", text: "edit", delivery: "steer" });
    await turn.started;
    await turn.emit({ type: "session", sessionID: "session" });
    const interruption = Promise.withResolvers<void>();
    execution.interrupt.mockReturnValueOnce(interruption.promise);
    const pause = fixture.send({ type: "agent.pause" });
    expect((await fixture.snapshot()).room.agentStatus).toBe("paused");
    turn.result.resolve(result("session", "saved edits"));
    await request;
    interruption.resolve();
    await pause;
    expect((await fixture.snapshot()).room).toMatchObject({
      agentStatus: "paused",
      workspaceRevision: 1,
    });
    expect(fixture.changes()).toEqual(["saved edits"]);
    expect(publish).not.toHaveBeenCalled();
  });

  it("does not let a delayed pause acknowledgement overwrite a newer turn", async () => {
    const fixture = await createRoom();
    const old = controlledTurn();
    const oldRequest = fixture.send({ type: "prompt", text: "old", delivery: "steer" });
    await old.started;
    await old.emit({ type: "session", sessionID: "old" });
    const interrupted = Promise.withResolvers<void>();
    execution.interrupt.mockReturnValueOnce(interrupted.promise);
    const pause = fixture.send({ type: "agent.pause" });
    const current = controlledTurn();
    const newRequest = fixture.send({ type: "prompt", text: "new", delivery: "steer" });
    await current.started;
    interrupted.resolve();
    await pause;
    expect((await fixture.snapshot()).room.agentStatus).toBe("running");
    old.result.resolve(result("old", "stale", "interrupted"));
    await oldRequest;
    current.result.resolve(result("new", "new edits"));
    await newRequest;
    expect((await fixture.snapshot()).room.agentStatus).toBe("idle");
  });

  it.each(["failed", "interrupted"] as const)(
    "counts saved edits for a %s outcome",
    async (status) => {
      const fixture = await createRoom();
      execution.turn.mockResolvedValueOnce(result("session", "saved edits", status));
      await fixture.send({ type: "prompt", text: "edit", delivery: "steer" });
      expect((await fixture.snapshot()).room).toMatchObject({
        agentStatus: status === "failed" ? "error" : "paused",
        workspaceRevision: 1,
      });
      expect(fixture.changes()).toEqual(["saved edits"]);
    },
  );

  it("saves checkpointed edits before surfacing a provider failure", async () => {
    const fixture = await createRoom();
    execution.turn.mockImplementationOnce(async (_request, emit) => {
      await emit?.({ type: "changes", changes: result("session", "saved edits").changes });
      throw new Error("Provider failed");
    });
    await fixture.send({ type: "prompt", text: "edit", delivery: "steer" });
    expect((await fixture.snapshot()).room).toMatchObject({
      agentStatus: "error",
      workspaceRevision: 1,
    });
    expect(fixture.changes()).toEqual(["saved edits"]);
    expect(fixture.messages.at(-1)).toEqual({ type: "error", message: "Provider failed" });
  });

  it("reports a checkpoint failure after pause without changing the paused state", async () => {
    const fixture = await createRoom();
    const turn = controlledTurn();
    const request = fixture.send({ type: "prompt", text: "edit", delivery: "steer" });
    await turn.started;
    await fixture.send({ type: "agent.pause" });
    turn.result.reject(new Error("Checkpoint could not be saved"));
    await request;
    expect((await fixture.snapshot()).room.agentStatus).toBe("paused");
    expect(fixture.messages.at(-1)).toEqual({
      type: "error",
      message: "Checkpoint could not be saved",
    });
  });

  it("keeps a queued prompt pending until the provider accepts it", async () => {
    const fixture = await createRoom();
    const turn = controlledTurn();
    const request = fixture.send({ type: "prompt", text: "queued", delivery: "queue" });
    await turn.started;
    await turn.emit({ type: "status", message: "Preparing" });
    await turn.emit({ type: "session", sessionID: "session" });
    expect((await fixture.snapshot()).queue.map((item) => item.text)).toEqual(["queued"]);
    turn.result.reject(new Error("Admission failed"));
    await request;
    expect((await fixture.snapshot()).queue).toHaveLength(1);
  });

  it("consumes an accepted queued prompt exactly once", async () => {
    const fixture = await createRoom();
    const turn = controlledTurn();
    const request = fixture.send({ type: "prompt", text: "queued", delivery: "queue" });
    await turn.started;
    await turn.emit({ type: "accepted" });
    const count = fixture.messages.length;
    await turn.emit({ type: "accepted" });
    expect(fixture.messages).toHaveLength(count);
    expect((await fixture.snapshot()).queue).toEqual([]);
    turn.result.resolve(result("session", "saved edits"));
    await request;
  });

  it("does not start native execution if paused during workspace preparation", async () => {
    const fixture = await createRoom();
    const ready = Promise.withResolvers<typeof info>();
    vi.spyOn(RepositoryWorkspace.prototype, "ensureReady").mockReturnValueOnce(ready.promise);
    const request = fixture.send({ type: "prompt", text: "queued", delivery: "queue" });
    await fixture.send({ type: "agent.pause" });
    ready.resolve(info);
    await request;
    expect(execution.turn).not.toHaveBeenCalled();
    expect((await fixture.snapshot()).room.agentStatus).toBe("paused");
    expect((await fixture.snapshot()).queue).toHaveLength(1);
  });

  it("stops simulated playback and queue draining when paused", async () => {
    vi.useFakeTimers();
    vi.spyOn(RepositoryWorkspace.prototype, "search").mockResolvedValue("matches");
    vi.spyOn(RepositoryWorkspace.prototype, "diff").mockResolvedValue("clean");
    const fixture = await createRoom("simulation");
    const request = fixture.send({ type: "prompt", text: "first", delivery: "steer" });
    await vi.advanceTimersByTimeAsync(200);
    await fixture.send({ type: "prompt", text: "follow-up", delivery: "queue" });
    await fixture.send({ type: "agent.pause" });
    const events = (await fixture.snapshot()).events.length;
    await vi.runAllTimersAsync();
    await request;
    const snapshot = await fixture.snapshot();
    expect(snapshot.events).toHaveLength(events);
    expect(snapshot.room.agentStatus).toBe("paused");
    expect(snapshot.queue.map((item) => item.text)).toEqual(["follow-up"]);
  });
});

it("rejects repository switching until a paused provider has saved its final checkpoint", async () => {
  const fixture = await createRoom();
  fixture.database.sql.exec("UPDATE relay_room SET workspace_status = 'ready'");
  const configure = vi.spyOn(RepositoryWorkspace.prototype, "configure").mockResolvedValue(info);
  const turn = controlledTurn();

  const running = fixture.send({
    type: "prompt",
    text: "edit feature",
    delivery: "steer",
    requestID: "turn",
  });

  await turn.started;
  await fixture.send({ type: "agent.pause" });
  await fixture.send({
    type: "room.configure",
    repository: "other/repository",
    branch: "main",
    requestID: "configure",
  });
  expect(fixture.messages).toContainEqual(
    expect.objectContaining({
      type: "error",
      message: "Wait for active workspace operations before changing the repository",
    }),
  );
  expect(configure).not.toHaveBeenCalled();
  expect((await fixture.snapshot()).room.repository).not.toBe("other/repository");
  turn.result.resolve(result("paused-session", "saved old-repository checkpoint", "interrupted"));
  await running;
  expect(fixture.changes()).toEqual(["saved old-repository checkpoint"]);
});

it("excludes competing work during configuration and releases the guard after failure", async () => {
  const fixture = await createRoom();
  fixture.database.sql.exec("UPDATE relay_room SET workspace_status = 'ready'");
  const configuring = Promise.withResolvers<typeof info>();
  const started = Promise.withResolvers<void>();

  const configure = vi
    .spyOn(RepositoryWorkspace.prototype, "configure")
    .mockImplementationOnce(() => {
      started.resolve();

      return configuring.promise;
    });

  const first = fixture.send({
    type: "room.configure",
    repository: "other/repository",
    branch: "main",
    requestID: "first",
  });

  await started.promise;
  await fixture.send({ type: "prompt", text: "edit", delivery: "steer", requestID: "prompt" });
  await fixture.send({
    type: "room.configure",
    repository: "third/repository",
    branch: "main",
    requestID: "second",
  });
  await expect(
    fixture.room.createPullRequest({
      accessToken: "synthetic",
      sub: "maya",
      login: "maya",
      workspaceRevision: 0,
    }),
  ).rejects.toThrow("Wait for repository configuration");
  expect(execution.turn).not.toHaveBeenCalled();
  expect(configure).toHaveBeenCalledTimes(1);
  expect(fixture.messages).toContainEqual(
    expect.objectContaining({
      type: "error",
      message: "Wait for repository configuration before sending a prompt",
    }),
  );
  configuring.reject(new Error("Clone unavailable"));
  await first;
  configure.mockResolvedValueOnce(info);
  await fixture.send({
    type: "room.configure",
    repository: "owner/repo",
    branch: "main",
    requestID: "retry",
  });
  expect(fixture.messages).toContainEqual({ type: "ack", requestID: "retry" });
});

it("broadcasts the stored repository when configuration fails after replacing it", async () => {
  const fixture = await createRoom();
  fixture.database.sql.exec("UPDATE relay_room SET workspace_status = 'ready'");

  const configure = vi
    .spyOn(RepositoryWorkspace.prototype, "configure")
    .mockImplementationOnce(() => {
      // The real configure replaces the stored repository before cloning.
      fixture.database.sql.exec("UPDATE relay_room SET repository = 'other/repository'");

      return Promise.reject(new Error("Clone unavailable"));
    });

  await fixture.send({
    type: "room.configure",
    repository: "other/repository",
    branch: "main",
    requestID: "configure",
  });

  expect(configure).toHaveBeenCalledWith("other/repository", "main");
  expect(fixture.messages).toContainEqual(
    expect.objectContaining({ type: "error", message: "Clone unavailable" }),
  );
  expect(fixture.messages.findLast((message) => message.type === "room")).toMatchObject({
    room: { repository: "other/repository" },
  });
});

it("counts edits checkpointed by a superseded turn toward the publishable revision", async () => {
  const fixture = await createRoom();
  const workspace = new RepositoryWorkspace(fixture.database);
  const old = controlledTurn();
  const oldRequest = fixture.send({ type: "prompt", text: "old", delivery: "steer" });
  await old.started;

  // The runner checkpoints workspace edits while the turn is still running.
  workspace.syncNativeAgentChanges([{ path: "feature.ts", content: "mid-turn edit" }]);

  const current = controlledTurn();
  const newRequest = fixture.send({ type: "prompt", text: "new", delivery: "steer" });
  await current.started;
  current.result.resolve({
    sessionID: "new",
    cursor: "new",
    changes: [{ path: "feature.ts", content: "mid-turn edit" }],
    status: "succeeded",
  });
  await newRequest;
  old.result.resolve(result("old", "old edits"));
  await oldRequest;

  const snapshot = await fixture.snapshot();
  expect(snapshot.room).toMatchObject({ workspaceRevision: 1, publishedWorkspaceRevision: 0 });
  expect(fixture.changes()).toEqual(["mid-turn edit"]);
});

it("counts a tool write saved during a turn that a steering turn then leaves unchanged", async () => {
  const fixture = await createRoom();
  const workspace = new RepositoryWorkspace(fixture.database);
  const old = controlledTurn();
  const oldRequest = fixture.send({ type: "prompt", text: "old", delivery: "steer" });
  await old.started;

  // A native tool write goes through saveChanges, not the runner's checkpoint.
  workspace.saveChanges([{ path: "feature.ts", content: "tool edit" }]);

  const current = controlledTurn();
  const newRequest = fixture.send({ type: "prompt", text: "new", delivery: "steer" });
  await current.started;
  current.result.resolve({
    sessionID: "new",
    cursor: "new",
    changes: [{ path: "feature.ts", content: "tool edit" }],
    status: "succeeded",
  });
  await newRequest;
  old.result.resolve(result("old", "tool edit"));
  await oldRequest;

  // Counted once at the write. Re-reporting the same edit adds nothing.
  expect((await fixture.snapshot()).room).toMatchObject({
    workspaceRevision: 1,
    publishedWorkspaceRevision: 0,
  });
  expect(fixture.changes()).toEqual(["tool edit"]);
});

it("keeps counting and keeps a newer edit when a turn fails after saving", async () => {
  const fixture = await createRoom();
  const workspace = new RepositoryWorkspace(fixture.database);
  const failing = controlledTurn();
  const request = fixture.send({ type: "prompt", text: "fail", delivery: "steer" });
  await failing.started;
  workspace.saveChanges([{ path: "feature.ts", content: "before failure" }]);
  failing.result.reject(new Error("runner crashed"));
  await request;

  const revision = (await fixture.snapshot()).room.workspaceRevision;
  expect(revision).toBe(1);

  // An edit saved after the failure raises the revision again and is not lost.
  workspace.saveChanges([{ path: "other.ts", content: "newer edit" }]);
  expect((await fixture.snapshot()).room.workspaceRevision).toBe(2);
  expect(workspace.changes()).toEqual([
    { path: "feature.ts", content: "before failure" },
    { path: "other.ts", content: "newer edit" },
  ]);
});

it("does not count a rejected or unchanged save", async () => {
  const fixture = await createRoom();
  const workspace = new RepositoryWorkspace(fixture.database);
  workspace.saveChanges([{ path: "feature.ts", content: "same" }]);
  workspace.saveChanges([{ path: "feature.ts", content: "same" }]);
  expect(() => workspace.saveChanges([{ path: "big.ts", content: "x".repeat(2_000_000) }])).toThrow(
    "Invalid changed file content",
  );
  expect((await fixture.snapshot()).room.workspaceRevision).toBe(1);
});

it("stops showing a simulated turn as running after a restart ended it", async () => {
  const fixture = await createRoom("simulation");
  // The process went away mid-turn: only what is stored remains.
  fixture.database.sql.exec("UPDATE relay_room SET agent_status = 'running'");

  const restarted = new TestRoom(fixture.context);

  expect(restarted.info().agentStatus).toBe("error");
  expect((await fixture.snapshot()).events.at(-1)?.payload.text).toMatch(/restarted/);
});

it("keeps a live turn running after a restart, because OpenCode resumes it", async () => {
  const fixture = await createRoom("live");
  fixture.database.sql.exec("UPDATE relay_room SET agent_status = 'running'");

  const restarted = new TestRoom(
    fixture.context,
    { ...simulationEnv, OPENCODE_MODE: "live" },
    { runner: execution },
  );

  // Pausing is only offered while the room shows a running agent.
  expect(restarted.info().agentStatus).toBe("running");
});

it("explains a refused message in words", async () => {
  const fixture = await createRoom();
  await fixture.send({
    type: "brief.update",
    objective: "Ship",
    constraints: Array.from({ length: 31 }, (_, index) => `Constraint ${index}`),
    validation: [],
    requestID: "brief",
  });

  expect(fixture.messages.at(-1)).toEqual({
    type: "error",
    message: "Brief constraints must be no more than 30 items",
    requestID: "brief",
  });
});
