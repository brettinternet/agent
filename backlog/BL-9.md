---
id: BL-9
title: Add channel-neutral Artifact Store for visuals, copy drafts, and large outputs
status: in-progress
priority: medium
labels: [storage, artifacts]
milestone: unharness-prep
created: 2026-12-14T21:51:08Z
updated: 2026-12-15T20:12:17Z
---

Create a bounded owner-only Artifact Store (`.state/artifacts/` + `artifacts` table in `app.sqlite` with ETag, MIME type, byte limits, and TTL pruning). Route generated charts/visuals (`src/channels/visuals.ts`), copyable outbound drafts, and oversized tool results (`>4 KiB`) through the Artifact Store so rich clients lazy-fetch artifacts and render 1-tap Copy Cards while Telegram continues sending media and inline previews cleanly.

## Acceptance criteria

- [ ] Artifact Store enforces owner-only permissions (`0600`/`0700`), canonical path containment (`O_NOFOLLOW`), byte-size caps, ETag hashing, and automatic retention cleanup
- [ ] Visuals, copyable drafts, and truncated large tool results create artifact records linked to session events while preserving existing Telegram delivery
- [ ] Tests cover path traversal rejection, size limits, ETag retrieval, and retention pruning

## Definition of done

- [ ] task ci passes on the final commit
- [ ] Every checked acceptance criterion has --evidence naming the verification command and its result
- [ ] No test was deleted, skipped, or weakened
- [ ] User-visible behavior changes are reflected in README.md or docs/ in the same change
