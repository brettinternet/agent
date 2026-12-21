---
name: agent-review
description:
  Inspect a finished coding agent's diff and CI checks read-only while the
  operator is away, notifying only when the work is reviewable or broken.
---

# Away Agent Review Routine

When a watched coding agent finishes while the operator is away, run
`agent-review/away-finished` to inspect the repository diff and CI status
read-only with zero model tokens:

- **Triggers:** Enable Phase 2 Herdr completion auto-watch
  (`extensions.herdr.auto_watch_done: true`,
  `auto_watch_done_min_working_seconds: 300`, `auto_watch_dwell_seconds: 60`)
  and configure an `inbox.sources.<client>` rule with
  `desk_suppress_kinds: [completed]` and a `match: { kind: completed }` rule
  with `run: agent-review/away-finished` (or invoke manually with
  `/run agent-review/away-finished {"repository":"...","github_repo":"owner/repo"}`).
- **Approval:** Approve the script's SHA-256 via `/approve <id>` on first run
  and whenever its bytes change.
- **Behavior:**
  - Inspects CI (`github_checks_list`, when `github_repo` is provided) and local
    diff (`git_inspect` with `action: "diff"` and `action: "status"`).
  - Returns `{ notify: true, urgency: "high", ... }` if any CI check failed.
  - Returns `{ notify: true, urgency: "normal", ... }` if there are reviewable
    changes and CI is passing (or no CI repo was specified).
  - Returns `{ notify: false }` when CI is still pending/in-progress or there
    are no reviewable changes and no failures.
