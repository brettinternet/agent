# Codex PermissionRequest Approval Broker Hook

When you are away from your desk, a Codex CLI `PermissionRequest` hook routes
Codex approval prompts through the agent's approval broker so you can approve or
deny them from Unharness. When you are active at your desk, the broker returns
`passthrough` (`{}`) immediately and Codex shows its own approval prompt.

This uses the same broker as the [Claude Code hook](claude-permission-hook.md):
Codex requests carry `source: "codex"` and create `codex_permission_request`
approvals.

Everything below was read from Codex CLI **0.180.0** (`codex --version` →
`codex-cli 0.180.0`): the hook schemas embedded in the binary and the matching
`rust-v0.180.0` source (`codex-rs/hooks/src/events/permission_request.rs`).
Recheck it when you upgrade Codex.

## Security Model

- **Presence-gated:** Desk `active` returns `{}` immediately and never creates a
  `PolicyGate` approval. Desk `away` creates a content-bound `PolicyGate`
  approval (`codex_permission_request`).
- **Fail-closed:** Timeouts, aborted waits, expired requests, withdrawn
  requests, and transport errors return a `deny` decision with a message. The
  broker never auto-allows.
- **No reserved fields:** Responses only set `decision.behavior` and
  `decision.message`. Codex fails closed if a hook sets `interrupt: true`,
  `updatedInput`, or `updatedPermissions`, and the broker never sends them.
- **Redacted & labeled:** Secret patterns and sensitive keys in `tool_input` are
  redacted before persistence or display. Requests from restricted hosts carry
  `RESTRICTED` warnings and `confidentiality: "restricted"` provenance.

## Desk Fall-Through (confirmed)

Codex 0.180.0 runs `PermissionRequest` hooks before its own approval UI. A hook
that exits `0` with empty stdout or with an output that has no
`hookSpecificOutput.decision` (such as `{}`) makes no decision, and Codex
continues to its normal approval prompt. So the broker's `{}` at the desk leaves
Codex's prompt in place, as it does for Claude Code.

The same fall-through applies when a hook **fails** (non-zero exit, timeout,
invalid JSON) unless the hook sets `"onFailure": "block"`, which turns a failure
into a deny. The reference config sets it, and the script prints a deny on every
error path, so a broken broker never silently leaves the prompt unanswered while
you are away. If several `PermissionRequest` hooks match, any deny wins.

## Hook Input (Codex 0.180.0)

Codex writes one JSON object to the hook's stdin:

| Field             | Type           | Notes                                                                    |
| ----------------- | -------------- | ------------------------------------------------------------------------ |
| `hook_event_name` | string         | Always `PermissionRequest`                                               |
| `session_id`      | string         | Codex thread id (not forwarded to the broker)                            |
| `turn_id`         | string         | Active Codex turn id                                                     |
| `transcript_path` | string \| null | Rollout transcript path                                                  |
| `cwd`             | string         | Working directory of the approval action                                 |
| `model`           | string         | Model slug                                                               |
| `permission_mode` | string         | `default`, `acceptEdits`, `plan`, `dontAsk`, or `bypassPermissions`      |
| `tool_name`       | string         | `Bash`, `apply_patch`, `write_stdin`, `request_permissions`, or MCP tool |
| `tool_input`      | any JSON       | `Bash`: `command`, optional `description`, `sandbox_permissions`         |
| `agent_id`        | string         | Optional; set for sub-agents                                             |
| `agent_type`      | string         | Optional; set for sub-agents                                             |

`apply_patch` sends `{ "command": "<patch>" }` and also matches the `Write` and
`Edit` matchers. MCP tools send their call arguments.

