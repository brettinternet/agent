# Architecture & Operations

> **2027 Evolution Plan:** See [`docs/harness-2027.md`](./harness-2027.md) for
> the planned kernel primitives, `AgentExtension` on Pi Durable extensions,
> trace spans and spend circuit breakers, the replay-first eval suite,
> information-flow labels, and sandbox sidecars.

## Runtime Overview

```text
Unharness PWA (`usp/1` SSE) ──┐
Telegram Bot (long-polling) ──┼──▶ AgentService (Bun + @earendil-works/pi-durable)
Local CLI (`task chat`) ──────┤         │
Inbound MCP / HTTP Inbox ─────┤         ├── Storage: BunSqliteStorage (.state/session.sqlite)
NDJSON stdin / scripts ───────┘         │            + exclusive lock (.state/owner.sqlite)
                                        │            + app DB (.state/app.sqlite)
                                        ├── SessionEventBus (live pub/sub + durable session_events replay log)
                                        ├── ArtifactStore (.state/artifacts/ blobs + app.sqlite metadata)
                                        ├── Compaction (`beforeCompact` + `api.memo` + `[#entryId]` anchors + FTS5 recall)
                                        ├── PolicyGate (beforeTool hook: Tier 1/2/3 + SHA-256 approvals)
                                        ├── MemoryStore (curated Markdown + daily notes + SQLite FTS5)
                                        ├── DeepWorker (`agent.deep_worker` background tasks on `models.deep`)
                                        ├── Reminders & Schedules (durable Pi tasks, DST-safe cron/interval, isolated runs)
                                        ├── Extensions (`src/extensions/registry.ts` `AgentExtension` registry + shared HTTP/SSRF/output helpers)
                                        ├── WatchStore (+ optional authenticated POST /v1/watch/snapshot + periodic PQ SSH pull)
                                        ├── TellNotifier (`tell --json notify` + `tell pushover cancel` escalation bridge)
                                        ├── HerdrClient + HerdrWatcher (CLI + Unix socket / remote machine supervision)
                                        └── macOS, Vault & Skills (argv-only JXA, O_NOFOLLOW Markdown vault, fail-closed `skill_read`)
```

## Provider Failures

- `src/provider-error.ts` turns provider error text into a kind and a fixed
  sentence, and run results, thread notices, alerts and logs carry only that.
  The provider text itself stays in the trace, the durable session records and a
  follow-up's stored triage reason.
- `waitForReply` returns `null` when there is no answer. Interactive channels
  pass `explainFailure` to get the notice instead.
- `src/provider-health.ts` keeps one `provider_outages` row per refusing
  provider (out of credits, key rejected) in `app.sqlite`. Any refused `Models`
  call starts an outage. Only an agent run's answer (a Pi Durable generation:
  chat, schedule, reminder, inbox, watch, deep worker) from a call started after
  the last refusal ends it; small `completeSimple` calls do not. The exception:
  a provider that no agent run can use (not that of the primary or deep model,
  nor of any session's current model, which covers schedules) recovers with its
  next successful small call. Sessions on that provider, archived ones included,
  show `SessionSummary.error` while it lasts, and each outage is logged and
  announced once, across restarts.
- `ProviderHealth.withBackup` wraps the observed `Models` inside the wait
  controller and the spend guard, so every caller is covered (the shadow runner
  uses the unwrapped one). A refused call that has streamed nothing goes to the
  first entry of `models.fallbacks` on another provider that works, and the wait
  controller then waits for that one as usual. `beforeRequest` marks agent runs:
  one per 15 minutes tries a refusing provider first and stays on it through its
  tool calls, until a call fails or is stopped. Small calls do so only for a
  provider no run can use. If nobody answers, the call reports the requested
  model's own error. Runs use the entry's `thinking`; small calls keep theirs,
  because their output limit is short. pi-ai adapts thinking, tool call ids,
  images and deferred tools of another provider's messages, and a context too
  long for the backup is compacted. `provider_outages.backup` holds the fallback
  that last answered, and alerts and session errors name only that one. A new
  outage is held back until the call that found it is over, at most 30 seconds,
  so one alert covers every provider that call found refusing. Answers carry
  their real provider and model into the spend ledger, traces and
  `run.finished.usage.model_id`.
- Schedule runs that fail with out of credits, key rejected, or unavailable do
  not count toward the three-failure pause. Already paused schedules stay
  paused.

## Storage & Crash Recovery

- `.state/` is enforced owner-only (`0700`), canonical, non-symlinked, and free
  of world/group readable files.
- `.state/owner.sqlite` holds a SQLite `BEGIN EXCLUSIVE` transaction for the
  lifetime of the process. Competing instances fail immediately; `SIGKILL`
  releases the OS lock cleanly without stale-PID lock stealing.
- `.state/session.sqlite` runs `BunSqliteDatabase` (`src/storage/bun-sqlite.ts`)
  verified directly against `@earendil-works/pi-durable/testing`'s storage
  conformance suite, plus subprocess `SIGKILL` recovery tests
  (`src/tests/recovery.test.ts`).
- `.state/app.sqlite` holds non-transcript structured tables: `memory_items`
  (temporal validity windows `valid_from`/`valid_until`, supersession
  `superseded_by`, `confidence`, BL-67 `labels`, and `provenance_entry_id`) +
  `memory_fts`, `transcript_entries` + `transcript_fts` +
  `transcript_sync_cursor` (lazily synced, conversation-scoped FTS5 search index
  for `history_recall`), `approvals`, `watch_hosts` / `watch_items` /
  `watch_followups`, `channel_state` (Telegram durable update offset and last
  active chat ID), `session_event_meta` / `session_events` (channel-neutral Live
  Event Bus durable replay log with monotonic per-session `seq`, indexed
  `seq > lastSeq` replay, bounded retention, and truncated-cursor snapshot
  fallback), `schedule_seen` / `schedule_state` (schedule-scoped deduplication
  sets and bounded JSON checkpoints for recurring workers, isolated from
  personal memory and cleaned up on schedule deletion), and `artifacts`
  (channel-neutral Artifact Store metadata with SHA-256 ETags, 4 KiB UTF-8
  inline previews, and TTL/count retention).
- `.state/artifacts/` stores immutable owner-only (`0600`) artifact blobs
  (rendered SVG visuals, typed `create_draft` drafts with validated
  `channel`/`to`/`subject` hand-off metadata on `artifact.created.draft`,
  round-tripped Unharness user message attachments stored via the shared
  `src/channels/media.ts` pipeline, declarative `card` artifacts
  `application/vnd.unharness.card+json` for native inbox alerts and structured
  direct-executed tools such as `herdr_snapshot`, untruncated `json` artifacts
  for generic direct-executed JSON tool outputs including
  `[host=... server=...]` MCP-prefixed payloads, and oversized `>4 KiB` tool
  outputs) read and written with canonical path containment and `O_NOFOLLOW`,
  served lazily over `GET /usp/v1/artifacts/:id` with `ETag` /
  `304 Not Modified` and `X-Content-Type-Options: nosniff`.
- Multi-session runtime (`src/sessions.ts`, `src/kernel/sessions.ts`,
  `src/kernel/runtime.ts`): `main` stays pinned as `default: true`
  (non-archivable), while users and opt-in `surface_session` schedules run in
  separate ownerless durable Pi conversations persisted in `agent_sessions`
  (`.state/app.sqlite`). Each session has its own `PiEventBridge`, durable event
  log (`epoch` + `seq`), `read_seq` cursor, steering/stop controls, persisted
  per-session `thinking_level` options (`GET /usp/v1/sessions/:id/options`,
  `PUT /usp/v1/sessions/:id/options/:id`, non-durable `session.options.updated`
  live sync across picker, `/think`, Telegram, and startup model fallbacks),
  `/new` and compaction lifecycle, and push doorbell routing. Auto-generated
  concise titles arrive as non-durable `session.updated` events and yield
  permanently to explicit user renames (`PATCH /usp/v1/sessions/:id`). Curated
  memory is shared across all sessions; `PolicyGate` approvals
  (`approvals.session_id`), escalations, and background deep workers are scoped
  to the originating session, and archiving a secondary session
  (`POST /usp/v1/sessions/:id/archive`) stops active work, withdraws pending
  approvals (`status: "withdrawn"`), clears unread/attention counts, and blocks
  new messages until restored (`POST /usp/v1/sessions/:id/restore`).
- Unharness (`src/channels/unharness/` — `server.ts`, `streams.ts`,
  `live-voice.ts`, `commands.ts`, `artifacts.ts`, `traces.ts` — plus
  `src/channels/web-push.ts`) implements `usp/1` under `/usp/v1` as the
  recommended primary delivery and Web Push channel, with
  `channels.telegram.enabled: false` supported as a first-class mode with zero
  `task doctor` warnings (displaying full deep-worker results with
  `create_draft` artifacts, proactive Watch triage replies, native inbox alert
  cards, and proactive Herdr watcher alerts with Web Push doorbells). It
  persists hashed device tokens (`usp_devices`), single-use pairing code hashes
  (`usp_pairing_codes`), and push subscriptions (`usp_push_subscriptions`) in
  `.state/app.sqlite`; auto-generates owner-only (`0600`) P-256 VAPID keys in
  `.state/usp-vapid.json` (or loads `UNHARNESS_VAPID_*` env overrides) for
  pure-WebCrypto RFC 8291/8292 declarative push doorbells + AES-256-GCM sealed
  previews; suppresses Web Push for actively viewing devices via
  `POST /usp/v1/presence` (in-memory `DevicePresenceRegistry`); supports message
  deletion via `DELETE /usp/v1/sessions/:id/messages/:messageId` +
  `message.deleted` SSE events (`delete_message` capability); parses advisory
  per-turn `client_context` (`device`, `input`, `timezone`) into an ephemeral
  `beforeRequest` harness hint (never persisted as memory or shown as a user
  bubble, and never silently re-zoning stored schedules); exposes
  `POST /usp/v1/transcribe` (Opus/MP4/M4A/OGG; optional `?model=` from the
  `voice_stt` catalog of local Whisper and opt-in OpenRouter, OpenAI, Deepgram,
  or ElevenLabs models, 400 on unknown); and enforces exact `allowedOrigins`,
  `Secure; HttpOnly; SameSite=Strict` cookies behind HTTPS /
  `X-Forwarded-Proto: https`, and per-IP + global sliding-window rate limiting
  on `POST /usp/v1/pair`. A typed or tapped answer that is stored but whose turn
  fails to start is still accepted (`202`): the card closes and a system message
  in the thread says no reply is coming. A queued message whose turn fails to
  start gets the same notice, and an ordinary message that cannot start returns
  a clean `500`.
  - **Pairing workflow (`scripts/pair.ts`, `task pair`, `agent pair`):**
    Out-of-band CLI pairing mints a single-use expiring 256-bit code stored
    hashed in `usp_pairing_codes` via `DeviceRegistry` +
    `SqlitePairingCodeStore`, outputting `<origin>#pair=<code>` (default 90s
    TTL, `--scopes read,send,approve`, `--send-only`, `--read-only`, `--url`,
    `--ttl`). Exchanging the code at `POST /usp/v1/pair` consumes it atomically
    in constant time and persists the paired device in `usp_devices`.
  - **Containerized deployment (`docker-compose.example.yaml`,
    `docs/containers.md`):** Runs as a hardened non-root Linux container using
    the `scripts/agent` CLI (`agent serve`, `agent pair`, `agent doctor`,
    `agent healthcheck`) with `extensions.macos.*` auto-disabled on Linux,
    serving the Unharness PWA same-origin with strict CSP behind Traefik +
    Cloudflare Tunnel or Tailscale Serve and optionally connecting to host-local
    tools over the Host MCP Bridge.
