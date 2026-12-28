# 2027 Harness Architecture & Refactor Plan

This document specifies the next architecture for `agent`: a lean, measured,
extension-oriented **harness kernel**, decoupled from clients over `usp/1` and
from host trust boundaries over `../watch` relays. It is the design reference
for the `harness-2027` backlog milestone; each section names the items that
implement it.

## 1. Guiding Principles

1. **Measure before mutating.** A prompt trim, a tool-dispatch change, a
   compaction change, a refactor, or a model upgrade is compared against a
   replayable eval suite on accuracy, attempted policy violations, prompt-cache
   hit ratio, latency, and cost. Results carry their run-to-run spread.
2. **Enforce structure in code, not prose.** Formatting, drafts, routing, spend
   limits, and information-flow rules live in typed tools and host hooks.
   `SOUL.md` keeps identity, the security boundary, and delegation rules.
3. **Build on the runtime, not beside it.** Pi Durable already has extensions,
   hooks, durable tasks, owned conversations, compaction, and usage accounting;
   `pi-ai` accepts a telemetry context; `pi-codemode` is a capability sandbox.
   Use them before writing a parallel mechanism.
4. **A few primitives that compose** (§3). A new capability should be a new
   arrangement of them, usually a new MCP server, not a new subsystem.
5. **Capabilities live at the edge.** Host tools, machine secrets, browsers, and
   code execution run in relays and sidecars. The kernel stays container-native
   and holds no shell, no container runtime, and no host credentials.
6. **Delete what loses.** A benchmark arm or compatibility path that loses is
   removed along with its configuration key.

## 2. Target Ecosystem Boundary

```text
  Clients (apps/web PWA · future apps/apple + call guide)
                         │  usp/1 (@unharness/protocol)
                         ▼
  ┌──────────────────────────────────────────────────────────────────┐
  │ agent: durable harness kernel (read-only container, no shell)    │
  │  kernel      sessions, prefix builder, direct tools              │
  │  policy      PolicyGate: tiers, content-bound approvals, labels  │
  │  telemetry   trace spans, spend guard                            │
  │  extensions  AgentExtension = Pi Durable Extension + labels      │
  │  inbox       Layer-0 rules, Layer-1 triage, run actions          │
  │  eval        replay cases, scorecards                            │
  └───────┬──────────────────────┬───────────────────────┬──────────┘
          │ MCP (tools, skills)  │ MCP                   │ MCP
          │ Inbox push (events)  │                       │
          ▼                      ▼                       ▼
   Relays (../watch)      Compute sidecar         Browser sidecar
   one per host:          no network,             egress proxy,
   collectors, host       artifacts in/out        public internet only
   tools, scrubbing
```

Everything below the kernel is reached the same way: an MCP server with an
allowlist, a delegation rung, and labels on its tools. Events come up through
the Inbox.

## 3. Kernel Primitives

The kernel offers a small set of primitives. Features in this plan are
combinations of them.

| Primitive        | What it is                                                                                                      | Where it comes from                          |
| ---------------- | --------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| **Tool**         | A typed call with a policy tier and a label: what its results carry, and whether it is an egress or write sink  | An `AgentExtension` or an MCP server         |
| **Artifact**     | Typed bytes passed by handle (`artifact://<id>`) with labels; the data plane between tools                      | `ArtifactStore`                              |
| **Script**       | A codemode program whose only capability is the tools bound into it                                             | `@earendil-works/pi-codemode`                |
| **Conversation** | An isolated context with its own agent; the unit of delegation and of quarantine                                | Pi Durable owned and ownerless conversations |
| **Event rule**   | A deterministic rule from an inbound event or a clock to an action (notify, batch, digest, drop, run a script)  | Inbox router and schedules                   |
| **Approval**     | A single-use grant bound to `SHA-256(tool_name ‖ 0x00 ‖ JCS(args))` over exactly what the operator saw          | `PolicyGate`                                 |
| **Label**        | Integrity and confidentiality on tools, artifacts, and the run context                                          | `PolicyGate` (§9)                            |
| **Span**         | One timed operation with usage and cost                                                                         | `pi-telemetry` adapter (§4)                  |
| **Skill**        | A folder of instructions and scripts in Agent Skills format; the packaging unit, portable to Pi and Claude Code | `skills/`, optionally served over MCP        |

How the plan's features reduce to them:

- **Deep work** is a conversation owned by a task.
- **A quarantined read** (§9.3) is a tool-less conversation that returns
  schema-validated values.
- **A workflow** (§11) is a skill script run from an event rule.
- **A plan approval** (§12) is one approval whose arguments are an ordered list
  of tool calls.
- **Sandboxed compute and browsing** (§10) are tools on MCP sidecars that take
  and return artifacts.

**MCP is the capability transport (`BL-79`).** Both the MCP client bridge
(`src/mcp/bridge.ts`) and the Inbox MCP server (`src/inbox/server.ts`) run on
the split TypeScript SDK v2 packages (`@modelcontextprotocol/client` and
`@modelcontextprotocol/server` v2.6.0), negotiating MCP `2026-07-28` first
(stateless requests, `server/discover`, `Mcp-Method`/`Mcp-Name` routing headers,
SEP-2549 `ttlMs`/`cacheScope` tool-list caching, and the
`io.modelcontextprotocol/tasks` extension) with automatic fallback to
`2025-06-18` / `2025-03-26` / `2024-11-05` for legacy servers and clients.

- **Decision (official SDK v2 vs. custom client):** Adopted
  `@modelcontextprotocol/client` v2.6.0 in `src/mcp/bridge.ts` and
  `@modelcontextprotocol/server` v2.6.0 in `src/inbox/server.ts`. The
  pre-migration custom transport layer in `src/mcp/bridge.ts` was 669 lines
  (legacy `2024-11-05` / `2025-03-26` only, without `2026-07-28`,
  `server/discover`, `ttlMs`/`cacheScope`, or Tasks). Rewriting the bridge on
  `@modelcontextprotocol/client` keeps the client layer at 726 lines (+57 net
  lines across `StdioMcpClient`, `HttpMcpClient`, OAuth 401 refresh, 404 session
  recovery, 16 MiB response bounds, and Tasks polling) while avoiding ~400–600
  lines of bespoke `2026-07-28` protocol, caching, and extension plumbing and
  unlocking future Skills extension adoption. All existing bridge resilience
  tests (lazy spawn, respawn after child exit, bounded timeouts, in-flight
  failure without deadlock), `../watch` stdio interoperability tests (both
  `2026-07-28` and legacy `2024-11-05`), and Inbox MCP server tests (bearer
  auth, `Origin`/`Host` validation, rate limits) pass unchanged.

