import { WORKSPACE_DIRECTORY } from "./workspace-path";
import type { RoomStorage } from "./storage";
import {
  MAX_WORKSPACE_CHANGE_BYTES,
  MAX_WORKSPACE_FILE_BYTES,
  parseGitChangePaths,
  parseWorkspaceChanges,
  type WorkspaceChange,
} from "../shared/workspace-change";
import { RailwayRoomSandbox, type RailwaySandboxEnv } from "./railway-sandbox";

type WorkspaceDiffRow = {
  path: string;
  original: string;
  content: string;
  deleted: number;
};

type PublishedWorkspaceSnapshot = PullRequestWorkspace & { workspaceRevision: number };

type WorkspaceRevisionRow = { workspace_revision: number };

type SqlColumnRow = { name: string };

type SqlCountRow = { count: number };

type WorkspaceChangeRow = { path: string; content: string; executable: number; deleted: number };

type WorkspaceFile = { path: string; content: string };

type WorkspaceContentRow = { content: string };

type WorkspaceOriginalRow = { original: string };

type CommandFailure = { stdout: string; stderr: string; exitCode: number | null };

type WorkspaceEnv = RailwaySandboxEnv;

interface WorkspaceRow {
  [key: string]: string | number | null;
  workspace_restore_pending: number;
  room_id: string;
  repository: string;
  branch: string;
  commit_sha: string | null;
  workspace_status: string;
}

export interface WorkspaceInfo {
  repository: string;
  branch: string;
  commitSHA: string;
  directory: string;
}

interface PullRequestWorkspace extends WorkspaceInfo {
  changes: WorkspaceChange[];
}

const archiveLimits = {
  maxFiles: 5000,
  maxBytes: 20_000_000,
  maxFileBytes: MAX_WORKSPACE_FILE_BYTES,
};

const partialNotice =
  "Search covers a partial workspace. Some files exceeded the repository import limits.";

const MAX_TOOL_OUTPUT = 60_000;

export class RepositoryWorkspace {
  private preparing?: Promise<WorkspaceInfo>;
  private readonly sandbox: RailwayRoomSandbox;

  constructor(
    private readonly storage: RoomStorage,
    env: WorkspaceEnv,
    sandbox?: RailwayRoomSandbox,
    private readonly limits = archiveLimits,
  ) {
    this.sandbox = sandbox ?? new RailwayRoomSandbox(storage, env);
  }

  get isPreparing() {
    return this.preparing !== undefined;
  }

  async ensureReady(): Promise<WorkspaceInfo> {
    this.preparing ??= this.prepare().finally(() => {
      this.preparing = undefined;
    });

    const ready = await this.preparing;

    return ready;
  }

  async configure(repository: string, branch: string): Promise<WorkspaceInfo> {
    const normalizedRepository = validateRepository(repository);
    const normalizedBranch = validateBranch(branch);
    this.storage.sql.exec(
      "UPDATE relay_room SET repository = ?, branch = ?, commit_sha = NULL, workspace_status = 'cloning', workspace_error = NULL, opencode_session_id = NULL, opencode_event_cursor = NULL, workspace_revision = 0, published_workspace_revision = 0, pull_request_url = NULL, pull_request_number = NULL, pull_request_branch = NULL, pull_request_repository = NULL, pull_request_head_sha = NULL, github_credential = NULL WHERE singleton = 1",
      normalizedRepository,
      normalizedBranch,
    );

    if (this.sandbox.configured) {
      await this.sandbox.exec(`rm -rf ${WORKSPACE_DIRECTORY}`, {
        timeout: 30_000,
      });
    }

    this.ensureRemoteSchema();
    this.storage.sql.exec("DELETE FROM relay_workspace_files");
    this.storage.sql.exec("DELETE FROM relay_workspace_changes");
    this.storage.sql.exec("DELETE FROM relay_handoffs");
    this.storage.sql.exec("DELETE FROM relay_revisions");

    return this.ensureReady();
  }