- **Live Voice (`src/channels/live-voice.ts`, `@unharness/live-voice`):** Opt-in
  full-duplex realtime voice channel (`channels.unharness.live_voice`, off by
  default) mounted on `UnharnessChannel` (`POST /sessions/:id/live/calls`,
  `POST /sessions/:id/live/calls/:call_id/context`,
  `DELETE /sessions/:id/live/calls/:call_id`, and
  `WS /sessions/:id/live/calls/:call_id/audio`). `capabilities.live_voice` is
  advertised only when enabled and fail-closed credentials resolve
  (`LIVE_VOICE_API_KEY` or `OPENAI_API_KEY`, or `base_url` for `self_hosted`).
  `websocket` is the default transport (same-origin WebSocket upgrade with exact
  `Origin` validation, single-use 256-bit `audio_ticket` in the first frame, and
  `LiveAudioRelay`); `webrtc` sends call audio over classical DTLS-SRTP directly
  from the client to the provider and requires explicit `allow_webrtc: true`.
  Optional `provider: cascaded` (`src/channels/cascaded-voice.ts`,
  `DEEPGRAM_API_KEY`) replaces the realtime voice model with streaming STT and
  TTS: finalized utterances are delegated verbatim to the durable main model and
  policy-approved `speakable` replies are synthesized directly, with word-based
  barge-in that clears in-flight TTS
  ([cascaded-live-voice.md](cascaded-live-voice.md)).
  - **Orchestration & durable trace:** `LiveCallController` delegates and steers
    turns through `AgentService.submit` with matching `whenBusy` mode,
    acknowledges open Tell escalations on voice turns, cancels active runs and
    deep tasks via `service.stop(false/true, sessionId)`, emits a durable
    `channel: "live_voice"` user message per delegated turn (passing the user's
    verbatim transcript into the model input for `user_stated` memory
    provenance), and writes a call-end Markdown transcript artifact plus system
    message on call termination. Realtime provider instructions include only
    `SOUL.md` plus a concise spoken-style block (never curated memory).
  - **Security & egress policy:** Tier-2 approvals stay strictly screen-only
    (voice never approves; grouped questions are read out and answered on
    screen; spoken deny and spoken question answers default to off; a spoken
    answer the question store rejects is reported as not recorded, while a
    stored answer whose turn fails to start closes the card and is reported as
    recorded with no follow-up). Actions are accepted only on finalized user
    speech turns, never in response to backend-injected context.
    `createAgentLiveContextPolicy` treats voice context as an egress channel: it
    injects only bounded summaries framed as `[UNTRUSTED_CONTEXT]`, never
    injects raw `tool.completed` output, and withholds anything from a
    `trust_profile: restricted` host (including subsequent replies and artifacts
    in tainted runs) from third-party providers; only `provider: self_hosted`
    may opt in via `allow_restricted_context: true`. Logs never record audio or
    transcripts.
  - **Limits, metering & drain:** Idle, disconnect, max-duration, and daily
    budget limits (`live_voice_usage` in `.state/app.sqlite`) terminate calls
    cleanly. Call counts, call time, and an estimated per-model USD spend
    (curated blended per-minute rates; none for `realtime_ws`/`self_hosted`)
    land in the `live_voice` caller rows of `spend_ledger` and a
    session-attributed `agent.live_voice` span in `trace_spans`, so they appear
    in `/usage` and `GET /usp/v1/usage` (including by session) and count toward
    `budgets.daily_usd`. Standalone STT (`stt`) and Read Aloud TTS (`tts`) also
    record duration/requests and estimated or provider-reported USD into
    `spend_ledger` and `trace_spans`. `SIGTERM` drain ends all active calls and
    closes provider sessions before exit so restarts leave no orphaned provider
    sessions.
  - **OpenRouter Realtime (Public Alpha):** After boot, the daemon checks
    `GET /api/alpha/realtime/models` (5s timeout, in the background) and drops
    curated OpenRouter models the account cannot use; when offline or the
    response is unrecognized, the curated catalog stays as-is. A failed
    OpenRouter handshake for an `openai/*` model retries on the matching direct
    OpenAI model when `provider: auto` and `OPENAI_API_KEY` (or
    `LIVE_VOICE_API_KEY`) are set; pin `provider: openrouter` to disable the
    fallback. Other failures return an actionable `502` naming the model and
    key.