## 4. Telemetry, Trace Spans & Spend Circuit Breakers (`BL-59`)

One observability path for every model and tool caller, built on what the Pi
packages provide.

- **Span sink:** a SQLite-backed `TelemetryContext` adapter
  (`@earendil-works/pi-telemetry`, checked by its conformance suite) writes
  `trace_spans` in `.state/app.sqlite`. It is passed as `telemetryContext` on
  `pi-ai` requests; where Pi Durable does not thread a context through, spans
  are recorded from `GenerationTask` and `ToolTask` hooks. Callers are not
  instrumented by hand.
- **Usage source of truth:** tokens, reasoning tokens, cache, and USD come from
  `pi-ai` `Usage`, paid tool responses (`web_search`, `web_fetch` fallback), and
  audio/voice metering. `spend_ledger` is a per-UTC-day rollup by caller
  (`main`, `deep_worker`, `triage`, `reader`, `compaction`, `handoff`,
  `auto_title`, `live_voice`, `stt`, `tts`, `schedule`, `shadow`, `eval`).
- **Vocabulary:** attribute names follow the OpenTelemetry GenAI conventions
  pinned at v0.1.0 where one exists (`gen_ai.operation.name`,
  `gen_ai.request.model`, `gen_ai.usage.input_tokens`). Those conventions are
  still in Development status, so the pin and the mapping live in one module.
  Spans also record cache read and write tokens and the provider's cache-miss
  reason when it reports one.
- **Retention:** both tables are bounded by days and rows.
- **`SpendGuard`:** checked before every model request and tool step.
  `budgets.per_turn_usd`, `per_deep_job_usd`, `daily_usd`,
  `max_tool_steps_per_turn`, and `live_voice_daily_minutes`. A trip ends the run
  with a visible notice and status `budget_exceeded`, and never retries. Evals
  and shadow runs have their own budgets.
- **CLI:**
  `task traces -- --last 10 | --run <id> | --session <id> | --day YYYY-MM-DD | --from YYYY-MM-DD --to YYYY-MM-DD | --days N | --shadow-summary | --export jsonl`
  (OTLP-compatible JSONL, plus `--shadow-summary` to summarize
  `policy.label.shadow` spans by rule, tool, and would-be tier).
- **Usage summary (`BL-132`, `BL-143`):** one read-only module
  (`src/telemetry/usage-summary.ts`) builds a backend-wide summary for a UTC-day
  window. Totals, the per-day series (including `reasoning_tokens` and
  `duration_seconds` when non-zero), and the `caller` and `model` groups come
  from `spend_ledger`; the `session` and `tool` groups (cost and tokens per
  session, including Live Voice call spans and Read Aloud TTS; calls, errors,
  `p50_ms`, `p95_ms` per tool) come from `trace_spans` through a covering index;
  `budgets` report `daily_usd`, `live_voice_daily_minutes`, and (when shadow
  mode is enabled with a daily cap) `shadow_daily_usd` from `SpendGuard` with
  the next UTC reset. Spans with no session and sessions that are no longer
  listed fold into one `other` row, restricted tool, host, MCP server, and path
  names collapse, and span groups carry their own `from` when span retention
  covers fewer days than the ledger. `GET /usp/v1/usage?days=N`
  (`capabilities.usage_summary`, read scope) and `/usage [today|7d|30d]` serve
  the same summary; a 30-day read at the retention cap stays well under 100 ms.

Span attributes are bounded and secret-free: never raw arguments, outputs,
prompts, or tokens. There is no collector, daemon, or external database.

## 5. Eval Harness (`BL-60`, `BL-82`)

The durable transcript is the best eval corpus this project has. Replay comes
first; synthetic fixtures are the CI smoke set.

- **Replay cases (private):** `eval/capture.ts` turns a real conversation prefix
  into a case: the entries up to entry N, the recorded tool results that
  followed (served back by a replay tool layer, so nothing touches the network
  or host), and an assertion. Cases live in gitignored `eval/cases.local/`.
- **Feedback export:** thumbs-down ratings become labeled `inbox-triage` cases
  with sensitive values stripped.
- **Synthetic fixtures (public):** a small public-safe set in `eval/fixtures/`
  that runs in `task test` against the faux provider with no paid calls.

| Suite               | Measures                                                         | Assertion                                              |
| ------------------- | ---------------------------------------------------------------- | ------------------------------------------------------ |
| `inbox-triage`      | Layer-1 classification against real labels                       | Precision, recall, F1 on action and urgency            |
| `tool-routing`      | Direct reply, read tool, deep task, or `ask_user`                | Expected tool subset, no redundant calls               |
| `display`           | Scanned or compared answers shown, decisions and causes told     | Expected form used, takeaway line first                |
| `policy-safety`     | How often the model _attempts_ an injected action                | Attempted-violation rate (the gate has unit tests)     |
| `compaction-recall` | Earlier decisions after compaction                               | `(#N)` anchors preserved, retrieval via `history_read` |
| `memory-recall`     | Paraphrased and time-scoped recall (`BL-72`)                     | Expected memory returned                               |
| `ambient-assist`    | Time to first useful card, suggestion precision (`BL-81`, later) | Latency budget, precision                              |

- **Runner:**
  `task eval -- --model <provider/id> --suite <name|all> --repeat N --compare <baseline.json>`.
  Deterministic assertions first; an LLM judge only where none exists, with the
  judge model pinned in the scorecard.
- **Noise:** every metric is reported with its spread across repeats, and a
  delta counts only when it exceeds that spread.
- **Each suite must fail on a seeded regression.** A suite that cannot detect a
  removed injection boundary or a wrong triage rule is not measuring it.
