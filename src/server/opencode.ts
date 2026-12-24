import type { AgentRoom } from "./agent-room";
import type { OpenCodeWorkerd } from "@opencode/sdk/workerd";
import type { OpenCodeModelOption } from "../shared/protocol";
import type { SharedAuthEnv } from "./shared-auth";
import type { GitHubOAuthEnv } from "./github-auth";
import type { RailwaySandboxEnv } from "./railway-sandbox";
import type { CloudflarePreviewEnv } from "./cloudflare-preview";
import {
  aiGatewayConfigurationError,
  openRouterGatewayConfiguration,
  type AIGatewayEnv,
} from "./ai-gateway";

export interface RoomEnv
  extends SharedAuthEnv, GitHubOAuthEnv, RailwaySandboxEnv, AIGatewayEnv, CloudflarePreviewEnv {
  OPENCODE_MODE: "simulation" | "live";
  OPENCODE_PROVIDER: "zerorouter" | "opencode-zen" | "openrouter" | "cloudflare-workers-ai";
  ZEROROUTER_API_KEY?: string;
  OPENCODE_ZEN_API_KEY?: string;
  OPENROUTER_API_KEY?: string;
  CLOUDFLARE_ACCOUNT_ID: string;
  CLOUDFLARE_API_TOKEN?: string;
  OPENCODE_MODEL: string;
  OPENCODE_MODEL_ALLOWLIST?: string;
  RELAY_DEPLOYMENT_WEBHOOK_SECRET?: string;
  RELAY_MAINTAINER_SUBS?: string;
  RELAY_SIMULATION_GUEST_ROLE?: string;
}

export interface WorkerEnv extends RoomEnv {
  AGENT_ROOMS: DurableObjectNamespace<AgentRoom>;
  ASSETS: Fetcher;
}

type ProviderConfiguration = NonNullable<OpenCodeWorkerd.Configuration["providers"]>[string];

const MUSE_SPARK_MODEL = "opencode/muse-spark-1.2-contributor-free";

const MUSE_SPARK_MODEL_NAME = "Muse Spark 1.2 Contributor Free";

const ZEROROUTER_AUTO_MODEL = "zerorouter/auto";

const ZEROROUTER_AUTO_MODEL_NAME = "ZeroRouter Auto";

// ZeroRouter reports this context window for `auto`, whichever model it picks.
const ZEROROUTER_AUTO_CONTEXT = 209_715;

const OPENROUTER_NEMOTRON_MODEL = "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free";

const OPENROUTER_NEMOTRON_MODEL_NAME = "NVIDIA Nemotron 3 Ultra (free)";

type OpenCodeConfigurationEnv = Pick<
  WorkerEnv,
  | "OPENCODE_PROVIDER"
  | "OPENCODE_MODEL"
  | "OPENCODE_MODEL_ALLOWLIST"
  | "ZEROROUTER_API_KEY"
  | "OPENCODE_ZEN_API_KEY"
  | "OPENROUTER_API_KEY"
  | "CLOUDFLARE_API_TOKEN"
  | "CLOUDFLARE_ACCOUNT_ID"
  | "CLOUDFLARE_AI_GATEWAY_ID"
  | "CLOUDFLARE_AI_GATEWAY_TOKEN"
  | "CLOUDFLARE_AI_GATEWAY_LOG_PAYLOADS"
>;

export function openCodeModelAllowlist(env: Pick<WorkerEnv, "OPENCODE_MODEL_ALLOWLIST">): string[] {
  return (env.OPENCODE_MODEL_ALLOWLIST ?? "")
    .split(",")
    .map((model) => model.trim())
    .filter((model, index, models) => Boolean(model) && models.indexOf(model) === index);
}

/** A room keeps its chosen model only while the deployment still allows it. */
export function roomOpenCodeModel(
  env: Pick<WorkerEnv, "OPENCODE_MODEL" | "OPENCODE_MODEL_ALLOWLIST">,
  stored: string | null,
): string {
  const allowlist = openCodeModelAllowlist(env);

  return stored && (!allowlist.length || allowlist.includes(stored)) ? stored : env.OPENCODE_MODEL;
}

export function configuredOpenCodeModels(
  env: RoomEnv,
  fallback = env.OPENCODE_MODEL,
): OpenCodeModelOption[] {
  const allowlist = openCodeModelAllowlist(env);

  return (allowlist.length ? allowlist : [fallback]).map((model) => ({
    id: model,
    name:
      model === ZEROROUTER_AUTO_MODEL
        ? ZEROROUTER_AUTO_MODEL_NAME
        : model === OPENROUTER_NEMOTRON_MODEL
          ? OPENROUTER_NEMOTRON_MODEL_NAME
          : model === MUSE_SPARK_MODEL
            ? MUSE_SPARK_MODEL_NAME
            : modelDisplayName(model),
    providerID: model.split("/", 1)[0] || "unknown",
    free: model.endsWith("-free") || model.endsWith(":free") || model === "opencode/big-pickle",
  }));
}