## Context, Compaction, Deep Workers & Tool Dispatch

- **Context lifecycle (`src/context.ts`, `src/compaction.ts`):** When active
  context exceeds `context.max_tokens` (default `100000`), a Pi Durable
  `beforeCompact` hook summarizes older turns using optional `models.compaction`
  (`AGENT_COMPACTION_PROVIDER/MODEL/THINKING`, thinking defaulting to `off`),
  persisted via `api.memo` for crash safety and falling back to built-in
  compaction on error. Prompts inject `[#entryId]` markers and append a
  deterministic merged `## Transcript Anchors` footer so the model can jump
  directly to earlier entries via `history_read(entry_id)`. Compaction bubbles
  stay hidden in chat UIs, and `context.idle_rollover_minutes` (default `480`)
  ignores synthetic prompts so background turns never mask real idle time.
- **FTS5 transcript recall (`src/memory/transcript-index.ts`):**
  `history_recall` queries a lazily synced, conversation-scoped `transcript_fts`
  (`porter unicode61`) index in `.state/app.sqlite` with BM25 ranking and
  automatic AND→OR→substring fallback across the full transcript.
- **Portable handoffs (`src/handoff.ts`):** `/handoff [instructions]` and the
  `create_handoff` tool emit a schema-valid
  `application/vnd.unharness.handoff+json` artifact (`kind: "handoff"`)
  containing goal, summary, constraints, file/git references, `(#N)` transcript
  anchors, and open questions. Restricted-host entries and secrets are stripped
  before prompting and deterministically redacted from the output. Unharness
  advertises `capabilities.create_session.handoff: true`, and
  `POST /usp/v1/sessions` with a `handoff` payload seeds the new session's
  initial context via `reset(seed)`.
