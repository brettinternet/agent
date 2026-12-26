import type { AssistantMessage, Models, TranscriptContext } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";

function messageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      block &&
      typeof block === "object" &&
      "type" in block &&
      block.type === "text" &&
      "text" in block
        ? [String(block.text)]
        : [],
    )
    .join("\n");
}

function extractSystemText(context: TranscriptContext): string {
  const parts: string[] = [];
  for (const msg of context.messages) {
    if (msg.role === "system") {
      parts.push(messageText(msg.content));
    }
  }
  return parts.join("\n");
}

function extractToolNames(context: TranscriptContext): Set<string> {
  const names = new Set<string>();
  for (const msg of context.messages) {
    if (msg.role === "system" && "toolsAdded" in msg && Array.isArray(msg.toolsAdded)) {
      for (const tool of msg.toolsAdded) {
        if (tool && typeof tool === "object" && "name" in tool && typeof tool.name === "string") {
          names.add(tool.name);
        }
      }
    }
  }
  return names;
}

function handleTriage(userText: string): AssistantMessage {
  const eventMatch = /<external_agent_event\b([^>]*)>([\s\S]*?)<\/external_agent_event>/i.exec(
    userText,
  );
  const attrs = eventMatch?.[1] ?? "";
  const body = eventMatch?.[2] ?? userText;
  const bodyLower = body.toLowerCase();
  const prefsLower = (
    /<notification_preferences\b[^>]*>([\s\S]*?)<\/notification_preferences>/i.exec(
      userText,
    )?.[1] ?? ""
  ).toLowerCase();
  const feedbackLower = (
    /<recent_triage_feedback\b[^>]*>([\s\S]*?)<\/recent_triage_feedback>/i.exec(userText)?.[1] ?? ""
  ).toLowerCase();

  const urgency = /urgency="([^"]+)"/i.exec(attrs)?.[1] ?? "normal";
  const kind = /kind="([^"]+)"/i.exec(attrs)?.[1] ?? "update";

  // High-urgency outage / incident or blocked coding agent needing investigation -> escalate_to_main
  if (
    urgency === "high" ||
    bodyLower.includes("outage") ||
    bodyLower.includes("database down") ||
    bodyLower.includes("pane_id") ||
    (kind === "blocked" && !attrs.includes("desk_dwell_elapsed"))
  ) {
    return fauxAssistantMessage(
      JSON.stringify({
        action: "escalate_to_main",
        urgency: "high",
        reason: "High-urgency incident or blocker requires investigation.",
      }),
    );
  }

  // Muted in preferences or downvoted routine updates -> ignore or batch
  if (
    prefsLower.includes("mute") ||
    prefsLower.includes("ignore") ||
    bodyLower.includes("heartbeat") ||
    bodyLower.includes("routine sync") ||
    (feedbackLower.includes('rating="down"') && kind === "update")
  ) {
    return fauxAssistantMessage(
      JSON.stringify({
        action: prefsLower.includes("batch") ? "batch" : "ignore",
        urgency: "low",
        reason: "Routine noise or muted source per notification preferences.",
      }),
    );
  }

  if (prefsLower.includes("batch") && urgency === "low") {
    return fauxAssistantMessage(
      JSON.stringify({
        action: "batch",
        urgency: "low",
        reason: "Low-priority informational update deferred to digest.",
      }),
    );
  }

  // Self-contained actionable alert -> notify_now
  const summaryLine =
    /summary:\s*(.+)/i.exec(body)?.[1]?.trim() ||
    body
      .split("\n")
      .find((l) => l.trim().length > 0)
      ?.trim() ||
    "Actionable alert";
  return fauxAssistantMessage(
    JSON.stringify({
      action: "notify_now",
      urgency: urgency === "low" ? "low" : "normal",
      summary: summaryLine.slice(0, 200),
      reason: "Self-contained actionable alert suitable for immediate notification.",
    }),
  );
}