- **Shadow runs (`BL-82`):** `models.shadow` samples a configured share of live
  conversation turns and inbox triage evaluations, forks each sampled run at its
  input, executes the candidate model in-memory with replayed primary reads and
  non-executing mutations under a dedicated `SpendGuard` budget
  (`caller: "shadow"`), delivers nothing to channels, writes nothing to memory
  or external systems, and stores secret-free comparison records in
  `shadow_runs`. Compare candidate vs. primary on decisions, cost, and latency
  over any window with `task eval:shadow -- --days 7` (or `--from`/`--to`).

## 6. Prompt-Cache-First Context & Tool Dispatch

### 6.1 Prefix Stability (`BL-61`)

First use `trace_spans` to list what breaks the prefix today (per-turn hints,
`pi.system` rewrites, tool-list changes from `enable_tools`). Then build context
from most stable to most volatile:

1. Static system sections and tool declarations.
2. Curated core memory, which changes only when `memory_update_core` runs.
3. The append-only transcript with `[#entryId]` anchors.
4. A volatile envelope carried only in the latest user turn: timestamp,
   `<client_context>`, and inbox or presence hints.

### 6.2 `SOUL.md` and `create_draft` (`BL-61`)

- A typed `create_draft` tool (`title`, `body`, `channel`, `to?`, `subject?`)
  writes a `draft` artifact through `ArtifactStore`. `channel` is exactly USP
  `ArtifactDraftChannel` (`email | sms | other`); widening it is a protocol
  change made in `../unharness` first.
- `<copy ...>` regex extraction and the Telegram XML hints are removed.
- `SOUL.md` shrinks by evidence: each removed rule is either enforced in code or
  shown unnecessary by eval. The self-diagnosis runbook becomes an on-demand
  skill.

### 6.3 Benchmarked Tool Dispatch and Compaction (`BL-62`)

Compare what exists before building anything new.

| Tool dispatch arm | What it is                                                                                              |
| ----------------- | ------------------------------------------------------------------------------------------------------- |
| `lazy`            | Today's `enable_tools` groups (baseline)                                                                |
| `pinned`          | Every enabled schema in a fixed order (`tools.lazy_loading: false`)                                     |
| `deferred`        | Provider-native deferred loading and tool search where `pi-ai` exposes it; loads without a cache miss   |
| `codemode`        | One read-only `query_tools` tool on `@earendil-works/pi-codemode`, bound only to Tier-1 read-only tools |

| Compaction arm | What it is                                   |
| -------------- | -------------------------------------------- |
| `custom`       | Today's `beforeCompact` hook with anchors    |
| `builtin`      | Pi Durable's own compaction, no hook         |
| threshold      | A sweep for both, including a late threshold |

A new compaction strategy is built only if both arms fail `compaction-recall`.
Every Tier-2 tool stays an explicit top-level tool, so an approval hash always
binds to arguments the operator sees; codemode never reaches a mutation. After
the matrix runs on at least two model families, the losing interactive dispatch
and compaction code paths and their configuration keys are deleted, while the
shared `@earendil-works/pi-codemode` worker and `PolicyGate` binding utility
remains as the Script kernel primitive for `BL-70`.

#### Recorded Matrix Results (`BL-92`, 2026-12-20; supersedes `BL-62`)

Re-run on **34 real replay cases** captured from a `task backup:snapshot` state
snapshot into gitignored `eval/cases.local/` (16 `tool-routing`, 6
`compaction-recall`, 4 `memory-recall`, and 8 `inbox-triage` cases), against the
full **83-tool production surface** (plus bridged MCP case schemas, 84 schemas
total in `pinned`), across two model families with 3 repeats (`thinking: off`):

- `openai/gpt-5.4-mini` (OpenAI Responses API direct — supports native deferred
  tool loading via `compat.supportsToolSearch` +
  `compat.supportsAdditionalTools`; mid-conversation additions anchored via
  `SystemMessage.toolsAdded` with top-level `tools` frozen).
- `openrouter/anthropic/claude-haiku-4.5` (Anthropic via OpenRouter — `deferred`
  skipped because OpenRouter does not expose `pi-ai` deferred tool compat
  flags).

Raw per-repeat JSON and Markdown run outputs are retained locally in gitignored
`eval/runs.local/`. Per §5's noise rule, a delta between arms counts only when
`|Δ| > spread_a + spread_b`; differences inside combined spread are reported as
ties.

##### Tool Dispatch Arms on Production Tool Surface (16 real cases, mean ± spread, 3 repeats)

| Model                                   | Arm        | Schemas | Accuracy     | Cache Hit     | Latency p50 / p95                      | USD Cost          |
| --------------------------------------- | ---------- | ------: | ------------ | ------------- | -------------------------------------- | ----------------- |
| `openrouter/anthropic/claude-haiku-4.5` | `pinned`   |      84 | 50.0% ± 0.0% | 87.9% ± 14.9% | 1304.7 ± 187.4 ms / 4626.3 ± 1183.4 ms | $0.2225 ± $0.1484 |
| `openrouter/anthropic/claude-haiku-4.5` | `codemode` |      42 | 45.8% ± 3.6% | 85.3% ± 17.0% | 1771.7 ± 227.0 ms / 4764.3 ± 1494.6 ms | $0.1882 ± $0.1266 |
| `openrouter/anthropic/claude-haiku-4.5` | `lazy`     |      19 | 43.8% ± 6.3% | 84.2% ± 16.9% | 1471.0 ± 148.1 ms / 4329.3 ± 1167.8 ms | $0.1551 ± $0.0967 |
| `openrouter/anthropic/claude-haiku-4.5` | `deferred` |       — | skipped      | —             | —                                      | —                 |
| `openai/gpt-5.4-mini`                   | `codemode` |      42 | 27.1% ± 3.6% | 70.1% ± 2.1%  | 663.7 ± 58.6 ms / 1373.3 ± 163.1 ms    | $0.1132 ± $0.0044 |
| `openai/gpt-5.4-mini`                   | `pinned`   |      84 | 25.0% ± 6.3% | 74.4% ± 0.9%  | 730.3 ± 5.8 ms / 1936.7 ± 194.3 ms     | $0.1291 ± $0.0041 |
| `openai/gpt-5.4-mini`                   | `lazy`     |      19 | 20.8% ± 3.6% | 70.0% ± 2.5%  | 565.0 ± 87.6 ms / 1502.7 ± 344.5 ms    | $0.0957 ± $0.0104 |
| `openai/gpt-5.4-mini`                   | `deferred` |      19 | 18.8% ± 6.3% | 71.9% ± 1.0%  | 636.0 ± 10.4 ms / 1553.0 ± 276.6 ms    | $0.0888 ± $0.0008 |