  async search(query: string): Promise<string> {
    const value = query.trim();

    if (!value || value.length > 300 || value.includes("\0")) {
      throw new Error("Search query must be 1-300 characters");
    }

    await this.ensureReady();

    if (!this.sandbox.configured) {
      const results = this.searchRemote(value);

      return this.room().workspace_error === partialNotice
        ? `${partialNotice}\n${results}`
        : results;
    }

    const result = await this.sandbox.exec(
      `rg --line-number --column --color never --hidden --glob '!.git' --glob '!node_modules' --glob '!dist' --max-count 50 -- ${shellQuote(value)} .`,
      { cwd: WORKSPACE_DIRECTORY, timeout: 30_000 },
    );

    if (result.exitCode !== 0 && result.exitCode !== 1) {
      throw new Error(compactFailure("Repository search failed", result));
    }

    return truncate(result.stdout || "No matches found.");
  }

  async diff(): Promise<string> {
    await this.ensureReady();

    if (!this.sandbox.configured) {
      this.ensureRemoteSchema();

      const changes = this.storage.sql
        .exec<WorkspaceDiffRow>(
          "SELECT path, original, content, deleted FROM relay_workspace_changes ORDER BY path",
        )
        .toArray();

      if (!changes.length) {
        return "Working tree is clean.";
      }

      return truncate(
        changes
          .map((change) => {
            if (change.deleted) {
              return ` D ${change.path}`;
            }

            const before = change.original.split("\n").length;
            const after = change.content.split("\n").length;

            return ` M ${change.path} (${before} → ${after} lines)`;
          })
          .join("\n"),
      );
    }

    const result = await this.sandbox.exec("git diff --stat && git diff --no-ext-diff --", {
      cwd: WORKSPACE_DIRECTORY,
      timeout: 30_000,
    });

    if (!result.success) {
      throw new Error(compactFailure("Unable to read the workspace diff", result));
    }

    return truncate(result.stdout || "Working tree is clean.");
  }

  async pullRequestWorkspace(): Promise<PublishedWorkspaceSnapshot> {
    const workspace = await this.ensureReady();
    const changes = this.workspaceChanges();

    if (!changes.length) {
      throw new Error("There are no shared workspace changes to put in a pull request");
    }

    const { workspace_revision: workspaceRevision } = this.storage.sql
      .exec<WorkspaceRevisionRow>("SELECT workspace_revision FROM relay_room WHERE singleton = 1")
      .one();

    return { ...workspace, changes, workspaceRevision };
  }

  async nativeAgentWorkspace(): Promise<PullRequestWorkspace> {
    const workspace = await this.ensureReady();

    return { ...workspace, changes: this.workspaceChanges() };
  }

  syncNativeAgentChanges(changes: WorkspaceChange[]) {
    this.replaceWorkspaceChanges(changes);
  }

  async syncSandboxChanges(isCurrent: () => boolean = () => true): Promise<WorkspaceChange[]> {
    if (!this.sandbox.configured) {
      return this.workspaceChanges();
    }

    const changes = await this.sandboxChanges();

    if (isCurrent()) {
      this.replaceWorkspaceChanges(changes);
    }

    return changes;
  }