## Hook Output

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PermissionRequest",
    "decision": {
      "behavior": "deny",
      "message": "Denied by operator via Unharness"
    }
  }
}
```

Approval returns `"decision": { "behavior": "allow" }`. The desk pass-through
returns `{}`.

## 1. Install the Hook

Add a `PermissionRequest` hook to `~/.codex/hooks.json` (or
`$CODEX_HOME/hooks.json`). Hooks are enabled by default in 0.180.0
(`codex features list` shows `hooks stable true`).

```json
{
  "hooks": {
    "PermissionRequest": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "/Users/example/.local/bin/codex-approval-hook.sh",
            "timeout": 310,
            "onFailure": "block",
            "statusMessage": "Waiting for approval from Unharness"
          }
        ]
      }
    ]
  }
}
```

`timeout` is in seconds and must exceed the broker wait so the script, not
Codex, reports a timeout.

## 2. Trust the Hook

Codex does not run a new or changed hook until you trust it. Start `codex`, open
`/hooks`, select the `PermissionRequest` hook marked
`New hook - review required`, and trust it. Editing the hook entry later marks
it `Modified since last trusted - review required` until you trust it again.

## 3. Reference Hook Script

Save the script below to `/Users/example/.local/bin/codex-approval-hook.sh` and
make it executable
(`chmod +x /Users/example/.local/bin/codex-approval-hook.sh`). Codex passes its
own environment to the hook, so export the variables below in the shell that
starts `codex`.

### Transport Modes

- **Local HTTP (`AGENT_BROKER_TRANSPORT=http`, default):** Posts the request
  directly to `POST /v1/broker/approvals/codex` on the local agent inbox server
  using bearer authentication.
- **Federated `herdr-core` doc transport (`AGENT_BROKER_TRANSPORT=herdr-doc`):**
  For remote machines (such as `work-a`) without direct HTTP access to the hub,
  writes `agent.broker.approval.req.<request_id>` with `source: "codex"` and
  polls `agent.broker.approval.<request_id>` until a terminal decision arrives
  or the timeout elapses.

```bash
#!/usr/bin/env bash
set -euo pipefail

# Transport: "http" (local hub) or "herdr-doc" (federated herdr-core machine)
TRANSPORT="${AGENT_BROKER_TRANSPORT:-http}"
BROKER_URL="${AGENT_BROKER_URL:-http://127.0.0.1:8788/v1/broker/approvals/codex}"
BROKER_TOKEN="${AGENT_INBOX_TOKEN:-}"
MACHINE="${HERDR_MACHINE:-$(hostname -s)}"
PANE_ID="${HERDR_PANE_ID:-}"
RUN_LABEL="${HERDR_RUN:-}"
AGENT_NAME="${HERDR_AGENT:-codex}"
EXPIRES_IN="${AGENT_BROKER_EXPIRES_SECONDS:-240}"

# Every error path denies with exit 0: a failing hook would otherwise fall
# through to Codex's own prompt while nobody is at the desk.
deny_fail_closed() {
  local msg="$1"
  jq -cn --arg message "$msg" '{
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: { behavior: "deny", message: $message }
    }
  }'
  exit 0
}

RAW_INPUT="$(cat)"
TOOL_NAME="$(printf '%s' "$RAW_INPUT" | jq -r '.tool_name // empty' 2>/dev/null || true)"
if [[ -z "$TOOL_NAME" ]]; then
  deny_fail_closed "Invalid PermissionRequest payload: missing tool_name (fail-closed)"
fi