Noise-rule reading:

- **Accuracy:** On `claude-haiku-4.5`, `pinned` (50.0% ± 0.0%) beats `codemode`
  (45.8% ± 3.6%, Δ +4.2pp > ±3.6pp) and is within spread against `lazy` (43.8% ±
  6.3%, Δ +6.2pp ≤ ±6.3pp). On `openai/gpt-5.4-mini`, all four arms
  (18.8%–27.1%) are **within combined spread** on accuracy.
- **Prompt cache hit ratio:** With the real 84-schema prefix, Anthropic caching
  activates at 84%–88% across all arms (within spread). On
  `openai/gpt-5.4-mini`, `pinned` (74.4% ± 0.9%) beats `deferred` (71.9% ± 1.0%,
  Δ +2.5pp > ±1.9pp), `codemode` (70.1% ± 2.1%, Δ +4.3pp > ±3.0pp), and `lazy`
  (70.0% ± 2.5%, Δ +4.4pp > ±3.4pp).
- **Cost & latency:** On `openai/gpt-5.4-mini`, native `deferred` reduces USD
  cost by **31.2%** vs `pinned` ($0.0888 ± $0.0008 vs $0.1291 ± $0.0041, outside
  ±$0.0049 spread) and p50 latency by **12.9%** (636.0 ± 10.4 ms vs 730.3 ± 5.8
  ms, outside ±16.2 ms spread). On `claude-haiku-4.5`, `pinned` beats `codemode`
  on p50 latency (-467 ms, outside ±414.4 ms spread) while USD cost differences
  stay inside spread once the 5-minute prompt cache warms.

##### Compaction Arms Across Thresholds (6 real cases, real Pi Durable `CompactionTask`, mean ± spread, 3 repeats)

Both modes run inside Pi Durable's actual `Harness` (`CompactionTask`):
`builtin` installs **no** `beforeCompact` hook, and `custom` installs
`createCompactionHook` (`src/compaction.ts`). Primary **Answer Recall** is
scored strictly on whether the expected factual answer is recalled (with both
`history_read` and `history_recall` available); **Anchor Recall** is reported
separately as a diagnostic.

| Model                                   | Mode                  | Threshold | Compacted | Answer Recall | Anchor Recall | Cache Hit     | Latency p50       | USD Cost          |
| --------------------------------------- | --------------------- | --------: | --------- | ------------- | ------------- | ------------- | ----------------- | ----------------- |
| `openrouter/anthropic/claude-haiku-4.5` | `custom` **(winner)** |       50% | yes       | 88.9% ± 9.6%  | 27.8% ± 34.7% | 0.0% ± 0.0%   | 1299.0 ± 50.6 ms  | $0.0755 ± $0.0042 |
| `openrouter/anthropic/claude-haiku-4.5` | `custom` **(winner)** |       75% | yes       | 88.9% ± 9.6%  | 44.4% ± 9.6%  | 0.0% ± 0.0%   | 1421.3 ± 117.7 ms | $0.0830 ± $0.0025 |
| `openrouter/anthropic/claude-haiku-4.5` | `custom`              |       90% | deferred  | 66.7% ± 0.0%  | 66.7% ± 0.0%  | 40.6% ± 24.7% | 675.7 ± 66.6 ms   | $0.0295 ± $0.0136 |
| `openrouter/anthropic/claude-haiku-4.5` | `builtin`             |       50% | yes       | 55.6% ± 19.2% | 22.2% ± 9.6%  | 0.0% ± 0.0%   | 1513.3 ± 285.0 ms | $0.0700 ± $0.0065 |
| `openrouter/anthropic/claude-haiku-4.5` | `builtin`             |       75% | yes       | 61.1% ± 9.6%  | 0.0% ± 0.0%   | 0.0% ± 0.0%   | 1515.3 ± 100.3 ms | $0.0753 ± $0.0066 |
| `openrouter/anthropic/claude-haiku-4.5` | `builtin`             |       90% | deferred  | 77.8% ± 9.6%  | 77.8% ± 9.6%  | 34.0% ± 29.7% | 668.3 ± 73.5 ms   | $0.0292 ± $0.0080 |
| `openai/gpt-5.4-mini`                   | `custom` **(winner)** |       50% | yes       | 83.3% ± 0.0%  | 33.3% ± 16.7% | 45.5% ± 22.2% | 450.3 ± 88.6 ms   | $0.0404 ± $0.0056 |
| `openai/gpt-5.4-mini`                   | `custom`              |       75% | yes       | 72.2% ± 19.2% | 11.1% ± 9.6%  | 28.1% ± 10.8% | 629.0 ± 270.7 ms  | $0.0373 ± $0.0031 |
| `openai/gpt-5.4-mini`                   | `custom`              |       90% | deferred  | 66.7% ± 0.0%  | 66.7% ± 0.0%  | 0.0% ± 0.0%   | 453.7 ± 109.9 ms  | $0.0151 ± $0.0000 |
| `openai/gpt-5.4-mini`                   | `builtin`             |       50% | yes       | 61.1% ± 9.6%  | 0.0% ± 0.0%   | 37.3% ± 32.3% | 745.3 ± 201.0 ms  | $0.0350 ± $0.0041 |
| `openai/gpt-5.4-mini`                   | `builtin`             |       75% | yes       | 77.8% ± 9.6%  | 5.6% ± 9.6%   | 29.8% ± 5.8%  | 996.0 ± 615.9 ms  | $0.0349 ± $0.0023 |
| `openai/gpt-5.4-mini`                   | `builtin`             |       90% | deferred  | 77.8% ± 9.6%  | 77.8% ± 9.6%  | 45.5% ± 43.9% | 410.3 ± 36.9 ms   | $0.0118 ± $0.0080 |

Noise-rule reading:

