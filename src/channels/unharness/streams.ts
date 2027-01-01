import type { UserInput } from "@earendil-works/pi-durable";
import {
  type ApprovalOption,
  type ApprovalRequest,
  HistoryQuerySchema,
  type KnownDurableEventEnvelope,
  type MessagePart,
  type QuestionRequest,
  type RunWait,
  type SessionOption,
} from "@unharness/protocol";
import {
  jsonResponse,
  problemResponse,
  type SessionEventLog,
  type UspSessionHub,
} from "@unharness/protocol/server";
import type { NormalizedClientContext } from "../../context.ts";
import {
  DEFAULT_SESSION_ID,
  type DurableSessionEvent,
  type RunWaitState,
  type SessionEvent,
} from "../../events/types.ts";
import {
  type ApprovalProvenance,
  type ApprovalRecord,
  resolveApprovalRisk,
} from "../../policy/gate.ts";
import type { QuestionRecord } from "../../questions/store.ts";
import type { AgentSessionRecord } from "../../sessions.ts";

export const APPROVAL_OPTIONS: readonly ApprovalOption[] = [
  { id: "approve", label: "Approve", kind: "allow_once" },
  { id: "deny", label: "Deny", kind: "reject_once" },
];

export const MAX_TRACKED_MESSAGE_META = 2_000;

export interface QueuedFollowUp {
  messageId: string;
  requestId: string;
  content: UserInput;
  clientContext?: NormalizedClientContext;
}

/**
 * Appends the events for something already saved, such as an answer: at most once, each under
 * its own guard, so a failed append never makes it look unsaved.
 */
export function appendSavedEventsOnce(
  emit: (event: DurableSessionEvent["data"]) => unknown,
  events: ReadonlyArray<DurableSessionEvent["data"]>,
  logContext: string,
): () => void {
  let appended = false;
  return () => {
    if (appended) return;
    appended = true;
    for (const event of events) {
      try {
        emit(event);
      } catch {
        console.warn(`[unharness] event not saved ${logContext} event=${event.type}`);
      }
    }
  };
}

export interface UspSessionRuntime {
  readonly log: SessionEventLog;
  readonly queuedMessages: QueuedFollowUp[];
  /** Request ids of the turns submitted here that no run has picked up yet. */
  readonly pendingRunStarts: Set<string>;
}

export interface AssistantMessageMeta {
  readonly origin: string;
  readonly source?: string;
  readonly excerpt: string;
}

export function questionRecordToUspRequest(
  record: Pick<
    QuestionRecord,
    "sessionId" | "id" | "prompt" | "options" | "multiSelect" | "allowText" | "items"
  > & { readonly expiresAt?: number | null; readonly runId?: string | null },
): QuestionRequest {
  return {
    session_id: record.sessionId,
    question_id: record.id,
    prompt: record.prompt,
    options: record.options.map((opt) => ({ ...opt })),
    ...(record.multiSelect ? { multi_select: true } : {}),
    allow_text: record.allowText,
    ...(record.items
      ? {
          questions: record.items.map((item) => ({
            id: item.id,
            header: item.header,
            prompt: item.prompt,
            options: item.options.map((opt) => ({ ...opt })),
            ...(item.multiSelect ? { multi_select: true } : {}),
            allow_text: item.allowText,
          })),
        }
      : {}),
    ...(record.expiresAt != null ? { expires_at: new Date(record.expiresAt).toISOString() } : {}),
    ...(record.runId ? { run_id: record.runId } : {}),
  };
}

export function runWaitStateToUsp(wait: RunWaitState): RunWait {
  return {
    kind: wait.kind,
    ...(wait.provider ? { provider: wait.provider } : {}),
    ...(wait.pool ? { pool: wait.pool } : {}),
    reason: wait.reason,
    ...(wait.resetAt ? { reset_at: wait.resetAt } : {}),
    ...(wait.attempt !== undefined ? { attempt: wait.attempt } : {}),
    ...(wait.maxAttempts !== undefined ? { max_attempts: wait.maxAttempts } : {}),
    ...(wait.retryNow !== undefined ? { retry_now: wait.retryNow } : {}),
  };
}

