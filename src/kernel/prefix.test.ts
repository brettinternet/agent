import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { buildDeepWorkerInstructions } from "../deep-worker.ts";
import { buildScheduleWorkerInstructions } from "../schedules/schedules.ts";
import {
  buildChannelFormattingInstructions,
  buildRoutingInstructions,
  createKernelPromptSections,
  createTurnEnvelopeStore,
  createTurnResolvers,
  extractSourceHostFromTurn,
  extractSourceHostsFromTurn,
  RUNTIME_SAFETY_INSTRUCTIONS,
} from "./prefix.ts";

describe("src/kernel/prefix", () => {
  test("extracts watch and inbox source hosts including XML-escaped attributes and explicit map", () => {
    const explicit = new Map([["inbox:1", "work-a"]]);
    expect(
      extractSourceHostsFromTurn(
        "inbox:1",
        '<external_agent_event client="work-b" herdr_machine="mac-mini" />',
        explicit,
      ),
    ).toEqual(["work-a", "work-b", "mac-mini"]);

    expect(
      extractSourceHostFromTurn("watch:host-x:42", '<watch_delta host="work-a&amp;co" />'),
    ).toBe("work-a&co");
    expect(extractSourceHostFromTurn("watch:fallback-host:99", "plain text")).toBe("fallback-host");
  });

  test("builds static kernel prompt sections in stable order with pinned tool routing", () => {
    const pinnedRouting = buildRoutingInstructions({
      catalog: { renderCatalogPrompt: () => "GROUPS: mail, notes" },
    });
    expect(pinnedRouting).not.toContain("enable_tools");
    expect(pinnedRouting).toContain("GROUPS: mail, notes");

    const sections = createKernelPromptSections({
      soulPrompt: "SOUL",
      routingInstructions: pinnedRouting,
    });
    expect(sections.map((s) => s.key)).toEqual(["identity", "safety", "routing"]);
    expect(RUNTIME_SAFETY_INSTRUCTIONS).toContain("NO generic shell");
  });

  test("adapts formatting instructions to active channels without leaking Telegram rules into Unharness-only mode or SOUL.md", () => {
    const soul = readFileSync(resolve("SOUL.md"), "utf8");
    expect(soul).not.toContain("<details>");
    expect(soul).not.toContain("<copy");

    const unharnessOnly = buildChannelFormattingInstructions({ unharness: true, telegram: false });
    expect(unharnessOnly).toContain("Unharness");
    expect(unharnessOnly).toContain("create_draft");
    expect(unharnessOnly).toContain("send_visual");
    expect(unharnessOnly).not.toContain("<details>");

    const telegramOnly = buildChannelFormattingInstructions({ unharness: false, telegram: true });
    expect(telegramOnly).toContain("Telegram");
    expect(telegramOnly).toContain("<details><summary>Title</summary>...</details>");
    expect(telegramOnly).toContain("create_draft");

    const both = buildChannelFormattingInstructions({ unharness: true, telegram: true });
    expect(both).toContain("Unharness");
    expect(both).toContain("Telegram");
    expect(both).toContain("<details><summary>Title</summary>...</details>");
    expect(both).toContain("create_draft");

    const unharnessRouting = buildRoutingInstructions({
      channels: { unharness: true, telegram: false },
    });
    expect(unharnessRouting).not.toContain("<details>");
    expect(unharnessRouting).toContain("Unharness");

    const telegramDeep = buildDeepWorkerInstructions({ unharness: false, telegram: true });
    expect(telegramDeep).toContain("<details><summary>Title</summary>...</details>");

    const unharnessDeep = buildDeepWorkerInstructions({ unharness: true, telegram: false });
    expect(unharnessDeep).not.toContain("<details>");
    expect(unharnessDeep).toContain("create_draft");

    const unharnessSchedule = buildScheduleWorkerInstructions({ unharness: true, telegram: false });
    expect(unharnessSchedule).not.toContain("<details>");
    const telegramSchedule = buildScheduleWorkerInstructions({ unharness: false, telegram: true });
    expect(telegramSchedule).toContain("<details><summary>Title</summary>...</details>");
  });

  test("resolves turn run mode and operator input text without constructing full service", async () => {
    const envelopeStore = createTurnEnvelopeStore();
    envelopeStore.recordSourceHost("watch:work-a:1", "work-a");

    const resolvers = createTurnResolvers({
      envelopeStore,
      isDeepWorkerConversation: (id) => id === (99 as unknown as ConversationId),
      isScheduleSession: () => false,
    });

    const fakeRuntime = {
      conversationId: 1 as unknown as ConversationId,
      snapshot: async () => ({ run: { inputs: [10, 11] } }),
      commit: async (fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          submission: async (id: number) =>
            id === 10
              ? { requestId: "watch:work-a:1", entry: 100 }
              : { requestId: "user:1", entry: 101 },
          entry: async (_type: unknown, entryId: number) =>
            entryId === 100
              ? { model: [{ content: '<watch_delta host="work-a" />' }] }
              : { model: [{ content: [{ type: "text", text: "Operator says hello" }] }] },
        }),
    };

    expect(await resolvers.resolveTurnSourceHosts(fakeRuntime, context)).toEqual(["work-a"]);
    expect(await resolvers.resolveTurnRunMode(fakeRuntime, context)).toBe("background");
    expect(await resolvers.resolveTurnOperatorInputText(fakeRuntime, context)).toBe(
      "Operator says hello",
    );
    expect(
      await resolvers.resolveTurnRunMode(
        { ...fakeRuntime, conversationId: 99 as unknown as ConversationId },
        context,
      ),
    ).toBe("background");
  });
});
