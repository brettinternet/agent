import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import {
  type AgentEvent,
  type AgentEventStream,
  type ConversationId,
  type Harness,
  LiveDoc,
  type ModelRef,
  watchEvents,
} from "@earendil-works/pi-durable";
import {
  type ArtifactStore,
  MAX_INLINE_PREVIEW_BYTES,
  truncateUtf8Bytes,
} from "../artifacts/store.ts";
import { isSyntheticHarnessPromptText } from "../context.ts";
import { parseDirectToolOutput } from "../direct-tool-format.ts";
import { isNoReply } from "../inbox/store.ts";
import {
  asSentence,
  describeModelError,
  type ModelFailure,
  noReplyNotice,
} from "../provider-error.ts";
import { isBudgetExceededMessage, stripBudgetExceededPrefix } from "../telemetry/spend-guard.ts";
import type { SessionEventBus } from "./bus.ts";
import { rewriteEntryLinksForUsp } from "./history-links.ts";
import {
  type ActiveRunSummary,
  type ArtifactKind,
  DEFAULT_SESSION_ID,
  type MessageOrigin,
  type MessagePart,
  type RunTrigger,
  type RunUsagePayload,
  type RunWaitState,
} from "./types.ts";

const NO_REPLY_TOKEN = "NO_REPLY";

function extractPreEmittedMessageId(requestId: string): string | null {
  if (requestId.startsWith("usp:")) {
    const id = requestId.slice(4);
    return id.length > 0 ? id : null;
  }
  if (requestId.startsWith("tg:q:")) {
    const id = requestId.slice(5);
    return id.length > 0 ? id : null;
  }
  return null;
}

/**
 * Returns true while streamed assistant text could still complete as a silent
 * `NO_REPLY` sentinel (allowing leading/trailing whitespace and case variants).
 * Live `text.delta` emission is held back while this holds so silent turns never
 * flash `NO_REPLY` or cause layout shift under an approval card.
 */
export function couldStillBeNoReply(text: string): boolean {
  const trimmedStart = text.trimStart().toUpperCase();
  if (trimmedStart.length === 0) return true;
  if (NO_REPLY_TOKEN.startsWith(trimmedStart)) return true;
  return (
    trimmedStart.startsWith(NO_REPLY_TOKEN) &&
    trimmedStart.slice(NO_REPLY_TOKEN.length).trim().length === 0
  );
}

const PASSIVE_ENTRY_KINDS = new Set([
  "agent.schedule_result",
  "agent.deep_result",
  "agent.approval_result",
  "agent.proactive_alert",
  "pi.compaction",
  "pi.reset",
]);

const MAX_ARGS_PREVIEW_CHARS = 1_024;
const MAX_OVERFLOW_SUMMARY_CHARS = 320;

