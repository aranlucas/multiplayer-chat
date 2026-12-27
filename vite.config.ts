import { existsSync, readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { cloudflare } from "@cloudflare/vite-plugin";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig(({ mode }) => ({
  // OpenCode's npm audit fetcher includes a CommonJS path helper in its
  // Workerd bundle. It is not used by Relay, but Cloudflare evaluates it at
  // startup, where ESM Workers intentionally do not expose these Node globals.
  define: {
    __dirname: JSON.stringify("/"),
    __filename: JSON.stringify("/index.js"),
    __RELAY_BUILD_SHA__: JSON.stringify(
      process.env.WORKERS_CI_COMMIT_SHA ?? process.env.RELAY_BUILD_SHA ?? "local-preview",
    ),
  },
  server: { host: "127.0.0.1" },
  plugins: [
    react(),
    // Concurrent end-to-end servers must not share an inspector port.
    cloudflare(mode === "e2e" ? { inspectorPort: false } : {}),
    {
      name: "relay:local-guest-access",
      apply: "serve",
      configResolved(config) {
        const vars = {
          ...process.env,
          ...parseEnv(existsSync(".dev.vars") ? readFileSync(".dev.vars", "utf8") : ""),
        };

        if (
          vars.RELAY_SIMULATION_GUEST_ROLE === "maintainer" &&
          (config.server.host !== "127.0.0.1" || "RELAY_MAINTAINERS" in vars || vars.AUTH_CLIENT_ID)
        ) {
          throw new Error("Guest administration requires loopback and no sign-in settings");
        }
      },
    },
  ],
  build: {
    minify: "terser",
    terserOptions: {
      compress: { passes: 2 },
      format: { comments: false },
    },
  },
}));
