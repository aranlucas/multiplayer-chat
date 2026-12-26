# Reconnecting

When the server or someone's connection goes away, the page says so, comes back by itself, and nothing is lost. The room is stored on the server.

## Sub-features

- The page shows that it is reconnecting, and recovers without a reload
- Prompts and drafts are still there
- Someone who leaves is shown as away, and catches up on return

## How to get to it (user POV)

Close the laptop, or lose the network, and come back to the open room.

## Driving it with playwright-cli

Preconditions: Doctor passed.

Fill a room, mark Alice's page to notice a reload, and stop the server.

```sh
start_room alice Alice; join_room bob Bob; send_prompt bob 'Before the restart'
becomes "Alice reads" "Before the restart" texts alice '.event-prompt p'
write_in alice 'Ask or steer the agent' 'Half a sentence'; act alice eval '() => { window.samePage = true; }'
stop_server() { local wrapper i stamp; passed && wrapper=$(run_portless list --json | jq -er --arg h "$NAME.localhost" '.routes[] | select(.hostname == $h).pid') && stamp=$(awk -v p="$wrapper" '$1==p {sub(/^[0-9]+ /,""); print; exit}' "$RUN/owned") && [ -n "$stamp" ] && [ "$(LC_ALL=C command ps -p "$wrapper" -o lstart= | sed 's/ *$//')" = "$stamp" ] && kill "$wrapper" && for i in $(seq 40); do checked_http -sf -m 5 -o /dev/null "$URL/api/health" || { echo "server stopped"; return 0; }; sleep 0.25; done; echo "FAILED: the server still answers"; return 1; }
stop_server && becomes "Alice's status" "Reconnecting" texts alice '.agent-state'
```

Start it again on the same stored data. Both pages must come back by themselves, and Alice's next prompt must reach Bob.

```sh
passed && start_server; becomes "both are back" "Alice, Bob" people alice; becomes "same for Bob" "Alice, Bob" people bob
equal "without a reload" "$(read_page alice '() => String(window.samePage)')" true; becomes "Alice's text" "Half a sentence" draft_of alice
send_prompt alice 'After the restart'; becomes "Bob reads" "Before the restart / After the restart" texts bob '.event-prompt p'
```

Bob leaves. Alice sees it, and works on. Bob comes back in the same browser and gets a summary of what he missed.

```sh
act bob goto about:blank; becomes "Bob left" "Alice, Bob (away)" people alice
press_button alice 'Record'; act alice fill "locator('.decision-form textarea').first()" 'Decided without Bob'; press_button alice 'Record decision'; becomes "decision" "Decided without Bob" texts alice '.decision-card p'
act bob goto "$URL$ROOM?name=Bob"; becomes "Bob is back" "Alice, Bob" people alice
becomes "Bob's summary has it" true read_page bob '() => String(document.querySelector(".catch-up")?.innerText.includes("Decided without Bob"))'
act bob screenshot --filename=catch-up-desktop.png
```

## Gotchas

- `start_server` comes from Launch. The new server has the same address, since the proxy keeps running.
- The browser console lists failed requests while the server is down. Do not use `stayed_quiet` here.
