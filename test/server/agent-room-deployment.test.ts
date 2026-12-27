import { afterEach, describe, expect, it, vi } from "vitest";
import { sealGitHubCredential } from "@/server/github-auth";
import type { RoomContext } from "@/server/agent-room-core";
import type { RoomEnv } from "@/server/opencode";
import { roomContext, TestRoom, simulationEnv } from "@test/server/fixtures/room";
import type { PullRequestResult } from "@/server/github-pull-request";
import { DEFAULT_REPOSITORY, parseServerMessage } from "@/shared/protocol";
import { BASE_COMMIT, fakeGitHub } from "@test/server/fixtures/github-api";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function publication(commitSHA: string): PullRequestResult {
  return {
    number: 1,
    url: "https://github.com/owner/repo/pull/1",
    branch: "relay/test",
    repository: "owner/repo",
    writeRepository: "owner/repo",
    commitSHA,
  };
}

class PublishingRoom extends TestRoom {
  constructor(
    context: RoomContext,
    private readonly publish: () => Promise<PullRequestResult>,
  ) {
    super(context, {
      ...simulationEnv,
      GITHUB_SESSION_SECRET: "local-test-key",
      RELAY_MAINTAINER_SUBS: "maintainer",
    });
  }
  protected override publishPullRequest() {
    return this.publish();
  }
}

describe("deployment readiness", () => {
  it.each([
    ["abc", "ready"],
    ["wrong-commit", "waiting"],
  ] as const)(
    "recovers a saved preview only for its published SHA (%s)",
    async (commitSHA, expectedStatus) => {
      const { context, database } = roomContext();
      const room = new TestRoom(context);
      room.seed("room-1");
      room.revision({
        workspaceRevision: 1,
        commitSHA: "abc",
        status: "waiting",
        previewURL: "https://preview.example",
      });
      database.sql.exec("UPDATE relay_room SET pull_request_head_sha = 'abc'");
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(Response.json({ ready: true, commitSHA, roomProtocol: 1 })),
      );
      await room.alarm();
      expect(room.info().latestRevision).toMatchObject({
        status: expectedStatus,
        commitSHA: "abc",
      });
    },
  );
  it.each(["ready", "failed"] as const)(
    "does not rearm a GitHub poll after a %s callback",
    async (status) => {
      const { context, database } = roomContext();
      const env = { ...simulationEnv, GITHUB_SESSION_SECRET: "local-test-key" };
      const room = new TestRoom(context, env);
      room.seed("room-1");
      room.revision({ workspaceRevision: 1, commitSHA: "abc", status: "waiting" });

      const credential = await sealGitHubCredential(
        { accessToken: "synthetic", login: "maya" },
        env,
      );

      database.sql.exec(
        "UPDATE relay_room SET pull_request_head_sha = 'abc', github_credential = ?",
        credential,
      );
      const setAlarm = vi.spyOn(context.storage, "setAlarm");
      const pending = Promise.withResolvers<Response>();
      const started = Promise.withResolvers<boolean>();
      vi.stubGlobal("fetch", () => {
        started.resolve(true);

        return pending.promise;
      });

      const poll = room.alarm();
      await started.promise;

      const settled = await room.recordDeployment({
        commitSHA: "abc",
        status,
        previewURL: "https://preview.example",
      });

      pending.resolve(Response.json([]));
      await poll;
      expect(room.info().latestRevision).toEqual(settled);
      expect(setAlarm).not.toHaveBeenCalled();
    },
  );

  it.each(["waiting", "building", "failed"] as const)(
    "does not let a stale %s observation overwrite a ready callback",
    async (status) => {
      const { context } = roomContext();
      const room = new TestRoom(context);
      room.seed("room-1");

      const ready = room.revision({
        workspaceRevision: 1,
        commitSHA: "abc",
        status: "ready",
        previewURL: "https://preview.example",
      });

      expect(await room.recordDeployment({ commitSHA: "abc", status })).toEqual(ready);
      expect(room.info().latestRevision).toEqual(ready);
    },
  );
});

