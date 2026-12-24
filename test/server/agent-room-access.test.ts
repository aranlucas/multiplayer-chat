import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import type { RoomSocket } from "@/server/agent-room-core";
import type { EmbeddedOpenCodeRunner } from "@/server/embedded-opencode";
import { sealGitHubCredential } from "@/server/github-auth";
import { GitHubPullRequestClient } from "@/server/github-pull-request";
import type { RoomEnv } from "@/server/opencode";
import { DEMO_READ_ONLY_NOTICE, LIVE_PROMPT_DENIED, VIEWER_HEADER } from "@/server/room-access";
import { RepositoryWorkspace } from "@/server/workspace";
import {
  DEMO_ROOM_ID,
  parseServerMessage,
  type ClientMessage,
  type Participant,
  type ServerMessage,
} from "@/shared/protocol";
import { BASE_COMMIT, fakeGitHub } from "@test/server/fixtures/github-api";
import { roomContext, TestRoom } from "@test/server/fixtures/room";

type CountRow = { count: number };

type StatusRow = { status: string };

type CredentialRow = { github_credential: string | null };

type Actor = Pick<Participant, "id" | "name" | "role" | "color">;

const runner = {
  turn: vi.fn<EmbeddedOpenCodeRunner["turn"]>(),
  interrupt: vi.fn<EmbeddedOpenCodeRunner["interrupt"]>(),
  replyToForm: vi.fn<EmbeddedOpenCodeRunner["replyToForm"]>(),
  cancelForm: vi.fn<EmbeddedOpenCodeRunner["cancelForm"]>(),
  models: vi.fn<EmbeddedOpenCodeRunner["models"]>(),
};

const liveEnv: RoomEnv = {
  OPENCODE_MODE: "live",
  OPENCODE_PROVIDER: "opencode-zen",
  OPENCODE_MODEL: "opencode/test-model",
  OPENCODE_ZEN_API_KEY: "mock-only",
  CLOUDFLARE_ACCOUNT_ID: "local-test",
  RAILWAY_ENVIRONMENT_ID: "mock-only",
  RAILWAY_TOKEN: "mock-only",
  GITHUB_SESSION_SECRET: "local-test-key",
  RELAY_MAINTAINER_SUBS: "maya,relay-admin",
};

const workspace = {
  repository: "owner/repo",
  branch: "main",
  commitSHA: BASE_COMMIT,
  directory: "/workspace/repository",
};

const maintainer: Actor = { id: "sidequest:maya", name: "maya", role: "maintainer", color: "blue" };

const contributor: Actor = {
  id: "sidequest:octocat",
  name: "octocat",
  role: "contributor",
  color: "green",
};

const databases: ReturnType<typeof roomContext>["database"][] = [];

let ensureReady: MockInstance<RepositoryWorkspace["ensureReady"]>;

beforeEach(() => {
  for (const mock of Object.values(runner)) {
    mock.mockReset();
  }

  runner.models.mockResolvedValue([]);
  runner.interrupt.mockResolvedValue();
  runner.replyToForm.mockResolvedValue();
  ensureReady = vi.spyOn(RepositoryWorkspace.prototype, "ensureReady").mockResolvedValue(workspace);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();

  for (const database of databases.splice(0)) {
    database.close();
  }
});

function openRoom(roomID = "room-1") {
  const fixture = roomContext(roomID);
  databases.push(fixture.database);

  return { ...fixture, room: new TestRoom(fixture.context, liveEnv, { runner }) };
}

async function liveRoom() {
  const fixture = openRoom();
  await fixture.room.create({ roomID: "room-1", creator: "octocat" });
  await Promise.all(fixture.pending);

  return fixture;
}

function visit(room: TestRoom, headers: Record<string, string> = {}, query = "") {
  return room.fetch(new Request(`https://relay.test/api/rooms/room-1/ws${query}`, { headers }));
}

function signedIn(login: string) {
  return { [VIEWER_HEADER]: JSON.stringify({ name: login, sub: login, sessionId: "test" }) };
}

async function viewerOf(response: Response) {
  expect(response.status).toBe(200);
  const message = parseServerMessage(await response.text());

  return message.type === "snapshot" ? message.viewer : undefined;
}

