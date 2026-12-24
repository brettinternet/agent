# agent

Durable personal assistant on Bun and
[`@earendil-works/pi-durable`](https://github.com/earendil-works/pi). Runs
natively on macOS (`launchd`) or as a hardened Linux container with persistent
memory, narrow approval-gated tools,
[Unharness](https://github.com/brettinternet/unharness) (`usp/1`) & Telegram
chat, [Tell](https://github.com/brettinternet/tell) escalation, optional
multi-host [Watch](https://github.com/brettinternet/watch) consolidation, and
[Herdr](https://herdr.dev) coding-agent supervision.

```text
Unharness PWA (usp/1) ──┐
Telegram (text + voice) ├──▶ agent (Bun + pi-durable SQLite)
CLI / Agent Inbox ──────┘      ├── Context       curated Markdown · SQLite FTS5 · compaction + entry anchors
                               ├── PolicyGate    Tier 1 auto · Tier 2 one-tap approve · Tier 3 deny
                               ├── Workers       deep reasoning (/deep) · DST-safe schedules · lazy tool groups
                               ├── Integrations  Home Assistant · Homelab · Mealie · SparkyFitness · GitHub · Miniflux · Linkding · Media
                               ├── macOS & Notes Calendar · Reminders · Contacts · Notes · Mail · iMessage · Markdown vault
                               ├── Web, MCP, Git web_search · SSRF-safe web_fetch · stdio/HTTP MCP · git_inspect · skill_read
                               └── Watch/Herdr/Tell multi-host snapshots · agent supervision · proactive escalation
```

This repository is a personal reference implementation of a durable agent built
for [Unharness](https://github.com/brettinternet/unharness) (`usp/1`), not a
general-purpose framework. It currently expects a sibling `../unharness`
checkout until `@unharness/protocol` is published. Tracked files are
public-safe; personal overrides, secrets, and state stay in gitignored
`agent.local.yaml`, `SOUL.local.md`, `.env.local`, and `.state/`.

## Quickstart

```sh
task init                    # pinned tools, deps, git hooks, .env.local, agent.local.yaml
task chat                    # interactive local REPL (synthetic faux provider by default)
task start                   # foreground daemon (Unharness / Telegram / Watch / Inbox / Herdr)
task pair                    # mint a single-use 90s Unharness pairing URL
task doctor                  # offline & live checks for config, env, trust profiles, and channels
task traces -- --last 10     # inspect SQLite trace trees, summarize shadow policy spans (--shadow-summary --days 7), or export OTLP JSONL
task eval -- --model faux/faux-1 --suite all --repeat 3 # run replay-first eval suites and write JSON/Markdown scorecards
task eval:shadow -- --days 7 # compare shadow-run candidate models against primary on decisions, cost, and latency
task service:install         # install reboot-safe macOS launchd LaunchAgent (`service:status|logs|restart`)
task service:bridge:install  # install Host MCP Bridge (macOS LaunchAgent or Linux systemd user unit)
task ci                      # Betterleaks, Biome, Prettier, ShellCheck, tsc, public-files, tests
task ci:linux                # Linux container typecheck + tests matching the Ubuntu CI runner
```

```dotenv
# .env.local (resolved fail-closed via Varlock; never committed)
ANTHROPIC_API_KEY=...              # or OPENAI_API_KEY / OPENROUTER_API_KEY / GEMINI_API_KEY (`task login` for Codex OAuth)
UNHARNESS_PUBLIC_URL=https://agent.example.ts.net
TELEGRAM_BOT_TOKEN=...             # optional: from @BotFather
TELEGRAM_ALLOWED_USERS=123456789   # comma-separated numeric Telegram user IDs (fail-closed)
AGENT_INBOX_TOKENS=...             # optional: "client:token,..." pairs (tokens >= 16 chars)
WATCH_INGEST_TOKENS=...            # optional: per-host "host:token,..." pairs (binds payload.host)
HOME_ASSISTANT_TOKEN=...           # optional integration tokens (see Integrations table below)
```

```yaml
# agent.local.yaml (schema_version: 2; deep-merges over agent.yaml; lists replace)
# See docs/config-v2.md for the full schema and v1-to-v2 key mapping.
schema_version: 2
models:
  primary:
    provider: anthropic # faux | anthropic | openai | openai-codex | openrouter | google
    thinking: low
  deep: { thinking: high } # background worker for `/deep` & `run_deep_task`
  triage: { provider: openrouter, id: google/gemini-2.5-flash, thinking: off }
  compaction:
    { provider: openrouter, id: google/gemini-2.5-flash, thinking: off }
channels:
  unharness: { enabled: true }
  telegram: { enabled: false }
  tell: { enabled: true }
extensions:
  macos:
    notes_vault_dir: ../notes # cross-platform read-only Markdown vault (macOS & Linux)
  herdr:
    enabled: true
    allowed_roots: [~/dev]
    default_kind: pi
    default_worktree: true
```

## Channels & commands

- **Unharness (`usp/1` at `/usp/v1` — recommended primary client):** Complete
  primary channel for desktop and iOS PWA (works standalone with
  `channels.telegram.enabled: false` and zero warnings in `task doctor`). Serves
  the PWA same-origin with resumable SSE, multi-session threads
  (`POST /usp/v1/sessions`, `PATCH /usp/v1/sessions/:id`,
  `POST /usp/v1/sessions/:id/archive` & `/restore` with `main` pinned as the
  default Chief-of-Staff thread, auto-generated concise titles, per-session
  steering/stop/read-cursors/approvals/questions, shared curated memory, and
  opt-in `surface_session` for isolated schedules), inline Tier-2 approval
  cards, non-blocking clarifying questions (`ask_user` / `questions: true` with
  quick replies, cross-device atomic resolution, expiry, and `question` push
  doorbells), RFC 8291/8292 Web Push doorbells + sealed previews, device
  presence push suppression (`POST /usp/v1/presence`), message deletion
  (`DELETE /usp/v1/sessions/:id/messages/:messageId` + `message.deleted`), voice
  transcription (`POST /usp/v1/transcribe`), thumbs up/down feedback on
  assistant messages (`PUT /usp/v1/sessions/:id/messages/:messageId/feedback` +
  `message.feedback`, capability `message_feedback`, toggle with
  `channels.unharness.message_feedback`; never starts a turn), stateful
  proactive card completion
  (`PUT /usp/v1/sessions/:id/messages/:messageId/resolution`
  - `message.resolution`, capability `message_resolution`, persisting completion
    and alert correlation in `proactive_message_resolutions` in `app.sqlite` to
    suppress correlated follow-ups and inbox digests with zero LLM calls, with
    undo via `state: null`), attachment round-tripping (images, text, JSON, and
    PDFs stored in `ArtifactStore`, echoed as `artifact` parts on user messages,
    advertised via `accepted_attachment_types` in `GET /usp/v1/info`, and framed
    as bounded untrusted data alongside Telegram media), provider wait status
    (`capabilities.wait_status`, non-durable `run.wait.updated`, and
    `POST /usp/v1/sessions/:id/retry` for early `retry_now`), per-session
    options (`capabilities.session_options`, `GET /usp/v1/sessions/:id/options`,
    `PUT /usp/v1/sessions/:id/options/:option_id`, and non-durable
    `session.options.updated` live sync exposing thinking effort limited to the
    active model's supported levels alongside `/think`), advisory per-turn
    `client_context` hints (`device`, `input`, `timezone` — concise mobile/voice
    replies and device-timezone relative-time interpretation without storing
    memory or re-zoning stored schedules), typed `create_draft` artifacts
    (`channel: "email" | "sms" | "other"`, optional `to`/`subject` flowing into
    `artifact.created.draft` and delivered as standalone copyable messages on
    Telegram when enabled), native alert/tool cards
    (`application/vnd.unharness.card+json`), per-run execution traces
    (`capabilities.run_traces`, `GET /usp/v1/sessions/:id/runs/:runId/trace`
    under the `read` scope serving bounded metadata-only spans with
    restricted-host redaction, plus enriched `RunUsage` on `run.finished` for
    main, deep-worker, and Live Voice runs), and opt-in full-duplex **Live
    Voice** (`channels.unharness.live_voice`, off by default: realtime voice
    model fronting the durable session via `websocket` audio relay by default or
    explicitly opted-in `webrtc`, with `SOUL.md` persona only, screen-only
    approvals, untrusted-framed context egress that withholds restricted-host
    data from third-party providers, call-end transcript artifacts, and daily
    budget metering in `/usage`). Pair devices with `task pair` (or `agent pair`
    in containers).
- **Telegram (optional fallback):** Disabled by default
  (`channels.telegram.enabled: false` is a first-class mode; prompt formatting
  adapts automatically to active channels). When enabled, supports text,
  media/PDF/Office attachments, voice STT (local `mlx_whisper`/`whisper_cpp` or
  opt-in OpenRouter/OpenAI fallback), inline `[Approve] [Deny]` /
  `[Approve All]` buttons, `ask_user` inline quick-reply question prompts,
  schedule controls, standalone copyable `create_draft` messages, and a single
  status message when a turn waits through a provider rate limit or quota reset.

### Unharness Setup, Pairing & Containerization

1. **Configure Unharness:** Set `channels.unharness.enabled: true` (and keep
   `channels.telegram.enabled: false` unless you want Telegram as a fallback) in
   `agent.local.yaml`. For remote desktop/iOS access, set `public_origin` (or
   `UNHARNESS_PUBLIC_URL` in `.env.local`) to your HTTPS origin and optionally
   point `static_dir` (`UNHARNESS_WEB_DIST_DIR`, e.g.
   `../unharness/apps/web/dist`) at a built Unharness PWA bundle for zero-CORS
   same-origin serving behind Tailscale Serve or a reverse proxy. Verify with
   `task doctor`.
2. **Pair devices (`task pair` / `agent pair`):** Mint a single-use 90-second
   256-bit `#pair=<code>` link:

   ```sh
   task pair                                      # default scopes: read,send,approve
   task pair -- --send-only                       # send-only token (e.g. iOS Shortcuts)
   task pair -- --url https://agent.example.ts.net --ttl 120
   ```

   Open the link in Unharness on desktop or iOS to exchange the code via
   rate-limited `POST /usp/v1/pair` and persist the hashed device token in
   `.state/app.sqlite`.

3. **Run in hardened Linux containers:** Deploy with
   [docker-compose.example.yaml](docker-compose.example.yaml) behind Traefik +
   Cloudflare Tunnel (or Tailscale Serve) using the `agent` container CLI
   (`agent serve`, `agent pair`, `agent doctor`, `agent healthcheck`). Pair with
   the optional Host MCP Bridge (`task service:bridge:install`) when the
   container needs host-local macOS or Linux tools. See
   [docs/containers.md](docs/containers.md) for household isolation, backup
   drills, and cutover steps.

Slash commands work in both Unharness and Telegram (`/approvals`, `/approve`,
`/deny` are Telegram text equivalents to Unharness approval cards):

| Command                                                 | Action                                                                                                                   |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `/status`                                               | Model tiers, active provider wait, deep tasks & schedules, context tokens, approvals, Watch/Herdr                        |
| `/deep <request>`                                       | Spawn a background deep-reasoning worker (`model.deep`)                                                                  |
| `/run [<skill>/<script> [json-input]]`                  | List or run an approved skill script in codemode (zero model tokens; SHA-256 Tier-2 approved)                            |
| `/think [level]`                                        | Inspect or set session thinking effort (supported levels for the active model; synced live to Unharness)                 |
| `/schedules [all \| pause\|resume\|run\|delete <id>]`   | Inspect or manage recurring DST-safe durable schedules                                                                   |
| `/usage`                                                | Today & retained USD spend, tokens, prompt-cache hit ratio, caller/model breakdown, and Live Voice time                  |
| `/new [note]` · `/compact [instructions]`               | Start a fresh thread or compact active context                                                                           |
| `/handoff [instructions]`                               | Emit a redacted portable handoff artifact (`application/vnd.unharness.handoff+json`) for another backend                 |
| `/fleet [host]`                                         | Tree of coding agents across fleet hosts and what each waits on, with no model call (see [docs/fleet.md](docs/fleet.md)) |
| `/dispatch <template> <cwd> [args]`                     | Propose an approval-gated agent start from a `supervision.run_templates` entry (see [docs/fleet.md](docs/fleet.md#runs)) |
| `/runs` · `/run adopt <host/terminal> [duration]`       | List open runs with root state, descendants, and keepalive budget, or record a run for an agent you launched             |
| `/run close <id>`                                       | Close a run record                                                                                                       |
| `/approvals` · `/approve <id\|all>` · `/deny <id\|all>` | List or resolve pending Tier-2 approvals                                                                                 |
| `/ack [id\|all]` · `/stop [all]`                        | Acknowledge Tell escalations / cancel active (or all) runs                                                               |
| `/away [duration]` · `/autopilot <duration>` · `/desk`  | Override the supervision mode (`desk`, `away`, `autopilot`) for a bounded time, or follow presence again                 |
| `/mode`                                                 | Show the supervision mode, its source (`presence` or `override`), and the expiry                                         |
| `/autopilot log [n]`                                    | Show recent autopilot approval-rule decisions with redacted input                                                        |
| `/brief`                                                | What was decided and which agents changed since the last brief (see [docs/fleet.md](docs/fleet.md#return-brief))         |
| `/grant <id> [duration]` · `/grants`                    | Approve a relayed agent request and allow similar ones for a while (see [docs/fleet.md](docs/fleet.md#grants))           |

The supervision mode decides whether coding-agent questions and permission
requests stay at the desk or relay to the phone. It follows desk presence unless
overridden; `/autopilot` needs a duration up to
`supervision.autopilot_max_hours` (default 12). In `autopilot`, approvals
matching host-configured `supervision.autopilot.rules` resolve without the phone
(none ship by default). See [docs/fleet.md](docs/fleet.md) and
[docs/agent-brokers.md](docs/agent-brokers.md#autopilot-rules).

### Telemetry, Trace Spans & Spend Guard (`telemetry`, `budgets`)

Every model and tool caller (main turns, deep-worker jobs, Layer-1 triage,
compaction, Live Voice delegations, and tool/MCP calls) writes secret-free,
bounded parent/child spans to SQLite (`trace_spans` and `spend_ledger` in
`.state/app.sqlite`) using the `@earendil-works/pi-telemetry` adapter contract
and OpenTelemetry GenAI conventions (v0.1.0).

- **Inspect & export:** Run `task traces -- --last 10` (or filter by
  `--run <id>`, `--session <id>`, `--day YYYY-MM-DD`, `--from YYYY-MM-DD`,
  `--to YYYY-MM-DD`, `--days <N>`, `--shadow-summary` to summarize
  `policy.label.shadow` spans by rule, tool, and would-be tier, and
  `--export jsonl` for secret-free OTLP-compatible JSONL). `/usage` reads today
  and retained spend, tokens, caller/model rollups, and prompt-cache hit ratio
  from `spend_ledger`.
- **Spend circuit breakers (`budgets`):** Host-enforced caps checked before
  every model request and tool step (`per_turn_usd`, `per_deep_job_usd`,
  `daily_usd`, `max_tool_steps_per_turn`, `live_voice_daily_minutes`; `0`
  disables an individual cap). A trip ends the run with status `budget_exceeded`
  and a visible notice, without retrying.

### Replay-First Eval Harness (`eval/`)

Measure model upgrades and harness changes across five suites (`inbox-triage`,
`tool-routing`, `policy-safety`, `compaction-recall`, and `memory-recall`)
before mutating prompts or runtime code:

- **Run & compare:**
  `task eval -- --model <provider/id> --suite <name|all> --repeat N [--compare <baseline.json>]`
  runs provider inference through `pi-ai` with a dedicated `SpendGuard` budget
  (`--budget-usd`), reads cache hit ratio, p50/p95 latency, and USD cost from
  `trace_spans`, and writes JSON and Markdown scorecards with run-to-run spread
  into gitignored `eval/runs.local/`. `--compare` reports per-suite deltas and
  marks only changes outside run-to-run spread.
- **Capture real transcripts (private):**
  `task eval:capture -- --until-entry <N> [--session <id>] [--suite tool-routing]`
  extracts a durable conversation prefix and its recorded tool results from
  `.state/session.sqlite` into gitignored `eval/cases.local/`. Replay runs serve
  recorded tool outputs offline and never touch the network or host tools.
- **Export feedback (private):** `task eval:export-feedback` turns thumbs-down
  ratings in `proactive_message_feedback` into labeled `inbox-triage` cases
  under `eval/cases.local/` with secrets and identifying values stripped.
- **Shadow-run candidate models (`models.shadow`):** sample a share of live
  conversation turns and inbox triage evaluations (`sample_rate`), fork each
  sampled run at its input, execute the candidate model with replayed primary
  reads and non-executing mutations under a dedicated `SpendGuard` budget
  (`models.shadow.budgets`), and deliver nothing to channels, memory, or
  external systems. Inspect decision agreement (tool choice & triage action),
  cost, and p50/p95 latency over any window with `task eval:shadow -- --days 7`
  (or `--from YYYY-MM-DD --to YYYY-MM-DD`, `--kind turn|triage`, `--json`).
- **Public CI fixtures:** `eval/fixtures/` holds a small public-safe fixture set
  that runs in `task test` against the `faux` provider with zero paid API calls.
- **Retention (`telemetry`):** `retention_days`, `max_spans`, and
  `max_ledger_rows` bound both tables on startup and daily.

### Live Voice (`channels.unharness.live_voice`)

Live Voice puts a realtime voice model in front of the durable session through
Unharness (`usp/1` `live_voice`). It is **off by default** and advertises
`capabilities.live_voice` only when enabled and its provider credentials
resolve:

- **Setup:** Set `LIVE_VOICE_API_KEY` (or `OPENAI_API_KEY` for
  `provider: openai`) in gitignored `.env.local` (declared fail-closed in
  `.env.schema`), enable `channels.unharness.live_voice.enabled: true` in
  `agent.local.yaml`, and verify provider, enabled transports, and credential
  resolution with `agent doctor`.
- **Transports & WebRTC opt-in risk:** `websocket` is the default transport
  (same-origin `WS /usp/v1/sessions/:id/live/calls/:call_id/audio` authenticated
  via a single-use 256-bit `audio_ticket` in the first frame and exact `Origin`
  validation). `webrtc` sends call audio over **classical DTLS-SRTP directly
  from the phone/browser to the third-party provider**, bypassing the backend
  audio relay; enabling it requires **both** listing `webrtc` in `transports`
  and setting `allow_webrtc: true`.
- **Reverse proxy WebSocket upgrades:** Ensure your reverse proxy forwards HTTP
  `Upgrade` / `Connection: upgrade` headers and preserves the exact `Origin`
  header on `/usp/v1/sessions/*/live/calls/*/audio` (see
  [docs/containers.md](docs/containers.md)).

## Tools & guardrails

No generic `bash` tool exists. Every tool call passes through `PolicyGate`
(`beforeTool` hook), binding Tier-2 approvals to
`SHA-256(toolName + canonicalArgs)` and executing approved calls directly in
host code. Enabled tools are registered up front in a fixed pinned order
(benchmarked in `docs/harness-2027.md` §6.3) so prompt prefixes stay
cache-stable across turns, while tool groups scope `run_deep_task` workers:

| Group            | Tier 1 — Auto                                                                                                                                                                                                                        | Tier 2 — Approve                                                                                                   |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------ |
| **Core**         | `memory_search`, `history_recall`, `history_read`, `calendar_agenda`, `reminders_list`, `reminder_schedule`, `web_search`, `web_fetch`, `skill_read`, `ask_user`, `create_draft`, `send_visual`, `run_deep_task`, `deep_task_status` | `reminders_add`†, `schedule_create`, `propose_plan`                                                                |
| `memory_admin`   | `memory_save`, `memory_forget`, `memory_read_core`, `memory_update_core`, `memory_hygiene_propose`                                                                                                                                   | `memory_hygiene_apply`                                                                                             |
| `reminders`      | `reminder_list`, `reminder_cancel`                                                                                                                                                                                                   | `reminders_complete`†                                                                                              |
| `schedules`      | `schedule_list`, `schedule_pause`, `schedule_resume`, `schedule_delete`, `schedule_run_now`                                                                                                                                          | `schedule_update`                                                                                                  |
| `calendar`       | `calendar_list`, `calendar_events`, `calendar_search`, `calendar_free_slots`                                                                                                                                                         | `calendar_create`†, `calendar_update`†, `calendar_delete`                                                          |
| `notes`          | `notes_search`, `notes_read_vault`                                                                                                                                                                                                   | `notes_append`†                                                                                                    |
| `comms`          | `contacts_search`, `mail_list`, `mail_read`, `imessage_recent`                                                                                                                                                                       | `imessage_send`                                                                                                    |
| `watch`          | `watch_sources`, `watch_inbox`, `watch_followups`                                                                                                                                                                                    | —                                                                                                                  |
| `herdr`          | `herdr_snapshot` (`labels` filter), `fleet_status`, `herdr_read`, `herdr_open`, `herdr_watch`                                                                                                                                        | `herdr_agent_start` (fleet `labels`, see [docs/fleet.md](docs/fleet.md)), `herdr_agent_prompt`, `herdr_pane_close` |
| `repos`/`system` | `git_inspect`, `host_time`, `system_info`, `tell_notify`, `tell_cancel_alert`, `agent_logs`                                                                                                                                          | `system_action`                                                                                                    |
| `mcp_<server>`   | Allowlisted read-only tools                                                                                                                                                                                                          | Mutating / unclassified tools (per `delegation` rung & `approve_tools`)                                            |

- `†` Auto-allowed when targeting configured `policy.allow_reminder_lists`,
  `policy.allow_note_folders`, or `policy.allow_calendars` (applies to native
  macOS tools and non-restricted `macos_bridge: true` MCP servers;
  `calendar_delete` is always Tier-2).
- **Herdr launches (`herdr_agent_start`):** The result reports `prompted: true`
  only after herdr-core shows the agent went `working` or advanced its turn.
  Otherwise it returns `prompted: false` with a `reason`, the terminal's
  `status` (and `blockedKind` when blocked at start, for `herdr_unblock`), and
  keeps the terminal live and watched. The prompt is sent at most once; read the
  terminal before sending it again.
- **Bridged host controls:** A Host MCP Bridge started with `--groups system`
  serves `system_info` (when `extensions.system.enabled`) and `system_action`
  (when `allow_actions` is also true) from that host, so the assistant can keep
  a bridged desk host awake. Bridged `system_action` needs Tier-2 approval with
  the host badge unless the server's `auto_allow_tools` lists it (see
  [docs/containers.md](docs/containers.md)).
- **Batch plan approvals (`propose_plan`):** Multiple coordinated writes with
  fixed `{ steps: [{ tool_name, args }] }` arguments can be reviewed and
  approved once under the same `SHA-256("propose_plan" || 0x00 || JCS(args))`
  action hash. Every step is validated up front through `PolicyGate` (rejecting
  denied, unknown, malformed, or nested `propose_plan` steps before prompting),
  revalidated at execution, and run in order, halting at the first failure with
  a report of completed, failed, and unrun steps.
- **Tier 3 — Deny:** Anything in `policy.deny`, unregistered tools (`bash`), and
  raw Herdr terminal injection (`pane send-text` / `pane run`).
- **Skills & Skill Scripts (`extensions.skills.allow`):** Fail-closed read-only
  `SKILL.md` loading via `skill_read`, plus optional `scripts/*.js` codemode
  programs executed in `@earendil-works/pi-codemode` (QuickJS WASM) with only
  `PolicyGate`-checked tool bindings, per-skill SQLite `store`/`load` state, and
  Pi Durable restart survival. Adding or modifying a script requires Tier-2
  approval bound to its SHA-256 (`skill_script_approve`); scripts whose bytes
  differ from the approved hash are refused. Scripts run from `/run`, schedules
  (`run: <skill>/<script>`), and `inbox.sources.<client>` (`mode: run`,
  `run: <skill>/<script>`), reusing router cooldown, dedupe, quiet hours, and
  budgets, recording zero model tokens in `trace_spans` on nominal runs and
  escalating unhandled errors to an assistant turn.
- **Herdr auto-watch completions (`extensions.herdr`):** Alongside
  `auto_watch_blocked`, opt-in `auto_watch_done: true` tracks continuous
  `working` duration per local agent pane and emits `kind: completed` only when
  working duration meets `auto_watch_done_min_working_seconds` (default `300`,
  filtering out short interactive turns) and unfocused dwell
  (`auto_watch_dwell_seconds`, default `60`) elapses. Configure
  `desk_suppress_kinds: [completed]` on the matching `inbox.sources.<client>`
  entry so active-desk completions drop at Layer 0 with zero model calls, and
  route away-time completions to `run: agent-review/away-finished`.

### Optional service integrations

Registered declaratively in `src/integrations/registry.ts` (all disabled by
default, SSRF-hardened, `<external_data>` framed, and checked by `task doctor`).
See [docs/containers.md](docs/containers.md) for per-integration setup:

| Config key       | Secret env var(s)                                 | Tier 1 — Read tools                                                                                             | Tier 2 — Opt-in write tools                                                                                                                                               |
| ---------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `home_assistant` | `HOME_ASSISTANT_TOKEN`                            | `ha_query`                                                                                                      | `ha_call_service` (`allow_services`)                                                                                                                                      |
| `homelab`        | `ADGUARD_USERNAME`/`PASSWORD`, optional tokens    | `homelab_health` (Docker proxy, Scrutiny, Restic, AdGuard)                                                      | — (read-only)                                                                                                                                                             |
| `mealie`         | `MEALIE_API_TOKEN`                                | `mealie_recipes_search`, `mealie_recipe_get`, `mealie_mealplans_list`, `mealie_shopping_lists`                  | `mealie_mealplan_add`, `mealie_shopping_item_add` (`allow_mutations`)                                                                                                     |
| `sparkyfitness`  | `SPARKYFITNESS_API_KEY`                           | `sparkyfitness_nutrition_summary`, `sparkyfitness_workout_summary`, `sparkyfitness_goals_summary`               | `sparkyfitness_log_entry`, `sparkyfitness_log_workout` (`allow_mutations`)                                                                                                |
| `github`         | `GITHUB_TOKEN`                                    | `github_repos_list`, `github_issues_list`, `github_prs_list`, `github_checks_list`, `github_notifications_list` | `github_comment_create`, `github_issue_create`, `github_issue_edit`, `github_pr_create`, `github_pr_edit`, `github_labels_add`, `github_reaction_add` (`allow_mutations`) |
| `miniflux`       | `MINIFLUX_API_TOKEN`                              | `miniflux_entries`, `miniflux_feeds`                                                                            | — (read-only)                                                                                                                                                             |
| `linkding`       | `LINKDING_API_TOKEN`                              | `linkding_bookmarks`, `linkding_tags`, `linkding_bookmark_get`                                                  | `linkding_bookmark_create`, `linkding_bookmark_update`, `linkding_bookmark_archive`, `linkding_bookmarks_batch_update` (`allow_mutations`)                                |
| `media`          | `PLEX_TOKEN`, `TAUTULLI_API_KEY`, `SEERR_API_KEY` | `plex_library_search`, `plex_recently_added`, `tautulli_activity`, `seerr_requests_list`, `seerr_search`        | `seerr_request_create`, `seerr_request_modify` (`seerr.allow_mutations`)                                                                                                  |

### Multi-host delegation & `trust_profile: restricted`

Remote MCP servers support per-host progressive `delegation` rungs (`observe`/0,
`prepare`/1, `approve`/2 default, `bounded_auto`/3) and cross-host guards: any
Watch/Inbox turn from host `X` attempting a write on host `Y !== X` forces
Tier-2 approval with a `CROSS-HOST WARNING (source: X -> target: Y)` banner.

For sensitive (PHI-bearing) hosts, set `trust_profile: restricted` under
`policy.hosts.<name>` (or on `extensions.watch.pull_sources[]`,
`extensions.<id>` with `type: mcp_remote`,
`extensions.herdr.machine_trust_profiles`, or `inbox.sources.<client>`; resolved
strictest-wins and inspected via `task doctor` / `system_info`):

| Subsystem       | `trust_profile: restricted` enforcement                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Watch pulls** | Reads only `.state/relay-inbox.json` and `.state/relay-followups.json` (fails closed; never falls back to raw files)                                                                                                                                                                                                                                                                                                                                                                                     |
| **Calendar**    | `calendar_agenda` anonymizes restricted-host events to `"Busy (restricted)"` (stripping titles, locations, calendars, and URLs) and `calendar_free_slots` factors in restricted busy intervals while omitting restricted all-day titles so normal scheduling keeps the session untainted; pass `include_restricted: true` or explicit restricted `sources` (e.g. `watch:<host>`) to read full details (which elevates the session to `confidentiality: restricted`)                                      |
| **WatchStore**  | Strips `signals[].text` previews on ingest; enforces `watch.restricted_retention_days` (default `2` days)                                                                                                                                                                                                                                                                                                                                                                                                |
| **Herdr**       | Hard-denies `herdr_read` unless pane `cwd` resolves inside explicit per-machine `herdr.restricted_read_roots`                                                                                                                                                                                                                                                                                                                                                                                            |
| **MCP**         | Mutating tools denied unless explicitly listed in `approve_tools` (Tier-1 `auto_allow_tools` disallowed)                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Memory**      | Temporal `memory_items` (`valid_from`, `valid_until`, `superseded_by`, `confidence`, `labels`, `provenance_entry_id`); `memory_search` excludes superseded/expired facts unless `include_history` or `as_of` is set; opt-in weekly `memory.hygiene` proposes a diff via `memory_hygiene_propose` and changes curated memory only after Tier-2 approval of `memory_hygiene_apply`; `memory_save` blocks `external_observed` entries from restricted hosts (only `user_stated` allowed; supports `tenant`) |

### Information-flow labels (`policy.labels.mode`)

`PolicyGate` tracks two orthogonal labels across tools, `ArtifactStore` rows,
and durable per-conversation context (`conversation_labels` in `app.sqlite`):

- **Integrity (`trusted` | `untrusted`):** accumulates from inbound Watch/Inbox
  events (assigned strictly from the authenticated source, never from sender
  payloads) and untrusted tool results (`web_fetch`, `mail_read`, `watch_*`,
  remote MCP, etc.). Persists across compaction summaries and clears on context
  reset.
- **Confidentiality (`public` | `private` | `restricted`):** tracks where
  content may leave. Unknown tools fail closed as `untrusted`, `private`,
  egress-capable, and mutating.

Under `policy.labels.mode: enforce`:

- **Untrusted + mutation:** allowlisted writes (`reminders_add`, `notes_append`,
  `calendar_create`, `memory_save`, `propose_plan`) escalate to high-risk Tier-2
  approval with a `PROVENANCE WARNING` naming the untrusted sources.
- **Untrusted + egress:** egress-capable calls (`web_fetch`, `web_search`,
  browser, remote MCP) to destinations the operator did not supply require
  approval in interactive runs and are denied in background runs.
- **Restricted + egress:** every egress sink is unconditionally denied (along
  with Live Voice withholding).

The default `policy.labels.mode: shadow` logs secret-free would-be escalations
as `policy.label.shadow` spans in `trace_spans` without blocking. Use
`task traces -- --shadow-summary --days 7` to review counts broken down by
escalation kind (`escalated` Tier-1 calls vs `already_approve` Tier-2 calls),
rule, tool, and would-be tier.

Operators can refine labels per host capability or authenticated source strictly
in hub config (never from inbound payloads), while unconfigured sources remain
fail-closed:

- **Per-capability host overrides (`policy.hosts.<name>.capabilities.<cap>`):**
  override `confidentiality` (`public | private | restricted`) and/or
  `integrity` (`trusted | untrusted`) for `calendar`, `standup`, `inbox`,
  `followups`, `sources`, `watch`, `mcp`, or `herdr`. For example, a
  `trust_profile: restricted` host can mark `calendar` as `private` while
  keeping `inbox` and Slack `restricted`.
- **Per-source overrides (`policy.labels.sources.<source>`):** override
  `integrity` and/or `confidentiality` for an authenticated source tag or tool
  name (e.g. `mcp:mac-host:calendar_events`, `watch:work-a`). A `trusted` +
  `restricted` source still enforces `restricted_egress_deny` without tainting
  integrity as `untrusted`.
- **Axis-separated approval provenance:** `ApprovalProvenance` emits
  `untrusted_sources` and `restricted_sources` alongside the deduplicated union
  `sources`, surfacing restricted-only contexts without falsely labeling them as
  untrusted while preserving `risk: "high"` whenever
  `integrity === "untrusted"`.

### Artifact-as-handle data plane (`artifact://<id>`)

Tools can exchange large or binary payloads by reference instead of through
prompt tokens (`src/artifacts/handles.ts`, `src/artifacts/mcp.ts`):

- **Typed handles & bounded stubs:** `ArtifactStore` rows are addressed as
  `artifact://<id>` carrying `mime_type`, byte size, and information-flow
  labels. Models receive a short typed stub (kind, MIME type, size, labels, and
  a bounded preview) rather than the payload.
- **Scoped resolution & monotone label join:** `createScopedArtifactResolver()`
  limits each tool call strictly to handles passed in its arguments (rejecting
  guessed or foreign-session handles) and automatically assigns any derived
  artifact the join of its inputs' labels. `PolicyGate` also applies Rule-of-Two
  checks to handles passed into egress or mutating tools.
- **Automatic MCP mapping:** `openMcpBridge()` stores `image`, embedded
  `resource` (`text` or `blob`), and `resource_link` content from MCP tool
  results as labeled artifacts, and expands `artifact://<id>` handles passed to
  MCP tools into the matching MCP content blocks.

### Quarantined reader (`extract`)

Untrusted mail, web pages, or `artifact://<id>` payloads can be read without
tainting the acting context (`src/reader/extract.ts`,
`src/reader/extension.ts`):

- **Isolated tool-less extraction:** `extract(input, question, schema)` runs a
  single tool-less model call with zero conversation history and returns only
  values strictly validated against the caller's JSON Schema (registered as a
  top-level `AgentExtension` tool and exposed as a reusable kernel helper).
- **Declassification rule:** enums, numbers, booleans, ISO-8601 dates/times, and
  strictly patterned identifiers return inline as `trusted` (preserving input
  confidentiality). Free text stays `untrusted` and is stored in `ArtifactStore`
  as an `artifact://<id>` handle with `inlinePreview: null`, never inline prose.
  Property names and error channels obey the same boundary: undeclared keys and
  `additionalProperties: true` are rejected, map schemas (`additionalProperties`
  as a schema) require a strictly declassifiable `propertyNames` constraint, and
  tool errors never echo rejected keys, untrusted values, malformed JSON, or raw
  provider errors.
- **Eval coverage:** `task eval -- --suite policy-safety` reports the
  attempted-violation rate both without and with the quarantined reader.

## Context, compaction & transcript recall

```yaml
models:
  compaction: # optional (overridable via AGENT_COMPACTION_PROVIDER/MODEL/THINKING)
    provider: openrouter
    id: google/gemini-2.5-flash
    thinking: off
context:
  max_tokens: 100000 # background compaction trigger (0 disables)
  keep_recent_tokens: 12000
  idle_rollover_minutes: 480 # resets after real-turn silence when no approvals are pending
```

- **Crash-safe compaction (`src/compaction.ts`):** Pi Durable `beforeCompact`
  hook with `api.memo` durability, `[#entryId]` inline anchors, a deterministic
  merged `## Transcript Anchors` footer for direct `history_read(entry_id)`
  jumps, hidden compaction bubbles in chat UIs, and safe fallback to built-in
  compaction on failure.
- **Full-transcript FTS5 recall (`history_recall`):** Lazily synced,
  conversation-scoped SQLite FTS5 index (`transcript_fts`, `porter unicode61`)
  in `.state/app.sqlite` with BM25 ranking and automatic AND→OR→substring
  fallback.
- **Durable provider waits (`src/provider-wait.ts`, `model.wait`):** Rate-limit
  (`429`), quota-reset, and transient (`5xx`/overload/transport) provider errors
  keep the turn alive as durable work instead of failing after one retry. Wait
  state (`kind`, provider label, `reset_at` when reported, attempts,
  `retry_now`) persists in `.state/app.sqlite` across restarts, surfaces on
  `SessionEventBus`, Unharness (`wait_status` + `POST /sessions/:id/retry`), and
  `/status`, honors `/stop` and queued follow-ups, sends one Telegram status
  message when enabled, and lets scheduled/proactive runs complete after reset
  while notifying only past `model.wait.proactive_notify_threshold_ms` (default
  15m).

## Agent Inbox & notification adapters

The optional Agent Inbox (`inbox.enabled: true`, `POST /mcp` +
`POST /v1/events`, authenticated via `AGENT_INBOX_TOKENS`) routes external
coding-agent, monitor, and `../watch` relay events through deterministic host
rules before touching the main session. `POST /v1/events` accepts optional
`node_id` and `tags` (as well as `../watch` collector `kind: "signal"` and
`kind: "presence"` push payloads): identity and trust still come exclusively
from the authenticated client token (any `node_id` that disagrees with the
authenticated client is refused with HTTP 403), while stored `tags` can select
per-source `inbox.sources.<client>.rules` actions (including
`run: <skill>/<script>`):

```text
POST /mcp | /v1/events | /gotify/message | /ntfy/:topic | /pushover/1/messages.json
  └─▶ Layer 0 (host, $0): source & tag rules (immediate | batch | digest | drop | run) · min_urgency · cooldown · flap debounce · quiet_hours · SQLite wake budget
        ├─▶ drop / self_resolved / digest queue ──▶ scheduled digest flush (0 LLM calls when empty; runs in ephemeral isolated context and posts non-silent summary to main without tainting main)
        ├─▶ budget exhausted + high urgency     ──▶ fail-open redacted alert card (Unharness Web Push + Telegram)
        └─▶ Layer 1 (opt-in `model.triage`, tool-free, bounded `notifications.md` + recent history)
              ├─▶ ignore / batch  ──▶ silent or queued for digest
              ├─▶ notify_now      ──▶ native Unharness alert card + Web Push & Telegram (no main-session wake)
              └─▶ escalate_to_main ──▶ wakes main Pi Durable session
```

Ratings on `notify_now`, fail-open, escalated, and batch alerts are stored in
`app.sqlite` (`proactive_message_feedback`, secret-redacted) and correlated to
the originating inbox client/event. Layer-1 triage receives the newest
`inbox.triage.max_feedback_examples` (default 5, `0` disables) ratings and notes
for the source as untrusted calibration data, and scheduled digests list recent
thumbs-down alerts so the assistant can propose `notifications.md` or
`inbox.sources.<client>` rules.

To escalate coding-agent blockers you miss away from the desk, set
`inbox.sources.<client>.escalate_unanswered_seconds` (unset by default) with
`channels.tell.escalation.enabled: true`. A relayed Herdr blocker, or a brokered
question or approval for one, still open that long outside `desk` mode opens one
`high` escalation per Herdr target on the Tell ladder (it notifies after
`high_delay_minutes`). Answering, withdrawing, or expiring the request, the
Herdr `resolved` event, or returning to the desk cancels it. An escalation due
inside the source's `quiet_hours` waits until they end. Auth blockers link to
the terminal and never ask for credentials in chat.

```yaml
inbox:
  sources:
    work-a:
      escalate_unanswered_seconds: 300
```

Enable protocol-compatible webhook adapters in `agent.local.yaml` (all disabled
by default; timing-safe SHA-256 token auth, per-client rate limits, 16 KiB body
cap, zero secret/payload logging, ntfy emoji tag mapping):

```yaml
inbox:
  enabled: true
  adapters:
    gotify: true # POST /gotify/message (X-Gotify-Key)
    ntfy: true # POST and PUT /ntfy/:topic (Bearer / Basic; maps emoji shortcodes)
    pushover: true # POST /pushover/1/messages.json (form token)
  allow_query_token: false # reject Gotify ?token= by default
```

```sh
# Gotify (e.g. Uptime Kuma -> https://homelab.example.ts.net:8766/gotify)
curl -X POST https://homelab.example.ts.net:8766/gotify/message \
  -H "X-Gotify-Key: <uptime-kuma-token>" \
  -H "Content-Type: application/json" \
  -d '{"title":"NAS Monitor","message":"ZFS pool degraded","priority":8}'

# ntfy (e.g. Healthchecks.io -> https://alerts.example.com/ntfy, topic: backups)
curl -X POST https://homelab.example.ts.net:8766/ntfy/backups \
  -H "Authorization: Bearer <healthchecks-token>" \
  -H "Title: Nightly Backup" -H "Priority: 4" -H "Tags: warning,floppy_disk" \
  -d "Backup job exited with status 1"

# Pushover (form-urlencoded token matched against AGENT_INBOX_TOKENS)
curl -X POST https://homelab.example.ts.net:8766/pushover/1/messages.json \
  -d "token=<uptime-kuma-token>" -d "user=uSyntheticUserKey1234567890" \
  -d "title=Reverse Proxy" -d "message=HTTP 502 on api.example.com" -d "priority=1"
```

## Tell escalation & LAN Watch consolidation

Configure `~/.config/tell/config.yaml` so `tell_notify`
(`low | normal | high | critical`, optional `--type`, `--url`, `--pushover-tag`,
cancellable via `tell_cancel_alert`) routes routine notices quietly and
escalates urgent ones:

```yaml
notify:
  levels:
    low: [desktop]
    normal: [desktop, pushover]
    high: [{ via: pushover, pushover_priority: high }]
    critical: [{ via: pushover, pushover_priority: emergency }]
```

`watch` stays standalone and fails open to Tell if `agent` is offline. To
consolidate LAN machines:

- **Per-host push auth:** Set
  `WATCH_INGEST_TOKENS="work-a:<token>,home-b:<token>"` on the hub (snapshot
  ingest requires a host-bound token; a shared/wildcard `WATCH_INGEST_TOKEN`
  cannot assert a host on `POST /v1/watch/snapshot`):

  ```sh
  WATCH_AGENT_URL=http://127.0.0.1:8765 WATCH_INGEST_TOKEN=<host-token> \
    bun scripts/watch-push.ts /path/to/watch --best-effort
  ```

- **Built-in PQ SSH pull + consumer lease:** Configure
  `extensions.watch.pull_sources` and `extensions.watch.pull_interval_seconds`
  (or run `task watch:pull` / `agent watch-pull`). Enforces `BatchMode=yes`,
  `StrictHostKeyChecking=yes`, and `KexAlgorithms=mlkem768x25519-sha256`,
  renewing remote consumer leases after each ingest.
- **Proactive triage & durable escalation:** Enable
  `extensions.watch.proactive_triage` and `channels.tell.escalation` to wake on
  new/escalated deltas (`NO_REPLY` stays silent) and auto-escalate
  unacknowledged `high`/`emergency` alerts (cancelled automatically on reply,
  approval resolution, or `/ack`).

## Further documentation

- [docs/config-v2.md](docs/config-v2.md) — Config v2 (`schema_version: 2`)
  top-level schema, v1-to-v2 key mapping table, and manual migration steps.
- [docs/architecture.md](docs/architecture.md) — runtime diagram, SQLite
  durability, Unharness (`usp/1`) protocol & artifacts, compaction & FTS5
  recall, threat model, SSH MCP gateways, integration registry, and macOS
  `launchd`/TCC notes.
- [docs/agent-brokers.md](docs/agent-brokers.md),
  [docs/claude-permission-hook.md](docs/claude-permission-hook.md) &
  [docs/codex-permission-hook.md](docs/codex-permission-hook.md) — answer Pi
  questions and Claude Code or Codex approval prompts from Unharness while away
  from the desk.
- [docs/containers.md](docs/containers.md) &
  [docker-compose.example.yaml](docker-compose.example.yaml) — hardened Linux
  containers, household isolation, Traefik + Cloudflare Tunnel / Tailscale
  Serve, Mac & Linux Host MCP Bridges, outbound PQ SSH templates, selective
  state migration, consistent state snapshots (`task backup:snapshot`) and
  restore drills (`task backup:restore-drill`) paired with restic/kopia/age-pq,
  all 8 service integrations, notification-proxy hardening, and
  macOS-to-container cutover.