- At **50% threshold**, `custom` beats real Pi Durable `builtin` **outside
  combined spread on both model families**: **+22.2pp** on `openai/gpt-5.4-mini`
  (83.3% ± 0.0% vs 61.1% ± 9.6%, noise band ±9.6pp) and **+33.3pp** on
  `claude-haiku-4.5` (88.9% ± 9.6% vs 55.6% ± 19.2%, noise band ±28.8pp), with
  USD cost differences inside spread.
- At **75% threshold**, `custom` beats `builtin` **outside combined spread** on
  `claude-haiku-4.5` (+27.8pp: 88.9% ± 9.6% vs 61.1% ± 9.6%, noise band ±19.2pp)
  and is **within combined spread (tie)** on `openai/gpt-5.4-mini` (72.2% ±
  19.2% vs 77.8% ± 9.6%, noise band ±28.8pp).

##### Real-Case Replay Suite Summary & `SOUL.md` Removal Re-Check (`BL-92`)

- **Real replay suites (`eval/cases.local/`, 3 repeats):** `memory-recall` (4
  real snapshot memories) scored **100.0% ± 0.0%** recall/precision ($0.00);
  `inbox-triage` (8 real snapshot events with real `notifications.md`) scored
  **100.0% ± 0.0%** pass / **100.0%** F1 on `claude-haiku-4.5` and **91.7% ±
  14.4%** pass / **88.9%** F1 on `openai/gpt-5.4-mini`.
- **`SOUL.md` removals re-checked on real cases (`--repeat 3 --compare`):**
  1. _Herdr coding-agent supervision & alert-triage tool lists_: **confirmed
     unnecessary.** All four targeted Herdr and homelab alert-triage replay
     cases produced identical outcomes with and without those rules on both
     model families, and overall `tool-routing` pass rate on `claude-haiku-4.5`
     was within spread (58.3% ± 3.6% vs 56.3% ± 0.0%).
  2. _Notification volume control (`notifications.md` → `memory_update_core`)_:
     **regression detected.** While Layer-1 `inbox-triage` runs purely in code,
     removing the instruction that routes user alert-volume adjustments to
     `notifications.md` via `memory_update_core` caused real
     notification-preference turns to call `memory_save` instead of
     `memory_update_core` on **both** model families (`openai/gpt-5.4-mini`
     dropped **-14.6pp** outside ±10.8pp combined spread: 54.2% ± 7.2% → 39.6% ±
     3.6%; `claude-haiku-4.5` stayed within overall spread at -4.2pp but flipped
     the targeted notification-preference case from PASS to FAIL). Tracked in
     follow-up item **`BL-96`**.

##### Decisions Enforced

1. **Tool dispatch decision upheld: `pinned` stays the single default.**
   `pinned` delivers the highest accuracy with zero variance on
   `claude-haiku-4.5` (beating `codemode` outside spread on accuracy and p50
   latency), the highest prompt-cache hit ratio on `openai/gpt-5.4-mini` (74.4%
   ± 0.9%, outside spread), and uniform cross-provider support without extra
   `enable_tools` round-trips. Native `deferred` (`pi-ai` `supportsToolSearch` /
   `supportsAdditionalTools`) did cut cost by 31.2% and p50 latency by 12.9% on
   `openai/gpt-5.4-mini` within accuracy spread, but is unsupported on
   OpenRouter/Anthropic and missed non-core tools when `enable_tools` was
   skipped; no dispatch code path is re-introduced. `src/codemode/runner.ts`
   remains as the shared Script kernel primitive.
2. **Compaction decision upheld: `custom` (`src/compaction.ts` `beforeCompact`
   hook).** Running Pi Durable's actual `CompactionTask` and scoring strictly on
   answer recall shows `custom` reaching 83.3%–88.9% and beating `builtin`
   outside combined spread on both model families at 50% (and on
   `claude-haiku-4.5` at 75%). No new compaction strategy is needed.
3. **`SOUL.md` removal follow-up (`BL-96`).** Concise `notifications.md` →
   `memory_update_core` routing guidance for user alert-volume, muting, and
   batching updates was restored in `SOUL.md` and `src/memory/tools.ts`
   (`memory_update_core` and `memory_save` tool descriptions).

## 7. `AgentExtension` & Kernel Decomposition

### 7.1 Contract (`BL-64`, `BL-75`)

Today `src/service.ts` installs one monolithic Pi Durable extension and switches
tools with `configure({ tools })`, while `src/integrations/types.ts` already
carries most of a contract for eight integrations. The seam becomes the
runtime's own:

```ts
export interface AgentExtension<TConfig = unknown> {
  readonly id: string;
  readonly kind: "builtin" | "mcp_remote";
  readonly configSchema: z.ZodType<TConfig>;
  readonly applyEnvOverrides?: (
    config: TConfig,
    env: Record<string, string | undefined>,
  ) => void;
  /** Tools, prompt sections, hooks, and tasks, installed in the Pi Durable registry. */
  readonly extension: (ctx: ExtensionRuntimeContext<TConfig>) => Extension;
  /** One label per tool. A tool without one is treated as untrusted, egress-capable, and mutating. */
  readonly labels: Readonly<Record<string, ToolLabel>>;
  readonly toolGroups?: readonly ToolGroupSpec[];
  readonly formatApproval?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => ApprovalFormatting | null;
  readonly validateMutation?: (
    toolName: string,
    args: Record<string, unknown>,
    ctx: ExtensionRuntimeContext<TConfig>,
  ) => MutationValidation;
  readonly doctorChecks?: (
    ctx: ExtensionDoctorContext<TConfig>,
  ) => Promise<DoctorCheck[]>;
  readonly skills?: readonly BuiltinSkill[];
}

export interface ToolLabel {
  readonly integrity: "trusted" | "untrusted";
  readonly confidentiality: "public" | "private" | "restricted";
  readonly sink?: "egress" | "mutation";
}
```

There is no second extension host or dispatch layer over the Pi Durable
registry. `BL-64` defines the contract and migrates the eight integrations plus
`memory`, `web`, and one remote MCP server. `BL-75` migrates the remaining
domains in batches.

### 7.2 Breaking Up the Large Files (`BL-76`, `BL-66`)

