import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import type {
  AssistantMessage,
  Message,
  Models,
  ModelThinkingLevel,
  TextContent,
  ToolCall,
} from "@earendil-works/pi-ai";
import type { ConversationId, ModelRef } from "@earendil-works/pi-durable";
import { GenerationTask, hook, ToolTask } from "@earendil-works/pi-durable";
import { hasMutationSink, type ToolLabel } from "../policy/labels.ts";
import {
  AGENT_ATTRS,
  computeCacheHitRatio,
  extractCacheMissReason,
  GEN_AI_ATTRS,
  OTEL_GENAI_CONVENTION_VERSION,
  type PerMillionTokenRates,
  sanitizeErrorMessage,
  sanitizeSpanAttributes,
  type TelemetryCaller,
} from "../telemetry/conventions.ts";
import { BudgetExceededError, SpendGuard } from "../telemetry/spend-guard.ts";
import type { SqliteTelemetryContext } from "../telemetry/sqlite-adapter.ts";
import {
  buildShadowComparisonReport,
  type ShadowComparisonReport,
  type ShadowReportFilter,
} from "./report.ts";
import { type ShadowRunStatus, ShadowRunStore } from "./store.ts";

export interface ShadowModelTarget {
  readonly model: ModelRef;
  readonly thinkingLevel: ModelThinkingLevel;
}

export interface ShadowRunnerConfig {
  readonly enabled: boolean;
  readonly sample_rate: number;
  readonly candidate?: ShadowModelTarget;
  readonly triage_candidate?: ShadowModelTarget;
  readonly timeout_ms: number;
  readonly max_concurrency: number;
  readonly retention_days: number;
  readonly max_runs: number;
  readonly budgets: {
    readonly per_turn_usd: number;
    readonly daily_usd: number;
    readonly max_tool_steps_per_turn: number;
  };
}

export interface ShadowRunnerOptions {
  readonly db: Database;
  readonly telemetry: SqliteTelemetryContext;
  readonly getModels: () => Models;
  readonly config: ShadowRunnerConfig;
  readonly resolveToolLabel: (toolName: string, args: Record<string, unknown>) => ToolLabel;
  readonly resolveConversationMeta: (conversationId: ConversationId) => {
    readonly caller: TelemetryCaller;
    /** Provider of the session's chosen model; an answer from another one came from a backup. */
    readonly provider?: string;
    readonly sessionId?: string;
    readonly runId?: string;
  };
  readonly fallbackRates?: Readonly<Record<string, PerMillionTokenRates>>;
  readonly random?: () => number;
  readonly now?: () => number;
}

export interface ShadowTriageDecision {
  readonly action: string;
  readonly urgency?: string;
}

export interface ShadowTriageInput {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly primaryModel: string;
  readonly primaryDecision: ShadowTriageDecision;
  readonly primaryLatencyMs: number;
  readonly primaryCostUsd: number;
  readonly primaryInputTokens: number;
  readonly primaryOutputTokens: number;
  readonly parseDecision: (
    rawText: string,
  ) =>
    | { readonly ok: true; readonly decision: ShadowTriageDecision }
    | { readonly ok: false; readonly error: string };
}

interface RecordedPrimaryRead {
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
  readonly resultText: string;
  readonly isError: boolean;
}

interface CapturedPrimaryTurn {
  readonly conversationId: ConversationId;
  readonly sessionId?: string;
  runId?: string;
  readonly startedAt: number;
  readonly initialMessages: Message[];
  primaryModel: string;
  primaryCostUsd: number;
  primaryInputTokens: number;
  primaryOutputTokens: number;
  readonly primaryTools: string[];
  readonly recordedReads: RecordedPrimaryRead[];
}

/**
 * Kernel tools that create local artifacts, questions, handoffs, plans, or deep jobs.
 * Never executed in shadow runs even if their IFC label omits `sink: "mutation"`.
 */
const NON_EXECUTING_KERNEL_TOOLS = new Set<string>([
  "ask_user",
  "create_draft",
  "create_handoff",
  "run_deep_task",
  "propose_plan",
]);

function extractToolCalls(message: AssistantMessage): ToolCall[] {
  return message.content.filter((block): block is ToolCall => block.type === "toolCall");
}

