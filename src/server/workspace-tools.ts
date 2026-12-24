import { WORKSPACE_DIRECTORY } from "./workspace-path";
import { z } from "zod";
import type { JsonRecord, JsonValue } from "../shared/json-value";
import { jsonRecordSchema, parseJsonRecord } from "../shared/json-value";
import type { RepositoryWorkspace } from "./workspace";
import { Plugin } from "@opencode/plugin";
import type * as Tool from "@opencode/plugin/promise/tool";
import { replaceExact } from "../shared/exact-edit";
import type { ShellResult, WorkspaceShell } from "./workspace-shell";

const MAX_TOOL_OUTPUT = 60_000;

const MAX_TIMEOUT = 60_000;

export interface WorkspaceToolDependencies {
  shell: Pick<WorkspaceShell, "exec" | "query">;
  workspace: Pick<RepositoryWorkspace, "ensureReady" | "files" | "readFile" | "writeFile">;
}

interface WorkspaceTool {
  name: string;
  description: string;
  input: Tool.Info["input"];
  options: Tool.Info["options"];
  execute(
    raw: JsonValue,
    tool: Pick<Tool.ToolContext, "progress">,
  ): Promise<{ content: string; metadata?: JsonRecord }>;
}

export function workspaceToolDefinitions({
  shell,
  workspace,
}: WorkspaceToolDependencies): WorkspaceTool[] {
  return [
    {
      name: "shell",
      description: `Run a Bash command on the repository's text files, in ${WORKSPACE_DIRECTORY} by default. It has common text and file commands (rg, grep, sed, awk, find, jq, diff, sort) with pipes and redirection. It has no git, Node.js, npm, compilers, test runners, network or background processes. Only files under ${WORKSPACE_DIRECTORY} are kept, and all of them become part of the proposed change; put scratch files in /tmp.`,
      input: {
        type: "object",
        properties: {
          command: { type: "string" },
          workdir: { type: "string" },
          timeout: { type: "integer", minimum: 1_000, maximum: MAX_TIMEOUT },
        },
        required: ["command"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (raw: JsonValue, tool: Pick<Tool.ToolContext, "progress">) => {
        const input = asRecord(raw);
        const command = requiredString(input.command, "command");
        const cwd = resolveWorkspacePath(optionalString(input.workdir) ?? WORKSPACE_DIRECTORY);
        const timeout = optionalInteger(input.timeout);
        await workspace.ensureReady();
        await tool.progress({ status: "running in the room" });
        const result = await shell.exec(command, { cwd, timeout });

        return {
          content: formatCommandResult(result),
          metadata: { exitCode: result.exitCode },
        };
      },
    },

    {
      name: "read",
      description:
        "Read a UTF-8 file or list a directory in the repository. Text lines are prefixed with 1-based line numbers.",
      input: {
        type: "object",
        properties: {
          path: { type: "string" },
          offset: { type: "integer", minimum: 1 },
          limit: { type: "integer", minimum: 1, maximum: 2_000 },
        },
        required: ["path"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (raw: JsonValue) => {
        const input = asRecord(raw);
        await workspace.ensureReady();
        const path = resolveWorkspacePath(requiredString(input.path, "path"));
        const offset = optionalInteger(input.offset) ?? 1;
        const limit = optionalInteger(input.limit) ?? 2_000;
        const file = relativeWorkspacePath(path);
        const content = workspace.readFile(file);

        if (content === undefined) {
          const entries = directoryEntries(
            workspace.files().map((entry) => entry.path),
            file,
          );

          if (!entries.length) {
            throw new Error(`No such file or directory: ${file}`);
          }

          return { content: truncate(entries.slice(offset - 1, offset - 1 + limit).join("\n")) };
        }

        const numbered = content
          .split("\n")
          .slice(offset - 1, offset - 1 + limit)
          .map((line, index) => `${offset + index}: ${line}`)
          .join("\n");

        return { content: truncate(numbered) };
      },
    },

    {
      name: "write",
      description:
        "Create or replace a UTF-8 file in the repository. Missing parent directories are created automatically.",
      input: {
        type: "object",
        properties: {
          path: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "content"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (raw: JsonValue) => {
        const input = asRecord(raw);
        await workspace.ensureReady();
        const path = resolveWorkspacePath(requiredString(input.path, "path"));
        const content = requiredString(input.content, "content", true);
        workspace.writeFile(relativeWorkspacePath(path), content);

        return { content: `Wrote ${relativeWorkspacePath(path)}.` };
      },
    },

    {
      name: "edit",
      description:
        "Replace an exact string in a UTF-8 file in the repository. The old string must be unique unless replaceAll is true.",
      input: {
        type: "object",
        properties: {
          path: { type: "string" },
          oldString: { type: "string" },
          newString: { type: "string" },
          replaceAll: { type: "boolean" },
        },
        required: ["path", "oldString", "newString"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (raw: JsonValue) => {
        const input = asRecord(raw);
        await workspace.ensureReady();
        const path = resolveWorkspacePath(requiredString(input.path, "path"));
        const current = workspace.readFile(relativeWorkspacePath(path));

        if (current === undefined) {
          throw new Error(`No such file: ${relativeWorkspacePath(path)}`);
        }

        const content = replaceExact(
          current,
          requiredString(input.oldString, "oldString"),
          requiredString(input.newString, "newString", true),
          input.replaceAll === true,
        );

        workspace.writeFile(relativeWorkspacePath(path), content);

        return { content: `Edited ${relativeWorkspacePath(path)}.` };
      },
    },

    {
      name: "glob",
      description: "Find files in the repository using a gitignore-style glob pattern.",
      input: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          path: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 2_000 },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (raw: JsonValue) => {
        const input = asRecord(raw);
        await workspace.ensureReady();
        const pattern = requiredString(input.pattern, "pattern");

        const path = relativeWorkspacePath(resolveWorkspacePath(optionalString(input.path) ?? "."));

        const limit = optionalInteger(input.limit) ?? 200;

        const result = await shell.query("rg", {
          args: ["--files", "--hidden", "--glob", "!.git", "--glob", pattern, "--", path],
        });

        return { content: searchOutput(result, limit, "No files found.") };
      },
    },

    {
      name: "grep",
      description: "Search UTF-8 repository files in the repository using a regular expression.",
      input: {
        type: "object",
        properties: {
          pattern: { type: "string" },
          path: { type: "string" },
          include: { type: "string" },
          limit: { type: "integer", minimum: 1, maximum: 2_000 },
        },
        required: ["pattern"],
        additionalProperties: false,
      },
      options: { codemode: false },
      execute: async (raw: JsonValue) => {
        const input = asRecord(raw);
        await workspace.ensureReady();

        const path = relativeWorkspacePath(resolveWorkspacePath(optionalString(input.path) ?? "."));

        const include = optionalString(input.include);
        const limit = optionalInteger(input.limit) ?? 200;

        const pattern = requiredString(input.pattern, "pattern");

        const result = await shell.query("rg", {
          // Unlike ripgrep, just-bash ignores case for lowercase patterns unless told otherwise.
          args: [
            "--case-sensitive",
            "--line-number",
            "--column",
            "--hidden",
            "--glob",
            "!.git",
            ...(include ? ["--glob", include] : []),
            "--",
            pattern,
            path,
          ],
        });

        return { content: searchOutput(result, limit, "No matches found.") };
      },
    },
  ] satisfies WorkspaceTool[];
}

export function workspaceTools(dependencies: WorkspaceToolDependencies) {
  return Plugin.define({
    id: "relay.workspace-tools",
    async setup(ctx) {
      await ctx.tool.transform((draft) => {
        for (const name of ["patch", "file_diff", "file-diff"]) {
          draft.remove(name);
        }

        for (const tool of workspaceToolDefinitions(dependencies)) {
          draft.add({
            ...tool,
            execute: (raw, context) => tool.execute(parseJsonRecord(raw), context),
          });
        }
      });
      await ctx.session.hook("context", (event) => {
        event.system.push({
          type: "text",
          text: `The repository's text files are at ${WORKSPACE_DIRECTORY}. The read, glob, grep, edit, write and shell tools all work on those same files. Binary files, symbolic links and very large files are not included. You cannot run the project, its tests, git or package managers here, so check your changes by reading them, and say which checks you could not run. The pull request's CI runs them.`,
        });
      });
    },
  });
}

function resolveWorkspacePath(value: string): string {
  const raw = value.startsWith("/") ? value : `${WORKSPACE_DIRECTORY}/${value}`;
  const parts: string[] = [];

  for (const part of raw.split("/")) {
    if (!part || part === ".") {
      continue;
    }

    if (part === "..") {
      parts.pop();
    } else {
      parts.push(part);
    }
  }

  const normalized = `/${parts.join("/")}`;

  if (normalized !== WORKSPACE_DIRECTORY && !normalized.startsWith(`${WORKSPACE_DIRECTORY}/`)) {
    throw new Error(`Tool paths must stay inside ${WORKSPACE_DIRECTORY}`);
  }

  return normalized;
}

function relativeWorkspacePath(path: string): string {
  if (path === WORKSPACE_DIRECTORY) {
    return ".";
  }

  return path.slice(WORKSPACE_DIRECTORY.length + 1);
}

function formatCommandResult(result: ShellResult) {
  const sections = [
    result.stdout,
    result.stderr ? `stderr:\n${result.stderr}` : "",
    `exit code: ${result.exitCode}`,
  ].filter(Boolean);

  return truncate(sections.join("\n"));
}

/** ripgrep exits with 1 when nothing matched. */
function searchOutput(result: ShellResult, limit: number, empty: string): string {
  if (result.exitCode > 1) {
    throw new Error(result.stderr || "Repository search failed");
  }

  return truncate(result.stdout.split("\n").slice(0, limit).join("\n").trimEnd() || empty);
}

function directoryEntries(paths: string[], directory: string): string[] {
  const prefix = directory === "." ? "" : `${directory}/`;
  const entries = new Set<string>();

  for (const path of paths) {
    if (path.startsWith(prefix)) {
      const [name, ...rest] = path.slice(prefix.length).split("/");
      entries.add(`${rest.length ? "d" : "f"} ${name}`);
    }
  }

  return [...entries].toSorted();
}

function asRecord(value: JsonValue): JsonRecord {
  const parsed = jsonRecordSchema.safeParse(value);

  if (!parsed.success) {
    throw new Error("Tool input must be an object");
  }

  return parsed.data;
}

function requiredString(value: JsonValue | undefined, field: string, allowEmpty = false): string {
  return z
    .string({ error: `${field} must be a${allowEmpty ? "" : " non-empty"} string` })
    .min(allowEmpty ? 0 : 1, `${field} must be a non-empty string`)
    .parse(value);
}

function optionalString(value: JsonValue | undefined): string | undefined {
  const parsed = z.string().min(1).safeParse(value);

  return parsed.success ? parsed.data : undefined;
}

function optionalInteger(value: JsonValue | undefined): number | undefined {
  const parsed = z.number().int().safeParse(value);

  return parsed.success ? parsed.data : undefined;
}

function truncate(value: string): string {
  return value.length <= MAX_TOOL_OUTPUT
    ? value
    : `${value.slice(0, MAX_TOOL_OUTPUT)}\n… output truncated`;
}
