---
id: BL-3
title: Make watch ingest event-driven with per-host auth, SSH consumer leases, and durable escalation timers
status: done
type: feature
priority: high
labels: [watch, notifications, escalation, phase-1]
blocked_by: [BL-2]
rank: "2"
created: 2026-12-13T18:42:36Z
updated: 2026-12-16T20:34:14Z
---

### Problem

Today `POST /v1/watch/snapshot` (`src/watch/ingest.ts`) passively writes snapshots into `app.sqlite` without waking the assistant, uses one shared `WATCH_INGEST_TOKEN` across all hosts, and `scripts/watch-pull.ts` pulls remote snapshots without signaling an active consumer lease back to the remote host.

As a result, remote `../watch` clones continue sending Pushover notifications directly for routine traffic, creating split-brain noise instead of routing most signals through the interactive personal agent and escalating only urgent or unacknowledged items via Tell.

### Architecture & Topology Constraints

- All hosts share the same LAN (no Tailscale required now; keep HTTP/SSH transport clean so Tailscale can be added later).
- This hub host has SSH access to all machines. **Remote hosts must never know about each other**, and locked-down work hosts should not even need to hold hub URLs or hub tokens.
- Remote `../watch` instances must keep functioning standalone whenever `agent` is disabled, sleeping, or unreachable.

### Design & Implementation Guidance

- **Delta detection & proactive triage (`src/watch/store.ts`, `src/watch/ingest.ts`, `src/main.ts`)**:
  - Extend `WatchStore.ingest()` to return structured deltas comparing incoming `(host, item_key, priority)` against existing `watch_items` rows: `newItems`, `escalatedItems` (priority rank increased), and `newFollowups`. Re-ingesting the same snapshot must be strictly idempotent (zero duplicate wakes).
  - Add an optional `onDelta` hook to `startWatchIngestServer` (gated by `watch.proactive_triage` config, default `false` in shared `agent.yaml`, opt-in per host in `agent.local.yaml`, with configurable `watch.proactive_min_priority`, default `normal`).
  - When qualifying deltas arrive, submit a single coalesced turn per ingest batch to `service.submit("watch:<host>:<batchId>", prompt, "followUp")` wrapped in escaped untrusted `<watch_delta_event host="...">` tags (matching `src/inbox/store.ts` demarcation and `NO_REPLY` semantics). The agent can stay silent (`NO_REPLY`), message Telegram, propose/stage actions, or escalate via `tell_notify`.
- **Per-host bearer authentication (`src/watch/ingest.ts`, `src/config.ts`)**:
  - Support `WATCH_INGEST_TOKENS` (`host:token,...`) parsed with SHA-256 constant-time matching (mirroring `parseInboxTokens` in `src/inbox/server.ts`). When authenticated with a per-host token, enforce `parsed.data.host === credential.host` so one host can never spoof another.
  - Retain backward compatibility with single `WATCH_INGEST_TOKEN` for local `scripts/watch-pull.ts`.
- **SSH pull preference for scrubbed exports & remote consumer lease renewal (`scripts/watch-pull.ts`, `src/config.ts`)**:
  - Extend `watch.pull_sources[]` entries with optional `lease_ttl_seconds` (e.g. `900`, `0` disables), `passthrough_priority` (default `"emergency"`), and optional `bun_bin` (override for non-interactive SSH hosts with minimal `PATH`).
  - When pulling over SSH, prefer `.state/relay-inbox.json` and `.state/relay-followups.json` when present, falling back to `.state/inbox.json` and `.state/followups.json` on standard hosts (pairs with `../watch` BL-29 and BL-32).
  - After a successful ingest into local `agent`, when `lease_ttl_seconds > 0`, renew the remote host's consumer lease over SSH using the exact pinned contract: run `<bun> src/lease.ts renew --ttl <N>s --passthrough <prio> --consumer agent` inside the remote repo path (resolving `<bun>` from `bun_bin`, else `PATH`, `$HOME/.local/share/mise/shims/bun`, `$HOME/.bun/bin/bun`, `/opt/homebrew/bin/bun`). The remote `.state/consumer-lease.json` (`0600`) uses `{ version: 1, consumer, renewed_at, expires_at, passthrough_priority }`; the remote host learns zero hub URL, zero tokens, and zero peer info.
