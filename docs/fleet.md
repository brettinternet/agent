# Fleet

How the assistant identifies the coding agents it supervises and decides who is
in charge of them.

## Labels

Coding agents running in `herdr-core` carry terminal labels that bind each agent
to its backlog item, repository, branch, and role. The assistant sets them when
it starts an agent with `herdr_agent_start`, and any external launcher that
follows the same contract is recognised by `herdr_snapshot` and Herdr watch
alerts.

### Contract

| Key      | Value                                                 | Set by                                             |
| -------- | ----------------------------------------------------- | -------------------------------------------------- |
| `bl`     | Backlog item ID (for example `BL-106`)                | The launcher that assigns the item to the agent    |
| `repo`   | Repository name, never a path (for example `agent`)   | The launcher, from the checkout the agent works in |
| `branch` | Git branch the agent works on                         | The launcher, matching the worktree branch         |
| `role`   | One of `supervisor`, `worker`, `verifier`, `reviewer` | The launcher, from the agent's job in the fleet    |
| `run`    | Opaque run ID grouping agents started together        | The supervisor or launcher that starts the run     |

Every value must match `^[A-Za-z0-9._/-]{1,64}$`; `role` must also be one of the
listed roles. All keys are optional.

`herdr.space` and `herdr.tab` stay reserved for the required `workspace_label`
and `tab_label` parameters and cannot be set through `labels`.

### Behavior

- `herdr_open` and `herdr_agent_start` require non-empty `workspace_label`
  (`herdr.space`) and `tab_label` (`herdr.tab`), and start terminals with
  `keep: true`, so every pane opened by the agent appears visibly in `herdr-app`
  where the operator can find and close it (no hidden/headless panes). One-shot
  non-terminal host commands remain outside Herdr.
- `herdr_agent_start` accepts a `labels` object limited to the contract keys and
  rejects any other key, any `herdr.`-prefixed key, or any invalid value before
  a worktree or terminal is created. The labels are part of the Tier-2 approval
  hash and appear in the approval summary.
- `herdr_snapshot` accepts a `labels` filter with the same validation and
  returns only agents and panes whose labels contain every given pair, on the
  local machine or an allowlisted federated machine.
- Labels read from a terminal are untrusted. A contract key whose value fails
  validation is omitted from `herdr_snapshot` output and from Herdr watch alerts
  and their Inbox events. Other keys are passed through with bounded sizes.
- The host MCP bridge exposes the same tools and schemas, so validation and
  filtering behave identically through it.

Relabelling a running terminal is not supported.

## Supervision Modes

One effective supervision mode decides whether coding-agent requests stay at the
desk or reach the operator's phone. Every presence consumer reads it: Inbox desk
suppression and dwell, the Pi question broker, the Claude Code approval broker,
and the `presence` value passed to inbox skill scripts.