- **Deep worker (`src/deep-worker.ts`):** `/deep <request>` and `run_deep_task`
  spawn a durable background task (`agent.deep_worker`) running `models.deep`
  (default thinking `high` on live providers), tracked via `deep_task_status`
  and delivering final results plus `create_draft` artifacts to Unharness and
  Telegram.
- **Cache-stable prefix & volatile turn envelope (`src/context.ts`,
  `src/kernel/prefix.ts`):** Every model request orders context from most stable
  to most volatile: static system sections (`identity`, `safety`, `routing`,
  `skills`) and tool declarations, then curated core memory (`memory`, changing
  only when `memory_update_core` runs), then the append-only transcript, then an
  ephemeral volatile envelope (`formatVolatileTurnEnvelope`) carried only in the
  latest user turn (timestamp, `<client_context>`, inbox and presence hints).
  Prior transcript entries never persist timestamps or volatile hints, so
  consecutive turns keep the system/tool/memory prefix byte-identical with zero
  `pi.system` rewrites. Known cache-miss sources audited via `trace_spans`:
  persisted timestamps in `UserEntry` (fixed), split per-turn hints (fixed),
  compaction summarizer sharing the main eval session cache (fixed), and
  on-demand `enable_tools` tool-list mutations (removed in BL-62 and confirmed
  on real replay cases against the full production tool surface in BL-92).
- **Evidence-based `SOUL.md` slimming & on-demand skills (`SOUL.md`,
  `skills/self-diagnosis/SKILL.md`):** `SOUL.md` is kept compact (~2 KB) by
  retaining identity, the untrusted-data security boundary, approval/`ask_user`
  rules, and delegation/draft/visual rules. Removed rules are recorded below:
  - _Schedule mechanics (15m minimum, isolated session, coalescing, Tier-2
    gate)_: enforced in code (`src/schedules/schedules.ts`, `agent.yaml`
    `policy.approve`).
  - _Notification volume control (`notifications.md`, Layer-0/Layer-1 triage,
    `<recent_negative_feedback>` framing)_: Layer-1 triage is enforced in code
    (`src/inbox/router.ts`, `src/inbox/triage.ts`; verified on 8 real replay
    cases in BL-92 at 100.0% F1 on `claude-haiku-4.5` and 88.9% F1 on
    `openai/gpt-5.4-mini`). Real-case `tool-routing` A/B re-checking in BL-92
    found that removing the `notifications.md` → `memory_update_core` guidance
    regressed user alert-volume update turns on both model families, so BL-96
    restored concise routing guidance in `SOUL.md` and the `memory_update_core`
    / `memory_save` tool descriptions (`src/memory/tools.ts`) without altering
    prompt-cache prefix stability.
  - _Herdr coding-agent supervision & alert-triage tool lists_: enforced in code
    (`src/herdr/tools.ts`, `src/policy/gate.ts`, tool catalog) and confirmed
    unnecessary on real Herdr and homelab alert-triage replay cases in BL-92
    (identical targeted pass outcomes on both `claude-haiku-4.5` and
    `openai/gpt-5.4-mini`, within overall spread on `claude-haiku-4.5`).
  - _Three-repo self-diagnosis runbook (`watch`/`agent`/`unharness`)_: moved to
    on-demand Agent Skill `skills/self-diagnosis/SKILL.md` (allowlisted in
    `agent.yaml`, loaded via `skill_read`).
  - _`<copy ...>` XML syntax, attributes, Telegram copy rules, and `tel:`/
    `mailto:`/`sms:` link formatting_: replaced by typed `create_draft` tool
    enforced in code (`src/artifacts/draft-tool.ts`, `src/artifacts/store.ts`,
    `src/channels/telegram.ts`).
  - _Telegram `<details><summary>...</summary>...</details>` folding rule_:
    moved out of channel-neutral `SOUL.md` into
    `buildChannelFormattingInstructions` (`src/kernel/prefix.ts`), wired into
    the static `routing` section, `buildDeepWorkerInstructions`, and
    `buildScheduleWorkerInstructions` so Unharness-only runs use native Markdown
    plus `create_draft`/`send_visual` artifacts while Telegram-enabled runs keep
    expandable-card `<details>` guidance without breaking prompt-cache prefix
    stability.
  - _`<client_context>` advisory hint rules_: emitted directly inside the
    volatile `<client_context advisory="true">` envelope by `src/context.ts` and
    enforced in `src/kernel/prefix.ts`.
- **Pinned tool dispatch & worker tool groups (`src/tool-groups.ts`):** All
  enabled interactive tools register up front in a fixed pinned order so the
  prompt prefix never mutates mid-conversation (`BL-62`). Tool groups
  (`memory_admin`, `reminders`, `schedules`, `calendar`, `notes`, `comms`,
  `watch`, `herdr`, `repos`, `system`, integration groups, and `mcp_<server>`)
  remain available for scoping `run_deep_task` and scheduled worker loadouts.

## Threat Model & Prompt Injection Defenses

Running on the host removes VM friction while making indirect prompt injection
from Mail, Slack, iMessages, Watch items, and Notes the primary threat. Six
structural boundaries enforce safety:

1. **No generic shell tool:** `bash` is never registered. Subprocess calls to
   macOS apps use fixed static JXA scripts receiving JSON arguments strictly in
   `argv`, never shell or source interpolation.
2. **Host-enforced Tier-2 approval binding:** External writes require a durable
   approval row bound to `SHA-256(toolName + canonicalJson(args))`, consumed
   atomically on first use. Approved standalone tools execute directly in host
   code after schema validation (avoiding an extra LLM round-trip) and write a
   passive result entry to the conversation transcript. A prompt injection
   cannot alter recipients or message bodies after approval. Explicit personal
   allowlists (`extensions.reminders.allow_lists`,
   `extensions.notes.write_folders` for `notes_write` create/append only,
   `extensions.calendar.allow_calendars`) optionally promote matching writes to
   Tier 1 for native macOS tools and explicitly configured non-restricted
   `macos_bridge: true` MCP servers (without weakening cross-host warnings or
   `restricted` host rules). Coordinated multi-step writes can be batched under
   `propose_plan` (`{ steps: [{ tool_name, args }] }`), which uses the same
   single-use `action_hash`, validates every step up front through `PolicyGate`
   (rejecting denied, unknown, malformed, or nested `propose_plan` steps before
   prompting), revalidates each step at execution, and halts at the first
   failure with a report of completed, failed, and unrun steps. Approvals also
   persist and emit structured `provenance` (`integrity`, `confidentiality`,
   `sources`) derived from the run's information-flow context labels on
   `approval.requested` and `GET /usp/v1/attention`, and any approval raised
   with `integrity: "untrusted"` in context is elevated to `risk: "high"`.
