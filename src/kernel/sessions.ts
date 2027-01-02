import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  clampThinkingLevel,
  getSupportedThinkingLevels,
  type Models,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import {
  AssistantEntry,
  CompactionEntry,
  type Conversation,
  type ConversationId,
  type defineExtension,
  type EntryId,
  type Harness,
  InboxDoc,
  LiveDoc,
  type ModelRef,
  type ToolRegistration,
  type UserInput,
} from "@earendil-works/pi-durable";
import { HANDOFF_ARTIFACT_MIME_TYPE } from "@unharness/protocol";
import type { ArtifactRecord, ArtifactStore } from "../artifacts/store.ts";
import { extractTranscriptAnchors } from "../compaction.ts";
import {
  type ContextStats,
  estimateContextStats,
  extractAssistantText,
  IDLE_ROLLOVER_HANDOFF,
  type NormalizedClientContext,
  parseClientContext,
} from "../context.ts";
import type { SessionEventBus } from "../events/bus.ts";
import { attachPiEventBridge, type PiEventBridge } from "../events/pi-bridge.ts";
import {
  type ActiveSubagentSummary,
  DEFAULT_SESSION_ID,
  type MessagePart,
} from "../events/types.ts";
import {
  buildHandoffFromContext,
  filterEntriesForHandoff,
  formatHandoffSeed,
  type HandoffArtifact,
  HandoffArtifactSchema,
  type HandoffDraftInput,
  redactHandoffArtifact,
} from "../handoff.ts";
import { formatModelRef, modelRefsEqual, resolveSelectableModels } from "../models.ts";
import type { ApprovalRecord, InboundEventSource, PolicyGate } from "../policy/gate.ts";
import { describeUnanswered, noReplyNotice } from "../provider-error.ts";
import type { ProviderHealth } from "../provider-health.ts";
import type { ProviderWaitController } from "../provider-wait.ts";
import type { QuestionStore } from "../questions/store.ts";
import {
  type AgentSessionRecord,
  deriveAutoTitle,
  generateSessionTitle,
  type SessionRegistry,
} from "../sessions.ts";
import type { TelemetryHookCoordinator } from "../telemetry/hooks.ts";
import {
  isBudgetExceededMessage,
  type SpendGuard,
  stripBudgetExceededPrefix,
} from "../telemetry/spend-guard.ts";
import type { SqliteTelemetryContext } from "../telemetry/sqlite-adapter.ts";
import type { RunUsagePayload } from "../telemetry/usp-traces.ts";
import { extractSourceHostsFromTurn, type TurnEnvelopeStore } from "./prefix.ts";

export interface ReplyResult {
  entryId: number;
  /** Absent when there is no answer entry and `text` is a notice. */
  answerId?: number;
  /** The failed run a notice is about, so it is shown once however many messages were waiting. */
  failureId?: number;
  text: string | null;
  status?: "completed" | "budget_exceeded" | "failed";
  /** Ephemeral conversation ID when the turn executed outside a persistent session (e.g. inbox digests). */
  conversationId?: ConversationId;
}

export interface SubmitOptions {
  /** Target session ID (defaults to `main`). */
  sessionId?: string;
  /** Apply idle rollover check and local time-gap header for interactive chat turns. */
  conversational?: boolean;
  /** Override wall-clock timestamp (ms) for this user message. */
  receivedAt?: number;
  /** External source host/tenant that triggered this turn (watch delta or inbox event). */
  sourceHost?: string;
  /** Hub-authenticated inbound event source (overrides payload inspection for information-flow labels). */
  inboundSource?: InboundEventSource;
  /** Advisory per-turn client context (device, input, timezone); never stored as memory or shown as a user bubble. */
  clientContext?: NormalizedClientContext;
  /** Optional volatile inbox hint carried only in the latest user turn envelope. */
  inboxHint?: string;
  /** Optional volatile presence hint carried only in the latest user turn envelope. */
  presenceHint?: string;
  /** Invoked after any idle context rollover and immediately before submitting the input to Pi Durable. */
  beforeSubmit?: () => void;
}

export interface CreateAgentSessionInput {
  id?: string;
  title?: string;
  kind?: "user" | "schedule";
  scheduleId?: string;
  model?: ModelRef;
  thinkingLevel?: ModelThinkingLevel;
  /** When true, clamp an unsupported requested thinking level to the model's nearest valid level instead of throwing. */
  clampThinking?: boolean;
  handoff?: HandoffArtifact;
}

export interface CreateHandoffInput {
  sessionId?: string;
  instructions?: string;
  draft?: HandoffDraftInput;
  messageId?: string;
  runId?: string;
  toolCallId?: string;
}

export interface CreateHandoffResult {
  readonly artifact: ArtifactRecord;
  readonly handoff: HandoffArtifact;
}

export interface SetThinkingLevelMeta {
  changedBy?: "user" | "backend";
  reason?: string;
}

export interface SetSessionModelResult {
  readonly model: ModelRef;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly thinkingClamped: boolean;
}

export type SessionChangeEvent =
  | { readonly type: "created" | "updated"; readonly session: AgentSessionRecord }
  | { readonly type: "deleted"; readonly sessionId: string };

export type SessionChangeListener = (event: SessionChangeEvent) => void;

export interface ArchiveSessionResult {
  readonly session: AgentSessionRecord;
  readonly withdrawnApprovals: readonly ApprovalRecord[];
}

export interface CompactResult {
  compacted: boolean;
  beforeTokens: number;
  afterTokens: number;
}

export function extractPlainTextFromUserInput(content: UserInput): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

