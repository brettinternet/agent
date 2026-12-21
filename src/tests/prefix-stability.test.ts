import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import type { Message, Tool, TranscriptContext } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { AgentConfigSchema } from "../config.ts";
import { openService } from "../service.ts";
import { SkillCatalog } from "../skills/loader.ts";
import { fake, testDirectory } from "./test-support.ts";

function messageText(content: Message["content"]): string {
  if (typeof content === "string") return content;
  return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function serializeSystemPrefix(messages: readonly Message[]): {
  readonly systemCount: number;
  readonly serialized: string;
  readonly sectionKeys: string[];
  readonly sectionsSerialized: string;
  readonly memorySection: string;
  readonly tools: readonly Tool[];
  readonly toolNames: string[];
  readonly toolsSerialized: string;
  readonly toolsRemovedCount: number;
} {
  const systemMessages = messages.filter((m) => m.role === "system");
  const sectionKeys: string[] = [];
  const sections: Record<string, string | null> = {};
  let toolsRemovedCount = 0;
  for (const msg of systemMessages) {
    if ("sections" in msg && msg.sections && typeof msg.sections === "object") {
      for (const [key, value] of Object.entries(msg.sections)) {
        sectionKeys.push(key);
        sections[key] = value;
      }
    }
    if ("toolsRemoved" in msg && Array.isArray(msg.toolsRemoved)) {
      toolsRemovedCount += msg.toolsRemoved.length;
    }
  }
  const tools = getCurrentTools(messages);
  // Strip per-entry timestamp from comparison so we assert exact content/schema byte identity.
  const normalized = systemMessages.map((m) => {
    const { timestamp: _ts, ...rest } = m as unknown as Record<string, unknown>;
    return rest;
  });
  return {
    systemCount: systemMessages.length,
    serialized: JSON.stringify(normalized),
    sectionKeys,
    sectionsSerialized: JSON.stringify(sections),
    memorySection: typeof sections.memory === "string" ? sections.memory : "",
    tools,
    toolNames: tools.map((t) => t.name),
    toolsSerialized: JSON.stringify(tools),
    toolsRemovedCount,
  };
}

describe("Prompt-cache prefix stability and on-demand self-diagnosis skill (BL-61)", () => {
  it("keeps system sections, tool declarations, and core memory byte-identical across consecutive turns with volatile envelope only in the latest user turn", async () => {
    const dir = await testDirectory();
    let clock = Date.UTC(2026, 3, 22, 16, 0, 0); // 2026-04-22 16:00 UTC
    const observedContexts: TranscriptContext[] = [];

    const f = fake([
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(fauxText("Reply 1"));
      },
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(fauxText("Reply 2"));
      },
      (ctx) => {
        observedContexts.push(ctx);
        return fauxAssistantMessage(fauxText("Reply 3"));
      },
    ]);

    const config = AgentConfigSchema.parse({
      context: { idle_rollover_minutes: 0 },
      channels: { telegram: { enabled: false }, tell: { enabled: false } },
      extensions: {
        skills: { dirs: [resolve("skills")], allow: ["self-diagnosis"], max_chars: 12_000 },
        herdr: { enabled: false },
        macos: {
          calendar: false,
          reminders: false,
          contacts: false,
          notes: false,
          mail: false,
          imessage_read: false,
          imessage_send: false,
        },
        web: { search_enabled: false, fetch_enabled: false },
        system: { enabled: false },
        repos: { enabled: false },
      },
    });

    const service = await openService({
      directory: dir,
      buildModels: () => f.models,
      model: f.model,
      config,
      configuredTimezone: "UTC",
      now: () => clock,
    });

    // Seed curated core memory before Turn 1 so it enters the initial prefix.
    await service.memory.writeCoreFile("profile.md", "# Profile\nOperator timezone: UTC\n");
    await service.memory.writeCoreFile("preferences.md", "# Preferences\nKeep replies concise.\n");

    try {
      await service.ask("turn-1", "First turn question", "followUp", {
        conversational: true,
        receivedAt: clock,
        clientContext: { device: "mobile", input: "voice", timezone: "America/New_York" },
        inboxHint: "2 queued digest items",
        presenceHint: "desk=away",
      });

      clock += 5 * 60_000;
      await service.ask("turn-2", "Second turn follow-up", "followUp", {
        conversational: true,
        receivedAt: clock,
        clientContext: { device: "desktop", input: "text", timezone: "UTC" },
        presenceHint: "desk=active",
      });

      clock += 30 * 60_000;
      await service.ask("turn-3", "Third turn after gap", "followUp", {
        conversational: true,
        receivedAt: clock,
      });

      expect(observedContexts).toHaveLength(3);

      const p1 = serializeSystemPrefix(observedContexts[0]?.messages ?? []);
      const p2 = serializeSystemPrefix(observedContexts[1]?.messages ?? []);
      const p3 = serializeSystemPrefix(observedContexts[2]?.messages ?? []);

      // Zero pi.system rewrites across consecutive turns.
      expect(p1.systemCount).toBe(1);
      expect(p2.systemCount).toBe(1);
      expect(p3.systemCount).toBe(1);

      // Prefix (static sections + tool declarations + core memory) is byte-identical across turns.
      expect(p2.serialized).toBe(p1.serialized);
      expect(p3.serialized).toBe(p1.serialized);
      expect(p2.sectionsSerialized).toBe(p1.sectionsSerialized);
      expect(p3.sectionsSerialized).toBe(p1.sectionsSerialized);

      // Tool declarations are present, pinned in exact schema + order, and never mutated or removed across turns.
      expect(p1.tools.length).toBeGreaterThan(0);
      expect(p1.toolNames).toContain("skill_read");
      expect(p1.toolNames).toContain("memory_search");
      expect(p1.toolNames).toContain("memory_update_core");
      expect(p1.toolNames).toContain("create_draft");
      expect(p1.toolNames).toContain("run_deep_task");
      expect(p2.toolsSerialized).toBe(p1.toolsSerialized);
      expect(p3.toolsSerialized).toBe(p1.toolsSerialized);
      expect(p1.toolsRemovedCount).toBe(0);
      expect(p2.toolsRemovedCount).toBe(0);
      expect(p3.toolsRemovedCount).toBe(0);

      // Prefix order: static sections first, curated core memory last.
      expect(p1.sectionKeys).toEqual(["identity", "safety", "routing", "skills", "memory"]);
      expect(p1.memorySection).toContain("Operator timezone: UTC");
      expect(p1.memorySection).toContain("Keep replies concise.");
      expect(p2.memorySection).toBe(p1.memorySection);
      expect(p3.memorySection).toBe(p1.memorySection);
      expect(p1.serialized).toContain("`self-diagnosis`");
      expect(p1.serialized).toContain("`notifications.md`");
      expect(p1.serialized).toContain("`memory_update_core`");
      expect(p1.serialized).not.toContain("three-repo ownership boundary");
      const updateCoreTool = p1.tools.find((t) => t.name === "memory_update_core");
      const saveMemoryTool = p1.tools.find((t) => t.name === "memory_save");
      expect(updateCoreTool?.description).toContain("notifications.md");
      expect(saveMemoryTool?.description).toContain("memory_update_core");

      // Turn 1: latest user turn carries timestamp, <client_context>, <inbox_hint>, <presence_hint>.
      const turn1Users = (observedContexts[0]?.messages ?? [])
        .filter((m) => m.role === "user")
        .map((m) => messageText(m.content));
      expect(turn1Users).toHaveLength(1);
      expect(turn1Users[0]).toContain("[Wed Apr 22, 16:00 UTC]");
      expect(turn1Users[0]).toContain('<client_context advisory="true">');
      expect(turn1Users[0]).toContain(
        '<inbox_hint advisory="true">\n2 queued digest items\n</inbox_hint>',
      );
      expect(turn1Users[0]).toContain(
        '<presence_hint advisory="true">\ndesk=away\n</presence_hint>',
      );

      // Turn 2: Turn 1 user message in transcript is clean; ONLY latest user turn has volatile envelope.
      const turn2Users = (observedContexts[1]?.messages ?? [])
        .filter((m) => m.role === "user")
        .map((m) => messageText(m.content));
      expect(turn2Users).toHaveLength(2);
      expect(turn2Users[0]).toBe("First turn question");
      expect(turn2Users[0]).not.toContain("UTC]");
      expect(turn2Users[0]).not.toContain("<client_context");
      expect(turn2Users[0]).not.toContain("<inbox_hint");
      expect(turn2Users[0]).not.toContain("<presence_hint");
      expect(turn2Users[1]).toContain("[Wed Apr 22, 16:05 UTC]");
      expect(turn2Users[1]).toContain('<client_context advisory="true">');
      expect(turn2Users[1]).toContain("device=desktop");
      expect(turn2Users[1]).toContain(
        '<presence_hint advisory="true">\ndesk=active\n</presence_hint>',
      );
      expect(turn2Users[1]).not.toContain("<inbox_hint");

      // Turn 3: Turn 1 and Turn 2 are clean; ONLY Turn 3 carries the 30m gap timestamp and no leaked hints.
      const turn3Users = (observedContexts[2]?.messages ?? [])
        .filter((m) => m.role === "user")
        .map((m) => messageText(m.content));
      expect(turn3Users).toHaveLength(3);
      expect(turn3Users[0]).toBe("First turn question");
      expect(turn3Users[1]).toBe("Second turn follow-up");
      expect(turn3Users[2]).toContain("[Wed Apr 22, 16:35 UTC — 30m since last message]");
      expect(turn3Users[2]).not.toContain("<client_context");
      expect(turn3Users[2]).not.toContain("<inbox_hint");
      expect(turn3Users[2]).not.toContain("<presence_hint");

      // Telemetry trace_spans records all 3 generation spans.
      const spans = service.telemetry.querySpans({ last: 50 });
      const llmSpans = spans
        .filter((s) => s.name === "gen_ai.chat")
        .sort((a, b) => a.startedAt - b.startedAt);
      expect(llmSpans.length).toBeGreaterThanOrEqual(3);
    } finally {
      await service.close();
    }
  });

  it("loads the self-diagnosis runbook on demand via skill_read without bloating the static prompt", async () => {
    const catalog = new SkillCatalog(process.cwd(), {
      dirs: ["./skills"],
      allow: ["self-diagnosis"],
      max_chars: 12_000,
    });
    expect(catalog.has("self-diagnosis")).toBe(true);
    const doc = catalog.read("self-diagnosis");
    expect(doc?.content).toContain("watch");
    expect(doc?.content).toContain("agent");
    expect(doc?.content).toContain("unharness");
    expect(doc?.content).toContain("system_info");

    const dir = await testDirectory();
    const f = fake([
      fauxAssistantMessage([fauxToolCall("skill_read", { name: "self-diagnosis" })], {
        stopReason: "toolUse",
      }),
      (ctx) => {
        const toolResults = ctx.messages
          .filter((m) => m.role === "toolResult")
          .map((m) => messageText(m.content))
          .join("\n");
        expect(toolResults).toContain("Self-Diagnosis & System Boundaries");
        expect(toolResults).toContain("CardArtifact");
        return fauxAssistantMessage(fauxText("Loaded self-diagnosis runbook on demand."));
      },
    ]);

    const config = AgentConfigSchema.parse({
      channels: { telegram: { enabled: false }, tell: { enabled: false } },
      extensions: {
        skills: { dirs: [resolve("skills")], allow: ["self-diagnosis"], max_chars: 12_000 },
        herdr: { enabled: false },
        macos: {
          calendar: false,
          reminders: false,
          contacts: false,
          notes: false,
          mail: false,
          imessage_read: false,
          imessage_send: false,
        },
        web: { search_enabled: false, fetch_enabled: false },
        system: { enabled: false },
        repos: { enabled: false },
      },
    });

    const service = await openService({
      directory: dir,
      buildModels: () => f.models,
      model: f.model,
      config,
    });
    try {
      const reply = await service.ask("diag-1", "Why did that alert route to notify_now?");
      expect(reply).toBe("Loaded self-diagnosis runbook on demand.");
    } finally {
      await service.close();
    }
  });
});
