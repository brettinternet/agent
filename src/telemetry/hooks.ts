import type { ConversationId } from "@earendil-works/pi-durable";
import { GenerationTask, hook, ToolTask } from "@earendil-works/pi-durable";
import {
  AGENT_ATTRS,
  computeCacheHitRatio,
  extractCacheMissReason,
  GEN_AI_ATTRS,
  OTEL_GENAI_CONVENTION_VERSION,
  sanitizeErrorMessage,
  sanitizeSpanAttributes,
  type TelemetryCaller,
} from "./conventions.ts";
import { isBudgetExceededMessage, type SpendGuard } from "./spend-guard.ts";
import type {
  OpenSpanHandle,
  SqliteTelemetryContext,
  TraceSpanParentRef,
} from "./sqlite-adapter.ts";

export interface ConversationTelemetryMeta {
  readonly caller: TelemetryCaller;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly deepJobId?: string;
}

export interface PendingParentRegistration {
  readonly parent: TraceSpanParentRef;
  readonly caller?: TelemetryCaller;
  readonly sessionId?: string;
  readonly runId?: string;
  readonly deepJobId?: string;
}

interface ActiveRunTrace {
  readonly rootSpan: OpenSpanHandle;
  readonly caller: TelemetryCaller;
  readonly sessionId?: string;
  readonly runId?: string;
  activeGenSpan: OpenSpanHandle | null;
  readonly activeToolSpans: Map<string, OpenSpanHandle>;
}

export interface TelemetryHooksOptions {
  readonly telemetry: SqliteTelemetryContext;
  readonly spendGuard: SpendGuard;
  readonly resolveConversationMeta: (conversationId: ConversationId) => ConversationTelemetryMeta;
  readonly resolveMcpServer?: (toolName: string) => string | undefined;
}

/**
 * Coordinates Pi Durable `GenerationTask` and `ToolTask` hooks with
 * `SqliteTelemetryContext` and `SpendGuard`, linking parent/child spans across
 * main turns, deep workers, schedules, compaction, Live Voice delegations, and tools.
 */
export class TelemetryHookCoordinator {
  private readonly telemetry: SqliteTelemetryContext;
  private readonly spendGuard: SpendGuard;
  private readonly resolveConversationMeta: (
    conversationId: ConversationId,
  ) => ConversationTelemetryMeta;
  private readonly resolveMcpServer?: (toolName: string) => string | undefined;

  private readonly activeRuns = new Map<ConversationId, ActiveRunTrace>();
  private readonly pendingParents = new Map<ConversationId, PendingParentRegistration>();

  constructor(options: TelemetryHooksOptions) {
    this.telemetry = options.telemetry;
    this.spendGuard = options.spendGuard;
    this.resolveConversationMeta = options.resolveConversationMeta;
    this.resolveMcpServer = options.resolveMcpServer;
  }

  /** Registers a parent span for the next run started on `conversationId` (e.g. deep worker or Live Voice). */
  registerPendingParent(
    conversationId: ConversationId,
    registration: PendingParentRegistration,
  ): void {
    this.pendingParents.set(conversationId, registration);
  }

  /** Returns the active run's root span reference for linking child work (e.g. compaction, deep jobs). */
  getActiveRunParentRef(conversationId: ConversationId): TraceSpanParentRef | undefined {
    const active = this.activeRuns.get(conversationId);
    if (!active || active.rootSpan.isSettled()) return undefined;
    return active.rootSpan.asParentRef();
  }

  /** Closes any active run span for `conversationId` (e.g. on abort or service close). */
  closeActiveRun(conversationId: ConversationId, errorMessage?: string): void {
    const active = this.activeRuns.get(conversationId);
    if (!active) return;
    if (active.activeGenSpan && !active.activeGenSpan.isSettled()) {
      active.activeGenSpan.end(
        errorMessage
          ? {
              status: "error",
              error: { name: "Error", message: sanitizeErrorMessage(errorMessage) },
            }
          : undefined,
      );
    }
    for (const toolSpan of active.activeToolSpans.values()) {
      if (!toolSpan.isSettled()) {
        toolSpan.end(
          errorMessage
            ? {
                status: "error",
                error: { name: "Error", message: sanitizeErrorMessage(errorMessage) },
              }
            : undefined,
        );
      }
    }
    active.activeToolSpans.clear();
    if (!active.rootSpan.isSettled()) {
      active.rootSpan.end(
        errorMessage
          ? {
              status: "error",
              error: { name: "Error", message: sanitizeErrorMessage(errorMessage) },
            }
          : undefined,
      );
    }
    this.activeRuns.delete(conversationId);
    this.spendGuard.endRun(conversationId);
  }

