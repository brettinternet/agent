import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { AttributeValue, SpanAttributes } from "@earendil-works/pi-telemetry";
import { redactSecretText } from "../logs.ts";

/**
 * OpenTelemetry GenAI semantic conventions version pin.
 * The upstream GenAI conventions are in Development status; the version pin
 * and every attribute name mapping live exclusively in this module.
 */
export const OTEL_GENAI_CONVENTION_VERSION = "0.1.0" as const;

export type TelemetryCaller =
  | "main"
  | "deep_worker"
  | "triage"
  | "reader"
  | "compaction"
  | "handoff"
  | "live_voice"
  | "stt"
  | "tts"
  | "schedule"
  | "skill_script"
  | "auto_title"
  | "eval"
  | "shadow";

/**
 * OpenTelemetry GenAI semantic convention attribute names (pinned v0.1.0)
 * plus bounded agent-local attributes.
 */
export const GEN_AI_ATTRS = {
  CONVENTION_VERSION: "gen_ai.convention.version",
  OPERATION_NAME: "gen_ai.operation.name",
  SYSTEM: "gen_ai.system",
  REQUEST_MODEL: "gen_ai.request.model",
  RESPONSE_MODEL: "gen_ai.response.model",
  RESPONSE_ID: "gen_ai.response.id",
  RESPONSE_FINISH_REASONS: "gen_ai.response.finish_reasons",
  USAGE_INPUT_TOKENS: "gen_ai.usage.input_tokens",
  USAGE_OUTPUT_TOKENS: "gen_ai.usage.output_tokens",
  USAGE_CACHE_READ_TOKENS: "gen_ai.usage.cache_read.input_tokens",
  USAGE_CACHE_WRITE_TOKENS: "gen_ai.usage.cache_creation.input_tokens",
  USAGE_REASONING_TOKENS: "gen_ai.usage.reasoning_tokens",
  TOOL_NAME: "gen_ai.tool.name",
  TOOL_CALL_ID: "gen_ai.tool.call.id",
  TOOL_TYPE: "gen_ai.tool.type",
} as const;

export const AGENT_ATTRS = {
  CALLER: "agent.caller",
  SESSION_ID: "agent.session_id",
  RUN_ID: "agent.run_id",
  CONVERSATION_ID: "agent.conversation_id",
  TASK_ID: "agent.task_id",
  COST_USD: "agent.usage.cost_usd",
  COST_SOURCE: "agent.usage.cost_source",
  CACHE_MISS_REASON: "agent.cache.miss_reason",
  CACHE_HIT_RATIO: "agent.cache.hit_ratio",
  MCP_SERVER: "mcp.server",
  TOOL_BLOCKED: "agent.tool.blocked",
  BUDGET_EXCEEDED: "agent.budget.exceeded",
  BUDGET_LIMIT: "agent.budget.limit",
  DEEP_JOB_ID: "agent.deep_job_id",
  LIVE_VOICE_CALL_ID: "agent.live_voice.call_id",
  LIVE_VOICE_PROVIDER: "agent.live_voice.provider",
  LIVE_VOICE_TRANSPORT: "agent.live_voice.transport",
  POLICY_LABEL_MODE: "agent.policy.label_mode",
  POLICY_RULE: "agent.policy.rule",
  POLICY_BASE_TIER: "agent.policy.base_tier",
  POLICY_WOULD_BE_TIER: "agent.policy.would_be_tier",
  POLICY_ESCALATION_KIND: "agent.policy.escalation_kind",
  POLICY_INTEGRITY: "agent.policy.integrity",
  POLICY_CONFIDENTIALITY: "agent.policy.confidentiality",
  POLICY_RUN_MODE: "agent.policy.run_mode",
  POLICY_SOURCES: "agent.policy.sources",
  THINKING_LEVEL: "agent.thinking_level",
  BUDGET_REMAINING_USD: "agent.budget.remaining_usd",
  RESTRICTED_HOST_TOUCHED: "agent.restricted_host_touched",
  SKILL_SCRIPT_REF: "agent.skill_script.ref",
  SKILL_SCRIPT_TRIGGER: "agent.skill_script.trigger",
  SKILL_SCRIPT_SHA256: "agent.skill_script.sha256",
} as const;

const MAX_ATTRIBUTE_KEYS = 32;
const MAX_STRING_CHARS = 256;
const MAX_ARRAY_ITEMS = 16;

