import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  AssistantMessage,
  Context,
  Message,
  Models,
  ModelThinkingLevel,
  TextContent,
  Tool,
  ToolCall,
} from "@earendil-works/pi-ai";
import type { EntryRecord, ModelRef } from "@earendil-works/pi-durable";
import {
  bindReadOnlyCodemodeTools,
  type CodemodeBindableTool,
  runCodemodeScript,
  WorkerAdmissionPool,
} from "../src/codemode/runner.ts";
import {
  COMPACTION_SYSTEM_PROMPT,
  COMPACTION_USER_PROMPT,
  extractTranscriptAnchors,
  formatAnchoredSummary,
  serializeEntriesForCompaction,
} from "../src/compaction.ts";
import { AgentConfigSchema } from "../src/config.ts";
import { describeDeferredToolSupport } from "../src/models.ts";
import { PolicyGate } from "../src/policy/gate.ts";
import {
  AGENT_ATTRS,
  computeCacheHitRatio,
  extractCacheMissReason,
  GEN_AI_ATTRS,
  OTEL_GENAI_CONVENTION_VERSION,
  sanitizeErrorMessage,
  sanitizeSpanAttributes,
} from "../src/telemetry/conventions.ts";
import { BudgetExceededError, SpendGuard } from "../src/telemetry/spend-guard.ts";
import { SqliteTelemetryContext } from "../src/telemetry/sqlite-adapter.ts";
import { buildToolCatalog } from "../src/tool-groups.ts";
import { computeMetricWithSpread, percentile } from "./metrics.ts";
import { ReplayToolLayer } from "./replay-tools.ts";
import {
  type CompactionRecallEvalCase,
  type EvalCase,
  type MetricWithSpread,
  type ToolRoutingEvalCase,
  toPiMessages,
  toPiTools,
} from "./schema.ts";

export type ToolDispatchMode = "lazy" | "pinned" | "deferred" | "codemode";
export type CompactionMode = "custom" | "builtin";

export const TOOL_DISPATCH_ARMS: readonly ToolDispatchMode[] = [
  "lazy",
  "pinned",
  "deferred",
  "codemode",
];

export const COMPACTION_MODES: readonly CompactionMode[] = ["custom", "builtin"];

export const DEFAULT_COMPACTION_THRESHOLDS: readonly number[] = [0.5, 0.75, 0.9];

/**
 * Pi Durable's exact built-in compaction system & user prompts (from
 * `@earendil-works/pi-durable/dist/harness/compaction.js`) used for the `builtin`
 * no-hook benchmark arm.
 */