function truncatePreservingLines(text: string, maxChars: number): string {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function previewArgs(args: Record<string, unknown>): string {
  if (!args || Object.keys(args).length === 0) return "{}";
  try {
    const serialized = JSON.stringify(args);
    if (serialized.length <= MAX_ARGS_PREVIEW_CHARS) return serialized;
    return `${serialized.slice(0, MAX_ARGS_PREVIEW_CHARS - 1)}…`;
  } catch {
    return "{}";
  }
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function isUnifiedDiff(text: string): boolean {
  return (
    /(?:^|\n)@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(text) &&
    /(?:^|\n)(?:diff --git |--- .+\n\+\+\+ )/.test(text)
  );
}

function buildOverflowToolSummary(
  text: string,
  parsedJson: unknown,
  kind: ArtifactKind,
  byteSize: number,
  provenanceHeader?: string,
): string {
  const sizeLabel = formatByteSize(byteSize);
  let bodySummary: string;
  if (parsedJson !== undefined && parsedJson !== null && typeof parsedJson === "object") {
    if (Array.isArray(parsedJson)) {
      const count = parsedJson.length;
      bodySummary = `JSON array (${count} ${count === 1 ? "item" : "items"}) · ${sizeLabel}`;
    } else {
      const keys = Object.keys(parsedJson as Record<string, unknown>);
      const shown = keys.slice(0, 4).join(", ");
      const keyPreview = keys.length > 4 ? `${shown}, …` : shown;
      const keyCount = `${keys.length} ${keys.length === 1 ? "key" : "keys"}`;
      bodySummary =
        keys.length > 0
          ? `JSON object (${keyCount}: ${keyPreview}) · ${sizeLabel}`
          : `JSON object (0 keys) · ${sizeLabel}`;
    }
  } else if (kind === "diff") {
    let added = 0;
    let removed = 0;
    let files = 0;
    for (const line of text.split("\n")) {
      if (line.startsWith("diff --git ")) {
        files += 1;
      } else if (line.startsWith("+") && !line.startsWith("+++")) {
        added += 1;
      } else if (line.startsWith("-") && !line.startsWith("---")) {
        removed += 1;
      }
    }
    const filePart = files > 0 ? `, ${files} ${files === 1 ? "file" : "files"} changed` : "";
    bodySummary = `Diff (+${added} -${removed}${filePart}) · ${sizeLabel}`;
  } else {
    bodySummary = truncatePreservingLines(text, MAX_OVERFLOW_SUMMARY_CHARS);
  }
  return provenanceHeader ? `${provenanceHeader}\n${bodySummary}` : bodySummary;
}

function classifyRequestIds(requestIds: readonly string[]): {
  trigger: RunTrigger;
  origin: MessageOrigin;
  channel?: string;
  source?: string;
  pushUrgency?: "low" | "normal" | "high";
  notificationTag?: string;
} {
  for (const id of requestIds) {
    if (id.startsWith("watch:")) {
      const host = id.split(":")[1];
      return {
        trigger: "event",
        origin: "proactive",
        source: host ? `watch:${host}` : "watch",
      };
    }
    if (id.startsWith("inbox:digest:")) {
      return {
        trigger: "schedule",
        origin: "proactive",
        source: id,
        pushUrgency: "low",
        notificationTag: "inbox:digest",
      };
    }
    if (id.startsWith("inbox:batch:")) {
      const parts = id.split(":");
      const client = parts[2];
      const batchId = parts[3];
      return {
        trigger: "event",
        origin: "proactive",
        source: id,
        pushUrgency: "normal",
        notificationTag: client && batchId ? `inbox:${client}:${batchId}` : id,
      };
    }
    if (id.startsWith("inbox:")) {
      // Format: inbox:<client>:<urgency>:<eventId> (or legacy inbox:<eventId>)
      const parts = id.split(":");
      const rawUrgency = parts.length >= 4 ? parts[2] : undefined;
      const pushUrgency: "low" | "normal" | "high" =
        rawUrgency === "low" || rawUrgency === "normal" || rawUrgency === "high"
          ? rawUrgency
          : "normal";
      const notificationTag =
        parts.length >= 4 && parts[1] && parts[3] ? `inbox:${parts[1]}:${parts[3]}` : id;
      return {
        trigger: "event",
        origin: "proactive",
        source: id,
        pushUrgency,
        notificationTag,
      };
    }
    if (id.startsWith("reminder:")) {
      return { trigger: "event", origin: "proactive", source: id };
    }
    if (id.startsWith("schedule:")) {
      return { trigger: "schedule", origin: "schedule", source: id };
    }
    if (id.startsWith("tg:")) {
      return { trigger: "user", origin: "user", channel: "telegram" };
    }
  }
  return { trigger: "user", origin: "user" };
}

function extractUserParts(message: Message): MessagePart[] {
  if (typeof message.content === "string") {
    const text = message.content.trim();
    return text ? [{ type: "text", text }] : [];
  }
  if (!Array.isArray(message.content)) return [];
  const parts: MessagePart[] = [];
  for (const block of message.content) {
    if (
      typeof block === "object" &&
      block !== null &&
      block.type === "text" &&
      typeof block.text === "string" &&
      block.text.trim()
    ) {
      parts.push({ type: "text", text: block.text.trim() });
    }
  }
  return parts;
}

function extractAssistantParts(message: AssistantMessage): {
  parts: MessagePart[];
  plainText: string;
} {
  const parts: MessagePart[] = [];
  const texts: string[] = [];
  for (const block of message.content) {
    if (block.type === "thinking" && block.thinking.trim()) {
      parts.push({ type: "thinking", text: block.thinking });
    } else if (block.type === "text" && block.text.trim()) {
      parts.push({ type: "text", text: block.text });
      texts.push(block.text.trim());
    }
  }
  return { parts, plainText: texts.join("\n\n") };
}

function extractToolResultInfo(message: Message | undefined): {
  isError: boolean;
  text: string;
} {
  if (message?.role !== "toolResult") {
    return { isError: false, text: "" };
  }
  const parts: string[] = [];
  for (const block of message.content) {
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text.trim());
    }
  }
  return {
    isError: Boolean(message.isError),
    text: parts.join("\n"),
  };
}

