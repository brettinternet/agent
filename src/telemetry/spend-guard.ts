import type { AssistantMessage, Message, Models, Usage } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { ConversationId } from "@earendil-works/pi-durable";
import {
  type PerMillionTokenRates,
  type ResolvedUsageCost,
  resolveUsageCostUsd,
  type TelemetryCaller,
  utcDayKey,
} from "./conventions.ts";
import type { SqliteTelemetryContext } from "./sqlite-adapter.ts";

export interface SpendGuardBudgets {
  readonly per_turn_usd: number;
  readonly per_deep_job_usd: number;
  readonly daily_usd: number;
  readonly max_tool_steps_per_turn: number;
  readonly live_voice_daily_minutes: number;
}

export type BudgetLimitKind =
  | "per_turn_usd"
  | "per_deep_job_usd"
  | "daily_usd"
  | "max_tool_steps_per_turn"
  | "live_voice_daily_minutes";

export interface BudgetTrip {
  readonly status: "budget_exceeded";
  readonly limit: BudgetLimitKind;
  readonly current: number;
  readonly cap: number;
  readonly notice: string;
  readonly trippedAt: number;
}

export const BUDGET_EXCEEDED_PREFIX = "budget_exceeded:";

export function isBudgetExceededMessage(text: string | null | undefined): boolean {
  return typeof text === "string" && text.startsWith(BUDGET_EXCEEDED_PREFIX);
}

export function stripBudgetExceededPrefix(text: string): string {
  if (!isBudgetExceededMessage(text)) return text;
  return text.slice(BUDGET_EXCEEDED_PREFIX.length).trim();
}

export interface DailyBudgetUsage {
  readonly key: "daily_usd" | "shadow_daily_usd" | "live_voice_daily_minutes";
  readonly unit: "usd" | "seconds";
  readonly used: number;
  readonly limit: number;
  /** Next UTC midnight (ISO 8601). */
  readonly resets_at: string;
}

export class BudgetExceededError extends Error {
  readonly code = "budget_exceeded" as const;
  readonly trip: BudgetTrip;

  constructor(trip: BudgetTrip) {
    super(trip.notice);
    this.name = "BudgetExceededError";
    this.trip = trip;
  }
}

interface ActiveRunBudgetState {
  caller: TelemetryCaller;
  turnCostUsd: number;
  toolSteps: number;
  trip: BudgetTrip | null;
}

