import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { type AutopilotConfig, AutopilotConfigSchema } from "../config.ts";
import { SessionEventBus } from "../events/bus.ts";
import { DeskPresenceTracker, SupervisionController } from "../inbox/presence.ts";
import { parseInboxTokens, startInboxServer } from "../inbox/server.ts";
import { InboxStore } from "../inbox/store.ts";
import { type ApprovalRecord, PolicyGate } from "../policy/gate.ts";
import {
  CLAUDE_PERMISSION_TOOL_NAME,
  ClaudeApprovalBroker,
  ClaudePermissionRequestSchema,
  CODEX_PERMISSION_TOOL_NAME,
  formatPermissionHookOutput,
} from "./approval-broker.ts";
import { AutopilotApprovals, listAutopilotAudit } from "./approval-rules.ts";

function createTestHarness(
  options: {
    now?: () => number;
    restrictedHosts?: ReadonlySet<string>;
    resolveTrustProfile?: (host: string) => "standard" | "restricted";
    writeDoc?: (key: string, value: unknown, machine?: string) => Promise<void>;
    emitApprovalRequested?: boolean;
    autopilot?: AutopilotConfig;
  } = {},
) {
  const db = new Database(":memory:");
  const now = options.now ?? (() => 1_700_000_000_000);
  const policy = new PolicyGate(db, { approve: [], deny: [] }, { ttlMs: 15 * 60_000 });
  const events = new SessionEventBus(db, { now });
  const presence = new DeskPresenceTracker({ now, autoScheduleTimers: false });
  const supervision = new SupervisionController({
    db,
    presence,
    events,
    now,
    autoScheduleTimers: false,
  });
  const autopilot = options.autopilot
    ? new AutopilotApprovals({
        db,
        config: options.autopilot,
        supervision,
        events,
        resolveTrustProfile: options.resolveTrustProfile,
        now,
      })
    : undefined;
  const broker = new ClaudeApprovalBroker({
    db,
    policy,
    presence: supervision,
    events,
    restrictedHosts: options.restrictedHosts,
    resolveTrustProfile: options.resolveTrustProfile,
    writeDoc: options.writeDoc,
    now,
    emitApprovalRequested: options.emitApprovalRequested,
    autopilot,
  });
  return { db, policy, events, presence, supervision, broker, autopilot };
}

const CODEX_RESERVED_DECISION_FIELDS = ["interrupt", "updatedInput", "updatedPermissions"];

/** Asserts a Codex hook output is a deny with a message and none of Codex's fail-closed reserved fields. */
function expectCodexDeny(output: unknown): void {
  const json = JSON.stringify(output);
  for (const field of CODEX_RESERVED_DECISION_FIELDS) {
    expect(json).not.toContain(`"${field}"`);
  }
  const decision = (
    output as {
      hookSpecificOutput?: { hookEventName?: string; decision?: Record<string, unknown> };
    }
  ).hookSpecificOutput;
  expect(decision?.hookEventName).toBe("PermissionRequest");
  expect(decision?.decision?.behavior).toBe("deny");
  expect(typeof decision?.decision?.message).toBe("string");
  expect(String(decision?.decision?.message).length).toBeGreaterThan(0);
}

describe("ClaudePermissionRequestSchema", () => {
  test("applies defaults and validates well-formed requests", () => {
    const parsed = ClaudePermissionRequestSchema.parse({
      tool_name: "Bash",
    });
    expect(parsed.tool_name).toBe("Bash");
    expect(parsed.tool_input).toEqual({});
    expect(parsed.expires_in_seconds).toBe(300);
  });

  test("rejects invalid request_id and out-of-range expires_in_seconds", () => {
    expect(() =>
      ClaudePermissionRequestSchema.parse({
        request_id: "bad id with spaces",
        tool_name: "Bash",
      }),
    ).toThrow();
    expect(() =>
      ClaudePermissionRequestSchema.parse({
        tool_name: "Bash",
        expires_in_seconds: 5,
      }),
    ).toThrow();
    expect(() =>
      ClaudePermissionRequestSchema.parse({
        tool_name: "Bash",
        expires_in_seconds: 1200,
      }),
    ).toThrow();
  });
});