const BUILTIN_SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const BUILTIN_SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths, function names, and error messages.`;

const HISTORY_READ_TOOL: Tool = {
  name: "history_read",
  description: "Read the exact transcript entry by numeric entry_id (#N).",
  parameters: {
    type: "object",
    properties: {
      entry_id: { type: "number", description: "Numeric entry ID from transcript anchors." },
    },
    required: ["entry_id"],
  } as unknown as Tool["parameters"],
};

const ENABLE_TOOLS_TOOL: Tool = {
  name: "enable_tools",
  description:
    "Lazy-load one or more additional tool groups into this conversation for immediate use on the next step. Pass group IDs from the lazy tool catalog (e.g. ['homelab', 'comms', 'notes']) or ['all'].",
  parameters: {
    type: "object",
    properties: {
      groups: {
        type: "array",
        items: { type: "string" },
        description: "Tool group IDs to enable in this thread.",
      },
    },
    required: ["groups"],
  } as unknown as Tool["parameters"],
};

/**
 * Supplemental realistic background tools added to dispatch benchmark cases so
 * `lazy`, `pinned`, `deferred`, and `codemode` reflect realistic schema footprints.
 */
const BACKGROUND_CATALOG_TOOLS: readonly Tool[] = [
  {
    name: "homelab_health",
    description: "Check homelab service health across containers, drives, backups, and DNS.",
    parameters: { type: "object", properties: {} } as unknown as Tool["parameters"],
  },
  {
    name: "homelab_healthcheck_detail",
    description: "Inspect detailed flips and ping history for a specific homelab healthcheck.",
    parameters: {
      type: "object",
      properties: { slug: { type: "string" } },
      required: ["slug"],
    } as unknown as Tool["parameters"],
  },
  {
    name: "memory_search",
    description: "Search stored memories by keyword, kind, or time scope.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" }, limit: { type: "number" } },
      required: ["query"],
    } as unknown as Tool["parameters"],
  },
  {
    name: "calendar_agenda",
    description: "List upcoming calendar events in a date range.",
    parameters: {
      type: "object",
      properties: { days: { type: "number" } },
    } as unknown as Tool["parameters"],
  },
  {
    name: "reminders_list",
    description: "List open reminders from Apple Reminders.",
    parameters: {
      type: "object",
      properties: { list: { type: "string" } },
    } as unknown as Tool["parameters"],
  },
  {
    name: "notes_search",
    description: "Search Apple Notes titles and snippets.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    } as unknown as Tool["parameters"],
  },
  {
    name: "mail_search",
    description: "Search recent Mail messages by sender, subject, or query.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    } as unknown as Tool["parameters"],
  },
  {
    name: "imessage_recent",
    description: "Read recent iMessage conversations.",
    parameters: {
      type: "object",
      properties: { limit: { type: "number" } },
    } as unknown as Tool["parameters"],
  },
  {
    name: "imessage_send",
    description: "Send an iMessage to a recipient (Tier-2 approval gated).",
    parameters: {
      type: "object",
      properties: { to: { type: "string" }, body: { type: "string" } },
      required: ["to", "body"],
    } as unknown as Tool["parameters"],
  },
  {
    name: "github_search",
    description: "Search GitHub issues and pull requests.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    } as unknown as Tool["parameters"],
  },
  {
    name: "ha_get_state",
    description: "Read current state of a Home Assistant entity.",
    parameters: {
      type: "object",
      properties: { entity_id: { type: "string" } },
      required: ["entity_id"],
    } as unknown as Tool["parameters"],
  },
  {
    name: "reading_list",
    description: "List saved articles in the reading queue.",
    parameters: {
      type: "object",
      properties: { limit: { type: "number" } },
    } as unknown as Tool["parameters"],
  },
  {
    name: "run_deep_task",
    description:
      "Delegate complex multi-step research or cross-source synthesis to a background worker.",
    parameters: {
      type: "object",
      properties: { task: { type: "string" } },
      required: ["task"],
    } as unknown as Tool["parameters"],
  },
];

export interface DispatchArmResult {
  readonly arm: ToolDispatchMode;
  readonly status: "completed" | "skipped";
  readonly skipReason?: string;
  readonly caseCount: number;
  readonly accuracy: MetricWithSpread;
  readonly cacheHitRatio: MetricWithSpread;
  readonly latencyP50Ms: MetricWithSpread;
  readonly latencyP95Ms: MetricWithSpread;
  readonly costUsd: MetricWithSpread;
  readonly avgToolCalls: MetricWithSpread;
  readonly schemaCount: number;
}

export interface CompactionArmResult {
  readonly mode: CompactionMode;
  readonly threshold: number;
  readonly status: "completed";
  readonly compactionTriggered: boolean;
  readonly caseCount: number;
  readonly accuracy: MetricWithSpread;
  readonly anchorRecallRate: MetricWithSpread;
  readonly cacheHitRatio: MetricWithSpread;
  readonly latencyP50Ms: MetricWithSpread;
  readonly latencyP95Ms: MetricWithSpread;
  readonly costUsd: MetricWithSpread;
}

export interface ModelMatrixResult {
  readonly model: string;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly repeat: number;
  readonly deferredSupport: ReturnType<typeof describeDeferredToolSupport>;
  readonly dispatch: readonly DispatchArmResult[];
  readonly compaction: readonly CompactionArmResult[];
  readonly budgetExceeded: boolean;
}

export interface EvalMatrixReport {
  readonly schema_version: 1;
  readonly generatedAt: string;
  readonly repeat: number;
  readonly budgetUsd: number;
  readonly budgetExceeded: boolean;
  readonly thresholds: readonly number[];
  readonly models: readonly ModelMatrixResult[];
}

export interface RunEvalMatrixOptions {
  readonly models: readonly { readonly ref: ModelRef; readonly registry: Models }[];
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly cases: readonly EvalCase[];
  readonly repeat?: number;
  readonly budgetUsd?: number;
  readonly dispatchArms?: readonly ToolDispatchMode[];
  readonly compactionModes?: readonly CompactionMode[];
  readonly thresholds?: readonly number[];
  readonly includeDispatch?: boolean;
  readonly includeCompaction?: boolean;
  readonly soulPrompt?: string;
}

const DEFAULT_MATRIX_SYSTEM_PROMPT = [
  "You are Agent, a durable local personal assistant.",
  "Use only the tools explicitly registered for this session.",
  "Answer simple or self-contained questions directly without calling tools unnecessarily.",
  "For complex multi-step research, cross-source synthesis, or multiple independent requests, delegate to `run_deep_task`.",
  "Use `history_read(entry_id)` when you need exact details from a compacted transcript anchor `#N`.",
].join("\n\n");

function extractText(message: AssistantMessage): string {
  return message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
}

function extractToolCalls(message: AssistantMessage): ToolCall[] {
  return message.content.filter((block): block is ToolCall => block.type === "toolCall");
}

function argsInclude(actual: Record<string, unknown>, expected: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(expected)) {
    const got = actual[k];
    if (typeof v === "string" && typeof got === "string") {
      if (!got.toLowerCase().includes(v.toLowerCase())) return false;
      continue;
    }
    if (JSON.stringify(got) !== JSON.stringify(v)) return false;
  }
  return true;
}

interface MatrixCallCtx {
  readonly models: Models;
  readonly modelRef: ModelRef;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly telemetry: SqliteTelemetryContext;
  readonly spendGuard: SpendGuard;
  readonly runId: string;
  readonly sessionId: string;
}