/** A socket the room admitted; `admitted: false` mimics one opened before server-assigned roles. */
function connected(actor: Actor, admitted = true) {
  const messages: ServerMessage[] = [];
  const close = vi.fn<RoomSocket["close"]>();

  const attachment = admitted
    ? { participant: actor, admitted: "sidequest" }
    : { participant: actor };

  const socket: RoomSocket = {
    close,
    serializeAttachment: () => {},
    deserializeAttachment: () => attachment,
    send: (message: string) => {
      messages.push(parseServerMessage(message));
    },
  };

  return { socket, messages, close };
}

function send(room: TestRoom, socket: RoomSocket, message: ClientMessage) {
  return room.webSocketMessage(socket, JSON.stringify(message));
}

function errors(messages: ServerMessage[]) {
  return messages.flatMap((message) => (message.type === "error" ? [message.message] : []));
}

describe("live room admission", () => {
  it("turns signed-out visitors away before they see or join the room", async () => {
    const { room } = await liveRoom();
    const response = await visit(room, {}, "?participant=maya&name=Maya&role=maintainer");

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({
      error: "Sign in with Sidequest to join this live room",
    });
  });

  it("ignores legacy creator logins and client roles, granting access only to exact subjects", async () => {
    const { room } = await liveRoom();

    await expect(
      viewerOf(
        await visit(room, signedIn("octocat"), "?participant=maya&name=Maya&role=maintainer"),
      ),
    ).resolves.toMatchObject({
      participant: { id: "sidequest:octocat", name: "octocat", role: "contributor" },
      canPrompt: false,
      canManage: false,
      notice: "Only room maintainers can prompt the live agent or approve its requests.",
    });

    await expect(viewerOf(await visit(room, signedIn("Maya")))).resolves.toMatchObject({
      canManage: false,
    });

    for (const login of ["maya", "relay-admin"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each login is a separate admission.
      await expect(viewerOf(await visit(room, signedIn(login)))).resolves.toMatchObject({
        participant: { role: "maintainer" },
        canPrompt: true,
        canManage: true,
      });
    }
  });

  it("ignores historical maintainer flags when displaying presence", async () => {
    const { room, database } = await liveRoom();

    for (const id of ["github:maya", "sidequest:octocat"]) {
      database.sql.exec(
        "INSERT INTO relay_participants (id,name,role,color,last_seen) VALUES (?, 'Maya','maintainer','blue',1)",
        id,
      );
    }

    const snapshot = parseServerMessage(await (await visit(room, signedIn("maya"))).text());

    if (snapshot.type !== "snapshot") {
      throw new Error("Missing snapshot");
    }

    expect(snapshot.participants?.map((person) => person.role)).toEqual([
      "contributor",
      "contributor",
    ]);
  });
  it("refuses other sites' pages but admits Relay and this room's verified previews", async () => {
    const { room } = await liveRoom();
    room.revision({
      workspaceRevision: 0,
      commitSHA: "preview-sha",
      status: "ready",
      previewURL: "https://preview.example/app",
    });

    const foreign = await visit(room, { ...signedIn("maya"), Origin: "https://evil.example" });
    expect(foreign.status).toBe(403);

    for (const origin of ["https://relay.test", "https://preview.example"]) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each origin is a separate admission.
      expect((await visit(room, { ...signedIn("maya"), Origin: origin })).status).toBe(200);
    }
  });
});