function detectToolOutputFormat(
  text: string,
  hasParsedJson = false,
): { kind: ArtifactKind; mimeType: string } {
  if (hasParsedJson) {
    return { kind: "json", mimeType: "application/json; charset=utf-8" };
  }
  const trimmed = text.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      JSON.parse(trimmed);
      return { kind: "json", mimeType: "application/json; charset=utf-8" };
    } catch {
      // Fall through to diff/text detection.
    }
  }
  if (isUnifiedDiff(trimmed)) {
    return { kind: "diff", mimeType: "text/x-diff; charset=utf-8" };
  }
  return { kind: "text", mimeType: "text/plain; charset=utf-8" };
}

export interface PreparedToolOutput {
  readonly kind: ArtifactKind;
  readonly mimeType: string;
  readonly artifactBody: string;
  readonly artifactTitle: string;
  readonly inlineSummary: string;
  readonly overflowSummary: string;
  readonly isOverflow: boolean;
}

export function prepareToolOutputForEvent(
  toolName: string,
  rawText: string,
  status: "ok" | "error" | "denied" | "canceled",
): PreparedToolOutput {
  const parsedOutput = parseDirectToolOutput(rawText);
  const provenanceHeader = parsedOutput.provenance
    ? `[host=${parsedOutput.provenance.host}${parsedOutput.provenance.server ? ` server=${parsedOutput.provenance.server}` : ""}]`
    : undefined;
  const artifactBody = parsedOutput.jsonText ?? parsedOutput.body.replace(/\r\n/g, "\n").trim();
  const inlineDisplay = provenanceHeader ? `${provenanceHeader}\n${artifactBody}` : artifactBody;
  const { kind, mimeType } = detectToolOutputFormat(artifactBody, parsedOutput.json !== undefined);
  const isOverflow = Buffer.byteLength(inlineDisplay, "utf8") > MAX_INLINE_PREVIEW_BYTES;
  const artifactTitle = parsedOutput.provenance?.host
    ? `${toolName} output (${parsedOutput.provenance.host})`
    : `${toolName} output`;
  const overflowSummary = buildOverflowToolSummary(
    artifactBody,
    parsedOutput.json,
    kind,
    Buffer.byteLength(artifactBody, "utf8"),
    provenanceHeader,
  );
  const inlineSummary = isOverflow
    ? truncateUtf8Bytes(inlineDisplay, MAX_INLINE_PREVIEW_BYTES)
    : inlineDisplay || (status === "ok" ? "ok" : status);
  return {
    kind,
    mimeType,
    artifactBody,
    artifactTitle,
    inlineSummary,
    overflowSummary,
    isOverflow,
  };
}

function extractInlineArtifactId(toolName: string, text: string): string | undefined {
  if (toolName !== "send_visual" && toolName !== "create_handoff" && toolName !== "create_draft") {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as { artifact_id?: unknown };
    return typeof parsed.artifact_id === "string" && parsed.artifact_id
      ? parsed.artifact_id
      : undefined;
  } catch {
    return undefined;
  }
}

export interface PiEventBridge {
  getActiveRuns(): ActiveRunSummary[];
  getCurrentRunId(): string | undefined;
  getCurrentRun(): { runId: string; trigger: RunTrigger } | undefined;
  recordPendingRequest(requestId: string): void;
  recordSubmissionRequest(submissionId: number, requestId: string): void;
  markCurrentRunStopped(): void;
  stop(): Promise<void>;
}

export interface AttachPiEventBridgeOptions {
  readonly harness: Harness;
  readonly conversationId: ConversationId;
  readonly bus: SessionEventBus;
  readonly artifacts?: ArtifactStore;
  readonly getModelRef: () => ModelRef;
  readonly getActiveWaitForRun?: (runId: string) => RunWaitState | null;
  readonly onRunStart?: (runId: string) => void;
  readonly resolveRunUsage?: (input: {
    sessionId: string;
    runId: string;
    startedAt: number;
    status: "completed" | "stopped" | "failed" | "budget_exceeded";
    error?: string;
  }) => RunUsagePayload | undefined;
  readonly sessionId?: string;
  readonly now?: () => number;
  /** Places input that a failed run left queued. */
  readonly wakeQueue?: () => Promise<void>;
}

function isSyntheticHarnessPrompt(parts: readonly MessagePart[]): boolean {
  for (const part of parts) {
    if (part.type !== "text") continue;
    if (isSyntheticHarnessPromptText(part.text)) return true;
  }
  return false;
}

