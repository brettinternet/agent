import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import { type ContextView, UserEntry } from "@earendil-works/pi-durable";
import { defaultHostTimezone, isValidTimezone } from "./config-primitives.ts";

export const DEFAULT_TIME_GAP_MS = 15 * 60 * 1000;

export const CLIENT_CONTEXT_DEVICES = ["mobile", "desktop", "tablet", "other"] as const;
export type ClientContextDevice = (typeof CLIENT_CONTEXT_DEVICES)[number];

export const CLIENT_CONTEXT_INPUTS = ["text", "voice", "share", "shortcut"] as const;
export type ClientContextInput = (typeof CLIENT_CONTEXT_INPUTS)[number];

export interface NormalizedClientContext {
  readonly device?: ClientContextDevice;
  readonly input?: ClientContextInput;
  readonly timezone?: string;
}

const CLIENT_CONTEXT_DEVICE_SET = new Set<string>(CLIENT_CONTEXT_DEVICES);
const CLIENT_CONTEXT_INPUT_SET = new Set<string>(CLIENT_CONTEXT_INPUTS);
const SAFE_TIMEZONE_RE = /^[A-Za-z0-9_./+-]{1,64}$/;
export const MAX_CLIENT_CONTEXT_HINT_CHARS = 512;

export const SYNTHETIC_PROMPT_PREFIXES = [
  "A scheduled durable follow-up is now due.",
  "An external coding session or automation sent an inbound event.",
  "A batch of external inbound events arrived",
  "An inbox digest flush is running for queued external events.",
  "New triaged Watch items arrived from a monitored host.",
  "<watch_delta",
  "<inbox_event",
  "<scheduled_task",
] as const;

export function isSyntheticHarnessPromptText(text: string): boolean {
  const trimmed = text.trimStart();
  for (const prefix of SYNTHETIC_PROMPT_PREFIXES) {
    if (trimmed.startsWith(prefix)) return true;
  }
  return false;
}

function isSyntheticUserMessage(message: Message | undefined): boolean {
  if (message?.role !== "user") return false;
  if (typeof message.content === "string") {
    return isSyntheticHarnessPromptText(message.content);
  }
  if (!Array.isArray(message.content)) return false;
  for (const block of message.content) {
    if (
      typeof block === "object" &&
      block !== null &&
      block.type === "text" &&
      typeof block.text === "string" &&
      isSyntheticHarnessPromptText(block.text)
    ) {
      return true;
    }
  }
  return false;
}

export const IDLE_ROLLOVER_HANDOFF =
  "Previous conversation turns were archived after an idle gap. Curated memory is loaded above; use memory_search or history_recall/history_read if the user refers to earlier conversations.";

export interface ContextStats {
  estimatedTokens: number;
  maxTokens: number;
  keepRecentTokens: number;
  turns: number;
  entries: number;
  lastUserTimestamp: number | null;
}