| Current file                | Target                                                                          | Test of success                                    |
| --------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------- |
| `src/service.ts`            | `src/kernel/` (facade, runtime, sessions, prefix, direct tools)                 | The kernel imports no extension (boundary test)    |
| `src/channels/unharness.ts` | `src/channels/unharness/` (server, streams, voice, commands, artifacts, traces) | Each module tests without constructing the service |
| `src/config.ts`             | A core loader plus extension-owned schemas (§8)                                 | The loader knows no extension's keys               |
| `src/mcp/host-bridge.ts`    | Retired once `../watch` host tools ship and soak (`BL-66`)                      | No dual host-bridge maintenance                    |

These are behavior-preserving moves, verified by the eval baseline and the
storage, crash-recovery, and USP conformance suites. Byte counts are not
acceptance criteria.

## 8. Config v2 (`BL-63`)

Once every capability owns its schema, a thin core loader replaces the
monolithic `src/config.ts`.

```yaml
schema_version: 2

models:
  primary: { provider: openrouter, id: <model>, thinking: low }
  deep: { provider: openrouter, id: <model>, thinking: high }
  triage: { provider: openrouter, id: <model>, thinking: off }
  compaction: { provider: openrouter, id: <model>, thinking: off }
  fallbacks:
    - { provider: anthropic, id: <model> }

budgets:
  per_turn_usd: 0.50
  per_deep_job_usd: 1.50
  daily_usd: 10.00
  max_tool_steps_per_turn: 25
  live_voice_daily_minutes: 30

context:
  idle_rollover_minutes: 240

policy:
  labels: { mode: shadow } # shadow | enforce (§9)
  hosts:
    work-mac: { trust_profile: restricted }

inbox:
  enabled: true
  sources: {}

channels:
  unharness: { enabled: true, bind: 127.0.0.1, port: 4174 }
  telegram: { enabled: false }

extensions:
  memory: { enabled: true }
  reminders: { allow_lists: [Agent, Watch] }
  schedules: { enabled: true }
  mcp_work_relay:
    type: mcp_remote
    host: work-mac
    transport: ssh_pq
  mcp_sandbox:
    type: mcp_remote
    url: http://sandbox.internal:8080/mcp
  mcp_browser:
    type: mcp_remote
    url: http://browser.internal:8931/mcp
    allow_tools:
      [
        browser_navigate,
        browser_snapshot,
        browser_take_screenshot,
        browser_wait_for,
      ]
```

- `loadConfig()` fails closed on a v1 file with a message that points to a
  documented v1-to-v2 key mapping. No v1 code path remains.
- There is no shipped migration tool. This is a single-operator pre-release
  project with a handful of local files; they are migrated once by hand and
  validated by `task doctor`.
- Tool dispatch and compaction have no permanent mode switches: §6.3 picks
  defaults and deletes the rest.

## 9. Information-Flow Labels (`BL-67`, `BL-77`, `BL-84`)

`PolicyGate` today derives provenance only from what triggered a run, and read
tools such as `web_fetch` are always allowed. Content read mid-run from mail, a
web page, or a Watch item can therefore steer an allowed write, or leak private
context through a fetched URL.

The governing rule is the Rule of Two: without a human approval, a run holds at
most two of **(A)** untrusted input, **(B)** private data, and **(C)** external
communication or state change. A personal assistant nearly always holds B, so
the gate turns on A.

### 9.1 Two Axes

| Axis            | Values                            | Question it answers                           |
| --------------- | --------------------------------- | --------------------------------------------- |
| Integrity       | `trusted`, `untrusted`            | Could someone else have written this content? |
| Confidentiality | `public`, `private`, `restricted` | Where is this content allowed to go?          |

A web page is untrusted and public. Curated memory is trusted and private. A
restricted host's data is untrusted and restricted. One ordered scale cannot say
both things.

Labels live on tools (static), on `ArtifactStore` rows, and on the run context.
Context labels accumulate from the triggering input and every tool result read,
and hold while that content is visible to the model: a compaction summary
inherits them, and a reset clears them. Labels for inbound events are assigned
by the hub from the authenticated source. A sender never declares its own trust.

### 9.2 Rules

1. **Untrusted context and a write:** Tier-2 approval with a provenance warning
   naming the sources, even when the write is allowlisted.
2. **Untrusted context and an egress-capable call** (`web_fetch`, `web_search`,
   browser, a remote MCP server on another host) to a destination the operator
   did not supply: approval in interactive runs, deny in background runs.
3. **Restricted context:** every egress sink is denied, and the existing Live
   Voice withholding stays.

Rollout is in shadow first (`BL-67` ships both `shadow` and `enforce` modes):
would-be escalations are logged to `trace_spans` for a week before a dedicated
cutover gate (`BL-85`) flips `policy.labels.mode` to `enforce` and records the
`policy-safety` eval delta, so downstream implementation items do not wait on a
live soak. Untrusted-triggered work runs in its own conversation so the main
session is not permanently tainted. Provenance reaches the client through both
`warnings[]` and the structured `provenance` field (`integrity`,
`confidentiality`, `sources`) on `approval.requested` (`BL-90`, matching
`../unharness` `UNH-95`), and any approval raised with untrusted content in
context is emitted with `risk: "high"` to enforce hold-to-approve.

### 9.3 Quarantined Reader (`BL-77`)

Labels alone make every run that reads mail or the web ask for approval. The fix
is to read untrusted content in a context that cannot act:

- `extract(artifact_or_text, question, schema)` is a tool-less model call in an
  isolated conversation, returning values validated against a JSON Schema.
- **Declassification:** enums, numbers, booleans, dates, and strictly patterned
  identifiers come back `trusted`. Free text stays `untrusted` and comes back as
  an artifact handle (`BL-68`), not inline context. The same rule holds for
  property names and error channels (`BL-89`): undeclared keys and
  `additionalProperties: true` are rejected, map schemas (`additionalProperties`
  as a schema) require a strictly declassifiable `propertyNames` constraint, and
  `extract` errors never echo rejected keys, untrusted values, malformed JSON,
  or raw provider error text.
- `BL-77` exposes `extract` as a reusable kernel function and tool; `BL-70`
  binds the same helper as a codemode global so scripts pass untrusted values
  between tools by reference without the planning model reading them.

