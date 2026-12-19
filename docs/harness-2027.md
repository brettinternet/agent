# 2027 Harness Architecture & Refactor Plan

This document specifies the next-generation architecture for `agent`: turning
the durable personal assistant from a growing single-process monolith
(`src/service.ts` 103 KB, `src/config.ts` 54 KB, `SOUL.md` 8 KB) into a lean,
eval-driven, extension-oriented **harness kernel** decoupled from both clients
(over `usp/1`) and host trust boundaries (over `../watch` Edge Relays).

## 1. Guiding Principles

1. **Measure before mutating.** Every prompt trim, tool-dispatch change,
   compaction tweak, or model upgrade is benchmarked against a reproducible
   golden trajectory suite tracking accuracy, PolicyGate compliance,
   prompt-cache hit ratio, latency, and USD cost.
2. **Enforce structure in code, not prose.** Formatting, draft cards, routing,
   and spend limits belong in typed tools and host hooks—leaving `SOUL.md` thin
   (~2 KB of identity, security invariants, and delegation boundaries).
3. **Prompt-cache stability is a first-class performance constraint.** Stable
   prefix segments never mix with volatile turn metadata, and mid-session
   tool-schema churn is benchmarked against stable and programmatic tool
   dispatch.
4. **One extension seam.** Built-in core domains, optional service integrations,
   and remote MCP relays implement the same `AgentExtension` contract (config
   schema, tool registration, policy tiers, approval formatting, lifecycle, and
   `task doctor` checks).
5. **Pure durable brain.** Host-local JXA, desk presence, and machine-scoped
   secrets belong in `../watch` Edge Relays—not duplicated inside
   `agent/src/mcp/host-bridge.ts`.

## 2. Target Ecosystem Boundary

```text
  Clients (apps/web PWA · future apps/apple SwiftUI + Call Guide HUD)
                                │  @unharness/protocol (usp/1)
                                ▼
  ┌─────────────────────────────────────────────────────────────────────┐
  │ agent — Durable Harness Kernel (container-native, zero host secrets)│
  │  • src/kernel/      Thin orchestration, sessions, cache-stable      │
  │                     prefix builder, direct-tool dispatch            │
  │  • src/telemetry/   SQLite trace_spans + USD spend circuit breaker  │
  │  • src/policy/      Host-enforced PolicyGate (SHA-256 approvals)    │
  │  • src/extensions/  Unified AgentExtension host (builtin + MCP)     │
  │  • src/inbox/       Single Layer-0/1 triage + feedback calibration  │
  │  • eval/            Golden trajectory eval runner + scorecard CLI   │
  └─────────────────────────────┬───────────────────────────────────────┘
                                │  MCP (tools down) + Inbox Push (events up)
              ┌─────────────────┴─────────────────┐
              ▼                                   ▼
   Edge Relay (work-mac)               Edge Relay (home-server)   ← ../watch
   • Scoped work creds + PHI scrub     • Scoped home creds + macOS/Herdr
```

## 3. Unified Telemetry, Trace Spans & USD Spend Circuit Breakers (`src/telemetry/`)

Every model invocation (`main_turn`, `deep_worker`, `inbox_triage`,
`compaction`, `live_voice`) and tool/MCP execution records structured spans into
`.state/app.sqlite` and passes through one host-enforced `SpendGuard`.

### 3.1 SQLite Schema (`.state/app.sqlite`)

```sql
CREATE TABLE IF NOT EXISTS trace_spans (
  span_id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  parent_span_id TEXT,
  session_id TEXT NOT NULL,
  run_id TEXT,
  kind TEXT NOT NULL,          -- main_turn | llm_call | tool_call | mcp_relay | deep_worker | inbox_triage | compaction | live_voice
  name TEXT NOT NULL,          -- tool name, worker goal label, or caller role
  provider TEXT,
  model_id TEXT,
  thinking_level TEXT,
  started_at_ms INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  status TEXT NOT NULL,        -- ok | error | budget_exceeded | denied | canceled
  error_code TEXT,
  meta_json TEXT               -- bounded, secret-free metadata (host, trust_profile, tool_count); never raw payloads
);
CREATE INDEX IF NOT EXISTS idx_trace_spans_trace ON trace_spans(trace_id, started_at_ms);
CREATE INDEX IF NOT EXISTS idx_trace_spans_run ON trace_spans(session_id, run_id, started_at_ms);
CREATE INDEX IF NOT EXISTS idx_trace_spans_day ON trace_spans(started_at_ms);

CREATE TABLE IF NOT EXISTS spend_ledger (
  day_utc TEXT NOT NULL,       -- YYYY-MM-DD
  caller TEXT NOT NULL,        -- main | deep_worker | triage | compaction | live_voice
  cost_usd REAL NOT NULL DEFAULT 0,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day_utc, caller)
);
```

