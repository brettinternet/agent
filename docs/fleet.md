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
| `desk`      | The operator manages agents. Brokers pass through to the local prompt and desk dwell applies.    |
| `away`      | Requests relay to the phone (Unharness approval and question cards, Telegram).                   |
| `autopilot` | Relays like `away`. Later items add rule-based approvals and keepalive on top of this mode only. |

### Effective mode

The effective mode is the unexpired operator override, otherwise desk presence:
`active` maps to `desk` and `away` to `away`. Presence alone never yields
`autopilot`.

The override is stored in `app.sqlite`, survives a restart, and falls back to
presence when it expires. A change from `desk` to `away` or `autopilot` promotes
deferred broker questions and desk-dwell events immediately, exactly as presence
going `away` does.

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