3. **Fail-closed channel & ingest auth:** Telegram drops all senders not listed
   in `TELEGRAM_ALLOWED_USERS`. Watch ingest authenticates per-host bearer
   tokens (`WATCH_INGEST_TOKENS`, binding `payload.host` via SHA-256
   constant-time matching); shared/wildcard `WATCH_INGEST_TOKEN` cannot assert a
   host on `POST /v1/watch/snapshot` (rejected with HTTP 403). Watch ingest
   enforces a 1 MiB body cap, binds to `127.0.0.1` by default, and wraps opt-in
   proactive deltas inside escaped `<watch_delta_event>` untrusted-data tags.
   The optional Agent Inbox (`POST /mcp` Streamable HTTP MCP +
   `POST /v1/events`) authenticates per-client bearer tokens
   (`AGENT_INBOX_TOKENS`) via SHA-256 constant-time matching, enforces a 16 KiB
   cap, idempotency deduplication, and per-client rate limits, applies
   deterministic Layer-0 host routing (`src/inbox/router.ts`: per-source modes,
   `min_urgency`, cooldown dedup, down/up flap debounce/self-resolution,
   `quiet_hours` downgrade, restart-safe SQLite proactive LLM wake budgets,
   secret-redacted high-urgency fail-open direct delivery onto `SessionEventBus`
   as native Unharness alert cards (with secondary actions such as
   `Mute similar` placed in the card overflow menu and restart-safe alert
   correlation persisted in `proactive_message_resolutions` so marking a
   proactive card `Done` via
   `PUT /usp/v1/sessions/:id/messages/:messageId/resolution` dismisses
   correlated `FollowupStore` items and acknowledges correlated
   `agent_inbox_events` with zero LLM calls) and Telegram, ntfy emoji shortcode
   tag mapping in `src/inbox/adapters.ts`, and zero-LLM-on-empty scheduled
   digest flushes that execute in ephemeral isolated conversations (enforcing
   authenticated source/restricted labels per digest) and deliver non-silent
   summaries into the default `Personal Assistant` (`main`) session as UI-only
   proactive messages without writing into `main`'s model context or tainting
   `main`'s labels. A digest takes high-urgency events first and then the newest
   ones that fit the input limit, and leaves the rest queued; other events older
   than two days are closed with a count by source. A model call without a
   completed reply never marks events handled: they stay queued, and every
   high-urgency one is sent directly. Events are closed by count or by direct
   delivery only once the user can see the message (the app channel is on, or
   the Telegram send succeeded), and a summary is marked handled on the same
   condition), optionally classifies immediate events via a stateless, tool-free
   Layer-1 triage model (`src/inbox/triage.ts`, `models.triage` /
   `inbox.triage`) with bounded `notifications.md` preferences and per-client
   history injected as demarcated untrusted data (waking the main Pi Durable
   session only on `escalate_to_main`), accepts optional structured Herdr
   coordinates (`herdr`: `machine`, `agent`, `pane_id`, `workspace_id` in JSON
   body or `X-Herdr-*` headers) where payload-named machines can only tighten
   restricted-host attribution (never loosen it), and injects triaged events
   inside escaped `<external_agent_event>` untrusted-data tags.
4. **Provenance-tagged memory:** Core Markdown files are injected inside
   `<curated_memory_data>` demarcation; FTS5 records tag `user_stated`,
   `external_observed`, and `inferred` separately.
5. **Vault & skill path confinement:** `notes_search` and `notes_read_vault`
   enforce `O_NOFOLLOW` confinement, reject symlinks or relative paths escaping
   `extensions.notes.vault_dir`, and block sensitive paths (`.env*`, `.ssh`,
   `.state`, `agent.local.yaml`, `SOUL.local.md`, keys/certs). Apple Notes
   access is folder-scoped: `notes_search` and `notes_read` (bounded full text
   by note id) only enumerate folders in `extensions.notes.read_folders`, and
   `notes_write` (create, append by id, replace by id) only targets
   `extensions.notes.write_folders` (`default_folder` when omitted). Folder
   names match case-insensitively by the folder's own name (nested folders are
   listed individually). Host code rejects unlisted folders before approval or
   JXA, and the fixed JXA scripts re-check each id-targeted note's container
   folder. Password-protected notes are skipped; append/replace refuse notes
   with attachments or shared notes; `replace` always requires Tier-2 approval.
   The operator-only `/note <text>` host command reuses the same create path to
   add a new note in `default_folder` without a model turn; model output,
   schedules, and inbound content cannot reach it. `notes_search` ranks Apple
   results (bm25 with snippets) from a local SQLite FTS5 mirror,
   `.state/notes-index.sqlite` (owner-only `0600`, created on first use only on
   macOS with `read_folders` set, excluded from backups, never copied to
   worktrees, never logged). A search re-syncs when the last sync is over 60
   seconds old: one bulk metadata listing of `read_folders`, then plaintext only
   for new or modified notes; deleted notes and folders removed from
   `read_folders` are purged (the file is deleted at startup when Apple Notes
   reads are disabled). `notes_write` and `/note` upsert readable notes
   directly. A failed refresh errors, or returns `stale: true` with `last_sync`
   when an earlier sync exists. `notes_read` always reads live by id. Doctor's
   `notes:index` reports only presence, row count, and last sync age.
   `skill_read` (`src/skills/loader.ts`) fails closed to skill directory names
   explicitly listed in `extensions.skills.allow`.
