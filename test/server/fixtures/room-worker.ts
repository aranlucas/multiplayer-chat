import { createMockSharedAuth } from "./mock-shared-auth";

export const provider = createMockSharedAuth();

// The regression runtime permits only its local preview readiness server.
const localFetch = globalThis.fetch.bind(globalThis);

// oxlint-disable-next-line eslint/require-await -- Preserve fetch's rejected-promise contract for invalid requests and blocked hosts.
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);

  if (provider.owns(url.href)) {
    return provider.respond(new Request(input, init));
  }

  if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") {
    throw new Error("External network disabled in room regression worker");
  }

  return localFetch(input, init);
};

import { AgentRoom as RelayRoom } from "@/server/agent-room";
import type { WorkerEnv } from "@/server/opencode";

// Isolate test-only binding changes to one room with already connected sockets.
export class AgentRoom extends RelayRoom {
  constructor(ctx: DurableObjectState, bindings: WorkerEnv) {
    super(ctx, { ...bindings });
  }
  removeOwner() {
    this.env.RELAY_MAINTAINER_SUBS = "first";
  }
}

export { default } from "@/http-app";