export function formatCompactDuration(ms: number): string {
  const diff = Math.max(0, ms);
  if (diff < 60_000) return "<1m";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h`;
  return `${Math.floor(diff / 86_400_000)}d`;
}

function localDateKey(timestampMs: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date(timestampMs));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function formatLocalTimestamp(timestampMs: number, timeZone?: string): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZoneName: "short",
  }).formatToParts(new Date(timestampMs));
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";
  const tz = get("timeZoneName");
  const core = `${get("weekday")} ${get("month")} ${get("day")}, ${get("hour")}:${get("minute")}`;
  return tz ? `${core} ${tz}` : core;
}

/**
 * Formats a compact local-time header for a user message when context is fresh,
 * the local date rolled over, or at least `gapMs` elapsed since the last turn.
 * Returns null during active back-and-forth chat to avoid noise.
 */
export function formatTimeHeader(
  nowMs: number,
  lastUserMs: number | null,
  options?: { timeZone?: string; gapMs?: number },
): string | null {
  const gapMs = options?.gapMs ?? DEFAULT_TIME_GAP_MS;
  const elapsed = lastUserMs === null ? null : Math.max(0, nowMs - lastUserMs);
  const dayChanged =
    lastUserMs !== null &&
    localDateKey(nowMs, options?.timeZone) !== localDateKey(lastUserMs, options?.timeZone);

  if (lastUserMs !== null && !dayChanged && (elapsed ?? 0) < gapMs) {
    return null;
  }

  const stamp = formatLocalTimestamp(nowMs, options?.timeZone);
  if (elapsed !== null && elapsed >= gapMs) {
    return `[${stamp} — ${formatCompactDuration(elapsed)} since last message]`;
  }
  return `[${stamp}]`;
}

/**
 * Parses and validates advisory `client_context` from a client request.
 * Unknown or invalid fields are dropped silently; returns `undefined` when no valid fields remain.
 */
export function parseClientContext(raw: unknown): NormalizedClientContext | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const obj = raw as Record<string, unknown>;
  const device =
    typeof obj.device === "string" && CLIENT_CONTEXT_DEVICE_SET.has(obj.device)
      ? (obj.device as ClientContextDevice)
      : undefined;
  const input =
    typeof obj.input === "string" && CLIENT_CONTEXT_INPUT_SET.has(obj.input)
      ? (obj.input as ClientContextInput)
      : undefined;
  let timezone: string | undefined;
  if (typeof obj.timezone === "string") {
    const trimmed = obj.timezone.trim();
    if (SAFE_TIMEZONE_RE.test(trimmed) && isValidTimezone(trimmed)) {
      timezone = trimmed;
    }
  }
  if (!device && !input && !timezone) {
    return undefined;
  }
  return {
    ...(device ? { device } : {}),
    ...(input ? { input } : {}),
    ...(timezone ? { timezone } : {}),
  };
}

/** Resolves the configured/host IANA timezone used as the baseline for schedule and time comparisons. */
export function resolveConfiguredTimezone(config?: {
  inbox?: { quiet_hours?: { timezone?: string }; digest?: { timezone?: string } };
}): string {
  const candidates = [config?.inbox?.quiet_hours?.timezone, config?.inbox?.digest?.timezone];
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed && isValidTimezone(trimmed)) {
      return trimmed;
    }
  }
  return defaultHostTimezone();
}

const UTC_EQUIVALENTS = new Set(["utc", "etc/utc", "gmt", "etc/gmt", "z"]);

function canonicalTimezone(timeZone: string): string {
  const lowered = timeZone.trim().toLowerCase();
  if (UTC_EQUIVALENTS.has(lowered)) return "UTC";
  try {
    const resolved = Intl.DateTimeFormat("en-US", { timeZone }).resolvedOptions().timeZone;
    if (resolved) {
      return UTC_EQUIVALENTS.has(resolved.toLowerCase()) ? "UTC" : resolved;
    }
  } catch {
    // Fall back to the raw string if Intl resolution fails.
  }
  return timeZone;
}

/** Returns true when two valid IANA timezones resolve to different canonical zones. */
export function timezonesDiffer(deviceTimezone: string, configuredTimezone: string): boolean {
  return canonicalTimezone(deviceTimezone) !== canonicalTimezone(configuredTimezone);
}

/**
 * Renders a bounded, advisory per-turn harness hint for `client_context`.
 * Intended only for ephemeral model request injection — never stored as memory or shown as a user bubble.
 */
export function formatClientContextHint(
  clientContext: NormalizedClientContext | undefined,
  options: { nowMs: number; configuredTimezone: string },
): string | null {
  if (!clientContext) return null;
  const { device, input, timezone } = clientContext;
  if (!device && !input && !timezone) return null;

  const metaParts: string[] = [];
  if (device) metaParts.push(`device=${device}`);
  if (input) metaParts.push(`input=${input}`);

  const tzDiffers = timezone !== undefined && timezonesDiffer(timezone, options.configuredTimezone);
  if (timezone) {
    const localStamp = formatLocalTimestamp(options.nowMs, timezone);
    metaParts.push(
      tzDiffers
        ? `timezone=${timezone} (local: ${localStamp}; differs from configured ${options.configuredTimezone})`
        : `timezone=${timezone} (local: ${localStamp})`,
    );
  }

  const hints: string[] = [];
  if (device === "mobile" && input === "voice") {
    hints.push("Keep the reply extra concise for mobile voice input.");
  } else if (device === "mobile") {
    hints.push("Keep the reply concise for a mobile screen.");
  } else if (input === "voice") {
    hints.push("Keep the reply concise for voice input.");
  } else if (input === "share") {
    hints.push("Input arrived via a share sheet.");
  }

  if (timezone) {
    if (tzDiffers) {
      hints.push(
        `Interpret relative times in this turn in ${timezone} and name ${timezone} in your reply.`,
      );
    } else {
      hints.push(`Interpret relative times in this turn in ${timezone}.`);
    }
  }

  hints.push("Advisory turn hint only: never save to memory or silently re-zone stored schedules.");

  const rendered = `<client_context advisory="true">\n${metaParts.join(", ")}\n${hints.join(" ")}\n</client_context>`;
  return rendered.length <= MAX_CLIENT_CONTEXT_HINT_CHARS
    ? rendered
    : `${rendered.slice(0, MAX_CLIENT_CONTEXT_HINT_CHARS - 18)}\n</client_context>`;
}

export interface VolatileTurnEnvelopeOptions {
  readonly nowMs: number;
  readonly configuredTimezone: string;
  readonly lastUserMs?: number | null;
  readonly clientContext?: NormalizedClientContext;
  readonly inboxHint?: string;
  readonly presenceHint?: string;
  readonly timeGapMs?: number;
}

/**
 * Renders the ephemeral volatile envelope carried only in the latest user turn:
 * current local timestamp (with elapsed gap when >= timeGapMs), optional `<client_context>`,
 * and optional inbox/presence hints. Never persisted into conversation history or system sections.
 */
export function formatVolatileTurnEnvelope(options: VolatileTurnEnvelopeOptions): string {
  const parts: string[] = [];
  const timeHeader =
    formatTimeHeader(options.nowMs, options.lastUserMs ?? null, {
      timeZone: options.configuredTimezone,
      gapMs: options.timeGapMs,
    }) ?? `[${formatLocalTimestamp(options.nowMs, options.configuredTimezone)}]`;
  parts.push(timeHeader);

  const clientHint = formatClientContextHint(options.clientContext, {
    nowMs: options.nowMs,
    configuredTimezone: options.configuredTimezone,
  });
  if (clientHint) parts.push(clientHint);

  const inboxHint = options.inboxHint?.trim();
  if (inboxHint) {
    parts.push(`<inbox_hint advisory="true">\n${inboxHint}\n</inbox_hint>`);
  }

  const presenceHint = options.presenceHint?.trim();
  if (presenceHint) {
    parts.push(`<presence_hint advisory="true">\n${presenceHint}\n</presence_hint>`);
  }

  return parts.join("\n");
}

/**
 * Prepends an ephemeral volatile envelope to the latest user message in a request's message list
 * without mutating the original messages or persisting the envelope into conversation history.
 */
export function attachVolatileTurnEnvelopeToMessages(
  messages: readonly Message[],
  envelope: string,
): readonly Message[] {
  if (!envelope.trim()) return messages;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (msg?.role !== "user") continue;
    const updatedContent =
      typeof msg.content === "string"
        ? `${envelope}\n\n${msg.content}`
        : [{ type: "text" as const, text: envelope }, ...msg.content];
    const next = messages.slice();
    next[i] = { ...msg, content: updatedContent };
    return next;
  }
  return messages;
}

/**
 * Prepends an ephemeral harness hint to the latest user message in a request's message list
 * without mutating the original messages or persisting the hint into conversation history.
 */
export function attachClientContextHintToMessages(
  messages: readonly Message[],
  hint: string,
): readonly Message[] {
  return attachVolatileTurnEnvelopeToMessages(messages, hint);
}

/** Extracts joined non-empty assistant text blocks from an AssistantEntry. */
export function extractAssistantText(
  entry: { readonly model?: readonly Message[] } | undefined,
): string | null {
  if (!entry?.model) return null;
  const parts: string[] = [];
  for (const msg of entry.model) {
    if (msg.role !== "assistant") continue;
    for (const block of msg.content) {
      if (block.type === "text" && block.text.trim()) {
        parts.push(block.text.trim());
      }
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : null;
}

/** Estimates active context tokens, user turns, and last user timestamp from a Pi Durable ContextView. */
export function estimateContextStats(
  view: ContextView,
  maxTokens: number,
  keepRecentTokens: number,
): ContextStats {
  const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
  let measured: AssistantMessage | undefined;
  for (let i = view.entries.length - 1; i >= 0 && measured === undefined; i -= 1) {
    const entry = view.entries[i];
    const contributions = view.contributions[i];
    if (!entry || !contributions || entry.id <= after) continue;
    measured = contributions.findLast(
      (msg): msg is AssistantMessage =>
        msg.role === "assistant" && calculateContextTokens(msg.usage) > 0,
    );
  }

  const from = measured === undefined ? 0 : view.messages.lastIndexOf(measured) + 1;
  let estimatedTokens = measured === undefined ? 0 : calculateContextTokens(measured.usage);
  for (const msg of view.messages.slice(from)) {
    estimatedTokens += estimateMessageTokens(msg);
  }

  let turns = 0;
  let lastUserTimestamp: number | null = null;
  for (const entry of view.entries) {
    if (!UserEntry.is(entry)) continue;
    turns += 1;
    const msg = entry.model?.[0];
    if (isSyntheticUserMessage(msg)) continue;
    const ts = msg?.timestamp;
    if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
      lastUserTimestamp = ts;
    }
  }

  return {
    estimatedTokens,
    maxTokens,
    keepRecentTokens,
    turns,
    entries: view.entries.length,
    lastUserTimestamp,
  };
}
