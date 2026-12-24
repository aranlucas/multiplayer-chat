import { z } from "zod";

export const WORKSPACE_DIRECTORY = "/workspace/repository";

export interface WorkspaceChange {
  path: string;
  content: string | null;
  executable?: boolean;
}

export const MAX_WORKSPACE_CHANGES = 500;

export const MAX_WORKSPACE_FILE_BYTES = 500_000;

export const MAX_WORKSPACE_CHANGE_BYTES = 1_500_000;

const workspaceChangeSchema = z.object({
  path: z
    .string({ error: "Invalid changed file path" })
    .refine(isSafeWorkspacePath, "Invalid changed file path"),
  executable: z.boolean().optional(),
  content: z.string({ error: "Invalid changed file content" }).nullable(),
});

const workspaceChangesSchema = z
  .array(workspaceChangeSchema, { error: "Invalid workspace changes" })
  .max(MAX_WORKSPACE_CHANGES, "Invalid workspace changes");

// This is the external checkpoint decoder; all paths and content are checked before workspace mutation.
function enforceChangeByteLimits(changes: WorkspaceChange[]): WorkspaceChange[] {
  let totalBytes = 0;

  for (const change of changes) {
    if (change.content !== null) {
      const bytes = new TextEncoder().encode(change.content).byteLength;

      if (bytes > MAX_WORKSPACE_FILE_BYTES) {
        throw new Error("Invalid changed file content");
      }

      totalBytes += bytes;
    }
  }

  if (totalBytes > MAX_WORKSPACE_CHANGE_BYTES) {
    throw new Error("Workspace changes are too large");
  }

  return changes;
}

const checkedChangesSchema = workspaceChangesSchema.transform(enforceChangeByteLimits);

export const parseWorkspaceChanges = checkedChangesSchema.parse.bind(checkedChangesSchema);

export function isSafeWorkspacePath(path: string): boolean {
  return (
    Boolean(path) &&
    path.length <= 500 &&
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    !path.split("/").includes("..")
  );
}
