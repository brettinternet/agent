---
id: BL-8
title: Add structured PolicyGate approval metadata and expectedHash verification
status: in-progress
priority: high
labels: [policy, security]
milestone: unharness-prep
created: 2026-12-14T21:51:00Z
updated: 2026-12-15T02:05:49Z
---

Upgrade `PolicyGate` (`src/policy/gate.ts`) and `ApprovalRecord` so pending approvals store structured presentation fields (`title`, `hostBadge`, `warnings[]` such as `CROSS-HOST WARNING` or `RESTRICTED`, and bounded structured `previewJson`) alongside `argsHash` (`SHA-256(toolName + canonicalArgs)`). Add optional `expectedHash` enforcement on approval resolution returning an explicit mismatch error (`action_hash_mismatch`) to prevent TOCTOU races, while keeping Telegram formatting unchanged.

## Acceptance criteria

- [x] `ApprovalRecord` persists and exposes structured `title`, `hostBadge`, `warnings`, and bounded `previewJson` populated for macOS, Herdr, schedule, and MCP tools
  Evidence: Commit da737ab persists title, host_badge, warnings_json, preview_json (with ALTER TABLE migration) and exposes title, hostBadge, warnings, bounded previewJson (<=1024 chars), and canonical actionHash (sha256:<hex>) for macOS, Herdr, schedule, and MCP tools; verified by mise exec bun -- bun test src/policy/gate.test.ts (15/15 pass) and task ci (203/203 pass).
- [ ] Resolving an approval with a mismatched `expectedHash` fails closed without consuming the approval; duplicate and expired resolutions remain atomic
- [ ] `src/policy/gate.test.ts` covers structured cross-host/restricted metadata, `expectedHash` match and mismatch paths, and Telegram backward compatibility

## Definition of done

- [ ] task ci passes on the final commit
- [ ] Every checked acceptance criterion has --evidence naming the verification command and its result
- [ ] No test was deleted, skipped, or weakened
- [ ] User-visible behavior changes are reflected in README.md or docs/ in the same change
