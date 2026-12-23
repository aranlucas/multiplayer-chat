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
}

export { default } from "../src/http-app";
