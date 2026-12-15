---
id: BL-7
title: Add channel-neutral Live Event Bus and durable session_events replay log
status: in-progress
priority: high
labels: [runtime, streaming]
milestone: unharness-prep
created: 2026-12-14T21:50:52Z
updated: 2026-12-15T01:56:21Z
---

Decouple `AgentService` from Telegram's turn-final text model by adding an in-process live event bus and durable `session_events` table in `.state/app.sqlite` with strictly increasing per-session `seq` IDs. Emit real-time structured events for runs (`run.started`/`finished`), streaming model text and thinking deltas, tool call lifecycles (`tool.started`/`completed`), background deep-worker subagents (`subagent.started`/`completed`), approvals, and unsolicited proactive/schedule turns, with bounded retention and snapshot fallback for truncated cursors.

## Acceptance criteria

- [ ] `app.sqlite` persists `session_events` with monotonic per-session `seq`, indexed replay queries (`seq > lastSeq`), and bounded retention cleanup
- [ ] `AgentService` emits live text, thinking, tool, deep-worker subagent, approval, and unsolicited schedule/Watch/Herdr events without breaking existing Telegram or CLI behavior
- [ ] Unit tests verify monotonic `seq` ordering, replay from cursor, truncated-cursor snapshot fallback, and crash safety across restarts

## Definition of done

- [ ] task ci passes on the final commit
- [ ] Every checked acceptance criterion has --evidence naming the verification command and its result
- [ ] No test was deleted, skipped, or weakened
- [ ] User-visible behavior changes are reflected in README.md or docs/ in the same change