export function parseArgsObject(argsJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argsJson) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to empty object if malformed.
  }
  return {};
}

function toUspProvenance(
  provenance: ApprovalProvenance,
): NonNullable<ApprovalRequest["provenance"]> {
  return {
    integrity: provenance.integrity,
    ...(provenance.confidentiality ? { confidentiality: provenance.confidentiality } : {}),
    ...(provenance.scope ? { scope: provenance.scope } : {}),
    ...(provenance.sources !== undefined ? { sources: [...provenance.sources] } : {}),
    ...(provenance.turn_sources !== undefined && provenance.turn_sources.length > 0
      ? { turn_sources: [...provenance.turn_sources] }
      : {}),
    ...(provenance.untrusted_sources !== undefined
      ? { untrusted_sources: [...provenance.untrusted_sources] }
      : {}),
    ...(provenance.restricted_sources !== undefined
      ? { restricted_sources: [...provenance.restricted_sources] }
      : {}),
  };
}

export function approvalRecordToUspRequest(
  record: ApprovalRecord,
  runId?: string,
  fallbackProvenance?: ApprovalProvenance,
): ApprovalRequest {
  const provenance = record.provenance ?? fallbackProvenance;
  const rawArgs = parseArgsObject(record.argsJson);
  const previewArgs = parseArgsObject(record.previewJson);
  const displayArgs = { ...rawArgs };
  if (
    typeof previewArgs.to === "string" &&
    typeof rawArgs.to === "string" &&
    previewArgs.to !== rawArgs.to &&
    previewArgs.to.includes(rawArgs.to)
  ) {
    displayArgs.to = previewArgs.to;
  }
  const request: ApprovalRequest = {
    session_id: record.sessionId || DEFAULT_SESSION_ID,
    approval_id: record.id,
    tool_name: record.toolName,
    args: displayArgs,
    action_hash: record.actionHash,
    title: record.title || record.summary,
    risk: resolveApprovalRisk({
      warnings: record.warnings,
      summary: record.summary,
      provenance,
    }),
    warnings: [...record.warnings],
    expires_at: new Date(record.expiresAt).toISOString(),
    options: APPROVAL_OPTIONS.map((opt) => ({ ...opt })),
  };
  if (record.hostBadge) {
    request.host_badge = record.hostBadge;
  }
  if (provenance) {
    request.provenance = toUspProvenance(provenance);
  }
  if (runId) {
    request.run_id = runId;
  }
  return request;
}

