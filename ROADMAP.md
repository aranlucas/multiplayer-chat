# Relay feature roadmap

Updated 2026-12-24. Proposed collaboration features after Digits/MCP priorities.
The value to evaluate is shared understanding and a completed change, not more
agent activity or a longer transcript.

## Shipped in simulation

- **Catch up when joining a busy room.** "What you missed" shows the objective,
  decisions, requests still waiting, changed files, who did what and what the
  agent is doing now, linked to the events behind them. It states its event
  boundary, counts later events until the reader adds them, and starts from
  where a returning person left off on that browser. It is derived in the
  client from structured room records, so it leaves out anything only written
  in messages, says when older history is not loaded, and says that commands
  may have changed files it cannot list.
  Still open: the pilot below, and a "last seen" that follows a person across
  devices.

## Ordered releases

1. **Agree on the next change.** Add a concise shared task card with acceptance
   criteria and a visible history of approved changes to the plan.
   Acceptance: participants can distinguish a suggestion, queued prompt and
   accepted direction; edits do not silently authorize tools or publication;
   overlapping edits resolve against a known revision.
2. **Make work limits and stopping understandable.** Display supported turn,
   time and usage limits plus a clear stop/recovery path. Acceptance: unknown
   provider cost stays unknown; stopping prevents new work where the runtime
   guarantees it and reports already-started external effects accurately.
   Do not claim a hard cost ceiling from incomplete telemetry.
3. **Hand off a finished change with its evidence.** Package the existing diff,
   selected revision, check results and remaining limitations into a compact
   review view. Acceptance: tests refer to the exact reviewed revision, newer
   workspace edits remain visible, and preview readiness is not treated as
   approval to merge. Reuse existing publication and draft-handoff contracts.

## First slice and evidence

The late-join catch-up view runs in simulation. Next is a deliberately
configured pilot with two participants. Compare time to understand the task,
clarification messages and mistaken actions with reading the raw transcript.
Keep code, credentials and prompt contents out of aggregate product analytics.

Follow [project gates](AGENTS.md), including the two-participant deployed flow
for multiplayer changes. Prefer existing room state and events over a parallel
coordination service.