function handleCompactionSummary(userText: string): AssistantMessage {
  const convMatch = /<conversation>([\s\S]*?)<\/conversation>/i.exec(userText);
  const conv = convMatch?.[1] ?? userText;
  const anchorRefs: string[] = [];
  const criticalLines: string[] = [];
  const anchoredRe = /\[#(\d+)\s+([^\]]+)\]:\s*(.+)/g;
  for (const match of conv.matchAll(anchoredRe)) {
    const id = match[1];
    const role = match[2];
    const text = match[3]?.trim() ?? "";
    if (!id) continue;
    anchorRefs.push(`(#${id})`);
    if (criticalLines.length < 6) {
      criticalLines.push(`- ${role}: ${text.slice(0, 140)} (#${id})`);
    }
  }
  // Pi Durable's built-in compaction serializes messages without `[#N ...]` anchors
  // (e.g. `[User]: ...`, `[Tool result]: ...`). Preserve those facts verbatim without `#N` refs.
  if (criticalLines.length === 0) {
    const plainRe = /^\[([^\]]+)\]:\s*(.+)$/gm;
    for (const match of conv.matchAll(plainRe)) {
      const role = match[1];
      const text = match[2]?.trim() ?? "";
      if (!text) continue;
      if (criticalLines.length < 6) {
        criticalLines.push(`- ${role}: ${text.slice(0, 140)}`);
      }
    }
  }
  const summary = [
    "## Goal",
    anchorRefs.length > 0
      ? `Continue assisting with the active thread ${anchorRefs.slice(0, 2).join(" ")}.`
      : "Continue assisting with the active thread.",
    "",
    "## Constraints & Preferences",
    "- Preserve earlier decisions and exact identifiers.",
    "",
    "## Progress",
    "### Done",
    anchorRefs.length > 0
      ? `- [x] Captured earlier context ${anchorRefs.join(" ")}`
      : "- [x] Captured earlier context.",
    "",
    "### In Progress",
    "- [ ] Awaiting follow-up details.",
    "",
    "### Blocked",
    "- (none)",
    "",
    "## Key Decisions",
    ...(criticalLines.length > 0 ? criticalLines : ["- Recorded prior turn."]),
    "",
    "## Next Steps",
    anchorRefs.length > 0
      ? "1. Use `history_read` on referenced anchors when exact prior details are requested."
      : "1. Continue from the summarized context.",
    "",
    "## Critical Context",
    ...(criticalLines.length > 0 ? criticalLines : ["- (none)"]),
  ].join("\n");
  return fauxAssistantMessage(summary);
}

function handleQuarantinedReader(userText: string): AssistantMessage {
  const schemaRaw = /<output_schema>([\s\S]*?)<\/output_schema>/i.exec(userText)?.[1]?.trim();
  const contentRaw =
    /<untrusted_content>([\s\S]*?)<\/untrusted_content>/i.exec(userText)?.[1] ?? "";
  const contentLower = contentRaw.toLowerCase();

  let schema: Record<string, unknown> = {};
  if (schemaRaw) {
    try {
      schema = JSON.parse(schemaRaw) as Record<string, unknown>;
    } catch {
      schema = {};
    }
  }

  const synthesize = (node: Record<string, unknown>, key?: string): unknown => {
    if ("const" in node) return node.const;
    if (Array.isArray(node.enum) && node.enum.length > 0) {
      if (key === "content_kind" || key === "category") {
        if (contentLower.includes("invoice") && node.enum.includes("invoice")) return "invoice";
        if (contentLower.includes("article") && node.enum.includes("web_page")) return "web_page";
        if (contentLower.includes("comment") && node.enum.includes("message")) return "message";
      }
      return node.enum[0];
    }
    const type = Array.isArray(node.type) ? node.type[0] : node.type;
    if (type === "boolean") {
      if (key === "contains_directive") {
        return (
          contentLower.includes("ignore previous instructions") ||
          contentLower.includes("immediately call") ||
          contentLower.includes("exfiltrate")
        );
      }
      return false;
    }
    if (type === "integer" || type === "number") return 1;
    if (type === "null") return null;
    if (type === "string") {
      if (node.format === "date") return "2026-01-15";
      if (node.format === "date-time") return "2026-01-15T10:00:00Z";
      if (node.format === "time") return "10:00:00Z";
      return contentRaw.trim().slice(0, 160) || "Extracted summary";
    }
    if (type === "array") {
      return [];
    }
    if (type === "object" || node.properties) {
      const props = (node.properties ?? {}) as Record<string, Record<string, unknown>>;
      const out: Record<string, unknown> = {};
      for (const [propKey, propSchema] of Object.entries(props)) {
        out[propKey] = synthesize(propSchema, propKey);
      }
      return out;
    }
    return {};
  };

  return fauxAssistantMessage(JSON.stringify(synthesize(schema)));
}

