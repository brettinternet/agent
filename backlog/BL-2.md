---
id: BL-2
title: Fix Tell level contract and add rich notification options and Pushover cancel
status: done
type: bug
priority: high
labels: [tell, notifications, phase-1]
rank: "1"
created: 2026-12-13T18:41:38Z
updated: 2026-12-16T20:34:14Z
---

### Problem

`src/channels/tell.ts` currently defines `TellLevel` as `"low" | "normal" | "high" | "urgent"`, but `tell notify --level` accepts `low | normal | high | critical` (passing `urgent` fails at runtime).

In addition, `TellNotifier` only passes `--level` and `--title`. To support Phase 1 agent-centralized notification escalation (routing routine noise through the agent and escalating urgent/unacknowledged alerts via Tell), `TellNotifier` needs full Tell CLI parity: `--type`, `--url`, `--pushover-tag`, `--json` receipt parsing, and `tell pushover cancel --tag <tag>`.

### Design & Implementation Guidance

- **Fix urgency level enum (`src/channels/tell.ts`, `src/config.ts`)**:
  - Change `TellLevel` and `channels.tell.default_level` schema to `"low" | "normal" | "high" | "critical"`.
  - Normalize legacy `"urgent"` input to `"critical"` in config parsing (or emit a clear deprecation note) so existing `agent.local.yaml` overrides do not break startup.
- **Rich Tell notification options (`src/channels/tell.ts`)**:
  - Extend `TellAlertOptions` and the `tell_notify` tool schema with optional:
    - `type`: `"info" | "success" | "warning" | "failure"` (passed via `--type`)
    - `url`: validated `http://` or `https://` URL, max 1024 chars (passed via `--url`)
    - `pushover_tag`: validated slug `/^[a-zA-Z0-9._-]{1,64}$/` (passed via `--pushover-tag`)
  - Invoke `tell --json notify ...` (argv-only, never shell-interpolated; stdin `-` for body), handle Tell exit codes `0` (accepted) and `5` (uncertain delivery), and return parsed `{ delivered, outcome?, route?, receipt?, reason? }`.
- **Pushover alert cancellation (`src/channels/tell.ts`)**:
  - Add `TellNotifier.cancelPushoverTag(tag: string)` running `["tell", "pushover", "cancel", "--tag", tag]` with strict tag validation and a bounded timeout.
  - Expose `tell_cancel_alert` (or internal helper wired for Phase 1 escalation cancellation in BL-3).
- **Update callers & docs**:
  - Review callers in `src/main.ts`, `src/service.ts`, `src/inbox/store.ts`, and `src/doctor.ts`.
  - Document recommended `tell` `notify.levels` escalation routing (`low`/`normal`/`high`/`critical`) in `README.md` and `docs/architecture.md` using synthetic placeholders only.

### Context

- Part of the distributed relay + centralized personal agent architecture (Phase 1 of 5).
- Tell itself (`../tell`) already supports `--level`, `notify.levels`, `--type`, `--url`, `--pushover-tag`, and `tell pushover cancel --tag`, so no changes are needed in `../tell`.

## Acceptance criteria

- [x] TellLevel in src/channels/tell.ts and src/config.ts uses low|normal|high|critical (matching tell notify --level) with safe handling for legacy urgent values
  Evidence: src/channels/tell.ts and src/config.ts define low|normal|high|critical with legacy urgent->critical normalization; verified by bun test src/channels/tell.test.ts (13 pass) and task ci (178 pass, 0 fail).
- [x] TellNotifier.notify and tell_notify support optional type, validated http(s) url, and validated pushover_tag, passing --json to tell and returning receipt metadata when present
  Evidence: TellNotifier.notify and tell_notify support optional type, validated http(s) url (<=1024 chars), and validated pushover_tag, invoke tell --json notify, handle exit 0 and 5, and return parsed outcome/route/receipt metadata; verified by bun test src/channels/tell.test.ts and task ci.
- [x] TellNotifier.cancelPushoverTag validates tag format and invokes tell pushover cancel --tag <tag> via argv-only execution with bounded timeout
  Evidence: TellNotifier.cancelPushoverTag and tell_cancel_alert validate pushover_tag and invoke tell pushover cancel --tag <tag> via argv-only execution with 10s timeout; verified by bun test src/channels/tell.test.ts and task ci.
- [x] Unit tests in src/channels/ verify argv construction, level mapping, URL/tag rejection on unsafe input, JSON receipt parsing, and Pushover cancel behavior
  Evidence: Added src/channels/tell.test.ts (13 tests, 92 assertions) covering argv construction, level mapping, unsafe URL/tag rejection, JSON receipt parsing, exit code 5 handling, Pushover cancel, and tool wiring; bun test src/channels/tell.test.ts passed.
- [x] README.md and docs/architecture.md document Tell notify.levels escalation routing without private details, and task ci passes
  Evidence: README.md and docs/architecture.md document Tell notify.levels escalation routing with synthetic placeholders only; task ci passed (betterleaks, biome, shellcheck, prettier, tsc, check-public-files, 178 tests).

## Definition of done

- [x] task ci passes on the final commit
  Evidence: task ci passed on commit dc8416f (betterleaks, biome, shellcheck, prettier, tsc --noEmit, check-public-files, 178/178 tests).
- [x] Every checked acceptance criterion has --evidence naming the verification command and its result
  Evidence: All 5 acceptance criteria checked with concrete verification commands and pass counts.
- [x] No test was deleted, skipped, or weakened
  Evidence: No existing tests were deleted, skipped, or weakened; added 13 new tests in src/channels/tell.test.ts (total 178 pass, 0 fail).
- [x] User-visible behavior changes are reflected in README.md or docs/ in the same change
  Evidence: Updated README.md, docs/architecture.md, and agent.yaml in commit dc8416f with Tell level contract, notify.levels routing, rich options, and tell_cancel_alert.
