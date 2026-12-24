import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SessionEventBus } from "../events/bus.ts";
import { DeskPresenceTracker, SupervisionController } from "../inbox/presence.ts";
import { parseInboxTokens, startInboxServer } from "../inbox/server.ts";
import { InboxStore } from "../inbox/store.ts";
import { type ApprovalRecord, PolicyGate } from "../policy/gate.ts";
import {
  CLAUDE_PERMISSION_TOOL_NAME,
  ClaudeApprovalBroker,
  ClaudePermissionRequestSchema,
  formatClaudeHookOutput,
} from "./approval-broker.ts";

function createTestHarness(
  options: {
    now?: () => number;
    restrictedHosts?: ReadonlySet<string>;
    resolveTrustProfile?: (host: string) => "standard" | "restricted";
    writeDoc?: (key: string, value: unknown, machine?: string) => Promise<void>;
    emitApprovalRequested?: boolean;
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
  });
  return { db, policy, events, presence, supervision, broker };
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
        expect(formatClaudeHookOutput(res)).toEqual({});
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
      expect(formatClaudeHookOutput(waited)).toEqual({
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
          const hookOut = formatClaudeHookOutput(resolved);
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
