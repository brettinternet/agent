---
id: BL-5
title: Add host-scoped action approval cards, progressive delegation tiers, and cross-tenant guardrails
status: done
type: feature
priority: medium
labels: [policy, actions, security, phase-3]
blocked_by: [BL-4]
rank: hh
created: 2026-12-13T18:42:51Z
updated: 2026-12-16T20:34:14Z
---

### Problem

Once remote host relays expose item-scoped external actions (Slack replies/reactions/mark-read, GitHub PR comments/draft reviews, Linear/Jira issue comments, and staged drafts via `../watch` BL-31), the personal agent will mediate writes across multiple employers, personal accounts, and the home server from one shared conversation.

Without rich host-tagged approvals, explicit delegation tiers, and cross-tenant guardrails, an indirect prompt injection in Company A's messages could attempt to steer a reply or data exfiltration into Company B's workspace, or make Telegram approval cards too ambiguous to review safely at a glance.

### Design & Implementation Guidance

- **Host-aware approval cards (`src/policy/gate.ts`, `src/channels/telegram.ts`)**:
  - Enhance `summarizeCall()` in `src/policy/gate.ts` for MCP action tools so every Tier-2 approval card prominently displays:
    - Target host/tenant badge (`[host: work-a]`, `[host: home-server]`)
    - Action & target using the pinned relay MCP keys (`item_key`, `draft_id`, optional `target` selector, `emoji` for reactions) with defensive fallback (`id` / `body` / `message`)
    - Bounded preview of the exact `text` (message/comment body) bound to `SHA-256(toolName + canonicalJson(args))`
  - Ensure all MCP write calls still bind to exact canonical arguments and consume the approval atomically once.
- **Progressive delegation ladder (`src/config.ts`, `src/policy/gate.ts`, `agent.example.yaml`)**:
  - Document and support clean per-host delegation presets / overrides on MCP server configs (Rung 0 Observe: read-only; Rung 1 Prepare: read + `draft_stage`; Rung 2 Approve-to-Act: Tier-2 gated `draft_send` / `slack_reply_item` / `*_comment_item`; Rung 3 Bounded Auto: Tier-1 narrow reversible actions like `slack_mark_read`, `followup_dismiss`, `followup_snooze`, `slack_react_item`, or allowlisted home-server remediations).
  - Fail closed: any MCP tool matching write-verb patterns (or not explicitly classified read-only) that is enabled on a remote server should default to Tier-2 approval unless explicitly opted into auto-allow.
- **Cross-host / cross-tenant firewall (`src/policy/gate.ts`, `src/memory/store.ts`, `src/service.ts`)**:
  - Add optional `tenant` (host/context tag) metadata to `memory_items` (nullable column, backward-compatible migration) so external-observed facts from `work-a` are tagged separately from `work-b` and `personal`.
  - Add explicit runtime safety instructions forbidding cross-posting content between different hosts/tenants unless explicitly instructed by the operator.
  - When a proactive watch-delta turn for host `X` invokes a mutating MCP tool targeting host `Y !== X`, force Tier-2 approval (even if the tool would otherwise be Tier-1 allowed) and prepend a `CROSS-HOST WARNING (source: X -> target: Y)` banner to the approval summary.

### Cross-Repo Contract

- Pairs with `../watch` BL-31 (item-scoped Slack/GitHub/Linear/Jira action & draft tools in the host relay MCP, target-confined to `.state/replies.json`).

## Acceptance criteria

- [x] PolicyGate approval summaries for host MCP action tools prominently display [host: <tenant>], target/item/draft identifier, and bounded body preview while preserving SHA-256 canonical argument binding
  Evidence: bun test src/policy/gate.test.ts (10/10 pass) & task ci (193/193 pass): verified [host: <tenant>], item/draft/target/emoji identifiers, bounded body preview, and SHA-256 canonical argument tamper rejection
- [x] Per-host MCP delegation configuration supports Rungs 0-3 cleanly and fails closed so newly enabled remote write tools require Tier-2 approval unless explicitly auto-allowed
  Evidence: bun test src/config.test.ts src/policy/gate.test.ts & task ci (193/193 pass): verified delegation rungs 0-3 (observe/prepare/approve/bounded_auto), auto_allow_tools validation, and fail-closed Tier-2 gating on write/unclassified remote MCP tools
- [x] Cross-host mutation guard forces Tier-2 approval with an explicit CROSS-HOST WARNING banner whenever a turn triggered by watch/inbox events from host X attempts a write on host Y
  Evidence: bun test src/policy/gate.test.ts src/tests/service.test.ts & task ci (193/193 pass): verified CROSS-HOST WARNING (source: work-a -> target: work-b) Tier-2 escalation for watch-delta and inbox turns across hosts
- [x] MemoryStore supports optional tenant provenance metadata (with backward-compatible SQLite migration) and runtime safety instructions enforce cross-company isolation
  Evidence: bun test src/memory/store.test.ts src/tests/service.test.ts & task ci (193/193 pass): verified nullable tenant column, backward-compatible SQLite ALTER TABLE migration, tenant search isolation, and RUNTIME_SAFETY_INSTRUCTIONS cross-company isolation
- [x] Tests cover approval formatting, canonical-arg tamper rejection, cross-host escalation guard, and tenant memory tagging; docs updated; task ci passes
  Evidence: task ci on commit 375fb36 passed (betterleaks, biome, shellcheck, prettier, tsc --noEmit, check:public, bun test 193/193 pass, 1459 expect() calls); updated agent.example.yaml, docs/architecture.md, and README.md

## Definition of done

- [x] task ci passes on the final commit
  Evidence: task ci passed on final commit 375fb36 (betterleaks, biome, shellcheck, prettier, typecheck, check:public, 193/193 tests)
- [x] Every checked acceptance criterion has --evidence naming the verification command and its result
  Evidence: All 5 acceptance criteria checked with exact verification commands and pass counts
- [x] No test was deleted, skipped, or weakened
  Evidence: Zero tests deleted, skipped, or weakened; test count increased from 188 to 193
- [x] User-visible behavior changes are reflected in README.md or docs/ in the same change
  Evidence: Updated README.md, docs/architecture.md, and agent.example.yaml in commit 375fb36