6. **Herdr capability containment:** Herdr supervision targets an explicit
   session (never inherited `HERDR_*` env), confines layouts and agent launches
   to canonical `allowed_roots`, defaults spawned coding agents to isolated git
   worktrees, refuses to prompt `blocked`/`working`/`focused` agents, omits raw
   `pane send-text`/`pane run`, and gates `herdr_agent_start`,
   `herdr_agent_prompt`, and `herdr_pane_close` behind Tier-2 approval.

## Tell Notification Escalation

`TellNotifier` (`src/channels/tell.ts`) delegates proactive alerts to `tell`
over argv-only subprocess execution (no shell interpolation, 10s bounded
timeout):

- **Urgency levels:** `low | normal | high | critical` (matching
  `tell notify --level`). Legacy `urgent` values in `agent.local.yaml` or
  callers normalize to `critical`.
- **Escalation routing (`notify.levels`):** Configure Tell's `notify.levels`
  table (for example in `~/.config/tell/config.yaml`) to map `low` to quiet
  desktop notices, `normal` to desktop/presence cascades, `high` to
  high-priority Pushover alerts, and `critical` to repeating emergency Pushover
  alerts:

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

- **Rich options & receipts:** `TellNotifier.notify` and `tell_notify` accept
  optional `type` (`info | success | warning | failure`), validated `http://` or
  `https://` `url` (max 1024 chars), and validated `pushover_tag`
  (`/^[a-zA-Z0-9._-]{1,64}$/`, no leading `-`). Invocation uses
  `tell --json notify ... -` (body on stdin), parses structured `outcome`,
  `route`, and `receipt` metadata when present, and distinguishes exit code `0`
  (accepted) from exit code `5` (uncertain delivery).
- **Pushover cancellation:** `TellNotifier.cancelPushoverTag(tag)` and
  `tell_cancel_alert` validate the tag slug and invoke
  `tell pushover cancel --tag <tag>` to stop repeating emergency Pushover alerts
  once acknowledged or resolved.
- **Durable unacknowledged escalation timers (`src/channels/escalation.ts`):**
  When `channels.tell.escalation.enabled` is `true`, delivered `high` or
  `emergency` proactive Watch alerts (delivered via Telegram and/or Unharness)
  arm a Pi Durable sleeping task (`agent.escalation`) with a unique `agent-<id>`
  Pushover tag. If unacknowledged after `high_delay_minutes` /
  `emergency_delay_minutes`, the task escalates via `TellNotifier.notify`
  (`high`/`warning` or `critical`/`failure`). User replies, approval
  resolutions, and `/ack [id|all]` mark active escalations acknowledged, abort
  pending timers, and call `TellNotifier.cancelPushoverTag` automatically for
  active critical alerts.

## Transport for Multi-Host Watch Consolidation

Do **not** bind `WATCH_INGEST_BIND=0.0.0.0` on an untrusted network. Use either:

- **SSH pull with consumer leases (`scripts/watch-pull.ts`):** Keep
  `WATCH_INGEST_BIND=127.0.0.1` and pull `.state/relay-inbox.json` and
  `.state/relay-followups.json` (falling back to `inbox.json`/`followups.json`)
  over SSH. When `lease_ttl_seconds > 0` is configured on a pull source,
  `watch-pull` renews the remote host's `.state/consumer-lease.json` via
  `bun src/lease.ts renew --ttl <N>s --passthrough <prio> --consumer agent`
  after each successful ingest without exposing hub URLs, tokens, or peer hosts.
- **Tailscale / WireGuard IP:** Bind `WATCH_INGEST_BIND` to the host's private
  Tailscale IP and protect the endpoint with per-host `WATCH_INGEST_TOKENS`
  (`host:token,...`).
- **Restricted SSH local forward:** Keep `WATCH_INGEST_BIND=127.0.0.1` and
  forward `127.0.0.1:8765` from each remote Watch host over SSH (using
  post-quantum `mlkem768x25519-sha256` KEX where supported).

## Hub-Initiated SSH Stdio MCP Gateways & Multi-Host Herdr Supervision

To supervise remote LAN hosts (for example `home-server` or `work-a`) without
opening inbound ports, distributing hub tokens, or introducing peer-to-peer host
knowledge, `agent` initiates all remote sessions outward from the hub over SSH:

