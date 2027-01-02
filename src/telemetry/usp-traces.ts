import { redactSecretText } from "../logs.ts";
import { AGENT_ATTRS } from "./conventions.ts";
import type { StoredTraceSpan } from "./sqlite-adapter.ts";

/** Maximum number of spans a single USP `RunTraceResponse` may contain. */
export const RUN_TRACE_MAX_SPANS = 500;

export type UspRunTraceSpanStatus = "ok" | "error" | "budget_exceeded" | "denied" | "canceled";

export type RunUsagePayload = {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
  readonly cache_read_tokens?: number;
  readonly cache_write_tokens?: number;
  readonly cost_usd?: number;
  readonly duration_ms?: number;
  readonly model_id?: string;
  readonly thinking_level?: string;
  readonly tool_calls_count?: number;
  readonly budget_remaining_usd?: number;
};

export interface UspRunTraceSpan {
  readonly span_id: string;
  readonly parent_span_id?: string;
  readonly kind: string;
  readonly name: string;
  readonly started_at: string;
  readonly duration_ms: number;
  readonly usage?: RunUsagePayload;
  readonly status: UspRunTraceSpanStatus;
  readonly error_code?: string;
}

export interface UspRunTraceResponse {
  readonly run_id: string;
  readonly trace_id: string;
  readonly truncated: boolean;
  readonly spans: readonly UspRunTraceSpan[];
}

export interface RestrictedTraceRedactorOptions {
  /** Hosts configured with `trust_profile: restricted`. */
  readonly restrictedHosts: ReadonlySet<string>;
  /** MCP server names whose `trust_profile` or backing host is restricted. */
  readonly restrictedMcpServers?: ReadonlySet<string>;
  /** Configured `herdr.restricted_read_roots` paths across restricted machines. */
  readonly restrictedReadRoots?: readonly string[];
}

export interface ComputeRunUsageOptions {
  readonly fallbackModelId?: string;
  readonly fallbackThinkingLevel?: string;
  readonly fallbackStartedAt?: number;
  readonly budgetRemainingUsd?: number;
  readonly nowMs?: number;
}

export interface BuildUspRunTraceInput {
  readonly runId: string;
  readonly spans: readonly StoredTraceSpan[];
  readonly sessionTouchedRestrictedHost?: boolean;
  readonly redactor: RestrictedTraceRedactorOptions;
  readonly fallbackModelId?: string;
  readonly fallbackThinkingLevel?: string;
  readonly budgetRemainingUsd?: number;
  readonly nowMs?: number;
}

const MAX_SPAN_NAME_CHARS = 128;
const MAX_ERROR_CODE_CHARS = 64;