describe("Cloudflare CLI Preview handoff", () => {
  const commitSHA = "abc";
  const branch = "relay/room-1--abc";
  const previewURL = "https://immutable-preview.example";
  const deploymentID = "native-deployment";
  const apiURL = `https://api.cloudflare.com/client/v4/accounts/test-account/workers/workers/test-worker/previews/${encodeURIComponent(branch)}/deployments?per_page=100`;

  function previewRoom() {
    const { context, database } = roomContext();

    const setAlarm = vi.spyOn(context.storage, "setAlarm");

    const room = new TestRoom(context, {
      ...simulationEnv,
      CLOUDFLARE_ACCOUNT_ID: "test-account",
      RELAY_PREVIEW_WORKER_NAME: "test-worker",
      RELAY_PREVIEW_API_TOKEN: "preview-read-token",
    });

    room.seed("room-1");
    room.revision({ workspaceRevision: 1, commitSHA, status: "waiting" });
    database.sql.exec(
      "UPDATE relay_room SET pull_request_head_sha = ?, pull_request_branch = ?, pull_request_repository = ?",
      commitSHA,
      branch,
      DEFAULT_REPOSITORY,
    );

    return { room, database, setAlarm };
  }

  function deployments() {
    return Response.json({
      success: true,
      result: [
        {
          id: "unrelated-deployment",
          annotations: { "workers/commit_sha": "different-sha" },
          urls: ["https://unrelated-preview.example"],
        },
        { id: deploymentID, annotations: { "workers/commit_sha": commitSHA }, urls: [previewURL] },
      ],
    });
  }

  it("waits for the exact SHA, then hands off the room and unsent draft to its immutable URL", async () => {
    const { room, setAlarm } = previewRoom();

    const readiness = vi
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(Response.json({ ready: true, commitSHA: "wrong", roomProtocol: 1 }))
      .mockResolvedValueOnce(Response.json({ ready: true, commitSHA, roomProtocol: 1 }));

    const fetcher = vi.fn((url: string | URL, _init?: RequestInit) =>
      url === apiURL ? Promise.resolve(deployments()) : readiness(),
    );

    vi.stubGlobal("fetch", fetcher);

    await room.alarm();
    expect(room.info().latestRevision).toMatchObject({ status: "waiting" });
    expect(setAlarm).toHaveBeenCalledTimes(1);
    await room.alarm();
    expect(room.info().latestRevision).toMatchObject({
      status: "ready",
      commitSHA,
      deploymentID,
      previewURL: `${previewURL}/`,
    });
    const apiRequest = [apiURL, "Bearer preview-read-token"];
    const readinessRequest = [`${previewURL}/__relay/ready`, null];

    expect(
      fetcher.mock.calls.map(([url, init]) => [
        String(url),
        new Headers(init?.headers).get("Authorization"),
      ]),
    ).toEqual([apiRequest, readinessRequest, apiRequest, readinessRequest]);

    const controlOrigin = "https://relay.example";
    const participant = { id: "alice", name: "Alice" };

    // A signed-out handoff request carries no session, so the room assigns the guest role.
    const ticket = await room.createHandoff({
      participant,
      currentOrigin: controlOrigin,
      controlOrigin,
      clientState: { draft: "unsent" },
    });

    const target = new URL(ticket.url);

    expect(target.origin).toBe(previewURL);
    await expect(
      room.redeemHandoff({
        token: target.hash.slice("#handoff=".length),
        targetOrigin: previewURL,
      }),
    ).resolves.toMatchObject({
      roomID: "room-1",
      participant: { ...participant, role: "contributor" },
      clientState: { draft: "unsent" },
    });
  });

  it("keeps early discovery fast and limits lookups through the 15-minute deadline", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const { room, setAlarm } = previewRoom();
    const fetcher = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
    vi.stubGlobal("fetch", fetcher);

    let next = start + 2_000;
    const deadline = start + 15 * 60_000;

    while (next < deadline) {
      vi.setSystemTime(next);
      setAlarm.mockClear();
      // oxlint-disable-next-line eslint/no-await-in-loop -- Each alarm determines the next wake-up.
      await room.alarm();
      expect(room.info().latestRevision?.status).toBe("waiting");
      expect(setAlarm).toHaveBeenCalledOnce();
      next = Number(setAlarm.mock.calls[0]?.[0]);
      expect(next).toBeGreaterThan(Date.now());
      const maxWait = Date.now() < start + 120_000 ? 5_000 : 15_000;
      expect(next - Date.now()).toBeLessThanOrEqual(maxWait);
    }

    expect(next).toBe(deadline);
    expect(fetcher.mock.calls.length).toBeLessThanOrEqual(80);
    vi.setSystemTime(deadline);
    setAlarm.mockClear();
    fetcher.mockClear();
    await room.alarm();
    expect(room.info().latestRevision).toMatchObject({
      status: "failed",
      failure: "Preview deployment was not ready within 15 minutes",
    });
    expect(fetcher).not.toHaveBeenCalled();
    expect(setAlarm).not.toHaveBeenCalled();
  });

  it.each([404, 503])("retries when the Preview API returns HTTP %s", async (status) => {
    const { room, setAlarm } = previewRoom();

    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(null, { status })));
    await room.alarm();
    expect(room.info().latestRevision).toMatchObject({ commitSHA, status: "waiting" });
    expect(setAlarm).toHaveBeenCalledTimes(1);
  });

  it("ignores a completed lookup for a revision superseded during discovery", async () => {
    const { room, database, setAlarm } = previewRoom();

    const pending = Promise.withResolvers<Response>();

    const fetcher = vi.fn((url: string) =>
      url === apiURL
        ? pending.promise
        : Promise.resolve(Response.json({ ready: true, commitSHA, roomProtocol: 1 })),
    );

    vi.stubGlobal("fetch", fetcher);

    const earlierPoll = room.alarm();

    expect(fetcher).toHaveBeenCalledOnce();

    const newer = room.revision({ workspaceRevision: 2, commitSHA: "new-head", status: "waiting" });

    database.sql.exec("UPDATE relay_room SET pull_request_head_sha = 'new-head'");
    pending.resolve(deployments());
    await earlierPoll;

    expect(room.info().latestRevision).toEqual(newer);
    expect(setAlarm).not.toHaveBeenCalled();
    await expect(room.recordDeployment({ commitSHA, status: "waiting" })).resolves.toMatchObject({
      status: "waiting",
      previewURL: undefined,
    });
  });
});

