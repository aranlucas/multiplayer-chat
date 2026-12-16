# Relay

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Repository-evidenced audience: people collaborating on software with a coding agent, sharing a room from desktop or mobile. Primary-user segmentation beyond that remains unconfirmed.

## Product Purpose

Bring the whole room into the coding loop. Participants share an ordered OpenCode event stream and a repository workspace, steer an active turn or queue a follow-up, review permissions and diffs, and hand off an exact-commit preview or pull request.

## Positioning

One room owns the event history, agent session and repository workspace. People can see and shape the same work rather than exchange separate agent transcripts.

## Operating Context

A browser link joins a room; when the live agent can run, participants sign in with GitHub first. The server assigns roles: a room's creator and allowlisted maintainers configure the public repository and model, steer the agent, review tool permission requests and publish changes, each push confirmed explicitly. Contributors follow the work, review the brief and record their feedback. Local deterministic simulation supports demonstrations without live provider credentials.

## Capabilities and Constraints

Preserve the room protocol, role permissions, preview readiness and exact-commit handoff, GitHub publication, Steer/Queue semantics, reconnect behavior and participant-scoped drafts. Live services depend on configured Cloudflare, Railway, model-provider and GitHub access; local tests do not prove those services are available. No pricing, customer or performance evidence is established.

## Brand Commitments

The existing name is Relay. The user explicitly authorized an ambitious creative redesign while preserving core behavior and accessibility. No palette or typeface was made binding.

## Evidence on Hand

README.md and src/client document the implemented product. artifacts contains local product captures. Landing demonstrations must be labeled illustrative; names, example prompts and completed changes are synthetic rather than customer claims.

## Product Principles

- Make shared progress and authority understandable.
- Keep important context and decisions available on small screens.
- Preserve drafts and explain recoverable failures.
- Show the mechanism before making broad claims.

## Accessibility & Inclusion

The task explicitly requires desktop/mobile, keyboard/touch, contrast/focus, error/empty/loading and reduced-motion verification. Preserve visible labels, semantic selection, permission scope and both decision controls.
