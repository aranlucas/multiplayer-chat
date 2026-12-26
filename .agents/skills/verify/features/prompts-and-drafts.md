# Prompts and drafts

Anyone in the room can steer the agent now or queue the next prompt. All prompts appear for everyone, in order. Text that was not sent stays private and survives a reload.

## Sub-features

- Send now, queue next
- Blank text is not sent; markup shows as text
- An unsent draft survives a reload and is private

## How to get to it (user POV)

The text box at the bottom of the room. Enter sends; **Queue next** changes when it runs.

## Driving it with playwright-cli

Preconditions: Doctor passed.

Both send a prompt. One holds markup, which must show as text. Spaces alone must not be sent.

```sh
start_room alice Alice; join_room bob Bob
send_prompt bob 'Check the reconnect path'; becomes "first prompt" "Check the reconnect path" texts alice '.event-prompt p'
send_prompt alice '   '; send_prompt alice 'Use <b>bold</b> text'
for who in alice bob; do becomes "$who sees in order" "Check the reconnect path / Use <b>bold</b> text" texts $who '.event-prompt p'; done
press_button bob 'Queue next'; send_prompt bob 'Then write a test'
becomes "queued" "QUEUED" texts alice '.event-prompt .queue-label'
```

Alice types and reloads. Her text is still there, and Bob never sees it.

```sh
write_in alice 'Ask or steer the agent' 'Unsent private draft'; act alice reload
becomes "after the reload" "Unsent private draft" draft_of alice
becomes "the room after the reload" "Check the reconnect path / Use <b>bold</b> text / Then write a test" texts alice '.event-prompt p'
equal "Bob's box" "$(draft_of bob)" ""; equal "Bob's page has it" "$(read_page bob '() => document.body.innerText.includes("Unsent private draft")')" false
act alice screenshot --filename=prompts-desktop.png
stayed_quiet alice; stayed_quiet bob
```

## Gotchas

- After each prompt the room adds a line about the disabled network. Real replies need a provider key.