describe("concurrent publication", () => {
  const input = {
    accessToken: "synthetic",
    sub: "maintainer",
    login: "maintainer",
    workspaceRevision: 0,
  };

  it("shares one GitHub publication between concurrent requests and permits the next revision", async () => {
    const { context } = roomContext();
    let completion = Promise.withResolvers<PullRequestResult>();
    const publish = vi.fn(() => completion.promise);
    const room = new PublishingRoom(context, publish);

    const first = room.createPullRequest(input);
    const second = room.createPullRequest(input);
    expect(publish).toHaveBeenCalledTimes(1);
    completion.resolve(publication("one"));
    expect(await first).toEqual(publication("one"));
    expect(await second).toEqual(publication("one"));
    completion = Promise.withResolvers<PullRequestResult>();
    const next = room.createPullRequest(input);
    expect(publish).toHaveBeenCalledTimes(2);
    completion.resolve(publication("two"));
    expect(await next).toEqual(publication("two"));
  });
  it("releases a failed publication so a later attempt can retry", async () => {
    const { context } = roomContext();

    const publish = vi
      .fn()
      .mockRejectedValueOnce(new Error("GitHub unavailable"))
      .mockResolvedValue(publication("retry"));

    const room = new PublishingRoom(context, publish);

    await expect(room.createPullRequest(input)).rejects.toThrow("GitHub unavailable");
    await expect(room.createPullRequest(input)).resolves.toEqual(publication("retry"));
  });
});

function githubRoom() {
  const value = roomContext();
  const env = { ...simulationEnv, GITHUB_SESSION_SECRET: "local-test-key" };
  const room = new TestRoom(value.context, env);
  room.seed("room-1");
  room.revision({ workspaceRevision: 1, commitSHA: "abc", status: "waiting" });

  return { ...value, room, env };
}

async function withCredential(env: RoomEnv, database: ReturnType<typeof roomContext>["database"]) {
  const credential = await sealGitHubCredential({ accessToken: "synthetic", login: "maya" }, env);

  database.sql.exec(
    "UPDATE relay_room SET pull_request_head_sha = 'abc', github_credential = ?",
    credential,
  );
}

