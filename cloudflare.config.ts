import { bindings, defineConfig, exports } from "cf/config";

import previewConfig from "./preview/cloudflare.config.ts";
import e2eConfig from "./e2e/cloudflare.config.ts";

const workerName = "relay-multiplayer-agent";

// Worker variables declared in .env.schema. `pnpm dev` loads them with Varlock.
const localVariableNames = [
  "OPENCODE_MODE",
  "RELAY_SIMULATION_GUEST_ROLE",
  "RELAY_MAINTAINERS",
  "OPENCODE_PROVIDER",
  "OPENCODE_MODEL",
  "OPENCODE_MODEL_ALLOWLIST",
  "ZEROROUTER_API_KEY",
  "OPENROUTER_API_KEY",
  "OPENCODE_ZEN_API_KEY",
  "CLOUDFLARE_API_TOKEN",
  "CLOUDFLARE_ACCOUNT_ID",
  "CLOUDFLARE_AI_GATEWAY_ID",
  "CLOUDFLARE_AI_GATEWAY_TOKEN",
  "CLOUDFLARE_AI_GATEWAY_LOG_PAYLOADS",
  "RAILWAY_TOKEN",
  "RAILWAY_API_TOKEN",
  "RAILWAY_ENVIRONMENT_ID",
  "RAILWAY_SANDBOX_REGION",
  "RAILWAY_SANDBOX_IDLE_TIMEOUT_MINUTES",
  "RAILWAY_SANDBOX_CHECKPOINT",
  "BETTER_AUTH_URL",
  "BETTER_AUTH_SECRET",
  "AUTH_CLIENT_ID",
  "AUTH_CLIENT_SECRET",
  "RELAY_MAINTAINER_SUBS",
  "GITHUB_OAUTH_CLIENT_ID",
  "GITHUB_OAUTH_CLIENT_SECRET",
  "GITHUB_SESSION_SECRET",
  "RELAY_PREVIEW_API_TOKEN",
  "RELAY_DEPLOYMENT_WEBHOOK_SECRET",
];

const productionConfig = defineConfig({
  worker: {
    exports: {
      AgentRoom: exports.durableObject({ storage: "sqlite" }),
      Sandbox: exports.durableObject({ state: "deleted" }),
    },
    name: workerName,
    compatibilityDate: "2026-08-25",
    compatibilityFlags: ["nodejs_compat", "global_fetch_strictly_public"],
    entrypoint: "src/worker.ts",
    observability: {
      enabled: true,
      redactQueryString: true,
      issues: { enabled: true },
      traces: { enabled: true, headSamplingRate: 0.1 },
    },
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    env: {
      OPENCODE_MODE: bindings.text("live"),
      OPENCODE_PROVIDER: bindings.text("zerorouter"),
      CLOUDFLARE_ACCOUNT_ID: bindings.text("d93c650f72e597f96785abba389b0ce4"),
      RELAY_PREVIEW_WORKER_NAME: bindings.text(workerName),
      OPENCODE_MODEL: bindings.text("zerorouter/auto"),
      OPENCODE_MODEL_ALLOWLIST: bindings.text("zerorouter/auto"),
      RAILWAY_ENVIRONMENT_ID: bindings.text("3b54bdba-5201-4a7a-8aaa-7bed41205a93"),
      RAILWAY_SANDBOX_REGION: bindings.text("us-west2"),
      RAILWAY_SANDBOX_IDLE_TIMEOUT_MINUTES: bindings.text("120"),
      GITHUB_OAUTH_CLIENT_ID: bindings.text("Ov23li43DfrritRncWry"),
      AUTH_DB: bindings.d1({ name: "relay-auth", id: process.env.RELAY_AUTH_DATABASE_ID }),
      BETTER_AUTH_URL: bindings.text("https://relay-multiplayer-agent.aranlucas.workers.dev"),
      AGENT_ROOMS: bindings.durableObject({
        worker: "relay-multiplayer-agent",
        exportName: "AgentRoom",
      }),
      ASSETS: bindings.assets(),
    },
  },
});

export default defineConfig((ctx) => {
  if (ctx.isPreview || ctx.mode === "relay-preview") {
    return {
      ...previewConfig,
      worker: { ...previewConfig.worker, entrypoint: "src/preview-worker.ts" },
    };
  }

  if (ctx.mode === "e2e") {
    return { ...e2eConfig, worker: { ...e2eConfig.worker, entrypoint: "e2e/worker.ts" } };
  }

  if (ctx.mode !== "development") {
    return productionConfig;
  }

  // Set variables replace the deployed values locally. Production secrets are
  // set on the deployed Worker instead.
  const localVariables = localVariableNames.filter((name) => process.env[name] !== undefined);

  return {
    ...productionConfig,
    worker: {
      ...productionConfig.worker,
      env: {
        ...productionConfig.worker.env,
        ...Object.fromEntries(localVariables.map((name) => [name, bindings.secret()])),
      },
    },
  };
});
