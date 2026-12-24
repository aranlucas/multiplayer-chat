import { Bash, InMemoryFs } from "just-bash/browser";
import { isSafeWorkspacePath, type WorkspaceChange } from "../shared/workspace-change";
import type { RepositoryWorkspace } from "./workspace";
import { WORKSPACE_DIRECTORY } from "./workspace-path";

export interface ShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface ShellOptions {
  /** Passed to the command as is, without shell parsing. */
  args?: string[];
  cwd?: string;
  timeout?: number;
}

interface RunOptions extends ShellOptions {
  save: boolean;
}

const DEFAULT_TIMEOUT = 30_000;

const FILE_MODE = 0o644;

const EXECUTABLE_MODE = 0o755;

const MAX_FILESYSTEM_BYTES = 32_000_000;

/**
 * Runs Bash commands inside the room's Durable Object, over the files in its SQLite storage.
 * Commands are JavaScript reimplementations: no processes, network, git, Node.js or npm.
 */
export class WorkspaceShell {
  private readonly active = new Set<AbortController>();
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly workspace: Pick<RepositoryWorkspace, "files" | "readFile" | "saveChanges">,
  ) {}

  /** Runs a command and saves the files it changed. A stopped command saves nothing. */
  exec(command: string, options: ShellOptions = {}): Promise<ShellResult> {
    return this.enqueue(command, { ...options, save: true });
  }

  /** Runs a command that only reads; anything it writes is discarded. */
  query(command: string, options: ShellOptions = {}): Promise<ShellResult> {
    return this.enqueue(command, { ...options, save: false });
  }

  /** Stops the running command and those waiting behind it. */
  interrupt(): void {
    for (const controller of this.active) {
      controller.abort();
    }
  }

  // One command at a time: each can hold the whole workspace in the room's limited memory.
  private enqueue(command: string, options: RunOptions): Promise<ShellResult> {
    const controller = new AbortController();
    this.active.add(controller);

    const result = this.last
      .then(() => this.run(command, options, controller.signal))
      .finally(() => {
        this.active.delete(controller);
      });

    this.last = result.catch(() => {});

    return result;
  }

  private async run(
    command: string,
    options: RunOptions,
    interrupted: AbortSignal,
  ): Promise<ShellResult> {
    interrupted.throwIfAborted();

    const timeout = options.timeout ?? DEFAULT_TIMEOUT;
    const snapshot = this.mount();

    const bash = new Bash({
      fs: snapshot.fs,
      cwd: options.cwd ?? WORKSPACE_DIRECTORY,
      // The Workers clock stands still while code runs, so these counts, not the timeout, stop busy loops.
      executionLimitProfile: "hardened",
      executionLimits: {
        maxExecutionTimeMs: timeout + 1_000,
        maxOutputSize: 1_000_000,
        maxStringLength: 8_000_000,
        maxLiveBytes: MAX_FILESYSTEM_BYTES,
      },
    });

    const started = Date.now();
    const deadline = new AbortController();
    // Cleared below: unlike AbortSignal.timeout, this cannot keep an idle room from hibernating.
    const timer = setTimeout(() => deadline.abort(), timeout);

    const { stdout, stderr, exitCode } = await bash
      .exec(command, {
        args: options.args,
        signal: AbortSignal.any([interrupted, deadline.signal]),
      })
      .finally(() => clearTimeout(timer));

    if (interrupted.aborted) {
      throw new Error("The command was interrupted. Its file changes were not saved.");
    }

    // just-bash can notice its own limit before the timer runs, and returns that as a normal result.
    if (deadline.signal.aborted || Date.now() - started >= timeout) {
      throw new Error(
        `The command did not finish within ${timeout / 1_000} seconds. Its file changes were not saved.`,
      );
    }

    if (options.save) {
      const changes = await changedFiles(snapshot);

      // Pausing the agent can land while the changed files are being collected.
      if (interrupted.aborted) {
        throw new Error("The command was interrupted. Its file changes were not saved.");
      }

      this.workspace.saveChanges(changes);
    }

    return { stdout, stderr, exitCode };
  }

  private mount(): MountedSnapshot {
    const fs = new InMemoryFs({}, { maxTotalBytes: MAX_FILESYSTEM_BYTES });
    const files = new Map<string, FileStamp>();
    fs.mkdirSync(WORKSPACE_DIRECTORY, { recursive: true });

    for (const [index, { path, executable }] of this.workspace.files().entries()) {
      // Every file gets its own time, so replacing one with another (cp -p, mv) still shows as a change.
      const stamp = {
        mode: executable ? EXECUTABLE_MODE : FILE_MODE,
        mtime: Date.UTC(2000, 0, 1) + index,
      };

      files.set(path, stamp);
      fs.writeFileLazy(
        `${WORKSPACE_DIRECTORY}/${path}`,
        () => this.workspace.readFile(path) ?? "",
        { mode: stamp.mode, mtime: new Date(stamp.mtime) },
      );
    }

    return { fs, files };
  }
}

interface FileStamp {
  mode: number;
  mtime: number;
}

interface MountedSnapshot {
  fs: InMemoryFs;
  files: Map<string, FileStamp>;
}

async function changedFiles({ fs, files }: MountedSnapshot): Promise<WorkspaceChange[]> {
  const prefix = `${WORKSPACE_DIRECTORY}/`;
  const missing = new Set(files.keys());
  const changes: WorkspaceChange[] = [];

  for (const fullPath of fs.getAllPaths()) {
    if (!fullPath.startsWith(prefix)) {
      continue;
    }

    const path = fullPath.slice(prefix.length);
    // eslint-disable-next-line no-await-in-loop -- Reads from memory; order keeps error messages stable.
    const stat = await fs.lstat(fullPath);

    if (stat.isDirectory) {
      continue;
    }

    if (!stat.isFile || !isSafeWorkspacePath(path)) {
      throw new Error(`File changes were not saved: ${path} is not a regular file`);
    }

    missing.delete(path);
    const before = files.get(path);

    if (before?.mtime === stat.mtime.getTime() && before.mode === stat.mode) {
      continue;
    }

    // eslint-disable-next-line no-await-in-loop -- Reads from memory, one changed file at a time.
    const content = decodeText(path, await fs.readFileBuffer(fullPath));
    changes.push({ path, content, executable: stat.mode & 0o111 ? true : undefined });
  }

  return [...changes, ...[...missing].map((path) => ({ path, content: null }))];
}

function decodeText(path: string, bytes: Uint8Array): string {
  try {
    if (!bytes.includes(0)) {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    }
  } catch {
    // Reported below with the file's path.
  }

  throw new Error(`File changes were not saved: ${path} is not a text file`);
}