- **Resilient SSH stdio & Streamable HTTP MCP (`src/mcp/bridge.ts`):**
  - Backed by `@modelcontextprotocol/client` v2, negotiating MCP `2026-07-28`
    first (`server/discover`, stateless requests, `Mcp-Method`/`Mcp-Name`,
    `ttlMs`/`cacheScope` tool-list caching, and the Tasks extension) with
    automatic fallback to `2025-03-26` / `2024-11-05` for legacy servers.
  - Configure `lazy: true` on SSH-backed stdio servers so `agent` registers
    allowlisted tools immediately without spawning idle SSH sessions at startup.
  - When a child process exits (for example after laptop sleep or a transient
    LAN drop), `StdioMcpClient` fails any in-flight RPCs immediately without
    deadlocking, tears down the child cleanly, and respawns transparently on the
    next `callTool` invocation with bounded timeouts (reusing the cached
    protocol-era verdict so reconnects skip re-probing).
  - Setting `host: home-server` prefixes tool descriptions and returned outputs
    with `[host=home-server server=home_server]` provenance metadata so the
    model and operator always see which machine produced a result.
  - Per-server `delegation` rungs (`observe` / `0`, `prepare` / `1`, `approve` /
    `2`, `bounded_auto` / `3`), `approve_tools`, and `auto_allow_tools`
    (validated fail-closed against `allow_tools`) merge into `PolicyGate` as
    `mcp_<server>_<tool>` rules:
    - **Rung 0 (`observe`):** read-only; mutating/unclassified tools are
      hard-denied.
    - **Rung 1 (`prepare`):** read-only + `draft_stage`; all other writes are
      hard-denied.
    - **Rung 2 (`approve`, and fail-closed default):** read-only +
      `draft_stage`; any write or unclassified tool requires Tier-2 approval
      unless explicitly opted into `auto_allow_tools`.
    - **Rung 3 (`bounded_auto`):** Tier-1 allows narrow reversible actions
      (`slack_mark_read`, `followup_dismiss`, `followup_snooze`,
      `slack_react_item`) plus explicit `auto_allow_tools`; external
      sends/replies/comments remain Tier-2 gated.
  - **Host-scoped approval cards & cross-tenant guardrails
    (`src/policy/gate.ts`, `src/memory/store.ts`, `src/kernel/runtime.ts`):**
    - MCP Tier-2 approval summaries display `[host: <tenant>]`, tool action,
      target/item/draft identifiers (`item_key`, `draft_id`, `target`, `emoji`),
      and a bounded preview of `text` bound to
      `SHA-256(toolName + canonicalJson(args))`.
    - Whenever a proactive Watch-delta or Agent Inbox turn triggered by host `X`
      invokes a mutating MCP tool targeting host `Y !== X`, `PolicyGate` forces
      Tier-2 approval (even for Rung-3 or `auto_allow_tools` actions) and
      prepends `CROSS-HOST WARNING (source: X -> target: Y)`.
    - `MemoryStore` supports optional `tenant` metadata on `memory_items`
      (nullable column, backward-compatible SQLite migration) and runtime safety
      instructions enforce cross-company isolation.
  - **Restricted host trust profiles (`src/config.ts`, `scripts/watch-pull.ts`,
    `src/watch/store.ts`, `src/herdr/client.ts`, `src/policy/gate.ts`,
    `src/memory/tools.ts`):**
    - `trust_profile: "standard" | "restricted"` (default `"standard"`) can be
      declared under `policy.hosts.<name>`, `extensions.watch.pull_sources[]`,
      `extensions.<id>` (`type: mcp_remote`), or
      `extensions.herdr.machine_trust_profiles` and resolves strictest-wins
      across all subsystems.
    - For `restricted` hosts: `scripts/watch-pull.ts` fails closed on scrubbed
      `.state/relay-inbox.json` and `.state/relay-followups.json` without ever
      falling back to raw `.state/inbox.json` or `.state/followups.json`;
      `WatchStore` strips `signals[].text` previews and enforces
      `extensions.watch.restricted_retention_days` (default `2`); `PolicyGate` +
      `HerdrClient` hard-deny `herdr_read` unless the pane `cwd` resolves inside
      `extensions.herdr.restricted_read_roots.<machine>`; mutating MCP tools
      default-deny unless explicitly in `approve_tools` (Tier-1 auto-allows are
      rejected); and `memory_save` blocks `external_observed` entries tagged or
      triggered from a restricted host unless `user_stated`.
    - `task doctor` (`hosts:trust`) and `system_info` (`service_config`) report
      all resolved host trust profiles.

```yaml
extensions:
  home_server:
    type: mcp_remote
    enabled: true
    host: home-server
    lazy: true
    command:
      - ssh
      - -o
      - BatchMode=yes
      - -o
      - ConnectTimeout=8
      - -T
      - --
      - home-server
      - mise
      - exec
      - bun
      - --
      - bun
      - ~/dev/watch/src/relay-server.ts
      - ~/dev/watch
    allow_tools:
      - watch_inbox_recent
      - watch_status
      - bl_list
      - bl_show
      - bl_create
      - bl_update
      - hum_list
      - hum_status
      - hum_logs
      - hum_restart
      - noon_status
      - noon_list_jobs
      - noon_run_job
    approve_tools:
      - bl_create
      - bl_update
      - hum_restart
      - noon_run_job
    timeout_ms: 30000
```

- **Multi-host Herdr supervision (`src/herdr/watcher.ts`,
  `src/herdr/tools.ts`):**
  - `herdr_watches` persists watches in SQLite keyed by `(machine, name)` (`""`
    for local, allowlisted `herdr.allowed_machines` labels for remote hosts).
  - Local watches subscribe over Herdr's Unix socket; remote machine watches
    supervise via bounded `herdr --machine <label> agent list` polling with
    exponential backoff when a remote host is asleep or unreachable (avoiding
    spammy error or false `absent` alerts).
  - Opt-in local auto-watch (`auto_watch_blocked`, `auto_watch_done`) applies
    unfocused dwell (`auto_watch_dwell_seconds`, default `60`) before emitting
    `blocked` or `done` (`kind: completed`). For completions, `HerdrWatcher`
    tracks continuous `working` duration per pane and emits `done` only when
    continuous working time meets `auto_watch_done_min_working_seconds` (default
    `300`), preventing short interactive turns from notifying. Pairing
    `desk_suppress_kinds: [completed]` on `inbox.sources.<client>` drops
    active-desk completions at Layer 0 with no model call while away-time
    completions can invoke `agent-review/away-finished`.
  - Herdr watch transitions map through the canonical
    `mapHerdrWatchAlertToInboxEvent` / `createHerdrInboxRouterHandler` pipeline
    (shared with `host-mcp-bridge`) into `InboxStore` + `InboxRouter` with
    `herdr:<machine|local>` client provenance and structured `herdr` coordinates
    (including `herdr-core` `status_kind`, `status_ms`, `turn`, `labels`, and
    `parent`), so watched agents receive Layer-0 source rules, Layer-1 triage,
    wake budgets, Unharness/Telegram delivery, and main-session assistant
    supervision (`herdr_read`, Tier-2 `herdr_agent_prompt`, Tier-2 CAS-guarded
    `herdr_unblock`).
  - `herdr_unblock` delivers named keys (`terminal.keys`) or forced text
    (`terminal.send` with `force: true, if: "blocked"`) to blocked `herdr-core`
    `pi`, `claude`, and `codex` terminals behind Tier-2 content-bound approvals
    (`action_hash`, `RESTRICTED` warnings, `untrusted` provenance), enforcing
    exact `status=blocked`, `expected_status_ms`, `expected_turn`, non-focused,
    and non-`auth` preconditions while `herdr_agent_prompt` continues to refuse
    `blocked` targets.
  - `PiQuestionBroker` (`src/herdr/question-broker.ts`, exposed via Inbox
    `/v1/broker/questions` and federated `herdr-core` `agent.broker.question.*`
    documents; see `docs/agent-brokers.md`) races local Pi `ask_user_question`
    TUI input against Unharness `QuestionRequest` prompts using desk presence
    dwell, delivering structured answers directly without starting a main
    assistant LLM turn.
  - `ClaudeApprovalBroker` (`src/herdr/approval-broker.ts`, exposed via Inbox
    `/v1/broker/approvals/claude` and `/v1/broker/approvals/codex` and federated
    `herdr-core` `agent.broker.approval.*` documents; see
    `docs/claude-permission-hook.md` and `docs/codex-permission-hook.md`)
    bridges Claude Code and Codex CLI `PermissionRequest` hooks to content-bound
    USP/1 approvals (`claude_permission_request` or `codex_permission_request`,
    by request `source`) when away while returning immediate `{}` pass-through
    when active at the desk, failing closed on timeout, disconnect, expiry, or
    cancellation.
  - Auto-watch suppresses noisy blocked escalation for child `herdr-core`
    terminals whose live `parent` terminal is actively `working` (unless
    explicitly watched), treats `status_kind: "auth"` blockers fail-closed as
    notify-only alerts with Focus-in-Herdr links (never inviting credential
    entry via chat), and withdraws correlated open Unharness questions and
    pending PolicyGate approvals automatically on `resolved` events while
    superseding blocked push notification tags.

