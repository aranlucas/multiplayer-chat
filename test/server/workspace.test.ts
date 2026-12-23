/// <reference types="node" />
import { describe, expect, it, vi } from "vitest";
import { replaceExact } from "@/shared/exact-edit";
import { RailwayRoomSandbox } from "@/server/railway-sandbox";
import { sqliteStorage } from "@test/server/fixtures/sqlite-storage";
import { deferred } from "@test/server/fixtures/deferred";
import { RepositoryWorkspace, readTarTextFiles } from "@/server/workspace";

type WorkspaceContentRow = { content: string };

describe("replaceExact", () => {
  it("requires a unique match unless replaceAll is enabled", () => {
    expect(() => replaceExact("same same", "same", "next", false)).toThrow("multiple matches");
    expect(replaceExact("same same", "same", "next", true)).toBe("next next");
  });

  it("directs the agent to re-read after stale content", () => {
    expect(() => replaceExact("actual", "stale", "next", false)).toThrow("Re-read the file");
  });
});

describe("RepositoryWorkspace.ensureReady", () => {
  it("preserves edits made after a checkpoint when another tool opens the same checkout", async () => {
    const database = sqliteStorage();
    database.sql
      .exec(`CREATE TABLE relay_room (singleton INTEGER PRIMARY KEY, room_id TEXT, repository TEXT, branch TEXT, commit_sha TEXT, workspace_status TEXT, workspace_error TEXT, workspace_restore_pending INTEGER);
      INSERT INTO relay_room VALUES (1, 'room-1', 'owner/repo', 'main', 'abc123', 'ready', NULL, 0);`);
    const sandbox = new RailwayRoomSandbox(database, {});
    vi.spyOn(sandbox, "configured", "get").mockReturnValue(true);

    const exec = vi.spyOn(sandbox, "exec").mockImplementation((command) =>
      Promise.resolve({
        success: true,
        exitCode: 0,
        timedOut: false,
        truncated: false,
        stderr: "",
        stdout: command.includes("get-url") ? "https://github.com/owner/repo.git" : "abc123",
      }),
    );

    let content = "newer edit";

    const write = vi.spyOn(sandbox, "writeFile").mockImplementation((_, value) => {
      content = value;

      return Promise.resolve();
    });

    const workspace = new RepositoryWorkspace(database, {}, sandbox);

    try {
      workspace.syncNativeAgentChanges([{ path: "a.txt", content: "old checkpoint" }]);
      await workspace.ensureReady();
      expect(content).toBe("newer edit");
      exec.mockRejectedValueOnce(new Error("offline"));
      await expect(workspace.ensureReady()).rejects.toThrow("offline");
      await workspace.ensureReady();
      expect(content).toBe("newer edit");

      database.sql.exec("UPDATE relay_room SET workspace_restore_pending = 1");
      write.mockRejectedValueOnce(new Error("restore failed"));
      await expect(workspace.ensureReady()).rejects.toThrow("restore failed");
      await workspace.ensureReady();
      expect(content).toBe("old checkpoint");
    } finally {
      database.close();
    }
  });

  it("does not replace the repository when a Railway probe fails", async () => {
    const transportError = new Error("Railway GraphQL request failed with HTTP 503");

    const database = sqliteStorage();
    database.sql
      .exec(`CREATE TABLE relay_room (singleton INTEGER PRIMARY KEY, room_id TEXT, repository TEXT, branch TEXT, commit_sha TEXT, workspace_status TEXT, workspace_error TEXT);
      INSERT INTO relay_room VALUES (1, 'room-1', 'aranlucas/multiplayer-chat', 'main', 'abc123', 'ready', NULL);`);
    const storage = { sql: database.sql };
    const sandbox = new RailwayRoomSandbox(storage, {});
    vi.spyOn(sandbox, "configured", "get").mockReturnValue(true);
    const exec = vi.spyOn(sandbox, "exec").mockRejectedValue(transportError);
    const workspace = new RepositoryWorkspace(storage, {}, sandbox);

    await expect(workspace.ensureReady()).rejects.toBe(transportError);

    expect(exec).toHaveBeenCalledOnce();
    expect(exec).not.toHaveBeenCalledWith(expect.stringContaining("rm -rf"), expect.anything());
    database.close();
  });
});