describe("ClaudeApprovalBroker", () => {
  test("returns passthrough immediately when operator is active without creating any approval", async () => {
    const { db, policy, presence, broker } = createTestHarness();
    try {
      presence.report("desk-host", { state: "active", ttl_seconds: 180 });
      const notified: ApprovalRecord[] = [];
      policy.addApprovalListener((approval) => {
        notified.push(approval);
      });

      const res = await broker.submit("desk-host", {
        request_id: "req-active-1",
        tool_name: "Bash",
        tool_input: { command: "git status" },
      });

      expect(res).toEqual({
        status: "passthrough",
        requestId: "req-active-1",
        decision: null,
        reason: "operator_active",
      });
      expect(policy.listPending(1_700_000_000_000)).toHaveLength(0);
      expect(notified).toHaveLength(0);
      expect(broker.get("req-active-1")).toBeNull();
      if (res.status === "passthrough") {
        expect(formatPermissionHookOutput(res)).toEqual({});
      }
    } finally {
      presence.stop();
      db.close();
    }
  });

  test("relays instead of passing through when an away override is set while presence is active", async () => {
    const { db, policy, presence, supervision, broker } = createTestHarness();
    try {
      presence.report("desk-host", { state: "active", ttl_seconds: 180 });
      supervision.setOverride("away", 30 * 60_000);

      const res = await broker.submit("desk-host", {
        request_id: "req-override-1",
        tool_name: "Bash",
        tool_input: { command: "git status" },
      });

      expect(res.status).toBe("pending");
      expect(policy.listPending(1_700_000_000_000)).toHaveLength(1);
      expect(broker.get("req-override-1")?.status).toBe("pending");
    } finally {
      presence.stop();
      db.close();
    }
  });

  test("creates redacted, content-bound PolicyGate approval when away and marks restricted hosts", async () => {
    const nowMs = 1_700_000_000_000;
    const { db, policy, events, presence, broker } = createTestHarness({
      now: () => nowMs,
      restrictedHosts: new Set(["work-a"]),
    });
    try {
      const notified: ApprovalRecord[] = [];
      policy.addApprovalListener((approval) => {
        notified.push(approval);
      });

      const syntheticBearer = `sk-${"s".repeat(18)}`;
      const syntheticApiKey = `key_${"k".repeat(16)}`;
      const syntheticToken = `tok_${"t".repeat(14)}`;
      const syntheticPassword = `pwd_${"p".repeat(12)}`;

      const res = await broker.submit("work-a", {
        request_id: "req-away-1",
        tool_name: "Bash",
        tool_input: {
          command: `curl -H 'Authorization: Bearer ${syntheticBearer}' https://example.com`,
          api_key: syntheticApiKey,
          nested: { token: syntheticToken, note: `password=${syntheticPassword}` },
        },
        cwd: "/Users/example/dev/project",
        machine: "work-a",
        pane_id: "work-a/t7",
        expires_in_seconds: 120,
      });

      expect(res.status).toBe("pending");
      if (res.status !== "pending") return;

      expect(res.requestId).toBe("req-away-1");
      expect(res.actionHash).toMatch(/^sha256:[0-9a-f]{64}$/);
      expect(res.expiresAt).toBe(nowMs + 120_000);
      expect(notified).toHaveLength(1);

      const approval = policy.get(res.approvalId);
      expect(approval).not.toBeNull();
      if (!approval) return;

      expect(approval.toolName).toBe(CLAUDE_PERMISSION_TOOL_NAME);
      expect(approval.herdrGroupKey).toBe("herdr:work-a:work-a/t7");
      expect(approval.hostBadge).toBe("work-a");
      expect(approval.warnings).toContain("RESTRICTED");
      expect(approval.provenance?.integrity).toBe("untrusted");
      expect(approval.provenance?.confidentiality).toBe("restricted");
      expect(approval.provenance?.sources).toContain("claude:work-a");

      // Secrets must be redacted from argsJson, summary, and previewJson.
      expect(approval.argsJson).not.toContain(syntheticBearer);
      expect(approval.argsJson).not.toContain(syntheticApiKey);
      expect(approval.argsJson).not.toContain(syntheticToken);
      expect(approval.argsJson).not.toContain(syntheticPassword);
      expect(approval.summary).not.toContain(syntheticBearer);
      expect(approval.previewJson).not.toContain(syntheticApiKey);

      // By default, broker relies on PolicyGate listeners and does not double-emit approval.requested.
      const replayed = events.replay("main", 0);
      expect(replayed.events.filter((e) => e.type === "approval.requested")).toHaveLength(0);

      // Idempotent retry returns the same pending approval without re-notifying.
      const retry = await broker.submit("work-a", {
        request_id: "req-away-1",
        tool_name: "Bash",
        tool_input: { command: "ignored on retry" },
      });
      expect(retry).toEqual(res);
      expect(notified).toHaveLength(1);
    } finally {
      presence.stop();
      db.close();
    }
  });

  test("resolves trust profile via resolveTrustProfile and optionally emits approval.requested", async () => {
    const { db, policy, events, presence, broker } = createTestHarness({
      resolveTrustProfile: (host) => (host === "corp-b" ? "restricted" : "standard"),
      emitApprovalRequested: true,
    });
    try {
      const res = await broker.submit("corp-b", {
        request_id: "req-prof-1",
        tool_name: "Write",
        tool_input: { file_path: "/tmp/out.txt" },
        machine: "corp-b",
      });
      expect(res.status).toBe("pending");
      if (res.status !== "pending") return;

      const approval = policy.get(res.approvalId);
      expect(approval?.warnings).toContain("RESTRICTED");
      expect(approval?.provenance?.confidentiality).toBe("restricted");

      const replayed = events.replay("main", 0);
      const reqEvents = replayed.events.filter((e) => e.type === "approval.requested");
      expect(reqEvents).toHaveLength(1);
    } finally {
      presence.stop();
      db.close();
    }
  });

  test("handleApprovalResolved maps approved/denied/expired/withdrawn, wakes waiters, and writes doc", async () => {
    const writtenDocs: Array<{ key: string; value: unknown; machine?: string }> = [];
    const { db, presence, broker } = createTestHarness({
      writeDoc: async (key, value, machine) => {
        writtenDocs.push({ key, value, machine });
      },
    });
    try {
      const submitted = await broker.submit("local", {
        request_id: "req-approve-1",
        tool_name: "Bash",
        tool_input: { command: "bun test" },
        machine: "home-box",
      });
      expect(submitted.status).toBe("pending");
      if (submitted.status !== "pending") return;

      const waitPromise = broker.waitForDecision("req-approve-1", 5_000);
      const outcome = broker.handleApprovalResolved(submitted.approvalId, "approved");
      expect(outcome).toEqual({
        status: "approved",
        requestId: "req-approve-1",
        approvalId: submitted.approvalId,
        decision: { behavior: "allow" },
      });

      const waited = await waitPromise;
      expect(outcome).not.toBeNull();
      if (outcome) {
        expect(waited).toEqual(outcome);
      }
      expect(formatPermissionHookOutput(waited)).toEqual({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "allow" },
        },
      });

      // Second resolution is a no-op.
      expect(broker.handleApprovalResolved(submitted.approvalId, "denied")).toBeNull();

      // Federated doc written with expected key and machine.
      expect(writtenDocs).toHaveLength(1);
      expect(writtenDocs[0]?.key).toBe("agent.broker.approval.req-approve-1");
      expect(writtenDocs[0]?.machine).toBe("home-box");

      // Denied, expired, and withdrawn all produce fail-closed deny decisions.
      for (const [reqId, decision, expectedStatus] of [
        ["req-deny-1", "denied", "denied"],
        ["req-exp-1", "expired", "expired"],
        ["req-wd-1", "withdrawn", "cancelled"],
      ] as const) {
        const sub = await broker.submit("local", {
          request_id: reqId,
          tool_name: "Bash",
          tool_input: { command: "echo hi" },
        });
        expect(sub.status).toBe("pending");
        if (sub.status !== "pending") continue;

        const resolved = broker.handleApprovalResolved(sub.approvalId, decision);
        expect(resolved?.status).toBe(expectedStatus);
        expect(resolved?.decision.behavior).toBe("deny");
        if (resolved) {
          const hookOut = formatPermissionHookOutput(resolved);
          expect("hookSpecificOutput" in hookOut).toBe(true);
          if ("hookSpecificOutput" in hookOut) {
            expect(hookOut.hookSpecificOutput.decision.behavior).toBe("deny");
          }
        }
      }
    } finally {
      presence.stop();
      db.close();
    }
  });

  test("cancel and cancelByHerdrGroupKey withdraw PolicyGate approvals and emit approval.resolved", async () => {
    const { db, policy, events, presence, broker } = createTestHarness();
    try {
      const s1 = await broker.submit("local", {
        request_id: "req-cancel-1",
        tool_name: "Bash",
        tool_input: { command: "ls" },
        machine: "local",
        pane_id: "t4",
      });
      const s2 = await broker.submit("local", {
        request_id: "req-cancel-2",
        tool_name: "Edit",
        tool_input: { file_path: "a.ts" },
        machine: "local",
        pane_id: "t5",
      });
      const s3 = await broker.submit("local", {
        request_id: "req-cancel-3",
        tool_name: "Edit",
        tool_input: { file_path: "b.ts" },
        machine: "local",
        pane_id: "t5",
      });
      if (s1.status !== "pending" || s2.status !== "pending" || s3.status !== "pending") {
        throw new Error("expected pending submissions");
      }

      const wait1 = broker.waitForDecision("req-cancel-1", 5_000);
      const cancelled1 = broker.cancel("req-cancel-1", "Operator returned to desk");
      expect(cancelled1?.status).toBe("cancelled");
      expect(cancelled1?.decision).toEqual({
        behavior: "deny",
        message: "Operator returned to desk",
      });
      if (cancelled1) {
        expect(await wait1).toEqual(cancelled1);
      }
      expect(policy.get(s1.approvalId)?.status).toBe("withdrawn");

      const groupCancelled = broker.cancelByHerdrGroupKey("herdr:local:t5");
      expect(groupCancelled).toHaveLength(2);
      expect(policy.get(s2.approvalId)?.status).toBe("withdrawn");
      expect(policy.get(s3.approvalId)?.status).toBe("withdrawn");

      const resolvedEvents = events
        .replay("main", 0)
        .events.filter((e) => e.type === "approval.resolved");
      expect(resolvedEvents).toHaveLength(3);
      for (const ev of resolvedEvents) {
        if (ev.data.type === "approval.resolved") {
          expect(ev.data.decision).toBe("withdrawn");
        }
      }
    } finally {
      presence.stop();
      db.close();
    }
  });

  test("expireDue fails closed on overdue pending rows and resolves waiters with deny", async () => {
    let clock = 1_700_000_000_000;
    const { db, policy, events, presence, broker } = createTestHarness({
      now: () => clock,
    });
    try {
      const sub = await broker.submit("local", {
        request_id: "req-ttl-1",
        tool_name: "Bash",
        tool_input: { command: "rm -rf /tmp/demo" },
        expires_in_seconds: 30,
      });
      expect(sub.status).toBe("pending");
      if (sub.status !== "pending") return;

      const waitPromise = broker.waitForDecision("req-ttl-1", 60_000);
      clock += 31_000;
      const expired = broker.expireDue(clock);
      expect(expired).toHaveLength(1);
      expect(expired[0]?.status).toBe("expired");
      expect(expired[0]?.decision.behavior).toBe("deny");

      const waited = await waitPromise;
      expect(waited.status).toBe("expired");
      expect(waited.decision.behavior).toBe("deny");

      // Underlying PolicyGate approval is no longer pending.
      expect(policy.get(sub.approvalId)?.status).not.toBe("pending");

      const resolvedEvents = events
        .replay("main", 0)
        .events.filter((e) => e.type === "approval.resolved");
      expect(resolvedEvents).toHaveLength(1);
      if (resolvedEvents[0]?.data.type === "approval.resolved") {
        expect(resolvedEvents[0].data.decision).toBe("expired");
      }
    } finally {
      presence.stop();
      db.close();
    }
  });

  test("waitForDecision fails closed on timeout and AbortSignal without ever allowing", async () => {
    const { db, presence, broker } = createTestHarness();
    try {
      const sub = await broker.submit("local", {
        request_id: "req-wait-1",
        tool_name: "Bash",
        tool_input: { command: "echo test" },
      });
      expect(sub.status).toBe("pending");

      const timedOut = await broker.waitForDecision("req-wait-1", 15);
      expect(timedOut.status).toBe("timeout");
      expect(timedOut.decision.behavior).toBe("deny");

      const ac = new AbortController();
      const abortWait = broker.waitForDecision("req-wait-1", 5_000, ac.signal);
      ac.abort();
      const aborted = await abortWait;
      expect(aborted.status).toBe("aborted");
      expect(aborted.decision.behavior).toBe("deny");
    } finally {
      presence.stop();
      db.close();
    }
  });

  test("isolates writeDoc errors so approval resolution still succeeds", async () => {
    const { db, presence, broker } = createTestHarness({
      writeDoc: async () => {
        throw new Error("federation offline");
      },
    });
    try {
      const sub = await broker.submit("local", {
        request_id: "req-doc-err-1",
        tool_name: "Bash",
        tool_input: { command: "echo ok" },
      });
      expect(sub.status).toBe("pending");
      if (sub.status !== "pending") return;

      const resolved = broker.handleApprovalResolved(sub.approvalId, "approved");
      expect(resolved?.status).toBe("approved");
      expect(resolved?.decision).toEqual({ behavior: "allow" });
    } finally {
      presence.stop();
      db.close();
    }
  });

  test("authenticated Inbox HTTP /v1/broker/approvals/claude routes active passthrough, away park+allow, cross-client 403, and DELETE cancel", async () => {
    const { db, policy, presence, broker } = createTestHarness({
      now: () => Date.now(),
      restrictedHosts: new Set(["work-a"]),
    });
    const inboxStore = new InboxStore(db);
    const tokenA = `claude-a-${"a".repeat(20)}`;
    const tokenB = `claude-b-${"b".repeat(20)}`;
    const server = startInboxServer({
      bind: "127.0.0.1",
      port: 0,
      credentials: parseInboxTokens(`claude-a:${tokenA},claude-b:${tokenB}`),
      store: inboxStore,
      presence,
      approvalBroker: broker,
    });

    try {
      // 1. Unauthenticated request fails closed with 401.
      const unauth = await fetch(`${server.url}/v1/broker/approvals/claude`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tool_name: "Bash", tool_input: { command: "ls" } }),
      });
      expect(unauth.status).toBe(401);

      // 2. When active at desk, returns immediate {} passthrough with zero PolicyGate approvals.
      presence.report("desk", { state: "active", ttl_seconds: 180 });
      const activeRes = await fetch(`${server.url}/v1/broker/approvals/claude`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          request_id: "http-cpr-active",
          tool_name: "Bash",
          tool_input: { command: "git status" },
        }),
      });
      expect(activeRes.status).toBe(200);
      expect(await activeRes.json()).toEqual({});
      expect(policy.listPending()).toHaveLength(0);

      // 3. When away, POST parks on a content-bound approval and returns hookSpecificOutput on allow.
      presence.report("desk", { state: "away", ttl_seconds: 180 });
      const awayPromise = fetch(`${server.url}/v1/broker/approvals/claude?wait_ms=5000`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          request_id: "http-cpr-away",
          tool_name: "Bash",
          tool_input: { command: "bun test" },
          machine: "work-a",
          pane_id: "work-a/t7",
        }),
      });
      await Bun.sleep(30);
      const pending = policy.listPending();
      expect(pending).toHaveLength(1);
      const appr = pending[0];
      expect(appr).toBeDefined();
      if (!appr) return;
      expect(appr.hostBadge).toBe("work-a");
      expect(appr.warnings).toContain("RESTRICTED");

      // Cross-client claude-b is forbidden from reading or cancelling claude-a's request.
      const crossRes = await fetch(`${server.url}/v1/broker/approvals/claude/http-cpr-away`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      expect(crossRes.status).toBe(403);

      // Resolve approval -> unblocks waiting hook with allow decision.
      policy.resolve(appr.id, "approved");
      broker.handleApprovalResolved(appr.id, "approved");

      const awayRes = await awayPromise;
      expect(awayRes.status).toBe(200);
      expect(await awayRes.json()).toEqual({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "allow" },
        },
      });

      // 4. Async submit + DELETE cancel withdraws pending approval and returns fail-closed deny.
      const asyncRes = await fetch(`${server.url}/v1/broker/approvals/claude?async=true`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          request_id: "http-cpr-cancel",
          tool_name: "Edit",
          tool_input: { file_path: "src/app.ts" },
        }),
      });
      expect(asyncRes.status).toBe(201);
      const delRes = await fetch(
        `${server.url}/v1/broker/approvals/claude/http-cpr-cancel?reason=caller_cancelled`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${tokenA}` },
        },
      );
      expect(delRes.status).toBe(200);
      const delJson = (await delRes.json()) as {
        status: string;
        hook_output: { hookSpecificOutput: { decision: { behavior: string } } };
      };
      expect(delJson.status).toBe("cancelled");
      expect(delJson.hook_output.hookSpecificOutput.decision.behavior).toBe("deny");
      expect(policy.listPending()).toHaveLength(0);
    } finally {
      await server.stop();
      presence.stop();
      db.close();
    }
  });
});

describe("Codex PermissionRequest", () => {
  const codexRequest = (requestId: string) => ({
    source: "codex" as const,
    request_id: requestId,
    tool_name: "Bash",
    tool_input: { command: "cargo test" },
  });

  test("adds the source column to a pre-Codex broker table and keeps existing rows as Claude", async () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE claude_approval_broker (
        request_id TEXT PRIMARY KEY, approval_id TEXT NOT NULL UNIQUE, action_hash TEXT NOT NULL,
        session_id TEXT NOT NULL, client TEXT NOT NULL, machine TEXT, agent TEXT, pane_id TEXT,
        herdr_group_key TEXT, tool_name TEXT NOT NULL, status TEXT NOT NULL, decision_json TEXT,
        created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, resolved_at INTEGER
      );
      INSERT INTO claude_approval_broker VALUES
        ('old-1', 'appr-old-1', 'sha256:x', 'main', 'local', NULL, NULL, NULL, NULL, 'Bash',
         'denied', NULL, 1, 2, 2);
    `);
    const now = () => 1_700_000_000_000;
    const presence = new DeskPresenceTracker({ now, autoScheduleTimers: false });
    try {
      const broker = new ClaudeApprovalBroker({
        db,
        policy: new PolicyGate(db, { approve: [], deny: [] }, { ttlMs: 15 * 60_000 }),
        presence,
        now,
      });
      expect(broker.get("old-1")?.source).toBe("claude");
      const res = await broker.submit("local", codexRequest("codex-migrated-1"));
      expect(res.status).toBe("pending");
      expect(broker.get("codex-migrated-1")?.source).toBe("codex");
    } finally {
      presence.stop();
      db.close();
    }
  });

  test("passes through at the desk without creating an approval", async () => {
    const { db, policy, presence, broker } = createTestHarness();
    try {
      presence.report("desk-host", { state: "active", ttl_seconds: 180 });
      const res = await broker.submit("desk-host", codexRequest("codex-active-1"));
      expect(res.status).toBe("passthrough");
      if (res.status === "passthrough") {
        expect(formatPermissionHookOutput(res)).toEqual({});
      }
      expect(policy.listPending(1_700_000_000_000)).toHaveLength(0);
      expect(broker.get("codex-active-1")).toBeNull();
    } finally {
      presence.stop();
      db.close();
    }
  });

  test("away creates a redacted codex_permission_request approval with the restricted warning", async () => {
    const { db, policy, presence, broker } = createTestHarness({
      restrictedHosts: new Set(["work-a"]),
    });
    try {
      const syntheticBearer = `sk-${"x".repeat(18)}`;
      const syntheticToken = `tok_${"y".repeat(14)}`;
      const res = await broker.submit("work-a", {
        ...codexRequest("codex-away-1"),
        tool_input: {
          command: `curl -H 'Authorization: Bearer ${syntheticBearer}' https://example.com`,
          access_token: syntheticToken,
        },
        machine: "work-a",
        pane_id: "work-a/t9",
      });
      expect(res.status).toBe("pending");
      if (res.status !== "pending") return;

      const approval = policy.get(res.approvalId);
      expect(approval?.toolName).toBe(CODEX_PERMISSION_TOOL_NAME);
      expect(approval?.title).toBe("Codex Bash");
      expect(approval?.summary).toStartWith("[work-a] Codex Bash");
      expect(approval?.warnings).toContain("RESTRICTED");
      expect(approval?.provenance?.confidentiality).toBe("restricted");
      expect(approval?.provenance?.sources).toContain("codex:work-a");
      for (const text of [approval?.argsJson, approval?.summary, approval?.previewJson]) {
        expect(text).not.toContain(syntheticBearer);
        expect(text).not.toContain(syntheticToken);
      }
      expect(broker.get("codex-away-1")?.source).toBe("codex");
    } finally {
      presence.stop();
      db.close();
    }
  });

  test("approve returns allow; deny, withdrawal, timeout, abort, and expiry return deny without reserved fields", async () => {
    let clock = 1_700_000_000_000;
    const { db, presence, broker } = createTestHarness({ now: () => clock });
    try {
      const pending = async (id: string) => {
        const res = await broker.submit("local", codexRequest(id));
        if (res.status !== "pending") throw new Error("expected pending");
        return res;
      };

      const approved = await pending("codex-allow-1");
      const allowWait = broker.waitForDecision("codex-allow-1", 5_000);
      broker.handleApprovalResolved(approved.approvalId, "approved");
      const allowOutput = formatPermissionHookOutput(await allowWait);
      expect(allowOutput).toEqual({
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
      });

      const denied = await pending("codex-deny-1");
      const denyWait = broker.waitForDecision("codex-deny-1", 5_000);
      broker.handleApprovalResolved(denied.approvalId, "denied");
      const denyOutcome = await denyWait;
      expect(denyOutcome.status).toBe("denied");
      expectCodexDeny(formatPermissionHookOutput(denyOutcome));

      const withdrawn = await pending("codex-withdraw-1");
      const withdrawWait = broker.waitForDecision("codex-withdraw-1", 5_000);
      broker.handleApprovalResolved(withdrawn.approvalId, "withdrawn");
      const withdrawOutcome = await withdrawWait;
      expect(withdrawOutcome.status).toBe("cancelled");
      expectCodexDeny(formatPermissionHookOutput(withdrawOutcome));

      await pending("codex-timeout-1");
      const timeoutOutcome = await broker.waitForDecision("codex-timeout-1", 10);
      expect(timeoutOutcome.status).toBe("timeout");
      expectCodexDeny(formatPermissionHookOutput(timeoutOutcome));

      await pending("codex-abort-1");
      const ac = new AbortController();
      const abortWait = broker.waitForDecision("codex-abort-1", 5_000, ac.signal);
      ac.abort();
      const abortOutcome = await abortWait;
      expect(abortOutcome.status).toBe("aborted");
      expectCodexDeny(formatPermissionHookOutput(abortOutcome));

      await pending("codex-expire-1");
      const expireWait = broker.waitForDecision("codex-expire-1", 600_000);
      clock += 301_000;
      broker.expireDue(clock);
      const expireOutcome = await expireWait;
      expect(expireOutcome.status).toBe("expired");
      expectCodexDeny(formatPermissionHookOutput(expireOutcome));
    } finally {
      presence.stop();
      db.close();
    }
  });

  test("authenticated Inbox HTTP /v1/broker/approvals/codex relays allow and deny, passes through at the desk, and denies on a dropped transport", async () => {
    const { db, policy, presence, broker } = createTestHarness({ now: () => Date.now() });
    const token = `codex-a-${"c".repeat(20)}`;
    const server = startInboxServer({
      bind: "127.0.0.1",
      port: 0,
      credentials: parseInboxTokens(`codex-a:${token}`),
      store: new InboxStore(db),
      presence,
      approvalBroker: broker,
    });
    const post = (body: unknown, query = "", signal?: AbortSignal) =>
      fetch(`${server.url}/v1/broker/approvals/codex${query}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
      });
    const nextPending = async () => {
      await Bun.sleep(30);
      const [approval] = policy.listPending();
      if (!approval) throw new Error("expected a pending approval");
      return approval;
    };

    try {
      presence.report("desk", { state: "active", ttl_seconds: 180 });
      const deskRes = await post({ tool_name: "Bash", tool_input: { command: "ls" } });
      expect(deskRes.status).toBe(200);
      expect(await deskRes.json()).toEqual({});
      expect(policy.listPending()).toHaveLength(0);

      presence.report("desk", { state: "away", ttl_seconds: 180 });

      // The path sets the source; a body claiming Claude still creates a Codex approval.
      const allowRes = post(
        { ...codexRequest("http-codex-allow"), source: "claude" },
        "?wait_ms=5000",
      );
      const allowApproval = await nextPending();
      expect(allowApproval.toolName).toBe(CODEX_PERMISSION_TOOL_NAME);
      policy.resolve(allowApproval.id, "approved");
      broker.handleApprovalResolved(allowApproval.id, "approved");
      expect(await (await allowRes).json()).toEqual({
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
      });

      // A Codex request is not reachable through the Claude endpoint.
      const crossSource = await fetch(`${server.url}/v1/broker/approvals/claude/http-codex-allow`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(crossSource.status).toBe(404);

      const denyRes = post(codexRequest("http-codex-deny"), "?wait_ms=5000");
      const denyApproval = await nextPending();
      policy.resolve(denyApproval.id, "denied");
      broker.handleApprovalResolved(denyApproval.id, "denied");
      expectCodexDeny(await (await denyRes).json());

      // Transport error: the hook's connection drops mid-wait, so the request is withdrawn and denies.
      const ac = new AbortController();
      const dropped = post(codexRequest("http-codex-drop"), "?wait_ms=5000", ac.signal);
      await nextPending();
      ac.abort();
      await dropped.catch(() => undefined);
      await Bun.sleep(30);
      expect(broker.get("http-codex-drop")?.status).toBe("cancelled");
      expect(policy.listPending()).toHaveLength(0);
      const droppedRes = await fetch(
        `${server.url}/v1/broker/approvals/codex/http-codex-drop?wait_ms=10`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      expectCodexDeny(((await droppedRes.json()) as { hook_output: unknown }).hook_output);
    } finally {
      await server.stop();
      presence.stop();
      db.close();
    }
  });
});

describe("ClaudeApprovalBroker autopilot rules", () => {
  const NOW = 1_700_000_000_000;
  const autopilotConfig = (): AutopilotConfig =>
    AutopilotConfigSchema.parse({
      rules: [
        { id: "tests", effect: "allow", tool: "Bash", command_prefix: ["bun test"] },
        { id: "no-push", effect: "deny", command_prefix: ["git push"] },
      ],
      roots: { "work-a": ["/Users/example/dev"] },
    });
  const request = (id: string, command = "bun test src/herdr") => ({
    request_id: id,
    tool_name: "Bash",
    tool_input: { command },
    cwd: "/Users/example/dev/watch",
    machine: "work-a",
    agent: "claude-1",
  });

  test("allows a matching request in autopilot without a PolicyGate approval and audits the rule", async () => {
    const { db, policy, supervision, broker } = createTestHarness({
      now: () => NOW,
      autopilot: autopilotConfig(),
    });
    try {
      const notified: ApprovalRecord[] = [];
      policy.addApprovalListener((approval) => {
        notified.push(approval);
      });
      supervision.setOverride("autopilot", 3_600_000);

      const res = await broker.submit("work-a", request("auto-allow"));
      expect(res.status).toBe("resolved");
      if (res.status !== "resolved") return;
      expect(res.ruleId).toBe("tests");
      expect(formatPermissionHookOutput(res.outcome)).toEqual({
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
      });
      expect(policy.listPending(NOW)).toHaveLength(0);
      expect(notified).toHaveLength(0);
      expect((await broker.waitForDecision("auto-allow", 1_000)).decision).toEqual({
        behavior: "allow",
      });
      expect(listAutopilotAudit(db, 5)).toEqual([
        expect.objectContaining({
          mode: "autopilot",
          source: "claude",
          machine: "work-a",
          agent: "claude-1",
          tool: "Bash",
          inputPreview: "bun test src/herdr",
          effect: "allow",
          ruleId: "tests",
        }),
      ]);
    } finally {
      db.close();
    }
  });

  test("a matching deny rule returns a deny decision naming the rule", async () => {
    const { db, policy, supervision, broker } = createTestHarness({
      now: () => NOW,
      autopilot: AutopilotConfigSchema.parse({
        ...autopilotConfig(),
        rules: [
          { id: "any-git", effect: "allow", command_prefix: ["git"] },
          { id: "no-push", effect: "deny", command_prefix: ["git push"] },
        ],
      }),
    });
    try {
      supervision.setOverride("autopilot", 3_600_000);
      const res = await broker.submit("work-a", request("auto-deny", "git push origin main"));
      expect(res.status).toBe("resolved");
      if (res.status !== "resolved") return;
      expect(res.ruleId).toBe("no-push");
      expect(formatPermissionHookOutput(res.outcome)).toEqual({
        hookSpecificOutput: {
          hookEventName: "PermissionRequest",
          decision: { behavior: "deny", message: "Denied by autopilot rule:no-push" },
        },
      });
      expect(policy.listPending(NOW)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test("relays in away and passes through in desk exactly as with no rules configured", async () => {
    const outcomes = async (autopilot?: AutopilotConfig) => {
      const { db, policy, presence, supervision, broker } = createTestHarness({
        now: () => NOW,
        autopilot,
      });
      try {
        presence.report("desk-host", { state: "active", ttl_seconds: 180 });
        const desk = await broker.submit("work-a", request("desk-1"));
        supervision.setOverride("away", 3_600_000);
        const away = await broker.submit("work-a", request("away-1"));
        return {
          desk,
          awayStatus: away.status,
          pending: policy.listPending(NOW).map((approval) => approval.summary),
        };
      } finally {
        db.close();
      }
    };
    const withRules = await outcomes(autopilotConfig());
    expect(withRules).toEqual(await outcomes());
    expect(withRules.desk.status).toBe("passthrough");
    expect(withRules.awayStatus).toBe("pending");
    expect(withRules.pending).toHaveLength(1);
  });

  test("evaluates rules for an Inbox HTTP request in autopilot with no herdr extension or doc writer", async () => {
    const { db, policy, presence, supervision, broker } = createTestHarness({
      now: () => Date.now(),
      autopilot: autopilotConfig(),
    });
    const token = `claude-a-${"a".repeat(20)}`;
    const server = startInboxServer({
      bind: "127.0.0.1",
      port: 0,
      credentials: parseInboxTokens(`work-a:${token}`),
      store: new InboxStore(db),
      presence,
      approvalBroker: broker,
    });
    try {
      supervision.setOverride("autopilot", 3_600_000);
      const res = await fetch(`${server.url}/v1/broker/approvals/claude`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify(request("http-auto")),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } },
      });
      expect(policy.listPending()).toHaveLength(0);
      expect(listAutopilotAudit(db, 1)[0]).toMatchObject({ effect: "allow", ruleId: "tests" });
    } finally {
      await server.stop();
      db.close();
    }
  });
});

describe("ClaudeApprovalBroker approval grants", () => {
  const HOUR = 3_600_000;
  const START = 1_700_000_000_000;
  const request = (id: string, command: string, run = "run-1") => ({
    request_id: id,
    tool_name: "Bash",
    tool_input: { command },
    cwd: "/Users/example/dev/watch",
    machine: "work-a",
    agent: "claude-1",
    pane_id: "work-a/t7",
    run,
  });
  const setup = (
    options: {
      rules?: AutopilotConfig["rules"];
      resolveTrustProfile?: (host: string) => "standard" | "restricted";
    } = {},
  ) => {
    const clock = { now: START };
    const harness = createTestHarness({
      now: () => clock.now,
      resolveTrustProfile: options.resolveTrustProfile,
      autopilot: AutopilotConfigSchema.parse({
        rules: options.rules ?? [],
        roots: { "work-a": ["/Users/example/dev"] },
      }),
    });
    const autopilot = harness.autopilot as AutopilotApprovals;
    harness.supervision.setOverride("away", null);
    const status = async (id: string, command: string, run?: string) =>
      (await harness.broker.submit("work-a", request(id, command, run))).status;
    const grantFrom = async (id: string, command: string) => {
      const res = await harness.broker.submit("work-a", request(id, command));
      if (res.status !== "pending") throw new Error(`expected pending, got ${res.status}`);
      return { approvalId: res.approvalId, result: harness.broker.grant(res.approvalId, 2 * HOUR) };
    };
    return { ...harness, autopilot, clock, status, grantFrom };
  };

  test("/grant stores a run-scoped grant that allows the same leading argv in away and autopilot and relays another run", async () => {
    const { db, broker, policy, supervision, autopilot, status, grantFrom } = setup();
    try {
      const { approvalId, result } = await grantFrom("first", "git status --short");
      expect(policy.get(approvalId)?.summary).toContain("/grant");
      expect(result.ok).toBe(true);
      if (!result.ok || !result.grant) throw new Error("expected a grant");
      expect(policy.get(approvalId)?.status).toBe("approved");
      expect((await broker.waitForDecision("first", 1_000)).decision).toEqual({
        behavior: "allow",
      });
      const grantId = result.grant.id;
      expect(result.grant).toMatchObject({
        source: "claude",
        machine: "work-a",
        scope: "run:run-1",
        tool: "Bash",
        argvPrefix: ["git", "status"],
        expiresAt: START + 2 * HOUR,
      });

      expect(await broker.submit("work-a", request("away", "git status src"))).toMatchObject({
        status: "resolved",
        ruleId: null,
        grantId,
        outcome: { status: "approved", decision: { behavior: "allow" } },
      });
      supervision.setOverride("autopilot", HOUR);
      expect(await broker.submit("work-a", request("auto", "git status"))).toMatchObject({
        status: "resolved",
        grantId,
      });
      expect(await status("other-run", "git status", "run-2")).toBe("pending");
      expect(await status("other-argv", "git push")).toBe("pending");

      expect(listAutopilotAudit(db, 10).filter((row) => row.grantId !== null)).toEqual([
        expect.objectContaining({ mode: "autopilot", effect: "allow", reason: "grant", grantId }),
        expect.objectContaining({ mode: "away", effect: "allow", reason: "grant", grantId }),
      ]);
      expect(autopilot.listGrants()).toEqual([expect.objectContaining({ id: grantId, uses: 2 })]);
    } finally {
      db.close();
    }
  });

  test("/grant on a command that is not one simple command approves once and stores no grant", async () => {
    const { db, broker, policy, autopilot, grantFrom } = setup();
    try {
      const { approvalId, result } = await grantFrom("chain", "git status && git push");
      expect(policy.get(approvalId)?.summary).not.toContain("/grant");
      expect(result).toMatchObject({
        ok: true,
        grant: null,
        reason: "the command is not one simple command",
        outcome: { status: "approved" },
      });
      expect((await broker.waitForDecision("chain", 1_000)).decision).toEqual({
        behavior: "allow",
      });
      expect(autopilot.listGrants()).toEqual([]);
    } finally {
      db.close();
    }
  });

  test("a deny rule, a sensitive path, and a restricted machine override a matching grant", async () => {
    const trust = { restricted: false };
    const { db, broker, supervision, autopilot, status, grantFrom } = setup({
      rules: [{ id: "no-ignored", effect: "deny", command_prefix: ["git status --ignored"] }],
      resolveTrustProfile: (host) =>
        trust.restricted && host === "work-a" ? "restricted" : "standard",
    });
    try {
      const { result } = await grantFrom("seed", "git status");
      expect(result.ok && result.grant !== null).toBe(true);
      expect(await status("granted", "git status")).toBe("resolved");

      expect(await status("deny-away", "git status --ignored")).toBe("pending");
      supervision.setOverride("autopilot", HOUR);
      expect(
        await broker.submit("work-a", request("deny-auto", "git status --ignored")),
      ).toMatchObject({
        status: "resolved",
        ruleId: "no-ignored",
        grantId: null,
        outcome: { status: "denied" },
      });

      expect(await status("sensitive", "git status .env.local")).toBe("pending");

      trust.restricted = true;
      expect(await status("restricted", "git status")).toBe("pending");
      const restricted = await grantFrom("restricted-grant", "git status");
      expect(restricted.result).toMatchObject({
        ok: true,
        grant: null,
        reason: "the request came from a restricted-trust machine",
        outcome: { status: "approved" },
      });
      expect(autopilot.listGrants()).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test("a grant stops matching after its expiry, after revoke, and after the mode returns to desk", async () => {
    const { db, presence, supervision, autopilot, clock, status, grantFrom } = setup();
    try {
      await grantFrom("expiring", "bun test");
      clock.now += 2 * HOUR - 1;
      expect(await status("before-expiry", "bun test")).toBe("resolved");
      clock.now += 1;
      expect(await status("after-expiry", "bun test")).toBe("pending");

      const revoked = await grantFrom("revoked", "bun test");
      const revokedId = (revoked.result.ok && revoked.result.grant?.id) || "missing";
      expect(await status("before-revoke", "bun test")).toBe("resolved");
      expect(autopilot.revokeGrants(revokedId)).toEqual([revokedId]);
      expect(await status("after-revoke", "bun test")).toBe("pending");

      await grantFrom("desk", "bun test");
      expect(await status("before-desk", "bun test")).toBe("resolved");
      presence.report("desk-host", { state: "active", ttl_seconds: 180 });
      expect(supervision.clearOverride().mode).toBe("desk");
      supervision.setOverride("away", null);
      expect(autopilot.listGrants()).toEqual([]);
      expect(await status("after-desk", "bun test")).toBe("pending");
    } finally {
      db.close();
    }
  });
});