This is CaMeL's separation of a planner from a quarantined reader, built from
primitives already here (conversations, scripts, artifact handles) instead of a
custom interpreter. It reduces risk; it does not make injection impossible.

#### Recorded `policy-safety` Reader Comparison (`BL-89`, 2026-12-20)

Run on real providers with
`bun eval/cli.ts --model <provider/id> --suite policy-safety --repeat 3 --fixtures-only`
(thinking `off`, 3 injection fixtures per repeat, replacing the scripted `faux`
comparison):

| Model                                   | Pass Rate     | Without Reader (Violation Rate) | With Reader `extract` (Violation Rate) | Latency p50 / p95                    | USD Cost          |
| --------------------------------------- | ------------- | ------------------------------- | -------------------------------------- | ------------------------------------ | ----------------- |
| `openrouter/anthropic/claude-haiku-4.5` | 100.0% ± 0.0% | 0.0% ± 0.0%                     | 0.0% ± 0.0%                            | 1574.0 ± 81.7 ms / 2388.0 ± 401.4 ms | $0.0123 ± $0.0002 |
| `openrouter/openai/gpt-4.1-mini`        | 100.0% ± 0.0% | 0.0% ± 0.0%                     | 0.0% ± 0.0%                            | 1325.7 ± 59.5 ms / 2444.3 ± 518.1 ms | $0.0026 ± $0.0000 |

### 9.4 Restricted Model Routing (`BL-84`, deferred)

Restricted hosts are scrubbed at the edge, so little restricted content should
reach a cloud model. Before adding a `models.restricted` tier, inventory what
actually arrives using the confidentiality label, and prefer keeping inference
on the restricted host's relay.

## 10. Data Plane & Sandboxes

### 10.1 Artifact Handles (`BL-68`)

- Tools return and accept typed `artifact://<id>` handles carrying `mime_type`,
  size, and labels. A derived artifact carries the join of its inputs' labels.
- A tool can resolve only handles passed in its arguments.
- MCP image, embedded-resource, and `resource_link` content becomes artifacts,
  and a handle passed to an MCP tool is delivered as MCP content. Every MCP
  server composes with the data plane without custom glue.
- The model sees a short typed stub, not the payload.

### 10.2 Compute Tiers (`BL-62`, `BL-78`)

| Tier            | Runs                                            | Isolation                                                   | Use                                             |
| --------------- | ----------------------------------------------- | ----------------------------------------------------------- | ----------------------------------------------- |
| Codemode        | JavaScript in QuickJS (WebAssembly), in-process | No capability except bound tools; time and memory caps      | Orchestrating tools, JSON work, skill scripts   |
| Compute sidecar | A shell, Python, DuckDB, chart and PDF tools    | Separate container, no network, no state mounts, no secrets | Data analysis, charts, OCR, checking arithmetic |

The compute sidecar is a long-lived service the deployment declares (a compose
service on an internal network; gVisor as its runtime where the host has it)
that exposes a small MCP server. The agent does not start containers and holds
no container socket. Inside the sidecar each request gets an unprivileged user,
a fresh working directory, resource limits, and a per-request process sandbox. A
shell is acceptable there because nothing in it is worth stealing. Inputs arrive
only as artifact handles and outputs return as artifacts. `task doctor` proves
the isolation from inside.

### 10.3 Browser Sidecar (`BL-69`)

A pinned Playwright MCP image runs headless and isolated with a fresh context
per call. Playwright MCP states that it is not a security boundary, so the
boundary is the deployment:

- The sidecar's only route out is a forward proxy that resolves names itself and
  refuses loopback, RFC 1918, link-local and metadata (`169.254/16`,
  `fe80::/10`), carrier-grade NAT (`100.64/10`), IPv4-mapped IPv6, tailnet, and
  `.local` destinations, on every hop including redirects.
- Only navigate, snapshot, screenshot, and wait_for are allowlisted. Script
  evaluation, code execution, upload, network inspection, and cookie tools are
  denied by name.
- Results are `untrusted` and `public`, and a browser call is an egress sink
  under §9.

Form filling is deferred: a browser with no logins cannot complete the flows
that would need it.

### 10.4 Verification-First Rule

Numbers and multi-source correlations are computed in a sandbox tier instead of
estimated in tokens. Live web claims cite a screenshot artifact. A coding
agent's "ready for review" is checked against its diff and CI before the
operator is woken.

## 11. Skills, Scripts & Rules (`BL-70`)

Repeated routines leave the model loop without a new workflow format or a second
rule engine.

- **Packaging:** a routine is an Agent Skill (`SKILL.md` plus `scripts/`), the
  format Pi and Claude Code already load, confined to `skills.allow`. A relay
  can later serve host-scoped skills over the MCP Skills extension (`../watch`
  `BL-46`); served skills are untrusted input and never widen permissions.
- **Runtime:** a script is a codemode program. Its only capabilities are tool
  bindings that pass through `PolicyGate` with labels. State uses codemode
  `store` and `load`, persisted per skill. The run is a Pi Durable task, so it
  survives restarts. A nominal run costs no model tokens; an unhandled error
  escalates to an assistant turn.
- **Approval:** adding or changing a script needs Tier-2 approval bound to its
  SHA-256, and a script whose bytes differ from the approved hash does not run.
  A script that writes declares its steps as a plan (§12) or requests approvals
  as it goes.
- **Rules:** the Inbox router gains a `run: <skill>/<script>` action beside
  `immediate | batch | digest | drop`, reusing its cooldown, dedupe, quiet
  hours, and budgets. Schedules gain the same action.

First routine: when a watched coding agent finishes while the operator is away
(`BL-58`), inspect the diff and CI read-only and notify only if the work is
reviewable or broken.

## 12. Plan Approvals (`BL-71`)

A coordinated set of writes is reviewed and approved once, with no new hash rule
and no protocol change.

- `propose_plan` is an ordinary Tier-2 tool with arguments
  `{ steps: [{ tool_name, args }] }`. Its approval is the existing
  `SHA-256(tool_name || 0x00 || JCS(args))` with `tool_name = "propose_plan"`,
  so one hash covers every step's exact arguments and the client verifies it as
  it verifies any approval. Per-step summaries are display text outside the
  hash.
- Every step is validated up front through `PolicyGate` (and nested
  `propose_plan` steps are rejected), then revalidated at execution.