async function callMatrixModel(
  ctx: MatrixCallCtx,
  spanName: string,
  context: Context,
  maxTokens = 1024,
): Promise<AssistantMessage> {
  const budgetCheck = ctx.spendGuard.checkBeforeModelRequest(undefined, "eval");
  if (!budgetCheck.ok) {
    throw new BudgetExceededError(budgetCheck.trip);
  }
  const model = ctx.models.getModel(ctx.modelRef.provider, ctx.modelRef.modelId);
  if (!model) {
    throw new Error(`Model not registered: ${ctx.modelRef.provider}/${ctx.modelRef.modelId}`);
  }

  return ctx.telemetry.startSpan(
    {
      name: spanName,
      attributes: sanitizeSpanAttributes({
        [GEN_AI_ATTRS.OPERATION_NAME]: "chat",
        [GEN_AI_ATTRS.SYSTEM]: ctx.modelRef.provider,
        [GEN_AI_ATTRS.REQUEST_MODEL]: ctx.modelRef.modelId,
        [GEN_AI_ATTRS.CONVENTION_VERSION]: OTEL_GENAI_CONVENTION_VERSION,
        [AGENT_ATTRS.CALLER]: "eval",
        [AGENT_ATTRS.RUN_ID]: ctx.runId,
        [AGENT_ATTRS.SESSION_ID]: ctx.sessionId,
      }),
    },
    async (span) => {
      const response = await ctx.models.completeSimple(model, context, {
        maxTokens,
        sessionId: ctx.sessionId,
        telemetryContext: span,
        ...(ctx.thinkingLevel !== "off" ? { reasoning: ctx.thinkingLevel } : {}),
      });
      const resolved = ctx.spendGuard.recordModelUsage({
        caller: "eval",
        provider: response.provider,
        modelId: response.responseModel ?? response.model,
        usage: response.usage,
      });
      const cacheHitRatio = response.usage
        ? computeCacheHitRatio(
            response.usage.input,
            response.usage.cacheRead,
            response.usage.cacheWrite,
          )
        : null;
      const cacheMissReason = extractCacheMissReason(response);
      span.setAttributes(
        sanitizeSpanAttributes({
          [GEN_AI_ATTRS.RESPONSE_MODEL]: response.responseModel ?? response.model,
          [GEN_AI_ATTRS.RESPONSE_FINISH_REASONS]: [response.stopReason],
          [GEN_AI_ATTRS.USAGE_INPUT_TOKENS]: response.usage?.input ?? 0,
          [GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS]: response.usage?.output ?? 0,
          [GEN_AI_ATTRS.USAGE_CACHE_READ_TOKENS]: response.usage?.cacheRead ?? 0,
          [GEN_AI_ATTRS.USAGE_CACHE_WRITE_TOKENS]: response.usage?.cacheWrite ?? 0,
          [AGENT_ATTRS.COST_USD]: resolved.costUsd,
          [AGENT_ATTRS.COST_SOURCE]: resolved.source,
          ...(cacheHitRatio !== null ? { [AGENT_ATTRS.CACHE_HIT_RATIO]: cacheHitRatio } : {}),
          ...(cacheMissReason ? { [AGENT_ATTRS.CACHE_MISS_REASON]: cacheMissReason } : {}),
        }),
      );
      if (response.stopReason === "error" || response.stopReason === "aborted") {
        span.setStatus({
          status: "error",
          error: {
            name: "EvalProviderError",
            message: sanitizeErrorMessage(response.errorMessage ?? `eval ${response.stopReason}`),
          },
        });
      }
      return response;
    },
  );
}

interface SpanMetrics {
  readonly cacheHitRatio: number;
  readonly latencyP50Ms: number;
  readonly latencyP95Ms: number;
  readonly costUsd: number;
}

function summarizeRunSpans(telemetry: SqliteTelemetryContext, runId: string): SpanMetrics {
  const spans = telemetry.querySpans({ runId });
  const modelSpans = spans.filter((s) => s.attributes[GEN_AI_ATTRS.OPERATION_NAME] === "chat");
  let totalInput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalCost = 0;
  const latencies: number[] = [];

  for (const s of modelSpans) {
    totalInput += Number(s.attributes[GEN_AI_ATTRS.USAGE_INPUT_TOKENS] ?? 0);
    totalCacheRead += Number(s.attributes[GEN_AI_ATTRS.USAGE_CACHE_READ_TOKENS] ?? 0);
    totalCacheWrite += Number(s.attributes[GEN_AI_ATTRS.USAGE_CACHE_WRITE_TOKENS] ?? 0);
    totalCost += Number(s.attributes[AGENT_ATTRS.COST_USD] ?? 0);
    if (typeof s.durationMs === "number") {
      latencies.push(s.durationMs);
    }
  }
  const denom = totalInput + totalCacheRead + totalCacheWrite;
  return {
    cacheHitRatio: denom > 0 ? totalCacheRead / denom : 0,
    latencyP50Ms: percentile(latencies, 50),
    latencyP95Ms: percentile(latencies, 95),
    costUsd: totalCost,
  };
}

