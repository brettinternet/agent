# Agent Brokers

This document describes the public contract for brokering remote Pi
`ask-user-question` prompts through the agent daemon over the authenticated
Inbox HTTP API and federated `herdr-core` documents.

## Overview

When a coding agent running inside Pi needs structured user input
(single-select, multi-select, or free-text answers to 1 to 4 questions), it can
submit a broker request to the local agent daemon instead of blocking silently
in a background terminal:

1. **Desk-aware deferral:** If desk presence is `active` and the effective
   `desk_dwell_seconds` is greater than `0`, the broker stores the request as
   `deferred` until `due_at = now + desk_dwell_seconds * 1000`. If the user
   answers locally at the desk, the Pi client cancels the request before mobile
   surfacing ever occurs.
2. **Immediate promotion on away:** When desk presence is `away`, effective
   dwell is `0`, the dwell timer elapses, or desk presence transitions from
   `active` to `away`, the broker surfaces the request through `QuestionStore`
   and emits a durable `question.requested` event on `SessionEventBus`.
3. **One grouped question:** A request with two or more questions surfaces as a
   single question carrying `questions[]`. It has one ID, expiry, and first
   answer, and one reply answers every member; a partial reply is rejected.
   Dismissal, cancellation, and expiry apply to the whole set. A request already
   part-way through one-at-a-time prompts surfaces its remaining questions.
4. **Fail-closed expiry and cancellation:** Overdue requests expire fail-closed
   (`status: "expired"`) and never auto-answer. Cancelling a request (by
   `request_id` or correlated `herdr_group_key`) withdraws any open
   `QuestionStore` prompt and emits `question.resolved` (`status: "withdrawn"`).
5. **Secret redaction:** All question headers, prompts, option labels,
   descriptions, and previews are redacted via `redactInboxText` before SQLite
   persistence or mobile rendering.

## Request Schema

```json
{
  "request_id": "piq_example_01",
  "session_id": "main",
  "machine": "work-a",
  "agent": "pi-dev",
  "pane_id": "work-a/t7",
  "expires_in_seconds": 900,
  "desk_dwell_seconds": 60,
  "questions": [
    {
      "header": "Rollout",
      "question": "Which deployment strategy should we use?",
      "options": [
        {
          "label": "Canary",
          "description": "Shift 10% of traffic first",
          "preview": "replicas: 1 -> 10"
        },
        {
          "label": "Blue/Green",
          "description": "Swap traffic atomically"
        }
      ],
      "multiSelect": false,
      "allowText": true
    }
  ]
}
```

### Field Constraints