export function stripMarkdownForPreview(input: string): string {
  let out = input.replace(/\r\n?/g, "\n");
  out = out.replace(
    /<details(?:\s[^>]*)?>\s*(?:<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary\s*>)?[\s\S]*?<\/details\s*>/gi,
    (_m, summary: string | undefined) => (summary?.trim() ? ` ${summary.trim()} ` : " "),
  );
  out = out.replace(/```[a-zA-Z0-9_+-]*\n?/g, " ");
  out = out.replace(/!?\[([^\]\n]+)\]\([^)\s]+\)/g, "$1");
  out = out.replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+)/gm, "");
  out = out
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, "$1$2")
    .replace(/___([^_\n]+)___/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/~~([^~\n]+)~~/g, "$1");
  return out.replace(/\s+/g, " ").trim();
}

export function extractMessagePreviewText(
  parts: readonly MessagePart[],
  resolveArtifactPreview?: (artifactId: string) => string | null,
): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      const cleaned = stripMarkdownForPreview(part.text);
      if (cleaned) {
        chunks.push(cleaned);
      }
    }
  }
  if (chunks.length > 0) return chunks.join(" ").trim();
  if (resolveArtifactPreview) {
    for (const part of parts) {
      if (part.type === "artifact" && typeof part.artifact_id === "string") {
        const preview = resolveArtifactPreview(part.artifact_id);
        if (preview) chunks.push(preview);
      }
    }
  }
  return chunks.join(" ").trim();
}

export function handleHistoryRequest(runtime: UspSessionRuntime, url: URL): Response {
  const rawBefore = url.searchParams.get("before_seq");
  const rawLimit = url.searchParams.get("limit");
  const candidate: Record<string, unknown> = {};
  if (rawBefore !== null) candidate.before_seq = Number(rawBefore);
  if (rawLimit !== null) candidate.limit = Number(rawLimit);

  const parsed = HistoryQuerySchema.safeParse(candidate);
  if (!parsed.success) {
    return problemResponse(400, "invalid_request", {
      detail: "Invalid history query parameters",
    });
  }
  return jsonResponse(runtime.log.getHistory(parsed.data));
}

export interface UnharnessStreamDeps {
  readonly sessionHub: UspSessionHub;
  readonly displayName: string;
  readonly listSessions: (options?: { includeArchived?: boolean }) => AgentSessionRecord[];
  readonly getSession: (sessionId: string) => AgentSessionRecord | null;
  readonly getSessionBusMeta: (sessionId: string) => {
    readonly epoch: string;
    readonly prunedThroughSeq: number;
  };
  readonly replaySessionEvents: (
    sessionId: string,
    afterSeq: number,
    limit: number,
  ) => { readonly events: readonly SessionEvent[] };
  readonly emitDurableEvent: (event: DurableSessionEvent["data"], sessionId: string) => unknown;
  readonly listPendingApprovals: (nowMs: number) => ApprovalRecord[];
  readonly getApproval: (approvalId: string) => ApprovalRecord | null;
  readonly listOpenQuestions: (sessionId: string, nowMs: number) => QuestionRecord[];
  readonly expireQuestions: (nowMs: number) => unknown;
  readonly getActiveWaitEntries: () => ReadonlyArray<{
    sessionId: string;
    runId?: string;
    wait: RunWaitState;
  }>;
  readonly buildSessionOptions: (sessionId?: string) => SessionOption[];
  readonly loadPersistedReadSeq: (sessionId: string, epoch: string) => number;
  readonly deletePersistedReadSeq: (sessionId: string) => void;
  readonly previewText: (parts: readonly MessagePart[]) => string;
  readonly dispatchApprovalPush: (request: ApprovalRequest) => void;
  readonly dispatchQuestionPush: (request: QuestionRequest) => void;
  readonly dispatchAttentionSupersedePush?: (input: {
    readonly sessionId: string;
    readonly kind: "approval" | "question";
    readonly targetId: string;
    readonly tag: string;
    readonly status: "withdrawn" | "expired" | "resolved";
  }) => void;
  readonly dispatchMessagePush: (
    sessionId: string,
    messageId: string,
    origin: "proactive" | "schedule",
    parts: readonly MessagePart[],
    opts?: { urgency?: "low" | "normal" | "high"; tag?: string },
  ) => void;
  readonly submitQueuedFollowUp: (sessionId: string, next: QueuedFollowUp) => Promise<void>;
  readonly onMessageSourceCheck?: (
    sessionId: string,
    messageId: string,
    source: string | undefined,
    runId: string | undefined,
  ) => void;
  readonly onDurableEventAppended?: (
    sessionId: string,
    envelope: KnownDurableEventEnvelope,
  ) => void;
  readonly now: () => number;
}

export class UnharnessStreamBridge {
  readonly sessionRuntimes = new Map<string, UspSessionRuntime>();
  readonly knownApprovalIds = new Set<string>();
  readonly knownQuestionIds = new Set<string>();
  readonly locallyResolvedApprovals = new Set<string>();
  readonly emittedUspRequestIds = new Set<string>();
  readonly assistantMessageMeta = new Map<string, AssistantMessageMeta>();

  private readonly deps: UnharnessStreamDeps;

  constructor(deps: UnharnessStreamDeps) {
    this.deps = deps;
  }

  ensureSessionRuntime(
    record: AgentSessionRecord,
    opts: { hydrate?: boolean } = {},
  ): UspSessionRuntime {
    const existing = this.sessionRuntimes.get(record.id);
    if (existing) return existing;

    const busMeta = this.deps.getSessionBusMeta(record.id);
    const title =
      record.isDefault && record.titleSource === "default" ? this.deps.displayName : record.title;
    const log = this.deps.sessionHub.createSession({
      id: record.id,
      title,
      customTitle: record.titleSource === "user",
      default: record.isDefault,
      durable: record.isDefault,
      archived: record.archived,
      ...(record.archived && record.archivedAt !== null
        ? { archivedAt: new Date(record.archivedAt).toISOString() }
        : {}),
      sessionOptions: this.deps.buildSessionOptions(record.id),
      epoch: busMeta.epoch,
      ...(busMeta.prunedThroughSeq > 0 ? { initialLastSeq: busMeta.prunedThroughSeq } : {}),
    });

    const runtime: UspSessionRuntime = {
      log,
      queuedMessages: [],
      pendingRunStarts: new Set(),
    };
    this.sessionRuntimes.set(record.id, runtime);

    if (opts.hydrate) {
      const replayed = this.deps.replaySessionEvents(record.id, 0, 2_000);
      for (const event of replayed.events) {
        this.handleBusEvent(event);
      }
      const persistedReadSeq = this.deps.loadPersistedReadSeq(record.id, log.getEpoch());
      if (persistedReadSeq > 0) {
        log.advanceReadCursor(persistedReadSeq);
      }
    }
    return runtime;
  }

  getSessionRuntime(sessionId: string): UspSessionRuntime | null {
    const existing = this.sessionRuntimes.get(sessionId);
    if (existing) return existing;
    const rec = this.deps.getSession(sessionId);
    if (!rec) return null;
    return this.ensureSessionRuntime(rec);
  }

  cleanupDeletedSessionRuntime(sessionId: string): void {
    this.deps.deletePersistedReadSeq(sessionId);
    const runtime = this.sessionRuntimes.get(sessionId);
    if (runtime) {
      runtime.queuedMessages.length = 0;
      runtime.pendingRunStarts.clear();
      this.sessionRuntimes.delete(sessionId);
    }
    if (this.deps.sessionHub.getSession(sessionId)) {
      this.deps.sessionHub.deleteSession(sessionId);
    }
  }

  trackAssistantMessage(
    messageId: string,
    origin: string,
    source: string | undefined,
    parts: readonly MessagePart[],
  ): void {
    const excerpt = this.deps.previewText(parts).slice(0, 240);
    this.assistantMessageMeta.set(messageId, {
      origin,
      ...(source ? { source } : {}),
      excerpt,
    });
    if (this.assistantMessageMeta.size > MAX_TRACKED_MESSAGE_META) {
      const oldest = this.assistantMessageMeta.keys().next().value;
      if (oldest !== undefined) {
        this.assistantMessageMeta.delete(oldest);
      }
    }
  }

  hydrateFromBusAndPolicy(): void {
    const allSessions = this.deps.listSessions({ includeArchived: true });
    for (const rec of allSessions) {
      this.ensureSessionRuntime(rec, { hydrate: true });
    }
    this.syncPendingApprovals();
    this.syncOpenQuestions();
    for (const entry of this.deps.getActiveWaitEntries()) {
      if (!entry.runId) continue;
      const runtime = this.getSessionRuntime(entry.sessionId);
      if (runtime && !runtime.log.isArchived()) {
        runtime.log.setRunWait(entry.runId, runWaitStateToUsp(entry.wait));
      }
    }
  }

  syncPendingApprovals(): void {
    const pending = this.deps.listPendingApprovals(this.deps.now());
    for (const record of pending) {
      if (this.knownApprovalIds.has(record.id)) continue;
      const runtime = this.getSessionRuntime(record.sessionId || DEFAULT_SESSION_ID);
      if (!runtime || runtime.log.isArchived()) continue;
      this.knownApprovalIds.add(record.id);
      const req = approvalRecordToUspRequest(record);
      runtime.log.appendDurable("approval.requested", req, {
        ts: new Date(record.createdAt).toISOString(),
      });
      this.deps.dispatchApprovalPush(req);
    }
  }

  syncOpenQuestions(): void {
    const nowMs = this.deps.now();
    for (const [sessionId, runtime] of this.sessionRuntimes) {
      if (runtime.log.isArchived()) continue;
      const open = this.deps.listOpenQuestions(sessionId, nowMs);
      for (const record of open) {
        if (this.knownQuestionIds.has(record.id)) continue;
        this.knownQuestionIds.add(record.id);
        const req = questionRecordToUspRequest(record);
        runtime.log.appendDurable("question.requested", req, {
          ts: new Date(record.createdAt).toISOString(),
        });
        this.deps.dispatchQuestionPush(req);
      }
    }
  }

  syncExpiredQuestions(): void {
    this.deps.expireQuestions(this.deps.now());
  }

  syncExpiredApprovals(): void {
    const nowMs = this.deps.now();
    for (const runtime of this.sessionRuntimes.values()) {
      for (const pending of runtime.log.getPendingApprovals()) {
        const expiresAtMs = Date.parse(pending.expires_at);
        if (Number.isFinite(expiresAtMs) && nowMs >= expiresAtMs) {
          runtime.log.appendDurable("approval.resolved", {
            session_id: pending.session_id,
            approval_id: pending.approval_id,
            status: "expired",
            resolved_at: new Date(nowMs).toISOString(),
          });
        }
      }
    }
  }

  isSessionBusy(runtime: UspSessionRuntime): boolean {
    return runtime.pendingRunStarts.size > 0 || runtime.log.getActiveRuns().length > 0;
  }

  handleBusEvent(event: SessionEvent): void {
    const runtime = this.getSessionRuntime(event.sessionId);
    if (!runtime) return;
    const sessionLog = runtime.log;

    if (event.kind === "live") {
      switch (event.data.type) {
        case "text.delta":
          sessionLog.emitTextDelta({
            run_id: event.data.runId,
            message_id: event.data.messageId,
            delta: event.data.delta,
          });
          break;
        case "thinking.delta":
          sessionLog.emitThinkingDelta({
            run_id: event.data.runId,
            message_id: event.data.messageId,
            delta: event.data.delta,
          });
          break;
        case "tool.progress":
          sessionLog.emitToolProgress({
            tool_call_id: event.data.toolCallId,
            text: event.data.text,
            ...(event.data.runId ? { run_id: event.data.runId } : {}),
          });
          break;
        case "run.wait.updated":
          sessionLog.setRunWait(
            event.data.runId,
            event.data.wait ? runWaitStateToUsp(event.data.wait) : null,
          );
          break;
        case "session.options.updated":
          sessionLog.setSessionOptions(this.deps.buildSessionOptions(event.sessionId), {
            ...(event.data.changedBy ? { changed_by: event.data.changedBy } : {}),
            ...(event.data.reason ? { reason: event.data.reason } : {}),
          });
          break;
      }
      return;
    }

    const ts = new Date(event.ts).toISOString();
    const durableOpts = event.seq > sessionLog.getLastSeq() ? { ts, seq: event.seq } : { ts };
    let appendedForLive: KnownDurableEventEnvelope | null = null;
    switch (event.data.type) {
      case "run.started": {
        runtime.pendingRunStarts.clear();
        appendedForLive = sessionLog.appendDurable(
          "run.started",
          {
            run_id: event.data.runId,
            trigger: event.data.trigger,
            ...(event.data.model ? { model: event.data.model } : {}),
          },
          durableOpts,
        ) as KnownDurableEventEnvelope;
        break;
      }
      case "run.finished": {
        runtime.pendingRunStarts.clear();
        const uspStatus = event.data.status === "budget_exceeded" ? "failed" : event.data.status;
        const uspError =
          event.data.error ??
          (event.data.status === "budget_exceeded" ? "budget_exceeded" : undefined);
        appendedForLive = sessionLog.appendDurable(
          "run.finished",
          {
            run_id: event.data.runId,
            status: uspStatus,
            ...(event.data.usage ? { usage: event.data.usage } : {}),
            ...(uspError ? { error: uspError } : {}),
          },
          durableOpts,
        ) as KnownDurableEventEnvelope;
        if (event.data.status !== "stopped") {
          this.drainNextQueuedMessage(event.sessionId, runtime);
        }
        break;
      }
      case "message.created": {
        if (
          event.data.role === "user" &&
          event.data.requestId &&
          this.emittedUspRequestIds.has(event.data.requestId)
        ) {
          this.emittedUspRequestIds.delete(event.data.requestId);
          break;
        }
        this.deps.onMessageSourceCheck?.(
          event.sessionId,
          event.data.messageId,
          event.data.source,
          event.data.runId,
        );
        const parts: MessagePart[] = event.data.parts.map((part) =>
          part.type === "artifact"
            ? { type: "artifact", artifact_id: part.artifactId }
            : { type: part.type, text: part.text },
        );
        appendedForLive = sessionLog.appendDurable(
          "message.created",
          {
            message_id: event.data.messageId,
            role: event.data.role,
            origin: event.data.origin,
            ...(event.data.channel ? { channel: event.data.channel } : {}),
            ...(event.data.idempotencyKey ? { idempotency_key: event.data.idempotencyKey } : {}),
            ...(event.data.disposition ? { disposition: event.data.disposition } : {}),
            ...(event.data.replyTo ? { reply_to: event.data.replyTo } : {}),
            ...(event.data.optionIds?.length ? { option_ids: event.data.optionIds } : {}),
            ...(event.data.answers ? { answers: event.data.answers } : {}),
            parts,
          },
          durableOpts,
        ) as KnownDurableEventEnvelope;
        if (event.data.role === "assistant") {
          this.trackAssistantMessage(
            event.data.messageId,
            event.data.origin,
            event.data.source,
            parts,
          );
        }
        if (
          (event.data.role === "assistant" || event.data.role === "system") &&
          (event.data.origin === "proactive" || event.data.origin === "schedule")
        ) {
          this.deps.dispatchMessagePush(
            event.sessionId,
            event.data.messageId,
            event.data.origin,
            parts,
            {
              urgency: event.data.pushUrgency,
              tag: event.data.notificationTag,
            },
          );
        }
        break;
      }
      case "message.updated": {
        sessionLog.appendDurable(
          "message.updated",
          {
            message_id: event.data.messageId,
            status: event.data.status,
          },
          durableOpts,
        );
        break;
      }
      case "message.feedback": {
        sessionLog.appendDurable(
          "message.feedback",
          {
            message_id: event.data.messageId,
            rating: event.data.rating,
            ...(event.data.note ? { note: event.data.note } : {}),
            ...(event.data.updatedBy ? { updated_by: event.data.updatedBy } : {}),
          },
          durableOpts,
        );
        break;
      }
      case "message.resolution": {
        sessionLog.appendDurable(
          "message.resolution",
          {
            message_id: event.data.messageId,
            state: event.data.state,
            ...(event.data.snoozeUntil ? { snooze_until: event.data.snoozeUntil } : {}),
            ...(event.data.updatedBy ? { updated_by: event.data.updatedBy } : {}),
          },
          durableOpts,
        );
        break;
      }
      case "message.deleted": {
        sessionLog.appendDurable(
          "message.deleted",
          {
            message_id: event.data.messageId,
          },
          durableOpts,
        );
        break;
      }
      case "tool.started": {
        appendedForLive = sessionLog.appendDurable(
          "tool.started",
          {
            tool_call_id: event.data.toolCallId,
            name: event.data.name,
            label: event.data.label,
            args_preview: event.data.argsPreview,
            ...(event.data.runId ? { run_id: event.data.runId } : {}),
            ...(event.data.approvalId ? { approval_id: event.data.approvalId } : {}),
            ...(event.data.subagentId ? { subagent_id: event.data.subagentId } : {}),
          },
          durableOpts,
        ) as KnownDurableEventEnvelope;
        break;
      }
      case "tool.completed": {
        appendedForLive = sessionLog.appendDurable(
          "tool.completed",
          {
            tool_call_id: event.data.toolCallId,
            status: event.data.status,
            summary: event.data.summary,
            ...(event.data.runId ? { run_id: event.data.runId } : {}),
            ...(event.data.approvalId ? { approval_id: event.data.approvalId } : {}),
            ...(event.data.subagentId ? { subagent_id: event.data.subagentId } : {}),
            ...(event.data.artifactId ? { artifact_id: event.data.artifactId } : {}),
          },
          durableOpts,
        ) as KnownDurableEventEnvelope;
        break;
      }
      case "subagent.started": {
        appendedForLive = sessionLog.appendDurable(
          "subagent.started",
          {
            run_id: event.data.runId ?? "background",
            subagent_id: event.data.subagentId,
            label: event.data.label,
            tier: event.data.tier,
            ...(event.data.model ? { model: event.data.model } : {}),
          },
          durableOpts,
        ) as KnownDurableEventEnvelope;
        break;
      }
      case "subagent.completed": {
        appendedForLive = sessionLog.appendDurable(
          "subagent.completed",
          {
            run_id: event.data.runId ?? "background",
            subagent_id: event.data.subagentId,
            status: event.data.status,
            summary: event.data.summary,
            ...(event.data.artifactId ? { artifact_id: event.data.artifactId } : {}),
          },
          durableOpts,
        ) as KnownDurableEventEnvelope;
        break;
      }
      case "artifact.created": {
        appendedForLive = sessionLog.appendDurable(
          "artifact.created",
          {
            artifact_id: event.data.artifactId,
            ...(event.data.messageId ? { message_id: event.data.messageId } : {}),
            ...(event.data.runId ? { run_id: event.data.runId } : {}),
            kind: event.data.kind,
            title: event.data.title,
            mime_type: event.data.mimeType,
            byte_size: event.data.byteSize,
            ...(event.data.inlinePreview !== undefined
              ? { inline_preview: event.data.inlinePreview }
              : {}),
            ...(event.data.draft ? { draft: event.data.draft } : {}),
          },
          durableOpts,
        ) as KnownDurableEventEnvelope;
        break;
      }
      case "approval.requested": {
        if (this.knownApprovalIds.has(event.data.approvalId)) break;
        this.knownApprovalIds.add(event.data.approvalId);
        const policyRecord = this.deps.getApproval(event.data.approvalId);
        const request: ApprovalRequest = policyRecord
          ? approvalRecordToUspRequest(policyRecord, event.data.runId, event.data.provenance)
          : {
              session_id: event.data.sessionId,
              approval_id: event.data.approvalId,
              tool_name: event.data.toolName,
              args: parseArgsObject(event.data.argsJson),
              action_hash: event.data.actionHash,
              title: event.data.title,
              risk: event.data.provenance?.integrity === "untrusted" ? "high" : event.data.risk,
              ...(event.data.hostBadge ? { host_badge: event.data.hostBadge } : {}),
              warnings: [...(event.data.warnings ?? [])],
              ...(event.data.provenance
                ? { provenance: toUspProvenance(event.data.provenance) }
                : {}),
              expires_at: new Date(event.data.expiresAt).toISOString(),
              options: APPROVAL_OPTIONS.map((opt) => ({ ...opt })),
              ...(event.data.runId ? { run_id: event.data.runId } : {}),
            };
        appendedForLive = sessionLog.appendDurable(
          "approval.requested",
          request,
          durableOpts,
        ) as KnownDurableEventEnvelope;
        this.deps.dispatchApprovalPush(request);
        break;
      }
      case "approval.resolved": {
        if (this.locallyResolvedApprovals.has(event.data.approvalId)) {
          this.locallyResolvedApprovals.delete(event.data.approvalId);
          break;
        }
        const status =
          event.data.decision === "expired"
            ? "expired"
            : event.data.decision === "withdrawn"
              ? "withdrawn"
              : "resolved";
        appendedForLive = sessionLog.appendDurable(
          "approval.resolved",
          {
            session_id: event.data.sessionId,
            approval_id: event.data.approvalId,
            status,
            ...(status === "resolved"
              ? { option_id: event.data.decision === "approved" ? "approve" : "deny" }
              : {}),
            resolved_at: new Date(event.data.resolvedAt).toISOString(),
          },
          durableOpts,
        ) as KnownDurableEventEnvelope;
        if (status === "withdrawn") {
          this.deps.dispatchAttentionSupersedePush?.({
            sessionId: event.data.sessionId,
            kind: "approval",
            targetId: event.data.approvalId,
            tag: `approval:${event.data.approvalId}`,
            status: "withdrawn",
          });
        }
        break;
      }
      case "question.requested": {
        if (this.knownQuestionIds.has(event.data.questionId)) break;
        this.knownQuestionIds.add(event.data.questionId);
        const request = questionRecordToUspRequest({
          sessionId: event.data.sessionId,
          id: event.data.questionId,
          prompt: event.data.prompt,
          options: event.data.options,
          multiSelect: event.data.multiSelect === true,
          allowText: event.data.allowText,
          items: event.data.items ?? null,
          expiresAt: event.data.expiresAt,
          runId: event.data.runId,
        });
        appendedForLive = sessionLog.appendDurable(
          "question.requested",
          request,
          durableOpts,
        ) as KnownDurableEventEnvelope;
        this.deps.dispatchQuestionPush(request);
        break;
      }
      case "question.resolved": {
        sessionLog.appendDurable(
          "question.resolved",
          {
            session_id: event.data.sessionId,
            question_id: event.data.questionId,
            status: event.data.status,
            ...(event.data.answerMessageId
              ? { answer_message_id: event.data.answerMessageId }
              : {}),
            ...(event.data.resolvedBy ? { resolved_by: event.data.resolvedBy } : {}),
          },
          durableOpts,
        );
        if (event.data.status === "withdrawn") {
          this.deps.dispatchAttentionSupersedePush?.({
            sessionId: event.data.sessionId,
            kind: "question",
            targetId: event.data.questionId,
            tag: `question:${event.data.questionId}`,
            status: "withdrawn",
          });
        }
        break;
      }
      case "marker.created": {
        sessionLog.appendDurable(
          "marker.created",
          {
            marker_id: event.data.markerId,
            kind: event.data.kind,
            ...(event.data.label ? { label: event.data.label } : {}),
          },
          durableOpts,
        );
        break;
      }
    }

    if (appendedForLive !== null) {
      this.deps.onDurableEventAppended?.(event.sessionId, appendedForLive);
    }
  }

  /**
   * For a turn that will not run: move on to what queued behind it. Does nothing if a run, stop,
   * or archive cleared the start since, and drains nothing while another start is pending.
   */
  releaseRunStart(sessionId: string, runtime: UspSessionRuntime, requestId: string): void {
    if (!runtime.pendingRunStarts.delete(requestId)) return;
    this.drainNextQueuedMessage(sessionId, runtime);
  }

  drainNextQueuedMessage(sessionId: string, runtime: UspSessionRuntime): void {
    if (runtime.log.isArchived() || this.isSessionBusy(runtime)) return;
    const next = runtime.queuedMessages.shift();
    if (!next) return;

    runtime.pendingRunStarts.add(next.requestId);
    this.deps.emitDurableEvent(
      {
        type: "message.updated",
        messageId: next.messageId,
        status: "started",
      },
      sessionId,
    );

    void this.deps.submitQueuedFollowUp(sessionId, next).catch(() => {
      this.releaseRunStart(sessionId, runtime, next.requestId);
    });
  }
}
