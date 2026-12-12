# Agent

A durable local personal assistant built in TypeScript on Bun and
[`@earendil-works/pi-durable`](https://github.com/earendil-works/pi). Runs
directly on your host macOS machine with persistent cross-session memory, safe
non-nagging tool guardrails, two-way Telegram chat, proactive
[Tell](https://github.com/brettinternet/tell) alerts, optional multi-host
[Watch](https://github.com/brettinternet/watch) consolidation, and controlled
macOS integrations (Calendar, Reminders, Notes, Contacts, Mail, and iMessage).

All tracked files are public-safe. Personal configuration, prompts, secrets, and
runtime state live exclusively in gitignored local files (`agent.local.yaml`,
`SOUL.local.md`, `.env.local`, and `.state/`).

## Quick start

Requires [mise](https://mise.jdx.dev/) and macOS for the native Apple
integrations (the core durable runtime, memory, policy gate, Telegram adapter,
and Watch ingest run anywhere Bun runs).

```sh
task init    # install pinned tools, bun deps, git hooks, .env.local, and agent.local.yaml
task ci      # run Betterleaks, Biome, Prettier, ShellCheck, TypeScript, and all 52 tests
task chat    # interactive local terminal chat (uses synthetic faux provider until configured)
task start   # run the daemon (Telegram + Watch ingest + NDJSON stdin)
```

For supervised background development, run `mise exec -- hum up --detach`
(configured in `hum.yaml`).

## Configuration

| File               | Git       | Purpose                                                 |
| ------------------ | --------- | ------------------------------------------------------- |
| `agent.yaml`       | committed | Safe shared defaults (faux provider, approval gates on) |
| `agent.local.yaml` | ignored   | Per-host overrides (deep-merged; lists replace)         |
| `SOUL.md`          | committed | Default public-safe assistant identity and boundaries   |
| `SOUL.local.md`    | ignored   | Optional private personal context appended to `SOUL.md` |
| `.env.schema`      | committed | Fail-closed Varlock variable contract                   |
| `.env.local`       | ignored   | Private API keys, bot tokens, and ingest tokens         |
| `.state/`          | ignored   | Owner-only SQLite databases, OAuth auth, and memory     |

### Selecting a model provider

Supported providers (`AGENT_PROVIDER` or `model.provider` in
`agent.local.yaml`): `faux` (default), `anthropic`, `openai`, `openai-codex`,
`openrouter`, and `google`.

- API-key providers: set `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`,
  `OPENROUTER_API_KEY`, or `GEMINI_API_KEY` in `.env.local`.
- ChatGPT/Codex OAuth: run `task login` in an interactive Terminal (stores
  `auth.json` privately in `.state/` with mode `0600`).
- Verify live connectivity without logging model replies: `task smoke`.

## Two-way Telegram & Tell alerts

- **Telegram (`src/channels/telegram.ts`)**: Uses `getUpdates` long-polling — no
  inbound ports, webhooks, or public tunnels required, and Telegram queues
  messages while your Mac sleeps. Set `TELEGRAM_BOT_TOKEN` and
  `TELEGRAM_ALLOWED_USERS` (comma-separated numeric user IDs, fail-closed) in
  `.env.local`, then enable `channels.telegram.enabled: true` in
  `agent.local.yaml`.
  - Supports `/status`, `/usage`, `/approvals`, `/approve <id>`, `/deny <id>`,
    and `/stop`.
  - Tier-2 actions send an inline `[Approve] [Deny]` message card.
- **Tell (`src/channels/tell.ts`)**: Proactive alerts (due reminders, approval
  escalations, and optional `tell_notify` calls) delegate to `tell notify`,
  preserving your existing Tell desktop, Pushover, or fallback routing without
  duplicating notification logic.

## 3-Tier Safe Autonomy (No Permission Nagging)

Instead of giving the assistant a generic `bash` tool and policing shell strings
with interactive prompts, `agent` exposes only narrow, schema-validated tools
and enforces a 3-tier policy in host code (`src/policy/gate.ts`) via Pi
Durable's `beforeTool` hook:

1. **Tier 1 — Auto-allow (zero friction):** All read-only tools, memory updates,
   durable reminders, and writes to explicitly allowlisted Reminders lists
   (`allow_reminder_lists`) or Notes folders (`allow_note_folders`).
2. **Tier 2 — Async one-tap approval:** External writes (`imessage_send`,
   `calendar_create`, non-allowlisted reminders/notes). The host pauses the tool
   call, stores a durable approval bound to `SHA-256(toolName + canonicalArgs)`,
   and sends an `[Approve] [Deny]` prompt. Approval is single-use and cannot be
   bypassed or retargeted.
3. **Tier 3 — Hard deny:** Tools listed in `policy.deny` or unregistered tools
   (like `bash`) fail immediately without prompting.

## 3-Layer Durable Memory

1. **Durable session SQLite (`.state/session.sqlite`)**: Pi Durable append-only
   transcripts, background compaction, and conversation-scoped `history_recall`
   across resets/restarts.
2. **Curated Markdown files (`.state/memory/*.md` and `daily/YYYY-MM-DD.md`)**:
   Human-editable `profile.md`, `preferences.md`, `projects.md`, and `people.md`
   injected cleanly as demarcated data context (`<curated_memory_data>`).
3. **SQLite FTS5 index (`.state/app.sqlite`)**: Porter-stemmed BM25 search via
   `memory_search`, `memory_save`, and `memory_forget`, tagging every item with
   provenance (`user_stated`, `external_observed`, or `inferred`).

## Optional Multi-Host Watch Consolidation

`watch` (`../watch`) stays completely independent and continues sending its own
notifications if `agent` is off or unconfigured. To consolidate signals from
multiple `watch` clones across your LAN:

1. Set a strong `WATCH_INGEST_TOKEN` (16+ chars) in `.env.local` and enable
   `watch.ingest_enabled: true` in `agent.local.yaml` (bind to loopback + SSH
   tunnel, or a Tailscale interface — never unauthenticated plaintext LAN HTTP).
2. On each `watch` host (local or remote), run
   `scripts/watch-push.ts --best-effort` after triage (or from a `watch`
   action/Noon job):

   ```sh
   WATCH_AGENT_URL=http://127.0.0.1:8765 WATCH_INGEST_TOKEN=... \
     bun /path/to/agent/scripts/watch-push.ts /path/to/watch --best-effort
   ```

3. For a local `../watch` clone on the same host, setting
   `watch.local_path: ../watch` in `agent.local.yaml` also syncs `.state/` on
   demand without needing HTTP.

The assistant queries consolidated hosts via `watch_sources`, `watch_inbox`, and
`watch_followups`.

## Herdr Development Supervision

Enable `herdr.enabled: true` and configure `herdr.allowed_roots` (e.g.
`[~/dev]`) in `agent.local.yaml` to supervise Pi, Claude Code, and Codex agents
running in Herdr:

- **Tier 1 (auto-allow):** `herdr_snapshot` (all workspaces, tabs, panes, and
  live agent states), `herdr_read` (bounded tail of any agent/pane),
  `herdr_open` (open/reuse workspaces, tabs, splits, or git worktrees inside
  `allowed_roots` without stealing focus), and `herdr_watch` (socket-backed
  alerts on Telegram/Tell whenever an unfocused watched agent becomes `blocked`,
  `done`, `idle`, or exits).
- **Tier 2 (one-tap approval):** `herdr_agent_start` (defaults to an isolated
  git worktree branch `agent/<name>`), `herdr_agent_prompt` (refuses `blocked`,
  `working`, or user-focused panes), and `herdr_pane_close` (refuses focused
  panes).
- **Omitted by design:** Raw terminal injection (`pane send-text`,
  `pane send-keys`, `pane run`) is never exposed, and blocked coding agents are
  never auto-unblocked — the watcher summarizes why they are blocked and pings
  you instead.

## macOS Host Tools

Enable only what you want in `agent.local.yaml` under `macos:`:

| Tool group | Config flag           | Permissions required                                              |
| ---------- | --------------------- | ----------------------------------------------------------------- |
| System     | always on             | None (`host_time`)                                                |
| Calendar   | `macos.calendar`      | Automation → Calendar                                             |
| Reminders  | `macos.reminders`     | Automation → Reminders                                            |
| Contacts   | `macos.contacts`      | Automation → Contacts                                             |
| Notes      | `macos.notes`         | Automation → Notes (+ optional `notes_vault_dir`)                 |
| Mail       | `macos.mail`          | Automation → Mail (read-only)                                     |
| iMessage   | `macos.imessage_read` | **Full Disk Access** for `~/Library/Messages/chat.db` (read-only) |
| iMessage   | `macos.imessage_send` | Automation → Messages (always Tier-2 approval-gated)              |

See [docs/architecture.md](docs/architecture.md) for the full design, threat
model, and `launchd` supervision notes.
