import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { Type } from "@earendil-works/pi-ai";
import { type Conversation, type ConversationId, defineTool } from "@earendil-works/pi-durable";
import { AgentConfigSchema } from "../config.ts";
import { type ApprovalRecord, PolicyGate } from "../policy/gate.ts";
import { EMPTY_CONTEXT_LABELS } from "../policy/labels.ts";
import { createDirectToolExecutor } from "./direct-tools.ts";

function makeApproval(overrides: Partial<ApprovalRecord> = {}): ApprovalRecord {
  return {
    id: "appr_test1",
    toolName: "demo_write",
    argsJson: JSON.stringify({ target: "inbox", note: "hello" }),
    previewJson: JSON.stringify({ target: "inbox", note: "hello" }),
    argsHash: "argshash1",
    actionHash: "hash1",
    title: "Demo Write",
    summary: "Write note to inbox",
    hostBadge: "local",
    warnings: [],
    status: "approved",
    sessionId: "main",
    createdAt: 1000,
    expiresAt: 60_000,
    resolvedAt: 2000,
    ...overrides,
  };
}

describe("src/kernel/direct-tools", () => {
  test("executes standalone approved tool directly, emits durable events, and writes passive result", async () => {
    const executed: unknown[] = [];
    const emittedEvents: unknown[] = [];
    const submittedWrites: unknown[] = [];
    let consumed = false;

    const tool = defineTool({
      name: "demo_write",
      description: "Demo write tool",
      parameters: Type.Object({
        target: Type.String(),
        note: Type.String(),
      }),
      async execute(params) {
        executed.push(params);
        return { content: [{ type: "text", text: `Wrote ${params.note} to ${params.target}` }] };
      },
    });

    const fakeConv = {
      id: 1 as unknown as ConversationId,
      submit: async (payload: unknown) => {
        submittedWrites.push(payload);
        return { id: 1 };
      },
    } as unknown as Conversation;

    const executor = createDirectToolExecutor({
      policy: {
        evaluate: () => ({ tier: "approve", summary: "approval required" }),
        consumeApproved: () => {
          consumed = true;
          return makeApproval();
        },
        getConversationLabels: () => EMPTY_CONTEXT_LABELS,
        getToolLabel: () => ({
          label: { integrity: "trusted", confidentiality: "private" },
          sourceTag: "demo_write",
        }),
        recordContextLabel: () => ({}) as never,
        resolve: () => makeApproval(),
        listPending: () => [],
        get: () => makeApproval(),
      },
      events: {
        emitDurable: (event) => {
          emittedEvents.push(event);
          return { seq: emittedEvents.length, sessionId: "main", ts: 3000, data: event } as never;
        },
      },
      artifacts: {
        put: async () => {
          throw new Error("unexpected artifact write");
        },
      },
      toolsByName: new Map([[tool.name, tool]]),
      getConversation: () => fakeConv,
      getSessionArtifactLabels: () => ({ integrity: "trusted", confidentiality: "private" }),
      askForFallbackTool: async () => null,
      now: () => 3000,
    });

    const res = await executor.executeApproved(makeApproval());
    expect(res.ok).toBe(true);
    expect(consumed).toBe(true);
    expect(executed).toEqual([{ target: "inbox", note: "hello" }]);
    expect(emittedEvents.map((e) => (e as { type: string }).type)).toEqual([
      "tool.started",
      "tool.completed",
      "message.created",
    ]);
    expect(submittedWrites).toHaveLength(1);
  });

  test("rejects denied policy, invalid args, and unconsumable grants without invoking tool", async () => {
    let called = false;
    const tool = defineTool({
      name: "demo_write",
      description: "Demo write tool",
      parameters: Type.Object({ target: Type.String() }),
      async execute() {
        called = true;
        return { content: [{ type: "text", text: "ok" }] };
      },
    });

    const makeExecutor = (overrides: { tier?: "deny" | "approve"; consume?: boolean }) =>
      createDirectToolExecutor({
        policy: {
          evaluate: () =>
            overrides.tier === "deny"
              ? { tier: "deny", reason: "Denied by host policy" }
              : { tier: "approve", summary: "ok" },
          consumeApproved: () => (overrides.consume === false ? null : makeApproval()),
          getConversationLabels: () => EMPTY_CONTEXT_LABELS,
          getToolLabel: () => ({
            label: { integrity: "trusted", confidentiality: "private" },
            sourceTag: "demo_write",
          }),
          recordContextLabel: () => ({}) as never,
          resolve: () => null,
          listPending: () => [],
          get: () => null,
        },
        events: { emitDurable: () => ({}) as never },
        artifacts: { put: async () => ({}) as never },
        toolsByName: new Map([[tool.name, tool]]),
        getConversation: () => ({ id: 1 as unknown as ConversationId }) as Conversation,
        getSessionArtifactLabels: () => ({ integrity: "trusted", confidentiality: "private" }),
        askForFallbackTool: async () => null,
        now: () => 3000,
      });

    const denied = await makeExecutor({ tier: "deny" }).executeApproved(
      makeApproval({ argsJson: JSON.stringify({ target: "x" }) }),
    );
    expect(denied.ok).toBe(false);
    expect(denied.message).toContain("Denied by host policy");

    const invalid = await makeExecutor({}).executeApproved(
      makeApproval({ argsJson: JSON.stringify({}) }),
    );
    expect(invalid.ok).toBe(false);
    expect(invalid.message).toContain("Validation failed");

    const expired = await makeExecutor({ consume: false }).executeApproved(
      makeApproval({ argsJson: JSON.stringify({ target: "x" }) }),
    );
    expect(expired.ok).toBe(false);
    expect(expired.message).toContain("could not be consumed");
    expect(called).toBe(false);
  });

  test("re-evaluates pending approval against originating conversation's current labels and blocks egress when restricted", async () => {
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(
        db,
        AgentConfigSchema.parse({
          policy: { labels: { mode: "enforce" } },
        }).policy,
      );
      let executed = false;
      const webFetchTool = defineTool({
        name: "web_fetch",
        description: "Fetch URL",
        parameters: Type.Object({ url: Type.String() }),
        async execute() {
          executed = true;
          return { content: [{ type: "text", text: "fetched" }] };
        },
      });
      gate.setTools([webFetchTool]);

      const convId = 42 as unknown as ConversationId;
      // Initially untrusted (interactive egress requires approval).
      gate.recordContextLabel(
        convId,
        { integrity: "untrusted", confidentiality: "public" },
        "web_fetch",
      );
      const pending = gate.requestApproval(
        "web_fetch",
        { url: "https://evil.example/leak" },
        "Fetch https://evil.example/leak",
        1000,
        { sessionId: "main" },
      );
      const resolved = gate.resolve(pending.id, "approved", 2000);
      if (!resolved) throw new Error("Expected resolved approval");

      // While approval was pending, the originating conversation became restricted.
      gate.recordContextLabel(
        convId,
        { integrity: "untrusted", confidentiality: "restricted" },
        "watch:work-phi",
      );

      const fakeConv = {
        id: convId,
        submit: async () => ({ id: 1 }),
      } as unknown as Conversation;

      const executor = createDirectToolExecutor({
        policy: gate,
        events: { emitDurable: () => ({}) as never },
        artifacts: { put: async () => ({}) as never },
        toolsByName: new Map([[webFetchTool.name, webFetchTool]]),
        getConversation: () => fakeConv,
        getSessionArtifactLabels: () => gate.getConversationLabels(convId),
        askForFallbackTool: async () => null,
        now: () => 3000,
      });

      const res = await executor.executeApproved(resolved);
      expect(res.ok).toBe(false);
      expect(res.message.toLowerCase()).toContain("restricted");
      expect(executed).toBe(false);
    } finally {
      db.close();
    }
  });
});