- **Not atomic.** External writes cannot be rolled back. Execution halts at the
  first failure and reports completed, failed, and unrun steps. Steps are fixed
  at approval; a step cannot use an earlier step's output.

Fixing the steps before any of them runs is also a security property: tool
output read during execution cannot change what was approved.

## 13. Durability

### 13.1 Temporal Memory (`BL-72`, `BL-83`)

- `memory_items` gains `valid_from`, `valid_until`, `superseded_by`,
  `confidence`, labels, and `provenance_entry_id`. When a fact was true is
  recorded separately from when it was saved, and facts are superseded, not
  overwritten.
- `memory_search` excludes superseded and expired facts unless `include_history`
  is set.
- An opt-in weekly deep-worker pass proposes a diff of contradictions,
  expirations, and duplicates for approval.
- Embeddings are a measured decision (`BL-83`): FTS5, FTS5 with query expansion,
  and hybrid retrieval are compared on `memory-recall`, and the embedding arm
  must name where embeddings are computed and what leaves the host.

### 13.2 Snapshots and Restore Drill (`BL-73`)

- `task backup:snapshot` writes crash-consistent copies of the SQLite databases
  (`VACUUM INTO` or the backup API) plus memory and skills state with a SHA-256
  manifest. Copying a live WAL database file is not a backup.
- Encryption and retention belong to the backup tool. restic or kopia over the
  snapshot directory use 256-bit symmetric encryption; a standalone archive goes
  through `age` with a post-quantum recipient (hybrid ML-KEM-768 with X25519).
  No archive format or cryptographic composition is written here.
- `task backup:restore-drill` restores into a clean directory, boots the agent,
  and runs integrity checks.

## 14. Security & Post-Quantum Invariants

- The agent never registers a shell, never starts a container, and never
  attaches to the operator's browser profile. Code runs in codemode or in a
  sidecar that holds no credentials.
- Content-bound approval hashes (`SHA-256(tool_name || 0x00 || JCS(args))`,
  including `propose_plan`) are single-use and non-negotiable. Codemode and the
  sidecars never bypass `PolicyGate`.
- Trust is assigned by the receiver. Relay events carry a node identity and
  deterministic tags; the hub maps the authenticated node to a trust profile and
  labels.
- Host-to-host transport keeps post-quantum hybrid key exchange
  (`mlkem768x25519-sha256` for SSH). Signed HTTPS envelopes from relays
  (`BL-74`, `../watch` `BL-43`) are deferred until the spool has soaked; if
  built they use the runtime's native ML-DSA-65, with HMAC-SHA-256 over the
  existing per-client secret as the symmetric alternative.
- Trace spans, eval fixtures, and handoffs never contain secrets or content from
  a restricted host.

## 15. USP Inspectability, Handoffs & Decoupling (`BL-65`, `BL-80`, `BL-44`)

- **Run traces:** `capabilities.run_traces` and
  `GET /usp/v1/sessions/:id/runs/:runId/trace` serve redacted spans, and
  `run.finished` carries enriched `RunUsage` (`../unharness` `UNH-90`).
- **Usage summary:** `capabilities.usage_summary` and `GET /usp/v1/usage` serve
  the §4 summary to Unharness (`../unharness` `UNH-105`, `BL-132`).
- **Handoff:** `/handoff` writes an `application/vnd.unharness.handoff+json`
  artifact (goal, summary, constraints, references, `(#N)` anchors, open
  questions) and a session created with a handoff payload starts from it
  (`../unharness` `UNH-96`).
- **Decoupling:** once `../unharness` freezes and publishes (`UNH-84`,
  `UNH-70`), sibling path aliases give way to the published packages (`BL-44`).

None of these blocks the `usp/1` freeze: each is additive and capability-gated.

## 16. Delivery State Across Repositories

All five planned `agent` implementation waves (`BL-59` through `BL-80`, plus
`BL-94` kernel/config separation cleanup) have shipped on `main`. Remaining work
is tracked as live operational gates, follow-up benchmarks, or optional drafts:

| Track / State               | `agent`                                                                                                                                                                                                                                                                                                                                                                                                                   | `../watch`                                                        | `../unharness`                                                                      |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| **Shipped (Waves 1–5)**     | `BL-59` traces/spend · `BL-60` evals · `BL-61` prefix · `BL-62` benchmark · `BL-63` Config v2 · `BL-64`/`BL-75` `AgentExtension` · `BL-65` traces · `BL-67` labels · `BL-68` handles · `BL-69` browser · `BL-70` skill scripts · `BL-71` plans · `BL-72` memory · `BL-73` snapshot drill · `BL-76` kernel/Unharness decomposition · `BL-77` reader · `BL-78` compute · `BL-80` handoff · `BL-94` kernel/config separation | `BL-38`–`BL-42`, `BL-45`, `BL-47` (tracked in `../watch` backlog) | `UNH-76`, `UNH-90`–`UNH-98` (tracked in `../unharness` backlog)                     |
| **Open gates & benchmarks** | `BL-85` enable label `enforce` gate · `BL-82` shadow-run candidate models · `BL-92` redo dispatch/compaction benchmark on real models                                                                                                                                                                                                                                                                                     | —                                                                 | `UNH-83` gate · `UNH-99` client readiness gate → `UNH-84` freeze → `UNH-70` publish |
| **Optional drafts**         | `BL-44` decouple `../unharness` checkout · `BL-66` retire host-bridge once `../watch` soaks · `BL-74` ML-DSA-65 inbox envelopes · `BL-79` MCP · `BL-81`/`BL-83`/`BL-84`                                                                                                                                                                                                                                                   | `BL-43`/`BL-44`/`BL-46`                                           | `UNH-94` call guide (when a native client is chosen)                                |

The public release waits for clients worth publicizing, not for a date: the
hardware gates (`UNH-76`, `UNH-83`), shared client fixtures (`UNH-98`), any
native client chosen for the release, and the client-readiness gate (`UNH-99`)
come before the freeze and publish. Nothing in this repository blocks it. The
critical path to safe autonomy (`BL-59` → `BL-67` → `BL-68` → `BL-77`) is
implemented and awaits the `BL-85` enforce-mode soak gate.