- **Durable unacknowledged escalation timers (Pi Durable — `src/channels/escalation.ts`, `src/service.ts`, `src/main.ts`, `src/channels/commands.ts`)**:
  - Add a durable escalation task mirroring `src/reminders.ts` (`defineDoc` + `defineTask` + `runtime.sleep`) configured under `channels.tell.escalation` (`enabled`, `high_delay_minutes`, `emergency_delay_minutes`).
  - When a proactive `high` or `emergency` Telegram alert is delivered, record an open escalation with a unique `pushover_tag` (`agent-<shortId>`) and sleep until its deadline.
  - Mark open escalations acknowledged when the user sends a Telegram message, resolves a linked approval, or runs `/ack [id|all]`.
  - If still unacknowledged when the timer fires, escalate via `TellNotifier.notify({ level: "high" | "critical", type: "warning" | "failure", pushover_tag })`. If acknowledged after a `critical` emergency alert was sent, call `TellNotifier.cancelPushoverTag(tag)` automatically.

### Cross-Repo Contract

- Pairs with `../watch` BL-29 (consumer lease CLI, optional LAN push, and fail-open Tell fallback).

## Acceptance criteria

- [x] WatchStore.ingest returns idempotent newItems, escalatedItems, and newFollowups without re-waking on repeated snapshot pulls
  Evidence: bun test src/watch/ingest.test.ts: passed (WatchStore.ingest delta idempotency test verifies newItems, escalatedItems, newFollowups, expired-item suppression, and zero re-wakes on repeat snapshots).
- [x] Watch ingest supports per-host WATCH_INGEST_TOKENS (binding authenticated host to payload.host via constant-time SHA-256 matching) while preserving single WATCH_INGEST_TOKEN compatibility
  Evidence: bun test src/watch/ingest.test.ts: passed (per-host WATCH_INGEST_TOKENS SHA-256 constant-time matching rejects cross-host spoofing with 403 host_mismatch while keeping WATCH_INGEST_TOKEN compatible).
- [x] Opt-in watch.proactive_triage submits qualifying deltas inside escaped untrusted tags, honors NO_REPLY, and delivers non-silent replies to Telegram
  Evidence: bun test src/watch/ingest.test.ts: passed (createProactiveWatchDeltaHandler wraps qualifying deltas in escaped <watch_delta_event> tags, honors NO_REPLY, and delivers non-silent replies to Telegram).
- [x] scripts/watch-pull.ts prefers .state/relay-inbox.json and .state/relay-followups.json (falling back to inbox.json/followups.json on standard hosts) and renews the remote lease over SSH via `bun src/lease.ts renew --ttl <N>s --passthrough <prio> --consumer agent` (handling minimal SSH PATH) when lease_ttl_seconds is configured
  Evidence: bun test src/watch/ingest.test.ts: passed (buildRemoteReadArgs prefers .state/relay-inbox.json and .state/relay-followups.json with fallback; buildLeaseRenewArgs generates minimal-SSH-PATH bun resolution and exact lease renew args).
- [x] Durable Pi escalation timers escalate unacknowledged high/emergency proactive Telegram alerts via Tell after configured delays, cancel on user reply/approval//ack, and call TellNotifier.cancelPushoverTag when an active critical alert is acknowledged
  Evidence: bun test src/channels/escalation.test.ts: passed (durable Pi escalation timers recover across restart, escalate via Tell, cancel on reply/approval//ack, and call TellNotifier.cancelPushoverTag for acknowledged critical alerts).
- [x] Tests cover delta idempotency, host-token spoofing rejection, proactive NO_REPLY vs Telegram delivery, SSH lease renewal args, and escalation fire/cancel recovery; task ci passes
  Evidence: task ci: passed on commit 0a9fe82 (betterleaks, biome, shellcheck, prettier, tsc, check-public-files, and 184/184 tests across 35 files).

## Definition of done

- [x] task ci passes on the final commit
  Evidence: task ci: passed cleanly with 0 warnings and 184/184 tests passing on final commit 0a9fe82.
- [x] Every checked acceptance criterion has --evidence naming the verification command and its result
  Evidence: All 6 acceptance criteria checked with --evidence citing exact verification commands and results.
- [x] No test was deleted, skipped, or weakened
  Evidence: git diff --stat confirms 0 tests deleted, skipped, or weakened; test count increased from 178 to 184.
- [x] User-visible behavior changes are reflected in README.md or docs/ in the same change
  Evidence: Updated README.md, docs/architecture.md, agent.yaml, agent.example.yaml, and .env.schema in commit 0a9fe82.
