/// <reference types="node" />
import { describe, expect, it, vi } from "vitest";
import { replaceExact } from "@/shared/exact-edit";
import { importedWorkspace } from "@test/server/fixtures/workspace";
import { sqliteStorage } from "@test/server/fixtures/sqlite-storage";
import { RepositoryWorkspace, readTarTextFiles } from "@/server/workspace";

describe("replaceExact", () => {
  it("requires a unique match unless replaceAll is enabled", () => {
    expect(() => replaceExact("same same", "same", "next", false)).toThrow("multiple matches");
    expect(replaceExact("same same", "same", "next", true)).toBe("next next");
  });

  it("directs the agent to re-read after stale content", () => {
    expect(() => replaceExact("actual", "stale", "next", false)).toThrow("Re-read the file");
  });

  it("inserts newString literally instead of interpreting dollar-pattern replacements", () => {
    const newString = "const price = $$; /* $& ${x} $` $' */\n  next;";
    const expected = `a${newString}b`;

    expect(replaceExact("aXb", "X", newString, false)).toBe(expected);
    expect(replaceExact("aXbXc", "X", newString, true)).toBe(`a${newString}b${newString}c`);
  });
});

// Exercise checkpoint and migration SQL against a real SQLite database.
describe("published workspace association", () => {
  it("retains the same PR through changed, repeated, and reverted checkpoints", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const database = new DatabaseSync(":memory:");
    database.exec(`CREATE TABLE relay_room (singleton INTEGER PRIMARY KEY, pull_request_url TEXT, pull_request_branch TEXT, pull_request_number INTEGER, pull_request_head_sha TEXT, workspace_revision INTEGER NOT NULL);
      INSERT INTO relay_room VALUES (1, 'https://github.com/owner/repo/pull/30', 'relay/feature', 30, 'published', 0);`);

    const { sql } = sqliteStorage(database);

    const workspace = new RepositoryWorkspace({ sql });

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

      vi.spyOn(workspace, "ensureReady").mockResolvedValue({
        repository: "owner/repo",
        branch: "main",
        commitSHA: "base",
      });
      workspace.syncNativeAgentChanges([{ path: "feature.ts", content: "published snapshot" }]);
      const snapshot = await workspace.pullRequestWorkspace();
      workspace.syncNativeAgentChanges([{ path: "feature.ts", content: "newer edit" }]);
      expect(snapshot.workspaceRevision).toBe(4);
      expect(snapshot.changes).toEqual([{ path: "feature.ts", content: "published snapshot" }]);
      expect((await workspace.pullRequestWorkspace()).workspaceRevision).toBe(5);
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

function tarEntry(name: string, content: string | Uint8Array, type = "0") {
  const encoder = new TextEncoder();
  const data = content instanceof Uint8Array ? content : encoder.encode(content);
  const entry = new Uint8Array(512 + Math.ceil(data.length / 512) * 512);
  entry.set(encoder.encode(name));
  entry.set(encoder.encode(data.length.toString(8).padStart(11, "0")), 124);
  entry.set(encoder.encode(type), 156);
  entry.set(data, 512);

  return entry;
}

type ExecutableRow = { executable: number };

describe("saved workspace changes", () => {
  it("keeps a chmod-only change so publication can restore the executable bit", () => {
    const database = sqliteStorage();
    const workspace = importedWorkspace(database, { "run.sh": "echo ok" });

    try {
      workspace.syncNativeAgentChanges([{ path: "run.sh", content: "echo ok", executable: true }]);
      expect(
        database.sql
          .exec<ExecutableRow>(
            "SELECT executable FROM relay_workspace_changes WHERE path = 'run.sh'",
          )
          .one().executable,
      ).toBe(1);
    } finally {
      database.close();
    }
  });
});

describe("GitHub archive workspace", () => {
  it("keeps a leading BOM and excludes files whose bytes are not plain UTF-8", () => {
    const entries = [
      tarEntry("root/bom.txt", new Uint8Array([0xef, 0xbb, 0xbf, 0x61])),
      tarEntry("root/latin1.txt", new Uint8Array([0x61, 0xe9, 0x0a])),
      tarEntry("root/ok.txt", "fine"),
    ];

    const archive = new Uint8Array(entries.reduce((total, entry) => total + entry.length, 0));
    let offset = 0;

    for (const entry of entries) {
      archive.set(entry, offset);
      offset += entry.length;
    }

    expect(readTarTextFiles(archive)).toEqual({
      files: [
        { path: "bom.txt", content: "\uFEFFa" },
        { path: "ok.txt", content: "fine" },
      ],
      truncated: true,
    });
  });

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
        const workspace = new RepositoryWorkspace(database, limits);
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

  it("opens a room that worked in a Railway sandbox and keeps its saved edits", async () => {
    const database = sqliteStorage();

    try {
      // As Relay left them: ready at a pinned commit, edits saved without originals, no imported files.
      database.sql.exec(
        `CREATE TABLE relay_room(singleton INTEGER PRIMARY KEY,repository TEXT,branch TEXT,commit_sha TEXT,workspace_status TEXT,workspace_error TEXT,railway_sandbox_id TEXT,workspace_restore_pending INTEGER,workspace_revision INTEGER);
        CREATE TABLE relay_workspace_changes(path TEXT PRIMARY KEY,original TEXT NOT NULL,content TEXT NOT NULL,executable INTEGER NOT NULL DEFAULT 0,deleted INTEGER NOT NULL DEFAULT 0);
        INSERT INTO relay_room VALUES(1,'owner/repo','main','pinned','ready',NULL,'gone-sandbox',1,3);
        INSERT INTO relay_workspace_changes VALUES('a','','edited',0,0),('b','','',0,1)`,
      );

      const archive = new Blob([
        tarEntry("root/a", "one"),
        tarEntry("root/b", "two"),
        tarEntry("root/c", "three"),
      ]);

      const fetchArchive = vi
        .fn<typeof fetch>()
        .mockResolvedValue(
          new Response(archive.stream().pipeThrough(new CompressionStream("gzip"))),
        );

      vi.stubGlobal("fetch", fetchArchive);
      const workspace = new RepositoryWorkspace(database);
      const published = await workspace.pullRequestWorkspace();

      expect(fetchArchive.mock.calls.map(([url]) => url)).toEqual([
        "https://codeload.github.com/owner/repo/tar.gz/pinned",
      ]);
      expect(published).toMatchObject({ commitSHA: "pinned", workspaceRevision: 3 });
      expect(published.changes).toEqual([
        { path: "a", content: "edited" },
        { path: "b", content: null },
      ]);
      expect(workspace.files().map((file) => [file.path, workspace.readFile(file.path)])).toEqual([
        ["a", "edited"],
        ["c", "three"],
      ]);
    } finally {
      vi.unstubAllGlobals();
      database.close();
    }
  });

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