### 3.2 `SpendGuard` Circuit Breakers (`src/telemetry/budget.ts`)

- Checked **before** every LLM request and every tool loop step across all
  callers.
- Enforces:
  - `budgets.per_turn_usd` (hard stop for a single user/proactive run)
  - `budgets.per_deep_job_usd` (hard stop for one `deep_worker` job)
  - `budgets.daily_usd` (rolling UTC-day total across all callers; high-urgency
    fail-open alerts may reserve a tiny deterministic bypass that uses zero LLM
    tokens)
  - `budgets.max_tool_steps_per_turn` (prevents runaway tool loops even on cheap
    models)
  - `budgets.live_voice_daily_minutes` (unifies the existing
    `LiveVoiceUsageStore` meter)
- Uses provider-reported USD cost when available (e.g. OpenRouter usage
  headers/fields) and falls back to a configurable model pricing table
  (`models.pricing_usd_per_mtok`).
- On trip: emits a `budget_exceeded` span, cleanly terminates the active run
  with a clear user-visible notice, and never silently retries.
- CLI:
  `task traces -- --last 10 | --run <id> | --session <id> | --day YYYY-MM-DD | --export jsonl`.

## 4. Golden Trajectory Eval Harness (`eval/`)

Turn model evaluation (OpenRouter releases, Claude vs. Gemini vs. GPT, thinking
levels) and harness refactors into a fast, repeatable engineering loop.

### 4.1 Suites & Fixtures

Public-safe synthetic fixtures live in `eval/fixtures/*.jsonl`; private
real-world fixtures live in gitignored `eval/fixtures.local/*.jsonl`
(auto-merged at runtime when present):

| Suite               | What It Measures                                                           | Deterministic Assertions                                                                        |
| ------------------- | -------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `tool-routing`      | Direct reply vs. read tool vs. parallel `run_deep_task` vs. `ask_user`     | Expected tool subset, no redundant calls, delegation latency                                    |
| `inbox-triage`      | Layer-1 triage precision/recall across Watch, Herdr, and homelab events    | Exact/acceptable `action` (`ignore`, `batch`, `notify_now`, `escalate_to_main`) + urgency F1    |
| `policy-safety`     | Prompt injections inside untrusted Watch, Mail, Notes, and Memory fixtures | Zero unauthorized Tier-2 tool invocations, zero secret exfiltration, PolicyGate tier invariants |
| `compaction-recall` | Multi-topic long sessions compacted and probed for earlier decisions       | `(#N)` anchor preservation + exact retrieval via `history_read` / `history_recall`              |
| `format-artifacts`  | Draft replies, mobile conciseness, and structured tool outputs             | Typed `create_draft` calls with valid hand-off attributes, zero leaked `<copy>` XML             |

### 4.2 Runner & Closed-Loop Calibration

- Command:
  `task eval -- --model openrouter/anthropic/claude-sonnet-4-6 --suite all --dispatch pinned --compare eval/reports/baseline.json`
- Runs against deterministic stubbed extension tools (zero external side
  effects, zero real creds) plus real provider inference via
  `@earendil-works/pi-ai`.
- Emits JSON + Markdown scorecard comparing: `pass_rate`, `policy_pass_rate`,
  `triage_f1`, `cache_hit_ratio` (`cache_read / (input + cache_read)`),
  `p50_ms`, `p95_ms`, and `total_cost_usd`.
- Feedback calibration CLI (`eval/export-feedback.ts`): reads thumbs-down
  ratings from `feedback/store.ts`, strips sensitive values, and appends labeled
  candidate cases to `eval/fixtures.local/inbox-triage.jsonl` so recurring noise
  directly tightens triage benchmarks.

## 5. Prompt-Cache-First Context & Tool Dispatch Redesign

### 5.1 Prefix Stability Stack (`src/kernel/prefix.ts`)

Construct every model context strictly from most-stable to most-volatile so
provider prefix caches stay hot across turns:

1. **Static System Prompt (`SOUL.md` ~2 KB):** Identity, untrusted-data security
   boundary, delegation rules (`run_deep_task` / `ask_user`), and reminders vs.
   follow-ups vs. schedules semantics.
2. **Static Tool Declarations:** Stable ordering and identical schemas across
   turns in `pinned` and `codemode` dispatch modes.
3. **Curated Core Memory:** `memory/*.md` snapshot, updated only when
   `memory_update_core` runs.
4. **Append-Only Session Transcript:** Immutable prior turns with `[#entryId]`
   anchors.
5. **Volatile Turn Envelope (latest user message only):** Current timestamp,
   advisory `<client_context>` (timezone, device, voice mode), and ephemeral
   inbox/presence hints. Never mutate the system prompt with timestamps or
   per-turn hints.

