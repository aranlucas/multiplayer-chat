# Working on Relay

- Verify with `pnpm check` (about 40 seconds with Chromium installed). It excludes live OpenCode, Railway, authentication, GitHub publication and deployed previews.
- Fix the cause of lint failures. Do not weaken the policy, add blanket suppressions, or introduce `any`, `as never` or double casts. Keep unavoidable external-data assertions at a named boundary and validate untrusted input at runtime with `zod`. Existing test doubles are not a pattern for production code.
- Handle rejected promises where work starts; `void` does not handle rejection. UI event handlers must surface failures or call an operation that does.
- Do not restart network operations on unrelated room snapshots or draft edits.
- Capture file contents and their revision together before asynchronous publication. Protect concurrent publication, preserve newer workspace edits, and verify deployment readiness against the exact published SHA.
- Do not grow `agent-room.ts` with unrelated helpers; extract a focused module for a new responsibility.
- Add regression tests for defects, including failure and concurrency paths. For multiplayer changes, run `pnpm test:e2e`. When authorized, also verify simultaneous participants and preview handoff with an unsent draft on a deployed site.
- Keep the deleted `Sandbox` Durable Object export when updating the Worker; it preserves the migration history.
- A new script (`scripts/`, `bin/`, `tools/`, root scripts, or a package script that runs one) is the last resort. First try a flag of a tool already in use, then its declarative config, a maintained plugin, a one-line package script, or a test in the existing runner. A custom script's first comment names the native option that could not do it and why. It has a test, and its PR quotes that comment.
- For general-purpose code, use a well-maintained, typed library, starting with existing dependencies. A PR that adds a dependency says why; a PR that hand-writes what a library covers names the library and why it did not fit.
- Each test names a specific behavior, a credible mistake it catches, and an independently justified expected result. Test contracts, not internal structure, and do not repeat implementation logic in assertions or mocks.
- Never delete or weaken a failing test just to make the suite pass.