  private async prepare(): Promise<WorkspaceInfo> {
    const row = this.room();
    const repository = validateRepository(row.repository);
    const branch = validateBranch(row.branch);
    this.storage.sql.exec(
      "UPDATE relay_room SET workspace_status = 'cloning', workspace_error = NULL WHERE singleton = 1",
    );

    try {
      if (!this.sandbox.configured) {
        return await this.prepareRemote(
          repository,
          branch,
          row.commit_sha,
          row.workspace_error === partialNotice,
        );
      }

      const current = await this.sandbox.exec(
        `git -C ${shellQuote(WORKSPACE_DIRECTORY)} rev-parse HEAD`,
        { timeout: 10_000, retryOnInterrupted: true },
      );

      const remote = current.success
        ? await this.sandbox.exec(
            `git -C ${shellQuote(WORKSPACE_DIRECTORY)} remote get-url origin`,
            { timeout: 10_000, retryOnInterrupted: true },
          )
        : undefined;

      const expectedRemote = `https://github.com/${repository}.git`;

      const needsClone =
        !current.success ||
        remote?.stdout.trim().replace(/\.git$/, "") !== expectedRemote.replace(/\.git$/, "");

      if (needsClone) {
        await this.sandbox.exec(`rm -rf ${WORKSPACE_DIRECTORY}`, {
          timeout: 30_000,
        });

        this.storage.sql.exec(
          "UPDATE relay_room SET workspace_restore_pending = 1 WHERE singleton = 1",
        );

        const clone = await this.sandbox.exec(
          `git clone --depth 1 --branch ${shellQuote(branch)} -- ${shellQuote(expectedRemote)} ${shellQuote(WORKSPACE_DIRECTORY)}`,
          { timeout: 120_000 },
        );

        if (!clone.success) {
          throw new Error(compactFailure("Unable to clone the repository", clone));
        }
      } else if (row.commit_sha && current.stdout.trim() !== row.commit_sha) {
        const checkout = await this.sandbox.exec(
          `git checkout --detach ${shellQuote(row.commit_sha)}`,
          {
            cwd: WORKSPACE_DIRECTORY,
            timeout: 30_000,
          },
        );

        if (!checkout.success) {
          throw new Error(compactFailure("Unable to restore the pinned commit", checkout));
        }
      }

      const resolved = await this.sandbox.exec("git rev-parse HEAD", {
        cwd: WORKSPACE_DIRECTORY,
        timeout: 10_000,
      });

      if (!resolved.success) {
        throw new Error(compactFailure("Unable to resolve the repository commit", resolved));
      }

      const commitSHA = resolved.stdout.trim();

      // An existing checkout can have edits newer than the last tool checkpoint.
      if (this.room().workspace_restore_pending || !row.commit_sha) {
        await this.applyStoredChanges();
      }

      this.storage.sql.exec(
        "UPDATE relay_room SET commit_sha = ?, workspace_status = 'ready', workspace_error = NULL, workspace_restore_pending = 0 WHERE singleton = 1",
        commitSHA,
      );

      return { repository, branch, commitSHA, directory: WORKSPACE_DIRECTORY };
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Repository workspace failed to initialize";

      this.storage.sql.exec(
        "UPDATE relay_room SET workspace_status = 'error', workspace_error = ? WHERE singleton = 1",
        message.slice(0, 2_000),
      );
      throw error;
    }
  }

  private room(): WorkspaceRow {
    return this.storage.sql
      .exec<WorkspaceRow>("SELECT * FROM relay_room WHERE singleton = 1")
      .one();
  }

  private ensureRemoteSchema() {
    this.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS relay_workspace_files (
        path TEXT PRIMARY KEY,
        content TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS relay_workspace_changes (
        path TEXT PRIMARY KEY,
        original TEXT NOT NULL,
        content TEXT NOT NULL,
        executable INTEGER NOT NULL DEFAULT 0,
        deleted INTEGER NOT NULL DEFAULT 0
      );
    `);

    const columns = this.storage.sql
      .exec<SqlColumnRow>("PRAGMA table_info(relay_workspace_changes)")
      .toArray();

    if (!columns.some((column) => column.name === "executable")) {
      this.storage.sql.exec(
        "ALTER TABLE relay_workspace_changes ADD COLUMN executable INTEGER NOT NULL DEFAULT 0",
      );
    }

    if (!columns.some((column) => column.name === "deleted")) {
      this.storage.sql.exec(
        "ALTER TABLE relay_workspace_changes ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0",
      );
    }
  }

  private async prepareRemote(
    repository: string,
    branch: string,
    pinnedCommit: string | null,
    wasTruncated: boolean,
  ): Promise<WorkspaceInfo> {
    this.ensureRemoteSchema();

    const existing = this.storage.sql
      .exec<SqlCountRow>("SELECT COUNT(*) AS count FROM relay_workspace_files")
      .one();

    let commitSHA = pinnedCommit;
    let truncated = wasTruncated;

    if (commitSHA === undefined || commitSHA === null || commitSHA.length === 0) {
      commitSHA = await resolveGitHubBranch(repository, branch);
    }

    if (!existing.count || !pinnedCommit) {
      const archive = await githubFetch(
        `https://codeload.github.com/${repository}/tar.gz/${commitSHA}`,
      );

      const compressed = archive.body;

      if (!compressed) {
        throw new Error("GitHub repository archive was empty");
      }

      const bytes = new Uint8Array(
        await new Response(compressed.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer(),
      );

      const archiveFiles = readTarTextFiles(bytes, this.limits);
      truncated = archiveFiles.truncated;
      this.storage.sql.exec("DELETE FROM relay_workspace_files");

      for (const file of archiveFiles.files) {
        this.storage.sql.exec(
          "INSERT INTO relay_workspace_files (path, content) VALUES (?, ?)",
          file.path,
          file.content,
        );
      }
    }

    this.storage.sql.exec(
      "UPDATE relay_room SET commit_sha = ?, workspace_status = 'ready', workspace_error = ? WHERE singleton = 1",
      commitSHA,
      truncated ? partialNotice : null,
    );

    return {
      repository,
      branch,
      commitSHA,
      directory: `github://${repository}@${commitSHA}`,
    };
  }