REQUEST_ID="xpr_$(openssl rand -hex 8)"
PAYLOAD="$(printf '%s' "$RAW_INPUT" | jq -c \
  --arg request_id "$REQUEST_ID" \
  --arg machine "$MACHINE" \
  --arg agent "$AGENT_NAME" \
  --arg pane_id "$PANE_ID" \
  --arg run "$RUN_LABEL" \
  --argjson expires_in "$EXPIRES_IN" '
  {
    source: "codex",
    request_id: $request_id,
    tool_name: .tool_name,
    tool_input: (if (.tool_input | type) == "object" then .tool_input
                 elif .tool_input == null then {}
                 else { input: .tool_input } end),
    cwd: (.cwd // null),
    machine: $machine,
    agent: $agent,
    expires_in_seconds: $expires_in
  }
  + (if $pane_id != "" then { pane_id: $pane_id } else {} end)
  + (if $run != "" then { run: $run } else {} end)
  | with_entries(select(.value != null))
')" || deny_fail_closed "Failed to build approval request (fail-closed)"

if [[ "$TRANSPORT" == "http" ]]; then
  if [[ -z "$BROKER_TOKEN" ]]; then
    deny_fail_closed "AGENT_INBOX_TOKEN is not set (fail-closed)"
  fi

  RESPONSE="$(curl -fsS --max-time "$((EXPIRES_IN + 5))" \
    -X POST "$BROKER_URL" \
    -H "Authorization: Bearer ${BROKER_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "$PAYLOAD")" || deny_fail_closed "Approval broker unreachable (fail-closed)"

  # Passthrough returns {} so Codex shows its own desk prompt.
  printf '%s' "$RESPONSE" | jq -ce 'type == "object"' >/dev/null \
    || deny_fail_closed "Malformed broker response (fail-closed)"
  printf '%s\n' "$RESPONSE"
  exit 0
fi

if [[ "$TRANSPORT" == "herdr-doc" ]]; then
  REQ_KEY="agent.broker.approval.req.${REQUEST_ID}"
  RESP_KEY="agent.broker.approval.${REQUEST_ID}"
  HERDR_BIN="${HERDR_BIN:-hc}"

  "$HERDR_BIN" doc set "$REQ_KEY" "$PAYLOAD" >/dev/null \
    || deny_fail_closed "Failed to publish federated approval request (fail-closed)"

  DEADLINE="$(( $(date +%s) + EXPIRES_IN ))"
  while [[ "$(date +%s)" -lt "$DEADLINE" ]]; do
    DOC="$("$HERDR_BIN" doc get "$RESP_KEY" 2>/dev/null || true)"
    if [[ -n "$DOC" ]]; then
      STATUS="$(printf '%s' "$DOC" | jq -r '.status // empty' 2>/dev/null || true)"
      if [[ "$STATUS" == "passthrough" ]]; then
        printf '{}\n'
        exit 0
      fi
      if [[ "$STATUS" == "approved" || "$STATUS" == "denied" || "$STATUS" == "expired" || "$STATUS" == "cancelled" ]]; then
        printf '%s' "$DOC" | jq -c '.hook_output // {
          hookSpecificOutput: {
            hookEventName: "PermissionRequest",
            decision: { behavior: "deny", message: "Malformed broker response (fail-closed)" }
          }
        }'
        exit 0
      fi
    fi
    sleep 1
  done

  "$HERDR_BIN" doc set "$REQ_KEY" '{"action":"cancel","reason":"hook_timeout"}' >/dev/null || true
  deny_fail_closed "Federated approval request timed out (fail-closed)"
fi

deny_fail_closed "Unsupported AGENT_BROKER_TRANSPORT: ${TRANSPORT} (fail-closed)"
```

## 4. Environment Variables

| Variable                       | Default                                           | Description                                              |
| ------------------------------ | ------------------------------------------------- | -------------------------------------------------------- |
| `AGENT_BROKER_TRANSPORT`       | `http`                                            | `http` for local hub, `herdr-doc` for federated machines |
| `AGENT_BROKER_URL`             | `http://127.0.0.1:8788/v1/broker/approvals/codex` | Local broker HTTP endpoint                               |
| `AGENT_INBOX_TOKEN`            | _(required for `http`)_                           | Scoped bearer token for the agent inbox server           |
| `AGENT_BROKER_EXPIRES_SECONDS` | `240`                                             | Approval TTL in seconds (`15`–`900`, HTTP wait <= `240`) |
| `HERDR_MACHINE`                | `hostname -s`                                     | Machine identifier (e.g. `work-a`)                       |
| `HERDR_PANE_ID`                | _(optional)_                                      | Herdr terminal coordinate (e.g. `work-a/t7`)             |
| `HERDR_RUN`                    | _(optional)_                                      | The agent's Herdr `run` label; scopes `/grant` to it     |

## Broker API

`POST /v1/broker/approvals/codex` takes the same body as the Claude endpoint.
The path sets the source, so the Claude endpoint always creates
`claude_permission_request` approvals and the Codex endpoint always creates
`codex_permission_request` approvals. `GET` and `DELETE`
`/v1/broker/approvals/codex/<request_id>` read, wait on, or withdraw a Codex
request; a Codex request is not visible through the Claude path.