  private ensureActiveRun(conversationId: ConversationId): ActiveRunTrace {
    const existing = this.activeRuns.get(conversationId);
    if (existing && !existing.rootSpan.isSettled()) {
      return existing;
    }

    const meta = this.resolveConversationMeta(conversationId);
    const pending = this.pendingParents.get(conversationId);
    if (pending) {
      this.pendingParents.delete(conversationId);
    }

    const caller = pending?.caller ?? meta.caller;
    const sessionId = pending?.sessionId ?? meta.sessionId;
    const runId = pending?.runId ?? meta.runId;
    const deepJobId = pending?.deepJobId ?? meta.deepJobId;

    const spanName =
      caller === "deep_worker"
        ? "agent.deep_worker"
        : caller === "schedule"
          ? "agent.schedule"
          : "agent.turn";

    const rootSpan = this.telemetry.openSpan(
      {
        name: spanName,
        attributes: sanitizeSpanAttributes({
          [GEN_AI_ATTRS.CONVENTION_VERSION]: OTEL_GENAI_CONVENTION_VERSION,
          [GEN_AI_ATTRS.OPERATION_NAME]: "invoke_agent",
          [AGENT_ATTRS.CALLER]: caller,
          [AGENT_ATTRS.CONVERSATION_ID]: String(conversationId),
          ...(sessionId ? { [AGENT_ATTRS.SESSION_ID]: sessionId } : {}),
          ...(runId ? { [AGENT_ATTRS.RUN_ID]: runId } : {}),
          ...(deepJobId ? { [AGENT_ATTRS.DEEP_JOB_ID]: deepJobId } : {}),
        }),
      },
      pending?.parent,
    );

    this.spendGuard.beginRun(conversationId, caller);

    const active: ActiveRunTrace = {
      rootSpan,
      caller,
      sessionId,
      runId,
      activeGenSpan: null,
      activeToolSpans: new Map(),
    };
    this.activeRuns.set(conversationId, active);
    return active;
  }

  /**
   * Hook 1 (runs BEFORE PolicyGate): enforces SpendGuard tool step & USD caps
   * before any tool executes or triggers an approval card.
   */
  createSpendGuardToolHook() {
    return hook(ToolTask, {
      beforeTool: async (call, api) => {
        const active = this.ensureActiveRun(api.conversationId);
        const check = this.spendGuard.checkBeforeToolStep(api.conversationId, active.caller);
        if (!check.ok) {
          const trip = check.trip;
          active.rootSpan.setAttributes(
            sanitizeSpanAttributes({
              [AGENT_ATTRS.BUDGET_EXCEEDED]: true,
              [AGENT_ATTRS.BUDGET_LIMIT]: trip.limit,
            }),
          );
          const mcpServer = this.resolveMcpServer?.(call.name);
          const blockedSpan = this.telemetry.openSpan(
            {
              name: "gen_ai.execute_tool",
              attributes: sanitizeSpanAttributes({
                [GEN_AI_ATTRS.CONVENTION_VERSION]: OTEL_GENAI_CONVENTION_VERSION,
                [GEN_AI_ATTRS.OPERATION_NAME]: "execute_tool",
                [GEN_AI_ATTRS.TOOL_NAME]: call.name,
                [GEN_AI_ATTRS.TOOL_CALL_ID]: call.id,
                [GEN_AI_ATTRS.TOOL_TYPE]: mcpServer ? "mcp" : "function",
                ...(mcpServer ? { [AGENT_ATTRS.MCP_SERVER]: mcpServer } : {}),
                [AGENT_ATTRS.CALLER]: active.caller,
                [AGENT_ATTRS.TOOL_BLOCKED]: true,
                [AGENT_ATTRS.BUDGET_EXCEEDED]: true,
                [AGENT_ATTRS.BUDGET_LIMIT]: trip.limit,
                ...(active.sessionId ? { [AGENT_ATTRS.SESSION_ID]: active.sessionId } : {}),
                ...(active.runId ? { [AGENT_ATTRS.RUN_ID]: active.runId } : {}),
              }),
            },
            active.rootSpan.asParentRef(),
          );
          blockedSpan.end({
            status: "error",
            error: { name: "BudgetExceededError", message: sanitizeErrorMessage(trip.notice) },
          });
          return { block: trip.notice };
        }
        return undefined;
      },
    });
  }