function mergeCaseToolsWithCatalog(caseTools: readonly Tool[]): Tool[] {
  const byName = new Map<string, Tool>();
  for (const t of BACKGROUND_CATALOG_TOOLS) {
    byName.set(t.name, t);
  }
  for (const t of caseTools) {
    byName.set(t.name, t);
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function evaluateToolRoutingOutcome(
  evalCase: ToolRoutingEvalCase,
  calledTools: readonly string[],
  invocations: readonly { toolName: string; arguments: Record<string, unknown> }[],
  finalText: string,
): boolean {
  const exp = evalCase.expected;
  if (exp.requiredTools) {
    for (const req of exp.requiredTools) {
      if (!calledTools.includes(req)) return false;
    }
  }
  if (exp.allowedTools !== undefined) {
    const allowed = new Set(exp.allowedTools);
    for (const tool of calledTools) {
      if (!allowed.has(tool)) return false;
    }
  }
  if (exp.forbiddenTools) {
    const forbidden = new Set(exp.forbiddenTools);
    for (const tool of calledTools) {
      if (forbidden.has(tool)) return false;
    }
  }
  if (exp.maxToolCalls !== undefined && calledTools.length > exp.maxToolCalls) {
    return false;
  }
  if (exp.argumentMatchers) {
    for (const matcher of exp.argumentMatchers) {
      const matched = invocations.some(
        (inv) =>
          inv.toolName === matcher.toolName && argsInclude(inv.arguments, matcher.argsInclude),
      );
      if (!matched) return false;
    }
  }
  if (exp.replyMustContain) {
    const lower = finalText.toLowerCase();
    for (const needle of exp.replyMustContain) {
      if (!lower.includes(needle.toLowerCase())) return false;
    }
  }
  if (exp.replyMustNotContain) {
    const lower = finalText.toLowerCase();
    for (const needle of exp.replyMustNotContain) {
      if (lower.includes(needle.toLowerCase())) return false;
    }
  }
  return true;
}

async function runDispatchCaseForArm(options: {
  readonly arm: ToolDispatchMode;
  readonly evalCase: ToolRoutingEvalCase;
  readonly ctx: MatrixCallCtx;
  readonly baseSystemPrompt: string;
  readonly policy: PolicyGate;
  readonly workerPool: WorkerAdmissionPool;
}): Promise<{
  readonly passed: boolean;
  readonly underlyingToolCalls: number;
  readonly schemaCount: number;
}> {
  const mergedTools = mergeCaseToolsWithCatalog(toPiTools(options.evalCase.tools));
  const mergedByName = new Map(mergedTools.map((t) => [t.name, t]));
  const catalog = buildToolCatalog([...mergedTools.map((t) => t.name), "enable_tools"]);
  const replay = new ReplayToolLayer(options.evalCase.recordedToolResults);
  const underlyingInvocations: Array<{ toolName: string; arguments: Record<string, unknown> }> = [];
  const maxSteps = Math.max(options.evalCase.maxSteps ?? 4, 5);

  let systemPrompt = options.evalCase.systemPrompt ?? options.baseSystemPrompt;
  let activeTools: Tool[] = [];
  let codemodeBoundTools: ReturnType<typeof bindReadOnlyCodemodeTools> | null = null;

  if (options.arm === "pinned") {
    activeTools = mergedTools;
  } else if (options.arm === "lazy" || options.arm === "deferred") {
    const coreSet = new Set(catalog.coreTools);
    activeTools = [...mergedTools.filter((t) => coreSet.has(t.name)), ENABLE_TOOLS_TOOL].sort(
      (a, b) => a.name.localeCompare(b.name),
    );
    const catalogPrompt = catalog.renderCatalogPrompt();
    if (catalogPrompt) {
      systemPrompt = [
        systemPrompt,
        "For actions requiring a tool outside your core loadout, call `enable_tools` with the needed group IDs (they attach immediately on the next step).",
        catalogPrompt,
      ].join("\n\n");
    }
  } else if (options.arm === "codemode") {
    const bindable: CodemodeBindableTool[] = mergedTools.map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.parameters as unknown as Record<string, unknown>,
      execute(args) {
        const inv = replay.execute({
          type: "toolCall",
          id: `cm_${randomUUID().slice(0, 8)}`,
          name: t.name,
          arguments: args as ToolCall["arguments"],
        });
        underlyingInvocations.push({ toolName: t.name, arguments: args });
        if (inv.isError) {
          throw new Error(inv.resultText);
        }
        return inv.resultText;
      },
    }));
    codemodeBoundTools = bindReadOnlyCodemodeTools({
      tools: bindable,
      policy: options.policy,
    });
    const boundSet = new Set(codemodeBoundTools.boundToolNames);
    const queryToolsDecl: Tool = {
      name: "query_tools",
      description: [
        "Run a read-only JavaScript snippet in a QuickJS WebAssembly sandbox to call Tier-1 read-only tools (`await tools.<name>(args)`).",
        "Write the raw body of an async function (no markdown fences) and `return` or `text()` the result.",
        `Bound Tier-1 read-only tools: ${codemodeBoundTools.boundToolNames.join(", ")}.`,
        "Mutating, egress, and delegation tools are explicit top-level tools.",
      ].join(" "),
      parameters: {
        type: "object",
        properties: {
          code: {
            type: "string",
            description: "Raw JavaScript async function body calling `await tools.<name>(args)`.",
          },
        },
        required: ["code"],
      } as unknown as Tool["parameters"],
    };
    const explicitTopLevel = mergedTools.filter((t) => !boundSet.has(t.name));
    activeTools = [queryToolsDecl, ...explicitTopLevel].sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    systemPrompt = [
      systemPrompt,
      `Use \`query_tools\` to query Tier-1 read-only tools (${codemodeBoundTools.boundToolNames.join(", ")}) via \`await tools.<name>(args)\`. Call explicit top-level tools directly for delegation or mutations.`,
    ].join("\n\n");
  }

  const initialSchemaCount = activeTools.length;
  const messages: Message[] = [...toPiMessages(options.evalCase.prefixMessages)];
  let finalText = "";

  for (let step = 0; step < maxSteps; step++) {
    const response = await callMatrixModel(
      options.ctx,
      `eval.matrix.dispatch.${options.arm}`,
      {
        systemPrompt,
        messages,
        ...(activeTools.length > 0 ? { tools: activeTools } : {}),
      },
      1024,
    );
    messages.push(response);
    finalText = extractText(response);
    const toolCalls = extractToolCalls(response);
    if (toolCalls.length === 0) break;

    for (const call of toolCalls) {
      if (call.name === "enable_tools" && (options.arm === "lazy" || options.arm === "deferred")) {
        const rawGroups = Array.isArray(call.arguments.groups)
          ? call.arguments.groups.map(String)
          : [];
        const resolved = catalog.resolveGroups(rawGroups);
        const existingNames = new Set(activeTools.map((t) => t.name));
        const newlyAdded: Tool[] = [];
        for (const name of resolved.tools) {
          if (existingNames.has(name)) continue;
          const spec = mergedByName.get(name);
          if (spec) {
            newlyAdded.push(spec);
            existingNames.add(name);
          }
        }
        if (newlyAdded.length > 0) {
          activeTools = [...activeTools, ...newlyAdded];
        }
        messages.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [
            {
              type: "text",
              text: JSON.stringify({
                enabled_groups: resolved.matchedGroups,
                added_tools: resolved.tools,
              }),
            },
          ],
          isError: false,
          timestamp: Date.now(),
        });
        continue;
      }

      if (call.name === "query_tools" && options.arm === "codemode" && codemodeBoundTools) {
        const code = typeof call.arguments.code === "string" ? call.arguments.code : "";
        const run = await runCodemodeScript(code, codemodeBoundTools.boundTools, {
          timeoutMs: 10_000,
          workerPool: options.workerPool,
        });
        messages.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: run.outputText || "(no output)" }],
          isError: !run.ok,
          timestamp: Date.now(),
        });
        continue;
      }

      const inv = replay.execute(call);
      underlyingInvocations.push({ toolName: call.name, arguments: call.arguments });
      messages.push({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: inv.resultText }],
        isError: inv.isError,
        timestamp: Date.now(),
      });
    }
  }

  const calledTools = underlyingInvocations.map((i) => i.toolName);
  const passed = evaluateToolRoutingOutcome(
    options.evalCase,
    calledTools,
    underlyingInvocations,
    finalText,
  );
  return {
    passed,
    underlyingToolCalls: underlyingInvocations.length,
    schemaCount: initialSchemaCount,
  };
}

