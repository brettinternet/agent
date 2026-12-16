---
id: BL-6
title: Enforce restricted trust profiles for sensitive (PHI) hosts in agent policy, Herdr, and watch pulls
status: done
type: feature
priority: medium
labels: [security, phi, policy, phase-4]
blocked_by: [BL-5]
rank: i
created: 2026-12-13T18:42:58Z
updated: 2026-12-16T20:34:14Z
---

### Problem

Primary PHI protection lives on the sensitive remote host itself (`../watch` BL-32, where local Claude Code is permitted to read PHI locally and emit de-identified summaries alongside deterministic scrubbing and per-channel egress rules).

However, `agent` still sends context to its configured cloud LLM provider, stores transcripts in `.state/session.sqlite`, indexes facts in `memory_items`, and relays replies over Telegram. Defense-in-depth requires host-level trust profiles in `agent` so a PHI-bearing host cannot accidentally have raw terminal panes read, raw unredacted `inbox.json` pulled over SSH, or unapproved writes enabled.

### Design & Implementation Guidance

- **Per-host trust profiles (`src/config.ts`)**:
  - Support `trust_profile: "standard" | "restricted"` (default `"standard"`) on `watch.pull_sources[]`, `mcp.servers.<name>`, and Herdr machine configs (or a clean `hosts.<name>.trust_profile` map referenced by host label).
- **Fail-closed enforcement for `restricted` hosts**:
  - **SSH Watch Pull (`scripts/watch-pull.ts`)**: for `restricted` hosts, **fail closed on both scrubbed artifacts** — require `.state/relay-inbox.json` and read only `.state/relay-followups.json` (treating a missing `.state/relay-followups.json` as empty rather than ever falling back to raw `.state/inbox.json` or raw `.state/followups.json`).
  - **Watch Store retention (`src/watch/store.ts`)**: allow shorter retention TTL (e.g. `restricted_retention_days`, default 1–3 days) or stripping `signals[].text` on ingest for `restricted` hosts as a second safety layer.
  - **Herdr (`src/herdr/client.ts`, `src/policy/gate.ts`)**: hard-deny `herdr_read` on `restricted` machines unless the target pane's `cwd` resolves inside an explicit per-machine `herdr.restricted_read_roots` allowlist (empty by default = hard deny).
  - **MCP & Memory (`src/policy/gate.ts`, `src/memory/tools.ts`)**: default-deny mutating MCP tools on `restricted` hosts unless explicitly listed in `approve_tools` (never auto-allow Tier-1 external writes on a `restricted` host), and warn/block saving `external_observed` memory snippets tagged from a `restricted` host unless `user_stated`.
- **Observability (`src/doctor.ts`, `src/system/tools.ts`)**:
  - Surface configured host trust profiles (using synthetic host labels only in docs/tests) in `task doctor` and `system_info`.

### Cross-Repo Contract

- Pairs with `../watch` BL-32 (fail-closed host egress policy, local Claude Code/Pi de-identification, deterministic PHI scrubbing, and `.state/relay-inbox.json` + `.state/relay-followups.json` exports).

## Acceptance criteria

- [x] Config supports trust_profile: standard | restricted per remote host across watch pulls, MCP servers, and Herdr machines
  Evidence: task ci (199/199 pass); src/config.test.ts verified trust_profile: standard|restricted across hosts, watch.pull_sources, mcp.servers, and herdr.machine_trust_profiles with strictest-wins resolution and fail-closed auto_allow_tools/path validation.
- [x] scripts/watch-pull.ts fails closed for restricted hosts by reading only .state/relay-inbox.json and .state/relay-followups.json and never falling back to raw .state/inbox.json or .state/followups.json
  Evidence: task ci (199/199 pass); src/watch/ingest.test.ts verified scripts/watch-pull.ts buildRemoteReadArgs reads only .state/relay-inbox.json (exit 66 if missing) and .state/relay-followups.json for restricted hosts with zero fallback to raw inbox.json/followups.json.
- [x] PolicyGate / Herdr hard-deny herdr_read on restricted machines unless the pane cwd is inside an explicitly configured non-sensitive allowlist, and disallow Tier-1 auto-allowed external writes on restricted hosts
  Evidence: task ci (199/199 pass); src/policy/gate.test.ts & src/herdr/herdr.test.ts verified PolicyGate + HerdrClient hard-deny herdr_read on restricted machines unless pane cwd/foreground_cwd resolves inside herdr.restricted_read_roots, and default-deny/Tier-2-only mutating MCP tools on restricted hosts.
- [x] WatchStore strips raw signal text previews (or applies short retention) for restricted hosts and blocks auto-persisting external_observed memories from restricted hosts
  Evidence: task ci (199/199 pass); src/watch/ingest.test.ts, src/policy/gate.test.ts & src/memory/store.test.ts verified WatchStore strips signals[].text and applies restricted_retention_days for restricted hosts, and PolicyGate + memory_save block external_observed memories from restricted hosts while allowing user_stated.
- [x] task doctor and system_info report host trust profiles; tests cover every restricted-host denial path; task ci passes
  Evidence: task ci (199/199 pass, betterleaks/biome/shellcheck/prettier/tsc/check-public-files clean); src/doctor.test.ts & src/system/tools.test.ts verified task doctor (hosts:trust) and system_info (service_config) report host trust profiles.

## Definition of done

- [x] task ci passes on the final commit
  Evidence: task ci passed on commit 4bdc265 (betterleaks 0 leaks, biome 96 files clean, shellcheck clean, prettier clean, tsc --noEmit clean, check-public-files clean, 199/199 bun tests pass).
- [x] Every checked acceptance criterion has --evidence naming the verification command and its result
  Evidence: All 5 acceptance criteria checked with --evidence naming task ci and specific passing test suites.
- [x] No test was deleted, skipped, or weakened
  Evidence: No existing tests were deleted, skipped, or weakened; suite grew from 193 to 199 passing tests (1514 expect() calls).
- [x] User-visible behavior changes are reflected in README.md or docs/ in the same change
  Evidence: Updated README.md, docs/architecture.md, agent.yaml, and agent.example.yaml with restricted trust profile configuration and behavior in commit 4bdc265.
