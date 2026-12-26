---
name: verify
description: Verify Relay by running the built room Worker and UI in offline simulation and joining one room from two browsers. Share a brief and its review, send and queue prompts, keep an unsent draft, restart the server, and check the phone tabs. Use before shipping a change to rooms, presence, the brief, prompts, the queue, reconnects or the UI; skip for docs-only or test-only changes.
---

# Verify Relay

`pnpm check` covers the suites. This runs the built room Worker (Durable Object and WebSocket) as two people. No secrets are needed. The `e2e` mode blocks all outside network, so the agent never answers: a prompt is stored and shared, then the room says `External network disabled in browser regression worker`. That message and `Workspace error` are expected.

Run everything from the repository root in one zsh or bash shell. Needs `pnpm`, `npm`, `jq`, `lsof` and Google Chrome.

## Launch

The run builds a copy of your working tree, without ignored files, `.dev.vars` or `.env*`, in a folder of its own, with an empty home folder and none of your shell's variables. Runs use separate ports, storage and Worker registries. Only this step uses the network, for packages.

```sh
REPO=$PWD NAME=verify.multiplayer-chat URL= CHECKED= PROXY_PORT= SUMS= ROOM= EVIDENCE=${VERIFY_EVIDENCE:-$(mktemp -d)}
RUN=$(mktemp -d) && RUN=$(cd "$RUN" && pwd -P) || RUN=
COPY=$RUN/app
clean_env() { [ -n "$RUN" ] && env -i PATH="$PATH" HOME="$RUN/home" TMPDIR="${TMPDIR:-/tmp}" LANG=en_US.UTF-8 HUSKY=0 WRANGLER_SEND_METRICS=false CF_SEND_TELEMETRY=false CLOUDFLARE_CF_FETCH_ENABLED=false CLOUDFLARE_DEV_REGISTRY_PATH="$RUN/registry" PORTLESS_STATE_DIR="$RUN/portless" PORTLESS_HTTPS=0 PORTLESS_SYNC_HOSTS=0 PORTLESS_PORT="$PROXY_PORT" "$@" < /dev/null; }
list_sources() { (cd "${REPO:?}" && comm -23 <(git -c core.quotePath=false ls-files -co --exclude-standard | sort -u) <(git -c core.quotePath=false ls-files -d | sort -u) | grep -vE '(^|/)(\.env|\.dev\.vars)[^/]*$|^\.agents/skills/e2e$'); }
sum_sources() { list_sources | grep -vxF '.claude/skills/verify' | (cd "${1:?}" && [ "$(readlink .claude/skills/verify)" = ../../.agents/skills/verify ] && tr '\n' '\0' | xargs -0 shasum 2> /dev/null); }
unused_port() { node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})'; }
run_portless() { clean_env "$COPY/node_modules/.bin/portless" "$@"; }
run_vite() { clean_env node_modules/.bin/vite "$@" --config vite.e2e.config.ts --mode e2e; }
serve_copy() { cd "$COPY" && run_portless run --no-worktree --name "$NAME" node_modules/.bin/vite preview --config vite.e2e.config.ts --mode e2e; }
start_server() {
  local app i; serve_copy >> "$EVIDENCE/app.log" 2>&1 & app=$!
  for i in $(seq 120); do sleep 0.5; clean_env curl -q -sf -m 10 -o /dev/null "$URL/api/health" && { run_portless list --json | jq -er '.routes[].port' >> "$RUN/ports"; return $?; }; kill -0 $app || return 1; done; return 1
}
launch() {
  [ -n "$RUN" ] && [ -n "$EVIDENCE" ] && grep -qs '"name": "relay-multiplayer-agent"' "$REPO/package.json" || { echo "STOP: not in the repository root, or no temporary folder"; return 1; }
  mkdir -p "$EVIDENCE" || return 1
  printf '%s\n' "$RUN" "$(cd "$EVIDENCE" && pwd -P)" > "$RUN/.verify-run" && : > "$RUN/ports" && mkdir "$RUN/home" "$COPY" || return 1
  SUMS=$(sum_sources "$REPO") && [ -n "$SUMS" ] && list_sources | tar -C "$REPO" -cf "$RUN/copy.tar" -T - && tar -xf "$RUN/copy.tar" -C "$COPY" || return 1
  (cd "$COPY" && clean_env pnpm install --frozen-lockfile && run_vite build && clean_env npm install --silent --prefix "$RUN/cli" @playwright/cli@0.1.27) > "$EVIDENCE/build.log" 2>&1 || return 1
  PROXY_PORT=$(unused_port) && [ -n "$PROXY_PORT" ] || return 1
  echo "$PROXY_PORT" > "$RUN/ports" || return 1
  URL=http://$NAME.localhost:$PROXY_PORT; start_server
}
printf 'RUN=%q REPO=%q EVIDENCE=%q\n' "$RUN" "$REPO" "$EVIDENCE"; launch; echo "launch $?"
```

