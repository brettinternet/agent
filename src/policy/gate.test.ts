import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { type ApprovalRecord, hashToolInvocation, PolicyGate } from "./gate.ts";

describe("PolicyGate 3-tier enforcement", () => {
  const basePolicy = {
    deny: ["dangerous_tool"],
    approve: ["imessage_send", "reminders_add", "notes_append", "calendar_create"],
    allow_reminder_lists: ["Agent", "Watch"],
    allow_note_folders: ["Scratch"],
    allow_calendars: ["Personal"],
  };

  it("enforces deny, conditional allow, and tamper-resistant single-use approval", () => {
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(db, basePolicy);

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
      expect(gate.evaluate("notes_append", { folder: "Scratch", title: "Log" })).toEqual({
        tier: "allow",
      });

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
      const gate = new PolicyGate(db, basePolicy);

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
      const gate = new PolicyGate(db, {
        ...basePolicy,
        approve: [...basePolicy.approve, "calendar_update", "calendar_delete"],
        allow_calendars: ["Personal", "Side"],
      });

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
});