// Exercise checkpoint and migration SQL against a real SQLite database.
describe("published workspace association", () => {
  it("retains the same PR through changed, repeated, and reverted checkpoints", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(":memory:");
    database.exec(`CREATE TABLE relay_room (singleton INTEGER PRIMARY KEY, pull_request_url TEXT, pull_request_branch TEXT, pull_request_number INTEGER, pull_request_head_sha TEXT);
      INSERT INTO relay_room VALUES (1, 'https://github.com/owner/repo/pull/30', 'relay/feature', 30, 'published');`);

    const { sql } = sqliteStorage(database);

    const workspace = new RepositoryWorkspace({ sql }, {});

    try {
      for (const changes of [
        [{ path: "feature.ts", content: "first" }],
        [{ path: "feature.ts", content: "second" }],
        [{ path: "feature.ts", content: "second" }],
        [],
      ]) {
        workspace.syncNativeAgentChanges(changes);
        expect(
          database
            .prepare(
              "SELECT pull_request_url AS url, pull_request_branch AS branch FROM relay_room",
            )
            .get(),
        ).toEqual({ url: "https://github.com/owner/repo/pull/30", branch: "relay/feature" });
      }

      database.exec(
        "ALTER TABLE relay_room ADD COLUMN workspace_revision INTEGER NOT NULL DEFAULT 1",
      );
      vi.spyOn(workspace, "ensureReady").mockResolvedValue({
        repository: "owner/repo",
        branch: "main",
        commitSHA: "base",
        directory: "/workspace/repository",
      });
      workspace.syncNativeAgentChanges([{ path: "feature.ts", content: "published snapshot" }]);
      const snapshot = await workspace.pullRequestWorkspace();
      database.exec("UPDATE relay_room SET workspace_revision = 2");
      workspace.syncNativeAgentChanges([{ path: "feature.ts", content: "newer edit" }]);
      expect(snapshot.workspaceRevision).toBe(1);
      expect(snapshot.changes).toEqual([{ path: "feature.ts", content: "published snapshot" }]);
      expect((await workspace.pullRequestWorkspace()).workspaceRevision).toBe(2);
    } finally {
      database.close();
    }
  });

  it("restores missing PR fields from the exact published commit, without replacing intact fields", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { restorePullRequestAssociation } = await import("@/server/room-schema");
    const database = new DatabaseSync(":memory:");
    database.exec(`CREATE TABLE relay_room (singleton INTEGER PRIMARY KEY, pull_request_url TEXT, pull_request_branch TEXT, pull_request_number INTEGER, pull_request_head_sha TEXT);
      CREATE TABLE relay_events (seq INTEGER PRIMARY KEY, kind TEXT, payload_json TEXT);
      INSERT INTO relay_room VALUES (1, NULL, NULL, 30, 'published');`);
    const insert = database.prepare("INSERT INTO relay_events VALUES (?, 'system', ?)");
    insert.run(
      1,
      JSON.stringify({
        type: "pull_request",
        commitSHA: "published",
        url: "https://github.com/owner/repo/pull/30",
        branch: "relay/feature",
      }),
    );
    insert.run(
      2,
      JSON.stringify({ type: "pull_request", commitSHA: "other", url: "wrong", branch: "wrong" }),
    );

    const { sql } = sqliteStorage(database);

    try {
      restorePullRequestAssociation(sql);
      expect(
        database
          .prepare("SELECT pull_request_url AS url, pull_request_branch AS branch FROM relay_room")
          .get(),
      ).toEqual({ url: "https://github.com/owner/repo/pull/30", branch: "relay/feature" });
      database.exec(
        "UPDATE relay_room SET pull_request_url = 'intact', pull_request_branch = NULL",
      );
      restorePullRequestAssociation(sql);
      expect(
        database
          .prepare("SELECT pull_request_url AS url, pull_request_branch AS branch FROM relay_room")
          .get(),
      ).toEqual({ url: "intact", branch: "relay/feature" });
    } finally {
      database.close();
    }
  });
});

