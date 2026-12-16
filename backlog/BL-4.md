---
id: BL-4
title: Support resilient SSH stdio host MCP gateways and multi-host Herdr event supervision
status: done
type: feature
priority: high
labels: [mcp, herdr, multi-host, phase-2]
blocked_by: [BL-3]
rank: "3"
created: 2026-12-13T18:42:43Z
updated: 2026-12-16T20:34:14Z
---

### Problem

To pilot full bi-directional supervision on a remote LAN host (starting with `home-server`, then work hosts), `agent` needs to call each host's unified relay MCP server (`watch` + allowlisted local `bl`, `noon`, `hum` MCP tools) and receive proactive Herdr agent alerts (`blocked`, `done`, `idle`, `absent`) from remote machines.

Today:
1. Stdio MCP clients in `src/mcp/bridge.ts` do not lazily start or transparently reconnect after an SSH disconnect or host sleep — a single dropped SSH session leaves the remote host's tools dead until `agent` restarts.
2. MCP server configs lack per-host/tenant provenance metadata and per-server Tier-2 `approve_tools` overrides.
3. `HerdrWatcher` (`src/herdr/watcher.ts`) only subscribes to the local Herdr Unix socket, even though `HerdrClient` (`src/herdr/client.ts`) already supports `herdr --machine <label>`.

### Architecture & Topology Constraints

- All hosts are on the same LAN and reachable via SSH from the `agent` host.
- **Hub-initiated SSH stdio MCP** requires zero open ports on remote hosts, zero hub tokens on remote hosts, and zero peer-to-peer host knowledge.
- Do not duplicate `bl`, `noon`, or `hum` tool logic in `agent` — consume them strictly through each host's MCP gateway (`../watch` BL-30).

### Design & Implementation Guidance

- **Resilient SSH-backed stdio MCP bridge (`src/mcp/bridge.ts`, `src/config.ts`)**:
  - Add optional `lazy: boolean` (default `false`, recommended `true` for SSH-backed remote hosts) and automatic reconnect-on-exit for stdio MCP clients: if the child process exits (e.g., laptop sleep or LAN hiccup), clean up pending RPCs and respawn cleanly on the next `callTool` with bounded connect/call timeouts (no runaway respawn loop).
  - Add optional `host` (tenant label, e.g. `home-server`, `work-a`) and `approve_tools` (explicit list of tool names on that server requiring Tier-2 approval in `PolicyGate`, fail-closed if a listed tool is not in `allow_tools` or clearly validated) to `McpServerConfigSchema`.
  - Prefix/tag returned MCP tool results with provenance metadata (`host` / server name) so the model and user always see which machine produced an output.
  - Ensure `PolicyGate` merges per-server `approve_tools` (normalized to `mcp_<server>_<tool>`) alongside global `policy.approve`.
- **Multi-host Herdr supervision (`src/herdr/watcher.ts`, `src/herdr/tools.ts`, `src/main.ts`)**:
  - Extend `herdr_watches` SQLite schema with a `machine` column (default `""` for local, validated against `herdr.allowed_machines`), keyed by `(machine, name)`.
  - Allow `herdr_watch` / `herdr_unwatch` tools to accept an optional `machine` parameter.
  - For remote machines with active watches, supervise over hub-initiated SSH (either `herdr --machine <label> events subscribe` stream or bounded-interval `herdr --machine <label> agent list` polling with exponential backoff when a remote host is asleep/unreachable, avoiding spammy error alerts).
  - Route Herdr watch alerts cleanly through the Phase 1 notification/escalation flow (Telegram first with `[machine]` header, escalating to Tell only for `blocked` or unacknowledged alerts instead of unconditionally double-notifying both channels on every transition).
- **Home-server pilot documentation**:
  - Add a complete synthetic example in `agent.example.yaml` and `docs/architecture.md` showing `mcp.servers.home_server` invoking remote `relay:mcp` over `ssh -o BatchMode=yes -o ConnectTimeout=8 -T -- home-server ...` with read tools Tier-1 allowed and mutating tools (`hum` restart, `noon` run, `bl` writes) in `approve_tools`.

### Cross-Repo Contract

- Pairs with `../watch` BL-30 (unified host relay stdio MCP server proxying allowlisted local `bl`, `noon`, and `hum` MCPs with stdout strictly reserved for JSON-RPC).

## Acceptance criteria

- [x] Stdio MCP clients in src/mcp/bridge.ts support lazy start and transparent reconnect after process exit/SSH drop without leaking child processes or deadlocking pending RPCs
  Evidence: bun test src/mcp/bridge.test.ts (5 pass, 0 fail): verified lazy stdio start, immediate pending RPC rejection on abrupt exit, transparent respawn on next callTool, and process reaping on close().
- [x] McpServerConfigSchema supports optional host provenance label and per-server approve_tools integrated into PolicyGate Tier-2 approval enforcement
  Evidence: bun test src/config.test.ts src/policy/gate.test.ts (14 pass, 0 fail): verified McpServerConfigSchema host provenance label, fail-closed approve_tools validation against allow_tools, provenance tagging in openMcpBridge, and PolicyGate Tier-2 gating of mcp_<server>_<tool>.
- [x] HerdrWatcher persists (machine, name) watches in SQLite, validates machine against herdr.allowed_machines, supervises remote machines with offline backoff, and includes machine identity in alert events
  Evidence: bun test src/herdr/herdr.test.ts (5 pass, 0 fail): verified herdr_watches SQLite migration to (machine, name), allowed_machines validation, remote SSH polling with exponential offline backoff, and machine identity in WatchAlertEvent.
- [x] Herdr watch alerts use Telegram + Phase 1 escalation policy instead of unconditional duplicate Telegram+Tell alerts on routine transitions
  Evidence: bun test src/herdr/herdr.test.ts (5 pass, 0 fail): verified createHerdrAlertHandler sends routine transitions to Telegram only (with [machine] header), arms Phase 1 durable escalation on blocked instead of duplicate Tell, and falls back to Tell when Telegram is unavailable.
- [x] Tests cover stdio MCP reconnect/teardown, per-server approve_tools PolicyGate gating, and multi-machine HerdrWatcher state/backoff; agent.example.yaml and docs/architecture.md document the home-server SSH MCP setup; task ci passes
  Evidence: task ci passed on commit 5b69dfd (betterleaks, biome, shellcheck, prettier, tsc --noEmit, check-public-files, and 188/188 bun tests across 35 files); agent.example.yaml and docs/architecture.md document the synthetic home-server SSH MCP setup.

## Definition of done

- [x] task ci passes on the final commit
  Evidence: task ci passed cleanly on final commit 5b69dfd (188 pass, 0 fail, 1391 expect() calls; biome, shellcheck, prettier, tsc --noEmit, betterleaks, check-public-files all green).
- [x] Every checked acceptance criterion has --evidence naming the verification command and its result
  Evidence: All 5 acceptance criteria checked with concrete verification commands and pass counts.
- [x] No test was deleted, skipped, or weakened
  Evidence: No existing tests were deleted, skipped, or weakened; suite grew from 184 to 188 passing tests (1348 to 1391 assertions).
- [x] User-visible behavior changes are reflected in README.md or docs/ in the same change
  Evidence: Updated agent.example.yaml and docs/architecture.md with synthetic home-server SSH stdio MCP gateway and multi-host Herdr supervision documentation.
