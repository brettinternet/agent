import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { type ApprovalRecord, hashToolInvocation, PolicyGate } from "./gate.ts";

describe("PolicyGate 3-tier enforcement", () => {
  const basePolicy = {
    deny: ["dangerous_tool"],
    approve: ["imessage_send", "reminders_add", "notes_append"],
    allow_reminder_lists: ["Agent", "Watch"],
    allow_note_folders: ["Scratch"],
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
});