describe("RepositoryWorkspace checkpoint ownership", () => {
  it("keeps the executable bit of an untracked sandbox file in the publication snapshot", async () => {
    const database = sqliteStorage();

    try {
      database.sql.exec(
        "CREATE TABLE relay_room (singleton INTEGER PRIMARY KEY, commit_sha TEXT, workspace_revision INTEGER); INSERT INTO relay_room VALUES(1,'base',1)",
      );
      const sandbox = new RailwayRoomSandbox(database, {});
      vi.spyOn(sandbox, "configured", "get").mockReturnValue(true);
      vi.spyOn(sandbox, "exec").mockImplementation((command) =>
        Promise.resolve({
          success: true,
          exitCode: 0,
          stderr: "",
          truncated: false,
          timedOut: false,
          stdout: command.startsWith("git ls-files")
            ? "run\0"
            : command.includes("test -x")
              ? "executable"
              : "",
        }),
      );
      vi.spyOn(sandbox, "readFile").mockResolvedValue("echo ok");
      const workspace = new RepositoryWorkspace(database, {}, sandbox);
      await workspace.syncSandboxChanges();
      vi.spyOn(workspace, "ensureReady").mockResolvedValue({
        repository: "owner/repo",
        branch: "main",
        commitSHA: "base",
        directory: "/workspace",
      });
      expect((await workspace.pullRequestWorkspace()).changes).toEqual([
        { path: "run", content: "echo ok", executable: true },
      ]);
    } finally {
      database.close();
    }
  });

  it("does not overwrite newer edits if ownership changes during a sandbox read", async () => {
    const database = sqliteStorage();
    database.sql
      .exec(`CREATE TABLE relay_room (singleton INTEGER PRIMARY KEY, room_id TEXT, repository TEXT, branch TEXT, commit_sha TEXT, workspace_status TEXT);
      INSERT INTO relay_room VALUES (1, 'room-1', 'owner/repo', 'main', 'base', 'ready');`);
    const storage = { sql: database.sql };
    const sandbox = new RailwayRoomSandbox(storage, {});
    vi.spyOn(sandbox, "configured", "get").mockReturnValue(true);
    vi.spyOn(sandbox, "exec").mockImplementation((command) =>
      Promise.resolve({
        success: true,
        exitCode: 0,
        stderr: "",
        truncated: false,
        timedOut: false,
        stdout: command.startsWith("git diff") ? "M\0feature.ts\0" : "",
      }),
    );
    const file = deferred<string>();
    const reading = deferred<void>();
    vi.spyOn(sandbox, "readFile").mockImplementation(() => {
      reading.resolve();

      return file.promise;
    });
    const workspace = new RepositoryWorkspace(storage, {}, sandbox);
    let current = true;

    try {
      const checkpoint = workspace.syncSandboxChanges(() => current);
      await reading.promise;
      current = false;
      workspace.syncNativeAgentChanges([{ path: "feature.ts", content: "newer edits" }]);
      file.resolve("stale edits");
      expect(await checkpoint).toEqual([{ path: "feature.ts", content: "stale edits" }]);
      expect(
        database.sql.exec<WorkspaceContentRow>("SELECT content FROM relay_workspace_changes").one()
          .content,
      ).toBe("newer edits");
    } finally {
      database.close();
    }
  });
});

function tarEntry(name: string, content: string, type = "0") {
  const encoder = new TextEncoder();
  const data = encoder.encode(content);
  const entry = new Uint8Array(512 + Math.ceil(data.length / 512) * 512);
  entry.set(encoder.encode(name));
  entry.set(encoder.encode(data.length.toString(8).padStart(11, "0")), 124);
  entry.set(encoder.encode(type), 156);
  entry.set(data, 512);

  return entry;
}

describe("GitHub archive workspace", () => {
  it.each([
    { maxFiles: 1, maxBytes: 50, maxFileBytes: 50 },
    { maxFiles: 5, maxBytes: 5, maxFileBytes: 50 },
    { maxFiles: 5, maxBytes: 50, maxFileBytes: 3 },
  ])(
    "persists a ready but partial workspace after exceeding $maxFiles files, $maxBytes bytes or $maxFileBytes per file",
    async (limits) => {
      const database = sqliteStorage();

      try {
        database.sql.exec(
          "CREATE TABLE relay_room(singleton INTEGER PRIMARY KEY,repository TEXT,branch TEXT,commit_sha TEXT,workspace_status TEXT,workspace_error TEXT); INSERT INTO relay_room VALUES(1,'owner/repo','main','base','cloning',NULL)",
        );
        const archive = new Blob([tarEntry("root/a", "é"), tarEntry("root/b", "next")]);
        vi.stubGlobal(
          "fetch",
          vi
            .fn()
            .mockResolvedValue(
              new Response(archive.stream().pipeThrough(new CompressionStream("gzip"))),
            ),
        );
        const workspace = new RepositoryWorkspace(database, {}, undefined, limits);
        expect(await workspace.search("next")).toContain("partial workspace");
        expect(await workspace.search("é")).toContain("./a:1:1:é");

        const row = database.sql
          .exec("SELECT workspace_status,workspace_error FROM relay_room")
          .one();

        expect(row.workspace_status).toBe("ready");
        expect(row.workspace_error).toContain("partial workspace");
        expect(fetch).toHaveBeenCalledOnce();
      } finally {
        vi.unstubAllGlobals();
        database.close();
      }
    },
  );

  it("uses a byte-counted pax path only for the following entry at the exact limits", async () => {
    const name = "é".repeat(60);

    const archive = new Blob([
      tarEntry("header", `135 path=root/${name}\n`, "x"),
      tarEntry("root/short", "é"),
      tarEntry("root/b", "b"),
    ]);

    expect(
      readTarTextFiles(new Uint8Array(await archive.arrayBuffer()), {
        maxFiles: 2,
        maxBytes: 3,
        maxFileBytes: 2,
      }),
    ).toEqual({
      files: [
        { path: name, content: "é" },
        { path: "b", content: "b" },
      ],
      truncated: false,
    });
  });
});