interface TrackedRun {
  runId: string;
  trigger: RunTrigger;
  origin: MessageOrigin;
  channel?: string;
  source?: string;
  pushUrgency?: "low" | "normal" | "high";
  notificationTag?: string;
  model: string;
  startedAt: number;
  requestIds: string[];
  visualArtifactIds: string[];
  approvalBlockedInRun?: boolean;
  failedError?: string;
  budgetExceededError?: string;
  /** Set by a failed model call and cleared again when a retry answers. */
  modelFailure?: { failure: ModelFailure; messageId: string; entryId: number };
  stopped?: boolean;
  /** The user sent a message into this run, whatever started it. */
  userWaiting?: boolean;
}

/**
 * Bridges `@earendil-works/pi-durable`'s `watchEvents` stream for the root conversation
 * into `SessionEventBus` durable and live events.
 */
export async function attachPiEventBridge(
  options: AttachPiEventBridgeOptions,
): Promise<PiEventBridge> {
  const sessionId = options.sessionId ?? DEFAULT_SESSION_ID;
  const now = options.now ?? Date.now;
  const stream: AgentEventStream = await watchEvents(
    options.harness,
    options.conversationId,
    context,
  );

  const requestIdBySubmission = new Map<number, string>();
  const requestIdByEntry = new Map<number, string>();
  const pendingUserRequestIds: string[] = [];
  let activeRun: TrackedRun | null = null;
  let currentMessageId: string | null = null;
  const emittedLengths = new Map<number, number>();
  let bufferedText = "";
  let bufferedThinking = "";
  let textGateOpen = false;
  let runCounter = 0;

  const resetMessageStreamState = () => {
    emittedLengths.clear();
    bufferedText = "";
    bufferedThinking = "";
    textGateOpen = false;
  };

  // Restore an in-progress run after process restart so resumed waits and completion
  // continue under the original `runId`.
  const initialLive = await options.harness.snapshot(LiveDoc, options.conversationId, context);
  if (initialLive?.run) {
    const replayed = options.bus.replay(sessionId, 0, 2_000);
    const openRuns = new Map<
      string,
      {
        runId: string;
        trigger: RunTrigger;
        model?: string;
        startedAt: number;
        requestIds: string[];
      }
    >();
    for (const ev of replayed.events) {
      if (ev.data.type === "run.started") {
        if (ev.data.runId.startsWith("run_deep_")) continue;
        openRuns.set(ev.data.runId, {
          runId: ev.data.runId,
          trigger: ev.data.trigger,
          model: ev.data.model,
          startedAt: ev.ts,
          requestIds: [...(ev.data.requestIds ?? [])],
        });
      } else if (ev.data.type === "run.finished") {
        openRuns.delete(ev.data.runId);
      }
    }
    const resumed = [...openRuns.values()].at(-1);
    if (resumed) {
      const classified = classifyRequestIds(resumed.requestIds);
      const ref = options.getModelRef();
      activeRun = {
        runId: resumed.runId,
        trigger: resumed.trigger,
        origin: classified.origin,
        channel: classified.channel,
        source: classified.source,
        pushUrgency: classified.pushUrgency,
        notificationTag: classified.notificationTag,
        model: resumed.model ?? `${ref.provider}/${ref.modelId}`,
        startedAt: resumed.startedAt,
        requestIds: resumed.requestIds,
        visualArtifactIds: [],
      };
    }
  }

  const rememberSubmission = (
    id: number,
    requestId: string | undefined,
    entryId?: number,
    fromSubmit = false,
  ) => {
    if (!requestId) return;
    requestIdBySubmission.set(id, requestId);
    if (requestIdBySubmission.size > 512) {
      const oldest = requestIdBySubmission.keys().next().value;
      if (oldest !== undefined) requestIdBySubmission.delete(oldest);
    }
    if (entryId !== undefined) {
      requestIdByEntry.set(entryId, requestId);
      if (requestIdByEntry.size > 512) {
        const oldest = requestIdByEntry.keys().next().value;
        if (oldest !== undefined) requestIdByEntry.delete(oldest);
      }
      const pendingIdx = pendingUserRequestIds.indexOf(requestId);
      if (pendingIdx !== -1) pendingUserRequestIds.splice(pendingIdx, 1);
    } else if (fromSubmit) {
      pendingUserRequestIds.push(requestId);
      if (pendingUserRequestIds.length > 256) {
        pendingUserRequestIds.shift();
      }
    }
  };

  const flushBufferedThinking = (runId: string, messageId: string) => {
    if (!bufferedThinking) return;
    const delta = bufferedThinking;
    bufferedThinking = "";
    options.bus.emitLive({ type: "thinking.delta", runId, messageId, delta }, sessionId);
  };

  const flushBufferedText = (runId: string, messageId: string) => {
    flushBufferedThinking(runId, messageId);
    textGateOpen = true;
    if (!bufferedText) return;
    const delta = bufferedText;
    bufferedText = "";
    options.bus.emitLive({ type: "text.delta", runId, messageId, delta }, sessionId);
  };

  const emitTextDelta = (runId: string, messageId: string, delta: string) => {
    if (!delta) return;
    if (textGateOpen) {
      options.bus.emitLive({ type: "text.delta", runId, messageId, delta }, sessionId);
      return;
    }
    bufferedText += delta;
    if (!couldStillBeNoReply(bufferedText)) {
      flushBufferedText(runId, messageId);
    }
  };

  const emitThinkingDelta = (runId: string, messageId: string, delta: string) => {
    if (!delta) return;
    if (activeRun?.approvalBlockedInRun && !textGateOpen) {
      bufferedThinking += delta;
      return;
    }
    options.bus.emitLive({ type: "thinking.delta", runId, messageId, delta }, sessionId);
  };

  const emitBlockDelta = (
    runId: string,
    messageId: string,
    contentIndex: number,
    block: AssistantMessage["content"][number] | undefined,
  ) => {
    if (!block) return;
    if (block.type === "text") {
      const prev = emittedLengths.get(contentIndex) ?? 0;
      if (block.text.length > prev) {
        const delta = block.text.slice(prev);
        emittedLengths.set(contentIndex, block.text.length);
        emitTextDelta(runId, messageId, delta);
      }
    } else if (block.type === "thinking") {
      const prev = emittedLengths.get(contentIndex) ?? 0;
      if (block.thinking.length > prev) {
        const delta = block.thinking.slice(prev);
        emittedLengths.set(contentIndex, block.thinking.length);
        emitThinkingDelta(runId, messageId, delta);
      }
    }
  };

  const ensureRunId = (): string => activeRun?.runId ?? `run_orphan_${++runCounter}`;
  const ensureMessageId = (): string => {
    if (!currentMessageId) {
      currentMessageId = `msg_${randomUUID().slice(0, 8)}`;
      resetMessageStreamState();
    }
    return currentMessageId;
  };

  const handleEvent = async (event: AgentEvent): Promise<void> => {
    switch (event.type) {
      case "snapshot": {
        resetMessageStreamState();
        break;
      }

      case "submission": {
        const entryId =
          "entry" in event.record && typeof event.record.entry === "number"
            ? event.record.entry
            : undefined;
        rememberSubmission(event.record.id, event.record.requestId, entryId);
        if (entryId !== undefined && event.record.requestId) {
          const preEmittedMsgId = extractPreEmittedMessageId(event.record.requestId);
          if (preEmittedMsgId) {
            options.bus.bindEntryToMessage(sessionId, entryId, preEmittedMsgId);
          }
        }
        break;
      }

      case "run_start": {
        const requestIds = event.inputs
          .map((id) => requestIdBySubmission.get(id))
          .filter((id): id is string => Boolean(id));
        const { trigger, origin, channel, source, pushUrgency, notificationTag } =
          classifyRequestIds(requestIds);
        const ref = options.getModelRef();
        const model = `${ref.provider}/${ref.modelId}`;
        const runId = `run_${event.inputs[0] ?? ++runCounter}_${randomUUID().slice(0, 6)}`;
        activeRun = {
          runId,
          trigger,
          origin,
          channel,
          source,
          pushUrgency,
          notificationTag,
          model,
          startedAt: now(),
          requestIds,
          visualArtifactIds: [],
        };
        currentMessageId = null;
        resetMessageStreamState();
        options.onRunStart?.(runId);
        options.bus.emitDurable(
          {
            type: "run.started",
            runId,
            trigger,
            model,
            ...(requestIds.length > 0 ? { requestIds } : {}),
          },
          sessionId,
        );
        break;
      }

      case "message_start": {
        if (event.message.role !== "assistant") break;
        const runId = ensureRunId();
        const messageId = `msg_${randomUUID().slice(0, 8)}`;
        currentMessageId = messageId;
        resetMessageStreamState();
        for (const [idx, block] of event.message.content.entries()) {
          emitBlockDelta(runId, messageId, idx, block);
        }
        break;
      }

      case "message_update": {
        const runId = ensureRunId();
        const messageId = ensureMessageId();
        for (const change of event.changes) {
          switch (change.type) {
            case "text_start":
            case "thinking_start":
            case "block": {
              emitBlockDelta(runId, messageId, change.contentIndex, change.block);
              break;
            }
            case "text_delta": {
              if (!change.delta) break;
              const prev = emittedLengths.get(change.contentIndex) ?? 0;
              emittedLengths.set(change.contentIndex, prev + change.delta.length);
              emitTextDelta(runId, messageId, change.delta);
              break;
            }
            case "thinking_delta": {
              if (!change.delta) break;
              const prev = emittedLengths.get(change.contentIndex) ?? 0;
              emittedLengths.set(change.contentIndex, prev + change.delta.length);
              emitThinkingDelta(runId, messageId, change.delta);
              break;
            }
            case "message": {
              for (const [idx, block] of change.message.content.entries()) {
                emitBlockDelta(runId, messageId, idx, block);
              }
              break;
            }
            case "toolcall_start": {
              flushBufferedThinking(runId, messageId);
              break;
            }
            case "toolcall_delta":
              break;
          }
        }
        break;
      }

      case "message_end": {
        if (PASSIVE_ENTRY_KINDS.has(event.entry.kind)) break;
        const message = event.entry.model?.[0];
        if (!message) break;

        if (message.role === "assistant") {
          const runId = ensureRunId();
          const messageId = ensureMessageId();
          if (message.stopReason === "error" && isBudgetExceededMessage(message.errorMessage)) {
            const notice = stripBudgetExceededPrefix(message.errorMessage ?? "Budget exceeded.");
            if (activeRun) {
              activeRun.budgetExceededError = message.errorMessage;
            }
            options.bus.emitDurable(
              {
                type: "message.created",
                messageId,
                role: "assistant",
                origin: activeRun?.origin ?? "user",
                runId,
                entryId: event.entry.id,
                parts: [{ type: "text", text: notice }],
              },
              sessionId,
            );
            currentMessageId = null;
            resetMessageStreamState();
            break;
          }
          if (message.stopReason === "error" && activeRun) {
            activeRun.modelFailure = {
              failure: describeModelError(message.errorMessage),
              messageId,
              entryId: event.entry.id,
            };
            currentMessageId = null;
            resetMessageStreamState();
            break;
          }
          if (activeRun) activeRun.modelFailure = undefined;
          for (const [idx, block] of message.content.entries()) {
            emitBlockDelta(runId, messageId, idx, block);
          }

          const { parts, plainText } = extractAssistantParts(message);
          const origin: MessageOrigin = activeRun?.origin ?? "user";
          const suppressedNoReply = isNoReply(plainText);

          if (!suppressedNoReply) {
            flushBufferedText(runId, messageId);
          }

          // Attach any visual PNG artifacts rendered during this run so clients render them inline.
          if (activeRun && activeRun.visualArtifactIds.length > 0 && !suppressedNoReply) {
            const attached = activeRun.visualArtifactIds.splice(0);
            for (const artifactId of attached) {
              if (!parts.some((p) => p.type === "artifact" && p.artifactId === artifactId)) {
                parts.push({ type: "artifact", artifactId });
              }
            }
          }

          if (!suppressedNoReply && parts.length > 0) {
            const resolvedParts: MessagePart[] = parts.map((part) =>
              part.type === "text"
                ? {
                    type: "text",
                    text: rewriteEntryLinksForUsp(part.text, (targetEntryId) =>
                      options.bus.resolveMessageByEntry(sessionId, targetEntryId),
                    ),
                  }
                : part,
            );
            options.bus.emitDurable(
              {
                type: "message.created",
                messageId,
                role: "assistant",
                origin,
                ...(activeRun ? { runId: activeRun.runId } : {}),
                entryId: event.entry.id,
                ...(activeRun?.source ? { source: activeRun.source } : {}),
                ...(activeRun?.pushUrgency ? { pushUrgency: activeRun.pushUrgency } : {}),
                ...(activeRun?.notificationTag
                  ? { notificationTag: activeRun.notificationTag }
                  : {}),
                parts: resolvedParts,
              },
              sessionId,
            );
          }

          currentMessageId = null;
          resetMessageStreamState();
          break;
        }

        if (message.role === "user" && event.entry.kind === "pi.user") {
          const parts = extractUserParts(message);
          if (parts.length === 0) break;
          // Synthetic reminder/watch/inbox/schedule prompts can arrive before `submission`/`run_start`;
          // never render them as user chat bubbles.
          if (isSyntheticHarnessPrompt(parts)) break;
          const requestId =
            requestIdByEntry.get(event.entry.id) ??
            pendingUserRequestIds.shift() ??
            activeRun?.requestIds[0];
          // USP user messages and Telegram question quick-replies are persisted directly via
          // `service.events.emitDurable` with their exact reply_to, option_id, and clean text.
          const preEmittedMsgId = requestId ? extractPreEmittedMessageId(requestId) : null;
          const classified = requestId ? classifyRequestIds([requestId]) : undefined;
          if (activeRun && (preEmittedMsgId || classified?.origin === "user")) {
            activeRun.userWaiting = true;
          }
          if (preEmittedMsgId) {
            options.bus.bindEntryToMessage(sessionId, event.entry.id, preEmittedMsgId);
            break;
          }
          const origin: MessageOrigin = classified?.origin ?? activeRun?.origin ?? "user";
          if (origin !== "user") break;
          const channel = requestId?.startsWith("tg:") ? "telegram" : activeRun?.channel;
          options.bus.emitDurable(
            {
              type: "message.created",
              messageId: `msg_u_${event.entry.id}`,
              role: "user",
              origin,
              ...(channel ? { channel } : {}),
              entryId: event.entry.id,
              ...(requestId ? { requestId } : {}),
              ...(activeRun?.source ? { source: activeRun.source } : {}),
              parts,
            },
            sessionId,
          );
        }
        break;
      }

      case "tool_execution_start": {
        if (event.toolName === "<harness>") break;
        options.bus.emitDurable(
          {
            type: "tool.started",
            toolCallId: event.toolCallId,
            name: event.toolName,
            label: event.toolName,
            argsPreview: previewArgs(event.args),
            ...(activeRun ? { runId: activeRun.runId } : {}),
          },
          sessionId,
        );
        break;
      }

      case "tool_execution_update": {
        if (event.toolName === "<harness>") break;
        const text =
          event.output && "append" in event.output
            ? event.output.append
            : event.output && "set" in event.output
              ? event.output.set
              : undefined;
        if (text) {
          options.bus.emitLive(
            {
              type: "tool.progress",
              toolCallId: event.toolCallId,
              name: event.toolName,
              text,
              ...(activeRun ? { runId: activeRun.runId } : {}),
            },
            sessionId,
          );
        }
        break;
      }

      case "tool_execution_end": {
        if (event.toolName === "<harness>") break;
        const resultMsg = event.entry?.model?.[0];
        const info = extractToolResultInfo(resultMsg);
        // Approval blocks already emit a dedicated approval.created card; omit redundant harness error rows.
        if (info.isError && info.text.includes("Approval required (")) {
          if (activeRun) activeRun.approvalBlockedInRun = true;
          break;
        }
        let status: "ok" | "error" | "denied" | "canceled";
        if (!event.entry) {
          status = "canceled";
        } else if (
          info.isError &&
          (info.text.includes("Approval required (") ||
            /^(Tool blocked|Denied|Blocked)/i.test(info.text))
        ) {
          status = "denied";
        } else if (info.isError) {
          status = "error";
        } else {
          status = "ok";
        }
        const inlineArtifactId = extractInlineArtifactId(event.toolName, info.text);
        if (
          inlineArtifactId &&
          activeRun &&
          !activeRun.visualArtifactIds.includes(inlineArtifactId)
        ) {
          activeRun.visualArtifactIds.push(inlineArtifactId);
        }
        const prepared = prepareToolOutputForEvent(event.toolName, info.text, status);
        let artifactId = inlineArtifactId;
        let createdOverflowArtifact = false;
        if (!artifactId && options.artifacts && prepared.isOverflow) {
          try {
            const record = await options.artifacts.put({
              sessionId,
              kind: prepared.kind,
              title: prepared.artifactTitle,
              mimeType: prepared.mimeType,
              data: prepared.artifactBody,
              inlinePreview: prepared.artifactBody,
            });
            artifactId = record.id;
            createdOverflowArtifact = true;
            options.bus.emitDurable(
              {
                type: "artifact.created",
                artifactId: record.id,
                toolCallId: event.toolCallId,
                ...(activeRun ? { runId: activeRun.runId } : {}),
                kind: record.kind,
                title: record.title,
                mimeType: record.mimeType,
                byteSize: record.sizeBytes,
                etag: record.etag,
                ...(record.inlinePreview !== null ? { inlinePreview: record.inlinePreview } : {}),
              },
              sessionId,
            );
          } catch {
            // Do not block tool.completed emission if artifact persistence fails.
          }
        }
        const summary = createdOverflowArtifact ? prepared.overflowSummary : prepared.inlineSummary;
        options.bus.emitDurable(
          {
            type: "tool.completed",
            toolCallId: event.toolCallId,
            name: event.toolName,
            status,
            summary,
            ...(activeRun ? { runId: activeRun.runId } : {}),
            ...(artifactId ? { artifactId } : {}),
          },
          sessionId,
        );
        break;
      }

      case "task_failed": {
        if (activeRun) {
          // Model task errors quote the provider; tool and other task errors are ours.
          activeRun.failedError =
            event.kind === "pi.generation" || event.kind === "pi.compaction"
              ? asSentence(describeModelError(event.message))
              : event.message;
        }
        break;
      }

      case "run_end": {
        if (activeRun) {
          const finished = activeRun;
          activeRun = null;
          currentMessageId = null;
          resetMessageStreamState();
          // If the run produced visual PNG artifacts without a trailing assistant message, attach them now.
          if (finished.visualArtifactIds.length > 0) {
            options.bus.emitDurable(
              {
                type: "message.created",
                messageId: `msg_vis_${randomUUID().slice(0, 8)}`,
                role: "assistant",
                origin: finished.origin,
                runId: finished.runId,
                ...(finished.source ? { source: finished.source } : {}),
                parts: finished.visualArtifactIds.map((artifactId) => ({
                  type: "artifact" as const,
                  artifactId,
                })),
              },
              sessionId,
            );
          }
          const status = finished.budgetExceededError
            ? "budget_exceeded"
            : finished.stopped
              ? "stopped"
              : finished.failedError || finished.modelFailure
                ? "failed"
                : "completed";
          // Only someone waiting for an answer is told in the thread; other runs just fail.
          const unanswered = status === "failed" ? finished.modelFailure : undefined;
          if (unanswered && (finished.origin === "user" || finished.userWaiting)) {
            options.bus.emitDurable(
              {
                type: "message.created",
                messageId: unanswered.messageId,
                role: "assistant",
                origin: "user",
                runId: finished.runId,
                entryId: unanswered.entryId,
                parts: [{ type: "text", text: noReplyNotice(unanswered.failure) }],
              },
              sessionId,
            );
          }
          const finishError =
            status === "budget_exceeded"
              ? finished.budgetExceededError
              : unanswered
                ? asSentence(unanswered.failure)
                : status === "failed"
                  ? finished.failedError
                  : undefined;
          const usage = options.resolveRunUsage?.({
            sessionId,
            runId: finished.runId,
            startedAt: finished.startedAt,
            status,
            error: finishError,
          });
          options.bus.emitDurable(
            {
              type: "run.finished",
              runId: finished.runId,
              status,
              ...(usage ? { usage } : {}),
              ...(finishError ? { error: finishError } : {}),
            },
            sessionId,
          );
        }
        void options.wakeQueue?.().catch(() => {});
        break;
      }

      case "compaction_end": {
        options.bus.emitDurable(
          {
            type: "marker.created",
            markerId: `mk_${randomUUID().slice(0, 8)}`,
            kind: "context_compacted",
          },
          sessionId,
        );
        break;
      }

      default:
        break;
    }
  };

  stream.start(async (events) => {
    // A commit lists its entries before the submissions that placed them. Read those first, so that
    // input placed after a restart still finds its request id.
    for (const ev of events) {
      if (ev.type === "submission") await handleEvent(ev);
    }
    for (const ev of events) {
      if (ev.type === "submission") continue;
      await handleEvent(ev);
    }
  });

  // A restart between a failed run and its wake-up leaves the queue behind.
  void options.wakeQueue?.().catch(() => {});

  return {
    getActiveRuns() {
      if (!activeRun) return [];
      const wait = options.getActiveWaitForRun?.(activeRun.runId) ?? null;
      return [
        {
          runId: activeRun.runId,
          trigger: activeRun.trigger,
          model: activeRun.model,
          startedAt: activeRun.startedAt,
          ...(wait ? { wait } : {}),
        },
      ];
    },
    getCurrentRunId() {
      return activeRun?.runId;
    },
    getCurrentRun() {
      return activeRun ? { runId: activeRun.runId, trigger: activeRun.trigger } : undefined;
    },
    recordPendingRequest(requestId: string) {
      if (!requestId) return;
      pendingUserRequestIds.push(requestId);
      if (pendingUserRequestIds.length > 256) {
        pendingUserRequestIds.shift();
      }
    },
    recordSubmissionRequest(submissionId: number, requestId: string) {
      rememberSubmission(submissionId, requestId);
    },
    markCurrentRunStopped() {
      if (activeRun) {
        activeRun.stopped = true;
      }
    },
    async stop() {
      await stream.stop().catch(() => {});
    },
  };
}