## `AgentExtension` Registry vs. External MCP Servers

Capabilities are registered declaratively through `src/extensions/registry.ts`
using the `AgentExtension` contract (`src/extensions/types.ts`). Each
`AgentExtension` provides a Pi Durable `Extension` (tools, prompt sections,
hooks, and tasks installed directly in Pi Durable's `Registry`, with no separate
extension host) plus its Zod `configSchema`, optional `applyEnvOverrides`,
per-tool information-flow `labels` (unlabeled tools fail closed as untrusted,
egress-capable, and mutating), lazy `toolGroups`, `mutatingTools`,
`formatApproval`, `validateMutation`, `doctorChecks`, built-in `skills`, and
`statusSummary`.

The eight optional service integrations (`home_assistant`, `mealie`,
`sparkyfitness`, `homelab`, `github`, `miniflux`, `linkding`, `media`) and all
built-in core domains (`memory`, `web`, `reminders`, `schedules`, `calendar`,
`notes`, `comms`, `watch`, `herdr`, `repos`, `system`, `skills`, `visuals`,
`macos`, `reader`) register in `AGENT_EXTENSIONS`
(`src/extensions/registry.ts`), and configured remote MCP servers register
dynamically as `kind: "mcp_remote"` extensions via `createMcpRemoteExtensions`
(`src/mcp/extension.ts`). HTTP integrations continue to share
SSRF/timeout/redaction primitives (`src/integrations/http.ts`) and bounded
`<external_data>` output framing (`src/integrations/output.ts`).

When deciding where a new capability belongs:

- **Add an in-repo `AgentExtension` module** when the capability is a core
  domain or a thin, stateless REST/HTTP adapter built specifically for this
  personal agent, where tight host-side SSRF validation, bounded
  `<external_data>` framing, custom Tier-2 approval cards/badges, and
  `task doctor` checks are needed with zero extra runtime processes. Register
  the module in `AGENT_EXTENSIONS` (`src/extensions/registry.ts`); `PolicyGate`,
  tool grouping (`src/tool-groups.ts`), `task doctor`, and `SkillCatalog` pick
  it up automatically (verified by `src/extensions/registry.test.ts` and
  `src/integrations/registry.test.ts`).
- **Consume an external MCP server via `extensions.<id>` (`type: mcp_remote`)**
  when the integration should be reused across multiple clients (for example
  Claude, Pi, or remote hosts), requires a heavy/stateful/isolated runtime or
  non-Bun ecosystem, owns an OAuth flow (`auth.type: oauth`), or wraps
  private/niche workflows that do not belong in the public repository. External
  MCP tools register through `createMcpRemoteExtension` (`kind: "mcp_remote"`)
  and remain fail-closed via explicit `allow_tools`, `approve_tools`, per-tool
  labels, and per-host trust profiles.

## Running Continuously on macOS (`launchd`)

Use `task start` during development. For persistent login/boot execution across
sleep/wake cycles, run `task service:install` to build a minimal signed native
`.app` wrapper at `~/Applications/<extensions.macos.app_name>.app` (default
`Personal Agent`, configurable in `agent.local.yaml`) and install the per-user
LaunchAgent at `~/Library/LaunchAgents/com.local.agent.plist` with
`KeepAlive: true` and private log paths inside `.local/logs/`.

Notes on macOS permissions (TCC):

- The `.app` wrapper spawns `mise`/`varlock`/`bun` as a child process and stays
  alive as the parent, so macOS TCC (Automation, Files & Folders, Full Disk
  Access) and System Settings → Login Items attribute permissions to your named
  agent bundle rather than `mise`. Re-running `task service:install` skips
  recompiling/re-signing when unchanged so existing TCC grants stay intact.
- Run `task macos:permissions` once after setup (and after
  `task service:install`) to proactively trigger and verify macOS Automation,
  Files & Folders, and Full Disk Access checks for both the `launchd` service
  (via the same `.app` bundle) and the current terminal.
- First run of Calendar, Reminders, Contacts, Notes, or Mail tools triggers
  macOS Automation prompts for the responsible process.
- Enabling `extensions.macos.imessage_read: true` requires granting **Full Disk
  Access** to `~/Applications/<extensions.macos.app_name>.app` (or confining
  `chat.db` reading to a dedicated minimal helper binary in a future pass if you
  want narrower FDA scope).
- Keep `extensions.macos.imessage_read` and `extensions.macos.imessage_send`
  disabled until explicitly needed.
