import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  AssistantMessage,
  Context,
  Message,
  Models,
  ModelThinkingLevel,
  SystemMessage,
  TextContent,
  Tool,
  ToolCall,
} from "@earendil-works/pi-ai";
import { estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  CompactionEntry,
  createRegistry,
  defineExtension,
  type EntryRecord,
  type Extension,
  Harness,
  MemoryStorage,
  type ModelRef,
} from "@earendil-works/pi-durable";
import {
  bindReadOnlyCodemodeTools,
  type CodemodeBindableTool,
  runCodemodeScript,
  WorkerAdmissionPool,
} from "../src/codemode/runner.ts";
import { createCompactionHook } from "../src/compaction.ts";
import { AgentConfigSchema } from "../src/config.ts";
import { readConversationHistory } from "../src/memory/tools.ts";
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
import { loadProductionToolSurface, mergeWithProductionToolSurface } from "./production-tools.ts";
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

const HISTORY_RECALL_TOOL: Tool = {
  name: "history_recall",
  description: "Search older transcript history in this conversation by keyword query.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "Keywords to search for in earlier entries." },
      limit: { type: "number", description: "Maximum matching entries to return (default 5)." },
    },
    required: ["query"],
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

export interface DispatchCaseOutcome {
  readonly caseId: string;
  readonly passed: boolean;
  readonly calledTools: readonly string[];
  readonly underlyingToolCalls: number;
  readonly schemaCount: number;
}

export interface DispatchRepeatOutcome {
  readonly repeat: number;
  readonly accuracy: number;
  readonly cacheHitRatio: number;
  readonly latencyP50Ms: number;
  readonly latencyP95Ms: number;
  readonly costUsd: number;
  readonly avgToolCalls: number;
  readonly cases: readonly DispatchCaseOutcome[];
}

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
  readonly repeats?: readonly DispatchRepeatOutcome[];
}

export interface CompactionCaseOutcome {
  readonly caseId: string;
  readonly passed: boolean;
  readonly anchorRecallPassed: boolean;
  readonly compactionTriggered: boolean;
  readonly calledTools: readonly string[];
}

export interface CompactionRepeatOutcome {
  readonly repeat: number;
  readonly accuracy: number;
  readonly anchorRecallRate: number;
  readonly cacheHitRatio: number;
  readonly latencyP50Ms: number;
  readonly latencyP95Ms: number;
  readonly costUsd: number;
  readonly cases: readonly CompactionCaseOutcome[];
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
  readonly repeats?: readonly CompactionRepeatOutcome[];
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
  readonly productionToolCount: number;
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
  /** Optional override for the production tool surface (defaults to `loadProductionToolSurface()`). */
  readonly productionTools?: readonly Tool[];
}