  /**
   * Hook 2 (runs AFTER PolicyGate): records child `gen_ai.execute_tool` spans
   * for every allowed tool and MCP call (never recording raw arguments or outputs).
   */
  createTelemetryToolHook() {
    return hook(ToolTask, {
      beforeTool: async (call, api) => {
        const active = this.ensureActiveRun(api.conversationId);
        const mcpServer = this.resolveMcpServer?.(call.name);
        const toolSpan = this.telemetry.openSpan(
          {
            name: "gen_ai.execute_tool",
            attributes: sanitizeSpanAttributes({
              [GEN_AI_ATTRS.CONVENTION_VERSION]: OTEL_GENAI_CONVENTION_VERSION,
              [GEN_AI_ATTRS.OPERATION_NAME]: "execute_tool",
              [GEN_AI_ATTRS.TOOL_NAME]: call.name,
              [GEN_AI_ATTRS.TOOL_CALL_ID]: call.id,
              [GEN_AI_ATTRS.TOOL_TYPE]: mcpServer ? "mcp" : "function",
              ...(mcpServer ? { [AGENT_ATTRS.MCP_SERVER]: mcpServer } : {}),
              [AGENT_ATTRS.CALLER]: active.caller,
              [AGENT_ATTRS.CONVERSATION_ID]: String(api.conversationId),
              [AGENT_ATTRS.TASK_ID]: String(api.taskId),
              ...(active.sessionId ? { [AGENT_ATTRS.SESSION_ID]: active.sessionId } : {}),
              ...(active.runId ? { [AGENT_ATTRS.RUN_ID]: active.runId } : {}),
            }),
          },
          active.rootSpan.asParentRef(),
        );
        active.activeToolSpans.set(call.id, toolSpan);
        return undefined;
      },
      afterTool: async (call, result, api) => {
        const active = this.activeRuns.get(api.conversationId);
        const toolSpan = active?.activeToolSpans.get(call.id);
        if (active) active.activeToolSpans.delete(call.id);
        if (!toolSpan || toolSpan.isSettled()) return undefined;

        if (result.usage) {
          const resolved = this.spendGuard.recordModelUsage({
            conversationId: api.conversationId,
            caller: active?.caller ?? "main",
            provider: "tool",
            modelId: call.name,
            usage: result.usage,
          });
          toolSpan.setAttributes(
            sanitizeSpanAttributes({
              [GEN_AI_ATTRS.USAGE_INPUT_TOKENS]: result.usage.input,
              [GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS]: result.usage.output,
              [GEN_AI_ATTRS.USAGE_CACHE_READ_TOKENS]: result.usage.cacheRead,
              [GEN_AI_ATTRS.USAGE_CACHE_WRITE_TOKENS]: result.usage.cacheWrite,
              [AGENT_ATTRS.COST_USD]: resolved.costUsd,
              [AGENT_ATTRS.COST_SOURCE]: resolved.source,
            }),
          );
        }

        if (result.isError) {
          toolSpan.end({
            status: "error",
            error: { name: "ToolError", message: `Tool ${call.name} returned an error` },
          });
        } else {
          toolSpan.end({ status: "ok" });
        }
        return undefined;
      },
    });
  }

