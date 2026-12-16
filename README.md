# agent

Durable local personal assistant on Bun and
[`@earendil-works/pi-durable`](https://github.com/earendil-works/pi). Runs on
your host with persistent memory, narrow tools, non-nagging approval gates,
Telegram chat, [Tell](https://github.com/brettinternet/tell) alerts, optional
multi-host [Watch](https://github.com/brettinternet/watch) consolidation, and
[Herdr](https://herdr.dev) agent supervision.

```text
Telegram (text + voice) / CLI ──▶ agent (Bun + pi-durable SQLite, launchd)
                                    ├── Memory      curated Markdown + daily notes + SQLite FTS5
                                    ├── PolicyGate  Tier 1 auto · Tier 2 one-tap approve · Tier 3 deny
                                    ├── macOS       Calendar · Reminders · Contacts · Notes · Mail · iMessage
                                    ├── Web & MCP   web_search · SSRF-safe web_fetch · allowlisted stdio & OAuth/HTTP MCP
                                    ├── Watch       local .state/ + authenticated LAN snapshot ingest
                                    ├── Herdr       snapshot · read · worktree agent launches · socket alerts
                                    └── Tell        proactive alerts and durable escalation
```

Tracked files are public-safe. Personal overrides, secrets, and state stay in
gitignored `agent.local.yaml`, `SOUL.local.md`, `.env.local`, and `.state/`.

## Quickstart

```sh
task init             # tools, deps, git hooks, .env.local, agent.local.yaml
task chat             # interactive local REPL (synthetic faux provider by default)
task start            # foreground daemon (Telegram + Watch ingest + Herdr watcher)
task service:install  # install reboot-safe macOS launchd LaunchAgent (`service:status|logs|restart`)
task ci               # Betterleaks, Biome, Prettier, ShellCheck, tsc, public-files, tests
```

```dotenv
# .env.local (resolved fail-closed via Varlock; never committed)
ANTHROPIC_API_KEY=...              # or OPENAI_API_KEY / OPENROUTER_API_KEY / GEMINI_API_KEY (or `task login` for Codex OAuth)
TELEGRAM_BOT_TOKEN=...             # from @BotFather
TELEGRAM_ALLOWED_USERS=123456789   # comma-separated numeric Telegram user IDs (fail-closed)
WATCH_INGEST_TOKEN=...             # optional 16+ char bearer token for local watch-pull / LAN watch snapshots
WATCH_INGEST_TOKENS=...            # optional per-host "host:token,..." pairs (binds payload.host)
HOME_ASSISTANT_TOKEN=...           # optional Home Assistant Long-Lived Access Token (Bearer auth)
```

```yaml
# agent.local.yaml (deep-merges over agent.yaml; lists replace)
model:
  provider: anthropic # faux | anthropic | openai | openai-codex | openrouter | google
  thinking: medium
channels:
  telegram: { enabled: true }
  tell: { enabled: true }
watch:
  local_path: ../watch
  ingest_enabled: false
herdr:
  enabled: true
  session: default
  allowed_roots: [~/dev]
  default_kind: pi
  default_worktree: true
notes:
  vault_dir: ../notes
macos:
  calendar: true
  reminders: true
  contacts: true
  notes: true
  mail: true
  imessage_read: false # requires Full Disk Access for ~/Library/Messages/chat.db
  imessage_send: false # always Tier-2 approval-gated
```

## Tools & guardrails

No generic `bash` tool exists. Every call passes through `PolicyGate`
(`beforeTool` hook), binding Tier-2 approvals to
`SHA-256(toolName + canonicalArgs)`:

| Tier            | Behavior                                                                                                                                      | Tools                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1 — Auto**    | Runs silently                                                                                                                                 | `host_time`, `system_info`, `git_inspect`, `memory_*`, `history_recall`, `reminder_*`, `schedule_list`, `schedule_pause`, `schedule_resume`, `schedule_delete`, `schedule_run_now`, `agent_logs`, `web_search`, `web_fetch`, `ha_query`, `homelab_health`, `mealie_recipes_search`, `mealie_recipe_get`, `mealie_mealplans_list`, `mealie_shopping_lists`, `sparkyfitness_nutrition_summary`, `sparkyfitness_workout_summary`, `sparkyfitness_goals_summary`, `github_repos_list`, `github_issues_list`, `github_prs_list`, `github_checks_list`, `github_notifications_list`, `miniflux_entries`, `miniflux_feeds`, `linkding_bookmarks`, `linkding_tags`, `linkding_bookmark_get`, `plex_library_search`, `plex_recently_added`, `tautulli_activity`, `seerr_requests_list`, `seerr_search`, `watch_*`, `calendar_agenda`, `calendar_list`, `calendar_events`, `calendar_search`, `calendar_free_slots`, `reminders_list`, `contacts_search`, `notes_search`, `notes_read_vault`, `mail_*`, `imessage_recent`, `herdr_snapshot`, `herdr_read`, `herdr_open`, `herdr_watch`, `tell_notify`, `tell_cancel_alert`, allowlisted read-only `mcp_*` |
| **2 — Approve** | One-tap Telegram `[Approve] [Deny]` (plus `[Approve All]` when multiple are pending) or `/approve <id\|all>` — executed directly in host code | `imessage_send`, `calendar_create` & `calendar_update` (auto-allowed for `policy.allow_calendars`; EventKit batch/dedup, alarms, URLs, recurrence, and recurring-event spans), `calendar_delete` (always approval-gated), `reminders_add`, `reminders_complete`, `notes_append`, `schedule_create`, `schedule_update`, `mealie_mealplan_add`, `mealie_shopping_item_add`, `sparkyfitness_log_entry`, `sparkyfitness_log_workout`, `github_comment_create`, `github_issue_create`, `github_issue_edit`, `github_pr_create`, `github_pr_edit`, `github_labels_add`, `github_reaction_add`, `seerr_request_create`, `seerr_request_modify`, `linkding_bookmark_create`, `linkding_bookmark_update`, `linkding_bookmark_archive`, `linkding_bookmarks_batch_update`, `herdr_agent_start`, `herdr_agent_prompt`, `herdr_pane_close`, `system_action`, `ha_call_service` (strictly allowlisted by `home_assistant.allow_services`)                                                                                                                                                                                                                    |
| **3 — Deny**    | Blocked without prompting                                                                                                                     | Anything in `policy.deny`, unregistered tools (`bash`), raw Herdr terminal injection (`pane send-text` / `pane run`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Remote MCP servers support per-host progressive `delegation` rungs (`observe` /
`0`, `prepare` / `1`, `approve` / `2`, `bounded_auto` / `3`) and fail closed so
enabled write or unclassified tools require Tier-2 approval unless explicitly
opted into `auto_allow_tools`. MCP approval cards show `[host: <tenant>]`,
target/item/draft identifiers, and a bounded body preview, and any Watch/Inbox
turn from host `X` attempting a write on host `Y !== X` forces Tier-2 approval
with a `CROSS-HOST WARNING (source: X -> target: Y)` banner. Durable `memory_*`
items support optional `tenant` provenance tags to isolate multi-host context.

For sensitive (PHI-bearing) remote hosts, configure `trust_profile: restricted`
under `hosts.<name>` (or directly on `watch.pull_sources[]`,
`mcp.servers.<name>`, `herdr.machine_trust_profiles`, or
`inbox.sources.<client>`, resolved strictest-wins):

- **Watch pulls (`scripts/watch-pull.ts`)**: fail closed by reading only
  `.state/relay-inbox.json` and `.state/relay-followups.json` (never falling
  back to raw `.state/inbox.json` or `.state/followups.json`).
- **Watch store (`WatchStore`)**: strips `signals[].text` previews on ingest and
  applies `watch.restricted_retention_days` (default `2` days).
- **Herdr (`herdr_read`)**: hard-denied on restricted machines unless the pane's
  `cwd` resolves strictly inside an explicit per-machine
  `herdr.restricted_read_roots` allowlist (empty by default).
- **MCP & Memory**: mutating MCP tools on restricted hosts are denied by default
  unless explicitly listed in `approve_tools` (Tier-1 `auto_allow_tools` is
  disallowed), and `memory_save` blocks `external_observed` snippets from
  restricted hosts unless `user_stated`.
- **Observability**: `task doctor` (`hosts:trust`) and `system_info`
  (`service_config`) surface configured host trust profiles.

Telegram commands: `/status`, `/schedules`, `/usage`, `/approvals`,
`/approve <id|all>`, `/deny <id|all>`, `/ack [id|all]`, `/stop`.

## Agent Inbox routing, flap suppression & proactive budgets

The optional Agent Inbox (`inbox.enabled: true`, `POST /mcp` +
`POST /v1/events`, authenticated via `AGENT_INBOX_TOKENS`) supports
deterministic host-side Layer-0 routing before any LLM call:

- **Per-source rules (`inbox.sources.<client>`):** keyed strictly by the
  authenticated client name, supporting `mode`
  (`immediate | batch | digest | drop`), `min_urgency` (`low | normal | high`),
  `cooldown_seconds` deduplication on `(client, normalized_summary_hash)`,
  `flap_debounce_seconds` down/up self-resolution (brief flaps mark both events
  `self_resolved` with zero LLM calls and summarize in the next digest),
  `quiet_hours` (`start`, `end`, optional `timezone`) downgrading non-high
  events to digest during sleep hours, and `trust_profile`
  (`standard | restricted`, strictest-wins with `hosts`).
- **Persistent proactive budgets (`inbox.budget`):** SQLite-backed
  `max_per_source_per_hour` (default `6`) and `max_total_per_day` (default `30`)
  LLM wake caps survive restarts. On budget exhaustion or triage failure,
  `low`/`normal` events queue for digest while `high` urgency events
  (`fail_open_high_urgency: true`) deliver a bounded, secret-redacted direct
  alert to Unharness (via the session event bus / Web Push) and Telegram without
  invoking the LLM.
- **Scheduled digest flush (`inbox.digest`):** flushes queued events and
  unsummarized self-resolved flaps in one batched turn on a cron/interval
  schedule, skipping the LLM completely when 0 events are queued. Proactive
  inbox alerts and digests deliver to both Unharness Web Push (with per-alert
  stacking tags and `low` urgency for digests) and Telegram.
- **Stateless Layer-1 triage model tier (`model.triage` + `inbox.triage`):**
  opt-in (`inbox.triage.enabled: true`, disabled by default) single-shot
  classification using `model.triage` (`provider`, `id`, `thinking` defaulting
  to `off`; overridable via `AGENT_TRIAGE_PROVIDER`, `AGENT_TRIAGE_MODEL`,
  `AGENT_TRIAGE_THINKING`) with zero main-session history and zero tools bound.
  Injects bounded curated `notifications.md` preferences and last-`N` per-client
  history strictly as demarcated untrusted data, validates strict JSON
  (`ignore | batch | notify_now | escalate_to_main`), wakes the main Pi Durable
  session only on `escalate_to_main`, delivers `notify_now` directly to
  Unharness Web Push and Telegram, and fails safely on timeouts/errors/invalid
  JSON (high urgency fails open; low/normal queues for digest). Updating
  `notifications.md` tunes Layer-1 triage immediately, and digests can suggest
  `inbox.sources.<client>` rules to push recurring noise to $0 Layer-0 handling.
- **Dedicated compaction model, entry anchors, and FTS5 transcript recall
  (`model.compaction` + `history_recall`):** optional `model.compaction`
  (`provider`, `id`, `thinking` defaulting to `off`; overridable via
  `AGENT_COMPACTION_PROVIDER`, `AGENT_COMPACTION_MODEL`,
  `AGENT_COMPACTION_THINKING`) summarizes compacted context via a Pi Durable
  `beforeCompact` hook (`src/compaction.ts`) with `api.memo` crash durability,
  `[#entryId]` prompt anchors, a deterministic merged `## Transcript Anchors`
  footer for direct `history_read(entry_id)` jumps, and safe fallback to
  built-in compaction on failure. `history_recall` searches a lazily synced,
  conversation-scoped SQLite FTS5 index (`transcript_fts`, `porter unicode61`)
  in `.state/app.sqlite` with BM25 relevance ranking and automatic
  AND→OR→substring fallback across the full transcript.

### Protocol-compatible notification adapters (Gotify, ntfy, Pushover)

Self-hosted monitors and backup tools can push directly into the Agent Inbox
using opt-in protocol-compatible routes (all disabled by default; requires
`inbox.enabled: true` and `AGENT_INBOX_TOKENS`):

```yaml
inbox:
  enabled: true
  adapters:
    gotify: true # POST /gotify/message
    ntfy: true # POST and PUT /ntfy/:topic
    pushover: true # POST /pushover/1/messages.json
  # Reject Gotify ?token= query auth by default; set true only for legacy clients.
  allow_query_token: false
```

All adapters enforce timing-safe SHA-256 `AGENT_INBOX_TOKENS` authentication,
per-client rate limiting, 16 KiB body size limits (`413`), and zero logging of
tokens, query strings, or raw payloads.

Client setup examples (using synthetic placeholders):

- **Uptime Kuma (Gotify):** Notification Type `Gotify`, Server URL
  `https://homelab.example.ts.net:8766/gotify`, Application Token
  `<uptime-kuma-token>` (sent via `X-Gotify-Key`), Priority `8` (`high`).
- **Healthchecks.io (ntfy):** Integration `ntfy`, Server URL
  `https://alerts.example.com/ntfy`, Topic `backups`, Token
  `<healthchecks-token>` (or Basic auth with token in the password field).
- **Apprise (`gotify://` and `ntfy://`):**
  - `gotifys://homelab.example.ts.net:8766/gotify/<apprise-token>/?priority=high`
  - `ntfys://:<apprise-token>@homelab.example.ts.net:8766/ntfy/backups`
- **`curl`:**

```sh
# Gotify (X-Gotify-Key)
curl -X POST https://homelab.example.ts.net:8766/gotify/message \
  -H "X-Gotify-Key: <uptime-kuma-token>" \
  -H "Content-Type: application/json" \
  -d '{"title":"NAS Monitor","message":"ZFS pool degraded","priority":8}'

# ntfy (Bearer or Basic auth, plain-text + headers)
curl -X POST https://homelab.example.ts.net:8766/ntfy/backups \
  -H "Authorization: Bearer <healthchecks-token>" \
  -H "Title: Nightly Backup" \
  -H "Priority: 4" \
  -H "Tags: warning" \
  -d "Backup job exited with status 1"

# Pushover (form-urlencoded token matched against AGENT_INBOX_TOKENS)
curl -X POST https://homelab.example.ts.net:8766/pushover/1/messages.json \
  -d "token=<uptime-kuma-token>" \
  -d "user=uSyntheticUserKey1234567890" \
  -d "title=Reverse Proxy" \
  -d "message=HTTP 502 on api.example.com" \
  -d "priority=1"
```

## Tell escalation routing

`channels.tell.default_level` and `tell_notify` use Tell's four urgency levels:
`low`, `normal`, `high`, and `critical` (legacy `urgent` in `agent.local.yaml`
normalizes to `critical`). Alerts can also pass `--type` (`info`, `success`,
`warning`, `failure`), a validated `http(s)` `--url`, and a `--pushover-tag`
that can be stopped later via `tell_cancel_alert`.

Configure Tell's `notify.levels` in `~/.config/tell/config.yaml` so routine
notices stay quiet while urgent alerts escalate:

```yaml
notify:
  levels:
    low:
      - desktop
    normal:
      - desktop
      - pushover
    high:
      - via: pushover
        pushover_priority: high
    critical:
      - via: pushover
        pushover_priority: emergency
```

## Optional LAN Watch consolidation & proactive escalation

`watch` stays standalone and keeps notifying via Tell if `agent` is off. To feed
multiple LAN `watch` machines into this host:

- **Per-host push auth:** Set
  `WATCH_INGEST_TOKENS="work-a:<token>,home-b:<token>"` in `.env.local` so each
  host can only submit snapshots matching its own `payload.host` (single
  `WATCH_INGEST_TOKEN` remains supported for local `scripts/watch-pull.ts`).
- **SSH pull + consumer lease:** Configure `watch.pull_sources` in
  `agent.local.yaml` with `lease_ttl_seconds` (e.g. `900`) and
  `passthrough_priority` (default `emergency`). `scripts/watch-pull.ts` (also
  exposed as `agent watch-pull`) enforces `BatchMode=yes`,
  `StrictHostKeyChecking=yes`, and post-quantum
  `KexAlgorithms=mlkem768x25519-sha256` (overridable per source via
  `kex_algorithms`), prefers `.state/relay-inbox.json` and
  `.state/relay-followups.json` (failing closed on `restricted` hosts), and
  renews the remote host's consumer lease over SSH after each successful ingest.
  Set `watch.pull_interval_seconds` (default `0` / disabled) to run overlap-safe
  periodic pulls directly inside the daemon without an external scheduler.
- **Proactive triage & durable escalation timers:** Opt in per host with
  `watch.proactive_triage: true` (and `watch.proactive_min_priority: normal`) to
  wake the assistant on new/escalated Watch deltas (`NO_REPLY` stays silent;
  non-silent replies go to Telegram and/or Unharness). Opt in to
  `channels.tell.escalation` to escalate unacknowledged `high`/`emergency`
  proactive Watch alerts via Tell after configured delays (even when Telegram is
  disabled and Unharness is the sole delivery channel) and auto-cancel repeating
  Pushover emergency tags on user reply, approval resolution, or
  `/ack [id|all]`.

```sh
WATCH_AGENT_URL=http://127.0.0.1:8765 WATCH_INGEST_TOKEN=... \
  bun scripts/watch-push.ts /path/to/watch --best-effort
```

See [docs/architecture.md](docs/architecture.md) for storage durability, prompt
injection defenses, macOS TCC/FDA notes, and `launchd` setup, and
[docs/containers.md](docs/containers.md) +
[docker-compose.example.yaml](docker-compose.example.yaml) for hardened Linux
container and isolated household deployments behind Traefik + Cloudflare Tunnel
or Tailscale Serve HTTPS, Mac and Linux Host MCP Bridges (LaunchAgent / systemd
user unit), selective state migration (`task state:export` / `task state:import`
/ `agent migrate-state`), and macOS-to-container cutover.