export function hasLiveOpenCode(env: RoomEnv) {
  return env.OPENCODE_MODE === "live" && !liveOpenCodeConfigurationError(env);
}

export function liveOpenCodeConfigurationError(env: RoomEnv): string | undefined {
  if (env.OPENCODE_MODE !== "live") {
    return undefined;
  }

  if (!env.RAILWAY_ENVIRONMENT_ID) {
    return "The Railway environment ID is not configured.";
  }

  if (!env.RAILWAY_TOKEN && !env.RAILWAY_API_TOKEN) {
    return "A Railway project or API token is not configured.";
  }

  if (env.OPENCODE_PROVIDER === "zerorouter" && !env.ZEROROUTER_API_KEY) {
    return "The ZeroRouter API key is not configured.";
  }

  if (env.OPENCODE_PROVIDER === "opencode-zen" && !env.OPENCODE_ZEN_API_KEY) {
    return "The OpenCode Zen API key is not configured.";
  }

  if (env.OPENCODE_PROVIDER === "openrouter" && !env.OPENROUTER_API_KEY) {
    return "The OpenRouter API key is not configured.";
  }

  if (env.OPENCODE_PROVIDER === "cloudflare-workers-ai" && !env.CLOUDFLARE_API_TOKEN) {
    return "The Cloudflare API token is not configured.";
  }

  return aiGatewayConfigurationError(env);
}

export function openCodeConfiguration(
  env: OpenCodeConfigurationEnv,
): OpenCodeWorkerd.Configuration {
  const gateway = openRouterGatewayConfiguration(env);
  const [modelProvider] = env.OPENCODE_MODEL.split("/", 1);

  const providers: Record<string, ProviderConfiguration> = {};

  if (env.OPENCODE_PROVIDER === "zerorouter" && env.ZEROROUTER_API_KEY) {
    providers[modelProvider] = {
      name: "ZeroRouter",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { apiKey: env.ZEROROUTER_API_KEY, baseURL: "https://zerorouter.fly.dev/v1" },
      // Rooms hold private repository code, so keep it out of ZeroRouter's traces.
      headers: { "x-zerorouter-omit-trace": "1" },
      models: {
        auto: {
          name: ZEROROUTER_AUTO_MODEL_NAME,
          capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
          limit: { context: ZEROROUTER_AUTO_CONTEXT },
        },
      },
    };
  }

  if (env.OPENCODE_PROVIDER === "opencode-zen" && env.OPENCODE_ZEN_API_KEY) {
    providers[modelProvider] = {
      settings: { apiKey: env.OPENCODE_ZEN_API_KEY },
    };
  }

  if (env.OPENCODE_PROVIDER === "openrouter" && env.OPENROUTER_API_KEY) {
    providers[modelProvider] = {
      settings: { apiKey: env.OPENROUTER_API_KEY, ...gateway?.settings },
    };

    if (gateway?.headers) {
      providers[modelProvider] = { ...providers[modelProvider], headers: gateway.headers };
    }
  }

  if (env.OPENCODE_PROVIDER === "cloudflare-workers-ai" && env.CLOUDFLARE_API_TOKEN) {
    providers[modelProvider] = {
      settings: {
        apiKey: env.CLOUDFLARE_API_TOKEN,
        accountId: env.CLOUDFLARE_ACCOUNT_ID,
      },
    };
  }

  if (
    modelProvider === "opencode" &&
    (env.OPENCODE_MODEL === MUSE_SPARK_MODEL ||
      openCodeModelAllowlist(env).includes(MUSE_SPARK_MODEL))
  ) {
    const modelID = MUSE_SPARK_MODEL.slice("opencode/".length);
    providers[modelProvider] = {
      ...providers[modelProvider],
      models: {
        ...providers[modelProvider]?.models,
        [modelID]: { name: MUSE_SPARK_MODEL_NAME },
      },
    };
  }

  if (
    modelProvider === "openrouter" &&
    (env.OPENCODE_MODEL === OPENROUTER_NEMOTRON_MODEL ||
      openCodeModelAllowlist(env).includes(OPENROUTER_NEMOTRON_MODEL))
  ) {
    const modelID = OPENROUTER_NEMOTRON_MODEL.slice("openrouter/".length);
    providers[modelProvider] = {
      ...providers[modelProvider],
      models: {
        ...providers[modelProvider]?.models,
        [modelID]: { name: OPENROUTER_NEMOTRON_MODEL_NAME },
      },
    };
  }

  return {
    default_agent: "build",
    permissions: [
      { action: "*", resource: "*", effect: "allow" },
      { action: "execute", resource: "*", effect: "deny" },
    ],
    providers,
    snapshots: false,
    watcher: {},
    formatter: false,
    lsp: false,
  };
}

function modelDisplayName(model: string) {
  const modelID = model.split("/").at(-1) ?? model;

  return modelID
    .replace(/:free$/, "-free")
    .split("-")
    .map((part) => {
      if (part === "mimo") {
        return "MiMo";
      }

      if (/^v\d/i.test(part)) {
        return part.toUpperCase();
      }

      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join(" ");
}
