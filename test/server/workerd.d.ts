import type { D1Migration } from "cloudflare:test";
import type { AgentRoom } from "./fixtures/room-worker";
import type roomWorker from "./fixtures/room-worker";
import type sdkWorker from "./fixtures/opencode-worker";

declare global {
  namespace Cloudflare {
    interface GlobalProps {
      mainModule: { default: typeof roomWorker | typeof sdkWorker };
    }

    interface Env {
      AGENT_ROOMS: DurableObjectNamespace<AgentRoom>;
      AUTH_DB: D1Database;
      TEST_AUTH_MIGRATIONS: D1Migration[];
    }
  }
}

declare module "vitest" {
  interface ProvidedContext {
    previewOrigin: string;
  }
}