/** Matches Unix absolute paths (`/foo/bar`), home paths (`~/foo`), or Windows paths (`C:\foo`). */
const FILESYSTEM_PATH_RE = /(^|[\s:(["'=])((?:\/|~\/|[a-zA-Z]:\\)[^\s,;\])"']+)/g;

const SAFE_GENERIC_SPAN_NAMES = new Set([
  "agent.turn",
  "agent.deep_worker",
  "agent.schedule",
  "agent.live_voice.delegate",
  "agent.compaction",
  "agent.triage",
  "agent.auto_title",
  "gen_ai.chat",
  "gen_ai.execute_tool",
]);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export interface CompiledRestrictedMatchers {
  readonly hostMatchers: readonly RegExp[];
  readonly rootMatchers: readonly RegExp[];
  readonly restrictedServersLower: ReadonlySet<string>;
}

export function buildRestrictedMatchers(
  options: RestrictedTraceRedactorOptions,
): CompiledRestrictedMatchers {
  const hostMatchers: RegExp[] = [];
  const restrictedServersLower = new Set<string>();
  const tokens = new Set<string>();

  for (const rawHost of options.restrictedHosts) {
    const trimmed = rawHost.trim().toLowerCase();
    if (trimmed) tokens.add(trimmed);
  }
  if (options.restrictedMcpServers) {
    for (const rawServer of options.restrictedMcpServers) {
      const trimmed = rawServer.trim().toLowerCase();
      if (trimmed) {
        restrictedServersLower.add(trimmed);
        tokens.add(trimmed);
      }
    }
  }

  // `-` and `_` delimit like any other separator, so `work-a-status` and
  // `work_a_disk` still name the restricted `work-a`; only alphanumerics extend a token.
  for (const token of tokens) {
    const escaped = escapeRegex(token);
    hostMatchers.push(new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`, "i"));
    const underscored = escapeRegex(token.replace(/-/g, "_"));
    hostMatchers.push(new RegExp(`\\bmcp_${underscored}_`, "i"));
    if (underscored !== escaped) {
      hostMatchers.push(new RegExp(`(^|[^a-z0-9])${underscored}($|[^a-z0-9])`, "i"));
    }
  }

  const rootMatchers: RegExp[] = [];
  if (options.restrictedReadRoots) {
    for (const rawRoot of options.restrictedReadRoots) {
      const trimmed = rawRoot.trim();
      if (!trimmed) continue;
      rootMatchers.push(new RegExp(escapeRegex(trimmed), "i"));
    }
  }

  return { hostMatchers, rootMatchers, restrictedServersLower };
}

export function matchesAnyRestrictedMatcher(value: string, matchers: readonly RegExp[]): boolean {
  for (const re of matchers) {
    re.lastIndex = 0;
    if (re.test(value)) return true;
  }
  return false;
}

function matchesAny(value: string, matchers: readonly RegExp[]): boolean {
  return matchesAnyRestrictedMatcher(value, matchers);
}

function containsFilesystemPath(value: string): boolean {
  FILESYSTEM_PATH_RE.lastIndex = 0;
  return FILESYSTEM_PATH_RE.test(value);
}

function sanitizeBoundedText(value: string, maxChars: number): string {
  const scrubbed = redactSecretText(value).replace(/\s+/g, " ").trim();
  if (!scrubbed) return "";
  if (scrubbed.length <= maxChars) return scrubbed;
  return `${scrubbed.slice(0, Math.max(1, maxChars - 1))}…`;
}

function resolveSpanDurationMs(span: StoredTraceSpan, nowMs: number): number {
  if (span.durationMs !== null && Number.isFinite(span.durationMs)) {
    return Math.max(0, Math.round(span.durationMs));
  }
  return Math.max(0, Math.round(nowMs - span.startedAt));
}

function resolveSpanKind(span: StoredTraceSpan): string {
  const op = span.operation?.trim();
  if (op) return op;
  if (span.name === "gen_ai.chat") return "chat";
  if (span.name === "gen_ai.execute_tool") return "execute_tool";
  if (
    span.name === "agent.turn" ||
    span.name === "agent.deep_worker" ||
    span.name === "agent.schedule" ||
    span.name === "agent.live_voice.delegate"
  ) {
    return "invoke_agent";
  }
  return span.name.trim() || "span";
}

function resolveSpanStatus(span: StoredTraceSpan): {
  status: UspRunTraceSpanStatus;
  errorCode?: string;
} {
  const budgetExceeded =
    span.attributes[AGENT_ATTRS.BUDGET_EXCEEDED] === true ||
    (span.status.status === "error" && span.status.error?.name === "BudgetExceededError");
  if (budgetExceeded) {
    const limit = span.attributes[AGENT_ATTRS.BUDGET_LIMIT];
    const code =
      typeof limit === "string" && limit.trim()
        ? sanitizeBoundedText(limit, MAX_ERROR_CODE_CHARS)
        : "budget_exceeded";
    return { status: "budget_exceeded", errorCode: code || "budget_exceeded" };
  }

  const blocked =
    span.attributes[AGENT_ATTRS.TOOL_BLOCKED] === true ||
    (span.status.status === "error" && span.status.error?.name === "PolicyDeniedError");
  if (blocked) {
    return { status: "denied", errorCode: "policy_denied" };
  }

  if (span.status.status === "error") {
    const errName = span.status.error?.name?.trim() ?? "";
    if (errName === "AbortError" || errName === "CanceledError") {
      return { status: "canceled", errorCode: "canceled" };
    }
    const safeCode = errName
      ? sanitizeBoundedText(errName.replace(/[^a-zA-Z0-9._:-]/g, "_"), MAX_ERROR_CODE_CHARS)
      : "error";
    return { status: "error", errorCode: safeCode || "error" };
  }

  return { status: "ok" };
}

function isExecuteToolSpan(span: StoredTraceSpan): boolean {
  return span.operation === "execute_tool" || span.name === "gen_ai.execute_tool";
}

function isPrimaryRootSpan(span: StoredTraceSpan): boolean {
  return (
    span.name === "agent.turn" ||
    span.name === "agent.deep_worker" ||
    span.name === "agent.schedule"
  );
}

/**
 * Computes enriched USP `RunUsage` directly from a run's `trace_spans` rows so
 * `run.finished.usage` and the trace endpoint's root span `usage` match identically.
 */
export function computeRunUsageFromSpans(
  spans: readonly StoredTraceSpan[],
  options: ComputeRunUsageOptions = {},
): RunUsagePayload {
  const nowMs = options.nowMs ?? Date.now();
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let costUsd = 0;
  let toolCallsCount = 0;
  let modelId: string | undefined;
  let thinkingLevel: string | undefined;
  let recordedBudgetRemaining: number | undefined;

  for (const span of spans) {
    inputTokens += Math.max(0, Math.trunc(span.inputTokens));
    outputTokens += Math.max(0, Math.trunc(span.outputTokens));
    cacheReadTokens += Math.max(0, Math.trunc(span.cacheReadTokens));
    cacheWriteTokens += Math.max(0, Math.trunc(span.cacheWriteTokens));
    if (Number.isFinite(span.costUsd) && span.costUsd > 0) {
      costUsd += span.costUsd;
    }
    if (isExecuteToolSpan(span)) {
      toolCallsCount += 1;
    }
    // A call blocked by a limit reached no model, so it only counts when nothing else did.
    if (span.model?.trim() && !(modelId && span.attributes[AGENT_ATTRS.BUDGET_EXCEEDED] === true)) {
      modelId = span.model.trim();
    }
    const spanThinking = span.attributes[AGENT_ATTRS.THINKING_LEVEL];
    if (typeof spanThinking === "string" && spanThinking.trim()) {
      thinkingLevel = spanThinking.trim();
    }
    const spanBudgetRem = span.attributes[AGENT_ATTRS.BUDGET_REMAINING_USD];
    if (typeof spanBudgetRem === "number" && Number.isFinite(spanBudgetRem) && spanBudgetRem >= 0) {
      recordedBudgetRemaining = spanBudgetRem;
    }
  }

  const primaryRoot = spans.find(isPrimaryRootSpan) ?? spans[0];
  let durationMs: number;
  if (primaryRoot) {
    durationMs = resolveSpanDurationMs(primaryRoot, nowMs);
  } else if (options.fallbackStartedAt !== undefined) {
    durationMs = Math.max(0, Math.round(nowMs - options.fallbackStartedAt));
  } else {
    durationMs = 0;
  }

  const effectiveModelId = modelId ?? options.fallbackModelId?.trim() ?? undefined;
  const effectiveThinking = thinkingLevel ?? options.fallbackThinkingLevel?.trim() ?? undefined;
  const effectiveBudgetRemaining =
    recordedBudgetRemaining !== undefined
      ? recordedBudgetRemaining
      : options.budgetRemainingUsd !== undefined &&
          Number.isFinite(options.budgetRemainingUsd) &&
          options.budgetRemainingUsd >= 0
        ? options.budgetRemainingUsd
        : undefined;

  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    cache_read_tokens: cacheReadTokens,
    cache_write_tokens: cacheWriteTokens,
    cost_usd: Number(costUsd.toFixed(6)),
    duration_ms: durationMs,
    ...(effectiveModelId ? { model_id: effectiveModelId } : {}),
    ...(effectiveThinking ? { thinking_level: effectiveThinking } : {}),
    tool_calls_count: toolCallsCount,
    ...(effectiveBudgetRemaining !== undefined
      ? { budget_remaining_usd: Number(effectiveBudgetRemaining.toFixed(6)) }
      : {}),
  };
}

function buildChatSpanUsage(
  span: StoredTraceSpan,
  durationMs: number,
): RunUsagePayload | undefined {
  const hasUsage =
    span.operation === "chat" ||
    span.name === "gen_ai.chat" ||
    span.inputTokens > 0 ||
    span.outputTokens > 0 ||
    span.cacheReadTokens > 0 ||
    span.cacheWriteTokens > 0 ||
    span.costUsd > 0;
  if (!hasUsage) return undefined;

  const spanThinking = span.attributes[AGENT_ATTRS.THINKING_LEVEL];
  const thinkingLevel =
    typeof spanThinking === "string" && spanThinking.trim() ? spanThinking.trim() : undefined;

  return {
    input_tokens: Math.max(0, Math.trunc(span.inputTokens)),
    output_tokens: Math.max(0, Math.trunc(span.outputTokens)),
    cache_read_tokens: Math.max(0, Math.trunc(span.cacheReadTokens)),
    cache_write_tokens: Math.max(0, Math.trunc(span.cacheWriteTokens)),
    cost_usd: Number(Math.max(0, span.costUsd).toFixed(6)),
    duration_ms: durationMs,
    ...(span.model?.trim() ? { model_id: span.model.trim() } : {}),
    ...(thinkingLevel ? { thinking_level: thinkingLevel } : {}),
  };
}

/**
 * Converts stored `trace_spans` rows for a run into a schema-valid, metadata-only,
 * restricted-host-redacted USP `RunTraceResponse`.
 */
export function buildUspRunTraceResponse(input: BuildUspRunTraceInput): UspRunTraceResponse {
  const nowMs = input.nowMs ?? Date.now();
  const { hostMatchers, rootMatchers, restrictedServersLower } = buildRestrictedMatchers(
    input.redactor,
  );

  const spanTouchesRestricted = (span: StoredTraceSpan): boolean => {
    if (span.attributes[AGENT_ATTRS.RESTRICTED_HOST_TOUCHED] === true) return true;
    const mcpServer = span.attributes[AGENT_ATTRS.MCP_SERVER];
    if (
      typeof mcpServer === "string" &&
      restrictedServersLower.has(mcpServer.trim().toLowerCase())
    ) {
      return true;
    }
    const candidates = [span.name, span.toolName ?? ""];
    for (const candidate of candidates) {
      if (!candidate) continue;
      if (matchesAny(candidate, hostMatchers) || matchesAny(candidate, rootMatchers)) {
        return true;
      }
    }
    return false;
  };

  const runOrSessionRestricted =
    input.sessionTouchedRestrictedHost === true || input.spans.some(spanTouchesRestricted);

  const runUsage = computeRunUsageFromSpans(input.spans, {
    fallbackModelId: input.fallbackModelId,
    fallbackThinkingLevel: input.fallbackThinkingLevel,
    budgetRemainingUsd: input.budgetRemainingUsd,
    nowMs,
  });

  const primaryRoot = input.spans.find(isPrimaryRootSpan) ?? input.spans[0];
  const truncated = input.spans.length > RUN_TRACE_MAX_SPANS;
  const boundedSpans = truncated ? input.spans.slice(0, RUN_TRACE_MAX_SPANS) : input.spans;
  const includedSpanIds = new Set(boundedSpans.map((s) => s.spanId));

  const redactName = (rawName: string, kind: string, spanRestricted: boolean): string => {
    const cleaned = sanitizeBoundedText(rawName, MAX_SPAN_NAME_CHARS);
    if (!cleaned) return kind === "execute_tool" ? "tool" : "span";

    const leaksRestricted = matchesAny(cleaned, hostMatchers) || matchesAny(cleaned, rootMatchers);
    const hasPath = containsFilesystemPath(cleaned);

    if (kind === "execute_tool") {
      if (spanRestricted || leaksRestricted || (runOrSessionRestricted && hasPath)) {
        return "restricted.tool";
      }
      return cleaned;
    }

    if (SAFE_GENERIC_SPAN_NAMES.has(cleaned)) {
      return cleaned;
    }

    if (leaksRestricted || (runOrSessionRestricted && hasPath)) {
      return "restricted.span";
    }

    return cleaned;
  };

  const redactKind = (rawKind: string): string => {
    const cleaned = sanitizeBoundedText(rawKind, MAX_SPAN_NAME_CHARS);
    if (!cleaned) return "span";
    if (
      matchesAny(cleaned, hostMatchers) ||
      matchesAny(cleaned, rootMatchers) ||
      (runOrSessionRestricted && containsFilesystemPath(cleaned))
    ) {
      return "restricted.span";
    }
    return cleaned;
  };

  const redactErrorCode = (rawCode: string | undefined): string | undefined => {
    if (!rawCode) return undefined;
    const cleaned = sanitizeBoundedText(rawCode, MAX_ERROR_CODE_CHARS);
    if (!cleaned) return "error";
    if (
      matchesAny(cleaned, hostMatchers) ||
      matchesAny(cleaned, rootMatchers) ||
      (runOrSessionRestricted && containsFilesystemPath(cleaned))
    ) {
      return "restricted_error";
    }
    return cleaned;
  };

  const mappedSpans: UspRunTraceSpan[] = boundedSpans.map((span) => {
    const spanRestricted = spanTouchesRestricted(span);
    const kind = redactKind(resolveSpanKind(span));
    const rawName =
      kind === "execute_tool"
        ? (span.toolName ?? span.name)
        : kind === "chat"
          ? (span.model ?? span.name)
          : span.name;
    const name = redactName(rawName, kind, spanRestricted);
    const durationMs = resolveSpanDurationMs(span, nowMs);
    const { status, errorCode } = resolveSpanStatus(span);
    const safeErrorCode = redactErrorCode(errorCode);
    const usage =
      primaryRoot && span.spanId === primaryRoot.spanId
        ? runUsage
        : buildChatSpanUsage(span, durationMs);
    const parentSpanId =
      span.parentSpanId && includedSpanIds.has(span.parentSpanId) ? span.parentSpanId : undefined;

    return {
      span_id: span.spanId,
      ...(parentSpanId ? { parent_span_id: parentSpanId } : {}),
      kind,
      name,
      started_at: new Date(span.startedAt).toISOString(),
      duration_ms: durationMs,
      ...(usage ? { usage } : {}),
      status,
      ...(safeErrorCode ? { error_code: safeErrorCode } : {}),
    };
  });

  const traceId = input.spans[0]?.traceId ?? `trace_${input.runId}`;

  return {
    run_id: input.runId,
    trace_id: traceId,
    truncated,
    spans: mappedSpans,
  };
}