describe("preview alarm resilience", () => {
  it("rearms the poll when the GitHub deployment lookup fails", async () => {
    const { context, database, room, env } = githubRoom();
    await withCredential(env, database);
    const setAlarm = vi.spyOn(context.storage, "setAlarm");
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("GitHub offline")));

    await room.alarm();

    expect(setAlarm).toHaveBeenCalledOnce();
    expect(room.info().latestRevision).toMatchObject({ status: "waiting", commitSHA: "abc" });
  });

  it("rearms the poll when the deployment's readiness check fails", async () => {
    const { context, database, room, env } = githubRoom();
    await withCredential(env, database);
    const setAlarm = vi.spyOn(context.storage, "setAlarm");
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);

        if (url.includes("/deployments?sha=")) {
          return Promise.resolve(Response.json([{ id: 7, environment: "preview" }]));
        }

        if (url.includes("/deployments/7/statuses")) {
          return Promise.resolve(
            Response.json([{ state: "success", environment_url: "https://pink.example.test" }]),
          );
        }

        return Promise.resolve(new Response("unavailable", { status: 503 }));
      }),
    );

    await room.alarm();

    expect(setAlarm).toHaveBeenCalledOnce();
    expect(room.info().latestRevision).toMatchObject({ status: "waiting", commitSHA: "abc" });
  });
});

describe("local preview registration", () => {
  it("rejects a duplicate commit without marking unpublished edits as published", async () => {
    const { context } = roomContext();
    const room = new TestRoom(context);
    room.seed("room-1");
    const input = { commitSHA: "same-commit", previewURL: "https://preview.example" };

    await room.createLocalPreview(input);
    await expect(room.createLocalPreview(input)).rejects.toThrow("already registered");
    await expect(room.createLocalPreview({ previewURL: "http://preview.example" })).rejects.toThrow(
      "HTTPS",
    );

    expect(room.info()).toMatchObject({
      workspaceRevision: 1,
      publishedWorkspaceRevision: 1,
    });
  });
});

describe("brief review comments", () => {
  it("keeps the newest 100 comments once a room exceeds the review list limit", async () => {
    const { context, database } = roomContext();
    const room = new TestRoom(context);
    room.seed("room-1");

    const actor = JSON.stringify({
      id: "maya",
      name: "maya",
      role: "maintainer",
      color: "blue",
    });

    for (let index = 0; index < 101; index += 1) {
      database.sql.exec(
        "INSERT INTO relay_brief_review_comments (id, review_round, text, actor_json, created_at) VALUES (?, 1, ?, ?, ?)",
        `comment-${index}`,
        `note ${index}`,
        actor,
        index,
      );
    }

    const response = await room.fetch(new Request("https://room.test"));
    const snapshot = parseServerMessage(await response.text());

    expect(snapshot.type).toBe("snapshot");

    if (snapshot.type !== "snapshot") {
      return;
    }

    const comments = snapshot.brief.reviewComments;
    expect(comments).toHaveLength(100);
    expect(comments[0]?.text).toBe("note 1");
    expect(comments.at(-1)?.text).toBe("note 100");
  });
});

