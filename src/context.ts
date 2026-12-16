import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateMessageTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import { type ContextView, UserEntry } from "@earendil-works/pi-durable";

export const DEFAULT_TIME_GAP_MS = 15 * 60 * 1000;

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