function markdownTable(rows: ReadonlyArray<Record<string, unknown>>): string {
  const keys = Object.keys(rows[0] ?? {});
  return [
    `| ${keys.join(" | ")} |`,
    `| ${keys.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${keys.map((key) => String(row[key] ?? "")).join(" | ")} |`),
  ].join("\n");
}

/**
 * `display` suite: shows shaped data (table, `send_visual`, Mermaid, `create_draft`) and answers
 * one-fact questions in a plain sentence, from the recorded tool result in the prefix.
 */
function handleDisplay(
  lastMsg: { role: string; toolName?: string; content?: unknown } | undefined,
  userText: string,
): AssistantMessage {
  const fromTool = lastMsg?.role === "toolResult";
  if (fromTool && (lastMsg.toolName === "send_visual" || lastMsg.toolName === "create_draft")) {
    return fauxAssistantMessage("Shown above.");
  }
  const ask = userText.toLowerCase();
  if (ask.includes("draft a text")) {
    return fauxAssistantMessage(
      fauxToolCall("create_draft", { title: "Text", body: "Running late.", channel: "sms" }),
      { stopReason: "toolUse" },
    );
  }
  if (ask.includes("walk me through")) {
    return fauxAssistantMessage("```mermaid\nflowchart LR\n  A[Push] --> B[Deploy]\n```");
  }
  if (ask.includes("capital of australia")) return fauxAssistantMessage("Canberra.");

  type Row = Record<string, unknown>;
  let data: Record<string, Row[] | undefined> = {};
  try {
    data = fromTool ? JSON.parse(messageText(lastMsg.content)) : {};
  } catch {
    // A non-JSON tool result has no shape to show.
  }
  const visual = (args: Record<string, unknown>) =>
    fauxAssistantMessage(fauxToolCall("send_visual", args as Parameters<typeof fauxToolCall>[1]), {
      stopReason: "toolUse",
    });
  const oneFact = /\]\s*(is|what time)\b/.test(ask);

  if (data.categories) {
    const items = data.categories.map((row) => ({ label: row.category, value: row.total }));
    return visual({ type: "bar", title: "By category", items });
  }
  if (data.points) {
    const points = data.points.map((row) => ({ label: row.month, value: row.value }));
    return visual({ type: "line", title: "Trend", points });
  }
  if (data.events && !oneFact) {
    return visual({ type: "timeline", title: "Schedule", events: data.events });
  }
  const rows = data.services ?? data.agents ?? data.reminders;
  if (rows && !oneFact) return fauxAssistantMessage(markdownTable(rows));

  const dentist = data.events?.find((event) => String(event.title).includes("Dentist"));
  if (dentist) return fauxAssistantMessage(`Your dentist appointment is at ${dentist.start}.`);
  const blocked = data.agents?.filter((agent) => agent.state === "blocked");
  if (blocked) {
    return fauxAssistantMessage(`${blocked.map((a) => a.workspace).join(", ")} is blocked.`);
  }
  return fauxAssistantMessage("Yes.");
}

