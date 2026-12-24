# Relay

[![CI](https://img.shields.io/github/actions/workflow/status/aranlucas/multiplayer-chat/ci.yml?branch=main&label=CI)](https://github.com/aranlucas/multiplayer-chat/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

## Bring the whole room into the coding loop.

Relay is a multiplayer coding-agent room. Share one link, watch an ordered OpenCode event stream, steer the agent or queue the next turn, review permissions and diffs together, and publish an exact-commit preview or pull request from the same repository workspace.

![Relay desktop room](artifacts/relay-desktop-local.png)

![Relay mobile room](artifacts/relay-mobile-local.png)

Local product captures of the desktop and mobile room.

## How it works

- A Cloudflare Durable Object owns each room’s state, SQLite-backed event history and OpenCode Workerd host. Prompts can be sent immediately (**Steer**) or held for the next turn (**Queue**).
- A Railway Sandbox provides the persistent, isolated repository workspace used by shell/file tools. Sidequest identifies participants. GitHub OAuth is only for publishing pull requests and tracking deployments.
- Roles come from the server, never the browser. Only exact, case-sensitive Sidequest user IDs in `RELAY_MAINTAINER_SUBS` can start live rooms or maintain them. Whenever the live agent or a Railway sandbox can run, everyone must sign in to join, and only maintainers prompt, answer or pause the agent, approve its requests, or publish. Each pull-request push is an explicit maintainer action with their own GitHub account.
- Rooms are created explicitly with a random ID; visiting an unknown room link does not create one. The `/r/reconnect-loop` room linked from the landing page is a read-only demo.
- Preview handoff verifies the published commit and room protocol before activation, while participants continue using the existing room service.

## Run locally

Use the Node.js major in `.node-version` and the pnpm version pinned in `package.json`. The pinned `cf` CLI and Cloudflare Vite plugin are installed with the development dependencies.

```bash
corepack enable
pnpm install --frozen-lockfile
cp .dev.vars.example .dev.vars
pnpm dev
```

The Vite + Cloudflare plugin starts the local Worker and UI. The example variables select deterministic `simulation` mode, so a local room does not need ZeroRouter or Railway credentials. Open **https://relay-multiplayer-agent.localhost** (`pnpm dev` runs through [Portless](https://github.com/vercel-labs/portless) (a dev dependency); its first run may ask for `sudo` to bind port 443 and trust a local certificate) and choose **Start a thread** to create a room. In simulation without Railway, `RELAY_SIMULATION_GUEST_ROLE=maintainer` from the example variables gives signed-out guests maintainer controls.

To use the live OpenCode path, set `OPENCODE_MODE=live` and provide the matching provider key (`ZEROROUTER_API_KEY`, `OPENROUTER_API_KEY`, `OPENCODE_ZEN_API_KEY`, or `CLOUDFLARE_API_TOKEN`), a Railway token/API token, and `RAILWAY_ENVIRONMENT_ID`. `OPENCODE_MODEL` and `OPENCODE_MODEL_ALLOWLIST` select the permitted model IDs. Live mode and simulation with Railway require shared sign-in.

Opening a room does not start a Railway sandbox. The first workspace operation starts it. New sandboxes sleep after 10 idle minutes when the destruction timeout is longer than 10 minutes. Sleep preserves files but stops processes, so restart any background servers after waking. `RAILWAY_SANDBOX_IDLE_TIMEOUT_MINUTES` controls destruction (120 minutes by default).

### Sidequest sign-in

Public GitHub sign-in is gone. Every live participant needs a shared account. In the shared Auth checkout, an operator sets `D1_ACCOUNT_ID`, `D1_DATABASE_ID`, and `D1_API_TOKEN` for Auth and runs `pnpm run create-user member@example.test "Member"` per new user. Save the generated password securely. Use the shared user ID (`sub`) for each maintainer, including any former room creator who should retain control. Historical creator and participant IDs remain attribution only. Existing rooms, drafts and deployments need no conversion.

1. At [Create client](https://auth.aranlucas.workers.dev/account/operator), register a confidential web client per environment with HTTP Basic, authorization code, PKCE S256, scopes `openid profile email`, and no post-logout URL. Register `https://relay-multiplayer-agent.aranlucas.workers.dev/api/auth/callback/sidequest` for production only. Previews return to the control Worker. Offline local simulation needs no client. For authenticated development use a separate client with a trusted HTTPS tunnel or staging domain you control. Register its exact origin followed by `/api/auth/callback/sidequest`. Web clients cannot register loopback URLs.
2. Provision a separate Relay D1 database named `relay-auth` bound as `AUTH_DB`. Set `RELAY_AUTH_DATABASE_ID` to its ID in the control Worker's build environment. Apply `migrations/` before use with `pnpm exec cf d1 migrations apply "$RELAY_AUTH_DATABASE_ID"`. For local development export a separate UUID as `RELAY_AUTH_DATABASE_ID` in the shell used for both migration and dev server, and run `pnpm exec cf d1 migrations apply "$RELAY_AUTH_DATABASE_ID" --local --persist-to .cloudflare/state`.
3. Set Worker secrets `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET`, a fresh random `BETTER_AUTH_SECRET` (at least 32 bytes), and comma-separated `RELAY_MAINTAINER_SUBS`. The configured `BETTER_AUTH_URL` is the production origin. For local sign-in set these in `.dev.vars`, override the URL with the registered HTTPS origin and remove `RELAY_SIMULATION_GUEST_ROLE`. POST `/api/auth/logout` from the same origin to end the Relay session.
4. Keep `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET` and `GITHUB_SESSION_SECRET` for publishing. Maintainers reconnect GitHub after signing in. Old GitHub cookies confer no access.

Production uses [ZeroRouter](https://zerorouter.fly.dev) (`OPENCODE_PROVIDER=zerorouter`, model `zerorouter/auto`), which picks an available model for each request. ZeroRouter keeps a trace of each request, including room messages and code.

OpenRouter can optionally run through [Cloudflare AI Gateway](https://developers.cloudflare.com/ai-gateway/usage/providers/openrouter/). Set `CLOUDFLARE_AI_GATEWAY_ID` to an existing gateway slug and `CLOUDFLARE_ACCOUNT_ID` to its account ID; keep `OPENROUTER_API_KEY` and the `openrouter/` model IDs. For an authenticated gateway, also provide `CLOUDFLARE_AI_GATEWAY_TOKEN` as a secret with gateway Run permission. The example variables document these options. Invalid gateway configuration is reported by `/api/health` and rejected at runner initialization.

Gateway requests log usage metadata, skip response caching, and require provider credentials rather than falling back to Unified Billing. Prompt and response bodies are excluded from gateway logs by default. Set `CLOUDFLARE_AI_GATEWAY_LOG_PAYLOADS=true` to opt into payload logging. This integration tags traffic as `application=relay`; it does not attribute inference to individual participants. Content classification and task analysis may require payload logging and further gateway settings.

## Verify

```bash
pnpm check
```

CI uses the same command for lint, formatting, typechecking, Vitest, both builds and Chromium. [vitest.config.ts](vitest.config.ts) separates Node/UI tests from Workerd room and SDK integration tests, with remote bindings disabled. These checks do not establish live-service availability.

Run `pnpm test:e2e` for the Chromium regression suite. The runner downloads its pinned headless browser on first use. On a fresh Linux machine, install the system libraries first with `pnpm exec e2e-web install chromium --with-deps`.

For manual browser checks, `pnpm dev:e2e` starts a simulation server on port 5176. `pnpm cf-typegen` generates Worker types.

## Deploy

```bash
pnpm deploy
```

This builds the Worker and runs `cf deploy --prebuilt` with the generated `.cloudflare/output` build output. Cloudflare credentials and live-mode secrets must be configured in the target environment. Branch publication uses native [Worker Previews](https://developers.cloudflare.com/workers/previews/) under the same `relay-multiplayer-agent` Worker:

```bash
RELAY_BUILD_SHA="$(git rev-parse HEAD)" pnpm build:preview
GITHUB_SHA="$(git rev-parse HEAD)" pnpm exec cf previews deploy --prebuilt --mode relay-preview
```

Production, previews and browser tests use [cloudflare.config.ts](cloudflare.config.ts) to select the Worker by mode. Its Durable Object exports preserve the original migration history. Tag `v1` created SQLite-backed `AgentRoom`, `v2` added SQLite-backed `Sandbox`, and `v3` deleted `Sandbox`. Keep the deleted export when updating the Worker.

Production and previews share `vite.config.ts`. `pnpm build:preview` sets `CLOUDFLARE_PREVIEW_BUILD=true` to mark the build as a native Preview and uses mode `relay-preview` to select the Preview configuration. The generated `.cloudflare/output/v1/config.json` records these settings in `buildContext`.

The CLI names the Preview after the current Git or CI branch. On a detached checkout, pass `--preview-name <branch>`. The build embeds the commit SHA from `WORKERS_CI_COMMIT_SHA` or `RELAY_BUILD_SHA`. The deploy command passes the same SHA to `cf` through `GITHUB_SHA` so Cloudflare records it on the deployment.

For Relay branches in the connected repository, the control Worker polls Cloudflare for the published SHA. It verifies that the immutable deployment URL serves that SHA and the room protocol before announcing the Preview to the room. Configure `RELAY_PREVIEW_API_TOKEN` on the control Worker with Workers Scripts Read permission for its Cloudflare account.

Previews serve the UI and readiness endpoint, and participants continue connecting to the existing production room service. They do not bind an isolated `AGENT_ROOMS` namespace, so a handoff retains the room's participants, transcript, and unsent draft. Preview URLs are public unless Cloudflare Access is configured.

Configure Workers Builds on `relay-multiplayer-agent` as follows. The production build already creates the complete Worker and assets. Using `--prebuilt` deploys that output without running Vite a second time.

| Target              | Build command            | Deploy command                                                                                     |
| ------------------- | ------------------------ | -------------------------------------------------------------------------------------------------- |
| Production (`main`) | `pnpm run build`         | `pnpm exec cf deploy --prebuilt`                                                                   |
| Previews (enabled)  | `pnpm run build:preview` | `GITHUB_SHA="$WORKERS_CI_COMMIT_SHA" pnpm exec cf previews deploy --prebuilt --mode relay-preview` |

For an existing installation, roll out the updated control Worker with `RELAY_PREVIEW_API_TOKEN` before switching the Workers Builds Preview command. Apply the command to the Previews base settings and existing branch overrides that use the old publisher. Earlier builds can still report through the authenticated deployment callback during the transition.

## Product and architecture decisions

- [Product purpose and constraints](PRODUCT.md)
- [Design principles and interaction requirements](DESIGN.md)
- [Proposed feature roadmap](ROADMAP.md)
- [Cloudflare integration decisions and migration candidates](docs/cloudflare-announcement-review.md)