export interface KernelSessionManagerDeps {
  readonly harness: Harness;
  readonly root: Conversation;
  readonly models: Models;
  readonly rawModels: Models;
  readonly model: ModelRef;
  readonly selectableModels?: readonly ModelRef[];
  readonly defaultThinkingLevel: ModelThinkingLevel;
  readonly compactionModel: ModelRef;
  readonly defaultTitle: string;
  readonly sourceBackendId: string;
  readonly contextConfig: {
    readonly max_tokens: number;
    readonly keep_recent_tokens: number;
    readonly idle_rollover_minutes: number;
  };
  readonly allExtensions: readonly ReturnType<typeof defineExtension>[];
  readonly rootTools: readonly ToolRegistration[];
  readonly sessions: SessionRegistry;
  readonly events: SessionEventBus;
  readonly artifacts: ArtifactStore;
  readonly policy: PolicyGate;
  readonly questions: QuestionStore;
  readonly telemetry: SqliteTelemetryContext;
  readonly spendGuard: SpendGuard;
  readonly telemetryHooks: TelemetryHookCoordinator;
  readonly waitController: ProviderWaitController;
  readonly providerHealth: ProviderHealth;
  readonly envelopeStore: TurnEnvelopeStore;
  readonly restrictedHosts: ReadonlySet<string>;
  readonly restrictedMcpServers: ReadonlySet<string>;
  readonly restrictedReadRoots: readonly string[];
  readonly sessionConversations: Map<string, Conversation>;
  readonly conversationToSession: Map<ConversationId, string>;
  readonly sessionBridges: Map<string, PiEventBridge>;
  readonly activeSubagentsBySession: Map<string, Map<string, ActiveSubagentSummary>>;
  readonly activeScheduleRunIds: Map<string, string>;
  readonly scheduleConversationRunIds: Map<ConversationId, string>;
  readonly childConversationArtifactIds: Map<ConversationId, string[]>;
  readonly shouldRunLlmAutoTitle: boolean;
  readonly autoTitleAbort: AbortController;
  readonly isClosing: () => boolean;
  readonly withdrawOpenQuestions: (sessionId?: string) => void;
  readonly computeRunUsageForRun: (
    sessionId: string,
    runId: string,
    fallback?: {
      fallbackModelId?: string;
      fallbackThinkingLevel?: string;
      fallbackStartedAt?: number;
    },
  ) => RunUsagePayload;
  readonly validateUserInput?: (content: UserInput) => void;
  readonly now: () => number;
}

export interface KernelSessionManager {
  attachSessionBridge(sessionId: string, conversationId: ConversationId): Promise<PiEventBridge>;
  getSessionConversation(sessionId?: string): Conversation;
  getSelectableModels(): readonly ModelRef[];
  resolveSessionModel(record: AgentSessionRecord | null): ModelRef;
  getModel(sessionId?: string): ModelRef;
  setModel(
    model: ModelRef,
    sessionId?: string,
    meta?: SetThinkingLevelMeta,
  ): Promise<SetSessionModelResult>;
  getSupportedThinkingLevelsForModel(model: ModelRef): readonly ModelThinkingLevel[];
  getSupportedThinkingLevels(sessionId?: string): readonly ModelThinkingLevel[];
  resolveSessionThinkingLevel(
    record: AgentSessionRecord | null,
    modelOverride?: ModelRef,
  ): ModelThinkingLevel;
  getThinkingLevel(sessionId?: string): ModelThinkingLevel;
  setThinkingLevel(
    level: ModelThinkingLevel,
    sessionId?: string,
    meta?: SetThinkingLevelMeta,
  ): Promise<void>;
  createSession(input?: CreateAgentSessionInput): Promise<AgentSessionRecord>;
  ensureScheduleSession(scheduleId: string, label: string): Promise<AgentSessionRecord>;
  renameSession(sessionId: string, title: string): AgentSessionRecord;
  resetSessionTitle(sessionId: string): AgentSessionRecord;
  archiveSession(sessionId: string): Promise<ArchiveSessionResult>;
  restoreSession(sessionId: string): AgentSessionRecord;
  deleteSession(sessionId: string): Promise<void>;
  onSessionChange(listener: SessionChangeListener): () => void;
  onSessionCompacted(conversationId: ConversationId, summary: string): void;
  stopSession(background?: boolean, sessionId?: string): Promise<void>;
  contextStats(sessionId?: string): Promise<ContextStats>;
  resetContext(handoff?: string, sessionId?: string): Promise<void>;
  compactContext(instructions?: string, sessionId?: string): Promise<CompactResult>;
  createHandoff(input?: CreateHandoffInput): Promise<CreateHandoffResult>;
  submit(
    requestId: string,
    content: UserInput,
    whenBusy?: "followUp" | "steer",
    submitOptions?: SubmitOptions,
  ): ReturnType<Conversation["submit"]>;
  /**
   * `null` means there is no answer. With `explainFailure`, a failed model call instead returns
   * the notice to show whoever is waiting, as `status: "failed"`.
   */
  waitForReply(
    submission: Awaited<ReturnType<Conversation["submit"]>>,
    options?: { readonly explainFailure?: boolean },
  ): Promise<ReplyResult | null>;
  ask(
    requestId: string,
    content: UserInput,
    whenBusy?: "followUp" | "steer",
    submitOptions?: SubmitOptions,
  ): Promise<string | null>;
  recordProactiveAlert(input: {
    messageId: string;
    source: string;
    title: string;
    body: string;
    timestamp?: number;
  }): Promise<void>;
}

