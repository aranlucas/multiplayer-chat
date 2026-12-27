import { RepositoryWorkspace } from "@/server/workspace";
import type { RoomStorage } from "@/server/storage";

/** A workspace whose repository is already imported, so nothing is fetched. */
export function importedWorkspace(storage: RoomStorage, files: Record<string, string>) {
  storage.sql.exec(
    "CREATE TABLE IF NOT EXISTS relay_room (singleton INTEGER PRIMARY KEY, workspace_revision INTEGER NOT NULL DEFAULT 0)",
  );
  storage.sql.exec(
    "CREATE TABLE relay_workspace_files (path TEXT PRIMARY KEY, content TEXT NOT NULL)",
  );

  for (const [path, content] of Object.entries(files)) {
    storage.sql.exec("INSERT INTO relay_workspace_files VALUES (?, ?)", path, content);
  }

  return new RepositoryWorkspace(storage);
}