function formatUsd(usd: number): string {
  if (usd < 0.01 && usd > 0) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

function makeBudgetTrip(
  limit: BudgetLimitKind,
  current: number,
  cap: number,
  nowMs: number,
): BudgetTrip {
  let detail: string;
  switch (limit) {
    case "per_turn_usd":
      detail = `Per-turn USD spend limit reached (${formatUsd(current)} / ${formatUsd(cap)}). Run stopped without retrying.`;
      break;
    case "per_deep_job_usd":
      detail = `Per-deep-job USD spend limit reached (${formatUsd(current)} / ${formatUsd(cap)}). Job stopped without retrying.`;
      break;
    case "daily_usd":
      detail = `Daily USD spend limit reached (${formatUsd(current)} / ${formatUsd(cap)} UTC). Run stopped without retrying.`;
      break;
    case "max_tool_steps_per_turn":
      detail = `Maximum tool steps per turn reached (${Math.trunc(current)} / ${Math.trunc(cap)}). Run stopped without retrying.`;
      break;
    case "live_voice_daily_minutes":
      detail = `Live Voice daily duration limit reached (${current.toFixed(1)}m / ${cap}m UTC).`;
      break;
  }
  return {
    status: "budget_exceeded",
    limit,
    current,
    cap,
    notice: `${BUDGET_EXCEEDED_PREFIX} ${detail}`,
    trippedAt: nowMs,
  };
}

export interface SpendGuardOptions {
  readonly telemetry: SqliteTelemetryContext;
  readonly budgets: SpendGuardBudgets;
  readonly fallbackRates?: Readonly<Record<string, PerMillionTokenRates>>;
  /** When set, `daily_usd` checks sum only spend recorded for this caller (e.g. `"shadow"`). */
  readonly callerScope?: TelemetryCaller;
  /** When set (and `callerScope` is unset), `daily_usd` checks exclude these callers. */
  readonly excludeCallers?: readonly TelemetryCaller[];
  readonly now?: () => number;
}

/**
 * Host-enforced spend & step circuit breaker checked before every model request
 * and tool step. Trips end the run with `status: "budget_exceeded"`, emit a
 * visible notice, and never retry.
 */
export class SpendGuard {
  private readonly telemetry: SqliteTelemetryContext;
  private readonly budgets: SpendGuardBudgets;
  private readonly fallbackRates?: Readonly<Record<string, PerMillionTokenRates>>;
  private readonly callerScope?: TelemetryCaller;
  private readonly excludeCallers?: readonly TelemetryCaller[];
  private readonly now: () => number;
  private readonly runs = new Map<ConversationId, ActiveRunBudgetState>();
  private readonly lastTrips = new Map<ConversationId, BudgetTrip>();
  /**
   * Pending trips keyed by the exact tail `Message` object reference from
   * `GenerationTask.beforeRequest` so concurrent sessions / deep workers never
   * consume each other's budget trip inside `models.streamSimple(...)`.
   */
  private readonly pendingTripsByMessage = new WeakMap<Message, BudgetTrip>();

  constructor(options: SpendGuardOptions) {
    this.telemetry = options.telemetry;
    this.budgets = options.budgets;
    this.fallbackRates = options.fallbackRates;
    this.callerScope = options.callerScope;
    this.excludeCallers = options.excludeCallers;
    this.now = options.now ?? Date.now;
  }

  private getScopedDailySpendUsd(utcDay: string): number {
    if (this.callerScope) {
      return this.telemetry.getDailySpendUsd(utcDay, { caller: this.callerScope });
    }
    if (this.excludeCallers && this.excludeCallers.length > 0) {
      return this.telemetry.getDailySpendUsd(utcDay, { excludeCallers: this.excludeCallers });
    }
    return this.telemetry.getDailySpendUsd(utcDay);
  }

  getBudgets(): SpendGuardBudgets {
    return this.budgets;
  }

  /**
   * Today's use against each bounded UTC-day budget, from the same figures the
   * guard enforces. Unbounded (`0`) budgets are omitted.
   */
  getDailyBudgetUsage(nowMs = this.now()): DailyBudgetUsage[] {
    const utcDay = utcDayKey(nowMs);
    const resetsAt = new Date(Date.parse(`${utcDay}T00:00:00Z`) + 86_400_000).toISOString();
    const usage: DailyBudgetUsage[] = [];
    if (this.budgets.daily_usd > 0) {
      usage.push({
        key: "daily_usd",
        unit: "usd",
        used: this.getScopedDailySpendUsd(utcDay),
        limit: this.budgets.daily_usd,
        resets_at: resetsAt,
      });
    }
    if (this.budgets.live_voice_daily_minutes > 0) {
      usage.push({
        key: "live_voice_daily_minutes",
        unit: "seconds",
        used: this.telemetry.getDailyDurationSeconds(utcDay, "live_voice"),
        limit: this.budgets.live_voice_daily_minutes * 60,
        resets_at: resetsAt,
      });
    }
    return usage;
  }

  /** Returns remaining UTC-day USD budget when `daily_usd > 0`, or `undefined` if unbounded. */
  getRemainingDailyBudgetUsd(nowMs = this.now()): number | undefined {
    if (this.budgets.daily_usd <= 0) return undefined;
    const spent = this.getScopedDailySpendUsd(utcDayKey(nowMs));
    return Math.max(0, Number((this.budgets.daily_usd - spent).toFixed(6)));
  }

  beginRun(conversationId: ConversationId, caller: TelemetryCaller): void {
    this.runs.set(conversationId, {
      caller,
      turnCostUsd: 0,
      toolSteps: 0,
      trip: null,
    });
    this.lastTrips.delete(conversationId);
  }

  endRun(conversationId: ConversationId): void {
    this.runs.delete(conversationId);
  }

  getTrip(conversationId: ConversationId): BudgetTrip | null {
    return this.runs.get(conversationId)?.trip ?? this.lastTrips.get(conversationId) ?? null;
  }

  clearTrip(conversationId: ConversationId): void {
    const state = this.runs.get(conversationId);
    if (state) state.trip = null;
    this.lastTrips.delete(conversationId);
  }

  markTrip(conversationId: ConversationId, trip: BudgetTrip): void {
    const state = this.runs.get(conversationId);
    if (state) {
      state.trip = trip;
    }
    this.lastTrips.set(conversationId, trip);
  }

  setPendingStreamTrip(tailMessage: Message | undefined, trip: BudgetTrip | null): void {
    if (!tailMessage) return;
    if (trip) {
      this.pendingTripsByMessage.set(tailMessage, trip);
    } else {
      this.pendingTripsByMessage.delete(tailMessage);
    }
  }

  consumePendingStreamTrip(tailMessage: Message | undefined): BudgetTrip | null {
    if (!tailMessage) return null;
    const trip = this.pendingTripsByMessage.get(tailMessage) ?? null;
    if (trip) this.pendingTripsByMessage.delete(tailMessage);
    return trip;
  }

  resolveCost(provider: string, modelId: string, usage: Usage | undefined): ResolvedUsageCost {
    return resolveUsageCostUsd(provider, modelId, usage, this.fallbackRates);
  }

  /**
   * Records model usage into `spend_ledger` and accumulates active run/job USD spend.
   */
  recordModelUsage(input: {
    conversationId?: ConversationId;
    caller: TelemetryCaller;
    provider: string;
    modelId: string;
    usage: Usage | undefined;
    nowMs?: number;
  }): ResolvedUsageCost {
    const nowMs = input.nowMs ?? this.now();
    const resolved = this.resolveCost(input.provider, input.modelId, input.usage);
    const usage = input.usage;
    this.telemetry.recordLedgerUsage({
      caller: input.caller,
      provider: input.provider,
      model: input.modelId,
      requests: 1,
      inputTokens: usage?.input ?? 0,
      outputTokens: usage?.output ?? 0,
      cacheReadTokens: usage?.cacheRead ?? 0,
      cacheWriteTokens: usage?.cacheWrite ?? 0,
      reasoningTokens: usage?.reasoning ?? 0,
      costUsd: resolved.costUsd,
      nowMs,
    });

    if (input.conversationId !== undefined) {
      const state = this.runs.get(input.conversationId);
      if (state) {
        state.turnCostUsd += resolved.costUsd;
      }
    }

    return resolved;
  }

  /**
   * Checks daily USD and per-turn / per-deep-job USD limits before a model request.
   */
  checkBeforeModelRequest(
    conversationId: ConversationId | undefined,
    caller: TelemetryCaller,
    nowMs = this.now(),
  ): { readonly ok: true } | { readonly ok: false; readonly trip: BudgetTrip } {
    if (conversationId !== undefined) {
      const existing = this.runs.get(conversationId)?.trip;
      if (existing) {
        return { ok: false, trip: existing };
      }
    }

    if (this.budgets.daily_usd > 0) {
      const dailyUsd = this.getScopedDailySpendUsd(utcDayKey(nowMs));
      if (dailyUsd >= this.budgets.daily_usd) {
        const trip = makeBudgetTrip("daily_usd", dailyUsd, this.budgets.daily_usd, nowMs);
        if (conversationId !== undefined) this.markTrip(conversationId, trip);
        return { ok: false, trip };
      }
    }

    if (conversationId !== undefined) {
      const state = this.runs.get(conversationId);
      if (state) {
        if (caller === "deep_worker" || state.caller === "deep_worker") {
          if (
            this.budgets.per_deep_job_usd > 0 &&
            state.turnCostUsd >= this.budgets.per_deep_job_usd
          ) {
            const trip = makeBudgetTrip(
              "per_deep_job_usd",
              state.turnCostUsd,
              this.budgets.per_deep_job_usd,
              nowMs,
            );
            this.markTrip(conversationId, trip);
            return { ok: false, trip };
          }
        } else if (
          this.budgets.per_turn_usd > 0 &&
          state.turnCostUsd >= this.budgets.per_turn_usd
        ) {
          const trip = makeBudgetTrip(
            "per_turn_usd",
            state.turnCostUsd,
            this.budgets.per_turn_usd,
            nowMs,
          );
          this.markTrip(conversationId, trip);
          return { ok: false, trip };
        }
      }
    }

    return { ok: true };
  }

  /**
   * Checks spend caps and increments/enforces `max_tool_steps_per_turn` before a tool executes.
   */
  checkBeforeToolStep(
    conversationId: ConversationId,
    caller: TelemetryCaller,
    nowMs = this.now(),
  ): { readonly ok: true } | { readonly ok: false; readonly trip: BudgetTrip } {
    const modelCheck = this.checkBeforeModelRequest(conversationId, caller, nowMs);
    if (!modelCheck.ok) return modelCheck;

    let state = this.runs.get(conversationId);
    if (!state) {
      state = { caller, turnCostUsd: 0, toolSteps: 0, trip: null };
      this.runs.set(conversationId, state);
    }

    const nextStep = state.toolSteps + 1;
    if (
      this.budgets.max_tool_steps_per_turn > 0 &&
      nextStep > this.budgets.max_tool_steps_per_turn
    ) {
      const trip = makeBudgetTrip(
        "max_tool_steps_per_turn",
        state.toolSteps,
        this.budgets.max_tool_steps_per_turn,
        nowMs,
      );
      this.markTrip(conversationId, trip);
      return { ok: false, trip };
    }

    state.toolSteps = nextStep;
    return { ok: true };
  }

  /**
   * Checks `live_voice_daily_minutes` against accumulated UTC-day seconds.
   * When a channel-level `channelCapMinutes` is also provided, enforces the tighter
   * positive cap so Live Voice daily minutes have a single enforcement guard.
   */
  checkLiveVoiceDailyMinutes(
    todaySeconds: number,
    nowMs = this.now(),
    channelCapMinutes?: number,
  ): { readonly ok: true } | { readonly ok: false; readonly trip: BudgetTrip } {
    const guardCap = this.budgets.live_voice_daily_minutes;
    const channelCap = channelCapMinutes ?? 0;
    const effectiveCap =
      guardCap > 0 && channelCap > 0
        ? Math.min(guardCap, channelCap)
        : Math.max(guardCap, channelCap);
    if (effectiveCap <= 0) return { ok: true };
    const minutes = Math.max(0, todaySeconds) / 60;
    if (minutes >= effectiveCap) {
      return {
        ok: false,
        trip: makeBudgetTrip("live_voice_daily_minutes", minutes, effectiveCap, nowMs),
      };
    }
    return { ok: true };
  }

  /**
   * Wraps a `Models` instance OUTSIDE `ProviderWaitController` so tripped budgets
   * immediately terminate the request without contacting the provider or retrying.
   */
  wrapModels(inner: Models): Models {
    const makeBudgetExceededStream = (
      model: Parameters<Models["streamSimple"]>[0],
      trip: BudgetTrip,
    ): AssistantMessageEventStream => {
      const stream = new AssistantMessageEventStream();
      const errorMessage: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "error",
        errorMessage: trip.notice,
        timestamp: this.now(),
      };
      queueMicrotask(() => {
        stream.push({ type: "error", reason: "error", error: errorMessage });
      });
      return stream;
    };

    const wrappedStreamSimple: Models["streamSimple"] = (model, context, options) => {
      const tailMessage = context.messages[context.messages.length - 1];
      const pending = this.consumePendingStreamTrip(tailMessage);
      if (pending) {
        return makeBudgetExceededStream(model, pending);
      }
      if (this.budgets.daily_usd > 0) {
        const nowMs = this.now();
        const dailyUsd = this.getScopedDailySpendUsd(utcDayKey(nowMs));
        if (dailyUsd >= this.budgets.daily_usd) {
          const trip = makeBudgetTrip("daily_usd", dailyUsd, this.budgets.daily_usd, nowMs);
          return makeBudgetExceededStream(model, trip);
        }
      }
      return inner.streamSimple(model, context, options);
    };

    const wrappedCompleteSimple: Models["completeSimple"] = async (model, context, options) => {
      if (this.budgets.daily_usd > 0) {
        const nowMs = this.now();
        const dailyUsd = this.getScopedDailySpendUsd(utcDayKey(nowMs));
        if (dailyUsd >= this.budgets.daily_usd) {
          const trip = makeBudgetTrip("daily_usd", dailyUsd, this.budgets.daily_usd, nowMs);
          throw new BudgetExceededError(trip);
        }
      }
      return inner.completeSimple(model, context, options);
    };

    return new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "streamSimple") return wrappedStreamSimple;
        if (prop === "completeSimple") return wrappedCompleteSimple;
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }
}
