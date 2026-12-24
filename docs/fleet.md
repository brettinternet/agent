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

`herdr.space` and `herdr.tab` stay reserved for the `workspace_label` and
`tab_label` parameters and cannot be set through `labels`.

### Behavior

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

| Mode        | Behavior                                                                                         |
| ----------- | ------------------------------------------------------------------------------------------------ |
| `desk`      | The operator manages agents. Brokers pass through; Herdr events wait for the attention queue.    |
| `away`      | Requests relay to the phone (Unharness approval and question cards, Telegram).                   |
| `autopilot` | Relays like `away`. Later items add rule-based approvals and keepalive on top of this mode only. |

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

| Command                 | Effect                                                                                    |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| `/away [duration]`      | Override to `away`, for example `/away 30m`. Without a duration it lasts until `/desk`.   |
| `/autopilot <duration>` | Override to `autopilot`, for example `/autopilot 2h`. Required, at most the maximum.      |
| `/desk`                 | Clear any override; the mode follows presence again.                                      |
| `/mode`                 | Show the mode, its source (`presence` or `override`), and the expiry. `/status` does too. |

Durations use hours and minutes: `30m`, `2h`, `1h30m`. `/autopilot` refuses a
missing duration or one above `supervision.autopilot_max_hours` (default `12`)
and leaves the mode unchanged.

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
| `waiting_on`                  | `operator_question`, `operator_approval`, `auth`, `supervisor`, or `null` |
| `orphaned`                    | `true` when the node names a parent that is no longer live                |

`waiting_on` is `operator_question` for an open Pi broker question,
`operator_approval` for an open Claude approval or pending `PolicyGate` approval
correlated by Herdr group key, `auth` for an `auth` blocker, and `supervisor`
when a blocked node's parent is live.

An unreachable host is returned as `unreachable` with its error; the other hosts
still return. Nodes on restricted-trust hosts expose only `id`, `name`, `kind`,
`status`, and `status_seconds`.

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
Each entry carries `id`, `host`, `name`, `class`, `status`, `age_seconds`,
`waiting_on`, `bl`, and `branch`.

### Desk notices

In `desk` mode a Herdr `blocked` or `completed` event sends nothing on its own:
`completed` is suppressed and `blocked` is held until the operator leaves the
desk, when it relays like any `away` event. When an entry enters the queue the
operator gets one low-urgency notice with a Focus-in-Herdr link and no model
call. The notice is withdrawn when the entry resolves or its terminal is
focused. An entry still in the queue is notified again at most every
`renudge_seconds` (default `3600`) and at most three times in total.

In `away` and `autopilot`, Herdr events relay exactly as before and no attention
notices are sent; the queue stays available through `fleet_status` and `/fleet`.
Notice state is stored in `app.sqlite`, so a restart never re-sends a notice
already delivered.
