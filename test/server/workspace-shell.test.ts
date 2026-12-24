import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RepositoryWorkspace } from "@/server/workspace";
import { WorkspaceShell } from "@/server/workspace-shell";
import { sqliteStorage } from "@test/server/fixtures/sqlite-storage";
import { importedWorkspace } from "@test/server/fixtures/workspace";

let database: ReturnType<typeof sqliteStorage>;

let workspace: RepositoryWorkspace;

let shell: WorkspaceShell;

beforeEach(() => {
  database = sqliteStorage();
  workspace = importedWorkspace(database, {
    "a.txt": "alpha\n",
    "b.txt": "beta\n",
    "src/c.txt": "gamma\n",
  });
  shell = new WorkspaceShell(workspace);
});

afterEach(() => {
  database.close();
});

describe("WorkspaceShell", () => {
  it.each([
    ["an edit", "sed -i s/alpha/next/ a.txt", [{ path: "a.txt", content: "next\n" }]],
    ["a deletion", "rm -r src", [{ path: "src/c.txt", content: null }]],
    [
      "a rename over another file",
      "mv a.txt b.txt",
      [
        { path: "a.txt", content: null },
        { path: "b.txt", content: "alpha\n" },
      ],
    ],
    [
      "a copy that keeps the source's time",
      "cp -p a.txt b.txt",
      [{ path: "b.txt", content: "alpha\n" }],
    ],
    [
      "a new executable file",
      "echo 'echo ok' > run && chmod +x run",
      [{ path: "run", content: "echo ok\n", executable: true }],
    ],
    ["nothing when only scratch files change", "cat a.txt > /tmp/copy", []],
    [
      "nothing when the original text is written back",
      "cat a.txt > /tmp/x; cat /tmp/x > a.txt",
      [],
    ],
  ])("saves %s", async (_label, command, changes) => {
    expect(await shell.exec(command)).toMatchObject({ exitCode: 0, stderr: "" });
    expect(workspace.changes()).toEqual(changes);
  });

  it("shows a command the files earlier commands left", async () => {
    await shell.exec("echo more >> a.txt; rm b.txt");

    expect(await shell.exec("cat a.txt; ls")).toMatchObject({
      stdout: "alpha\nmore\na.txt\nsrc\n",
    });
  });

  it("runs overlapping commands in order without losing either's edit", async () => {
    await Promise.all([
      shell.exec("sleep 0.05; echo first >> a.txt"),
      shell.exec("echo second >> a.txt"),
    ]);

    expect(workspace.readFile("a.txt")).toBe("alpha\nfirst\nsecond\n");
  });

  it("keeps an edit another tool made to a different file while a command ran", async () => {
    const running = shell.exec("sleep 0.05; echo shell > a.txt");
    workspace.writeFile("b.txt", "tool\n");
    await running;

    expect(workspace.changes()).toEqual([
      { path: "a.txt", content: "shell\n" },
      { path: "b.txt", content: "tool\n" },
    ]);
  });

  it("saves nothing from interrupted commands, including waiting ones, and then runs new ones", async () => {
    const running = shell.exec("echo partial > a.txt; sleep 5");
    const waiting = shell.exec("echo waiting > b.txt");
    const settled = Promise.allSettled([running, waiting]);
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
    shell.interrupt();

    expect((await settled).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(workspace.changes()).toEqual([]);
    expect(await shell.exec("cat a.txt")).toMatchObject({ stdout: "alpha\n" });
  });

  it("saves nothing from a command that ran out of time", async () => {
    await expect(shell.exec("echo partial > a.txt; sleep 5", { timeout: 50 })).rejects.toThrow(
      "did not finish within 0.05 seconds",
    );
    expect(workspace.changes()).toEqual([]);
  });

  it("saves nothing when just-bash notices the time limit before the room does", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });

    try {
      // Time passes inside the command, before any timer gets a turn to run.
      const slowFiles = new WorkspaceShell({
        files: () => workspace.files(),
        readFile: (path) => {
          vi.setSystemTime(Date.now() + 60_000);

          return workspace.readFile(path);
        },
        saveChanges: (changes) => workspace.saveChanges(changes),
      });

      await expect(slowFiles.exec("echo partial > new.txt; cat a.txt; echo done")).rejects.toThrow(
        "did not finish within 30 seconds",
      );
      expect(workspace.changes()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops an endless loop", async () => {
    expect((await shell.exec("while true; do :; done")).exitCode).not.toBe(0);
  });

  it.each([
    ["a symbolic link", "echo x > a.txt; ln -s a.txt link", "link is not a regular file"],
    ["binary content", String.raw`echo x > a.txt; printf '\0' > data`, "data is not a text file"],
    [
      "more than a pull request can hold",
      "echo x > a.txt; printf '%600000s' x > big",
      "Invalid changed",
    ],
  ])("saves none of a command's changes when they include %s", async (_label, command, error) => {
    await expect(shell.exec(command)).rejects.toThrow(error);
    expect(workspace.changes()).toEqual([]);
  });

  it("has no network, git or Node.js", async () => {
    const { stderr } = await shell.exec("curl https://example.com; git status; node -v");

    expect(stderr.match(/command not found/g)).toHaveLength(3);
  });

  it("discards what a query writes", async () => {
    await shell.query("echo x > a.txt");

    expect(workspace.changes()).toEqual([]);
  });
});
