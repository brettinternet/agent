import { describe, expect, test } from "bun:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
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

  test("builds static kernel prompt sections in stable order and conditionally appends lazy catalog", () => {
    const lazyRouting = buildRoutingInstructions({
      lazyLoading: true,
      catalog: { renderCatalogPrompt: () => "GROUPS: mail, notes" },
    });
    expect(lazyRouting).toContain("enable_tools");
    expect(lazyRouting).toContain("GROUPS: mail, notes");

    const pinnedRouting = buildRoutingInstructions({
      lazyLoading: false,
      catalog: { renderCatalogPrompt: () => "GROUPS: mail, notes" },
    });
    expect(pinnedRouting).not.toContain("enable_tools");

    const sections = createKernelPromptSections({
      soulPrompt: "SOUL",
      routingInstructions: pinnedRouting,
    });
    expect(sections.map((s) => s.key)).toEqual(["identity", "safety", "routing"]);
    expect(RUNTIME_SAFETY_INSTRUCTIONS).toContain("NO generic shell");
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
