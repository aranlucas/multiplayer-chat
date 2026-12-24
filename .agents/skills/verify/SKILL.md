---
name: verify
description: Verify Relay by running the room Worker and UI in offline simulation and joining one room from two browser contexts. Share a brief, a plan review and prompts, keep an unsent draft, reload, restart the server and check the phone tabs. Use before shipping a change to rooms, presence, the brief, prompts, the queue, reconnects or the UI; skip for docs-only or test-only changes.
---

# Verify Relay

`pnpm check` covers the suites. This runs the real room Worker (Durable Object and WebSocket) locally as two people. No secrets are needed. The `e2e` mode blocks all outside network, so the agent never answers here: a prompt is stored and shared, then the room says `External network disabled in browser regression worker`. That message and `Workspace error` are expected.

## Launch

```sh
OUT=$(mktemp -d); echo $OUT; URL=http://127.0.0.1:5186
pnpm install --frozen-lockfile
serve() { node_modules/.bin/vite --config vite.e2e.config.ts --mode e2e --host 127.0.0.1 --port 5186 --strictPort >> $OUT/app.log 2>&1 & echo $! > $OUT/app.pid; }
serve; curl -s --retry 60 --retry-delay 1 --retry-connrefused $URL/api/health; echo
pw() { (cd $OUT && npx -y @playwright/cli@latest -s=relay "$@"); }
tap() { pw --raw click "getByRole('button', { name: '$1' }).first()"; }
fill() { pw --raw fill "getByLabel('$1')" "$2"; }
look() { sleep 1; pw --raw eval '() => [document.querySelector(".sr-only[aria-live]"), document.querySelector(".transcript"), document.querySelector(".review-status"), ...document.querySelectorAll(".participant-row")].map(e => e?.innerText.replace(/\s+/g, " ")).join(" | ")'; }
```

Health must say `"opencodeMode":"simulation"`. Stop if it says `live`. A new shell needs the variables and functions again.

## Drive

```sh
# Alice opens a room, Bob joins the same link in a separate context
pw open "$URL/?name=Alice" && tap 'Start a thread' && sleep 2
ROOM=$(pw --raw eval '() => location.pathname' | tr -d '"'); echo $ROOM
pw tab-new "$URL$ROOM?name=Bob" --isolated-context=guest && look      # Alice and Bob are both listed
# Alice writes the brief; Bob sees it without a reload
pw tab-select 0 && tap 'Edit implementation brief' && fill 'Objective' 'Keep drafts across reconnects' && tap 'Save brief' && tap 'Start review'
pw tab-select 1 && look
# Bob approves the plan and sends a prompt; Alice sees both, in order
tap 'Approve' && fill 'Ask or steer the agent' 'Check the reconnect path' && pw press Enter
pw tab-select 0 && look && pw screenshot --filename=room.png
# An unsent draft and the room survive a reload, and the draft stays private
fill 'Ask or steer the agent' 'Unsent private draft' && pw --raw reload && sleep 1
pw --raw eval '() => document.querySelector("textarea[aria-label=\"Ask or steer the agent\"]").value' && look
pw tab-select 1 && pw --raw eval '() => document.querySelector("textarea[aria-label=\"Ask or steer the agent\"]").value'
# Restart the server: the room is still there and the next prompt reaches Alice
kill $(cat $OUT/app.pid); sleep 3; look; serve; sleep 12; look      # reconnecting, then the same room
fill 'Ask or steer the agent' 'After the restart' && pw press Enter
pw tab-select 0 && look
# Phone: tabs replace the side panels; true means no sideways scroll
pw resize 390 844 && tap 'People' && pw find 'Participants' && pw screenshot --filename=phone.png
pw --raw eval '() => document.documentElement.scrollWidth <= innerWidth'
pw console error && pw tab-select 1 && pw console error
```

After the restart Vite reloads both pages, so this proves the room was saved, not the app's own socket retry. Leaving cannot be checked here either: React's double mount in dev leaves a ghost connection, so a closed tab still looks online.

Open both screenshots.

Then try to break your change:

- Join a third context with the name Bob again. It must be a separate participant, not take over the first Bob.
- Edit the brief after it was approved. The approval must not carry over to the new text.
- Choose **Queue next** and send. Send a blank prompt, one with only spaces, and one with a `<b>` tag: it must show as text.
- **Record** a decision in one context while the other is typing a draft. The draft must stay.
- Open `/r/nope`: "This room does not exist", and no room is made. Open `/r/reconnect-loop`: a read-only demo with `Merged · r7`.

## Clean up

```sh
pw close; kill $(cat $OUT/app.pid)
```

## Report

Give each step you ran, the output that proves it, console errors, and the file paths in `$OUT`. Say that these were not verified, because they need credentials and a deployed site: real agent replies, sign-in, Railway workspaces, GitHub publishing and preview handoff. If the server failed, quote `$OUT/app.log`.