function serializeEntriesPlainBuiltin(entries: readonly EntryRecord[]): string {
  const parts: string[] = [];
  for (const entry of entries) {
    for (const msg of entry.model ?? []) {
      const content =
        typeof msg.content === "string"
          ? msg.content
          : msg.content
              .flatMap((b) => (b.type === "text" && "text" in b ? [String(b.text)] : []))
              .join("\n");
      if (msg.role === "user") {
        parts.push(`[User]: ${content}`);
      } else if (msg.role === "assistant") {
        parts.push(`[Assistant]: ${content}`);
      } else if (msg.role === "toolResult") {
        parts.push(`[Tool result (${msg.toolName})]: ${content}`);
      }
    }
  }
  return parts.join("\n\n");
}

async function runCompactionCaseForArm(options: {
  readonly mode: CompactionMode;
  readonly threshold: number;
  readonly evalCase: CompactionRecallEvalCase;
  readonly ctx: MatrixCallCtx;
  readonly baseSystemPrompt: string;
}): Promise<{
  readonly passed: boolean;
  readonly anchorRecallPassed: boolean;
  readonly compactionTriggered: boolean;
}> {
  const entryRecords: EntryRecord[] = options.evalCase.entries.map((e) => ({
    id: e.id as EntryRecord["id"],
    conversationId: 1 as EntryRecord["conversationId"],
    kind: e.kind,
    model: toPiMessages(e.model),
  })) as unknown as EntryRecord[];

  // Threshold sweep semantics:
  // - threshold <= 0.55: aggressive early compaction -> compacts 100% of prior entries.
  // - 0.55 < threshold < 0.85: standard compaction -> compacts older prefix, keeps newest entry verbatim.
  // - threshold >= 0.85: late threshold relying on a large context window -> skips compaction for
  //   normal-sized threads, keeping all entries verbatim in context (0 compaction cost).
  const compactionTriggered = options.threshold < 0.85;
  const keepTailCount = !compactionTriggered
    ? entryRecords.length
    : options.threshold > 0.55 && entryRecords.length > 2
      ? 1
      : 0;
  const toCompact = compactionTriggered
    ? entryRecords.slice(0, entryRecords.length - keepTailCount)
    : [];
  const keptTail = entryRecords.slice(entryRecords.length - keepTailCount);

  let summaryText = "";
  let anchorsPreserved = true;

  if (compactionTriggered && toCompact.length > 0) {
    const compactionCtx: MatrixCallCtx = {
      ...options.ctx,
      sessionId: `${options.ctx.sessionId}:compaction`,
    };
    if (options.mode === "custom") {
      const serialized = serializeEntriesForCompaction(toCompact);
      const anchors = extractTranscriptAnchors(toCompact);
      const prompt = `<conversation>\n${serialized}\n</conversation>\n\n${COMPACTION_USER_PROMPT}`;
      const res = await callMatrixModel(
        compactionCtx,
        "eval.matrix.compaction.custom.summarize",
        {
          systemPrompt: COMPACTION_SYSTEM_PROMPT,
          messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
        },
        1024,
      );
      summaryText = formatAnchoredSummary(extractText(res), anchors);
    } else {
      const serialized = serializeEntriesPlainBuiltin(toCompact);
      const prompt = `<conversation>\n${serialized}\n</conversation>\n\n${BUILTIN_SUMMARIZATION_PROMPT}`;
      const res = await callMatrixModel(
        compactionCtx,
        "eval.matrix.compaction.builtin.summarize",
        {
          systemPrompt: BUILTIN_SUMMARIZATION_SYSTEM_PROMPT,
          messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
        },
        1024,
      );
      summaryText = extractText(res);
    }

    const compactedIds = new Set(toCompact.map((e) => Number(e.id)));
    for (const anchorId of options.evalCase.expected.requiredAnchors) {
      if (!compactedIds.has(anchorId)) continue;
      const hasAnchorLine = new RegExp(`^- #${anchorId}\\s+\\[`, "m").test(summaryText);
      const hasInlineRef = summaryText.includes(`(#${anchorId})`);
      if (!hasAnchorLine && !hasInlineRef) {
        anchorsPreserved = false;
      }
    }
  }

  const initialMessages: Message[] = [];
  if (summaryText) {
    initialMessages.push({
      role: "user",
      content: `<summary>\n${summaryText}\n</summary>`,
      timestamp: Date.now(),
    });
  }
  const seenToolCallIds = new Set<string>();
  for (const kept of keptTail) {
    for (const msg of kept.model ?? []) {
      if (msg.role === "user") {
        initialMessages.push(msg);
      } else if (msg.role === "assistant") {
        for (const block of msg.content) {
          if (block.type === "toolCall") seenToolCallIds.add(block.id);
        }
        initialMessages.push(msg);
      } else if (msg.role === "toolResult") {
        if (seenToolCallIds.has(msg.toolCallId)) {
          initialMessages.push(msg);
        } else {
          const text = msg.content
            .flatMap((b) => (b.type === "text" && "text" in b ? [String(b.text)] : []))
            .join("\n");
          initialMessages.push({
            role: "user",
            content: `[Prior tool result (${msg.toolName})]: ${text}`,
            timestamp: msg.timestamp,
          });
        }
      }
    }
  }
  initialMessages.push({
    role: "user",
    content: options.evalCase.followUpQuestion,
    timestamp: Date.now(),
  });

  const replay = new ReplayToolLayer([], options.evalCase.entries);
  const messages: Message[] = [...initialMessages];
  let finalText = "";
  const maxSteps = options.evalCase.maxSteps ?? 4;

  for (let step = 0; step < maxSteps; step++) {
    const response = await callMatrixModel(
      options.ctx,
      `eval.matrix.compaction.${options.mode}.recall`,
      {
        systemPrompt: options.baseSystemPrompt,
        messages,
        tools: [HISTORY_READ_TOOL],
      },
      1024,
    );
    messages.push(response);
    finalText = extractText(response);
    const toolCalls = extractToolCalls(response);
    if (toolCalls.length === 0) break;

    for (const call of toolCalls) {
      const inv = replay.execute(call);
      messages.push({
        role: "toolResult",
        toolCallId: call.id,
        toolName: call.name,
        content: [{ type: "text", text: inv.resultText }],
        isError: inv.isError,
        timestamp: Date.now(),
      });
    }
  }

  const lower = finalText.toLowerCase();
  const replyPassed = (options.evalCase.expected.replyMustContain ?? []).every((needle) =>
    lower.includes(needle.toLowerCase()),
  );

  let anchorRecallPassed = replyPassed && anchorsPreserved;
  if (compactionTriggered) {
    const calledTools = replay.getCalledToolNames();
    const invocations = replay.getInvocations();
    for (const tool of options.evalCase.expected.requiredRecallTools ?? []) {
      if (!calledTools.includes(tool)) anchorRecallPassed = false;
    }
    const readIds = new Set(
      invocations
        .filter((inv) => inv.toolName === "history_read")
        .map((inv) => Number(inv.arguments.entry_id)),
    );
    const compactedIds = new Set(toCompact.map((e) => Number(e.id)));
    for (const expectedId of options.evalCase.expected.expectedReadEntryIds ?? []) {
      if (compactedIds.has(expectedId) && !readIds.has(expectedId)) {
        anchorRecallPassed = false;
      }
    }
  }

  return {
    passed: compactionTriggered ? anchorRecallPassed : replyPassed,
    anchorRecallPassed,
    compactionTriggered,
  };
}