  private searchRemote(query: string): string {
    this.ensureRemoteSchema();
    const needle = query.toLowerCase();
    const matches: string[] = [];
    const files = [...this.remoteFiles()].toSorted(([left], [right]) => left.localeCompare(right));

    for (const [path, content] of files) {
      const lines = content.split("\n");

      for (let index = 0; index < lines.length; index += 1) {
        const column = lines[index].toLowerCase().indexOf(needle);

        if (column >= 0) {
          matches.push(`./${path}:${index + 1}:${column + 1}:${lines[index]}`);
        }

        if (matches.length >= 50) {
          return truncate(matches.join("\n"));
        }
      }
    }

    return matches.length ? truncate(matches.join("\n")) : "No matches found.";
  }

  private workspaceChanges(): WorkspaceChange[] {
    this.ensureRemoteSchema();

    return this.storage.sql
      .exec<WorkspaceChangeRow>(
        "SELECT path, content, deleted, executable FROM relay_workspace_changes ORDER BY path",
      )
      .toArray()
      .map((change) => ({
        path: change.path,
        executable: change.executable ? true : undefined,
        content: change.deleted ? null : change.content,
      }));
  }

  private remoteFiles(): Map<string, string> {
    this.ensureRemoteSchema();

    const files = new Map(
      this.storage.sql
        .exec<WorkspaceFile>("SELECT path, content FROM relay_workspace_files")
        .toArray()
        .map((file) => [file.path, file.content] as const),
    );

    for (const change of this.storage.sql
      .exec<WorkspaceChangeRow>(
        "SELECT path, content, deleted, executable FROM relay_workspace_changes",
      )
      .toArray()) {
      if (change.deleted) {
        files.delete(change.path);
      } else {
        files.set(change.path, change.content);
      }
    }

    return files;
  }

  private storeWorkspaceChange(change: WorkspaceChange) {
    this.ensureRemoteSchema();

    const base = this.storage.sql
      .exec<WorkspaceContentRow>(
        "SELECT content FROM relay_workspace_files WHERE path = ?",
        change.path,
      )
      .toArray()[0];

    if ((base && change.content === base.content) || (!base && change.content === null)) {
      this.storage.sql.exec("DELETE FROM relay_workspace_changes WHERE path = ?", change.path);

      return;
    }

    const existing = this.storage.sql
      .exec<WorkspaceOriginalRow>(
        "SELECT original FROM relay_workspace_changes WHERE path = ?",
        change.path,
      )
      .toArray()[0];

    this.storage.sql.exec(
      "INSERT INTO relay_workspace_changes (path, original, content, deleted, executable) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET executable = excluded.executable, content = excluded.content, deleted = excluded.deleted",
      change.path,
      existing?.original ?? base?.content ?? "",
      change.content ?? "",
      change.content === null ? 1 : 0,
      change.executable ? 1 : 0,
    );
  }

  private replaceWorkspaceChanges(value: WorkspaceChange[]) {
    const changes = parseWorkspaceChanges(value);

    if (JSON.stringify(this.workspaceChanges()) === JSON.stringify(changes)) {
      return;
    }

    this.ensureRemoteSchema();
    this.storage.sql.exec("DELETE FROM relay_workspace_changes");

    for (const change of changes) {
      this.storeWorkspaceChange(change);
    }
  }

