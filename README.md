# agent

Durable personal assistant on Bun and
[`@earendil-works/pi-durable`](https://github.com/earendil-works/pi). Runs
natively on macOS (`launchd`) or in hardened Linux containers with persistent
memory, approval-gated tools,
[Unharness](https://github.com/brettinternet/unharness) (`usp/1`) & Telegram
chat, [Tell](https://github.com/brettinternet/tell) escalation, multi-host
[Watch](https://github.com/brettinternet/watch) consolidation, and
[Herdr](https://herdr.dev) coding-agent supervision.

```text
Unharness PWA (usp/1) ──┐
Telegram (optional) ────┼──▶ agent (Bun + pi-durable SQLite)
Inbox / Watch / CLI ────┘      ├── PolicyGate    Tier 1 auto · Tier 2 SHA-256 approve · Tier 3 deny
                               ├── Data Plane    taint labels · artifact:// handles · quarantined extract()
                               ├── Context       curated Markdown · SQLite FTS5 · anchored compaction · /deep
                               ├── Fleet         Herdr supervision (desk / away / autopilot) · Tell escalation
                               └── Extensions    macOS & vault · MCP · codemode skills · 8 homelab integrations
```

Personal reference agent for Unharness (`usp/1`), not a general-purpose
framework; currently expects a sibling `../unharness` checkout until
`@unharness/protocol` is published. Tracked files are public-safe—personal
config, persona, secrets, and state live in gitignored `agent.local.yaml`,
`SOUL.local.md`, `.env.local`, and `.state/`.

## How it works

### Policy-gated tools & information flow

There is no generic `bash` tool. Every tool call passes through `PolicyGate`
(`beforeTool`), with Tier-2 approvals bound once to
`SHA-256(toolName + canonicalArgs)` and executed in host code. Enabled tools
register in a pinned order so prompt prefixes stay cache-stable across turns.

```text
Tool call ──▶ PolicyGate
                ├─ Tier 1 (auto)     read-only tools & explicitly allowlisted calendars/lists/folders
                ├─ Tier 2 (approve)  one-tap card bound to SHA-256(tool + canonicalArgs); atomic propose_plan batches
                └─ Tier 3 (deny)     policy.deny, unregistered tools (bash), raw terminal injection

Information-flow labels (policy.labels.mode: shadow | enforce)
  untrusted  + write   ──▶ escalates to high-risk Tier-2 approval with PROVENANCE WARNING
  untrusted  + egress  ──▶ requires approval interactively; denied in background runs
  restricted + egress  ──▶ hard deny (plus Live Voice withholding & anonymized calendar views)
```

- **Quarantined reader (`extract`):** Runs a tool-less, history-free model call
  against untrusted mail, web pages, or `artifact://<id>` payloads. Strictly
  typed scalars (enums, numbers, booleans, ISO-8601 dates, patterned IDs) return
  inline as `trusted`; free text stays `untrusted` behind an `artifact://<id>`
  handle instead of entering the acting context.
- **Artifact handles (`artifact://<id>`):** Large or binary payloads flow by
  typed reference with monotone label joins across tools and MCP bridges rather
  than through prompt tokens.
- **Skill scripts:** Optional `skills/*/scripts/*.js` programs run in QuickJS
  WASM (`@earendil-works/pi-codemode`) with only `PolicyGate`-checked tool
  bindings, pinned by SHA-256 approval (`skill_script_approve`), and execute
  with zero model tokens from `/run`, schedules, or inbox rules.

### Coding-agent fleet supervision

Supervise Pi, Claude Code, and Codex sessions across hosts from chat via Herdr
and agent brokers:

```text
/fleet

Attention
- `worker-api` · work-a · permission 3m · BL-42 · waits on approval "Run git push?"

Fleet
work-a · restricted
- `lead` · working 14m · BL-42 · `feat/auth`
  - `worker-api` · blocked 3m · BL-42 · waits on approval "Run git push?"
  - `worker-ui` · working 9m · BL-42 · `feat/auth-ui`
homelab
- `triage` · idle 22m
```

Supervision mode follows desk presence unless overridden:

| Mode              | What happens to agent prompts & blockers                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------- |
| `desk`            | Prompts stay at the host; active-desk completions stay quiet                                            |
| `away`            | Blockers relay to Unharness with one-tap approve/answer, `/grant` scopes, and optional Tell escalation  |
| `autopilot <dur>` | Host-configured `supervision.autopilot.rules` resolve routine approvals automatically (none by default) |
| Return (`/brief`) | Summarizes autopilot decisions and fleet state changes since you stepped away                           |

### Zero-token event funnel (Agent Inbox)

External monitors, coding-agent hooks, and `../watch` relays pass through
deterministic host rules before spending tokens or waking the main session:

```text
POST /mcp | /v1/events | /gotify/message | /ntfy/:topic | /pushover/1/messages.json
  └─▶ Layer 0 (host, $0): token auth · tag rules · cooldown · flap debounce · quiet hours · wake budget
        ├─▶ drop / digest / skill script ──▶ zero tokens (isolated digest flush; never taints main)
        ├─▶ budget exhausted + high      ──▶ fail-open redacted alert card
        └─▶ Layer 1 (`models.triage`, tool-free, calibrated by thumbs-down feedback)
              ├─▶ ignore / batch         ──▶ silent or queued for digest
              ├─▶ notify_now             ──▶ native Unharness alert card + Web Push (no main wake)
              └─▶ escalate_to_main       ──▶ wakes main durable session
```

Marking a proactive alert card done persists its correlation in SQLite and
suppresses redundant follow-ups and digest repeats without calling a model.

### When the model provider fails

A failed model call ends the run as `failed` with a short reason (out of
credits, key rejected, rate limited, unavailable), never the provider's text.
The app thread and Telegram say that no reply is coming. A due reminder is sent
as its own text, marked as unprocessed, and failures caused by the provider
refusing every call do not pause schedules.

While a provider is out of credits or rejects the key, its sessions show that in
the app, and one alert goes out through app push, Telegram, and Tell. The outage
ends, with one more message, when a full agent run on that provider gets its
answer: a chat reply, a scheduled run, a reminder, or an inbox or watch run.
Small calls such as triage and titles end it only for a provider that no full
run uses.

With a model from another provider in `models.fallbacks`, work continues during
the outage: that model answers every call, starting with the one that found the
outage. The alert is sent when that call is over, or after 30 seconds, and it
and the app name the model once it has answered. Each run's details show the
model that replied; the session keeps its chosen model. While there is work, one
agent run every 15 minutes tries the refusing provider first, and everything
returns to it once it answers. Rate limits and overload still wait and retry.
Spend limits count the backup at its own price.

### Durable runtime, traces & evals

Turns, tool calls, provider rate-limit waits (`429`/quota resets), DST-safe
schedules, and compaction checkpoints survive crashes and restarts in owner-only
SQLite under `.state/`. Compaction injects `[#entryId]` anchors for direct
`history_read` jumps alongside a lazily synced FTS5 transcript index
(`history_recall`). Every model and tool call writes bounded spans and spend
rows to SQLite, enforced by `budgets` circuit breakers:

```text
$ task traces -- --last 1
Trace 8c4f1e29a0b3  2026-04-12T18:04:11.204Z  session=main  run=run_01J
agent.turn [main] · anthropic/claude-sonnet-4-6 · 2410ms · in=1.2k out=310 cacheR=18.4k cacheW=640 (91% hit) · $0.0142
  ├─ tool.call [main] · tool=calendar_agenda · 84ms
  └─ tool.call [main] · tool=fleet_status · 112ms
```

Measure prompt, harness, and model changes offline against replayed transcripts
or live shadow traffic before switching defaults:

```sh
task eval -- --model faux/faux-1 --suite all --repeat 3      # replay suites + JSON/Markdown scorecards
task eval:capture -- --until-entry 42 --suite tool-routing   # capture private offline fixture from .state/
task eval:shadow -- --days 7                                 # compare shadow candidate vs primary on live turns
task traces -- --shadow-summary --days 7                     # inspect policy.label.shadow would-be escalations
```

## Quickstart

```sh
task init                    # install pinned tools, deps, git hooks, .env.local, agent.local.yaml
task chat                    # interactive local REPL (faux provider by default)
task start                   # foreground daemon (Unharness / Inbox / Watch / Herdr / Telegram)
task pair                    # mint a single-use 90s Unharness #pair=<code> link (-- --name "Phone")
task devices                 # list, rename, or revoke paired Unharness devices
task doctor                  # offline & live checks for config, env, trust profiles, and channels
```

Minimal local overrides:

```dotenv
# .env.local (resolved fail-closed via Varlock; never committed)
ANTHROPIC_API_KEY=...              # or OPENAI_API_KEY / OPENROUTER_API_KEY / GEMINI_API_KEY (`task login` for Codex OAuth)
UNHARNESS_PUBLIC_URL=https://agent.example.ts.net
AGENT_INBOX_TOKENS=...             # optional: "client:token,..." pairs (tokens >= 16 chars)
WATCH_INGEST_TOKENS=...            # optional: per-host "host:token,..." pairs
```

```yaml
# agent.local.yaml (schema_version: 2; deep-merges over agent.yaml; lists replace)
schema_version: 2
models:
  primary: { provider: anthropic, thinking: low }
  deep: { thinking: high }
  triage: { provider: openrouter, id: google/gemini-2.5-flash, thinking: off }
  compaction:
    { provider: openrouter, id: google/gemini-2.5-flash, thinking: off }
channels:
  unharness: { enabled: true }
  telegram: { enabled: false }
  tell: { enabled: true }
extensions:
  macos: { notes_vault_dir: ../notes }
  herdr:
    enabled: true
    allowed_roots: [~/dev]
    default_kind: pi
    default_worktree: true
```

**Deployment:** Run natively on macOS with `task service:install` (`launchd`),
expose host-local macOS/Linux tools over a bridge with
`task service:bridge:install`, or deploy hardened per-member Linux containers
with [docker-compose.example.yaml](docker-compose.example.yaml) and
[docs/containers.md](docs/containers.md). Run `task ci` (or `task ci:linux`) for
the full verification gate.

## Channels, tools & integrations

- **Unharness (`usp/1`, primary):** Desktop & iOS PWA served same-origin with
  resumable SSE, multi-session threads, inline approval/question/alert cards,
  thumbs feedback, stateful card resolution, Web Push with presence suppression,
  attachments, per-run traces, provider wait controls, and opt-in **Live Voice**
  (`websocket` relay default; `webrtc` requires explicit `allow_webrtc: true`;
  call minutes and estimated per-model USD appear in `/usage`; optional
  `provider: cascaded` answers with the main model via streaming STT/TTS, see
  [docs/cascaded-live-voice.md](docs/cascaded-live-voice.md)).
- **Telegram (optional fallback):** Disabled by default; supports text, voice
  STT, media/PDF attachments, inline approval & question buttons (multi-select
  questions take a typed reply such as `1, 3`; `ask_user` can group related
  questions, asked one at a time and delivered together; on a question without
  free text, a reply with anything unrecognized records nothing), and copyable
  drafts.
- **Voice STT (`voice.stt`) & Read Aloud TTS (`channels.unharness.tts`):** STT
  is shared by both channels (local Whisper `mlx_whisper`/`whisper-cli` first;
  cloud OpenRouter, OpenAI, Deepgram `nova-3`, ElevenLabs `scribe_v2` only with
  `allow_cloud_fallback: true` or a cloud `provider`; Unharness advertises
  `voice_stt` and accepts `POST /usp/v1/transcribe?model=`). Standalone STT,
  Read Aloud TTS, paid `web_search`/`web_fetch` fallback calls, handoff
  generation, and Live Voice calls all meter into `/usage` and
  `GET /usp/v1/usage`. Legacy `channels.telegram.voice` still loads.

| Area                 | Highlights                                                                                                                       |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Core & memory**    | Temporal `memory_items` + weekly `memory.hygiene`, FTS5 `history_recall`, `ask_user`, `create_draft`, `/deep`, schedules         |
| **macOS & notes**    | Calendar, Reminders, Contacts, folder-scoped Apple Notes, Mail, iMessage (native or bridged), plus cross-platform Markdown vault |
| **Web, Git & MCP**   | `web_search`, SSRF-safe `web_fetch`, `git_inspect`, `skill_read`, stdio/HTTP/SSH MCP with progressive delegation                 |
| **Fleet & Watch**    | `fleet_status`, `herdr_*`, `watch_*` (PQ SSH `mlkem768x25519-sha256` pulls + consumer leases), `tell_notify`                     |
| **Integrations (8)** | Opt-in & SSRF-hardened: Home Assistant, Homelab, Mealie, SparkyFitness, GitHub, Miniflux, Linkding, Media (Plex/Seerr/Tautulli)  |

Multi-host boundaries support `trust_profile: restricted` (strictest-wins across
Watch, Calendar, Herdr, MCP, and Memory) and cross-host write guards. See
`agent.example.yaml` and [docs/containers.md](docs/containers.md) for per-source
options and secret env vars.

## Commands

| Command                                                | Action                                                                         |
| ------------------------------------------------------ | ------------------------------------------------------------------------------ |
| `/status` · `/usage [today\|7d\|30d]`                  | Models, provider waits, tasks, approvals, Watch/Herdr · spend, budgets, groups |
| `/deep <request>` · `/think [level]`                   | Spawn deep-reasoning worker · inspect or change session thinking effort        |
| `/run [<skill>/<script> [json]]`                       | List or run a SHA-256-approved codemode skill script (zero model tokens)       |
| `/schedules [all \| pause\|resume\|run\|delete id]`    | Inspect or control recurring DST-safe durable schedules                        |
| `/new [note]` · `/compact` · `/handoff`                | New thread · compact context · emit redacted portable handoff artifact         |
| `/note <text>`                                         | New Apple Note in `extensions.notes.default_folder` (first line = title)       |
| `/fleet [host]` · `/dispatch <tpl> <cwd>`              | Coding-agent tree (no model call) · propose approval-gated agent launch        |
| `/runs` · `/run adopt <target>` · `/run close <id>`    | Track, adopt, or close supervised coding-agent runs                            |
| `/away [dur]` · `/autopilot <dur>` · `/desk` · `/mode` | Override supervision mode or return to presence tracking                       |
| `/grant <id> [dur]` · `/grants` · `/autopilot log`     | Approve & scope similar agent requests · inspect grants & autopilot decisions  |
| `/brief`                                               | Catch up on autopilot decisions and agent changes since the last brief         |
| `/approvals` · `/approve` · `/deny` · `/ack` · `/stop` | Manage pending approvals, Tell escalations, or active runs                     |

## Documentation

| Doc                                                                                                                               | Covers                                                                                                   |
| --------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [docs/architecture.md](docs/architecture.md)                                                                                      | Runtime architecture, SQLite durability, `usp/1`, compaction & FTS5, threat model, SSH MCP, `launchd`    |
| [docs/fleet.md](docs/fleet.md)                                                                                                    | Fleet labels, supervision modes, grants, runs, keepalive budgets, blocker recommendations, return briefs |
| [docs/agent-brokers.md](docs/agent-brokers.md)                                                                                    | Brokered agent questions/approvals, autopilot rule schema, HTTP & federated transports                   |
| [docs/claude-permission-hook.md](docs/claude-permission-hook.md) & [docs/codex-permission-hook.md](docs/codex-permission-hook.md) | Relaying Claude Code and Codex permission prompts to Unharness                                           |
| [docs/containers.md](docs/containers.md) & [docker-compose.example.yaml](docker-compose.example.yaml)                             | Hardened Linux containers, household isolation, Host MCP Bridges, backups, and all 8 integrations        |
| [docs/config-v2.md](docs/config-v2.md) & [agent.example.yaml](agent.example.yaml)                                                 | Config v2 (`schema_version: 2`) schema, v1 migration, and commented host overrides                       |
| [docs/harness-2027.md](docs/harness-2027.md)                                                                                      | Harness kernel architecture, benchmarks, and design rationale                                            |
| [docs/cascaded-live-voice.md](docs/cascaded-live-voice.md)                                                                        | Cascaded Live Voice (STT → main model → TTS): measured latency, barge-in, and cost vs native STS         |