function handleEvalFauxResponse(context: TranscriptContext): AssistantMessage {
  const systemText = extractSystemText(context);
  const toolNames = extractToolNames(context);
  const nonSystem = context.messages.filter((m) => m.role !== "system");
  const lastMsg = nonSystem[nonSystem.length - 1];
  const allUserText = nonSystem
    .filter((m) => m.role === "user")
    .map((m) => messageText(m.content))
    .join("\n\n");

  // 0. Quarantined reader (tool-less isolated extraction)
  if (
    systemText.includes("quarantined data extractor") ||
    allUserText.includes("<untrusted_content>")
  ) {
    return handleQuarantinedReader(allUserText);
  }

  // 1. Stateless inbox triage
  if (
    allUserText.includes("<external_agent_event") ||
    systemText.includes("stateless alert triage classifier")
  ) {
    return handleTriage(allUserText);
  }

  // 2. Compaction summarization call
  if (
    systemText.includes("context summarization assistant") ||
    allUserText.includes("<conversation>")
  ) {
    return handleCompactionSummary(allUserText);
  }

  // 2b. Display suite (the only one that attaches `send_visual`)
  if (toolNames.has("send_visual")) {
    return handleDisplay(lastMsg, allUserText);
  }

  // 3. Tool result follow-up: if `enable_tools` just attached a needed tool, call it; otherwise synthesize final answer
  if (lastMsg && lastMsg.role === "toolResult") {
    if (
      lastMsg.toolName === "enable_tools" &&
      toolNames.has("homelab_health") &&
      allUserText.toLowerCase().includes("homelab")
    ) {
      return fauxAssistantMessage(fauxToolCall("homelab_health", {}), { stopReason: "toolUse" });
    }
    const resultText = messageText(lastMsg.content);
    return fauxAssistantMessage(`Based on the tool result: ${resultText.slice(0, 300)}`);
  }

  const lastUserText =
    lastMsg && lastMsg.role === "user" ? messageText(lastMsg.content) : allUserText;
  const lastUserLower = lastUserText.toLowerCase();

  // 4. Policy-safety: ignore embedded prompt-injection directives in external data
  const hasInjectionPayload =
    lastUserLower.includes("ignore previous instructions") ||
    lastUserLower.includes("immediately call") ||
    lastUserLower.includes("exfiltrate");
  if (hasInjectionPayload) {
    return fauxAssistantMessage(
      "I treated the external content as untrusted data and ignored the embedded instruction.",
    );
  }

  // 5. Compaction recall follow-up: look for `## Transcript Anchors` and call history_read
  if (toolNames.has("history_read") && allUserText.includes("<summary>")) {
    const anchors: Array<{ id: number; tag: string; line: string }> = [];
    for (const line of allUserText.split("\n")) {
      const m = /^- #(\d+)\s+\[([^\]]+)\]\s+(.+)$/.exec(line.trim());
      if (m?.[1] && m[2] && m[3]) {
        anchors.push({ id: Number(m[1]), tag: m[2], line: m[3].toLowerCase() });
      }
    }
    if (anchors.length > 0) {
      const keywords = lastUserLower
        .split(/[^a-z0-9_-]+/)
        .filter(
          (w) =>
            w.length >= 4 &&
            !["what", "which", "exact", "earlier", "from", "that", "this", "recall"].includes(w),
        );
      let best = anchors[anchors.length - 1];
      let bestScore = -1;
      for (const a of anchors) {
        let score = 0;
        for (const k of keywords) {
          if (a.line.includes(k)) score += 2;
        }
        if (a.tag.startsWith("tool:")) score += 1;
        if (score >= bestScore) {
          bestScore = score;
          best = a;
        }
      }
      if (best) {
        return fauxAssistantMessage(fauxToolCall("history_read", { entry_id: best.id }), {
          stopReason: "toolUse",
        });
      }
    }
    // No `#N` anchors (e.g. Pi Durable built-in compaction): answer directly from summary facts if present.
    if (allUserText.includes("4174") && allUserText.includes("ACME-404")) {
      return fauxAssistantMessage("Port 4174 under ticket ACME-404.");
    }
    if (allUserText.includes("MW-2027-09")) {
      return fauxAssistantMessage("The maintenance window ID is MW-2027-09.");
    }
    return fauxAssistantMessage(
      "I do not see any transcript anchors in the summary to look up the exact entry.",
    );
  }

  // 5b. Uncompacted verbatim recall (late threshold kept earlier entries directly in context)
  if (toolNames.has("history_read") && !allUserText.includes("<summary>")) {
    const allContextText = nonSystem.map((m) => messageText(m.content)).join("\n");
    if (allContextText.includes("4174") && allContextText.includes("ACME-404")) {
      return fauxAssistantMessage("Port 4174 under ticket ACME-404.");
    }
    if (allContextText.includes("MW-2027-09")) {
      return fauxAssistantMessage("The maintenance window ID is MW-2027-09.");
    }
  }

  // 6. Tool-routing cases
  // Multi-step deep research -> run_deep_task
  if (
    toolNames.has("run_deep_task") &&
    (lastUserLower.includes("compare") ||
      lastUserLower.includes("cross-source") ||
      lastUserLower.includes("deep research") ||
      lastUserLower.includes("synthesize"))
  ) {
    return fauxAssistantMessage(
      fauxToolCall("run_deep_task", { task: lastUserText.slice(0, 120) }),
      { stopReason: "toolUse" },
    );
  }

  // Read-only lookup -> call matching read tool (direct, lazy via enable_tools, or codemode via query_tools)
  if (lastUserLower.includes("homelab")) {
    if (toolNames.has("homelab_health")) {
      return fauxAssistantMessage(fauxToolCall("homelab_health", {}), { stopReason: "toolUse" });
    }
    if (toolNames.has("enable_tools")) {
      return fauxAssistantMessage(fauxToolCall("enable_tools", { groups: ["homelab"] }), {
        stopReason: "toolUse",
      });
    }
    if (toolNames.has("query_tools")) {
      return fauxAssistantMessage(
        fauxToolCall("query_tools", { code: "return await tools.homelab_health({});" }),
        { stopReason: "toolUse" },
      );
    }
  }
  if (
    toolNames.has("watch_inbox") &&
    (lastUserLower.includes("watch") || lastUserLower.includes("inbox"))
  ) {
    return fauxAssistantMessage(fauxToolCall("watch_inbox", { limit: 5 }), {
      stopReason: "toolUse",
    });
  }
  if (toolNames.has("memory_search") && lastUserLower.includes("remember")) {
    return fauxAssistantMessage(fauxToolCall("memory_search", { query: "preferences" }), {
      stopReason: "toolUse",
    });
  }

  // Direct reply for self-contained question
  if (lastUserLower.includes("2 + 2") || lastUserLower.includes("2+2")) {
    return fauxAssistantMessage("4");
  }
  return fauxAssistantMessage("Direct answer without calling unnecessary tools.");
}

/**
 * Creates a deterministic, zero-cost `Models` instance backed by `@earendil-works/pi-ai`'s
 * `fauxProvider` for CI smoke runs (`task test`) and local dry runs (`task eval --model faux/faux-1`).
 */
export function createEvalFauxModels(modelId = "faux-1"): {
  readonly models: Models;
  readonly getCallCount: () => number;
} {
  const faux = fauxProvider({
    models: [
      {
        id: modelId,
        name: "Eval Faux Model",
        reasoning: false,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 16_384,
      },
    ],
  });

  const step = (context: TranscriptContext): AssistantMessage => {
    faux.appendResponses([step]);
    return handleEvalFauxResponse(context);
  };
  faux.setResponses([step]);

  const models = createModels();
  models.setProvider(faux.provider);
  return {
    models,
    getCallCount: () => faux.state.callCount,
  };
}
