import { bindings, defineConfig, exports } from "cf/config";

export default defineConfig({
  worker: {
    name: "relay-room-regression",
    compatibilityDate: "2026-08-25",
    compatibilityFlags: ["nodejs_compat", "fetch_redirect_error"],
    entrypoint: "room-worker.ts",
    exports: { AgentRoom: exports.durableObject({ storage: "sqlite" }) },
    env: {
      AGENT_ROOMS: bindings.durableObject({
        worker: "relay-room-regression",
        exportName: "AgentRoom",
      }),
      OPENCODE_MODE: bindings.text("simulation"),
      OPENCODE_PROVIDER: bindings.text("opencode-zen"),
      OPENCODE_MODEL: bindings.text("opencode/test-model"),
      CLOUDFLARE_ACCOUNT_ID: bindings.text("synthetic-local"),
      // Sign-in through a mock of the shared auth (fixtures/mock-shared-auth.ts), never the real one.
      AUTH_DB: bindings.d1({ name: "relay-auth-regression" }),
      AUTH_CLIENT_ID: bindings.text("relay-test-client"),
      AUTH_CLIENT_SECRET: bindings.text("relay-test-client-secret"),
      BETTER_AUTH_SECRET: bindings.text("synthetic-better-auth-secret-for-regression-tests"),
      BETTER_AUTH_URL: bindings.text("https://relay.example"),
      RELAY_MAINTAINER_SUBS: bindings.text("first,owner"),
      // Synthetic GitHub OAuth settings for the pull-request publishing connection.
      GITHUB_OAUTH_CLIENT_ID: bindings.text("synthetic-client"),
      GITHUB_OAUTH_CLIENT_SECRET: bindings.text("synthetic-client-secret"),
      GITHUB_SESSION_SECRET: bindings.text("synthetic-session-secret"),
    },
  },
});