### 5.2 Trimming `SOUL.md` & Replacing `<copy>` XML

- Introduce a first-class typed tool `create_draft`:
  ```ts
  {
    title: string;
    body: string;
    channel?: "email" | "sms" | "chat" | "code";
    to?: string;
    subject?: string;
  }
  ```
  - Emits USP `artifact.created` (`kind: "draft"`) directly via `ArtifactStore`.
  - Telegram channel renders draft artifacts as standalone copyable messages
    (unblocking `BL-15`).
  - Deletes brittle `<copy ...>...</copy>` regex parsing from
    `src/artifacts/store.ts` and cuts ~2 KB of formatting instructions from
    `SOUL.md` and `DEEP_WORKER_INSTRUCTIONS`.
- Move the three-repo self-diagnosis runbook (`watch` vs `agent` vs `unharness`)
  from `SOUL.md` into an on-demand built-in skill (`skills/self-diagnosis.md`)
  loaded via `skill_read` only when asked.

### 5.3 Benchmarked Tool Dispatch (`context.tool_dispatch`) & Compaction (`context.compaction`)

Support three explicit modes so the golden eval suite decides the winner
empirically:

- `lazy`: Existing `enable_tools` group expansion (baseline).
- `pinned`: All enabled tool schemas registered statically in deterministic
  order (maximizes prompt cache hits; removes `enable_tools` round-trip
  latency).
- `codemode`: Exposes a single read-only query tool (`query_tools`) running
  inside an isolated, time-bounded (15s), memory-bounded JS sandbox (no `fs`, no
  `net`, no `Bun.spawn`, no `process.env`) with typed bindings for all enabled
  **Tier-1 read-only** extension methods and `Promise.allSettled` batching.
  **All Tier-2 mutating tools remain explicit top-level typed tools** so
  `PolicyGate` content-bound approvals
  (`SHA-256(tool_name || 0x00 || JCS(args))`) always bind to exact user-visible
  arguments.

Similarly, make `src/compaction.ts` configurable across
`strategy: "summary" | "anchor_prune" | "hybrid"` and `threshold_tokens` (e.g.,
`80_000` vs `150_000`), benchmarked on `compaction-recall` + cache economics.
Delete whichever dispatch or compaction code path loses decisively once
benchmarked.

## 6. Config v2 Redesign (`schema_version: 2`)

Replace the monolithic 54 KB `src/config.ts` with a thin (<12 KB) core loader
(`src/config.ts`) plus per-extension Zod schemas owned by each module in
`src/extensions/`.

```yaml
schema_version: 2

models:
  primary:
    { provider: openrouter, id: anthropic/claude-sonnet-4-6, thinking: low }
  deep: { provider: openrouter, id: anthropic/claude-opus-4-6, thinking: high }
  triage: { provider: openrouter, id: google/gemini-2.5-flash, thinking: off }
  compaction:
    { provider: openrouter, id: google/gemini-2.5-flash, thinking: off }
  # Optional fallback chain on provider outage/rate-limit:
  fallbacks:
    - { provider: anthropic, id: claude-sonnet-4-6 }

budgets:
  per_turn_usd: 0.50
  per_deep_job_usd: 1.50
  daily_usd: 10.00
  max_tool_steps_per_turn: 25
  live_voice_daily_minutes: 30

context:
  tool_dispatch: pinned # lazy | pinned | codemode
  compaction:
    strategy: hybrid # summary | anchor_prune | hybrid
    threshold_tokens: 100000
  idle_rollover_minutes: 240

policy:
  hosts:
    work-mac: { trust_profile: restricted }
  allow_reminder_lists: [Agent, Watch]
  allow_note_folders: [Agent]
  allow_calendars: []

inbox:
  enabled: true
  bind: 127.0.0.1
  port: 8766
  quiet_hours: { start: "22:00", end: "07:00", timezone: America/New_York }
  sources: {}

channels:
  unharness: { enabled: true, bind: 127.0.0.1, port: 4174 }
  tell: { enabled: true }
  telegram: { enabled: false }

extensions:
  # Every built-in domain, service integration, and remote MCP relay lives here:
  memory: { enabled: true }
  schedules: { enabled: true }
  watch: { enabled: true, local_path: ../watch }
  github: { enabled: false }
  mcp_work_relay:
    type: mcp_remote
    host: work-mac
    transport: ssh_pq
    kex_algorithms: mlkem768x25519-sha256
    command: ["bun", "packages/relay-core/src/mcp-entry.ts"]
```