describe("pull request lifecycle", () => {
  it("updates the public PR state on reconnect and clears stale status when GitHub fails", async () => {
    const { context, database, pending } = roomContext();
    const room = new TestRoom(context);
    room.seed("room-1");
    database.sql.exec(
      "UPDATE relay_room SET repository='owner/repo', pull_request_number=42, pull_request_url='https://github.com/owner/repo/pull/42', pull_request_head_sha='head', published_workspace_revision=2",
    );

    const fetcher = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ state: "open", merged: false }))
      .mockResolvedValueOnce(Response.json({ state: "closed", merged: false }))
      .mockResolvedValueOnce(Response.json({ state: "closed", merged: true }))
      .mockRejectedValueOnce(new Error("offline"));

    vi.stubGlobal("fetch", fetcher);

    async function reconnect() {
      await room.fetch(new Request("https://room.test"));
      await Promise.all(pending);

      return room.info().pullRequestState;
    }

    expect(await reconnect()).toBe("open");
    expect(await reconnect()).toBe("closed");
    expect(await reconnect()).toBe("merged");
    expect(await reconnect()).toBeUndefined();
    expect(room.info().publishedWorkspaceRevision).toBe(2);
  });

  it("ignores a late status from a replaced pull request", async () => {
    const { context, database, pending } = roomContext();
    const room = new TestRoom(context);
    room.seed("room-1");
    database.sql.exec(
      "UPDATE relay_room SET repository='owner/repo', pull_request_number=42, pull_request_url='https://github.com/owner/repo/pull/42', pull_request_head_sha='head'",
    );
    const old = Promise.withResolvers<Response>();
    vi.stubGlobal(
      "fetch",
      vi
        .fn<typeof fetch>()
        .mockReturnValueOnce(old.promise)
        .mockResolvedValueOnce(Response.json({ state: "open", merged: false })),
    );
    await room.fetch(new Request("https://room.test"));
    database.sql.exec(
      "UPDATE relay_room SET pull_request_number=43, pull_request_url='https://github.com/owner/repo/pull/43', pull_request_head_sha='new'",
    );
    await room.fetch(new Request("https://room.test"));
    await pending.at(-1);
    old.resolve(Response.json({ state: "closed", merged: true }));
    await Promise.all(pending);
    expect(room.info().pullRequestState).toBe("open");
  });

  it("leaves GitHub untouched if Relay cannot save the publishing credential", async () => {
    const { context, database } = roomContext();
    const room = new TestRoom(context, { ...simulationEnv, RELAY_MAINTAINER_SUBS: "maintainer" });
    room.seed("room-1", "maintainer");
    room.changeWorkspace([{ path: "src/index.ts", content: "pink" }]);
    database.sql.exec(
      "INSERT INTO relay_workspace_files (path, content) VALUES ('src/index.ts', 'blue')",
    );
    database.sql.exec(
      "UPDATE relay_room SET repository = 'owner/repo', branch = 'main', commit_sha = ?, workspace_status = 'ready', workspace_revision = 1",
      BASE_COMMIT,
    );
    const github = fakeGitHub();
    vi.stubGlobal("fetch", github.fetcher);

    await expect(
      room.createPullRequest({
        accessToken: "synthetic",
        sub: "maintainer",
        login: "maintainer",
        workspaceRevision: 1,
      }),
    ).rejects.toThrow("GitHub session encryption is not configured");
    expect(github.requests.filter((request) => request.method !== "GET")).toEqual([]);
    expect(room.info().publishedWorkspaceRevision).toBe(0);
  });

  it("moves the room to a new pull request after its saved one was merged", async () => {
    const { context, database } = roomContext();

    const room = new TestRoom(context, {
      ...simulationEnv,
      RELAY_MAINTAINER_SUBS: "maintainer",
      GITHUB_SESSION_SECRET: "local-test-key",
    });

    room.seed("room-1", "maintainer");
    room.changeWorkspace([{ path: "src/index.ts", content: "pink" }]);

    database.sql.exec(
      "INSERT INTO relay_workspace_files (path, content) VALUES ('src/index.ts', 'blue')",
    );
    database.sql.exec(
      "UPDATE relay_room SET repository = 'owner/repo', branch = 'main', commit_sha = ?, workspace_status = 'ready', workspace_revision = 2, published_workspace_revision = 1, pull_request_url = 'https://github.com/owner/repo/pull/42', pull_request_number = 42, pull_request_branch = 'relay/existing', pull_request_repository = 'owner/repo', pull_request_head_sha = 'old-head'",
      BASE_COMMIT,
    );
    const github = fakeGitHub({ savedPullState: "closed" });
    vi.stubGlobal("fetch", github.fetcher);

    await expect(
      room.createPullRequest({
        accessToken: "synthetic",
        sub: "maintainer",
        login: "maintainer",
        workspaceRevision: 2,
      }),
    ).resolves.toMatchObject({ number: 43 });

    expect(room.info()).toMatchObject({
      pullRequestNumber: 43,
      pullRequestState: "open",
      pullRequestURL: "https://github.com/owner/repo/pull/43",
      pullRequestHeadSHA: "new-head",
      publishedWorkspaceRevision: 2,
    });

    const snapshot = parseServerMessage(
      await (await room.fetch(new Request("https://room.test"))).text(),
    );

    expect(
      snapshot.type === "snapshot" ? snapshot.events.at(-1)?.payload : undefined,
    ).toMatchObject({
      type: "pull_request",
      text: "@maintainer created pull request #43 because #42 is no longer open",
      url: "https://github.com/owner/repo/pull/43",
    });
  });
});