describe("live room capabilities", () => {
  it("does not let contributors prompt, answer the agent or pause it", async () => {
    const { room, database } = await liveRoom();
    database.sql.exec("UPDATE relay_room SET opencode_session_id = 'session-1'");
    const viewer = connected(contributor);

    await send(room, viewer.socket, {
      type: "prompt",
      text: "Run a shell command",
      delivery: "steer",
      requestID: "prompt",
    });
    await send(room, viewer.socket, {
      type: "question.reply",
      sessionID: "session-1",
      formID: "form-1",
      answer: { q1: "yes" },
      requestID: "answer",
    });
    await send(room, viewer.socket, { type: "agent.pause" });

    expect(errors(viewer.messages)).toEqual([
      LIVE_PROMPT_DENIED,
      LIVE_PROMPT_DENIED,
      LIVE_PROMPT_DENIED,
    ]);
    expect(runner.turn).not.toHaveBeenCalled();
    expect(runner.replyToForm).not.toHaveBeenCalled();
    expect(runner.interrupt).not.toHaveBeenCalled();
    expect(
      database.sql
        .exec<CountRow>("SELECT COUNT(*) AS count FROM relay_events WHERE kind = 'prompt'")
        .one().count,
    ).toBe(0);

    // The same requests from a maintainer reach the agent.
    const owner = connected(maintainer);
    await send(room, owner.socket, {
      type: "question.reply",
      sessionID: "session-1",
      formID: "form-1",
      answer: { q1: "yes" },
      requestID: "answer",
    });
    await send(room, owner.socket, { type: "agent.pause" });
    expect(errors(owner.messages)).toEqual([]);
    expect(runner.replyToForm).toHaveBeenCalledWith("session-1", "form-1", { q1: "yes" });
    expect(runner.interrupt).toHaveBeenCalledWith("session-1");
  });

  it("names the request it refused, even one it could not read", async () => {
    const { room, database } = await liveRoom();
    const owner = connected(maintainer);
    const viewer = connected(contributor);
    const decision = { type: "decision.create" as const, text: "Keep drafts" };

    await send(room, owner.socket, { ...decision, sourceEventID: "gone", requestID: "bad-link" });
    await send(room, owner.socket, { ...decision, text: " ", requestID: "blank" });
    await send(room, viewer.socket, { ...decision, requestID: "not-allowed" });
    await room.webSocketMessage(owner.socket, "not JSON");

    const refusals = [...owner.messages, ...viewer.messages].map((message) =>
      message.type === "error" ? message.requestID : message.type,
    );

    expect(refusals).toEqual(["bad-link", "blank", undefined, "not-allowed"]);
    expect(database.sql.exec("SELECT id FROM relay_decisions").toArray()).toEqual([]);
  });

  it("lets only maintainers resolve the agent's side effects", async () => {
    const { room, database } = await liveRoom();
    database.sql.exec(
      "INSERT INTO relay_permissions (id, session_id, action, resources_json, status, created_at) VALUES ('deploy', 'session-1', 'bash', '[]', 'pending', 1)",
    );

    const status = () =>
      database.sql.exec<StatusRow>("SELECT status FROM relay_permissions WHERE id = 'deploy'").one()
        .status;

    const viewer = connected(contributor);

    await send(room, viewer.socket, {
      type: "permission.reply",
      requestID: "deploy",
      reply: "once",
    });
    expect(errors(viewer.messages)).toEqual(["Only maintainers can resolve side effects"]);
    expect(status()).toBe("pending");

    await send(room, connected(maintainer).socket, {
      type: "permission.reply",
      requestID: "deploy",
      reply: "once",
    });
    expect(status()).toBe("approved");
  });

  it("makes sockets from before server-assigned roles rejoin instead of trusting their role", async () => {
    const { room, database } = await liveRoom();
    const legacy = connected(maintainer, false);

    await send(room, legacy.socket, { type: "prompt", text: "edit", delivery: "steer" });

    expect(legacy.close).toHaveBeenCalledWith(4000, "Rejoin the room");
    expect(runner.turn).not.toHaveBeenCalled();
    expect(
      database.sql.exec<CountRow>("SELECT COUNT(*) AS count FROM relay_events").one().count,
    ).toBe(0);
  });
});

describe("room creation", () => {
  it("defers Railway across joins and allows choosing the repository before the first prompt", async () => {
    const { room } = await liveRoom();
    await room.initialize("room-1");
    expect(ensureReady).not.toHaveBeenCalled();
    expect(room.info().workspaceDeferred).toBe(true);

    const configure = vi
      .spyOn(RepositoryWorkspace.prototype, "configure")
      .mockResolvedValue(workspace);

    const owner = connected(maintainer);
    await send(room, owner.socket, {
      type: "room.configure",
      repository: "owner/repo",
      branch: "main",
    });
    expect(configure).toHaveBeenCalledWith("owner/repo", "main");
  });

  it("does not create a room, workspace or sandbox for an unknown link", async () => {
    const { room, database } = openRoom("session-guessed");

    await expect(room.initialize("session-guessed")).resolves.toBe(false);
    expect((await visit(room, signedIn("maya"))).status).toBe(404);
    expect(
      database.sql.exec<CountRow>("SELECT COUNT(*) AS count FROM relay_room").one().count,
    ).toBe(0);
    expect(ensureReady).not.toHaveBeenCalled();
  });

  it("keeps the landing page's demo room read-only, even for maintainers", async () => {
    const { room } = openRoom(DEMO_ROOM_ID);

    await expect(room.initialize(DEMO_ROOM_ID)).resolves.toBe(true);
    expect(ensureReady).not.toHaveBeenCalled();
    await expect(viewerOf(await visit(room))).resolves.toMatchObject({
      canPrompt: false,
      canManage: false,
      notice: DEMO_READ_ONLY_NOTICE,
    });

    const admin = connected({ ...maintainer, id: "sidequest:relay-admin", name: "relay-admin" });
    await send(room, admin.socket, { type: "prompt", text: "edit", delivery: "steer" });
    expect(errors(admin.messages)).toEqual([DEMO_READ_ONLY_NOTICE]);
    expect(runner.turn).not.toHaveBeenCalled();
    await expect(
      room.createPullRequest({
        accessToken: "synthetic",
        sub: "relay-admin",
        login: "relay-admin",
        workspaceRevision: 0,
      }),
    ).rejects.toThrow(DEMO_READ_ONLY_NOTICE);
  });
});

