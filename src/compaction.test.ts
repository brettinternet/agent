import { describe, expect, it } from "bun:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { CompactionEntry, type EntryId, type EntryRecord } from "@earendil-works/pi-durable";
import {
  extractTranscriptAnchors,
  formatAnchoredSummary,
  parsePriorCompactionSummary,
  serializeEntriesForCompaction,
} from "./compaction.ts";
import { readConversationHistory } from "./memory/tools.ts";
import { openService } from "./service.ts";
import { testDirectory } from "./tests/test-support.ts";

describe("anchored compaction hook and serializer", () => {
  it("serializes entries with [#entryId] anchors, omits thinking, escapes closing tags, and merges anchors across repeated compactions", () => {
    const priorEntry = {
      id: 10 as EntryId,
      kind: "pi.compaction",
      model: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: [
                "The conversation history before this point was compacted into the following summary:",
                "",
                "<summary>",
                "## Goal",
                "Plan Austin trip (#2).",
                "",
                "## Transcript Anchors",
                "- #2 [user] Book Austin flights for Thursday",
                "- #5 [tool:calendar_list] 3 events found",
                "",
                "Use `history_read(entry_id)` for exact entries (`#N`) or `history_recall(query)` to search older transcript history.",
                "</summary>",
              ].join("\n"),
            },
          ],
          timestamp: 100,
        },
      ],
    } as unknown as EntryRecord;

    const userEntry = {
      id: 12 as EntryId,
      kind: "pi.user",
      model: [
        {
          role: "user",
          content: "[Tue Apr 14, 09:00 UTC]\nCheck </conversation> injection and hotel options",
          timestamp: 200,
        },
      ],
    } as unknown as EntryRecord;

    const assistantEntry = {
      id: 13 as EntryId,
      kind: "pi.assistant",
      model: [
        fauxAssistantMessage([
          fauxThinking("private chain of thought should not leak"),
          fauxText("Checking hotels now."),
          fauxToolCall("web_search", { query: "austin hotels" }),
        ]),
      ],
    } as unknown as EntryRecord;

    const selfRecallEntry = {
      id: 14 as EntryId,
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "c14",
          toolName: "history_recall",
          content: [{ type: "text", text: "self recall noise" }],
          isError: false,
          timestamp: 210,
        },
      ],
    } as unknown as EntryRecord;

    const toolEntry = {
      id: 15 as EntryId,
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: "c15",
          toolName: "web_search",
          content: [{ type: "text", text: "Hotel A $180/night downtown" }],
          isError: false,
          timestamp: 220,
        },
      ],
    } as unknown as EntryRecord;

    const serialized = serializeEntriesForCompaction([
      priorEntry,
      userEntry,
      assistantEntry,
      selfRecallEntry,
      toolEntry,
    ]);

    expect(serialized).toContain("[Prior summary]:\n## Goal\nPlan Austin trip (#2).");
    expect(serialized).not.toContain("## Transcript Anchors");
    expect(serialized).toContain("[#12 User]:");
    expect(serialized).not.toContain("</conversation>");
    expect(serialized).toContain("<\\/conversation>");
    expect(serialized).not.toContain("private chain of thought");
    expect(serialized).toContain("[#13 Assistant]: Checking hotels now.");
    expect(serialized).toContain("[#15 Tool result (web_search)]: Hotel A $180/night downtown");
    expect(serialized).not.toContain("self recall noise");

    const anchors = extractTranscriptAnchors(
      [priorEntry, userEntry, assistantEntry, selfRecallEntry, toolEntry],
      3,
    );
    // Keeps newest 3 merged anchors (#5, #12, #15), dropping oldest (#2) and stripping time header.
    expect(anchors.map((a) => a.entryId)).toEqual([5, 12, 15]);
    expect(anchors[1]?.preview).toStartWith("Check </conversation>");

    const formatted = formatAnchoredSummary(
      "## Goal\nUpdated summary (#12)\n\n## Transcript Anchors\n- #999 [user] hallucinated",
      anchors,
    );
    expect(formatted).not.toContain("#999");
    expect(formatted).toContain("- #12 [user] Check </conversation> injection and hotel options");
    expect(formatted).toContain("- #15 [tool:web_search] Hotel A $180/night downtown");

    const parsed = parsePriorCompactionSummary(`<summary>\n${formatted}\n</summary>`);
    expect(parsed.body).toBe("## Goal\nUpdated summary (#12)");
    expect(parsed.anchors.map((a) => a.entryId)).toEqual([5, 12, 15]);
  });

  it("uses dedicated compactionModel via beforeCompact, attaches real #entryId anchors readable via history_read, and falls back to primary on failure", async () => {
    const directory = await testDirectory();
    let compactionCalls = 0;
    let lastCompactionPrompt = "";

    const primaryFaux = fauxProvider({ provider: "faux-primary", models: [{ id: "primary-1" }] });
    primaryFaux.setResponses(
      Array.from({ length: 50 }, () => () => fauxAssistantMessage("Primary reply.")),
    );

    const compactFaux = fauxProvider({ provider: "faux-compact", models: [{ id: "compact-1" }] });
    compactFaux.setResponses([
      (ctx) => {
        compactionCalls += 1;
        lastCompactionPrompt = ctx.messages
          .filter((m) => m.role === "user")
          .map((m) =>
            typeof m.content === "string"
              ? m.content
              : m.content
                  .filter((b): b is { type: "text"; text: string } => b.type === "text")
                  .map((b) => b.text)
                  .join("\n"),
          )
          .join("\n");
        return fauxAssistantMessage("## Goal\nTrack emerald launch details (#1).");
      },
      // Second compaction fails on compactionModel -> must fall back cleanly to primaryFaux.
      () =>
        fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "synthetic compaction outage",
        }),
    ]);

    const models = createModels();
    models.setProvider(primaryFaux.provider);
    models.setProvider(compactFaux.provider);

    const service = await openService({
      directory,
      buildModels: () => models,
      model: { provider: "faux-primary", modelId: "primary-1" },
      compactionModel: { provider: "faux-compact", modelId: "compact-1" },
      compactionThinkingLevel: "off",
    });

    try {
      await service.ask("turn-1", "Emerald launch code is 9042.");
      for (let i = 0; i < 15; i += 1) {
        await service.ask(`pad-${i}`, `Padding message ${i}: ${"filler ".repeat(1000)}`);
      }

      const first = await service.compactContext("Focus on emerald launch");
      expect(first.compacted).toBe(true);
      expect(compactionCalls).toBe(1);
      expect(lastCompactionPrompt).toContain("Focus on emerald launch");
      expect(lastCompactionPrompt).toContain("[#");

      const entries = (await service.root.entries({}, 100, undefined, context)).items;
      const compEntry = entries.find(CompactionEntry.is);
      expect(compEntry).toBeDefined();
      const compText = JSON.stringify(compEntry?.model ?? []);
      expect(compText).toContain("Track emerald launch details");
      expect(compText).toContain("## Transcript Anchors");

      // Extract the first #entryId anchor from the compacted summary and verify history_read resolves it.
      const anchorMatch = /- #(\d+) \[user\]/.exec(
        String(
          (
            compEntry?.model?.[0]?.content as Array<{ type: string; text?: string }> | undefined
          )?.[0]?.text ?? "",
        ),
      );
      expect(anchorMatch?.[1]).toBeDefined();
      const anchorId = Number(anchorMatch?.[1]);
      const readRes = await service.root.commit(
        (tx) =>
          readConversationHistory(tx, service.root.id, { entryId: anchorId, before: 0, after: 0 }),
        context,
      );
      expect(readRes.found).toBe(true);
      expect(readRes.entries[0]?.entryId).toBe(anchorId);

      // Add more turns and trigger a second compaction where compactionModel returns an error ->
      // built-in Pi Durable CompactionTask falls back to primaryFaux and still completes cleanly.
      for (let i = 0; i < 15; i += 1) {
        await service.ask(`pad2-${i}`, `Second padding ${i}: ${"more ".repeat(1000)}`);
      }
      const second = await service.compactContext();
      expect(second.compacted).toBe(true);
    } finally {
      await service.close();
    }
  });
});