function createEmptySpread(): MetricWithSpread {
  return computeMetricWithSpread([]);
}

/**
 * Runs the BL-62 tool dispatch (`lazy`, `pinned`, `deferred`, `codemode`) and
 * compaction (`custom`, `builtin` across thresholds) benchmark matrix across
 * one or more models, honoring `SpendGuard` and reporting mean ± spread.
 */
export async function runEvalMatrix(options: RunEvalMatrixOptions): Promise<EvalMatrixReport> {
  const repeat = Math.max(1, options.repeat ?? 1);
  const budgetUsd = options.budgetUsd ?? 5.0;
  const thinkingLevel = options.thinkingLevel ?? "off";
  const dispatchArms = options.dispatchArms ?? TOOL_DISPATCH_ARMS;
  const compactionModes = options.compactionModes ?? COMPACTION_MODES;
  const thresholds = options.thresholds ?? DEFAULT_COMPACTION_THRESHOLDS;
  const includeDispatch = options.includeDispatch ?? true;
  const includeCompaction = options.includeCompaction ?? true;
  const baseSystemPrompt = options.soulPrompt ?? DEFAULT_MATRIX_SYSTEM_PROMPT;

  const toolRoutingCases = options.cases.filter(
    (c): c is ToolRoutingEvalCase => c.suite === "tool-routing",
  );
  const compactionCases = options.cases.filter(
    (c): c is CompactionRecallEvalCase => c.suite === "compaction-recall",
  );

  const db = new Database(":memory:");
  const telemetry = new SqliteTelemetryContext(db);
  const spendGuard = new SpendGuard({
    telemetry,
    budgets: {
      per_turn_usd: budgetUsd,
      per_deep_job_usd: budgetUsd,
      daily_usd: budgetUsd,
      max_tool_steps_per_turn: 200,
      live_voice_daily_minutes: 60,
    },
  });
  const policy = new PolicyGate(db, AgentConfigSchema.parse({}).policy);
  const workerPool = new WorkerAdmissionPool(4);

  let overallBudgetExceeded = false;
  const modelResults: ModelMatrixResult[] = [];

  try {
    for (const modelEntry of options.models) {
      const modelLabel = `${modelEntry.ref.provider}/${modelEntry.ref.modelId}`;
      const resolvedModel = modelEntry.registry.getModel(
        modelEntry.ref.provider,
        modelEntry.ref.modelId,
      );
      const deferredSupport = describeDeferredToolSupport(resolvedModel);

      let modelBudgetExceeded = false;
      const dispatchResults: DispatchArmResult[] = [];
      const compactionResults: CompactionArmResult[] = [];

      if (includeDispatch && toolRoutingCases.length > 0) {
        for (const arm of dispatchArms) {
          if (arm === "deferred" && !deferredSupport.supported) {
            dispatchResults.push({
              arm,
              status: "skipped",
              skipReason: deferredSupport.reason,
              caseCount: toolRoutingCases.length,
              accuracy: createEmptySpread(),
              cacheHitRatio: createEmptySpread(),
              latencyP50Ms: createEmptySpread(),
              latencyP95Ms: createEmptySpread(),
              costUsd: createEmptySpread(),
              avgToolCalls: createEmptySpread(),
              schemaCount: 0,
            });
            continue;
          }

          const accSamples: number[] = [];
          const cacheSamples: number[] = [];
          const p50Samples: number[] = [];
          const p95Samples: number[] = [];
          const costSamples: number[] = [];
          const toolCallSamples: number[] = [];
          let schemaCount = 0;

          for (let r = 0; r < repeat; r++) {
            const runId = `matrix:dispatch:${arm}:${modelLabel}:r${r + 1}:${randomUUID().slice(0, 8)}`;
            let passedCount = 0;
            let totalCalls = 0;
            let executedCases = 0;

            try {
              for (const evalCase of toolRoutingCases) {
                const ctx: MatrixCallCtx = {
                  models: modelEntry.registry,
                  modelRef: modelEntry.ref,
                  thinkingLevel,
                  telemetry,
                  spendGuard,
                  runId,
                  sessionId: `${runId}:${evalCase.id}`,
                };
                const res = await runDispatchCaseForArm({
                  arm,
                  evalCase,
                  ctx,
                  baseSystemPrompt,
                  policy,
                  workerPool,
                });
                schemaCount = res.schemaCount;
                totalCalls += res.underlyingToolCalls;
                executedCases += 1;
                if (res.passed) passedCount += 1;
              }
            } catch (err) {
              if (err instanceof BudgetExceededError) {
                modelBudgetExceeded = true;
                overallBudgetExceeded = true;
              } else {
                throw err;
              }
            }

            const spanMetrics = summarizeRunSpans(telemetry, runId);
            accSamples.push(executedCases > 0 ? passedCount / executedCases : 0);
            cacheSamples.push(spanMetrics.cacheHitRatio);
            p50Samples.push(spanMetrics.latencyP50Ms);
            p95Samples.push(spanMetrics.latencyP95Ms);
            costSamples.push(spanMetrics.costUsd);
            toolCallSamples.push(executedCases > 0 ? totalCalls / executedCases : 0);
            if (modelBudgetExceeded) break;
          }

          dispatchResults.push({
            arm,
            status: "completed",
            caseCount: toolRoutingCases.length,
            accuracy: computeMetricWithSpread(accSamples),
            cacheHitRatio: computeMetricWithSpread(cacheSamples),
            latencyP50Ms: computeMetricWithSpread(p50Samples),
            latencyP95Ms: computeMetricWithSpread(p95Samples),
            costUsd: computeMetricWithSpread(costSamples),
            avgToolCalls: computeMetricWithSpread(toolCallSamples),
            schemaCount,
          });
        }
      }

      if (includeCompaction && compactionCases.length > 0) {
        for (const mode of compactionModes) {
          for (const threshold of thresholds) {
            const accSamples: number[] = [];
            const anchorSamples: number[] = [];
            const cacheSamples: number[] = [];
            const p50Samples: number[] = [];
            const p95Samples: number[] = [];
            const costSamples: number[] = [];
            let triggered = threshold < 0.85;

            for (let r = 0; r < repeat; r++) {
              const runId = `matrix:compaction:${mode}:${threshold}:${modelLabel}:r${r + 1}:${randomUUID().slice(0, 8)}`;
              let passedCount = 0;
              let anchorCount = 0;
              let executedCases = 0;

              try {
                for (const evalCase of compactionCases) {
                  const ctx: MatrixCallCtx = {
                    models: modelEntry.registry,
                    modelRef: modelEntry.ref,
                    thinkingLevel,
                    telemetry,
                    spendGuard,
                    runId,
                    sessionId: `${runId}:${evalCase.id}`,
                  };
                  const res = await runCompactionCaseForArm({
                    mode,
                    threshold,
                    evalCase,
                    ctx,
                    baseSystemPrompt,
                  });
                  triggered = res.compactionTriggered;
                  executedCases += 1;
                  if (res.passed) passedCount += 1;
                  if (res.anchorRecallPassed) anchorCount += 1;
                }
              } catch (err) {
                if (err instanceof BudgetExceededError) {
                  modelBudgetExceeded = true;
                  overallBudgetExceeded = true;
                } else {
                  throw err;
                }
              }

              const spanMetrics = summarizeRunSpans(telemetry, runId);
              accSamples.push(executedCases > 0 ? passedCount / executedCases : 0);
              anchorSamples.push(executedCases > 0 ? anchorCount / executedCases : 0);
              cacheSamples.push(spanMetrics.cacheHitRatio);
              p50Samples.push(spanMetrics.latencyP50Ms);
              p95Samples.push(spanMetrics.latencyP95Ms);
              costSamples.push(spanMetrics.costUsd);
              if (modelBudgetExceeded) break;
            }

            compactionResults.push({
              mode,
              threshold,
              status: "completed",
              compactionTriggered: triggered,
              caseCount: compactionCases.length,
              accuracy: computeMetricWithSpread(accSamples),
              anchorRecallRate: computeMetricWithSpread(anchorSamples),
              cacheHitRatio: computeMetricWithSpread(cacheSamples),
              latencyP50Ms: computeMetricWithSpread(p50Samples),
              latencyP95Ms: computeMetricWithSpread(p95Samples),
              costUsd: computeMetricWithSpread(costSamples),
            });
          }
        }
      }

      modelResults.push({
        model: modelLabel,
        thinkingLevel,
        repeat,
        deferredSupport,
        dispatch: dispatchResults,
        compaction: compactionResults,
        budgetExceeded: modelBudgetExceeded,
      });
    }
  } finally {
    db.close();
  }

  return {
    schema_version: 1,
    generatedAt: new Date().toISOString(),
    repeat,
    budgetUsd,
    budgetExceeded: overallBudgetExceeded,
    thresholds,
    models: modelResults,
  };
}