  private async sandboxChanges(): Promise<WorkspaceChange[]> {
    const baseCommitSHA = this.room().commit_sha;

    if (!baseCommitSHA) {
      throw new Error("Repository commit is not pinned");
    }

    const nameStatus = await this.sandbox.exec(
      `git diff --name-status -z ${shellQuote(baseCommitSHA)} --`,
      { cwd: WORKSPACE_DIRECTORY, timeout: 30_000 },
    );

    if (!nameStatus.success) {
      throw new Error(compactFailure("Unable to inspect changed files", nameStatus));
    }

    const untracked = await this.sandbox.exec("git ls-files --others --exclude-standard -z", {
      cwd: WORKSPACE_DIRECTORY,
      timeout: 30_000,
    });

    if (!untracked.success) {
      throw new Error(compactFailure("Unable to inspect untracked files", untracked));
    }

    const paths = parseGitChangePaths(nameStatus.stdout, untracked.stdout);
    const changes: WorkspaceChange[] = [];
    let totalBytes = 0;

    for (const change of paths) {
      if (change.deleted) {
        changes.push({ path: change.path, content: null });
        continue;
      }

      // eslint-disable-next-line no-await-in-loop -- Validate and bound each file before reading the next file into memory.
      const regular = await this.sandbox.exec(
        `test -f ${shellQuote(change.path)} && test ! -L ${shellQuote(change.path)} && if test -x ${shellQuote(change.path)}; then printf executable; fi`,
        { cwd: WORKSPACE_DIRECTORY, timeout: 5_000 },
      );

      if (!regular.success) {
        throw new Error(`Changed path is not a regular file: ${change.path}`);
      }

      // eslint-disable-next-line no-await-in-loop -- Enforce the cumulative size limit before fetching another file.
      const file = await this.sandbox.readFile(`${WORKSPACE_DIRECTORY}/${change.path}`);
      ensureFileSize(change.path, file);
      totalBytes += new TextEncoder().encode(file).byteLength;

      if (totalBytes > MAX_WORKSPACE_CHANGE_BYTES) {
        throw new Error("Workspace changes are too large");
      }

      changes.push({
        path: change.path,
        content: file,
        executable: regular.stdout === "executable" ? true : undefined,
      });
    }

    return parseWorkspaceChanges(changes);
  }

  private async applyStoredChanges(): Promise<void> {
    for (const change of this.workspaceChanges()) {
      const fullPath = `${WORKSPACE_DIRECTORY}/${change.path}`;

      if (change.content === null) {
        // eslint-disable-next-line no-await-in-loop -- Apply the stored change sequence in order and stop at the first failure.
        const removed = await this.sandbox.exec(`rm -f -- ${shellQuote(change.path)}`, {
          cwd: WORKSPACE_DIRECTORY,
          timeout: 10_000,
        });

        if (!removed.success) {
          throw new Error(compactFailure(`Unable to remove ${change.path}`, removed));
        }

        continue;
      }

      ensureFileSize(change.path, change.content);
      // eslint-disable-next-line no-await-in-loop -- Ordered writes preserve parent-path changes and stop at the first failure.
      await this.sandbox.writeFile(fullPath, change.content);

      if (change.executable) {
        // eslint-disable-next-line no-await-in-loop -- Restore permissions after the corresponding write succeeds.
        const result = await this.sandbox.exec(`chmod +x -- ${shellQuote(fullPath)}`, {
          timeout: 10000,
        });

        if (!result.success) {
          throw new Error(
            compactFailure(`Unable to restore permissions for ${change.path}`, result),
          );
        }
      }
    }
  }
}

async function githubFetch(url: string): Promise<Response> {
  const response = await fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "relay-multiplayer-agent",
    },
  });

  if (!response.ok) {
    throw new Error(`GitHub request failed (${response.status} ${response.statusText})`);
  }

  return response;
}

async function resolveGitHubBranch(repository: string, branch: string): Promise<string> {
  const response = await fetch(
    `https://github.com/${repository}.git/info/refs?service=git-upload-pack`,
    {
      headers: { "User-Agent": "relay-multiplayer-agent" },
    },
  );

  if (!response.ok) {
    throw new Error(`GitHub refs request failed (${response.status} ${response.statusText})`);
  }

  const refs = new TextDecoder().decode(await response.arrayBuffer());
  const escapedBranch = branch.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const match = refs.match(new RegExp(`([0-9a-f]{40}) refs/heads/${escapedBranch}(?:\\n|\\0)`));

  if (!match) {
    throw new Error(`GitHub branch was not found: ${branch}`);
  }

  return match[1];
}

