---
id: BL-1
title: Improve calendar creation and Telegram approval performance and ergonomics
status: done
type: feature
priority: high
rank: 0h
created: 2026-12-13T17:51:13Z
updated: 2026-12-16T20:34:14Z
---

Speed up and streamline Telegram tool approvals and Apple Calendar writes, especially when syncing multiple events from remote Watch calendars into a personal macOS calendar.

## Acceptance criteria

- [x] policy.allow_calendars config option auto-allows calendar_create for allowlisted calendars (case-insensitive) via PolicyGate while keeping other calendars Tier-2 gated
  Evidence: Added policy.allow_calendars to AgentConfigSchema, agent.yaml, agent.example.yaml, PolicyGate.evaluate, and system_info; verified via task ci (151 pass, including gate.test.ts and config.test.ts).
- [x] Telegram approval button taps immediately call answerCallbackQuery and editMessageText (clearing buttons with in-progress feedback) before awaiting execution, then update the card with the final outcome
  Evidence: Updated TelegramChannel.handleCallbackQuery to call answerCallbackQuery and editMessageText (clearing buttons with in-progress text) before awaiting onApprovalDecision, then updating with the final outcome; verified via task ci (telegram.test.ts).
- [x] calendar_create prefers EventKit (with Calendar.app fallback), supports batch creation via events[] alongside single-event parameters, and deduplicates against existing events (title + start + end) in the target calendar
  Evidence: Upgraded JXA_CALENDAR_CREATE to use EventKit EKEventStore/EKEvent with single commit and Calendar.app fallback, added events[] batch mode and title+start+end deduplication; verified via task ci (macos/tools.test.ts) and read-only osascript EventKit selector check.
- [x] Bulk approval is supported via /approve all, /deny all, and inline Approve All / Deny All controls when multiple approvals are pending; approved tool calls execute directly in host code (consuming the SHA-256 bound grant once and recording a passive conversation entry) without an extra LLM round-trip
  Evidence: Added resolveAllApprovals, /approve all & /deny all commands, inline Approve All / Deny All buttons when pendingCount>=2 with stale-card cleanup, and direct host tool execution consuming SHA-256 grants once and writing agent.approval_result passive entries; verified via task ci (service.test.ts, telegram.test.ts, commands.test.ts).
- [x] Tests cover allow_calendars, batch/dedup calendar_create, immediate Telegram callback ack, bulk approval, and direct host execution; README.md and config examples document the new options
  Evidence: Added unit/integration tests across config, policy, macos, telegram, commands, and service test suites and updated README.md, docs/architecture.md, agent.yaml, and agent.example.yaml; task ci passed (151 pass, 0 fail).

## Definition of done

- [x] task ci passes on the final commit
  Evidence: task ci passed on merged main commit 597819c (betterleaks, biome, shellcheck, prettier, tsc, check-public-files, 151/151 bun tests).
- [x] Every checked acceptance criterion has --evidence naming the verification command and its result
  Evidence: All 5 acceptance criteria checked with explicit verification commands and results.
- [x] No test was deleted, skipped, or weakened
  Evidence: All 151 tests (1066 assertions) pass; existing approval tests were strengthened for direct host execution with zero extra LLM calls and no tests were deleted, skipped, or weakened.
- [x] User-visible behavior changes are reflected in README.md or docs/ in the same change
  Evidence: Updated README.md, docs/architecture.md, agent.yaml, and agent.example.yaml in commit 597819c.

## Summary

Implemented policy.allow_calendars, immediate Telegram approval callback feedback with inline Approve All / Deny All controls and stale-card cleanup, EventKit-backed batch + deduplicated calendar_create, /approve all & /deny all commands, and direct host execution of approved standalone tools with passive transcript logging. Merged commit 597819c to main, verified task ci (151/151 pass), cleaned up worktree, and restarted com.local.agent.
