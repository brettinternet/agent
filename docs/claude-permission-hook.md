# Claude Code PermissionRequest Approval Broker Hook

When you are away from your desk, Claude Code `PermissionRequest` hooks can
route tool approval prompts through the agent's approval broker so you can
approve or deny them from Unharness. When you are active at your desk, the
broker returns `passthrough` (`{}`) immediately so Claude Code renders its
normal local TUI prompt without blocking.

## Security Model

- **Presence-gated:** Desk `active` returns `{}` immediately and never creates a
  `PolicyGate` approval. Desk `away` creates a content-bound `PolicyGate`
  approval (`claude_permission_request`).
- **Fail-closed:** Timeouts, aborted waits, expired requests, withdrawn
  requests, and transport errors return a `deny` decision.
- **Autopilot rules:** Only in the `autopilot` supervision mode, a request
  matching a host-configured rule in `supervision.autopilot.rules` returns
  `allow` or `deny` immediately, resolved by `rule:<id>`, without a `PolicyGate`
  approval or phone prompt. Anything else relays as in `away`. The rule inputs
  are `tool_name`, `tool_input` paths and `command`, `cwd`, `machine`, and trust
  profile; the defaults ship with no rules. See
  [Autopilot Rules](agent-brokers.md#autopilot-rules). With `?async=true` a
  rule- or grant-resolved request returns `status: "resolved"`, `rule_id`,
  `grant_id`, and `hook_output`.
- **Grants:** in `away` and `autopilot`, a request matching an operator grant
  from `/grant` (see [Grants](fleet.md#grants)) returns `allow`, resolved by
  `grant:<id>`.
- **Redacted & labeled:** Secret patterns and sensitive keys in `tool_input` are
  redacted before persistence or display. Requests from restricted hosts carry
  `RESTRICTED` warnings and `confidentiality: "restricted"` provenance.

## 1. Configure Claude Code

Add a `PermissionRequest` hook to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "PermissionRequest": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "/Users/example/.local/bin/claude-approval-hook.sh",
            "timeout": 310
          }
        ]
      }
    ]
  }
}
```

## 2. Reference Hook Script

Save the script below to `/Users/example/.local/bin/claude-approval-hook.sh` and
make it executable
(`chmod +x /Users/example/.local/bin/claude-approval-hook.sh`).

### Transport Modes

- **Local HTTP (`AGENT_BROKER_TRANSPORT=http`, default):** Posts the request
  directly to `POST /v1/broker/approvals/claude` on the local agent inbox server
  using bearer authentication.
- **Federated `herdr-core` doc transport (`AGENT_BROKER_TRANSPORT=herdr-doc`):**
  For remote machines (such as `work-a`) without direct HTTP access to the hub,
  writes the request document and polls `agent.broker.approval.<request_id>`
  until a terminal decision arrives or the timeout elapses.

```bash
#!/usr/bin/env bash
set -euo pipefail

# Transport: "http" (local hub) or "herdr-doc" (federated herdr-core machine)
TRANSPORT="${AGENT_BROKER_TRANSPORT:-http}"
BROKER_URL="${AGENT_BROKER_URL:-http://127.0.0.1:8788/v1/broker/approvals/claude}"
BROKER_TOKEN="${AGENT_INBOX_TOKEN:-}"
MACHINE="${HERDR_MACHINE:-$(hostname -s)}"
PANE_ID="${HERDR_PANE_ID:-}"
RUN_LABEL="${HERDR_RUN:-}"
AGENT_NAME="${HERDR_AGENT:-claude}"
EXPIRES_IN="${AGENT_BROKER_EXPIRES_SECONDS:-240}"

deny_fail_closed() {
  local msg="$1"
  jq -cn --arg message "$msg" '{
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: {
        behavior: "deny",
        message: $message
      }
    }
  }'
  exit 0
}

RAW_INPUT="$(cat)"
TOOL_NAME="$(printf '%s' "$RAW_INPUT" | jq -r '.tool_name // empty')"
if [[ -z "$TOOL_NAME" ]]; then
  deny_fail_closed "Invalid PermissionRequest payload: missing tool_name (fail-closed)"
fi

REQUEST_ID="cpr_$(openssl rand -hex 8)"
PAYLOAD="$(printf '%s' "$RAW_INPUT" | jq -c \
  --arg request_id "$REQUEST_ID" \
  --arg machine "$MACHINE" \
  --arg agent "$AGENT_NAME" \
  --arg pane_id "$PANE_ID" \
  --arg run "$RUN_LABEL" \
  --argjson expires_in "$EXPIRES_IN" '
  {
    request_id: $request_id,
    tool_name: .tool_name,
    tool_input: (.tool_input // {}),
    cwd: (.cwd // null),
    machine: $machine,
    agent: $agent,
    expires_in_seconds: $expires_in
  }
  + (if $pane_id != "" then { pane_id: $pane_id } else {} end)
  + (if $run != "" then { run: $run } else {} end)
  | with_entries(select(.value != null))
')"

if [[ "$TRANSPORT" == "http" ]]; then
  if [[ -z "$BROKER_TOKEN" ]]; then
    deny_fail_closed "AGENT_INBOX_TOKEN is not set (fail-closed)"
  fi

  RESPONSE="$(curl -fsS --max-time "$((EXPIRES_IN + 5))" \
    -X POST "$BROKER_URL" \
    -H "Authorization: Bearer ${BROKER_TOKEN}" \
    -H "Content-Type: application/json" \
    -d "$PAYLOAD")" || deny_fail_closed "Approval broker unreachable (fail-closed)"

  # Passthrough returns {} so Claude Code renders its local desk prompt.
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
      STATUS="$(printf '%s' "$DOC" | jq -r '.status // empty')"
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

  deny_fail_closed "Federated approval request timed out (fail-closed)"
fi

deny_fail_closed "Unsupported AGENT_BROKER_TRANSPORT: ${TRANSPORT} (fail-closed)"
```

## 3. Environment Variables

| Variable                       | Default                                            | Description                                              |
| ------------------------------ | -------------------------------------------------- | -------------------------------------------------------- |
| `AGENT_BROKER_TRANSPORT`       | `http`                                             | `http` for local hub, `herdr-doc` for federated machines |
| `AGENT_BROKER_URL`             | `http://127.0.0.1:8788/v1/broker/approvals/claude` | Local broker HTTP endpoint                               |
| `AGENT_INBOX_TOKEN`            | _(required for `http`)_                            | Scoped bearer token for the agent inbox server           |
| `AGENT_BROKER_EXPIRES_SECONDS` | `240`                                              | Approval TTL in seconds (`15`–`900`, HTTP wait <= `240`) |
| `HERDR_MACHINE`                | `hostname -s`                                      | Machine identifier (e.g. `work-a`)                       |
| `HERDR_PANE_ID`                | _(optional)_                                       | Herdr terminal coordinate (e.g. `work-a/t7`)             |
| `HERDR_RUN`                    | _(optional)_                                       | The agent's Herdr `run` label; scopes `/grant` to it     |
