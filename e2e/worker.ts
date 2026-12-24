import { AgentRoom as RelayRoom } from "../src/server/agent-room";

// Browser CI exercises offline room collaboration with one published demo fixture.
globalThis.fetch = (input) => {
  const url = input instanceof Request ? input.url : String(input);

  if (url === "https://api.github.com/repos/owner/repo/pulls/42") {
    return Promise.resolve(Response.json({ state: "closed", merged: true }));
  }

  return Promise.reject(new Error("External network disabled in browser regression worker"));
};

export class AgentRoom extends RelayRoom {
  override async initialize(roomID: string) {
    const exists = await super.initialize(roomID);

    if (exists && roomID === "reconnect-loop") {
      this.ctx.storage.sql.exec(
        "UPDATE relay_room SET repository='owner/repo', pull_request_number=42, pull_request_url='https://github.com/owner/repo/pull/42', pull_request_head_sha='fixture-head', workspace_revision=8, published_workspace_revision=7",
      );
    }

    return exists;
  }

  /** The offline agent has no tools, so this prompt records what OpenCode stores for one call. */
  override async webSocketMessage(...args: Parameters<RelayRoom["webSocketMessage"]>) {
    const types = JSON.stringify(args[1]).includes("Edit the draft")
      ? ["session.tool.called", "session.tool.success"]
      : [];

    // Stored first: whoever sees the prompt can reload and find them.
    for (const type of types) {
      const data = {
        sessionID: "ses",
        assistantMessageID: "msg",
        callID: "call",
        tool: "edit",
        input: { path: "src/draft.ts" },
      };

      this.ctx.storage.sql.exec(
        "INSERT INTO relay_events (id, kind, created_at, payload_json) VALUES (?, 'opencode', ?, ?)",
        crypto.randomUUID(),
        Date.now(),
        JSON.stringify({ type: "raw", event: { type, data } }),
      );
    }

    await super.webSocketMessage(...args);
  }
}

export { default } from "../src/http-app";