const DEFAULT_MATRIX_SYSTEM_PROMPT = [
  "You are Agent, a durable local personal assistant.",
  "Use only the tools explicitly registered for this session.",
  "Answer simple or self-contained questions directly without calling tools unnecessarily.",
  "For complex multi-step research, cross-source synthesis, or multiple independent requests, delegate to `run_deep_task`.",
  "Use `history_read(entry_id)` or `history_recall(query)` when you need exact details from earlier compacted transcript history.",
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

/**
 * Wraps a `Models` registry so Pi Durable's internal `CompactionTask` calls
 * (both `builtin` with no hook and `custom` via `createCompactionHook`) are
 * uniformly metered into the matrix run's `SqliteTelemetryContext` and `SpendGuard`.
 */
function instrumentModelsForCompaction(ctx: MatrixCallCtx, spanName: string): Models {
  const base = ctx.models;
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "completeSimple") {
        return async (
          model: Parameters<Models["completeSimple"]>[0],
          context: Parameters<Models["completeSimple"]>[1],
          options?: Parameters<Models["completeSimple"]>[2],
        ) => {
          const budgetCheck = ctx.spendGuard.checkBeforeModelRequest(undefined, "eval");
          if (!budgetCheck.ok) {
            throw new BudgetExceededError(budgetCheck.trip);
          }
          return ctx.telemetry.startSpan(
            {
              name: spanName,
              attributes: sanitizeSpanAttributes({
                [GEN_AI_ATTRS.OPERATION_NAME]: "chat",
                [GEN_AI_ATTRS.SYSTEM]: model.provider,
                [GEN_AI_ATTRS.REQUEST_MODEL]: model.id,
                [GEN_AI_ATTRS.CONVENTION_VERSION]: OTEL_GENAI_CONVENTION_VERSION,
                [AGENT_ATTRS.CALLER]: "eval",
                [AGENT_ATTRS.RUN_ID]: ctx.runId,
                [AGENT_ATTRS.SESSION_ID]: `${ctx.sessionId}:compaction`,
              }),
            },
            async (span) => {
              const response = await target.completeSimple(model, context, {
                ...options,
                telemetryContext: span,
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
                  ...(cacheHitRatio !== null
                    ? { [AGENT_ATTRS.CACHE_HIT_RATIO]: cacheHitRatio }
                    : {}),
                  ...(cacheMissReason ? { [AGENT_ATTRS.CACHE_MISS_REASON]: cacheMissReason } : {}),
                }),
              );
              if (response.stopReason === "error" || response.stopReason === "aborted") {
                span.setStatus({
                  status: "error",
                  error: {
                    name: "EvalProviderError",
                    message: sanitizeErrorMessage(
                      response.errorMessage ?? `eval ${response.stopReason}`,
                    ),
                  },
                });
              }
              return response;
            },
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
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

/**
 * Extracts MCP server prefixes (e.g. `mac_host`, `pdq`) from registered tool names
 * so `buildToolCatalog` groups remote MCP tools cleanly by server.
 */
function inferMcpServerNames(toolNames: readonly string[]): string[] {
  const servers = new Set<string>();
  for (const name of toolNames) {
    if (!name.startsWith("mcp_")) continue;
    const rest = name.slice(4);
    const knownPrefix = /^([a-z0-9]+_[a-z0-9]+)_/.exec(rest);
    if (knownPrefix?.[1]?.startsWith("mac_host")) {
      servers.add("mac_host");
      continue;
    }
    const first = rest.indexOf("_");
    if (first > 0) {
      servers.add(rest.slice(0, first));
    }
  }
  return [...servers];
}

async function runDispatchCaseForArm(options: {
  readonly arm: ToolDispatchMode;
  readonly evalCase: ToolRoutingEvalCase;
  readonly ctx: MatrixCallCtx;
  readonly baseSystemPrompt: string;
  readonly policy: PolicyGate;
  readonly workerPool: WorkerAdmissionPool;
  readonly productionTools: readonly Tool[];
}): Promise<DispatchCaseOutcome> {
  const mergedTools = mergeWithProductionToolSurface(
    toPiTools(options.evalCase.tools),
    options.productionTools,
  );
  const mergedByName = new Map(mergedTools.map((t) => [t.name, t]));
  const allNames = [...mergedTools.map((t) => t.name), "enable_tools"];
  const catalog = buildToolCatalog(allNames, inferMcpServerNames(allNames));
  const replay = new ReplayToolLayer(options.evalCase.recordedToolResults);
  const underlyingInvocations: Array<{ toolName: string; arguments: Record<string, unknown> }> = [];
  const maxSteps = Math.max(options.evalCase.maxSteps ?? 4, 6);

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
  // For `deferred`, `topLevelTools` stays frozen for the entire conversation and newly enabled
  // tools are appended as mid-conversation `SystemMessage.toolsAdded` deltas so `pi-ai` activates
  // provider-native cache-preserving `additional_tools` / `tool_search` (`defer_loading: true`).
  const declaredToolNames = new Set(activeTools.map((t) => t.name));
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

    const deferredAdditions: Tool[] = [];

    for (const call of toolCalls) {
      if (call.name === "enable_tools" && (options.arm === "lazy" || options.arm === "deferred")) {
        const rawGroups = Array.isArray(call.arguments.groups)
          ? call.arguments.groups.map(String)
          : [];
        const resolved = catalog.resolveGroups(rawGroups);
        const newlyAdded: Tool[] = [];
        for (const name of resolved.tools) {
          if (declaredToolNames.has(name)) continue;
          const spec = mergedByName.get(name);
          if (spec) {
            newlyAdded.push(spec);
            declaredToolNames.add(name);
          }
        }
        if (newlyAdded.length > 0) {
          if (options.arm === "lazy") {
            // Mutates top-level tools array (invalidates prompt cache prefix).
            activeTools = [...activeTools, ...newlyAdded];
          } else {
            // Preserves frozen top-level tools prefix and anchors additions mid-conversation.
            deferredAdditions.push(...newlyAdded);
          }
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

    if (options.arm === "deferred" && deferredAdditions.length > 0) {
      const toolAdditionMsg: SystemMessage = {
        role: "system",
        content: "",
        toolsAdded: deferredAdditions,
        timestamp: Date.now(),
      };
      messages.push(toolAdditionMsg);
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
    caseId: options.evalCase.id,
    passed,
    calledTools,
    underlyingToolCalls: underlyingInvocations.length,
    schemaCount: initialSchemaCount,
  };
}

function sanitizeContextMessagesForModel(rawMessages: readonly Message[]): Message[] {
  const sanitized: Message[] = [];
  const seenToolCallIds = new Set<string>();
  for (const msg of rawMessages) {
    if (msg.role === "system") continue;
    if (msg.role === "user") {
      sanitized.push(msg);
    } else if (msg.role === "assistant") {
      for (const block of msg.content) {
        if (block.type === "toolCall") seenToolCallIds.add(block.id);
      }
      sanitized.push(msg);
    } else if (msg.role === "toolResult") {
      if (seenToolCallIds.has(msg.toolCallId)) {
        sanitized.push(msg);
      } else {
        const text = msg.content
          .flatMap((b) => (b.type === "text" && "text" in b ? [String(b.text)] : []))
          .join("\n");
        sanitized.push({
          role: "user",
          content: `[Prior tool result (${msg.toolName})]: ${text}`,
          timestamp: msg.timestamp,
        });
      }
    }
  }
  return sanitized;
}

function extractEntryPlainText(entry: EntryRecord): string {
  const parts: string[] = [];
  for (const msg of entry.model ?? []) {
    if (msg.role === "user") {
      const text =
        typeof msg.content === "string"
          ? msg.content
          : msg.content
              .flatMap((b) => (b.type === "text" && "text" in b ? [String(b.text)] : []))
              .join("\n");
      if (text.trim()) parts.push(text.trim());
    } else if (msg.role === "assistant") {
      const text = msg.content
        .flatMap((b) => (b.type === "text" ? [b.text] : []))
        .join("\n")
        .trim();
      if (text) parts.push(text);
    } else if (msg.role === "toolResult") {
      const text = msg.content
        .flatMap((b) => (b.type === "text" && "text" in b ? [String(b.text)] : []))
        .join("\n")
        .trim();
      if (text) parts.push(`[${msg.toolName}] ${text}`);
    }
  }
  return parts.join("\n");
}

function searchDurableHistory(
  entries: readonly EntryRecord[],
  query: string,
  limit = 5,
): Array<{ entryId: number; kind: string; snippet: string }> {
  const tokens = query
    .toLowerCase()
    .split(/[^a-z0-9_-]+/)
    .filter((t) => t.length >= 2);
  const scored: Array<{ entryId: number; kind: string; snippet: string; score: number }> = [];

  for (const entry of entries) {
    if (CompactionEntry.is(entry) || entry.kind === "pi.system") continue;
    const text = extractEntryPlainText(entry);
    if (!text) continue;
    const lower = text.toLowerCase();
    let score = 0;
    for (const token of tokens) {
      if (lower.includes(token)) score += 1;
    }
    if (tokens.length === 0 || score > 0) {
      scored.push({
        entryId: Number(entry.id),
        kind: entry.kind,
        snippet: text.slice(0, 600),
        score,
      });
    }
  }

  return scored
    .sort((a, b) => b.score - a.score || b.entryId - a.entryId)
    .slice(0, Math.max(1, Math.min(limit, 10)))
    .map(({ entryId, kind, snippet }) => ({ entryId, kind, snippet }));
}

async function runCompactionCaseForArm(options: {
  readonly mode: CompactionMode;
  readonly threshold: number;
  readonly evalCase: CompactionRecallEvalCase;
  readonly ctx: MatrixCallCtx;
  readonly baseSystemPrompt: string;
}): Promise<CompactionCaseOutcome> {
  const instrumentedModels = instrumentModelsForCompaction(
    options.ctx,
    `eval.matrix.compaction.${options.mode}.summarize`,
  );

  // Compute token budget thresholds over the case entries using Pi AI's exact estimator
  // (the same estimator Pi Durable's `selectCut` uses).
  const seededMessages = options.evalCase.entries.flatMap((e) => toPiMessages(e.model));
  const followUpMsg: Message = {
    role: "user",
    content: options.evalCase.followUpQuestion,
    timestamp: Date.now(),
  };
  const prefixTokens = seededMessages.reduce((sum, m) => sum + estimateMessageTokens(m), 0);
  const followUpTokens = estimateMessageTokens(followUpMsg);
  const totalTokens = prefixTokens + followUpTokens;

  // Threshold sweep mapped onto Pi Durable's `compaction.keepRecentTokens`:
  // - threshold <= 0.55 (aggressive): keepRecentTokens = 0 -> compacts all prior entries before follow-up.
  // - 0.55 < threshold < 0.85 (standard): keep newest ~35% of prefix tokens + follow-up verbatim.
  // - threshold >= 0.85 (late): keepRecentTokens > totalTokens -> Pi Durable's `selectCut` defers compaction.
  const keepRecentTokens =
    options.threshold >= 0.85
      ? totalTokens + 10_000
      : options.threshold > 0.55
        ? Math.max(followUpTokens + 1, Math.floor(prefixTokens * 0.35) + followUpTokens)
        : 0;

  const storage = new MemoryStorage();
  const registry = createRegistry();
  const extensions: Extension[] = [];

  if (options.mode === "custom") {
    // Real production `createCompactionHook` (`src/compaction.ts`) wired through Pi Durable's
    // `CompactionTask.beforeCompact`. Telemetry/SpendGuard are already metered by
    // `instrumentedModels` so custom and builtin are accounted identically under `runId`.
    const customCompactionExt = defineExtension({
      name: "eval.compaction.custom",
      hooks: [
        createCompactionHook({
          getModels: () => instrumentedModels,
          modelRef: options.ctx.modelRef,
          thinkingLevel: options.ctx.thinkingLevel,
          resolveSessionId: () => `${options.ctx.sessionId}:compaction`,
        }),
      ],
    });
    registry.install(customCompactionExt);
    extensions.push(customCompactionExt);
  }
  // When `options.mode === "builtin"`, NO `beforeCompact` hook is installed at all:
  // Pi Durable's own built-in `CompactionTask` runs unmodified.

  const harness = await Harness.open(
    storage,
    {
      models: instrumentedModels,
      registry,
      settings: {
        extensions,
        retry: { enabled: false, maxRetries: 0 },
        compaction: {
          enabled: true,
          keepRecentTokens,
          reserveTokens: 4_096,
        },
        steeringMode: "all",
        followUpMode: "all",
      },
    },
    BACKGROUND_CONTEXT,
  );

  try {
    const root = await harness.root(BACKGROUND_CONTEXT, {
      agent: {
        model: options.ctx.modelRef,
        thinkingLevel: options.ctx.thinkingLevel,
        extensions,
      },
    });
    await root.configure(
      {
        model: options.ctx.modelRef,
        thinkingLevel: options.ctx.thinkingLevel,
        extensions,
      },
      BACKGROUND_CONTEXT,
    );

    const durableIdByCaseId = new Map<number, number>();
    let followUpEntryId = 0;

    await root.commit(async (tx) => {
      const seenCallIds = new Set<string>();
      for (const e of options.evalCase.entries) {
        const piMsgs = toPiMessages(e.model);
        const orphanedResults = piMsgs.filter(
          (m): m is Extract<Message, { role: "toolResult" }> =>
            m.role === "toolResult" && !seenCallIds.has(m.toolCallId),
        );
        if (orphanedResults.length > 0) {
          // Ensure Pi Durable's `orderToolResults` preserves fixtures whose recorded
          // `toolResult` entry lacks a preceding `assistant` `toolCall` entry.
          await tx.appendEntry(root.id, {
            kind: "pi.assistant",
            model: [
              {
                role: "assistant",
                content: orphanedResults.map((r) => ({
                  type: "toolCall" as const,
                  id: r.toolCallId,
                  name: r.toolName,
                  arguments: {},
                })),
                api: "replay",
                provider: "replay",
                model: "replay",
                usage: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
                stopReason: "toolUse",
                timestamp: orphanedResults[0]?.timestamp ?? 1_700_000_000_000,
              },
            ],
          });
          for (const r of orphanedResults) seenCallIds.add(r.toolCallId);
        }
        for (const m of piMsgs) {
          if (m.role === "assistant") {
            for (const block of m.content) {
              if (block.type === "toolCall") seenCallIds.add(block.id);
            }
          }
        }
        const id = await tx.appendEntry(root.id, {
          kind: e.kind,
          model: piMsgs,
        });
        durableIdByCaseId.set(e.id, Number(id));
      }
      const fuId = await tx.appendEntry(root.id, {
        kind: "pi.user",
        model: [followUpMsg],
      });
      followUpEntryId = Number(fuId);
    }, BACKGROUND_CONTEXT);

    // Run Pi Durable's real `CompactionTask` (with no hook for `builtin`, or `createCompactionHook` for `custom`).
    const taskId = await root.compact(undefined, BACKGROUND_CONTEXT);
    const completed = await harness.waitForTask(taskId, BACKGROUND_CONTEXT);
    if (
      completed.state.outcome.status === "completed" &&
      completed.state.outcome.result.submissionId !== undefined
    ) {
      const sub = await harness.submission(
        completed.state.outcome.result.submissionId,
        BACKGROUND_CONTEXT,
      );
      await sub?.wait(BACKGROUND_CONTEXT);
    }

    const allEntriesPage = await root.entries({}, 2000, undefined, BACKGROUND_CONTEXT);
    const allEntries = allEntriesPage.items;
    const compEntry = [...allEntries].reverse().find(CompactionEntry.is);
    const compactionTriggered = compEntry !== undefined;

    const view = await root.context(BACKGROUND_CONTEXT);
    const initialMessages = sanitizeContextMessagesForModel(view.messages);

    // Extract compacted summary text & check whether `#N` anchors for compacted entries were preserved.
    const summaryText = compEntry ? extractEntryPlainText(compEntry) : "";
    const keptEntryIds = new Set(view.entries.map((e) => Number(e.id)));
    const compactedDurableIds = new Set(
      allEntries
        .filter(
          (e) =>
            !CompactionEntry.is(e) &&
            Number(e.id) !== followUpEntryId &&
            !keptEntryIds.has(Number(e.id)),
        )
        .map((e) => Number(e.id)),
    );

    let anchorsPreserved = true;
    if (compactionTriggered) {
      for (const caseAnchorId of options.evalCase.expected.requiredAnchors) {
        const durableId = durableIdByCaseId.get(caseAnchorId);
        if (!durableId || !compactedDurableIds.has(durableId)) continue;
        const hasAnchorLine = new RegExp(`^- #${durableId}\\s+\\[`, "m").test(summaryText);
        const hasInlineRef = summaryText.includes(`(#${durableId})`);
        if (!hasAnchorLine && !hasInlineRef) {
          anchorsPreserved = false;
        }
      }
    }

    const priorEntriesForSearch = allEntries.filter((e) => Number(e.id) !== followUpEntryId);
    const calledTools: string[] = [];
    const readDurableEntryIds = new Set<number>();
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
          tools: [HISTORY_READ_TOOL, HISTORY_RECALL_TOOL],
        },
        1024,
      );
      messages.push(response);
      finalText = extractText(response);
      const toolCalls = extractToolCalls(response);
      if (toolCalls.length === 0) break;

      for (const call of toolCalls) {
        calledTools.push(call.name);
        if (call.name === "history_read") {
          const requestedId = Number(call.arguments.entry_id);
          const resolvedId = Number.isInteger(requestedId)
            ? requestedId
            : (durableIdByCaseId.get(requestedId) ?? requestedId);
          let resultText = `Entry #${requestedId} not found.`;
          let isError = true;
          if (Number.isSafeInteger(resolvedId) && resolvedId >= 1) {
            let readRes = await root.commit(
              (tx) =>
                readConversationHistory(tx, root.id, {
                  entryId: resolvedId,
                  before: 0,
                  after: 0,
                }),
              BACKGROUND_CONTEXT,
            );
            if (!readRes.found && durableIdByCaseId.has(requestedId)) {
              const mappedId = durableIdByCaseId.get(requestedId) ?? resolvedId;
              readRes = await root.commit(
                (tx) =>
                  readConversationHistory(tx, root.id, {
                    entryId: mappedId,
                    before: 0,
                    after: 0,
                  }),
                BACKGROUND_CONTEXT,
              );
            }
            if (readRes.found && readRes.entries.length > 0) {
              for (const ent of readRes.entries) {
                readDurableEntryIds.add(ent.entryId);
              }
              resultText = JSON.stringify(readRes.entries);
              isError = false;
            }
          }
          messages.push({
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: [{ type: "text", text: resultText }],
            isError,
            timestamp: Date.now(),
          });
          continue;
        }

        if (call.name === "history_recall") {
          const query = typeof call.arguments.query === "string" ? call.arguments.query : "";
          const limit =
            typeof call.arguments.limit === "number" && Number.isFinite(call.arguments.limit)
              ? call.arguments.limit
              : 5;
          const hits = searchDurableHistory(priorEntriesForSearch, query, limit);
          messages.push({
            role: "toolResult",
            toolCallId: call.id,
            toolName: call.name,
            content: [
              {
                type: "text",
                text:
                  hits.length > 0
                    ? JSON.stringify({ query, matches: hits })
                    : JSON.stringify({ query, matches: [], note: "No matching entries found." }),
              },
            ],
            isError: false,
            timestamp: Date.now(),
          });
          continue;
        }

        messages.push({
          role: "toolResult",
          toolCallId: call.id,
          toolName: call.name,
          content: [{ type: "text", text: `Unknown tool: ${call.name}` }],
          isError: true,
          timestamp: Date.now(),
        });
      }
    }

    // Primary compaction score (BL-92 AC 2): BOTH `custom` and `builtin` are scored strictly on
    // whether the expected answer is recalled, never penalized for omitting `#N` anchors.
    const lower = finalText.toLowerCase();
    const replyPassed = (options.evalCase.expected.replyMustContain ?? []).every((needle) =>
      lower.includes(needle.toLowerCase()),
    );

    // Secondary diagnostic: `#N` anchor preservation + targeted `history_read` retrieval.
    let anchorRecallPassed = replyPassed && anchorsPreserved;
    if (compactionTriggered) {
      for (const tool of options.evalCase.expected.requiredRecallTools ?? []) {
        if (!calledTools.includes(tool)) anchorRecallPassed = false;
      }
      for (const expectedCaseId of options.evalCase.expected.expectedReadEntryIds ?? []) {
        const expectedDurableId = durableIdByCaseId.get(expectedCaseId);
        if (
          expectedDurableId &&
          compactedDurableIds.has(expectedDurableId) &&
          !readDurableEntryIds.has(expectedDurableId)
        ) {
          anchorRecallPassed = false;
        }
      }
    }

    return {
      caseId: options.evalCase.id,
      passed: replyPassed,
      anchorRecallPassed,
      compactionTriggered,
      calledTools,
    };
  } finally {
    await harness.close(BACKGROUND_CONTEXT);
  }
}

function createEmptySpread(): MetricWithSpread {
  return computeMetricWithSpread([]);
}

/**
 * Compares two `MetricWithSpread` values under the plan's noise rule (`docs/harness-2027.md` §5):
 * a difference counts only when `|a.mean - b.mean| > a.spread + b.spread`.
 */
export function isOutsideCombinedSpread(a: MetricWithSpread, b: MetricWithSpread): boolean {
  return Math.abs(a.mean - b.mean) > a.spread + b.spread + 1e-9;
}

/**
 * Runs the tool dispatch (`lazy`, `pinned`, `deferred`, `codemode`) against the
 * production tool surface and compaction (`custom`, `builtin` via real Pi Durable
 * `CompactionTask` across thresholds) benchmark matrix across one or more models,
 * honoring `SpendGuard` and reporting mean ± spread.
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

  const productionTools =
    includeDispatch && toolRoutingCases.length > 0
      ? (options.productionTools ?? (await loadProductionToolSurface()))
      : [];

  const db = new Database(":memory:");
  const telemetry = new SqliteTelemetryContext(db);
  const spendGuard = new SpendGuard({
    telemetry,
    budgets: {
      per_turn_usd: budgetUsd,
      per_deep_job_usd: budgetUsd,
      daily_usd: budgetUsd,
      max_tool_steps_per_turn: 400,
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
          const repeatOutcomes: DispatchRepeatOutcome[] = [];
          let schemaCount = 0;

          for (let r = 0; r < repeat; r++) {
            const runId = `matrix:dispatch:${arm}:${modelLabel}:r${r + 1}:${randomUUID().slice(0, 8)}`;
            let passedCount = 0;
            let totalCalls = 0;
            let executedCases = 0;
            const caseOutcomes: DispatchCaseOutcome[] = [];

            try {
              for (const evalCase of toolRoutingCases) {
                const ctx: MatrixCallCtx = {
                  models: modelEntry.registry,
                  modelRef: modelEntry.ref,
                  thinkingLevel,
                  telemetry,
                  spendGuard,
                  runId,
                  // Share session affinity across cases in the same `(arm, repeat)` so stable
                  // system + tool prefixes warm provider prompt caches like consecutive turns.
                  sessionId: runId,
                };
                const res = await runDispatchCaseForArm({
                  arm,
                  evalCase,
                  ctx,
                  baseSystemPrompt,
                  policy,
                  workerPool,
                  productionTools,
                });
                schemaCount = res.schemaCount;
                totalCalls += res.underlyingToolCalls;
                executedCases += 1;
                if (res.passed) passedCount += 1;
                caseOutcomes.push(res);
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
            const acc = executedCases > 0 ? passedCount / executedCases : 0;
            const avgCalls = executedCases > 0 ? totalCalls / executedCases : 0;
            accSamples.push(acc);
            cacheSamples.push(spanMetrics.cacheHitRatio);
            p50Samples.push(spanMetrics.latencyP50Ms);
            p95Samples.push(spanMetrics.latencyP95Ms);
            costSamples.push(spanMetrics.costUsd);
            toolCallSamples.push(avgCalls);
            repeatOutcomes.push({
              repeat: r + 1,
              accuracy: acc,
              cacheHitRatio: spanMetrics.cacheHitRatio,
              latencyP50Ms: spanMetrics.latencyP50Ms,
              latencyP95Ms: spanMetrics.latencyP95Ms,
              costUsd: spanMetrics.costUsd,
              avgToolCalls: avgCalls,
              cases: caseOutcomes,
            });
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
            repeats: repeatOutcomes,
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
            const repeatOutcomes: CompactionRepeatOutcome[] = [];
            let triggered = false;

            for (let r = 0; r < repeat; r++) {
              const runId = `matrix:compaction:${mode}:${threshold}:${modelLabel}:r${r + 1}:${randomUUID().slice(0, 8)}`;
              let passedCount = 0;
              let anchorCount = 0;
              let executedCases = 0;
              const caseOutcomes: CompactionCaseOutcome[] = [];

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
                  if (res.compactionTriggered) triggered = true;
                  executedCases += 1;
                  if (res.passed) passedCount += 1;
                  if (res.anchorRecallPassed) anchorCount += 1;
                  caseOutcomes.push(res);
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
              const acc = executedCases > 0 ? passedCount / executedCases : 0;
              const anchorRate = executedCases > 0 ? anchorCount / executedCases : 0;
              accSamples.push(acc);
              anchorSamples.push(anchorRate);
              cacheSamples.push(spanMetrics.cacheHitRatio);
              p50Samples.push(spanMetrics.latencyP50Ms);
              p95Samples.push(spanMetrics.latencyP95Ms);
              costSamples.push(spanMetrics.costUsd);
              repeatOutcomes.push({
                repeat: r + 1,
                accuracy: acc,
                anchorRecallRate: anchorRate,
                cacheHitRatio: spanMetrics.cacheHitRatio,
                latencyP50Ms: spanMetrics.latencyP50Ms,
                latencyP95Ms: spanMetrics.latencyP95Ms,
                costUsd: spanMetrics.costUsd,
                cases: caseOutcomes,
              });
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
              repeats: repeatOutcomes,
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
    productionToolCount: productionTools.length,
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
    "# Tool Dispatch & Compaction Benchmark Matrix",
    "",
    `- **Generated:** ${report.generatedAt}`,
    `- **Models:** ${report.models.map((m) => `\`${m.model}\``).join(", ")}`,
    `- **Production Tool Surface:** ${report.productionToolCount} schemas`,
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
        "### Compaction Arms (Answer Recall Primary; Anchor Recall Diagnostic)",
        "",
        "| Mode | Threshold | Compacted | Answer Recall | Anchor Recall | Cache Hit | p50 / p95 Latency | USD Cost |",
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