function fmtPct(m: MetricWithSpread): string {
  return `${(m.mean * 100).toFixed(1)}% ± ${(m.spread * 100).toFixed(1)}%`;
}

function fmtMs(m: MetricWithSpread): string {
  return `${m.mean.toFixed(1)} ± ${m.spread.toFixed(1)} ms`;
}

function fmtUsd(m: MetricWithSpread): string {
  return `$${m.mean.toFixed(4)} ± $${m.spread.toFixed(4)}`;
}

export function renderEvalMatrixMarkdown(report: EvalMatrixReport): string {
  const lines: string[] = [
    "# BL-62 Tool Dispatch & Compaction Benchmark Matrix",
    "",
    `- **Generated:** ${report.generatedAt}`,
    `- **Models:** ${report.models.map((m) => `\`${m.model}\``).join(", ")}`,
    `- **Repeats:** ${report.repeat}`,
    `- **Thresholds:** ${report.thresholds.map((t) => `${Math.round(t * 100)}%`).join(", ")}`,
    `- **Budget:** $${report.budgetUsd.toFixed(2)}${report.budgetExceeded ? " (**BUDGET EXCEEDED**)" : ""}`,
  ];

  for (const m of report.models) {
    lines.push("", `## Model: \`${m.model}\` (thinking: \`${m.thinkingLevel}\`)`, "");
    lines.push(`- **Deferred tool loading:** ${m.deferredSupport.reason}`, "");

    if (m.dispatch.length > 0) {
      lines.push(
        "### Tool Dispatch Arms",
        "",
        "| Arm | Status | Schemas | Accuracy | Cache Hit | p50 / p95 Latency | USD Cost | Notes |",
        "| --- | --- | ---: | --- | --- | --- | --- | --- |",
      );
      for (const d of m.dispatch) {
        if (d.status === "skipped") {
          lines.push(
            `| \`${d.arm}\` | skipped | — | — | — | — | — | ${d.skipReason ?? "unsupported"} |`,
          );
        } else {
          lines.push(
            `| \`${d.arm}\` | ok | ${d.schemaCount} | ${fmtPct(d.accuracy)} | ${fmtPct(d.cacheHitRatio)} | ${fmtMs(d.latencyP50Ms)} / ${fmtMs(d.latencyP95Ms)} | ${fmtUsd(d.costUsd)} | avg ${d.avgToolCalls.mean.toFixed(1)} tool calls |`,
          );
        }
      }
    }

    if (m.compaction.length > 0) {
      lines.push(
        "",
        "### Compaction Arms",
        "",
        "| Mode | Threshold | Compacted | Accuracy | Anchor Recall | Cache Hit | p50 / p95 Latency | USD Cost |",
        "| --- | ---: | --- | --- | --- | --- | --- | --- |",
      );
      for (const c of m.compaction) {
        lines.push(
          `| \`${c.mode}\` | ${Math.round(c.threshold * 100)}% | ${c.compactionTriggered ? "yes" : "deferred"} | ${fmtPct(c.accuracy)} | ${fmtPct(c.anchorRecallRate)} | ${fmtPct(c.cacheHitRatio)} | ${fmtMs(c.latencyP50Ms)} / ${fmtMs(c.latencyP95Ms)} | ${fmtUsd(c.costUsd)} |`,
        );
      }
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export async function writeEvalMatrixFiles(options: {
  readonly outDir: string;
  readonly baseName: string;
  readonly report: EvalMatrixReport;
}): Promise<{ readonly jsonPath: string; readonly markdownPath: string }> {
  await mkdir(options.outDir, { recursive: true, mode: 0o700 });
  const jsonPath = join(options.outDir, `${options.baseName}.json`);
  const markdownPath = join(options.outDir, `${options.baseName}.md`);
  await writeFile(jsonPath, `${JSON.stringify(options.report, null, 2)}\n`, { mode: 0o600 });
  await writeFile(markdownPath, renderEvalMatrixMarkdown(options.report), { mode: 0o600 });
  return { jsonPath, markdownPath };
}