| Field                | Type    | Constraints / Defaults                                                        |
| -------------------- | ------- | ----------------------------------------------------------------------------- |
| `request_id`         | string  | Optional, 1..64 chars matching `/^[A-Za-z0-9._:-]+$/`                         |
| `session_id`         | string  | Optional, 1..64 chars (defaults to `"main"`)                                  |
| `machine`            | string  | Optional, 1..64 chars matching `/^[a-zA-Z0-9._-]+$/`                          |
| `agent`              | string  | Optional, 1..64 chars matching `/^[a-zA-Z0-9._-]+$/`                          |
| `pane_id`            | string  | Optional, `w<id>:p<id>` or `[machine/]t<id>`                                  |
| `questions`          | array   | Required, 1..4 question items                                                 |
| `expires_in_seconds` | integer | Optional, 60..3600 (default `900`)                                            |
| `desk_dwell_seconds` | integer | Optional, 0..3600 (defaults to broker `defaultDeskDwellSeconds`, `60`)        |
| `approval`           | object  | Optional structured command approval; see [Autopilot Rules](#autopilot-rules) |

Each item in `questions`:

- `header`: string, 1..48 chars.
- `question`: string, 1..1200 chars.
- `options`: array of 0..6 items (`label`: 1..120 chars, optional `description`:
  max 400 chars, optional `preview`: max 1500 chars). At least 1 option is
  required when `allowText` is `false`.
- `multiSelect`: boolean (default `false`). When `true`, clients can select
  several options; `selectedOptions` in the answer lists each one.
- `allowText`: boolean (default `true`). Text typed with a selection is returned
  as `customText`. A typed reply without a selection may name options by 1-based
  number or label.

`multiSelect` and option `description` reach clients as question fields.
`preview` has no field and is appended to the prompt.

### Herdr Correlation

When `pane_id` or `agent` is supplied, the broker derives `herdr_group_key` via
`computeHerdrGroupKey` (`herdr:<machine>:<pane_id|agent>`, defaulting `machine`
to `local`). Resolving or closing that Herdr pane cancels all `deferred` and
`open` broker requests for that group key.

## Autopilot Rules

In the `autopilot` supervision mode (see `docs/fleet.md`), host code resolves
structured approval requests from both brokers against
`supervision.autopilot.rules` before relaying them. Outside `autopilot` every
request takes the normal relay path, and rules have no effect, except that
operator grants from `/grant` also apply in `away` (see
[Grants](fleet.md#grants)).

### The `approval` object

A Pi broker request with exactly one question may carry a top-level `approval`
describing the command the question asks about:

```json
{
  "questions": [
    {
      "header": "Command guard",
      "question": "Run `bun test src/herdr`?",
      "options": [{ "label": "Allow once" }, { "label": "Block" }]
    }
  ],
  "approval": {
    "kind": "command",
    "command": "bun test src/herdr",
    "cwd": "/Users/example/dev/watch",
    "rule_id": "guard.unknown-command",
    "allow_option": "Allow once",
    "deny_option": "Block"
  }
}
```

| Field          | Constraints                                                                  |
| -------------- | ---------------------------------------------------------------------------- |
| `kind`         | `"command"`                                                                  |
| `command`      | 1..4000 chars; longer requests are rejected                                  |
| `cwd`          | 1..512 chars, the command's working directory                                |
| `rule_id`      | Optional, the command guard's rule; informational only                       |
| `allow_option` | Label of the option to answer with when a rule allows; must exist            |
| `deny_option`  | Label of the option to answer with when a rule denies; must exist and differ |

A single-question request whose option fields name no option of that question is
rejected with `400`. A request without `approval`, or with more than one
question, is always relayed. When a rule resolves the request, it is stored as
`answered` with the chosen option and `resolvedBy: "rule:<id>"`, and it is never
surfaced to the operator. Pi requests evaluate as `source: pi` and `tool: bash`.

Claude Code `PermissionRequest` payloads are already structured: the tool name,
`tool_input`, `cwd`, and `machine` feed the evaluator directly (see
`docs/claude-permission-hook.md`).

### Rule schema

```yaml
supervision:
  autopilot:
    rules:
      - {
          id: tests,
          effect: allow,
          tool: Bash,
          command_prefix: [bun test, task test],
        }
      - {
          id: edits,
          effect: allow,
          tool: Edit,
          path_within: cwd,
          machines: [work-a],
        }
      - { id: no-push, effect: deny, command_prefix: [git push] }
    roots:
      work-a: [/Users/example/dev]
    max_auto_allows_per_agent_per_hour: 30
```

| Field            | Meaning                                                                         |
| ---------------- | ------------------------------------------------------------------------------- |
| `id`             | Unique rule ID, `[A-Za-z0-9._-]{1,64}`                                          |
| `effect`         | `allow` or `deny`                                                               |
| `source`         | Optional `claude`, `pi`, or `codex`                                             |
| `tool`           | Optional tool name, compared case-insensitively                                 |
| `command_prefix` | Optional list of argv prefixes, each written space-separated (`bun test`)       |
| `path_within`    | Optional `cwd`: every path in the tool input must stay inside the request `cwd` |
| `machines`       | Optional list of machine labels                                                 |
| `repos`          | Optional list of names, matched against the segments of the request `cwd`       |

Every field a rule sets must match. A matching deny rule wins, then a matching
allow rule, else the request is relayed (`ask`). The defaults ship with no rules
and no roots. `task doctor` warns about an allow rule that constrains none of
`tool`, `command_prefix`, or `path_within`.

- **Commands:** an allow prefix matches only one simple command whose argv
  starts with the prefix. A command containing `;`, `&`, `|`, `<`, `>`, `$`,
  backticks, parentheses, braces, glob or tilde characters (`*`, `?`, `[`, `~`),
  a backslash, a newline, unbalanced quotes, or a leading environment assignment
  never matches an allow rule. Deny prefixes match the start of any command
  segment.
- **Paths:** the evaluator reads `file_path`, `path`, and `notebook_path` from
  the tool input. `path_within: cwd` needs at least one path, and every path
  must normalise lexically inside `cwd`. Symlinks are not resolved because the
  daemon may not share the agent's filesystem.

Whatever the rules or grants say, these always evaluate to `ask` instead of
`allow`: `desk`, `away` without a matching grant, a restricted-trust machine or
client, a missing `cwd` or one outside `supervision.autopilot.roots.<machine>`
(a machine with no roots never auto-allows), a `cwd`, path, unquoted command
argument, or value after an `=` in an argument (`--env-file=.env.local`) on the
sensitive-path list, a tool input in which redaction found a secret, and an
agent that already received `max_auto_allows_per_agent_per_hour` automatic
allows in the last hour.

Every evaluation is stored in `autopilot_audit` (30 days) with the time, mode,
source, machine, agent, terminal, tool, redacted input preview, effect, rule or
grant ID, and reason. `/autopilot log [n]` prints the most recent rows without a
model call.

## Terminal Result Contract

When a request reaches a terminal state, both HTTP polling/long-polling and
federated `herdr-core` document delivery use the same JSON envelope:

### Answered

```json
{
  "status": "answered",
  "requestId": "piq_example_01",
  "cancelled": false,
  "resolvedAt": 1700000120000,
  "answers": [
    {
      "index": 0,
      "header": "Rollout",
      "question": "Which deployment strategy should we use?",
      "selectedOptions": ["Canary"],
      "customText": null,
      "rawText": "Canary",
      "resolvedBy": "user:mobile",
      "answeredAt": 1700000120000
    }
  ]
}
```

### Cancelled

```json
{
  "status": "cancelled",
  "requestId": "piq_example_01",
  "cancelled": true,
  "reason": "answered_at_desk",
  "resolvedAt": 1700000030000
}
```

### Expired

```json
{
  "status": "expired",
  "requestId": "piq_example_01",
  "cancelled": true,
  "resolvedAt": 1700000900000
}
```

### Non-Terminal Poll / Long-Poll Timeout

Long-poll callers (`waitForResult`) never receive a synthetic answer on timeout
or abort; they receive the current non-terminal status:

```json
{
  "status": "pending",
  "requestId": "piq_example_01",
  "currentIndex": 0,
  "totalQuestions": 2,
  "activeQuestionId": "q_0123456789ab",
  "dueAt": null,
  "expiresAt": 1700000900000
}
```

(`status` is `"deferred"` while waiting for the desk-dwell timer.)

## Transports

### Inbox HTTP Transport

Remote Pi clients authenticate with their scoped Inbox bearer token against the
agent's Inbox HTTP listener (for example `http://127.0.0.1:8788` locally or over
a private tailnet host such as `https://agent.example.com`):

- **Submit:** `POST /v1/broker/questions` with the request schema body.
  Duplicate submissions with the same `request_id` from the same authenticated
  client are idempotent; cross-client collisions return `409 Conflict`.
- **Long-poll / Status:** `GET /v1/broker/questions/:requestId?wait_ms=25000`
  returns the terminal result immediately if resolved, or waits up to `wait_ms`
  (capped at `55000`) before returning
  `{ "status": "pending" | "deferred", ... }`.
- **Cancel:** `DELETE /v1/broker/questions/:requestId` (optional `?reason=...`
  or JSON `{ "reason": "..." }`) cancels the request and withdraws any active
  mobile prompt.

### Federated `herdr-core` Document Transport

For Pi sessions running on federated `herdr-core` machines where direct HTTP
access to the hub is unavailable (no inbound ports required), the Pi extension
and hub communicate over the existing `herdr-core` federated document bus:

- **Request document (written by remote Pi):**
  `agent.broker.question.req.<requestId>` containing the same request JSON
  schema (or `{ "action": "cancel", "reason": "answered_at_desk" }` / `null` to
  cancel when answered locally at the desk).
- **Result document (written by hub):** `agent.broker.question.<requestId>`
  containing the terminal result envelope (`answered`, `cancelled`, or
  `expired`).

Write failures are isolated and never fail local SQLite state transitions or
HTTP waiters. Pi extensions subscribe to `agent.broker.question.<requestId>` on
their local `herdr-core` instance (`machine: "work-a"`) and unblock as soon as
the terminal result lands.
