# Agent Brokers

This document describes the public contract for brokering remote Pi
`ask-user-question` prompts through the agent daemon over the authenticated
Inbox HTTP API and federated `herdr-core` documents.

## Overview

When a coding agent running inside Pi needs structured user input
(single-select, multi-select, or free-text answers across 1 to 4 sequential
questions), it can submit a broker request to the local agent daemon instead of
blocking silently in a background terminal:

1. **Desk-aware deferral:** If desk presence is `active` and the effective
   `desk_dwell_seconds` is greater than `0`, the broker stores the request as
   `deferred` until `due_at = now + desk_dwell_seconds * 1000`. If the user
   answers locally at the desk, the Pi client cancels the request before mobile
   surfacing ever occurs.
2. **Immediate promotion on away:** When desk presence is `away`, effective
   dwell is `0`, the dwell timer elapses, or desk presence transitions from
   `active` to `away`, the broker surfaces question `#0` through `QuestionStore`
   and emits a durable `question.requested` event on `SessionEventBus`.
3. **Sequential multi-question stepping:** Answering an active question records
   the structured selection/text and automatically surfaces the next question
   until all questions are answered.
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

| Field                | Type    | Constraints / Defaults                                                 |
| -------------------- | ------- | ---------------------------------------------------------------------- |
| `request_id`         | string  | Optional, 1..64 chars matching `/^[A-Za-z0-9._:-]+$/`                  |
| `session_id`         | string  | Optional, 1..64 chars (defaults to `"main"`)                           |
| `machine`            | string  | Optional, 1..64 chars matching `/^[a-zA-Z0-9._-]+$/`                   |
| `agent`              | string  | Optional, 1..64 chars matching `/^[a-zA-Z0-9._-]+$/`                   |
| `pane_id`            | string  | Optional, `w<id>:p<id>` or `[machine/]t<id>`                           |
| `questions`          | array   | Required, 1..4 question items                                          |
| `expires_in_seconds` | integer | Optional, 60..3600 (default `900`)                                     |
| `desk_dwell_seconds` | integer | Optional, 0..3600 (defaults to broker `defaultDeskDwellSeconds`, `60`) |

Each item in `questions`:

- `header`: string, 1..48 chars.
- `question`: string, 1..1200 chars.
- `options`: array of 0..6 items (`label`: 1..120 chars, optional `description`:
  max 400 chars, optional `preview`: max 1500 chars). At least 1 option is
  required when `allowText` is `false`.
- `multiSelect`: boolean (default `false`). When `true`, users can reply with
  comma-separated 1-based indices, option labels, or custom text.
- `allowText`: boolean (default `true`).

### Herdr Correlation

When `pane_id` or `agent` is supplied, the broker derives `herdr_group_key` via
`computeHerdrGroupKey` (`herdr:<machine>:<pane_id|agent>`, defaulting `machine`
to `local`). Resolving or closing that Herdr pane cancels all `deferred` and
`open` broker requests for that group key.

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
