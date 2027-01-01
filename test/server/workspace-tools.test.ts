import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepositoryWorkspace } from "@/server/workspace";
import { WorkspaceShell } from "@/server/workspace-shell";
import { workspaceToolDefinitions } from "@/server/workspace-tools";
import type { JsonRecord } from "@/shared/json-value";
import { sqliteStorage } from "@test/server/fixtures/sqlite-storage";
import { importedWorkspace } from "@test/server/fixtures/workspace";

let database: ReturnType<typeof sqliteStorage>;

let workspace: RepositoryWorkspace;

beforeEach(() => {
  database = sqliteStorage();
  workspace = importedWorkspace(database, {
    "README.md": "# Relay\n",
    "src/app.ts": "const Room = 1;\nconst room = 2;\n",
    "src/ui/button.tsx": "export {};\n",
  });
  vi.spyOn(workspace, "ensureReady").mockResolvedValue({
    repository: "owner/repo",
    branch: "main",
    commitSHA: "base",
  });
});

afterEach(() => {
  database.close();
});

async function call(name: string, input: JsonRecord) {
  const tool = workspaceToolDefinitions({ shell: new WorkspaceShell(workspace), workspace }).find(
    (candidate) => candidate.name === name,
  );

  if (!tool) {
    throw new Error(`${name} tool was not registered`);
  }

  return (await tool.execute(input, { progress: async () => {} })).content;
}

describe("workspace tools", () => {
  it("lets every tool see an edit at once", async () => {
    await call("edit", { path: "src/app.ts", oldString: "Room = 1", newString: "Lobby = 1" });

    expect(await call("read", { path: "src/app.ts" })).toContain("1: const Lobby = 1;");
    expect(await call("grep", { pattern: "Lobby" })).toBe("./src/app.ts:1:7:const Lobby = 1;");
    expect(await call("shell", { command: "head -1 src/app.ts" })).toContain("const Lobby = 1;");
    expect(workspace.changes()).toEqual([
      { path: "src/app.ts", content: "const Lobby = 1;\nconst room = 2;\n" },
    ]);
  });

  it("keeps a script executable when its text is edited", async () => {
    await call("shell", { command: "echo one > run && chmod +x run" });
    await call("write", { path: "run", content: "two\n" });

    expect(workspace.changes()).toEqual([{ path: "run", content: "two\n", executable: true }]);
  });

  it("matches case and passes patterns to the search unchanged", async () => {
    expect(await call("grep", { pattern: "room" })).toBe("./src/app.ts:2:7:const room = 2;");
    expect(await call("grep", { pattern: "$(rm -rf .)'\"" })).toBe("No matches found.");
    expect(workspace.changes()).toEqual([]);
  });

  it("reports an invalid search pattern instead of claiming there are no matches", async () => {
    await expect(call("grep", { pattern: "(" })).rejects.toThrow("rg: ");
  });

  it("finds files by glob and lists directories", async () => {
    expect(await call("glob", { pattern: "**/*.tsx" })).toBe("src/ui/button.tsx");
    expect(await call("glob", { pattern: "*.go" })).toBe("No files found.");
    expect(await call("read", { path: "." })).toBe("d src\nf README.md");
    expect(await call("read", { path: "src" })).toBe("d ui\nf app.ts");
    await expect(call("read", { path: "missing" })).rejects.toThrow("No such file or directory");
  });

  it("rejects paths outside the repository", async () => {
    await expect(call("write", { path: "../outside", content: "x" })).rejects.toThrow(
      "Tool paths must stay inside",
    );
  });

  it.each([
    [".", "is a directory"],
    ["src", "is a directory"],
    ["README.md/notes.md", "README.md is a file"],
  ])(
    "refuses to write a file at %s, which would break every later command",
    async (path, reason) => {
      await expect(call("write", { path, content: "x" })).rejects.toThrow(reason);

      expect(workspace.changes()).toEqual([]);
      expect(await call("shell", { command: "cat src/app.ts" })).toContain("const Room = 1;");
    },
  );

  it("writes a file where a directory was removed", async () => {
    await call("shell", { command: "rm -r src" });
    await call("write", { path: "src", content: "x" });

    expect(await call("shell", { command: "cat src" })).toContain("x");
  });

  it("refuses an oversized file and keeps earlier edits", async () => {
    await call("write", { path: "notes.md", content: "kept" });
    await expect(call("write", { path: "big.txt", content: "x".repeat(500_001) })).rejects.toThrow(
      "Invalid changed file content",
    );

    expect(workspace.changes()).toEqual([{ path: "notes.md", content: "kept" }]);
  });
});
