@AGENTS.local.md

# Agents

## Tooling & Fast Feedback

- Install pinned tools, dependencies, local overrides, and Git hooks with
  `task init`.
- Use project `task` targets instead of reconstructing commands. Invoke managed
  tools via `mise exec <tool> -- <cmd>` (or `mise exec -- <cmd>`).
- Use the smallest verification loop that covers the change:

| Change                                        | Run                    |
| --------------------------------------------- | ---------------------- |
| Before every commit (staged files only)       | `task check:staged`    |
| TypeScript, JSON, or shell scripts            | `task check:scripts`   |
| YAML or Markdown docs                         | `task check:format`    |
| Type checking                                 | `task typecheck`       |
| Unit, storage conformance, and recovery tests | `task test`            |
| Full local and CI gate                        | `task ci`              |
| Linux CI parity (typecheck + tests in Docker) | `task ci:linux`        |
| Gracefully restart the running local agent    | `task service:restart` |

- Format with `task fix`. Use Conventional Commits (`type(scope): summary`),
  enforced by `lefthook`.

## Restarting the Running Agent

After every code or configuration change that affects the running agent is
merged into `main` (once checks and tests pass), gracefully restart the local
service from the primary checkout so all latest changes take effect immediately:

- Run `task service:restart`. It sends `SIGTERM` so the daemon stops Telegram
  polling and new Watch ingest requests, flushes buffered messages, drains
  in-flight turns and outbound replies (up to 25s), checkpoints SQLite, releases
  `owner.sqlite`, and verifies the new PID is running. Any turn that exceeds the
  drain window recovers automatically from Pi Durable on startup.
- If `scripts/service.ts` (the `launchd` plist definition) changed, run
  `task service:install` instead so `launchd` reloads the updated plist.
- If the local service is not installed on this host (for example in CI), skip
  the restart rather than failing.

## Architecture & Security Boundaries

This repository is public-safe by design (like `watch`). Treat every tracked
file and commit as public:

- Shared defaults live in `agent.yaml` and `SOUL.md`.
- Per-host private configuration, personal context, and secrets live strictly in
  gitignored files: `agent.local.yaml`, `SOUL.local.md`, `.env.local`, and
  `.state/`.
- Never commit credentials, Telegram tokens/IDs, Apple Account handles,
  hostnames, personal notes, messages, transcripts, or raw tool outputs. Do not
  log tokens, request bodies, or private message contents.
- Never include personal or identifying details from local config, environment,
  or workspace context in tracked files, tests, fixtures, examples, docs, or
  commit messages — including real SSH/host aliases, employer/company or Slack
  workspace names, usernames, local directory paths, or email domains. Always
  use generic synthetic placeholders (e.g. `work-a`, `acme`, `example.com`,
  `/Users/example/...`, `~/dev/watch`).
- Secrets are declared fail-closed in `.env.schema` (`@defaultSensitive=true`)
  and resolved via Varlock (`task setup:env:run -- <cmd>`). `varlock scan` and
  `betterleaks` run on every commit.

Core runtime rules:

- `@earendil-works/pi-durable` runs directly on Bun via
  `src/storage/bun-sqlite.ts`, backed by owner-only SQLite files under `.state/`
  locked by `owner.sqlite`.
- Never expose generic shell execution (`bash`), arbitrary filesystem access, or
  unapproved external writes to the assistant. New host tools must be narrow,
  schema-validated, argv-only (never shell interpolated), output-bounded, and
  covered by tests for unauthorized access and unsafe paths.
- Enforce policy in host code (`src/policy/gate.ts`, wired through Pi Durable's
  `beforeTool` hook), never via prompt instructions alone. Tier-2 approvals bind
  to `SHA-256(toolName + canonicalArgs)` and consume once.
- `watch` (`../watch`) and `tell` (`../tell`) are optional integrations. The
  agent must function cleanly without either installed or running.
- Unharness (`src/channels/unharness.ts`) is in pre-release, single-user
  development on `usp/1` (`/usp/v1`): do not bump the protocol version or add
  backwards-compatibility shims for pre-release changes until an explicit public
  release freezes the contract.

## Backlog

- `backlog/` is this repository's native `bl` task queue (configured in
  `backlog.yaml`, with private overrides in gitignored `backlog.local.yaml`).
  Read and change tasks only through `mise exec backlog -- bl` (CLI or MCP);
  never edit task Markdown directly.
- Run `mise exec backlog -- bl instructions workflow` once per session before
  changing items.
- Pick and claim work in one step with one stable session:
  `mise exec backlog -- bl next --claim --start --session SESSION --json`. Renew
  with `mise exec backlog -- bl heartbeat --session SESSION` before half the
  TTL.
- Record each criterion's verification with
  `mise exec backlog -- bl ac ID check N --evidence TEXT`, complete with
  `mise exec backlog -- bl done ID --session SESSION`, or release incomplete
  work with `mise exec backlog -- bl release ID --session SESSION`.
- `bl` reads and writes the primary checkout's backlog from any linked worktree;
  run it from the worktree without switching checkouts.

## Git & Worktrees

- **Default workflow:** Do all agent work in an isolated Worktrunk worktree
  under `.worktrees/` rather than editing the primary `main` checkout directly
  (unless explicitly instructed otherwise):
  1. Create a worktree from `main` via
     `mise exec worktrunk -- wt switch --create <branch> --base main --no-cd --format=json`.
  2. Implement, verify, and commit inside the worktree.
  3. Merge the verified branch back into `main` in the primary checkout, remove
     the session-owned worktree, and restart the running agent from the primary
     checkout (`task service:restart`).
- Worktrees never receive `.env.local` or `.state/`.
- Use `gh` for GitHub operations. Never run `git push` or open pull requests
  without explicit instruction.