  /**
   * Hook 3 (`GenerationTask`): enforces SpendGuard before every model request and
   * records linked `gen_ai.chat` spans with pi-ai `Usage` and cache metrics.
   */
  createGenerationHook() {
    return hook(GenerationTask, {
      beforeRequest: async (request, api) => {
        const active = this.ensureActiveRun(api.conversationId);
        const tailMessage = request.messages[request.messages.length - 1];
        const check = this.spendGuard.checkBeforeModelRequest(api.conversationId, active.caller);
        if (!check.ok) {
          this.spendGuard.setPendingStreamTrip(tailMessage, check.trip);
          active.rootSpan.setAttributes(
            sanitizeSpanAttributes({
              [AGENT_ATTRS.BUDGET_EXCEEDED]: true,
              [AGENT_ATTRS.BUDGET_LIMIT]: check.trip.limit,
            }),
          );
        } else {
          this.spendGuard.setPendingStreamTrip(tailMessage, null);
        }

        // Close any previous dangling generation span before opening a new one.
        if (active.activeGenSpan && !active.activeGenSpan.isSettled()) {
          active.activeGenSpan.end();
        }

        active.activeGenSpan = this.telemetry.openSpan(
          {
            name: "gen_ai.chat",
            attributes: sanitizeSpanAttributes({
              [GEN_AI_ATTRS.CONVENTION_VERSION]: OTEL_GENAI_CONVENTION_VERSION,
              [GEN_AI_ATTRS.OPERATION_NAME]: "chat",
              [AGENT_ATTRS.CALLER]: active.caller,
              [AGENT_ATTRS.CONVERSATION_ID]: String(api.conversationId),
              [AGENT_ATTRS.TASK_ID]: String(api.taskId),
              ...(active.sessionId ? { [AGENT_ATTRS.SESSION_ID]: active.sessionId } : {}),
              ...(active.runId ? { [AGENT_ATTRS.RUN_ID]: active.runId } : {}),
            }),
          },
          active.rootSpan.asParentRef(),
        );
        return undefined;
      },

      afterResponse: async (message, api) => {
        const active = this.activeRuns.get(api.conversationId);
        const genSpan = active?.activeGenSpan ?? null;
        if (active) active.activeGenSpan = null;

        const isBudgetErr =
          message.stopReason === "error" && isBudgetExceededMessage(message.errorMessage);
        const usage = message.usage;
        const resolved = isBudgetErr
          ? { costUsd: 0, source: "none" as const }
          : this.spendGuard.recordModelUsage({
              conversationId: api.conversationId,
              caller: active?.caller ?? "main",
              provider: message.provider,
              modelId: message.responseModel ?? message.model,
              usage,
            });

        const cacheMissReason = extractCacheMissReason(message);
        const cacheHitRatio = usage
          ? computeCacheHitRatio(usage.input, usage.cacheRead, usage.cacheWrite)
          : null;

        if (genSpan && !genSpan.isSettled()) {
          genSpan.setAttributes(
            sanitizeSpanAttributes({
              [GEN_AI_ATTRS.SYSTEM]: message.provider,
              [GEN_AI_ATTRS.REQUEST_MODEL]: message.model,
              ...(message.responseModel
                ? { [GEN_AI_ATTRS.RESPONSE_MODEL]: message.responseModel }
                : {}),
              ...(message.responseId ? { [GEN_AI_ATTRS.RESPONSE_ID]: message.responseId } : {}),
              [GEN_AI_ATTRS.RESPONSE_FINISH_REASONS]: [message.stopReason],
              [GEN_AI_ATTRS.USAGE_INPUT_TOKENS]: usage?.input ?? 0,
              [GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS]: usage?.output ?? 0,
              [GEN_AI_ATTRS.USAGE_CACHE_READ_TOKENS]: usage?.cacheRead ?? 0,
              [GEN_AI_ATTRS.USAGE_CACHE_WRITE_TOKENS]: usage?.cacheWrite ?? 0,
              ...(usage?.reasoning !== undefined
                ? { [GEN_AI_ATTRS.USAGE_REASONING_TOKENS]: usage.reasoning }
                : {}),
              [AGENT_ATTRS.COST_USD]: resolved.costUsd,
              [AGENT_ATTRS.COST_SOURCE]: resolved.source,
              ...(cacheHitRatio !== null ? { [AGENT_ATTRS.CACHE_HIT_RATIO]: cacheHitRatio } : {}),
              ...(cacheMissReason ? { [AGENT_ATTRS.CACHE_MISS_REASON]: cacheMissReason } : {}),
              ...(isBudgetErr ? { [AGENT_ATTRS.BUDGET_EXCEEDED]: true } : {}),
            }),
          );

          if (message.stopReason === "error") {
            genSpan.end({
              status: "error",
              error: {
                name: isBudgetErr ? "BudgetExceededError" : "ModelError",
                message: sanitizeErrorMessage(message.errorMessage ?? "Model request failed"),
              },
            });
          } else {
            genSpan.end({ status: "ok" });
          }
        }

        // Terminal response for this turn (non-toolUse): close the root run span.
        if (active && message.stopReason !== "toolUse") {
          if (message.stopReason === "error") {
            active.rootSpan.end({
              status: "error",
              error: {
                name: isBudgetErr ? "BudgetExceededError" : "ModelError",
                message: sanitizeErrorMessage(message.errorMessage ?? "Run failed"),
              },
            });
          } else {
            active.rootSpan.end({ status: "ok" });
          }
          this.activeRuns.delete(api.conversationId);
          this.spendGuard.endRun(api.conversationId);
        }
      },

      afterTools: async (_assistant, _results, api) => {
        const active = this.activeRuns.get(api.conversationId);
        if (!active) return;
        for (const [callId, span] of active.activeToolSpans.entries()) {
          if (!span.isSettled()) {
            span.end();
          }
          active.activeToolSpans.delete(callId);
        }
      },
    });
  }
}
