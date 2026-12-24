# Fleet Labels

Coding agents running in `herdr-core` carry terminal labels that bind each agent
to its backlog item, repository, branch, and role. The assistant sets them when
it starts an agent with `herdr_agent_start`, and any external launcher that
follows the same contract is recognised by `herdr_snapshot` and Herdr watch
alerts.

## Contract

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

## Behavior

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