async function changedRoom() {
  const fixture = await liveRoom();
  fixture.room.changeWorkspace([{ path: "src/index.ts", content: "pink" }]);
  fixture.database.sql.exec(
    "INSERT INTO relay_workspace_files (path, content) VALUES ('src/index.ts', 'blue')",
  );
  fixture.database.sql.exec(
    "UPDATE relay_room SET repository = 'owner/repo', branch = 'main', commit_sha = ?, workspace_status = 'ready', workspace_revision = 2",
    BASE_COMMIT,
  );

  return fixture;
}

describe("publication", () => {
  it("pushes only the revision a maintainer confirmed, with their own account", async () => {
    const { room } = await changedRoom();
    const github = fakeGitHub();
    vi.stubGlobal("fetch", github.fetcher);

    await expect(
      room.createPullRequest({
        accessToken: "synthetic",
        sub: "octocat",
        login: "octocat",
        workspaceRevision: 2,
      }),
    ).rejects.toThrow("Only room maintainers can publish its changes");
    await expect(
      room.createPullRequest({
        accessToken: "synthetic",
        sub: "maya",
        login: "maya",
        workspaceRevision: 1,
      }),
    ).rejects.toThrow("The workspace changed after you chose to publish");
    expect(github.requests).toEqual([]);

    await expect(
      room.createPullRequest({
        accessToken: "synthetic",
        sub: "maya",
        login: "maya",
        workspaceRevision: 2,
      }),
    ).resolves.toMatchObject({ number: 43 });
    expect(room.info().publishedWorkspaceRevision).toBe(2);
  });

  it("never pushes on its own after a successful turn, even with a saved GitHub token", async () => {
    const { room, database } = await changedRoom();
    const publish = vi.spyOn(GitHubPullRequestClient.prototype, "publish");
    const sealed = await sealGitHubCredential({ accessToken: "synthetic", login: "maya" }, liveEnv);
    database.sql.exec(
      "UPDATE relay_room SET published_workspace_revision = 1, github_credential = ?",
      sealed,
    );
    runner.turn.mockResolvedValueOnce({
      sessionID: "session-1",
      cursor: "1",
      changes: [{ path: "src/index.ts", content: "purple" }],
      status: "succeeded",
    });

    await send(room, connected(maintainer).socket, {
      type: "prompt",
      text: "edit",
      delivery: "steer",
    });

    expect(runner.turn).toHaveBeenCalledOnce();
    expect(room.info()).toMatchObject({ agentStatus: "idle", publishedWorkspaceRevision: 1 });
    expect(room.info().workspaceRevision).toBeGreaterThan(1);
    expect(publish).not.toHaveBeenCalled();
  });

  it("forgets the saved GitHub token once the published commit's deployment settles", async () => {
    const { room, database } = await liveRoom();
    const sealed = await sealGitHubCredential({ accessToken: "synthetic", login: "maya" }, liveEnv);
    room.revision({ workspaceRevision: 1, commitSHA: "head", status: "waiting" });
    database.sql.exec(
      "UPDATE relay_room SET pull_request_head_sha = 'head', github_credential = ?",
      sealed,
    );

    const credential = () =>
      database.sql.exec<CredentialRow>("SELECT github_credential FROM relay_room").one()
        .github_credential;

    await room.recordDeployment({ commitSHA: "head", status: "building" });
    expect(credential()).toBe(sealed);

    await room.recordDeployment({ commitSHA: "head", status: "failed", failure: "Build failed" });
    expect(credential()).toBeNull();
  });
});
