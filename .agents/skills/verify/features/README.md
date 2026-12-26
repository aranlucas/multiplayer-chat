# Feature map

| Feature                                     | Run it for a change to                                         |
| ------------------------------------------- | -------------------------------------------------------------- |
| [Entering a room](enter-a-room.md)          | landing page, room creation, room links, participants          |
| [Planning together](plan-together.md)       | the brief, its review, decisions                               |
| [Prompts and drafts](prompts-and-drafts.md) | composer, transcript, queue, draft storage                     |
| [Reconnecting](reconnect.md)                | WebSocket, presence, stored room state, catch-up               |
| [Phone](phone.md)                           | layout, styles, the tabs below 900 px                          |

**Before each file:** Launch from [SKILL.md](../SKILL.md), Helpers below, then Doctor from the skill, in the same shell. The files run in any order and more than once.

**Proof:** a step counts when its `ok` line shows the expected value in the other person's browser. A line that starts with `FAILED:` or `STOP` is a finding.

## Helpers

```sh
passed() { [ -n "$CHECKED" ] || { echo "STOP: Doctor has not passed" >&2; return 1; }; }
checked_http() { passed && clean_env curl -q "$@"; }
equal() { passed || return 1; [ "$2" = "$3" ] && echo "ok $1: $2" || { echo "FAILED: $1 is '$2', not '$3'"; return 1; }; }
raw_browser() { local who=$1; shift; (cd "${EVIDENCE:?}" && clean_env "$RUN/cli/node_modules/.bin/playwright-cli" -s="${RUN##*/}-$who" "$@"); }
pw() { passed && raw_browser "$@"; }
act() { local who=$1 out; shift; out=$(pw "$who" --raw "$@" 2>&1) || { echo "FAILED: $who $*"; echo "$out" | head -8; return 1; }; }
read_page() { local result; result=$(pw "$1" --raw eval "$2") && printf '%s\n' "$result" | jq -er 'if . == false then "false" else . end'; }
press_button() { act "$1" click "getByRole('button', { name: '$2' }).first()"; }
write_in() { act "$1" fill "getByLabel('$2')" "$3"; }
send_prompt() { write_in "$1" 'Ask or steer the agent' "$2" && act "$1" press Enter; }
arrive() { passed && { raw_browser "$1" close > /dev/null 2>&1; act "$1" open --config="$RUN/browser.json" "$2" && act "$1" resize 1440 1000; }; }
start_room() { ROOM=; arrive "$1" "$URL/?name=$2" && press_button "$1" 'Start a thread' && act "$1" run-code 'async page => { await page.waitForURL(/\/r\/session-/, { timeout: 20000 }); }' && ROOM=$(read_page "$1" '() => location.pathname') && echo "room $ROOM"; }
join_room() { [ -n "$ROOM" ] || { echo "STOP: no room"; return 1; }; arrive "$1" "$URL$ROOM?name=$2"; }
texts() { read_page "$1" "() => [...document.querySelectorAll('$2')].map(e => e.innerText.replace(/\s+/g, ' ').trim()).join(' / ')"; }
people() { read_page "$1" '() => [...document.querySelectorAll(".participant-row")].map(e => e.querySelector(".participant-name").innerText.trim() + (e.querySelector(".online") ? "" : " (away)")).sort().join(", ")'; }
draft_of() { read_page "$1" '() => document.querySelector("textarea[aria-describedby=composer-char-count]").value'; }
becomes() { local label=$1 want=$2 got end=$((SECONDS + 10)); shift 2; passed || return 1; while :; do got=$("$@") || { echo "FAILED: $label"; return 1; }; [ "$got" = "$want" ] || [ $SECONDS -ge $end ] && break; sleep 0.25; done; equal "$label" "$got" "$want"; }
stayed_quiet() {
  local requests errors seen
  requests=$(pw "$1" --raw requests --static) && errors=$(pw "$1" --raw console error) && seen=$(printf '%s\n' "$requests" | grep -oE '(https?|wss?)://[^ ]+') || { echo "FAILED: $1 browser logs"; return 1; }
  equal "$1 asked other hosts for" "$(printf '%s\n' "$seen" | grep -vF "$URL/")" "" && equal "$1 page errors" "$(printf '%s\n' "$errors" | grep '^\[ERROR\]')" ""
}
```

The first word after most helpers is who acts: `alice` and `bob` each have their own browser with empty storage. `start_room` and `join_room` begin afresh, so the features run in any order. `becomes LABEL EXPECTED COMMAND…` waits up to ten seconds for a value: `texts WHO CSS`, `people WHO` or `draft_of WHO`. Any `FAILED:` line is a finding.