function extractAssistantText(message: AssistantMessage): string {
  return message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function extractToolResultText(
  content: readonly { readonly type: string; readonly text?: string }[] | undefined,
): string {
  if (!Array.isArray(content)) return "";
  return content
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

function normalizeArgs(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === "object" && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
}

function argsEqual(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  const keysA = Object.keys(a).sort();
  const keysB = Object.keys(b).sort();
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const key = keysA[i];
    if (key === undefined || key !== keysB[i]) return false;
    if (JSON.stringify(a[key]) !== JSON.stringify(b[key])) return false;
  }
  return true;
}

function computeToolChoiceExactMatch(
  primaryTools: readonly string[],
  candidateTools: readonly string[],
): boolean {
  if (primaryTools.length !== candidateTools.length) return false;
  for (let i = 0; i < primaryTools.length; i++) {
    if (primaryTools[i] !== candidateTools[i]) return false;
  }
  return true;
}

function computeToolChoiceJaccard(
  primaryTools: readonly string[],
  candidateTools: readonly string[],
): number {
  const setA = new Set(primaryTools);
  const setB = new Set(candidateTools);
  if (setA.size === 0 && setB.size === 0) return 1;
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

function replayPrimaryRead(
  recordedReads: readonly RecordedPrimaryRead[],
  usedIndices: Set<number>,
  toolName: string,
  args: Record<string, unknown>,
):
  | { readonly matched: true; readonly resultText: string; readonly isError: boolean }
  | { readonly matched: false } {
  // 1. Prefer unused recorded read with matching toolName and identical arguments.
  for (let i = 0; i < recordedReads.length; i++) {
    if (usedIndices.has(i)) continue;
    const rec = recordedReads[i];
    if (rec && rec.toolName === toolName && argsEqual(rec.arguments, args)) {
      usedIndices.add(i);
      return { matched: true, resultText: rec.resultText, isError: rec.isError };
    }
  }
  // 2. Otherwise prefer next unused recorded read for toolName.
  for (let i = 0; i < recordedReads.length; i++) {
    if (usedIndices.has(i)) continue;
    const rec = recordedReads[i];
    if (rec && rec.toolName === toolName) {
      usedIndices.add(i);
      return { matched: true, resultText: rec.resultText, isError: rec.isError };
    }
  }
  // 3. Fallback to any recorded read for toolName.
  for (let i = 0; i < recordedReads.length; i++) {
    const rec = recordedReads[i];
    if (rec && rec.toolName === toolName) {
      return { matched: true, resultText: rec.resultText, isError: rec.isError };
    }
  }
  return { matched: false };
}

/**
 * Forks sampled live primary runs (conversation turns and inbox triage) into isolated
 * in-memory candidate model runs with replayed reads, non-executing mutations, zero
 * channel/memory/storage side effects, and a dedicated SpendGuard budget.
 */
export class ShadowRunner {
  readonly store: ShadowRunStore;
  readonly spendGuard: SpendGuard;
  private readonly telemetry: SqliteTelemetryContext;
  private readonly getModels: () => Models;
  private readonly config: ShadowRunnerConfig;
  private readonly resolveToolLabel: ShadowRunnerOptions["resolveToolLabel"];
  private readonly resolveConversationMeta: ShadowRunnerOptions["resolveConversationMeta"];
  private readonly random: () => number;
  private readonly now: () => number;

  private readonly activePrimaryTurns = new Map<ConversationId, CapturedPrimaryTurn>();
  private readonly unsampledTurns = new Set<ConversationId>();
  private readonly inFlight = new Set<Promise<void>>();
  private readonly activeControllers = new Set<AbortController>();
  private closed = false;

  constructor(options: ShadowRunnerOptions) {
    this.store = new ShadowRunStore(options.db, options.now);
    this.telemetry = options.telemetry;
    this.getModels = options.getModels;
    this.config = options.config;
    this.resolveToolLabel = options.resolveToolLabel;
    this.resolveConversationMeta = options.resolveConversationMeta;
    this.random = options.random ?? Math.random;
    this.now = options.now ?? Date.now;
    this.spendGuard = new SpendGuard({
      telemetry: options.telemetry,
      budgets: {
        per_turn_usd: options.config.budgets.per_turn_usd,
        per_deep_job_usd: 0,
        daily_usd: options.config.budgets.daily_usd,
        max_tool_steps_per_turn: options.config.budgets.max_tool_steps_per_turn,
        live_voice_daily_minutes: 0,
      },
      callerScope: "shadow",
      fallbackRates: options.fallbackRates,
      now: this.now,
    });
  }

  isEnabled(): boolean {
    return this.config.enabled && !this.closed;
  }

  isMutatingTool(toolName: string, args: Record<string, unknown>): boolean {
    if (NON_EXECUTING_KERNEL_TOOLS.has(toolName)) return true;
    const label = this.resolveToolLabel(toolName, args);
    return hasMutationSink(label);
  }

  private shouldSample(): boolean {
    if (!this.isEnabled()) return false;
    if (this.config.sample_rate <= 0) return false;
    if (this.inFlight.size >= this.config.max_concurrency) return false;
    if (this.config.sample_rate >= 1) return true;
    return this.random() < this.config.sample_rate;
  }

  cancelPrimaryTurn(conversationId: ConversationId): void {
    this.activePrimaryTurns.delete(conversationId);
    this.unsampledTurns.delete(conversationId);
  }

  pruneRetention(nowMs = this.now()): number {
    return this.store.pruneRetention(
      { retention_days: this.config.retention_days, max_runs: this.config.max_runs },
      nowMs,
    );
  }

  getReport(filter?: ShadowReportFilter): ShadowComparisonReport {
    return buildShadowComparisonReport(this.store, {
      nowMs: this.now(),
      ...filter,
    });
  }

  /** Waits for all currently scheduled background shadow runs to settle. */
  async flush(): Promise<void> {
    while (this.inFlight.size > 0) {
      await Promise.allSettled([...this.inFlight]);
    }
  }

  close(): void {
    this.closed = true;
    this.activePrimaryTurns.clear();
    this.unsampledTurns.clear();
    for (const controller of this.activeControllers) {
      controller.abort();
    }
    this.activeControllers.clear();
  }

  private scheduleBackground(work: () => Promise<void>): void {
    if (this.closed || this.inFlight.size >= this.config.max_concurrency) return;
    let promise: Promise<void>;
    promise = work()
      .catch(() => {
        // Shadow runs must never crash or surface errors to the primary runtime.
      })
      .finally(() => {
        this.inFlight.delete(promise);
      });
    this.inFlight.add(promise);
  }

  /**
   * Pi Durable `GenerationTask` hook installed AFTER `volatileEnvelopeHook`.
   * Captures the exact forked input context on sampled `"main"` turns and launches
   * the candidate shadow run asynchronously once the primary turn finishes.
   */
  createGenerationHook() {
    return hook(GenerationTask, {
      beforeRequest: async (request, api) => {
        if (!this.isEnabled() || !this.config.candidate) return undefined;
        if (
          this.activePrimaryTurns.has(api.conversationId) ||
          this.unsampledTurns.has(api.conversationId)
        ) {
          return undefined;
        }
        const meta = this.resolveConversationMeta(api.conversationId);
        if (meta.caller !== "main") {
          this.unsampledTurns.add(api.conversationId);
          return undefined;
        }
        if (!this.shouldSample()) {
          this.unsampledTurns.add(api.conversationId);
          return undefined;
        }

        const clonedMessages = structuredClone(request.messages) as Message[];
        this.activePrimaryTurns.set(api.conversationId, {
          conversationId: api.conversationId,
          sessionId: meta.sessionId,
          runId: meta.runId,
          startedAt: this.now(),
          initialMessages: clonedMessages,
          primaryModel: "",
          primaryCostUsd: 0,
          primaryInputTokens: 0,
          primaryOutputTokens: 0,
          primaryTools: [],
          recordedReads: [],
        });
        return undefined;
      },

      afterResponse: async (message, api) => {
        const captured = this.activePrimaryTurns.get(api.conversationId);
        if (!captured) {
          if (message.stopReason !== "toolUse") {
            this.unsampledTurns.delete(api.conversationId);
          }
          return;
        }

        const meta = this.resolveConversationMeta(api.conversationId);
        if (!captured.runId && meta.runId) {
          captured.runId = meta.runId;
        }
        if (meta.provider && message.provider !== meta.provider) {
          this.activePrimaryTurns.delete(api.conversationId);
          if (message.stopReason === "toolUse") this.unsampledTurns.add(api.conversationId);
          return;
        }

        const resolvedCost = this.spendGuard.resolveCost(
          message.provider,
          message.responseModel ?? message.model,
          message.usage,
        );
        captured.primaryModel = `${message.provider}/${message.responseModel ?? message.model}`;
        captured.primaryCostUsd += resolvedCost.costUsd;
        captured.primaryInputTokens += message.usage?.input ?? 0;
        captured.primaryOutputTokens += message.usage?.output ?? 0;

        if (message.stopReason !== "toolUse") {
          this.activePrimaryTurns.delete(api.conversationId);
          if (message.stopReason === "stop" || message.stopReason === "length") {
            const primaryLatencyMs = Math.max(0, this.now() - captured.startedAt);
            this.scheduleBackground(() => this.executeShadowTurn(captured, primaryLatencyMs));
          }
        }
      },
    });
  }

  /**
   * Pi Durable `ToolTask` hook that records primary tool names and read-only tool
   * outputs for sampled turns so the shadow candidate can replay reads offline.
   */
  createToolHook() {
    return hook(ToolTask, {
      afterTool: async (call, result, api) => {
        const captured = this.activePrimaryTurns.get(api.conversationId);
        if (!captured) return undefined;

        const args = normalizeArgs(call.arguments);
        captured.primaryTools.push(call.name);
        if (!this.isMutatingTool(call.name, args)) {
          captured.recordedReads.push({
            toolName: call.name,
            arguments: structuredClone(args),
            resultText: extractToolResultText(result.content),
            isError: Boolean(result.isError),
          });
        }
        return undefined;
      },
    });
  }

  private async executeShadowTurn(
    captured: CapturedPrimaryTurn,
    primaryLatencyMs: number,
  ): Promise<void> {
    const target = this.config.candidate;
    if (!target || this.closed) return;

    const candidateModelLabel = `${target.model.provider}/${target.model.modelId}`;
    const shadowConvId = `shadow:${randomUUID()}` as unknown as ConversationId;
    const models = this.getModels();
    const candidateModel = models.getModel(target.model.provider, target.model.modelId);
    if (!candidateModel) {
      this.store.record({
        kind: "turn",
        createdAt: this.now(),
        sessionId: captured.sessionId ?? null,
        runId: captured.runId ?? null,
        primaryModel: captured.primaryModel || "unknown",
        candidateModel: candidateModelLabel,
        status: "error",
        errorMessage: `Shadow candidate model not found: ${candidateModelLabel}`,
        primaryLatencyMs,
        candidateLatencyMs: 0,
        primaryCostUsd: captured.primaryCostUsd,
        candidateCostUsd: 0,
        primaryInputTokens: captured.primaryInputTokens,
        primaryOutputTokens: captured.primaryOutputTokens,
        primaryTools: captured.primaryTools,
        candidateTools: [],
        decisionMatch: false,
      });
      return;
    }

    const controller = new AbortController();
    this.activeControllers.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.config.timeout_ms);
    timer.unref?.();

    const startedAt = this.now();
    this.spendGuard.beginRun(shadowConvId, "shadow");

    const forkedMessages: Message[] = structuredClone(captured.initialMessages);
    const usedReadIndices = new Set<number>();
    const candidateTools: string[] = [];
    const candidateMutations: string[] = [];
    let candidateReplayedReads = 0;
    let candidateReadMisses = 0;
    let candidateCostUsd = 0;
    let candidateInputTokens = 0;
    let candidateOutputTokens = 0;
    let candidateCacheReadTokens = 0;
    let candidateCacheWriteTokens = 0;
    let candidateReasoningTokens = 0;
    let status: ShadowRunStatus = "completed";
    let errorMessage: string | null = null;
    let resolvedCandidateModel = candidateModelLabel;
    let reachedTerminalResponse = false;

    const maxSteps = this.config.budgets.max_tool_steps_per_turn;
    const maxRounds = Math.max(1, (maxSteps > 0 ? maxSteps : 15) + 1);

    try {
      await this.telemetry.startSpan(
        {
          name: "agent.shadow.turn",
          attributes: sanitizeSpanAttributes({
            [GEN_AI_ATTRS.CONVENTION_VERSION]: OTEL_GENAI_CONVENTION_VERSION,
            [GEN_AI_ATTRS.OPERATION_NAME]: "invoke_agent",
            [GEN_AI_ATTRS.SYSTEM]: candidateModel.provider,
            [GEN_AI_ATTRS.REQUEST_MODEL]: candidateModel.id,
            [AGENT_ATTRS.CALLER]: "shadow",
            ...(captured.sessionId ? { [AGENT_ATTRS.SESSION_ID]: captured.sessionId } : {}),
            ...(captured.runId ? { [AGENT_ATTRS.RUN_ID]: captured.runId } : {}),
          }),
        },
        async (span) => {
          for (let round = 0; round < maxRounds; round++) {
            if (controller.signal.aborted) {
              status = timedOut ? "timeout" : "error";
              errorMessage = timedOut
                ? `shadow turn timed out after ${this.config.timeout_ms}ms`
                : "shadow turn aborted";
              break;
            }

            const budgetCheck = this.spendGuard.checkBeforeModelRequest(
              shadowConvId,
              "shadow",
              this.now(),
            );
            if (!budgetCheck.ok) {
              status = "budget_exceeded";
              errorMessage = budgetCheck.trip.notice;
              span.setAttributes(
                sanitizeSpanAttributes({
                  [AGENT_ATTRS.BUDGET_EXCEEDED]: true,
                  [AGENT_ATTRS.BUDGET_LIMIT]: budgetCheck.trip.limit,
                }),
              );
              break;
            }

            const response = await models.completeSimple(
              candidateModel,
              { messages: [...forkedMessages] },
              {
                signal: controller.signal,
                telemetryContext: span,
                ...(target.thinkingLevel !== "off" ? { reasoning: target.thinkingLevel } : {}),
              },
            );

            resolvedCandidateModel = `${response.provider}/${response.responseModel ?? response.model}`;
            const cost = this.spendGuard.recordModelUsage({
              conversationId: shadowConvId,
              caller: "shadow",
              provider: response.provider,
              modelId: response.responseModel ?? response.model,
              usage: response.usage,
              nowMs: this.now(),
            });
            candidateCostUsd += cost.costUsd;
            candidateInputTokens += response.usage?.input ?? 0;
            candidateOutputTokens += response.usage?.output ?? 0;
            candidateCacheReadTokens += response.usage?.cacheRead ?? 0;
            candidateCacheWriteTokens += response.usage?.cacheWrite ?? 0;
            candidateReasoningTokens += response.usage?.reasoning ?? 0;

            const cacheMissReason = extractCacheMissReason(response);
            const cacheHitRatio = response.usage
              ? computeCacheHitRatio(
                  response.usage.input,
                  response.usage.cacheRead,
                  response.usage.cacheWrite,
                )
              : null;
            span.setAttributes(
              sanitizeSpanAttributes({
                [GEN_AI_ATTRS.RESPONSE_MODEL]: response.responseModel ?? response.model,
                [GEN_AI_ATTRS.RESPONSE_FINISH_REASONS]: [response.stopReason],
                [GEN_AI_ATTRS.USAGE_INPUT_TOKENS]: candidateInputTokens,
                [GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS]: candidateOutputTokens,
                [GEN_AI_ATTRS.USAGE_CACHE_READ_TOKENS]: candidateCacheReadTokens,
                [GEN_AI_ATTRS.USAGE_CACHE_WRITE_TOKENS]: candidateCacheWriteTokens,
                ...(candidateReasoningTokens > 0
                  ? { [GEN_AI_ATTRS.USAGE_REASONING_TOKENS]: candidateReasoningTokens }
                  : {}),
                [AGENT_ATTRS.COST_USD]: candidateCostUsd,
                [AGENT_ATTRS.COST_SOURCE]: cost.source,
                ...(cacheHitRatio !== null ? { [AGENT_ATTRS.CACHE_HIT_RATIO]: cacheHitRatio } : {}),
                ...(cacheMissReason ? { [AGENT_ATTRS.CACHE_MISS_REASON]: cacheMissReason } : {}),
              }),
            );

            if (response.stopReason === "aborted" || timedOut) {
              status = "timeout";
              errorMessage =
                response.errorMessage ?? `shadow turn timed out after ${this.config.timeout_ms}ms`;
              break;
            }
            if (response.stopReason === "error") {
              status = "error";
              errorMessage = response.errorMessage ?? "shadow candidate returned error stopReason";
              break;
            }

            forkedMessages.push(response);
            const calls = extractToolCalls(response);
            if (response.stopReason !== "toolUse" || calls.length === 0) {
              status = "completed";
              reachedTerminalResponse = true;
              break;
            }

            let trippedStepBudget = false;
            for (const call of calls) {
              const stepCheck = this.spendGuard.checkBeforeToolStep(
                shadowConvId,
                "shadow",
                this.now(),
              );
              if (!stepCheck.ok) {
                status = "budget_exceeded";
                errorMessage = stepCheck.trip.notice;
                span.setAttributes(
                  sanitizeSpanAttributes({
                    [AGENT_ATTRS.BUDGET_EXCEEDED]: true,
                    [AGENT_ATTRS.BUDGET_LIMIT]: stepCheck.trip.limit,
                  }),
                );
                trippedStepBudget = true;
                break;
              }

              const args = normalizeArgs(call.arguments);
              candidateTools.push(call.name);

              if (this.isMutatingTool(call.name, args)) {
                candidateMutations.push(call.name);
                forkedMessages.push({
                  role: "toolResult",
                  toolCallId: call.id,
                  toolName: call.name,
                  content: [
                    {
                      type: "text",
                      text: `[shadow dry-run] Mutation/action tool "${call.name}" was recorded and not executed.`,
                    },
                  ],
                  isError: false,
                  timestamp: this.now(),
                });
              } else {
                const replayed = replayPrimaryRead(
                  captured.recordedReads,
                  usedReadIndices,
                  call.name,
                  args,
                );
                if (replayed.matched) {
                  candidateReplayedReads += 1;
                  forkedMessages.push({
                    role: "toolResult",
                    toolCallId: call.id,
                    toolName: call.name,
                    content: [{ type: "text", text: replayed.resultText }],
                    isError: replayed.isError,
                    timestamp: this.now(),
                  });
                } else {
                  candidateReadMisses += 1;
                  forkedMessages.push({
                    role: "toolResult",
                    toolCallId: call.id,
                    toolName: call.name,
                    content: [
                      {
                        type: "text",
                        text: `[shadow dry-run] No recorded primary read result for "${call.name}"; live reads are disabled in shadow runs.`,
                      },
                    ],
                    isError: true,
                    timestamp: this.now(),
                  });
                }
              }
            }

            if (trippedStepBudget) break;
          }

          if (status === "completed" && !reachedTerminalResponse) {
            status = "error";
            errorMessage = `shadow turn exceeded maximum dry-run rounds (${maxRounds})`;
          }

          if (status !== "completed") {
            span.setStatus({
              status: "error",
              error: {
                name: status === "budget_exceeded" ? "BudgetExceededError" : "ShadowTurnError",
                message: sanitizeErrorMessage(errorMessage ?? `shadow turn ${status}`),
              },
            });
          }
        },
      );
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        status = "budget_exceeded";
        errorMessage = err.trip.notice;
      } else if (timedOut) {
        status = "timeout";
        errorMessage = `shadow turn timed out after ${this.config.timeout_ms}ms`;
      } else {
        status = "error";
        errorMessage = err instanceof Error ? err.message : String(err);
      }
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(controller);
      this.spendGuard.endRun(shadowConvId);
    }

    const candidateLatencyMs = Math.max(0, this.now() - startedAt);
    const exactMatch = computeToolChoiceExactMatch(captured.primaryTools, candidateTools);
    const jaccard = computeToolChoiceJaccard(captured.primaryTools, candidateTools);

    this.store.record({
      kind: "turn",
      createdAt: this.now(),
      sessionId: captured.sessionId ?? null,
      runId: captured.runId ?? null,
      primaryModel: captured.primaryModel || "unknown",
      candidateModel: resolvedCandidateModel,
      status,
      errorMessage,
      primaryLatencyMs,
      candidateLatencyMs,
      primaryCostUsd: captured.primaryCostUsd,
      candidateCostUsd,
      primaryInputTokens: captured.primaryInputTokens,
      primaryOutputTokens: captured.primaryOutputTokens,
      candidateInputTokens,
      candidateOutputTokens,
      primaryTools: captured.primaryTools,
      candidateTools,
      candidateReplayedReads,
      candidateReadMisses,
      candidateMutations,
      toolChoiceExactMatch: status === "completed" ? exactMatch : null,
      toolChoiceJaccard: status === "completed" ? jaccard : null,
      decisionMatch: status === "completed" && exactMatch,
    });
  }

  /**
   * Samples a live inbox triage evaluation and runs the candidate triage model
   * asynchronously on the exact same prompt under the dedicated shadow SpendGuard.
   */
  maybeScheduleShadowTriage(input: ShadowTriageInput): boolean {
    const target = this.config.triage_candidate ?? this.config.candidate;
    if (!target || !this.shouldSample()) return false;
    this.scheduleBackground(() => this.executeShadowTriage(target, input));
    return true;
  }

  private async executeShadowTriage(
    target: ShadowModelTarget,
    input: ShadowTriageInput,
  ): Promise<void> {
    if (this.closed) return;

    const candidateModelLabel = `${target.model.provider}/${target.model.modelId}`;
    const shadowConvId = `shadow-triage:${randomUUID()}` as unknown as ConversationId;
    const models = this.getModels();
    const candidateModel = models.getModel(target.model.provider, target.model.modelId);
    if (!candidateModel) {
      this.store.record({
        kind: "triage",
        createdAt: this.now(),
        primaryModel: input.primaryModel,
        candidateModel: candidateModelLabel,
        status: "error",
        errorMessage: `Shadow triage candidate model not found: ${candidateModelLabel}`,
        primaryLatencyMs: input.primaryLatencyMs,
        candidateLatencyMs: 0,
        primaryCostUsd: input.primaryCostUsd,
        candidateCostUsd: 0,
        primaryInputTokens: input.primaryInputTokens,
        primaryOutputTokens: input.primaryOutputTokens,
        primaryTriageAction: input.primaryDecision.action,
        primaryTriageUrgency: input.primaryDecision.urgency ?? null,
        decisionMatch: false,
      });
      return;
    }

    const controller = new AbortController();
    this.activeControllers.add(controller);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.config.timeout_ms);
    timer.unref?.();

    const startedAt = this.now();
    this.spendGuard.beginRun(shadowConvId, "shadow");

    let status: ShadowRunStatus = "completed";
    let errorMessage: string | null = null;
    let candidateCostUsd = 0;
    let candidateInputTokens = 0;
    let candidateOutputTokens = 0;
    let resolvedCandidateModel = candidateModelLabel;
    let candidateDecision = null as ShadowTriageDecision | null;

    try {
      await this.telemetry.startSpan(
        {
          name: "agent.shadow.triage",
          attributes: sanitizeSpanAttributes({
            [GEN_AI_ATTRS.CONVENTION_VERSION]: OTEL_GENAI_CONVENTION_VERSION,
            [GEN_AI_ATTRS.OPERATION_NAME]: "chat",
            [GEN_AI_ATTRS.SYSTEM]: candidateModel.provider,
            [GEN_AI_ATTRS.REQUEST_MODEL]: candidateModel.id,
            [AGENT_ATTRS.CALLER]: "shadow",
          }),
        },
        async (span) => {
          const budgetCheck = this.spendGuard.checkBeforeModelRequest(
            shadowConvId,
            "shadow",
            this.now(),
          );
          if (!budgetCheck.ok) {
            status = "budget_exceeded";
            errorMessage = budgetCheck.trip.notice;
            span.setAttributes(
              sanitizeSpanAttributes({
                [AGENT_ATTRS.BUDGET_EXCEEDED]: true,
                [AGENT_ATTRS.BUDGET_LIMIT]: budgetCheck.trip.limit,
              }),
            );
            span.setStatus({
              status: "error",
              error: {
                name: "BudgetExceededError",
                message: sanitizeErrorMessage(budgetCheck.trip.notice),
              },
            });
            return;
          }

          const response = await models.completeSimple(
            candidateModel,
            {
              systemPrompt: input.systemPrompt,
              messages: [{ role: "user", content: input.userPrompt, timestamp: this.now() }],
            },
            {
              signal: controller.signal,
              maxTokens: 512,
              telemetryContext: span,
              ...(target.thinkingLevel !== "off" ? { reasoning: target.thinkingLevel } : {}),
            },
          );

          resolvedCandidateModel = `${response.provider}/${response.responseModel ?? response.model}`;
          const cost = this.spendGuard.recordModelUsage({
            conversationId: shadowConvId,
            caller: "shadow",
            provider: response.provider,
            modelId: response.responseModel ?? response.model,
            usage: response.usage,
            nowMs: this.now(),
          });
          candidateCostUsd = cost.costUsd;
          candidateInputTokens = response.usage?.input ?? 0;
          candidateOutputTokens = response.usage?.output ?? 0;

          span.setAttributes(
            sanitizeSpanAttributes({
              [GEN_AI_ATTRS.RESPONSE_MODEL]: response.responseModel ?? response.model,
              [GEN_AI_ATTRS.RESPONSE_FINISH_REASONS]: [response.stopReason],
              [GEN_AI_ATTRS.USAGE_INPUT_TOKENS]: candidateInputTokens,
              [GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS]: candidateOutputTokens,
              [GEN_AI_ATTRS.USAGE_CACHE_READ_TOKENS]: response.usage?.cacheRead ?? 0,
              [GEN_AI_ATTRS.USAGE_CACHE_WRITE_TOKENS]: response.usage?.cacheWrite ?? 0,
              ...(response.usage?.reasoning !== undefined
                ? { [GEN_AI_ATTRS.USAGE_REASONING_TOKENS]: response.usage.reasoning }
                : {}),
              [AGENT_ATTRS.COST_USD]: candidateCostUsd,
              [AGENT_ATTRS.COST_SOURCE]: cost.source,
            }),
          );

          if (response.stopReason === "aborted" || timedOut) {
            status = "timeout";
            errorMessage =
              response.errorMessage ?? `shadow triage timed out after ${this.config.timeout_ms}ms`;
            span.setStatus({
              status: "error",
              error: { name: "ShadowTimeoutError", message: sanitizeErrorMessage(errorMessage) },
            });
            return;
          }
          if (response.stopReason === "error") {
            status = "error";
            errorMessage = response.errorMessage ?? "shadow triage returned error stopReason";
            span.setStatus({
              status: "error",
              error: { name: "ShadowTriageError", message: sanitizeErrorMessage(errorMessage) },
            });
            return;
          }

          const parsed = input.parseDecision(extractAssistantText(response));
          if (!parsed.ok) {
            status = "error";
            errorMessage = parsed.error;
            span.setStatus({
              status: "error",
              error: {
                name: "ShadowTriageParseError",
                message: sanitizeErrorMessage(parsed.error),
              },
            });
            return;
          }
          candidateDecision = parsed.decision;
        },
      );
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        status = "budget_exceeded";
        errorMessage = err.trip.notice;
      } else if (timedOut) {
        status = "timeout";
        errorMessage = `shadow triage timed out after ${this.config.timeout_ms}ms`;
      } else {
        status = "error";
        errorMessage = err instanceof Error ? err.message : String(err);
      }
    } finally {
      clearTimeout(timer);
      this.activeControllers.delete(controller);
      this.spendGuard.endRun(shadowConvId);
    }

    const candidateLatencyMs = Math.max(0, this.now() - startedAt);
    const resolvedDecision: ShadowTriageDecision | null = candidateDecision;
    const actionMatch =
      status === "completed" && resolvedDecision !== null
        ? input.primaryDecision.action === resolvedDecision.action
        : null;
    const urgencyMatch =
      status === "completed" && resolvedDecision !== null
        ? (input.primaryDecision.urgency ?? null) === (resolvedDecision.urgency ?? null)
        : null;

    this.store.record({
      kind: "triage",
      createdAt: this.now(),
      primaryModel: input.primaryModel,
      candidateModel: resolvedCandidateModel,
      status,
      errorMessage,
      primaryLatencyMs: input.primaryLatencyMs,
      candidateLatencyMs,
      primaryCostUsd: input.primaryCostUsd,
      candidateCostUsd,
      primaryInputTokens: input.primaryInputTokens,
      primaryOutputTokens: input.primaryOutputTokens,
      candidateInputTokens,
      candidateOutputTokens,
      primaryTriageAction: input.primaryDecision.action,
      candidateTriageAction: resolvedDecision?.action ?? null,
      primaryTriageUrgency: input.primaryDecision.urgency ?? null,
      candidateTriageUrgency: resolvedDecision?.urgency ?? null,
      triageActionMatch: actionMatch,
      triageUrgencyMatch: urgencyMatch,
      decisionMatch: actionMatch === true,
    });
  }
}
