@AGENTS.local.md

# Agents

## Tooling & Fast Feedback

- Install pinned tools, dependencies, local overrides, and Git hooks with
  `task init`.
- Use project `task` targets instead of reconstructing commands. Invoke managed
  tools via `mise exec <tool> -- <cmd>` (or `mise exec -- <cmd>`).
- Use the smallest verification loop that covers the change:

| Change                                        | Run                  |
| --------------------------------------------- | -------------------- |
| Before every commit (staged files only)       | `task check:staged`  |
| TypeScript, JSON, or shell scripts            | `task check:scripts` |
| YAML or Markdown docs                         | `task check:format`  |
| Type checking                                 | `task typecheck`     |
| Unit, storage conformance, and recovery tests | `task test`          |
| Full local and CI gate                        | `task ci`            |

- Format with `task fix`. Use Conventional Commits (`type(scope): summary`),
  enforced by `lefthook`.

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

## Git & Worktrees

- Agent-created feature branches should use Worktrunk worktrees under
  `.worktrees/`. Worktrees never receive `.env.local` or `.state/`.
- Use `gh` for GitHub operations. Never run `git push` or open pull requests
  without explicit instruction.