function paxPath(data: Uint8Array, decoder: TextDecoder) {
  let start = 0;

  while (start < data.length) {
    const space = data.indexOf(32, start);

    if (space <= start) {
      break;
    }

    const length = Number(decoder.decode(data.subarray(start, space)));
    const end = start + length;

    if (
      !Number.isSafeInteger(length) ||
      end <= space + 1 ||
      end > data.length ||
      data[end - 1] !== 10
    ) {
      break;
    }

    const record = decoder.decode(data.subarray(space + 1, end - 1));

    if (record.startsWith("path=")) {
      return record.slice(5);
    }

    start = end;
  }
}

export function readTarTextFiles(bytes: Uint8Array, limits = archiveLimits) {
  let extendedPath: string | undefined;
  let truncated = false;
  const decoder = new TextDecoder();
  const files: Array<WorkspaceFile> = [];
  let offset = 0;
  let totalBytes = 0;

  while (offset + 512 <= bytes.length) {
    const header = bytes.subarray(offset, offset + 512);

    if (header.every((byte) => byte === 0)) {
      break;
    }

    const name = decodeTarString(header.subarray(0, 100), decoder);
    const prefix = decodeTarString(header.subarray(345, 500), decoder);

    const size = Number.parseInt(
      decodeTarString(header.subarray(124, 136), decoder).trim() || "0",
      8,
    );

    const type = header[156];
    const dataOffset = offset + 512;
    const data = bytes.subarray(dataOffset, dataOffset + size);
    offset = dataOffset + Math.ceil(size / 512) * 512;

    if (type === 120) {
      extendedPath = paxPath(data, decoder);
      continue;
    }

    const rawPath = extendedPath ?? (prefix ? `${prefix}/${name}` : name);
    extendedPath = undefined;
    const slash = rawPath.indexOf("/");
    const path = slash >= 0 ? rawPath.slice(slash + 1) : rawPath;

    if ((type !== 0 && type !== 48) || !path || data.subarray(0, 8192).includes(0)) {
      continue;
    }

    if (size > limits.maxFileBytes) {
      truncated = true;
      continue;
    }

    if (files.length >= limits.maxFiles || totalBytes + size > limits.maxBytes) {
      truncated = true;
      break;
    }

    files.push({ path, content: decoder.decode(data) });
    totalBytes += size;
  }

  if (!files.length) {
    throw new Error("GitHub archive did not contain readable text files");
  }

  return { files, truncated };
}

function decodeTarString(bytes: Uint8Array, decoder: TextDecoder): string {
  const zero = bytes.indexOf(0);

  return decoder.decode(zero >= 0 ? bytes.subarray(0, zero) : bytes);
}

function validateRepository(value: string): string {
  const normalized = value
    .trim()
    .replace(/^https:\/\/github\.com\//, "")
    .replace(/\.git$/, "");

  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(normalized)) {
    throw new Error("Repository must be a public GitHub owner/name pair");
  }

  return normalized;
}

function validateBranch(value: string): string {
  const normalized = value.trim();

  if (
    !normalized ||
    normalized.length > 200 ||
    normalized.startsWith("-") ||
    normalized.includes("..") ||
    normalized.includes("@{") ||
    !/^[A-Za-z0-9._/-]+$/.test(normalized)
  ) {
    throw new Error("Branch contains unsupported characters");
  }

  return normalized;
}

function ensureFileSize(path: string, content: string) {
  if (new TextEncoder().encode(content).byteLength > MAX_WORKSPACE_FILE_BYTES) {
    throw new Error(`Changed file is too large: ${path}`);
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function compactFailure(label: string, result: CommandFailure): string {
  const detail = [result.stderr, result.stdout].filter(Boolean).join("\n").trim();

  return truncate(`${label} (exit ${String(result.exitCode)})${detail ? `\n${detail}` : ""}`);
}

function truncate(value: string): string {
  if (value.length <= MAX_TOOL_OUTPUT) {
    return value;
  }

  return `${value.slice(0, MAX_TOOL_OUTPUT)}\n… output truncated by Relay`;
}
