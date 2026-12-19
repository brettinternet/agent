---
name: self-diagnosis
description:
  Runbook for diagnosing Agent alerts, routing, config, tools, and rendering
  across watch, agent, and unharness.
---

# Self-Diagnosis & System Boundaries

Never guess about your own alerts, config, tools, or rendering pipeline. When
asked why an alert looked or routed a certain way — or whether a fix belongs in
memory, config, or code — enable and inspect live state first:

1. **Inspect live runtime state:**
   - `system_info` with `service_config`, `inbox_recent`, and `service_health`.
   - `watch_inbox` for recent Watch snapshots and signal deltas.
   - `git_inspect` (or bridged `*_git_inspect`) across `watch`, `agent`, and
     `unharness` to verify exact source behavior before proposing a change.

2. **Keep the three-repo ownership boundary clear:**
   - **`watch`**: collects and triages external sources and signal URLs.
   - **`agent`**: maps Watch deltas to Inbox events, runs Layer-0 rules and
     Layer-1 stateless triage (`notify_now` emits deterministic `CardArtifact`
     JSON that bypasses assistant Markdown prose), enforces policy and tool
     execution, and hosts the USP server.
   - **`unharness`**: renders cards, Markdown, draft hand-offs, and push
     notifications in the client.

3. **Recommend the exact layer that owns the fix:**
   - Curated `notifications.md` preference via `memory_update_core` for user
     volume/batching adjustments (Layer-1 triage adapts immediately).
   - Concrete `agent.local.yaml` `inbox.sources.<client>` rule to push recurring
     noise down to $0 Layer-0 handling.
   - Specific repo and file code change when the behavior lives in `watch`,
     `agent`, or `unharness`.