`launch 0` means that something answers; Doctor proves that it is this app. Otherwise read `build.log` and `app.log` in `$EVIDENCE`, clean up and stop. After an edit: Clean up, then Launch, Helpers and Doctor again.

## Helpers

Paste [the shared helpers](features/README.md#helpers) in the same shell before Doctor.

## Doctor

```sh
checks() {
  local proxy route server assets="$COPY/.cloudflare/output/v1/workers/default/assets"
  run_portless doctor > "$EVIDENCE/portless.txt" && grep -q "PID file points to the responding proxy" "$EVIDENCE/portless.txt" && proxy=$(lsof -nP -t -iTCP:"$PROXY_PORT" -sTCP:LISTEN | sort -u) && [ -n "$proxy" ] && [ "$proxy" = "$(cat "$RUN/portless/proxy.pid")" ] && echo "proxy is ours" &&
    route=$(run_portless list --json | jq -er --arg h "$NAME.localhost" '.routes[] | select(.hostname == $h) | "\(.pid) \(.port)"') && ps -ww -o command= -p "${route% *}" | grep -qF "$RUN/" && echo "route is ours" &&
    echo "${route#* }" >> "$RUN/ports" && server=$(lsof -nP -t -iTCP:"${route#* }" -sTCP:LISTEN) && [ -n "$server" ] && [ "$(lsof -nP -a -p "$server" -d cwd -Fn | grep '^n')" = "n$COPY" ] && echo "server runs in the copy" &&
    [ "$(lsof -nP -iTCP:"${route#* },$PROXY_PORT" -sTCP:LISTEN -Fn | grep '^n' | sort -u | grep -vE '^n(127\.0\.0\.1|\[::1\]):' | wc -l | tr -d ' ')" = 0 ] && echo "servers listen on this machine only" &&
    [ -s "$assets/index.html" ] && clean_env curl -q -sf -m 10 "$URL/" | cmp - "$assets/index.html" && echo "server has this build" &&
    [ -n "$SUMS" ] && [ "$SUMS" = "$(sum_sources "$REPO")" ] && [ "$SUMS" = "$(sum_sources "$COPY")" ] && echo "build is current" &&
    [ "$(clean_env curl -q -sf -m 10 "$URL/api/health" | jq -r '"\(.service) \(.opencodeMode)"')" = "relay-multiplayer-agent simulation" ] && echo "agent is simulated" &&
    printf '{"browser":{"isolated":true,"launchOptions":{"args":["--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE *.localhost"]}}}' > "$RUN/browser.json" &&
    raw_browser doctor open --config="$RUN/browser.json" "$URL/" > /dev/null && [ "$(raw_browser doctor --raw eval '() => location.origin + " " + document.title')" = "\"$URL Relay · Shared coding agent\"" ] && raw_browser doctor close > /dev/null && echo "browser shows it"
}
doctor() { CHECKED=; checks > "$EVIDENCE/doctor.txt" 2>&1 && CHECKED=1; cat "$EVIDENCE/doctor.txt"; [ -n "$CHECKED" ] || { echo "STOP: Doctor failed after the last line above"; return 1; }; }
doctor
```

Expect eight lines. The checks stop at the first that fails, and every later step refuses to run until all have passed.

## Drive

[features/README.md](features/README.md) lists each feature. Run the files your change touches, or all five for a change to shared code, dependencies or the build.

## Evidence

Everything goes in `$EVIDENCE`, outside the repository. Open every screenshot: text checks also pass on a page with a broken layout.

## Clean up

In a new shell, paste the `RUN=… REPO=… EVIDENCE=…` line that Launch printed first.

```sh
list_ours() {
  local processes folders
  processes=$(cd / && ps -axww -o pid=,ppid=,command=) && folders=$(cd / && lsof -a -u "$(id -u)" -d cwd -Fpn 2> /dev/null) || { echo "STOP: process listing failed" >&2; return 1; }
  printf '%s\n' "$processes" "== folders" "$folders" | (cd / && RUN=${RUN:?} ME=$$ awk '
    /^== folders$/ { folders = 1; next }
    !folders { pid = $1; parent[pid] = $2; sub(/^ *[0-9]+ +[0-9]+ /, ""); command[pid] = $0; if (index($0, ENVIRON["RUN"] "/")) hit[pid] = 1; next }
    /^p/ { pid = substr($0, 2); folder[pid] = 1 }
    /^n/ && index(substr($0, 2) "/", ENVIRON["RUN"] "/") == 1 { hit[pid] = 1 }
    END { me = ENVIRON["ME"]; if ((me in command) + (me in folder) < 2) exit 1; for (pid in hit) mine[pid] = command[pid] != command[me] || parent[pid] == 1 || ((me in hit) == 0 && command[parent[pid]] == command[me]); for (p = me; p > 1; p = parent[p]) mine[p] = 0; for (pid in mine) if (mine[pid]) print pid }')
}
own_run() {
  [ -n "$RUN" ] && [ "$RUN" != / ] && [ "$RUN" = "$(cd "$RUN" && pwd -P)" ] && [ -n "$EVIDENCE" ] && [ -d "$EVIDENCE" ] && [ -f "$RUN/.verify-run" ] && [ ! -L "$RUN/.verify-run" ] &&
    printf '%s\n' "$RUN" "$(cd "$EVIDENCE" && pwd -P)" | cmp -s - "$RUN/.verify-run" || { echo "STOP: wrong run or evidence folder"; return 1; }
}
clean_up() {
  local left i ports listeners
  own_run && left=$(list_ours) || return 1
  if [ -n "$left" ]; then
    printf '%s\n' "$left" | xargs kill 2> /dev/null
    for i in $(seq 20); do left=$(list_ours) || return 1; [ -z "$left" ] && break; sleep 0.5; done
    if [ -n "$left" ]; then printf '%s\n' "$left" | xargs kill -9 2> /dev/null; sleep 0.5; fi
  fi
  left=$(list_ours) && [ -z "$left" ] || { echo "STOP: cannot confirm shutdown" "$left"; return 1; }
  ports=$(sort -un "$RUN/ports") || return 1
  listeners=$(lsof -nP -p "$$" -iTCP -sTCP:LISTEN -Fn 2> /dev/null) || return 1
  if [ -n "$ports" ] && printf '%s\n' "$listeners" | awk -F: '/^n.*:[0-9]+$/ {print $NF}' | grep -Fx "$ports"; then echo "Port still in use"; return 1; fi
  own_run && echo "all processes stopped" || return 1
  rm -rf "${RUN:?}" && CHECKED= && echo "run folder removed" || { echo "STILL THERE: $RUN"; return 1; }
  [ -d "$EVIDENCE" ] && ls "$EVIDENCE" || return 1; echo "evidence: $EVIDENCE"; git -C "${REPO:?}" --no-pager status --short
}
clean_up
```

`list_ours` finds processes by the run folder's unique name, in their command or as their working folder, so this also works after a crash or Ctrl-C. It fails when `ps` or `lsof` does not show this shell itself, as in a sandbox that blocks them. Keep `$EVIDENCE`. The checkout must show only your own changes.

## Report

Give each step you ran, the line that proves it, the screenshot paths and the evidence path. Not covered, because they need accounts and a deployed site: real agent replies, sign-in, GitHub publishing and moving a room to a preview. Browsers other than Chrome and real phones were not covered either.