/**
 * Attribute keys that must never enter trace spans or exports because they
 * may carry prompts, raw tool arguments, tool outputs, or credentials.
 */
const FORBIDDEN_ATTRIBUTE_KEY_RE =
  /(^|[._-])(prompt|prompts|messages|arguments|args|tool_args|tool_input|tool_output|input_text|output_text|body|content|authorization|token|api_key|apikey|secret|password|passwd|cookie|credential|credentials|private_key)([._-]|$)/i;

function isForbiddenAttributeKey(key: string): boolean {
  // Allow explicit token-count telemetry keys (e.g. gen_ai.usage.input_tokens).
  if (key.endsWith("_tokens") || key.endsWith(".tokens")) return false;
  return FORBIDDEN_ATTRIBUTE_KEY_RE.test(key);
}

export function sanitizeTextValue(value: string, maxChars = MAX_STRING_CHARS): string {
  const scrubbed = redactSecretText(value).replace(/\s+/g, " ").trim();
  if (scrubbed.length <= maxChars) return scrubbed;
  return `${scrubbed.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function sanitizeErrorMessage(message: string, maxChars = MAX_STRING_CHARS): string {
  return sanitizeTextValue(message, maxChars);
}

function sanitizeAttributeValue(value: AttributeValue): AttributeValue | undefined {
  if (typeof value === "string") {
    return sanitizeTextValue(value);
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : undefined;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    const sliced = value.slice(0, MAX_ARRAY_ITEMS);
    if (sliced.length === 0) return [];
    if (typeof sliced[0] === "string") {
      return (sliced as readonly string[]).map((v) => sanitizeTextValue(String(v)));
    }
    if (typeof sliced[0] === "number") {
      return (sliced as readonly number[]).filter((v) => Number.isFinite(v));
    }
    if (typeof sliced[0] === "boolean") {
      return (sliced as readonly boolean[]).map(Boolean);
    }
  }
  return undefined;
}

/**
 * Strips forbidden keys (prompts, raw arguments/outputs, secrets), scrubs secret
 * patterns, and enforces strict key/length/array bounds on span attributes.
 */
export function sanitizeSpanAttributes(
  attributes: SpanAttributes | Record<string, unknown> | undefined,
): Record<string, AttributeValue> {
  const clean: Record<string, AttributeValue> = {};
  if (!attributes) return clean;
  let count = 0;
  for (const [key, rawValue] of Object.entries(attributes)) {
    if (count >= MAX_ATTRIBUTE_KEYS) break;
    if (rawValue === undefined || rawValue === null) continue;
    if (isForbiddenAttributeKey(key)) continue;
    const sanitized = sanitizeAttributeValue(rawValue as AttributeValue);
    if (sanitized !== undefined) {
      clean[key] = sanitized;
      count += 1;
    }
  }
  return clean;
}

/**
 * Extracts a bounded, secret-free cache-miss reason from provider diagnostics
 * when a provider reports one on the AssistantMessage.
 */
export function extractCacheMissReason(message: AssistantMessage): string | undefined {
  const diagnostics = message.diagnostics;
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return undefined;
  for (const diag of diagnostics) {
    if (!diag || typeof diag !== "object") continue;
    const typeLower = typeof diag.type === "string" ? diag.type.toLowerCase() : "";
    const details = diag.details;
    if (details && typeof details === "object") {
      const reason =
        details.cacheMissReason ??
        details.cache_miss_reason ??
        details.missReason ??
        details.miss_reason ??
        (typeLower.includes("cache") ? details.reason : undefined);
      if (typeof reason === "string" && reason.trim()) {
        return sanitizeTextValue(reason, 128);
      }
    }
    if (typeLower.includes("cache") && diag.error?.message) {
      return sanitizeTextValue(diag.error.message, 128);
    }
  }
  return undefined;
}

/**
 * Per-million-token fallback pricing table (USD / 1M tokens) used ONLY when a
 * provider does not report `usage.cost.total > 0`.
 */
export interface PerMillionTokenRates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

export const DEFAULT_FALLBACK_PER_MTOK_RATES: Readonly<Record<string, PerMillionTokenRates>> = {
  "claude-opus-4": { input: 15.0, output: 75.0, cacheRead: 1.5, cacheWrite: 18.75 },
  "claude-sonnet-4": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-haiku-4": { input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
  "claude-3-5-sonnet": { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75 },
  "claude-3-5-haiku": { input: 0.8, output: 4.0, cacheRead: 0.08, cacheWrite: 1.0 },
  "gpt-5": { input: 2.5, output: 10.0, cacheRead: 0.25, cacheWrite: 2.5 },
  "gpt-4.1": { input: 2.0, output: 8.0, cacheRead: 0.5, cacheWrite: 2.0 },
  "gpt-4o-mini": { input: 0.15, output: 0.6, cacheRead: 0.075, cacheWrite: 0.15 },
  "gpt-4o": { input: 2.5, output: 10.0, cacheRead: 1.25, cacheWrite: 2.5 },
  "gemini-2.5-pro": { input: 1.25, output: 10.0, cacheRead: 0.3125, cacheWrite: 1.25 },
  "gemini-2.5-flash": { input: 0.15, output: 0.6, cacheRead: 0.0375, cacheWrite: 0.15 },
  "gemini-2.0-flash": { input: 0.1, output: 0.4, cacheRead: 0.025, cacheWrite: 0.1 },
};

const GENERIC_FALLBACK_RATE: PerMillionTokenRates = {
  input: 1.0,
  output: 4.0,
  cacheRead: 0.1,
  cacheWrite: 1.25,
};

function findFallbackRate(
  provider: string,
  modelId: string,
  customRates?: Readonly<Record<string, PerMillionTokenRates>>,
): PerMillionTokenRates | null {
  const fullKey = `${provider}/${modelId}`.toLowerCase();
  const modelLower = modelId.toLowerCase();
  if (customRates) {
    for (const [pattern, rate] of Object.entries(customRates)) {
      const p = pattern.toLowerCase();
      if (fullKey === p || modelLower === p || modelLower.includes(p)) {
        return rate;
      }
    }
  }
  if (provider.toLowerCase() === "faux") {
    return null;
  }
  for (const [pattern, rate] of Object.entries(DEFAULT_FALLBACK_PER_MTOK_RATES)) {
    if (modelLower.includes(pattern)) {
      return rate;
    }
  }
  return GENERIC_FALLBACK_RATE;
}

export interface ResolvedUsageCost {
  readonly costUsd: number;
  readonly source: "provider" | "fallback" | "none";
}

/**
 * Resolves USD cost from pi-ai `Usage`, preferring provider-reported `usage.cost.total`
 * and falling back to the per-MTok table when tokens were consumed without a reported cost.
 */
export function resolveUsageCostUsd(
  provider: string,
  modelId: string,
  usage: Usage | undefined,
  customRates?: Readonly<Record<string, PerMillionTokenRates>>,
): ResolvedUsageCost {
  if (!usage) return { costUsd: 0, source: "none" };
  const reported = Number(usage.cost?.total ?? 0);
  if (Number.isFinite(reported) && reported > 0) {
    return { costUsd: reported, source: "provider" };
  }
  const input = Math.max(0, Number(usage.input ?? 0));
  const output = Math.max(0, Number(usage.output ?? 0));
  const cacheRead = Math.max(0, Number(usage.cacheRead ?? 0));
  const cacheWrite = Math.max(0, Number(usage.cacheWrite ?? 0));
  if (input + output + cacheRead + cacheWrite <= 0) {
    return { costUsd: 0, source: "none" };
  }
  const rate = findFallbackRate(provider, modelId, customRates);
  if (!rate) {
    return { costUsd: 0, source: "none" };
  }
  const usd =
    (input * rate.input +
      output * rate.output +
      cacheRead * (rate.cacheRead ?? rate.input * 0.1) +
      cacheWrite * (rate.cacheWrite ?? rate.input * 1.25)) /
    1_000_000;
  return { costUsd: Number.isFinite(usd) ? usd : 0, source: "fallback" };
}

/**
 * Prompt-cache hit ratio = cacheRead / (input + cacheRead + cacheWrite).
 * Returns null when there are no cacheable input tokens.
 */
export function computeCacheHitRatio(
  inputTokens: number,
  cacheReadTokens: number,
  cacheWriteTokens: number,
): number | null {
  const denom =
    Math.max(0, inputTokens) + Math.max(0, cacheReadTokens) + Math.max(0, cacheWriteTokens);
  if (denom <= 0) return null;
  return Math.max(0, Math.min(1, Math.max(0, cacheReadTokens) / denom));
}

export function utcDayKey(nowMs: number): string {
  return new Date(nowMs).toISOString().slice(0, 10);
}