export function createKernelSessionManager(deps: KernelSessionManagerDeps): KernelSessionManager {
  const submissionToSession = new Map<number, string>();
  const ephemeralDigestSubmissions = new Map<
    number,
    { readonly conv: Conversation; readonly requestId: string }
  >();
  const sessionChangeListeners = new Set<SessionChangeListener>();
  const TITLE_EVOLVE_TURN_THRESHOLD = 3;
  const MAX_STORED_TITLE_EXCERPTS = 4;
  const sessionTitleExcerpts = new Map<string, string[]>();
  const titleRefinementInFlight = new Set<string>();

  const emitSessionChange = (event: SessionChangeEvent): void => {
    for (const listener of sessionChangeListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  const resolvedSelectableModels: readonly ModelRef[] = resolveSelectableModels(
    deps.model,
    deps.selectableModels ?? [],
  ).filter((ref) => Boolean(deps.models.getModel(ref.provider, ref.modelId)));

  function getSelectableModels(): readonly ModelRef[] {
    return resolvedSelectableModels.map((ref) => ({ ...ref }));
  }

  function isSelectableModel(ref: ModelRef): boolean {
    return resolvedSelectableModels.some((candidate) => modelRefsEqual(candidate, ref));
  }

  function resolveSessionModel(record: AgentSessionRecord | null): ModelRef {
    if (record?.model && isSelectableModel(record.model)) {
      return { ...record.model };
    }
    return { ...deps.model };
  }

  function getModel(sessionId = DEFAULT_SESSION_ID): ModelRef {
    return resolveSessionModel(deps.sessions.get(sessionId));
  }

  function getSupportedThinkingLevelsForModel(modelRef: ModelRef): readonly ModelThinkingLevel[] {
    const selected = deps.models.getModel(modelRef.provider, modelRef.modelId);
    return selected ? getSupportedThinkingLevels(selected) : ["off"];
  }

  function getSupportedModelThinkingLevels(sessionId?: string): readonly ModelThinkingLevel[] {
    const activeModel = sessionId ? getModel(sessionId) : getModel(DEFAULT_SESSION_ID);
    return getSupportedThinkingLevelsForModel(activeModel);
  }

  function resolveThinkingForModel(
    modelRef: ModelRef,
    requested: ModelThinkingLevel,
  ): ModelThinkingLevel {
    const selected = deps.models.getModel(modelRef.provider, modelRef.modelId);
    if (!selected) return deps.defaultThinkingLevel;
    const supported = getSupportedThinkingLevels(selected);
    if (supported.includes(requested)) {
      return requested;
    }
    const clamped = clampThinkingLevel(selected, requested);
    if (supported.includes(clamped)) {
      return clamped;
    }
    return supported[0] ?? deps.defaultThinkingLevel;
  }

  function resolveSessionThinkingLevel(
    record: AgentSessionRecord | null,
    modelOverride?: ModelRef,
  ): ModelThinkingLevel {
    const effectiveModel = modelOverride ?? resolveSessionModel(record);
    const target = record?.thinkingLevel ?? deps.defaultThinkingLevel;
    return resolveThinkingForModel(effectiveModel, target);
  }

  function getThinkingLevel(sessionId = DEFAULT_SESSION_ID): ModelThinkingLevel {
    return resolveSessionThinkingLevel(deps.sessions.get(sessionId));
  }

  async function attachSessionBridge(
    sessionId: string,
    conversationId: ConversationId,
  ): Promise<PiEventBridge> {
    const existing = deps.sessionBridges.get(sessionId);
    if (existing) return existing;
    const bridge = await attachPiEventBridge({
      harness: deps.harness,
      conversationId,
      bus: deps.events,
      artifacts: deps.artifacts,
      getModelRef: () => deps.providerHealth.answeringModel(getModel(sessionId)),
      getActiveWaitForRun: (runId) => deps.waitController.getActiveWaitForRun(runId),
      onRunStart: (runId) => {
        deps.telemetryHooks.bindRunId(conversationId, runId);
      },
      resolveRunUsage: ({ sessionId: sid, runId, startedAt, status, error }) => {
        deps.telemetryHooks.bindRunId(conversationId, runId);
        deps.telemetryHooks.closeActiveRun(conversationId, error, {
          canceled: status === "stopped",
        });
        return deps.computeRunUsageForRun(sid, runId, {
          fallbackModelId: deps.providerHealth.answeringModel(getModel(sid)).modelId,
          fallbackThinkingLevel: getThinkingLevel(sid),
          fallbackStartedAt: startedAt,
        });
      },
      sessionId,
      now: deps.now,
      wakeQueue: () => wakeQueue(sessionId, conversationId),
    });
    deps.sessionBridges.set(sessionId, bridge);
    return bridge;
  }

  /**
   * A failed run leaves input queued behind it unplaced, so its caller would wait forever. Any
   * submission to the idle conversation places the queue; this one adds nothing to the context.
   */
  async function wakeQueue(sessionId: string, conversationId: ConversationId): Promise<void> {
    if (deps.isClosing()) return;
    const conv =
      deps.sessionConversations.get(sessionId) ??
      (sessionId === DEFAULT_SESSION_ID ? deps.root : undefined);
    const inbox = await deps.harness.snapshot(InboxDoc, conversationId, context);
    const live = await deps.harness.snapshot(LiveDoc, conversationId, context);
    if (!conv || !inbox?.items.length || live?.run) return;
    await conv.submit(
      {
        type: "write",
        requestId: `queue-wake:${randomUUID()}`,
        entry: { kind: "agent.queue_wake" },
      },
      context,
    );
  }

  function getSessionConversation(sessionId = DEFAULT_SESSION_ID): Conversation {
    const conv = deps.sessionConversations.get(sessionId);
    if (!conv) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    return conv;
  }

  function recordSessionTitleExcerpt(sessionId: string, plainText: string): string[] {
    const cleaned = plainText.trim();
    const existing = sessionTitleExcerpts.get(sessionId) ?? [];
    if (cleaned.length > 0 && !cleaned.startsWith("/")) {
      existing.push(cleaned);
      if (existing.length > MAX_STORED_TITLE_EXCERPTS) {
        existing.splice(0, existing.length - MAX_STORED_TITLE_EXCERPTS);
      }
      sessionTitleExcerpts.set(sessionId, existing);
    }
    return existing;
  }

  function collectSessionUserExcerpts(sessionId: string): string[] {
    const cached = sessionTitleExcerpts.get(sessionId);
    if (cached && cached.length > 0) return [...cached];
    const replayed = deps.events.replay(sessionId, 0, 200);
    const excerpts: string[] = [];
    for (const envelope of replayed.events) {
      if (envelope.data.type !== "message.created" || envelope.data.role !== "user") {
        continue;
      }
      const text = envelope.data.parts
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim();
      if (text.length > 0 && !text.startsWith("/")) {
        excerpts.push(text);
      }
    }
    const bounded = excerpts.slice(-MAX_STORED_TITLE_EXCERPTS);
    if (bounded.length > 0) {
      sessionTitleExcerpts.set(sessionId, bounded);
    }
    return bounded;
  }

  function triggerAsyncTitleRefinement(
    sessionId: string,
    opts: {
      userText?: string;
      excerpts?: readonly string[];
      currentTitle?: string | null;
      previousTitle?: string | null;
      autoTitleTurns?: number;
    },
  ): void {
    if (!deps.shouldRunLlmAutoTitle || deps.isClosing()) return;
    if (titleRefinementInFlight.has(sessionId)) return;
    titleRefinementInFlight.add(sessionId);
    void generateSessionTitle({
      models: deps.rawModels,
      modelRef: deps.compactionModel,
      userText: opts.userText,
      excerpts: opts.excerpts,
      currentTitle: opts.currentTitle,
      signal: deps.autoTitleAbort.signal,
      telemetry: deps.telemetry,
      spendGuard: deps.spendGuard,
      conversationId: deps.sessionConversations.get(sessionId)?.id,
      sessionId,
      now: deps.now,
    })
      .then((llmTitle) => {
        if (!llmTitle || deps.isClosing()) return;
        const refined = deps.sessions.rename(sessionId, llmTitle, "auto", deps.now(), {
          refineAuto: true,
          autoTitleTurns: opts.autoTitleTurns,
        });
        if (refined && refined.title !== opts.previousTitle) {
          emitSessionChange({ type: "updated", session: refined });
        }
      })
      .catch(() => {
        // Best-effort LLM title refinement; keep existing title on error.
      })
      .finally(() => {
        titleRefinementInFlight.delete(sessionId);
      });
  }

  function onSessionCompacted(conversationId: ConversationId, summary: string): void {
    const sessionId = deps.conversationToSession.get(conversationId);
    if (!sessionId) return;
    const rec = deps.sessions.get(sessionId);
    if (!rec || rec.isDefault || rec.kind !== "user") return;
    triggerAsyncTitleRefinement(sessionId, {
      excerpts: [summary],
      currentTitle: rec.title,
      previousTitle: rec.title,
      autoTitleTurns: Math.max(rec.autoTitleTurns, 2),
    });
  }

  async function createSession(input: CreateAgentSessionInput = {}): Promise<AgentSessionRecord> {
    const id = input.id?.trim() || `sess_${randomUUID().slice(0, 10)}`;
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
      throw new Error("Invalid session id");
    }
    if (deps.sessions.get(id)) {
      throw new Error(`Session "${id}" already exists`);
    }
    const validatedHandoff =
      input.handoff !== undefined ? HandoffArtifactSchema.parse(input.handoff) : undefined;
    const rawTitle =
      input.title?.trim() || (validatedHandoff ? validatedHandoff.title.trim().slice(0, 200) : "");
    if (rawTitle.length > 200) {
      throw new Error("Session title must be at most 200 characters");
    }
    const title = rawTitle || "New session";
    const titleSource = rawTitle ? "user" : "default";
    const kind = input.kind ?? "user";
    if (input.model !== undefined && !isSelectableModel(input.model)) {
      throw new Error(
        `Model "${formatModelRef(input.model)}" is not configured as a selectable model (allowed: ${resolvedSelectableModels.map(formatModelRef).join(", ")}).`,
      );
    }
    const effectiveModel = input.model ? { ...input.model } : { ...deps.model };
    const supported = getSupportedThinkingLevelsForModel(effectiveModel);
    const requestedThinking = input.thinkingLevel ?? deps.defaultThinkingLevel;
    let effectiveThinking: ModelThinkingLevel;
    if (supported.includes(requestedThinking)) {
      effectiveThinking = requestedThinking;
    } else if (input.thinkingLevel === undefined || input.clampThinking) {
      effectiveThinking = resolveThinkingForModel(effectiveModel, requestedThinking);
    } else {
      throw new Error(
        `Thinking level "${input.thinkingLevel}" is not supported by ${formatModelRef(effectiveModel)} (supported: ${supported.join(", ")}).`,
      );
    }
    const persistedModel =
      input.model && !modelRefsEqual(effectiveModel, deps.model) ? effectiveModel : null;
    const persistedThinking =
      input.thinkingLevel !== undefined || effectiveThinking !== deps.defaultThinkingLevel
        ? effectiveThinking
        : null;

    const conv = await deps.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: effectiveModel,
          thinkingLevel: effectiveThinking,
          extensions: deps.allExtensions,
          tools: deps.rootTools,
        },
      },
      context,
    );
    const record = deps.sessions.create({
      id,
      conversationId: conv.id,
      title,
      titleSource,
      kind,
      scheduleId: input.scheduleId ?? null,
      model: persistedModel,
      thinkingLevel: persistedThinking,
      nowMs: deps.now(),
    });
    deps.sessionConversations.set(record.id, conv);
    deps.conversationToSession.set(conv.id, record.id);
    await attachSessionBridge(record.id, conv.id);
    if (validatedHandoff) {
      const seedText = formatHandoffSeed(validatedHandoff);
      await conv.reset(seedText, context);
      deps.events.emitDurable(
        {
          type: "marker.created",
          markerId: `mk_${randomUUID().slice(0, 8)}`,
          kind: "context_reset",
          label: `Handoff: ${validatedHandoff.title}`,
        },
        record.id,
      );
      deps.events.emitDurable(
        {
          type: "message.created",
          messageId: `msg_handoff_${randomUUID().slice(0, 8)}`,
          role: "system",
          origin: "user",
          parts: [{ type: "text", text: seedText }],
        },
        record.id,
      );
    }
    emitSessionChange({ type: "created", session: record });
    return record;
  }

  async function ensureScheduleSession(
    scheduleId: string,
    label: string,
  ): Promise<AgentSessionRecord> {
    const existing = deps.sessions.getByScheduleId(scheduleId);
    if (existing) {
      if (existing.archived) {
        const restored = deps.sessions.restore(existing.id, deps.now());
        if (restored) {
          emitSessionChange({ type: "updated", session: restored });
          return restored;
        }
      }
      return existing;
    }
    const sessionId = scheduleId.startsWith("sched_") ? scheduleId : `sched_${scheduleId}`;
    return createSession({
      id: sessionId,
      title: label,
      kind: "schedule",
      scheduleId,
    });
  }

  function renameSession(sessionId: string, title: string): AgentSessionRecord {
    const trimmed = title.trim();
    if (trimmed.length < 1 || trimmed.length > 200) {
      throw new Error("Session title must be between 1 and 200 characters");
    }
    const updated = deps.sessions.rename(sessionId, trimmed, "user", deps.now());
    if (!updated) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    emitSessionChange({ type: "updated", session: updated });
    return updated;
  }

  function resetSessionTitle(sessionId: string): AgentSessionRecord {
    const fallbackTitle = sessionId === DEFAULT_SESSION_ID ? deps.defaultTitle : "New session";
    let updated = deps.sessions.resetTitle(sessionId, fallbackTitle, deps.now());
    if (!updated) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    if (!updated.isDefault && updated.kind === "user" && !updated.derivedTitle) {
      const excerpts = collectSessionUserExcerpts(sessionId);
      if (excerpts.length > 0) {
        const heuristic = deriveAutoTitle(excerpts[0] as string);
        if (heuristic) {
          const derived = deps.sessions.rename(sessionId, heuristic, "auto", deps.now(), {
            refineAuto: true,
            autoTitleTurns: excerpts.length >= TITLE_EVOLVE_TURN_THRESHOLD ? 2 : 1,
          });
          if (derived) {
            updated = derived;
          }
        }
        triggerAsyncTitleRefinement(sessionId, {
          ...(excerpts.length > 1 ? { excerpts } : { userText: excerpts[0] }),
          currentTitle: updated.title,
          previousTitle: updated.title,
          autoTitleTurns: excerpts.length >= TITLE_EVOLVE_TURN_THRESHOLD ? 2 : 1,
        });
      }
    }
    emitSessionChange({ type: "updated", session: updated });
    return updated;
  }

  async function stopSession(background = false, sessionId = DEFAULT_SESSION_ID): Promise<void> {
    const conv = getSessionConversation(sessionId);
    deps.sessionBridges.get(sessionId)?.markCurrentRunStopped();
    await conv.abort(context, { background });
  }

  async function archiveSession(sessionId: string): Promise<ArchiveSessionResult> {
    const existing = deps.sessions.get(sessionId);
    if (!existing) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    if (existing.isDefault) {
      throw new Error(`Default session "${sessionId}" cannot be archived`);
    }
    if (existing.archived) {
      return { session: existing, withdrawnApprovals: [] };
    }

    await stopSession(false, sessionId).catch(() => {});
    const nowMs = deps.now();
    const withdrawnApprovals = deps.policy.withdrawPendingForSession(sessionId, nowMs);
    for (const approval of withdrawnApprovals) {
      deps.events.emitDurable(
        {
          type: "approval.resolved",
          sessionId,
          approvalId: approval.id,
          decision: "withdrawn",
          resolvedAt: approval.resolvedAt ?? nowMs,
        },
        sessionId,
      );
    }
    deps.withdrawOpenQuestions(sessionId);

    const archived = deps.sessions.archive(sessionId, nowMs);
    if (!archived) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    emitSessionChange({ type: "updated", session: archived });
    return { session: archived, withdrawnApprovals };
  }

  function restoreSession(sessionId: string): AgentSessionRecord {
    const existing = deps.sessions.get(sessionId);
    if (!existing) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    if (!existing.archived) return existing;
    const restored = deps.sessions.restore(sessionId, deps.now());
    if (!restored) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    const conv = deps.sessionConversations.get(sessionId);
    if (conv) {
      void conv
        .configure(
          {
            model: getModel(sessionId),
            thinkingLevel: getThinkingLevel(sessionId),
            extensions: deps.allExtensions,
            tools: deps.rootTools,
          },
          context,
        )
        .catch(() => {});
    }
    emitSessionChange({ type: "updated", session: restored });
    return restored;
  }

  async function deleteSession(sessionId: string): Promise<void> {
    const existing = deps.sessions.get(sessionId);
    if (!existing) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    if (existing.isDefault) {
      throw new Error(`Default session "${sessionId}" cannot be deleted`);
    }

    await stopSession(false, sessionId).catch(() => {});
    const nowMs = deps.now();
    deps.policy.withdrawPendingForSession(sessionId, nowMs);
    deps.withdrawOpenQuestions(sessionId);

    deps.sessionConversations.delete(sessionId);
    deps.conversationToSession.delete(existing.conversationId);
    deps.sessionBridges.delete(sessionId);
    deps.activeSubagentsBySession.delete(sessionId);
    deps.activeScheduleRunIds.delete(sessionId);

    deps.events.deleteSession(sessionId);
    deps.sessions.delete(sessionId);
    emitSessionChange({ type: "deleted", sessionId });
  }

  async function contextStats(sessionId = DEFAULT_SESSION_ID): Promise<ContextStats> {
    const conv = getSessionConversation(sessionId);
    const view = await conv.context(context);
    return estimateContextStats(
      view,
      deps.contextConfig.max_tokens,
      deps.contextConfig.keep_recent_tokens,
    );
  }

  async function resetContext(handoff?: string, sessionId = DEFAULT_SESSION_ID): Promise<void> {
    const conv = getSessionConversation(sessionId);
    const note = handoff?.trim();
    const meta = deps.events.getMeta(sessionId);
    const latestEvent =
      meta.lastSeq > 0 ? deps.events.replay(sessionId, meta.lastSeq - 1, 1).events[0] : undefined;
    const alreadyReset =
      !note &&
      (latestEvent === undefined ||
        (latestEvent.type === "marker.created" &&
          latestEvent.data.kind === "context_reset" &&
          !latestEvent.data.label));
    deps.withdrawOpenQuestions(sessionId);
    deps.policy.clearConversationLabels(conv.id);
    if (alreadyReset) {
      return;
    }
    await conv.reset(note || undefined, context);
    deps.events.emitDurable(
      {
        type: "marker.created",
        markerId: `mk_${randomUUID().slice(0, 8)}`,
        kind: "context_reset",
        ...(note ? { label: note } : {}),
      },
      sessionId,
    );
  }

  async function createHandoff(input: CreateHandoffInput = {}): Promise<CreateHandoffResult> {
    const sessionId = input.sessionId ?? DEFAULT_SESSION_ID;
    const conv = getSessionConversation(sessionId);
    const view = await conv.context(context);
    const labels = deps.policy.getConversationLabels(conv.id);
    const redactor = {
      restrictedHosts: deps.restrictedHosts,
      restrictedMcpServers: deps.restrictedMcpServers,
      restrictedReadRoots: deps.restrictedReadRoots,
    };
    const filtered = filterEntriesForHandoff(view.entries, redactor, labels.restrictedSources);
    const sessionTouchedRestricted =
      deps.telemetry.sessionTouchedRestrictedHost(sessionId) ||
      labels.confidentiality === "restricted" ||
      labels.restrictedSources.length > 0 ||
      filtered.touchedRestricted;

    let handoff: HandoffArtifact;
    if (input.draft && !sessionTouchedRestricted) {
      const fallbackAnchors = extractTranscriptAnchors(filtered.safeEntries).map((a) => ({
        entry_id: a.entryId,
        preview: a.preview,
      }));
      const draftAnchors =
        input.draft.anchors && input.draft.anchors.length > 0
          ? input.draft.anchors.map((a) =>
              a.preview !== undefined
                ? { entry_id: a.entry_id, preview: a.preview }
                : { entry_id: a.entry_id },
            )
          : fallbackAnchors;
      const candidate: HandoffArtifact = {
        version: 1,
        source_backend_id: deps.sourceBackendId,
        source_session_id: sessionId,
        title: input.draft.title,
        goal: input.draft.goal,
        summary: input.draft.summary,
        constraints: [...(input.draft.constraints ?? [])],
        files: (input.draft.files ?? []).map((f) =>
          f.note !== undefined ? { path: f.path, note: f.note } : { path: f.path },
        ),
        anchors: draftAnchors,
        ...(input.draft.git ? { git: { ...input.draft.git } } : {}),
        open_questions: [...(input.draft.open_questions ?? [])],
      };
      handoff = redactHandoffArtifact(candidate, {
        redactor,
        restrictedSources: labels.restrictedSources,
        restrictedEntryIds: filtered.restrictedEntryIds,
      });
    } else {
      handoff = await buildHandoffFromContext({
        entries: view.entries,
        sourceBackendId: deps.sourceBackendId,
        sourceSessionId: sessionId,
        models: deps.models,
        modelRef: getModel(sessionId),
        redactor,
        restrictedSources: labels.restrictedSources,
        sessionTouchedRestricted,
        instructions: input.instructions,
        telemetry: deps.telemetry,
        spendGuard: deps.spendGuard,
        now: deps.now,
      });
    }

    const body = JSON.stringify(handoff, null, 2);
    const record = await deps.artifacts.put({
      sessionId,
      kind: "handoff",
      title: handoff.title,
      mimeType: HANDOFF_ARTIFACT_MIME_TYPE,
      data: body,
      inlinePreview: body,
      integrity: "trusted",
      confidentiality: "private",
    });
    deps.events.emitDurable(
      {
        type: "artifact.created",
        artifactId: record.id,
        ...(input.messageId ? { messageId: input.messageId } : {}),
        ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
        ...(input.runId ? { runId: input.runId } : {}),
        kind: record.kind,
        title: record.title,
        mimeType: record.mimeType,
        byteSize: record.sizeBytes,
        etag: record.etag,
        ...(record.inlinePreview !== null ? { inlinePreview: record.inlinePreview } : {}),
      },
      sessionId,
    );
    return { artifact: record, handoff };
  }

  async function setModel(
    model: ModelRef,
    sessionId = DEFAULT_SESSION_ID,
    meta?: SetThinkingLevelMeta,
  ): Promise<SetSessionModelResult> {
    const sessionRec = deps.sessions.get(sessionId);
    if (!sessionRec) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    if (sessionRec.archived) {
      throw new Error(`Session "${sessionId}" is archived`);
    }
    if (!isSelectableModel(model)) {
      throw new Error(
        `Model "${formatModelRef(model)}" is not configured as a selectable model (allowed: ${resolvedSelectableModels.map(formatModelRef).join(", ")}).`,
      );
    }
    const previousThinking = getThinkingLevel(sessionId);
    const nextThinking = resolveThinkingForModel(model, previousThinking);
    const thinkingClamped = nextThinking !== previousThinking;
    const conv = getSessionConversation(sessionId);
    await conv.configure({ model, thinkingLevel: nextThinking }, context);
    const nowMs = deps.now();
    const persistedModel = modelRefsEqual(model, deps.model) ? null : model;
    deps.sessions.setModel(sessionId, persistedModel, nowMs);
    if (thinkingClamped || sessionRec.thinkingLevel !== null) {
      deps.sessions.setThinkingLevel(sessionId, nextThinking, nowMs);
    }
    deps.events.emitLive(
      {
        type: "session.options.updated",
        model,
        thinkingLevel: nextThinking,
        changedBy: meta?.changedBy ?? "user",
        ...(meta?.reason ? { reason: meta.reason } : {}),
      },
      sessionId,
    );
    return { model: { ...model }, thinkingLevel: nextThinking, thinkingClamped };
  }

  async function setThinkingLevel(
    level: ModelThinkingLevel,
    sessionId = DEFAULT_SESSION_ID,
    meta?: SetThinkingLevelMeta,
  ): Promise<void> {
    const sessionRec = deps.sessions.get(sessionId);
    if (!sessionRec) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    if (sessionRec.archived) {
      throw new Error(`Session "${sessionId}" is archived`);
    }
    const activeModel = getModel(sessionId);
    const supported = getSupportedThinkingLevelsForModel(activeModel);
    if (!supported.includes(level)) {
      throw new Error(
        `Thinking level "${level}" is not supported by ${formatModelRef(activeModel)} (supported: ${supported.join(", ")}).`,
      );
    }
    const conv = getSessionConversation(sessionId);
    await conv.configure({ thinkingLevel: level }, context);
    deps.sessions.setThinkingLevel(sessionId, level, deps.now());
    deps.events.emitLive(
      {
        type: "session.options.updated",
        model: activeModel,
        thinkingLevel: level,
        changedBy: meta?.changedBy ?? "user",
        ...(meta?.reason ? { reason: meta.reason } : {}),
      },
      sessionId,
    );
  }

  async function compactContext(
    instructions?: string,
    sessionId = DEFAULT_SESSION_ID,
  ): Promise<CompactResult> {
    const conv = getSessionConversation(sessionId);
    const before = await contextStats(sessionId);
    const note = instructions?.trim();
    const taskId = await conv.compact(note || undefined, context);
    const completed = await deps.harness.waitForTask(taskId, context);
    if (
      completed.state.outcome.status === "completed" &&
      completed.state.outcome.result.submissionId !== undefined
    ) {
      const sub = await deps.harness.submission(
        completed.state.outcome.result.submissionId,
        context,
      );
      await sub?.wait(context);
      const after = await contextStats(sessionId);
      return {
        compacted: true,
        beforeTokens: before.estimatedTokens,
        afterTokens: after.estimatedTokens,
      };
    }
    return {
      compacted: false,
      beforeTokens: before.estimatedTokens,
      afterTokens: before.estimatedTokens,
    };
  }

  async function maybeAutoCompact(sessionId = DEFAULT_SESSION_ID): Promise<void> {
    if (deps.isClosing() || deps.contextConfig.max_tokens <= 0) return;
    const conv = deps.sessionConversations.get(sessionId);
    if (!conv) return;
    const live = await deps.harness.snapshot(LiveDoc, conv.id, context);
    if (live?.compactions && live.compactions.length > 0) return;
    const stats = await contextStats(sessionId);
    if (
      stats.estimatedTokens > deps.contextConfig.max_tokens &&
      stats.estimatedTokens > deps.contextConfig.keep_recent_tokens
    ) {
      await conv.compact(undefined, context);
    }
  }

  async function submit(
    requestId: string,
    content: UserInput,
    whenBusy: "followUp" | "steer" = "followUp",
    submitOptions?: SubmitOptions,
  ) {
    if (
      !/^[A-Za-z0-9:_-]{1,128}$/.test(requestId) ||
      requestId.startsWith("reminder:") ||
      requestId.startsWith("schedule-result:") ||
      requestId.startsWith("deep-result:") ||
      requestId.startsWith("approval-result:") ||
      !["followUp", "steer"].includes(whenBusy)
    ) {
      throw new Error("Invalid input");
    }
    deps.validateUserInput?.(content);

    const isEphemeralDigest =
      submitOptions?.sessionId === undefined && requestId.startsWith("inbox:digest:");
    const sessionId = submitOptions?.sessionId ?? DEFAULT_SESSION_ID;
    const sessionRec = deps.sessions.get(sessionId);
    if (!sessionRec) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    if (sessionRec.archived) {
      throw new Error(`Session "${sessionId}" is archived`);
    }
    const conv = isEphemeralDigest
      ? await deps.harness.createConversation(
          {
            ownership: { kind: "ownerless" },
            agent: {
              model: deps.model,
              thinkingLevel: getThinkingLevel(DEFAULT_SESSION_ID),
              extensions: deps.allExtensions,
              tools: deps.rootTools,
            },
          },
          context,
        )
      : getSessionConversation(sessionId);
    const bridge = isEphemeralDigest ? undefined : deps.sessionBridges.get(sessionId);
    if (isEphemeralDigest) {
      deps.scheduleConversationRunIds.set(conv.id, `run_digest_${randomUUID().slice(0, 8)}`);
    }

    const sourceHost = submitOptions?.sourceHost?.trim();
    if (sourceHost) {
      deps.envelopeStore.recordSourceHost(requestId, sourceHost);
    }

    const normalizedClientContext = parseClientContext(submitOptions?.clientContext);
    if (normalizedClientContext) {
      deps.envelopeStore.recordClientContext(sessionId, requestId, normalizedClientContext);
    }

    if (!isEphemeralDigest && !sessionRec.isDefault && sessionRec.kind === "user") {
      const plainText = extractPlainTextFromUserInput(content);
      const excerpts = recordSessionTitleExcerpt(sessionId, plainText);
      if (sessionRec.titleSource === "default") {
        const autoTitle = deriveAutoTitle(plainText);
        if (autoTitle) {
          const renamed = deps.sessions.rename(sessionId, autoTitle, "auto", deps.now(), {
            autoTitleTurns: 1,
          });
          if (renamed) {
            emitSessionChange({ type: "updated", session: renamed });
          }
          triggerAsyncTitleRefinement(sessionId, {
            userText: plainText,
            previousTitle: renamed?.title ?? null,
            autoTitleTurns: 1,
          });
        }
      } else if (
        sessionRec.titleSource === "auto" &&
        sessionRec.autoTitleTurns < 2 &&
        excerpts.length >= TITLE_EVOLVE_TURN_THRESHOLD
      ) {
        triggerAsyncTitleRefinement(sessionId, {
          excerpts,
          currentTitle: sessionRec.title,
          previousTitle: sessionRec.title,
          autoTitleTurns: 2,
        });
      }
    }

    const finalContent: UserInput = content;
    if (submitOptions?.conversational) {
      const existing = await conv.commit(
        (tx) => tx.submissionByRequest(conv.id, requestId),
        context,
      );
      if (existing === undefined) {
        const stats = await contextStats(sessionId);
        const nowMs = submitOptions.receivedAt ?? deps.now();
        const idleMs = deps.contextConfig.idle_rollover_minutes * 60_000;
        if (
          idleMs > 0 &&
          stats.lastUserTimestamp !== null &&
          nowMs - stats.lastUserTimestamp >= idleMs &&
          deps.policy.listPending(nowMs, sessionId).length === 0 &&
          deps.questions.listOpen(sessionId, nowMs).length === 0
        ) {
          const live = await deps.harness.snapshot(LiveDoc, conv.id, context);
          if (live?.run === undefined) {
            await conv.reset(IDLE_ROLLOVER_HANDOFF, context);
            deps.policy.clearConversationLabels(conv.id);
            deps.events.emitDurable(
              {
                type: "marker.created",
                markerId: `mk_${randomUUID().slice(0, 8)}`,
                kind: "context_reset",
              },
              sessionId,
            );
          }
        }
        deps.envelopeStore.recordVolatileEnvelope(sessionId, requestId, {
          nowMs,
          lastUserMs: stats.lastUserTimestamp,
          ...(submitOptions.inboxHint ? { inboxHint: submitOptions.inboxHint } : {}),
          ...(submitOptions.presenceHint ? { presenceHint: submitOptions.presenceHint } : {}),
        });
      }
    } else if (
      submitOptions?.receivedAt !== undefined ||
      submitOptions?.inboxHint ||
      submitOptions?.presenceHint
    ) {
      deps.envelopeStore.recordVolatileEnvelope(sessionId, requestId, {
        nowMs: submitOptions.receivedAt ?? deps.now(),
        lastUserMs: null,
        ...(submitOptions.inboxHint ? { inboxHint: submitOptions.inboxHint } : {}),
        ...(submitOptions.presenceHint ? { presenceHint: submitOptions.presenceHint } : {}),
      });
    }

    submitOptions?.beforeSubmit?.();

    // Record triggering input information-flow labels from hub-authenticated source.
    if (submitOptions?.inboundSource) {
      deps.policy.recordInboundEvent(conv.id, submitOptions.inboundSource);
    } else if (requestId.startsWith("watch:") || requestId.startsWith("inbox:")) {
      const kind = requestId.startsWith("watch:") ? "watch" : "inbox";
      deps.policy.recordInboundEvent(conv.id, {
        kind,
        authenticatedSource: sourceHost || "unknown",
      });
      // Payload-named hosts/machines may only tighten attribution to restricted, never loosen
      // or assert a standard host as authenticated provenance.
      if (deps.restrictedHosts.size > 0) {
        const mentionedHosts = extractSourceHostsFromTurn(
          requestId,
          extractPlainTextFromUserInput(content),
          deps.envelopeStore.requestSourceHosts,
        );
        for (const host of mentionedHosts) {
          const normalized = host.trim().toLowerCase();
          const bareHost = normalized.startsWith("watch:")
            ? normalized.slice("watch:".length)
            : normalized;
          if (deps.restrictedHosts.has(normalized) || deps.restrictedHosts.has(bareHost)) {
            const restrictedSource = deps.restrictedHosts.has(normalized) ? normalized : bareHost;
            deps.policy.recordInboundEvent(conv.id, {
              kind,
              authenticatedSource: restrictedSource,
            });
          }
        }
      }
    } else {
      deps.policy.recordContextLabel(conv.id, { integrity: "trusted", confidentiality: "private" });
    }

    if (!isEphemeralDigest) {
      deps.sessions.touch(sessionId, deps.now());
      bridge?.recordPendingRequest(requestId);
    }
    const submission = await conv.submit(
      { type: "input", requestId, content: finalContent, whenBusy },
      context,
    );
    if (isEphemeralDigest) {
      ephemeralDigestSubmissions.set(submission.id, { conv, requestId });
      if (ephemeralDigestSubmissions.size > 1024) {
        const oldest = ephemeralDigestSubmissions.keys().next().value;
        if (oldest !== undefined) ephemeralDigestSubmissions.delete(oldest);
      }
      return submission;
    }
    bridge?.recordSubmissionRequest(submission.id, requestId);
    submissionToSession.set(submission.id, sessionId);
    if (submissionToSession.size > 1024) {
      const oldest = submissionToSession.keys().next().value;
      if (oldest !== undefined) submissionToSession.delete(oldest);
    }
    return submission;
  }

  /** The error that ended the run holding `from`: the first one the run did not recover from. */
  async function failedRunEntry(conv: Conversation, from: EntryId): Promise<number | undefined> {
    const page = await conv.entries({ minEntryId: from }, 200, undefined, context);
    const entries = page.items.toReversed();
    return entries.find((entry, i) => {
      const message = entry.model?.[0];
      const next = entries[i + 1];
      return (
        message?.role === "assistant" &&
        message.stopReason === "error" &&
        next?.model?.[0]?.role !== "assistant" &&
        // An overflow that a compaction follows is retried in the same run.
        !(next?.kind === CompactionEntry.kind && isContextOverflow(message))
      );
    })?.id;
  }

  async function waitForReply(
    submission: Awaited<ReturnType<Conversation["submit"]>>,
    options: { readonly explainFailure?: boolean } = {},
  ): Promise<ReplyResult | null> {
    const ephemeralDigest = ephemeralDigestSubmissions.get(submission.id);
    if (ephemeralDigest) {
      ephemeralDigestSubmissions.delete(submission.id);
      let runError: string | undefined;
      try {
        const settled = await submission.wait(context);
        const draftArtifactIds =
          deps.childConversationArtifactIds.get(ephemeralDigest.conv.id) ?? [];
        deps.childConversationArtifactIds.delete(ephemeralDigest.conv.id);
        if (settled.status !== "done" || settled.type !== "input") {
          if (
            settled.status === "unanswered" &&
            settled.type === "input" &&
            typeof settled.detail === "string" &&
            isBudgetExceededMessage(settled.detail)
          ) {
            runError = stripBudgetExceededPrefix(settled.detail);
            return {
              entryId: settled.entry ?? 0,
              text: runError,
              status: "budget_exceeded",
              conversationId: ephemeralDigest.conv.id,
            };
          }
          runError = "Digest run did not produce a completed answer.";
          return null;
        }
        const entry = await ephemeralDigest.conv.commit(
          (tx) => tx.entry(AssistantEntry, settled.answer),
          context,
        );
        const text = extractAssistantText(entry);
        const trimmed = text?.trim() ?? "";
        const isSilent = trimmed.length === 0 || trimmed.toUpperCase() === "NO_REPLY";
        if (!isSilent && text !== null) {
          deps.sessions.touch(DEFAULT_SESSION_ID, deps.now());
          const parts: MessagePart[] = [{ type: "text", text }];
          for (const artifactId of draftArtifactIds) {
            parts.push({ type: "artifact", artifactId });
          }
          // Emit as a UI-only assistant message on main without writing into main's model
          // context or tainting main's PolicyGate labels with untrusted/restricted digest data.
          deps.events.emitDurable(
            {
              type: "message.created",
              messageId: `msg_digest_${randomUUID().slice(0, 8)}`,
              role: "assistant",
              origin: "proactive",
              source: ephemeralDigest.requestId,
              pushUrgency: "low",
              notificationTag: "inbox:digest",
              parts,
            },
            DEFAULT_SESSION_ID,
          );
        }
        return {
          entryId: settled.entry,
          answerId: settled.answer,
          text,
          status: "completed",
          conversationId: ephemeralDigest.conv.id,
        };
      } catch (err) {
        runError = err instanceof Error ? err.message : String(err);
        throw err;
      } finally {
        deps.childConversationArtifactIds.delete(ephemeralDigest.conv.id);
        deps.scheduleConversationRunIds.delete(ephemeralDigest.conv.id);
        deps.telemetryHooks.closeActiveRun(ephemeralDigest.conv.id, runError);
      }
    }

    const settled = await submission.wait(context);
    const sessionId = submissionToSession.get(submission.id) ?? DEFAULT_SESSION_ID;
    submissionToSession.delete(submission.id);
    const conv = deps.sessionConversations.get(sessionId) ?? deps.root;
    if (settled.status !== "done" || settled.type !== "input") {
      const budget =
        settled.status === "unanswered" &&
        settled.type === "input" &&
        typeof settled.detail === "string" &&
        isBudgetExceededMessage(settled.detail)
          ? stripBudgetExceededPrefix(settled.detail)
          : null;
      const failure = options.explainFailure ? describeUnanswered(settled) : null;
      if (budget === null && !failure) return null;
      const entry = settled.type === "input" ? settled.entry : undefined;
      const failureId = entry === undefined ? undefined : await failedRunEntry(conv, entry);
      const notice = { entryId: entry ?? 0, ...(failureId === undefined ? {} : { failureId }) };
      if (budget !== null) return { ...notice, text: budget, status: "budget_exceeded" };
      return failure ? { ...notice, text: noReplyNotice(failure), status: "failed" } : null;
    }
    const entry = await conv.commit((tx) => tx.entry(AssistantEntry, settled.answer), context);
    void maybeAutoCompact(sessionId).catch(() => {});
    return {
      entryId: settled.entry,
      answerId: settled.answer,
      text: extractAssistantText(entry),
      status: "completed",
    };
  }

  async function ask(
    requestId: string,
    content: UserInput,
    whenBusy: "followUp" | "steer" = "followUp",
    submitOptions?: SubmitOptions,
  ): Promise<string | null> {
    const submission = await submit(requestId, content, whenBusy, submitOptions);
    return (await waitForReply(submission))?.text ?? null;
  }

  async function recordProactiveAlert(input: {
    messageId: string;
    source: string;
    title: string;
    body: string;
    timestamp?: number;
  }): Promise<void> {
    if (deps.isClosing()) return;
    const title = input.title.trim() || "Proactive alert";
    const body = input.body.trim();
    const boundedBody = body.length > 2000 ? `${body.slice(0, 1999).trimEnd()}…` : body;
    const content = boundedBody
      ? `[Proactive alert delivered to user (${input.source}): ${title}]\n${boundedBody}`
      : `[Proactive alert delivered to user (${input.source}): ${title}]`;
    await deps.root.submit(
      {
        type: "write",
        requestId: `proactive-alert:${input.messageId}`,
        entry: {
          kind: "agent.proactive_alert",
          model: [{ role: "user", content, timestamp: input.timestamp ?? deps.now() }],
        },
      },
      context,
    );
  }

  return {
    attachSessionBridge,
    getSessionConversation,
    getSelectableModels,
    resolveSessionModel,
    getModel,
    setModel,
    getSupportedThinkingLevelsForModel,
    getSupportedThinkingLevels: getSupportedModelThinkingLevels,
    resolveSessionThinkingLevel,
    getThinkingLevel,
    setThinkingLevel,
    createSession,
    ensureScheduleSession,
    renameSession,
    resetSessionTitle,
    archiveSession,
    restoreSession,
    deleteSession,
    onSessionChange: (listener) => {
      sessionChangeListeners.add(listener);
      return () => {
        sessionChangeListeners.delete(listener);
      };
    },
    onSessionCompacted,
    stopSession,
    contextStats,
    resetContext,
    compactContext,
    createHandoff,
    submit,
    waitForReply,
    ask,
    recordProactiveAlert,
  };
}
