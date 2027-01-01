import type { RoomStorage } from "./storage";
import {
  MAX_WORKSPACE_FILE_BYTES,
  parseWorkspaceChanges,
  type WorkspaceChange,
} from "../shared/workspace-change";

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

type WorkspaceEntryRow = { path: string; executable: number };

export interface WorkspaceEntry {
  path: string;
  executable: boolean;
}

interface WorkspaceRow {
  [key: string]: string | number | null;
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

  constructor(
    private readonly storage: RoomStorage,
    private readonly limits = archiveLimits,
  ) {}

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

    this.ensureRemoteSchema();
    this.storage.sql.exec("DELETE FROM relay_workspace_files");
    this.storage.sql.exec("DELETE FROM relay_workspace_changes");
    this.storage.sql.exec("DELETE FROM relay_handoffs");
    this.storage.sql.exec("DELETE FROM relay_revisions");

    const ready = await this.ensureReady();

    return ready;
  }

  async search(query: string): Promise<string> {
    const value = query.trim();

    if (!value || value.length > 300 || value.includes("\0")) {
      throw new Error("Search query must be 1-300 characters");
    }

    await this.ensureReady();

    const results = this.searchRemote(value);

    return this.room().workspace_error === partialNotice ? `${partialNotice}\n${results}` : results;
  }

  async diff(): Promise<string> {
    await this.ensureReady();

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

  async pullRequestWorkspace(): Promise<PublishedWorkspaceSnapshot> {
    const workspace = await this.ensureReady();
    const changes = this.changes();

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

    return { ...workspace, changes: this.changes() };
  }

  /** Every file in the workspace, with saved changes applied. */
  files(): WorkspaceEntry[] {
    this.ensureRemoteSchema();

    return this.storage.sql
      .exec<WorkspaceEntryRow>(
        `SELECT path, 0 AS executable FROM relay_workspace_files
          WHERE path NOT IN (SELECT path FROM relay_workspace_changes)
        UNION ALL
        SELECT path, executable FROM relay_workspace_changes WHERE deleted = 0
        ORDER BY path`,
      )
      .toArray()
      .map((row) => ({ path: row.path, executable: row.executable === 1 }));
  }

  readFile(path: string): string | undefined {
    const change = this.change(path);

    if (change) {
      return change.deleted ? undefined : change.content;
    }

    return this.storage.sql
      .exec<WorkspaceContentRow>("SELECT content FROM relay_workspace_files WHERE path = ?", path)
      .toArray()[0]?.content;
  }

  writeFile(path: string, content: string) {
    // A path that is both a file and a directory could not be mounted or published again.
    const others = this.files().filter((file) => file.path !== path);

    if (path === "." || others.some((file) => file.path.startsWith(`${path}/`))) {
      throw new Error(`${path} is a directory`);
    }

    const parent = others.find((file) => path.startsWith(`${file.path}/`));

    if (parent) {
      throw new Error(`${parent.path} is a file, not a directory`);
    }

    this.saveChanges([{ path, content, executable: this.change(path)?.executable === 1 }]);
  }

  /** Adds to the saved changes. Rejects them all if the result would be too large to publish. */
  saveChanges(updates: WorkspaceChange[]) {
    const before = this.changes();
    const merged = new Map(before.map((change) => [change.path, change]));

    for (const update of updates) {
      merged.set(update.path, update);
    }

    parseWorkspaceChanges([...merged.values()]);

    this.countRevision(before, () => {
      for (const update of updates) {
        this.storeWorkspaceChange(update);
      }
    });
  }

  private async prepare(): Promise<WorkspaceInfo> {
    const row = this.room();
    const repository = validateRepository(row.repository);
    const branch = validateBranch(row.branch);
    this.storage.sql.exec(
      "UPDATE relay_room SET workspace_status = 'cloning', workspace_error = NULL WHERE singleton = 1",
    );

    try {
      return await this.prepareRemote(
        repository,
        branch,
        row.commit_sha,
        row.workspace_error === partialNotice,
      );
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
    };
  }

  private searchRemote(query: string): string {
    const needle = query.toLowerCase();
    const matches: string[] = [];
    const files = this.remoteFiles().toSorted((left, right) => left.path.localeCompare(right.path));

    for (const { path, content } of files) {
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

  changes(): WorkspaceChange[] {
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

  /** The pinned archive's files with the saved changes laid over them: edits replace, deletions drop. */
  private remoteFiles(): WorkspaceFile[] {
    this.ensureRemoteSchema();

    return this.storage.sql
      .exec<WorkspaceFile>(
        `SELECT path, content FROM relay_workspace_files
          WHERE path NOT IN (SELECT path FROM relay_workspace_changes)
        UNION ALL
        SELECT path, content FROM relay_workspace_changes WHERE deleted = 0`,
      )
      .toArray();
  }

  private storeWorkspaceChange(change: WorkspaceChange) {
    const base = this.storage.sql
      .exec<WorkspaceContentRow>(
        "SELECT content FROM relay_workspace_files WHERE path = ?",
        change.path,
      )
      .toArray()[0];

    // A chmod leaves the content identical to the base file; keep the row so
    // the executable flag still reaches the published tree.
    if (
      (base && change.content === base.content && change.executable !== true) ||
      (!base && change.content === null)
    ) {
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

  syncNativeAgentChanges(value: WorkspaceChange[]) {
    const changes = parseWorkspaceChanges(value);

    const before = this.changes();

    if (JSON.stringify(before) === JSON.stringify(changes)) {
      return;
    }

    this.countRevision(before, () => {
      this.storage.sql.exec("DELETE FROM relay_workspace_changes");

      for (const change of changes) {
        this.storeWorkspaceChange(change);
      }
    });
  }

  private countRevision(before: WorkspaceChange[], write: () => void) {
    try {
      write();
    } finally {
      // A failed tool call can still leave publishable edits.
      if (JSON.stringify(this.changes()) !== JSON.stringify(before)) {
        this.storage.sql.exec(
          "UPDATE relay_room SET workspace_revision = workspace_revision + 1 WHERE singleton = 1",
        );
      }
    }
  }

  private change(path: string): WorkspaceChangeRow | undefined {
    this.ensureRemoteSchema();

    return this.storage.sql
      .exec<WorkspaceChangeRow>(
        "SELECT path, content, deleted, executable FROM relay_workspace_changes WHERE path = ?",
        path,
      )
      .toArray()[0];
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
  // File contents keep a leading BOM so published bytes round-trip exactly.
  const fileDecoder = new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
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

    try {
      files.push({ path, content: fileDecoder.decode(data) });
    } catch {
      // Invalid UTF-8 cannot be edited and republished without losing bytes.
      truncated = true;
      continue;
    }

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

export function truncate(value: string): string {
  if (value.length <= MAX_TOOL_OUTPUT) {
    return value;
  }

  return `${value.slice(0, MAX_TOOL_OUTPUT)}\n… output truncated by Relay`;
}