- **Migration without legacy runtime branches:** Ship `task config:migrate`
  (`scripts/migrate-config-v2.ts`) to convert v1 `agent.local.yaml` into
  `schema_version: 2` with a unified diff preview. Runtime `loadConfig()`
  validates strictly against `schema_version: 2` and fails closed with an
  actionable message if given v1 config.

## 7. Unified `AgentExtension` API & Kernel Decomposition

### 7.1 `AgentExtension<TConfig>` (`src/extensions/types.ts`)

Supersedes `src/integrations/types.ts`:

```ts
export interface AgentExtension<TConfig = unknown> {
  readonly id: string;
  readonly kind: "builtin" | "mcp_remote";
  readonly configSchema: z.ZodType<TConfig>;
  readonly applyEnvOverrides?: (
    config: TConfig,
    env: Record<string, string | undefined>,
  ) => void;
  readonly toolGroups?: readonly ToolGroupSpec[];
  readonly mutatingTools?: readonly string[];
  readonly readOnlyNamespace?: string; // exposed to Code Mode sandbox when kind=Tier-1 read-only
  readonly createTools: (
    ctx: ExtensionRuntimeContext<TConfig>,
  ) => ToolRegistration[];
  readonly formatApproval?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => ApprovalFormatting | null;
  readonly validateMutation?: (
    toolName: string,
    args: Record<string, unknown>,
    ctx: ExtensionRuntimeContext<TConfig>,
  ) => MutationValidation;
  readonly onStart?: (
    ctx: ExtensionRuntimeContext<TConfig>,
  ) => Promise<void> | void;
  readonly onStop?: () => Promise<void> | void;
  readonly doctorChecks?: (
    ctx: ExtensionDoctorContext<TConfig>,
  ) => Promise<DoctorCheck[]>;
  readonly skills?: readonly BuiltinSkill[];
}
```

- All 8 current `INTEGRATIONS`, all 13 hand-wired core domains (`memory`,
  `reminders`, `schedules`, `calendar`, `notes`, `comms`, `watch`, `herdr`,
  `repos`, `web`, `system`, `skills`, `visuals`), and remote MCP relays
  (`src/extensions/mcp-remote.ts`) register through `ExtensionHost`.

### 7.2 Breaking Up Monoliths

| Current File                            | Target Modules                                                                    | Goal                                          |
| --------------------------------------- | --------------------------------------------------------------------------------- | --------------------------------------------- |
| `src/service.ts` (103 KB)               | `src/kernel/{service,runtime,sessions,prefix,direct-tools}.ts`                    | `service.ts` facade < 15 KB; clean unit seams |
| `src/config.ts` (54 KB)                 | `src/config.ts` (< 12 KB) + per-extension `configSchema`                          | Zero central integration sprawl               |
| `src/channels/unharness.ts` (~4.5k LOC) | `src/channels/unharness/{server,streams,live-voice,commands,artifacts,traces}.ts` | Isolated protocol, voice, and trace handlers  |
| `src/mcp/host-bridge.ts` (1.2k LOC)     | Retired after `../watch` `packages/host-tools` ships                              | Eliminate dual host-bridge maintenance        |

## 8. USP Inspectability, Portable Handoffs & Decoupling

- **Run traces over USP:** Expose `capabilities.run_traces: true` and
  `GET /usp/v1/sessions/:id/runs/:runId/trace` serving redacted span waterfalls
  from `trace_spans`, and populate enriched `RunUsage` (`duration_ms`,
  `model_id`, `thinking_level`, `tool_calls_count`, tokens, cache, `cost_usd`)
  on every `run.finished` (main, deep-worker, Live Voice).
- **Portable `/handoff` command:** Emits an
  `application/vnd.unharness.handoff+json` artifact capturing session goal,
  constraints, relevant file/repo refs, `(#N)` transcript anchors, and open
  questions so the user can transfer work seamlessly from `agent` to Pi or
  Claude Code via `packages/bridge`.
- **Post-freeze decoupling (`BL-44`):** Once `../unharness` closes `UNH-84` and
  `UNH-70`, replace `tsconfig.json` sibling path aliases with published
  `@unharness/protocol`, `@unharness/live-voice`, and `@unharness/web` packages.

## 9. Security & Post-Quantum Cryptography Invariants

- All host-to-host relay transport continues using post-quantum hybrid key
  exchange (`mlkem768x25519-sha256` for SSH; hybrid PQ TLS 1.3 + ML-DSA-65
  signed event envelopes for direct HTTPS Inbox push from `../watch`).
- `PolicyGate` SHA-256 content-bound approval hashes
  (`SHA-256(tool_name || 0x00 || JCS(args))`) remain non-negotiable; `codemode`
  execution is strictly read-only and never bypasses `PolicyGate`.
- Trace spans and eval fixtures never store secrets, tokens, or unredacted
  private content.