| Mode        | Behavior                                                                                                                                                          |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `desk`      | The operator manages agents. Brokers pass through; Herdr events wait for the attention queue.                                                                     |
| `away`      | Requests relay to the phone (Unharness approval and question cards, Telegram), except those an operator [grant](#grants) covers.                                  |
| `autopilot` | Resolves approvals matching `supervision.autopilot.rules` in host code, relays the rest like `away`, and keeps recorded runs alive (see [Keepalive](#keepalive)). |

### Effective mode

The effective mode is the unexpired operator override, otherwise desk presence:
`active` maps to `desk` and `away` to `away`. Presence alone never yields
`autopilot`.

The override is stored in `app.sqlite`, survives a restart, and falls back to
presence when it expires. A change from `desk` to `away` or `autopilot` promotes
deferred broker questions, desk-dwell events, and held Herdr events immediately,
exactly as presence going `away` does.

### Commands

All are handled in Unharness, Telegram, and the CLI chat without a model call.

| Command                   | Effect                                                                                    |
| ------------------------- | ----------------------------------------------------------------------------------------- |
| `/away [duration]`        | Override to `away`, for example `/away 30m`. Without a duration it lasts until `/desk`.   |
| `/autopilot <duration>`   | Override to `autopilot`, for example `/autopilot 2h`. Required, at most the maximum.      |
| `/autopilot log [n]`      | Print the last `n` (default 10) autopilot rule evaluations with redacted input.           |
| `/grant <id> [dur]`       | Approve a relayed approval and allow similar requests for a while; see [Grants](#grants). |
| `/grant revoke <id\|all>` | End one grant or every grant.                                                             |
| `/grants`                 | List active grants with scope, matcher, remaining time, and use count.                    |
| `/desk`                   | Clear any override; the mode follows presence again.                                      |
| `/mode`                   | Show the mode, its source (`presence` or `override`), and the expiry. `/status` does too. |
| `/brief`                  | Print the [return brief](#return-brief) for the period since the previous brief.          |

Durations use hours and minutes: `30m`, `2h`, `1h30m`. `/autopilot` refuses a
missing duration or one above `supervision.autopilot_max_hours` (default `12`)
and leaves the mode unchanged.

Rules, per-machine roots, the hourly auto-allow cap, and the audit trail are
described in [Autopilot Rules](agent-brokers.md#autopilot-rules).

### Grants

`/grant <approval-id> [duration]` approves a pending Claude Code or Codex
approval relayed by the broker and stores a grant that auto-allows the same
class of request from the same run or agent until it ends. The duration defaults
to `1h`; one above `supervision.autopilot.grant_max_hours` (default `8`) is
refused and nothing is approved. The relayed summary ends with
`/grant allows similar for 1h` whenever a grant is possible.

The daemon derives the grant from the request by fixed rules:

| Part    | Rule                                                                                                                               |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Scope   | The request's `run` label when present, otherwise its Herdr group key (`herdr:<machine>:<terminal>`), plus its source and machine. |
| Command | The tool name and the first argv token, plus the second when it does not start with `-`: `git status --short` grants `git status`. |
| File    | The tool name with `path_within: cwd`: every path must stay inside the later request's own `cwd`.                                  |

The request is approved once and no grant is stored when the command is not one
simple command (any shell control, expansion, redirection, or leading `VAR=`),
the tool has neither a command nor a file path, the request has no run label or
Herdr agent, its input contains a secret, it came from a restricted-trust
machine, or the mode is `desk`. The reply states the stored scope, matcher, and
expiry, or why no grant was stored.

Grants apply in `away` and `autopilot`, after the configured rules. A matching
deny rule still wins (it denies in `autopilot` and relays in `away`), and every
never-allow condition from [Autopilot Rules](agent-brokers.md#autopilot-rules)
still relays: restricted machine, `cwd` outside the machine's roots, sensitive
path, secret, and the hourly auto-allow cap. A grant ends at its expiry, on
`/grant revoke <id|all>`, or as soon as the mode returns to `desk`. A decision
made by a grant is audited as `grant:<id>` in `/autopilot log` and counted in
the grant's uses. Grants never cover the assistant's own Tier-2 tools.

Each change emits a durable `supervision.mode_changed` session event with
`from`, `to`, `source`, and `expires_at` (epoch ms, or `null`).
`GET /v1/presence` on the Inbox also reports `mode`, `mode_source`, and
`mode_expires_at`.

## Blocker recommendations

When a coding agent's terminal blocks on a prompt that no broker owns, the Inbox
card that reaches the operator carries a short recommendation under the heading
**Recommendation (advisory)**.

Recommendations are advisory. They are only displayed, never act on their own,
and never feed automatic decisions: autopilot rules, grants, and keepalive read
structured request fields only, never a recommendation.

### When it runs

- A Herdr `blocked` event of kind `question` or `permission` with no active Pi
  question or Claude Code approval broker request for the same terminal.
- An `error` Herdr watch alert.

Brokered requests keep their existing path and make no model call. `auth`
blockers stay notify-only. Recommendations need `inbox.triage.enabled`, use the
triage model and `inbox.triage.timeout_ms`, and spend one proactive wake from
the Inbox budget.

### Evidence

Inspection runs on the blocker's host and calls only read-only tools:

| Tool              | Input                                                |
| ----------------- | ---------------------------------------------------- |
| `herdr_read`      | The terminal's last 80 lines                         |
| `git_inspect`     | `status` and `diff` for the terminal's `cwd`         |
| `backlog_inspect` | `show` for the terminal's `bl` label, when it is set |

For in-process Herdr events these are the daemon's own tools. For events a host
MCP bridge forwards, they are that bridge's tools, found through the
`mcp_remote` server whose name or `host` matches the bridge's Inbox client name
(for example client `linux-herdr` and server `linux_herdr`); list `herdr_read`,
`git_inspect`, and `backlog_inspect` in its `allow_tools`. Repository tools run
only for terminals on the host's own Herdr, since they read that host's
filesystem. PolicyGate checks every call as a Tier-1 read-only tool, so
restricted-machine limits on `herdr_read` still apply.

The evidence goes to one isolated, tool-free model call with no session history.
Terminal text never enters the main session: the main session's record of the
alert names only the recommendation kind.

### Output

The model returns a fixed shape: `recommendation` (`approve`, `deny`, `answer`,
or `inspect`), a `reason` of at most 280 characters, and optional `keys` or
`text`. When the budget is spent, the model call fails, or the output does not
fit the shape, the plain card is delivered without delay.

For a blocked terminal with suggested keys or text, the card offers one action
that proposes the matching `herdr_unblock` call with the event's
`expected_status_ms` and `expected_turn`. That call still needs the operator's
Tier-2 approval bound to its action hash.

## Done handoff

A Herdr completion card (from `auto_watch_done` or the
`agent-review/away-finished` script) shows the terminal's `bl`, `repo`, and
`branch` labels when present, and offers the next steps as `send_message`
actions:

| Action    | Sends                                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------------------- |
| Diff      | A request for a read-only `git_inspect` summary of the terminal's `cwd`                                           |
| Review    | A `herdr_agent_start` proposal with `labels.role = "reviewer"` and `use_primary_checkout: true` in the same `cwd` |
| Follow up | A request to ask the operator what to tell the agent, then call `herdr_agent_prompt`                              |

Review and Follow up still need Tier-2 approval, and the host enforces its own
`allowed_roots`. Diff and Review need the terminal's `cwd`. No action is offered
for a terminal on a restricted-trust host. A member of an open run sends no
completion card of its own; the [run report](#run-report) carries these actions
instead.

## Fleet Status

`fleet_status` is a read-only tool that returns every coding agent as one tree
per host. `/fleet [host]` prints the same tree compactly without a model call.

Hosts are the in-process Herdr client (the local machine and each
`allowed_machines` entry) when the `herdr` extension is enabled, plus every MCP
server whose read-allowed `herdr_snapshot` is bridged. The tool is registered
whenever at least one host exists, including when the daemon's own `herdr`
extension is disabled. Optional `host` and `run` arguments limit the result to
one host or one run label.

Each node is keyed `host/terminal` and nests under its `parent` terminal:

| Field                         | Value                                                                     |
| ----------------------------- | ------------------------------------------------------------------------- |
| `role`                        | The `role` label, else `supervisor` with agent children, else `agent`     |
| `status`, `blocked_kind`      | Herdr status and, when blocked, its kind                                  |
| `status_seconds`              | Seconds in the current status, from `status_ms`                           |
| `turn`, `focused`             | Herdr turn counter and focus state                                        |
| `bl`, `repo`, `branch`, `run` | Fleet labels                                                              |
| `cwd`                         | The agent's working directory                                             |
| `waiting_on`                  | `operator_question`, `operator_approval`, `auth`, `supervisor`, or `null` |
| `orphaned`                    | `true` when the node names a parent that is no longer live                |

`waiting_on` is `operator_question` for an open Pi broker question,
`operator_approval` for an open Claude approval or pending `PolicyGate` approval
correlated by Herdr group key, `auth` for an `auth` blocker, and `supervisor`
when a blocked node's parent is live.

An unreachable host is returned as `unreachable` with its error; the other hosts
still return. Nodes on restricted-trust hosts expose only `id`, `name`, `kind`,
`status`, and `status_seconds`.

`fleet_status` also returns `runs`: the [run report](#run-report) facts for each
open run.

## Attention Queue

`fleet_status` also returns `attention`: the agents that need the operator,
ranked. `/fleet` prints it above the tree when it is not empty.

The daemon refreshes the queue on every Herdr Inbox event and every
`supervision.attention.refresh_seconds` (default `120`), so stalls and orphans
that produce no event are still found. A focused terminal is never in the queue.
Restricted-trust and unreachable hosts are not tracked.

| Class      | Enters the queue when                                                                                            | Threshold                          |
| ---------- | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------- |
| `auth`     | Blocked on an `auth` prompt longer than the threshold                                                            | `blocked_stale_seconds` (`600`)    |
| `error`    | In `error` status                                                                                                | Immediate                          |
| `orphaned` | Names a parent terminal that is no longer live                                                                   | Immediate                          |
| `blocked`  | Blocked longer than the threshold, including a child whose live supervisor has not resolved it                   | `blocked_stale_seconds` (`600`)    |
| `stalled`  | `working` with no turn advance for the threshold                                                                 | `stalled_seconds` (`1800`)         |
| `done`     | `done` for the threshold after working at least `herdr.auto_watch_done_min_working_seconds`, never focused since | `done_unreviewed_seconds` (`1800`) |

Entries rank `auth` and `error` first, then `orphaned`, `blocked`, `stalled`,
and `done`, oldest first within a class. `done` counts only work this daemon
observed, so a terminal already done when first seen is never queued as `done`.
Each entry carries `id`, `host`, `name`, `title`, `cwd`, `class`, `status`,
`age_seconds`, `waiting_on`, `bl`, and `branch`.

### Desk notices

In `desk` mode a Herdr `blocked` or `completed` event sends nothing on its own
(a run member's stop is covered by the [run report](#run-report)): `completed`
is suppressed and `blocked` is held until the operator leaves the desk, when it
relays like any `away` event. When an entry enters the queue the operator gets
one low-urgency notice with a Focus-in-Herdr link and no model call — except for
children overseen by a live non-`error` supervisor (via `parent` or a shared
`run` label with a live `role=supervisor` on the same host), which stay silent
unless blocked on `auth` or once their supervisor exits or errors. The notice is
withdrawn when the entry resolves, becomes supervised, or its terminal is
focused. An entry still in the queue is notified again at most every
`renudge_seconds` (default `3600`) and at most three times in total.

In `away` and `autopilot`, Herdr events relay exactly as before and only
[stuck notices](#stuck-notices) are sent; the queue stays available through
`fleet_status` and `/fleet`. Notice state is stored in `app.sqlite`, so a
restart never re-sends a notice already delivered.

## Return Brief

Coming back to `desk` after at least `supervision.brief_min_away_minutes`
(default `15`) in `away` or `autopilot` sends one low-urgency brief to the
operator channel and one desktop notice through `tell`. `/brief` returns it on
demand for the period since the previous brief (the last 24 hours when there is
none). The brief covers the time since the operator left or since the previous
brief, whichever is later.

| Section           | Contents                                                                                                                                                                                                         |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Header            | The period and the modes it covered                                                                                                                                                                              |
| Decided for you   | Autopilot allows and denies by rule, with counts and the most recent redacted example                                                                                                                            |
| Decided by you    | Relayed approvals and questions with their outcome: approved, denied, answered, expired, ...                                                                                                                     |
| Runs              | Runs that started, stopped, or closed in the period, with their `bl` items' status and criteria now                                                                                                              |
| Agents            | Agents whose state changed in the period (excluding entries already shown under Needs you), with their title or directory, backlog item (if any), and state now                                                  |
| Needs you         | Unsupervised (and `auth`) `fleet_status` attention entries with Focus-in-Herdr links when configured; delivering a brief counts as a notice for `renudge_seconds` so desk notices do not repeat them immediately |
| Keepalive actions | Keepalive actions in the period by action, when any                                                                                                                                                              |

The brief is composed from stored records and one fleet snapshot with no model
call. Inputs appear only as the redacted previews already in the autopilot
audit; no terminal text is added. Nothing is sent on return when the period held
no decisions, no keepalive actions, no run change, and no agent state change.
Mode changes are logged in `app.sqlite`, so a restart does not lose the time
away.

## Runs

A run is a root agent and its descendants sharing one `run` label: a supervisor
that spawns workers, or a single worker. The daemon keeps a durable record of
each run in `app.sqlite` so later supervision can account for the work the
operator asked for.

### Records

Every approved `herdr_agent_start` is a run. A call without `labels.run` gets a
generated one (`run-` and 8 hex digits) before approval is requested, so the ID
is in the hashed arguments, the approval summary, and the started terminal's
labels. When the call returns, the daemon stores the run, whether it ran on the
in-process Herdr client or through a host MCP bridge. A bridged run's host is
the MCP server name, matching `fleet_status`.

| Field                 | Value                                                        |
| --------------------- | ------------------------------------------------------------ |
| `id`                  | The `run` label                                              |
| `host`, `root`        | Fleet host and root terminal                                 |
| `kind`, `role`, `cwd` | Agent kind, `role` label, and working directory              |
| Launch arguments      | The full `herdr_agent_start` arguments, including the prompt |
| Start time            | When the call returned                                       |
| Keepalive budget      | `max_actions` and `expires_at`, or none                      |

A start whose run ID is already recorded, such as a worker joining its
supervisor's run, adds no record.

### Keepalive budget

`herdr_agent_start` accepts an optional `keepalive` such as
`{ "max_actions": 10, "hours": 2 }`. It requires `labels.run`, is part of the
hashed approval arguments, and appears in the approval summary as
`keepalive 10 actions/2h`. A budget above `supervision.keepalive.max_actions`
(default `20`) or `supervision.keepalive.max_hours` (default `12`) is refused
before any approval is requested. A run on a restricted-trust host is recorded
without a budget.

### Dispatch templates

`supervision.run_templates.<name>` fixes the harness-specific wording for one
kind of dispatch:

| Key                    | Value                                                         |
| ---------------------- | ------------------------------------------------------------- |
| `host`                 | `local`, an `allowed_machines` entry, or a bridged MCP server |
| `kind`                 | Optional `pi`, `claude`, or `codex`                           |
| `role`                 | `supervisor`, `worker`, `verifier`, or `reviewer`             |
| `prompt`               | Prompt text containing `{args}`                               |
| `use_primary_checkout` | Optional; start in the checkout instead of a new worktree     |

Template names match `^[a-z][a-z0-9-]{0,22}$`. Keep real templates in
`agent.local.yaml`, for example one that implements a single backlog item and
one that supervises several:

```yaml
supervision:
  run_templates:
    implement:
      host: local
      kind: pi
      role: worker
      prompt: "/skill:backlog-implement {args}"
    supervise:
      host: work-a
      kind: pi
      role: supervisor
      prompt: "/skill:backlog-supervise {args}"
      use_primary_checkout: true
```

`/dispatch <template> <cwd> [args]` proposes `herdr_agent_start` on the
template's host with `{args}` replaced by `args`, `labels.role` from the
template, a generated `labels.run` (`run-` and 8 hex digits), and an agent name
made of the template name and the run suffix. The call still needs Tier-2
approval, and the host enforces its own `allowed_roots` on `cwd`. An unknown
template, or a host without `herdr_agent_start`, is refused. The model may make
the same call directly for a free-form task.

### Adoption

`/run adopt <host/terminal> [duration]` records a run for an agent the operator
launched directly, for example `/run adopt local/t7 2h`. The terminal (address
or live agent name) must be a live agent on a reachable fleet host and not
already a run's root. The run reuses the agent's `run` label when it has one. An
adopted run has no launch arguments. With a duration of at most
`supervision.keepalive.max_hours`, it gets a budget of
`supervision.keepalive.max_actions` actions, except on restricted-trust hosts.

### Inspect and close

`/runs` lists each open run without a model call: the root's state (`gone` when
absent, `unknown` when its host is unreachable), descendant counts by status,
`bl` labels, and remaining budget. Descendants come from the `fleet_status`
tree: the root's subtree, agents labelled with the run ID, and any agent seen as
a descendant before.

A run closes when its root and every descendant are absent from a reachable
host, checked on every attention refresh and whenever `/runs` runs, or on
`/run close <id>`. Open runs survive restarts.

### Following a run

The watch `herdr_agent_start` registers for a terminal carrying a `run` label is
kept after `done` and `idle` and removed when the terminal exits, so `blocked`,
`error`, and exit events relay on every turn, not just the first; its `idle`
turns, like its `done`, are left to the run report.

On each attention refresh and each Herdr Inbox event, the daemon reads one fleet
snapshot and updates every open run; it adds no timer of its own. A run is
stopped once no member is `working` or `blocked` for
`supervision.runs.settle_seconds` (default `120`). It is running again as soon
as a member works, and can stop and report again.

```yaml
supervision:
  runs:
    settle_seconds: 120
    progress_minutes: 30
```

### Run report

A `completed` event for a member of an open run is not delivered on its own.
When the run stops, the operator gets one run report, built on the root's
completion card so it keeps the labels and the [done handoff](#done-handoff)
actions. It adds:

- the run's `/runs` line and its elapsed time;
- for each `bl` label in the run, the item's status and checked and total
  acceptance criteria, from `backlog_inspect` `show`;
- for each member `cwd`, the branch and whether it has uncommitted changes, from
  `git_inspect` `status`.

| Mode                | Report                                                   |
| ------------------- | -------------------------------------------------------- |
| `away`, `autopilot` | Normal urgency                                           |
| `desk`              | Low urgency; not sent while the root terminal is focused |

When the monitor closes a run whose last activity was never reported, it sends
the report then, without the handoff actions. `/run <id>` prints the same report
without a model call, and `fleet_status` returns it for each open run as `runs`.

The report is composed from the run record, the snapshot, and the two read-only
tools on the run's host, checked by PolicyGate as Tier-1, with no model call. It
carries only structured fields (status, counts, branch names) and is never an
input to an automatic decision. For a run on a restricted-trust host it holds
only the fields `fleet_status` exposes for that host: no inspection runs and no
handoff action is offered.

### Progress updates

In `away` and `autopilot`, each open run with a `working` member gets a
low-urgency progress update: the run's `/runs` line, its elapsed time, and each
`bl` item's status and checked and total criteria from `backlog_inspect` `show`.
An update is sent only when those facts (root state, member counts by status,
`bl` items, and their status and criteria) changed since the last one, and at
most every `supervision.runs.progress_minutes` (default `30`, counted from the
start for the first update; `0` turns updates off). Every update and the run
report use the notification tag `fleet:run:<id>`, so each replaces the previous
one. Nothing is sent in `desk`, and a run on a restricted-trust host gets no
update.

### Stuck notices

In `away` and `autopilot`, an [attention](#attention-queue) entry for a member
of an open run that is `stalled`, `orphaned`, or `blocked` waiting on its live
supervisor sends one normal-urgency notice naming the run, with a Focus-in-Herdr
link, when it enters the queue. It follows the [desk notice](#desk-notices)
rules: withdrawn when the entry resolves, repeated at most every
`renudge_seconds`, three times in total. In `autopilot`, a `stalled` member of a
run with an active keepalive budget gets no notice: [keepalive](#keepalive) acts
on it and escalates if it fails. Other classes reach the operator through Herdr
events, and agents outside a recorded run get none. Restricted-trust hosts are
not tracked, so their runs get no stuck notice.

Progress updates and stuck notices are composed from the run record, the fleet
snapshot, and `backlog_inspect` `show`, with no model call, and never feed an
automatic decision.

## Keepalive

In `autopilot`, the daemon keeps each open run with a keepalive budget moving
with three fixed actions, checked every `supervision.attention.refresh_seconds`.
Every action runs on the run's host the way the run was launched: the in-process
tool, or the host MCP bridge's.

| Action       | When                                                                                                | Call                                                                                         |
| ------------ | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `continue`   | An agent in the run is `stalled`, or `idle`, `done`, or `error` while it still has live descendants | `herdr_agent_prompt` with `supervision.keepalive.continue_prompt`                            |
| `relaunch`   | The root is gone while descendants are live                                                         | `herdr_agent_start` with the stored launch arguments and the same `run` label                |
| `stay_awake` | The run has a `working` agent and the host exposes `system_action`                                  | `system_action` `keep_awake` until the run expires (at most 480 minutes), renewed as it ends |

- The continue prompt is fixed configuration. It is never written by a model and
  never contains terminal text. A `stalled` agent is still `working`, so the
  call pins `expected_turn` to its stalled turn; `herdr_agent_prompt` refuses it
  once the turn advances.
- A relaunch counts only when `herdr_agent_start` reports `prompted: true`; the
  run then points at the new root. An adopted run has no launch arguments, so a
  gone root escalates instead.
- A host without `system_action` is skipped without error. A bridged host
  exposes it through the `system` group with `system.allow_actions`.

### Budget and limits

- Each action spends one unit of the run's budget and is audited in `app.sqlite`
  as `keepalive:<action>` with its target and outcome.
- One target gets at most one action per
  `supervision.keepalive.min_interval_seconds` (default `600`).
- When the last unit is spent, the run expires, or an action fails, the operator
  gets one high-urgency escalation naming the reason with the run's `/runs`
  line, and keepalive stops for that run. `/runs` shows
  `keepalive stopped (<reason>)`.
- Keepalive never acts in `desk` or `away`, and `/desk` stops it before the next
  action. It never targets a restricted-trust host, a focused terminal, a
  blocked agent (including `auth`), or an agent waiting on an operator question
  or approval, and it never answers a worker's question.

### Policy

The run record is the authorisation. A keepalive call whose tool, host, and
arguments are exactly those derived from the record passes `PolicyGate` without
a new approval. Any other `herdr_agent_prompt`, `herdr_agent_start`, or
`system_action` call, including one that differs in a single argument, still
needs Tier-2 approval, and hard denies still apply.

```yaml
supervision:
  keepalive:
    max_actions: 20
    max_hours: 12
    continue_prompt:
      "Continue the task you were working on. If a usage limit or quota paused
      you, retry now."
    min_interval_seconds: 600
```
