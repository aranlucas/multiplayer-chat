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
  for i in $(seq 120); do remember_tree "$app" || return 1; sleep 0.5; clean_env curl -q -sf -m 10 -o /dev/null "$URL/api/health" && { remember_tree "$app" || return 1; run_portless list --json | jq -er '.routes[].port' >> "$RUN/ports"; return $?; }; kill -0 $app || return 1; done; return 1
}
remember_tree() {
  local stamp snapshot
  stamp=$(LC_ALL=C ps -p "$1" -o lstart=) && [ -n "$stamp" ] || return 1
  stamp=$(printf '%s' "$stamp" | sed 's/ *$//')
  local prior; prior=$(awk -v p="$1" '$1==p {sub(/^[0-9]+ /,""); print; exit}' "$RUN/owned") || return 1
  [ -z "$prior" ] || [ "$prior" = "$stamp" ] || return 1
  printf '%s %s\n' "$1" "$stamp" >> "$RUN/owned" || return 1
  snapshot=$(LC_ALL=C command ps -ax -o pid=,ppid=,lstart=) || return 1
  printf '%s\n' "$snapshot" | awk -v root="$1" -v stamp="$stamp" '
    { parent[$1]=$2; pid=$1; sub(/^ *[0-9]+ +[0-9]+ +/, ""); sub(/ +$/, ""); birth[pid]=$0 }
    END { if (birth[root] != stamp) exit 1; for (id in parent) { p=id; while (p>1 && p!=root) p=parent[p]; if (p==root && id!=root) print id, birth[id] } }' >> "$RUN/owned"
}
start_proxy() {
  local proxy i
  (cd "$COPY" && run_portless proxy start --foreground -p "$PROXY_PORT") > "$EVIDENCE/proxy.log" 2>&1 & proxy=$!
  for i in $(seq 60); do remember_tree "$proxy" || return 1; if [ -s "$RUN/portless/proxy.pid" ] && run_portless doctor | grep -q 'PID file points to the responding proxy'; then return 0; fi; sleep 0.25; done
  return 1
}
launch() {
  [ -n "$RUN" ] && [ -n "$EVIDENCE" ] && grep -qs '"name": "relay-multiplayer-agent"' "$REPO/package.json" || { echo "STOP: not in the repository root, or no temporary folder"; return 1; }
  mkdir -p "$EVIDENCE" || return 1
  printf '%s\n' "$RUN" "$(cd "$EVIDENCE" && pwd -P)" > "$RUN/.verify-run" && : > "$RUN/ports" && : > "$RUN/owned" && mkdir "$RUN/home" "$COPY" || return 1
  SUMS=$(sum_sources "$REPO") && [ -n "$SUMS" ] && list_sources | tar -C "$REPO" -cf "$RUN/copy.tar" -T - && tar -xf "$RUN/copy.tar" -C "$COPY" || return 1
  (cd "$COPY" && clean_env pnpm install --frozen-lockfile && run_vite build && clean_env npm install --silent --prefix "$RUN/cli" @playwright/cli@0.1.27) > "$EVIDENCE/build.log" 2>&1 || return 1
  PROXY_PORT=$(unused_port) && [ -n "$PROXY_PORT" ] || return 1
  echo "$PROXY_PORT" > "$RUN/ports" || return 1
  start_proxy || return 1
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
inspect_run() {
  local processes folders
  processes=$(ps -ax -o pid=) && folders=$(lsof -a -u "$(id -u)" -d cwd -Fpn 2>/dev/null) &&
    printf '%s\n' "$processes" | grep -Eq "^ *$$ *$" && printf '%s\n' "$folders" | grep -Fxq "p$$" || { echo "STOP: incomplete process inspection"; return 1; }
}
same_process() {
  local current
  case "$1" in ''|*[!0-9]*|0|1) return 1;; esac
  current=$(LC_ALL=C command ps -p "$1" -o lstart=) && [ -n "$current" ] && [ "$(printf '%s' "$current" | sed 's/ *$//')" = "$2" ]
}
list_ours() {
  local pid stamp
  [ -f "$RUN/owned" ] && sort -u "$RUN/owned" > "$RUN/scan" || return 1
  while read -r pid stamp; do
    if same_process "$pid" "$stamp"; then printf '%s %s\n' "$pid" "$stamp"
    elif kill -0 "$pid" 2>/dev/null; then echo "STOP: changed or unknown identity $pid" >&2; return 1; fi
  done < "$RUN/scan"
}
signal_ours() {
  local pid stamp
  while read -r pid stamp; do
    if same_process "$pid" "$stamp"; then kill "-$1" "$pid" 2>/dev/null || return 1; fi
  done < "$RUN/live"
}
idle_run() {
  local folders
  folders=$(command lsof -a -u "$(id -u)" -d cwd -Fpn 2>/dev/null) && printf '%s\n' "$folders" | grep -Fxq "p$$" || return 1
  if printf '%s\n' "$folders" | grep '^n' | grep -Fq "n$RUN/"; then return 1; fi
  if printf '%s\n' "$folders" | grep -Fxq "n$RUN"; then return 1; fi
  env -i PATH="$PATH" HOME="$RUN/home" node --input-type=module -e '
    import { createServer } from "node:net";
    import { readFileSync } from "node:fs";
    import { once } from "node:events";
    for (const value of new Set(readFileSync(process.argv[1], "utf8").split("\n").filter(Boolean))) {
      for (const host of ["127.0.0.1", "::1"]) {
        const server = createServer().listen(Number(value), host);
        await once(server, "listening");
        const closed = once(server, "close");
        server.close();
        await closed;
      }
    }' "$RUN/ports"
}
own_run() {
  [ -n "$RUN" ] && [ "$RUN" != / ] && [ "$RUN" = "$(cd "$RUN" && pwd -P)" ] && [ -n "$EVIDENCE" ] && [ -d "$EVIDENCE" ] && [ -f "$RUN/.verify-run" ] && [ ! -L "$RUN/.verify-run" ] &&
    printf '%s\n' "$RUN" "$(cd "$EVIDENCE" && pwd -P)" | cmp -s - "$RUN/.verify-run" || { echo "STOP: wrong run or evidence folder"; return 1; }
}
clean_up() {
  local i session
  own_run && inspect_run && list_ours > "$RUN/live" || return 1
  if [ -f "$RUN/browser.json" ]; then
    for session in "${RUN##*/}-doctor" "${RUN##*/}-alice" "${RUN##*/}-bob" "${RUN##*/}-carol"; do
      (cd "$EVIDENCE" && env -i PATH="$PATH" HOME="$RUN/home" TMPDIR="${TMPDIR:-/tmp}" "$RUN/cli/node_modules/.bin/playwright-cli" -s="$session" close </dev/null) || return 1
    done
  fi
  for i in $(seq 24); do
    inspect_run && list_ours > "$RUN/live" || return 1
    [ -s "$RUN/live" ] || break
    if [ "$i" = 1 ]; then signal_ours TERM; elif [ "$i" = 21 ]; then signal_ours KILL; fi
    sleep 0.5
  done
  inspect_run && list_ours > "$RUN/live" && [ ! -s "$RUN/live" ] && idle_run || { echo "STOP: cannot confirm shutdown"; return 1; }
  own_run && echo "all processes stopped" || return 1
  rm -rf "${RUN:?}" && CHECKED= && echo "run folder removed" || { echo "STILL THERE: $RUN"; return 1; }
  [ -d "$EVIDENCE" ] && ls "$EVIDENCE" || return 1; echo "evidence: $EVIDENCE"; git -C "${REPO:?}" --no-pager status --short
}
clean_up
```

Launch records each server and its descendants. Cleanup checks their start times again before each signal and closes the named browser sessions. A remaining working directory or busy port blocks removal. Keep the evidence.

## Report

Give each step you ran, the line that proves it, the screenshot paths and the evidence path. Not covered, because they need accounts and a deployed site: real agent replies, sign-in, GitHub publishing and moving a room to a preview. Browsers other than Chrome and real phones were not covered either.
