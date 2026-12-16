---
id: BL-7
title: Add channel-neutral Live Event Bus and durable session_events replay log
status: done
priority: high
labels: [runtime, streaming]
milestone: unharness-prep
rank: "4"
created: 2026-12-14T21:50:52Z
updated: 2026-12-16T20:34:14Z
---

Decouple `AgentService` from Telegram's turn-final text model by adding an in-process live event bus and durable `session_events` table in `.state/app.sqlite` with strictly increasing per-session `seq` IDs. Emit real-time structured events for runs (`run.started`/`finished`), streaming model text and thinking deltas, tool call lifecycles (`tool.started`/`completed`), background deep-worker subagents (`subagent.started`/`completed`), approvals, and unsolicited proactive/schedule turns, with bounded retention and snapshot fallback for truncated cursors.

## Acceptance criteria

- [x] `app.sqlite` persists `session_events` with monotonic per-session `seq`, indexed replay queries (`seq > lastSeq`), and bounded retention cleanup
  Evidence: SessionEventBus (src/events/bus.ts) creates session_event_meta and session_events in .state/app.sqlite with PRIMARY KEY (session_id, seq), indexed replay (seq > lastSeq), and count/age bounded retention; verified via `bun test src/events/bus.test.ts` (EXPLAIN QUERY PLAN confirms index scan) and `task ci` (204 pass, 0 fail).
- [x] `AgentService` emits live text, thinking, tool, deep-worker subagent, approval, and unsolicited schedule/Watch/Herdr events without breaking existing Telegram or CLI behavior
  Evidence: AgentService (src/service.ts) + PiEventBridge (src/events/pi-bridge.ts) emit live text.delta, thinking.delta, tool.started/completed, subagent.started/completed, approval.requested/resolved, and unsolicited schedule/Watch/Herdr events while keeping Telegram and CLI callbacks intact; verified via `bun test src/events/bus.test.ts` and `task ci` (204 pass, 0 fail).
- [x] Unit tests verify monotonic `seq` ordering, replay from cursor, truncated-cursor snapshot fallback, and crash safety across restarts
  Evidence: src/events/bus.test.ts verifies monotonic per-session seq ordering, indexed cursor replay + history pagination, count/age retention with truncated/cold/epoch_mismatch/cursor_ahead snapshot fallback, and WAL SQLite + AgentService restart crash safety; verified via `bun test src/events/bus.test.ts` (5 pass, 96 expect calls) and `task ci` (204 pass, 0 fail).

## Definition of done

- [ ] task ci passes on the final commit
- [ ] Every checked acceptance criterion has --evidence naming the verification command and its result
- [ ] No test was deleted, skipped, or weakened
- [ ] User-visible behavior changes are reflected in README.md or docs/ in the same change
