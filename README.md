# Relay

[![CI](https://img.shields.io/github/actions/workflow/status/aranlucas/multiplayer-chat/ci.yml?branch=main&label=CI)](https://github.com/aranlucas/multiplayer-chat/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

[Open Relay](https://relay.lucasarango.space/)

Invite teammates into a shared OpenCode session. Anyone in the room can follow edits, queue a turn, review permissions and inspect a diff before publishing a preview or pull request. A Cloudflare Durable Object holds each room and its copy of the repository.

![Three colorful cursors follow branching paths across a blue background.](public/cover.jpg)

<details>
<summary>See the desktop and mobile rooms</summary>

![Relay desktop room](artifacts/relay-desktop-local.png)

![Relay mobile room](artifacts/relay-mobile-local.png)

</details>

## Run locally

Use the Node.js major in `.node-version` and the pnpm version pinned in `package.json`.

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm dev
```

`pnpm dev` checks [.env.schema](.env.schema) with [Varlock](https://varlock.dev) and gets the development secrets from the `/multiplayer-chat` folder of our self-hosted Infisical, using a login in the macOS Keychain (set up in the homelab repo). Without that login, start with `NO_INFISICAL=true pnpm dev`. Values in the environment or an ignored `.env.local` win. Unset Worker variables keep their values from `cloudflare.config.ts`.

Open **https://relay-multiplayer-agent.localhost** and choose **Start a thread**. [Portless](https://github.com/vercel-labs/portless) may ask for `sudo` on first run to bind port 443 and trust a local certificate. The defaults use `simulation` mode, which needs no credentials. Signed-out guests get maintainer controls unless `AUTH_CLIENT_ID` is set; with it, starting a thread needs sign-in (see Live mode). `NO_INFISICAL=true pnpm dev` skips sign-in.

Run `pnpm check` for the CI checks. On a fresh Linux machine, first run `pnpm exec e2e-web install chromium --with-deps`.

## Live mode

Set `OPENCODE_MODE=live` and a provider key; `.env.schema` lists the options.

The agent works on the repository's text files in the room's own storage: up to 5,000 files and 20 MB, with larger files (over 500 KB), binaries and symbolic links left out. Its shell is [just-bash](https://github.com/vercel-labs/just-bash), which has text and file commands such as `rg`, `sed` and `find`. It can't run git, Node.js, package managers, builds or tests, so rely on the pull request's CI for those.

ZeroRouter, the production provider, keeps a trace of each request, including room messages and code. Cloudflare AI Gateway logs exclude prompt and response bodies unless `CLOUDFLARE_AI_GATEWAY_LOG_PAYLOADS=true`.

Live mode requires everyone to sign in with a shared account:

1. At [Create client](https://auth.lucasarango.space/account/operator), register a confidential web client per environment with HTTP Basic, authorization code, PKCE S256, scopes `openid profile email`, no post-logout URL, and callback `<origin>/api/auth/callback/sidequest`. Register both `https://relay.lucasarango.space/api/auth/callback/sidequest` and `https://relay-multiplayer-agent.aranlucas.workers.dev/api/auth/callback/sidequest`. Keep the original Worker URL in `BETTER_AUTH_URL` so sign-in can return to the host where it started. Loopback URLs are not allowed, so local sign-in needs an HTTPS tunnel or staging domain.
2. Create a D1 database named `relay-auth`, bound as `AUTH_DB`. Set `RELAY_AUTH_DATABASE_ID` to its ID in the build environment and run `pnpm exec cf d1 migrations apply "$RELAY_AUTH_DATABASE_ID"`. Locally, export a separate UUID for both the migration and dev server, and add `--local --persist-to .cloudflare/state`.
3. Set the secrets `AUTH_CLIENT_ID`, `AUTH_CLIENT_SECRET`, `BETTER_AUTH_SECRET` (random, at least 32 bytes), and `RELAY_MAINTAINER_SUBS`, the comma-separated user IDs that may start and maintain live rooms. Locally, add them to Infisical or `.env.local`, and set `BETTER_AUTH_URL` to the registered origin.
4. To publish pull requests, set `GITHUB_OAUTH_CLIENT_ID`, `GITHUB_OAUTH_CLIENT_SECRET`, and `GITHUB_SESSION_SECRET`.

## Deploy

`pnpm deploy` builds and deploys the Worker. Configure Workers Builds on `relay-multiplayer-agent` as follows:

| Target              | Build command            | Deploy command                                                                                     |
| ------------------- | ------------------------ | -------------------------------------------------------------------------------------------------- |
| Production (`main`) | `pnpm run build`         | `pnpm exec cf deploy --prebuilt`                                                                   |
| Previews (enabled)  | `pnpm run build:preview` | `GITHUB_SHA="$WORKERS_CI_COMMIT_SHA" pnpm exec cf previews deploy --prebuilt --mode relay-preview` |

Set `RELAY_PREVIEW_API_TOKEN` on the control Worker with Workers Scripts Read permission so it can verify previews. Previews connect to the production room service, and their URLs are public unless Cloudflare Access is configured.
