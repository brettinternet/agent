import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  type CredentialStore,
  getSupportedThinkingLevels,
  type Models,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import {
  type Conversation,
  type ConversationId,
  createRegistry,
  defineExtension,
  type Extension,
  Harness,
  type ModelRef,
  type ToolRegistration,
  type UserInput,
} from "@earendil-works/pi-durable";
import type { UsageSummaryResponse } from "@unharness/protocol";
import { createDraftTools, type DraftSender } from "../artifacts/draft-tool.ts";
import { ArtifactStore, type ArtifactStoreOptions } from "../artifacts/store.ts";
import { createCompactionHook } from "../compaction.ts";
import type { AgentConfig } from "../config.ts";
import { resolveConfiguredTimezone } from "../context.ts";
import {
  createDeepWorkerTask,
  createDeepWorkerTools,
  type DeepJobCompleteHandler,
  type DeepJobRecord,
  type EnqueueDeepJobInput,
  enqueueDeepJob,
  listDeepJobs,
} from "../deep-worker.ts";
import { SessionEventBus, type SessionEventRetentionOptions } from "../events/bus.ts";
import type { PiEventBridge } from "../events/pi-bridge.ts";
import {
  type ActiveSubagentSummary,
  type ArtifactDraft,
  type ArtifactKind,
  DEFAULT_SESSION_ID,
  type MessagePart,
} from "../events/types.ts";
import { createHandoffTool } from "../handoff.ts";
import { modelRefsEqual, resolveFallbackModelRefs } from "../models.ts";
import type { PolicyGate } from "../policy/gate.ts";
import { type ContentLabel, joinContentLabel } from "../policy/labels.ts";
import { createProposePlanTool } from "../policy/plan.ts";
import { ProviderHealth } from "../provider-health.ts";
import { ProviderWaitController, type ProviderWaitNotifyEvent } from "../provider-wait.ts";
import {
  type CreateQuestionInput,
  type QuestionRecord,
  type QuestionRequestHandler,
  QuestionStore,
  questionRequestedEvent,
} from "../questions/store.ts";
import { createQuestionTools } from "../questions/tools.ts";
import { SessionRegistry } from "../sessions.ts";
import { ShadowRunner, type ShadowRunnerConfig } from "../shadow/runner.ts";
import { type OwnedStore, openStore } from "../storage/store.ts";
import type { PerMillionTokenRates, TelemetryCaller } from "../telemetry/conventions.ts";
import { TelemetryHookCoordinator } from "../telemetry/hooks.ts";
import { SpendGuard } from "../telemetry/spend-guard.ts";
import { SqliteTelemetryContext, type TraceSpanParentRef } from "../telemetry/sqlite-adapter.ts";
import { buildUsageSummary } from "../telemetry/usage-summary.ts";
import {
  buildUspRunTraceResponse,
  computeRunUsageFromSpans,
  type RunUsagePayload,
  type UspRunTraceResponse,
} from "../telemetry/usp-traces.ts";
import type { ToolCatalog } from "../tool-groups.ts";
import { createDirectToolExecutor, type DirectToolExecutor } from "./direct-tools.ts";
import {
  buildRoutingInstructions,
  createKernelPromptSections,
  createTurnEnvelopeStore,
  createTurnResolvers,
  createVolatileEnvelopeHook,
} from "./prefix.ts";
import {
  type CreateHandoffInput,
  type CreateHandoffResult,
  createKernelSessionManager,
  type KernelSessionManager,
} from "./sessions.ts";

export interface KernelStoresOptions {
  readonly directory: string;
  readonly config: AgentConfig;
  readonly fallbackRates?: Readonly<Record<string, PerMillionTokenRates>>;
  readonly eventRetention?: SessionEventRetentionOptions;
  readonly artifactRetention?: ArtifactStoreOptions;
  readonly onQuestionRequested?: QuestionRequestHandler;
  readonly now: () => number;
}

export interface KernelStores {
  readonly store: OwnedStore;
  readonly telemetry: SqliteTelemetryContext;
  readonly telemetryRetentionTimer: ReturnType<typeof setInterval>;
  readonly spendGuard: SpendGuard;
  readonly sessions: SessionRegistry;
  readonly events: SessionEventBus;
  readonly artifacts: ArtifactStore;
  readonly questions: QuestionStore;
  readonly sessionConversations: Map<string, Conversation>;
  readonly conversationToSession: Map<ConversationId, string>;
  readonly transientConversationToSession: Map<ConversationId, string>;
  readonly sessionBridges: Map<string, PiEventBridge>;
  readonly activeSubagentsBySession: Map<string, Map<string, ActiveSubagentSummary>>;
  readonly activeScheduleRunIds: Map<string, string>;
  readonly scheduleConversationRunIds: Map<ConversationId, string>;
  readonly childConversationArtifactIds: Map<ConversationId, string[]>;
  getActiveSubagentsMap(sessionId: string): Map<string, ActiveSubagentSummary>;
  resolveSessionIdForConversation(conversationId: ConversationId | undefined): string;
  setQuestionRequestHandler(handler?: QuestionRequestHandler): void;
  askQuestion(input: CreateQuestionInput): Promise<QuestionRecord>;
  expireQuestions(nowMs?: number): QuestionRecord[];
  withdrawOpenQuestions(sessionId?: string): QuestionRecord[];
  emitAssistantMessageWithDrafts(input: {
    messageId: string;
    origin: "proactive" | "schedule" | "user";
    source?: string;
    text: string;
    sessionId?: string;
    artifactIds?: readonly string[];
  }): Promise<void>;
}

export async function openKernelStores(options: KernelStoresOptions): Promise<KernelStores> {
  const { config, now: nowFn } = options;
  const store = await openStore(options.directory);
  const telemetry = new SqliteTelemetryContext(store.appDb, nowFn);
  telemetry.pruneRetention(config.budgets.telemetry, nowFn());
  const telemetryRetentionTimer = setInterval(() => {
    try {
      telemetry.pruneRetention(config.budgets.telemetry, nowFn());
    } catch {
      // Passive retention sweep must not crash daemon.
    }
  }, 86_400_000);
  telemetryRetentionTimer.unref?.();

  const spendGuard = new SpendGuard({
    telemetry,
    budgets: config.budgets,
    fallbackRates: options.fallbackRates,
    excludeCallers: ["shadow", "eval"],
    now: nowFn,
  });
  const sessions = new SessionRegistry(store.appDb);
  const events = new SessionEventBus(store.appDb, {
    now: nowFn,
    ...options.eventRetention,
  });
  const artifacts = new ArtifactStore(store.appDb, store.artifactsDir, {
    now: nowFn,
    ...options.artifactRetention,
  });
  const sessionConversations = new Map<string, Conversation>();
  const conversationToSession = new Map<ConversationId, string>();
  const transientConversationToSession = new Map<ConversationId, string>();
  const sessionBridges = new Map<string, PiEventBridge>();
  const activeSubagentsBySession = new Map<string, Map<string, ActiveSubagentSummary>>();
  const activeScheduleRunIds = new Map<string, string>();
  const scheduleConversationRunIds = new Map<ConversationId, string>();
  const childConversationArtifactIds = new Map<ConversationId, string[]>();

  const getActiveSubagentsMap = (sessionId: string): Map<string, ActiveSubagentSummary> => {
    let map = activeSubagentsBySession.get(sessionId);
    if (!map) {
      map = new Map();
      activeSubagentsBySession.set(sessionId, map);
    }
    return map;
  };

  const resolveSessionIdForConversation = (conversationId: ConversationId | undefined): string => {
    if (!conversationId) return DEFAULT_SESSION_ID;
    const transient = transientConversationToSession.get(conversationId);
    if (transient) return transient;
    const mapped = conversationToSession.get(conversationId);
    if (mapped) return mapped;
    const stored = sessions.getByConversationId(conversationId);
    if (stored) return stored.id;
    return DEFAULT_SESSION_ID;
  };

  const questions = new QuestionStore(store.appDb, { now: nowFn });
  let questionRequestHandler: QuestionRequestHandler | undefined = options.onQuestionRequested;
  const setQuestionRequestHandler = (handler?: QuestionRequestHandler): void => {
    questionRequestHandler = handler;
  };
  const askQuestion = async (input: CreateQuestionInput): Promise<QuestionRecord> => {
    const targetSessionId = input.sessionId?.trim() || DEFAULT_SESSION_ID;
    const runId = input.runId ?? sessionBridges.get(targetSessionId)?.getCurrentRunId() ?? null;
    const record = questions.create({
      ...input,
      sessionId: targetSessionId,
      runId,
      now: input.now ?? nowFn(),
    });
    events.emitDurable(questionRequestedEvent(record), record.sessionId);
    if (questionRequestHandler) {
      try {
        await questionRequestHandler(record);
      } catch {
        // Channel fallback delivery errors must never fail question persistence.
      }
    }
    return record;
  };
  const expireQuestions = (nowMs = nowFn()): QuestionRecord[] => {
    const expired = questions.expireDue(undefined, nowMs);
    for (const q of expired) {
      events.emitDurable(
        {
          type: "question.resolved",
          sessionId: q.sessionId,
          questionId: q.id,
          status: "expired",
        },
        q.sessionId,
      );
    }
    return expired;
  };
  const withdrawOpenQuestions = (sessionId = DEFAULT_SESSION_ID): QuestionRecord[] => {
    const withdrawn = questions.withdrawOpen(sessionId, nowFn());
    for (const q of withdrawn) {
      events.emitDurable(
        {
          type: "question.resolved",
          sessionId: q.sessionId,
          questionId: q.id,
          status: "withdrawn",
        },
        q.sessionId,
      );
    }
    return withdrawn;
  };

  const emitAssistantMessageWithDrafts = async (input: {
    messageId: string;
    origin: "proactive" | "schedule" | "user";
    source?: string;
    text: string;
    sessionId?: string;
    artifactIds?: readonly string[];
  }): Promise<void> => {
    const targetSessionId = input.sessionId ?? DEFAULT_SESSION_ID;
    const parts: MessagePart[] = [{ type: "text", text: input.text }];
    for (const artifactId of input.artifactIds ?? []) {
      parts.push({ type: "artifact", artifactId });
    }
    events.emitDurable(
      {
        type: "message.created",
        messageId: input.messageId,
        role: "assistant",
        origin: input.origin,
        ...(input.source ? { source: input.source } : {}),
        parts,
      },
      targetSessionId,
    );
  };

  return {
    store,
    telemetry,
    telemetryRetentionTimer,
    spendGuard,
    sessions,
    events,
    artifacts,
    questions,
    sessionConversations,
    conversationToSession,
    transientConversationToSession,
    sessionBridges,
    activeSubagentsBySession,
    activeScheduleRunIds,
    scheduleConversationRunIds,
    childConversationArtifactIds,
    getActiveSubagentsMap,
    resolveSessionIdForConversation,
    setQuestionRequestHandler,
    askQuestion,
    expireQuestions,
    withdrawOpenQuestions,
    emitAssistantMessageWithDrafts,
  };
}

/**
 * Stores an artifact a tool produced on the session that owns the calling conversation, with that
 * conversation's labels, and announces it. Child-conversation artifacts are queued for the parent.
 */
export async function saveToolArtifact(
  deps: {
    readonly stores: KernelStores;
    readonly policy: PolicyGate;
    readonly getSessionArtifactLabels: (sessionId: string, extra?: ContentLabel) => ContentLabel;
  },
  input: {
    readonly conversationId: ConversationId;
    readonly callId: string;
    readonly kind: ArtifactKind;
    readonly title: string;
    readonly mimeType: string;
    readonly data: string;
    readonly inlinePreview?: string;
    readonly draft?: ArtifactDraft;
  },
): Promise<{ artifactId: string }> {
  const { stores, policy, getSessionArtifactLabels } = deps;
  const { conversationId } = input;
  const targetSessionId = stores.resolveSessionIdForConversation(conversationId);
  const ownsSession = stores.conversationToSession.has(conversationId);
  const artLabels = ownsSession
    ? getSessionArtifactLabels(targetSessionId)
    : (() => {
        const base = policy.getConversationLabels(conversationId);
        return {
          integrity: base.integrity,
          confidentiality:
            base.confidentiality === "public" ? ("private" as const) : base.confidentiality,
        };
      })();
  const record = await stores.artifacts.put({
    sessionId: targetSessionId,
    kind: input.kind,
    title: input.title,
    mimeType: input.mimeType,
    data: input.data,
    ...(input.inlinePreview !== undefined ? { inlinePreview: input.inlinePreview } : {}),
    integrity: artLabels.integrity,
    confidentiality: artLabels.confidentiality,
  });
  const runId = stores.sessionBridges.get(targetSessionId)?.getCurrentRunId();
  stores.events.emitDurable(
    {
      type: "artifact.created",
      artifactId: record.id,
      toolCallId: input.callId,
      ...(runId ? { runId } : {}),
      kind: record.kind,
      title: record.title,
      mimeType: record.mimeType,
      byteSize: record.sizeBytes,
      etag: record.etag,
      ...(record.inlinePreview !== null ? { inlinePreview: record.inlinePreview } : {}),
      ...(input.draft ? { draft: input.draft } : {}),
    },
    targetSessionId,
  );
  if (!ownsSession) {
    const list = stores.childConversationArtifactIds.get(conversationId) ?? [];
    list.push(record.id);
    stores.childConversationArtifactIds.set(conversationId, list);
  }
  return { artifactId: record.id };
}

export function createBaseKernelTools(deps: {
  readonly stores: KernelStores;
  readonly policy: PolicyGate;
  readonly getSessionArtifactLabels: (sessionId: string, extra?: ContentLabel) => ContentLabel;
  readonly getCreateHandoff: () =>
    | ((input?: CreateHandoffInput) => Promise<CreateHandoffResult>)
    | null;
  readonly onSendDraft?: DraftSender;
  readonly isHerdrBrokerActive?: (groupKey: string) => boolean;
  readonly now: () => number;
}): ToolRegistration[] {
  const { stores, policy, getCreateHandoff, onSendDraft, isHerdrBrokerActive, now } = deps;
  return [
    ...createDraftTools({
      saveArtifact: ({ conversationId, callId, title, body, draft }) =>
        saveToolArtifact(deps, {
          conversationId,
          callId,
          kind: "draft",
          title,
          mimeType: "text/plain; charset=utf-8",
          data: body,
          inlinePreview: body,
          draft,
        }),
      sendDraft: onSendDraft,
    }),
    ...createQuestionTools(
      (params) =>
        stores.askQuestion({
          prompt: params.prompt,
          options: params.options,
          multiSelect: params.multiSelect,
          allowText: params.allowText,
          items: params.items,
          expiresAt: params.expiresAt,
          herdrGroupKey: params.herdrGroupKey,
          sessionId: stores.resolveSessionIdForConversation(params.conversationId),
        }),
      { now, isHerdrBrokerActive },
    ),
    createProposePlanTool(policy, {
      getContext: () => context,
      getEvalContext: (conversationId) =>
        conversationId !== undefined
          ? {
              contextLabels: policy.getConversationLabels(conversationId),
              conversationId: String(conversationId),
            }
          : undefined,
      resolveSessionId: (conversationId) => stores.resolveSessionIdForConversation(conversationId),
    }),
    createHandoffTool(async (draft, conversationId) => {
      const createHandoff = getCreateHandoff();
      if (!createHandoff) {
        throw new Error("Handoff service is not ready");
      }
      const targetSessionId = stores.resolveSessionIdForConversation(conversationId);
      const res = await createHandoff({
        sessionId: targetSessionId,
        draft,
        runId: stores.sessionBridges.get(targetSessionId)?.getCurrentRunId(),
      });
      return { artifactId: res.artifact.id, handoff: res.handoff };
    }),
  ];
}

export interface AssembleKernelRuntimeOptions {
  readonly stores: KernelStores;
  readonly config: AgentConfig;
  readonly soulPrompt: string;
  readonly buildModels: (credentials: CredentialStore) => Models;
  readonly model: ModelRef;
  readonly selectableModels?: readonly ModelRef[];
  readonly defaultThinkingLevel: ModelThinkingLevel;
  readonly deepModel: ModelRef;
  readonly deepThinkingLevel: ModelThinkingLevel;
  readonly compactionModel: ModelRef;
  readonly compactionThinkingLevel: ModelThinkingLevel;
  readonly hasExplicitCompactionModel?: boolean;
  readonly hasExplicitCompactionThinkingLevel?: boolean;
  readonly explicitNow?: () => number;
  readonly configuredTimezone?: string;
  readonly policy: PolicyGate;
  readonly catalog: ToolCatalog;
  readonly baseTools: readonly ToolRegistration[];
  readonly extensionTools: readonly ToolRegistration[];
  readonly excludeFromRootTools?: ReadonlySet<string>;
  readonly installedExtensions: readonly Extension[];
  // biome-ignore lint/suspicious/noExplicitAny: Pi Durable Task definition variance
  readonly extraCoreTasks?: readonly any[];
  readonly restrictedHosts: ReadonlySet<string>;
  readonly restrictedMcpServers: ReadonlySet<string>;
  readonly restrictedReadRoots: readonly string[];
  readonly resolveMcpServer: (toolName: string) => string | undefined;
  readonly isRestrictedToolCall: (toolName: string, args: Record<string, unknown>) => boolean;
  readonly validateUserInput?: (content: UserInput) => void;
  readonly onApprovalResolved?: (sessionId: string) => Promise<void>;
  readonly onDeepJobComplete?: DeepJobCompleteHandler;
  readonly onWaitNotify?: (event: ProviderWaitNotifyEvent) => void | Promise<void>;
  readonly onModelsReady?: (models: Models) => void;
  readonly onTelemetryHooksReady?: (hooks: TelemetryHookCoordinator) => void;
  readonly onCloseExtra?: () => Promise<void> | void;
  readonly shadowConfig?: ShadowRunnerConfig;
  readonly shadowRandom?: () => number;
  readonly fallbackRates?: Readonly<Record<string, PerMillionTokenRates>>;
  readonly now: () => number;
}

export interface KernelRuntime {
  readonly harness: Harness;
  readonly models: Models;
  readonly rawModels: Models;
  readonly root: Conversation;
  readonly deepWorkerTask: ReturnType<typeof createDeepWorkerTask>;
  readonly telemetryHooks: TelemetryHookCoordinator;
  readonly waitController: ProviderWaitController;
  readonly providerHealth: ProviderHealth;
  readonly shadow?: ShadowRunner;
  readonly allExtensions: readonly Extension[];
  readonly allTools: readonly ToolRegistration[];
  readonly sessionManager: KernelSessionManager;
  readonly directTools: DirectToolExecutor;
  readonly isClosing: () => boolean;
  computeRunUsageForRun(
    sessionId: string,
    runId: string,
    fallback?: {
      fallbackModelId?: string;
      fallbackThinkingLevel?: string;
      fallbackStartedAt?: number;
    },
  ): RunUsagePayload;
  startDeepTask(input: EnqueueDeepJobInput, sessionId?: string): Promise<DeepJobRecord>;
  listDeepJobs(sessionId?: string): Promise<DeepJobRecord[]>;
  registerPendingSpanParent(sessionId: string, parent: TraceSpanParentRef): void;
  getRunTrace(sessionId: string, runId: string): UspRunTraceResponse | null;
  /** Backend-wide usage summary for the last `days` UTC days; shared by USP and `/usage`. */
  getUsageSummary(days: number): UsageSummaryResponse;
  getSessionArtifactLabels(sessionId: string, extra?: ContentLabel): ContentLabel;
  close(): Promise<void>;
}

export async function assembleKernelRuntime(
  options: AssembleKernelRuntimeOptions,
): Promise<KernelRuntime> {
  const { stores, config, policy, catalog, now: nowFn } = options;
  let closing = false;
  let rootRef: Conversation | null = null;
  let modelsRef: Models | null = null;
  let allExtensionsRef: readonly Extension[] = [];
  let allToolsRef: readonly ToolRegistration[] = [];
  let getSessionModelRef: (sessionId: string) => ModelRef = () => options.model;
  let getThinkingLevelRef: (sessionId?: string) => ModelThinkingLevel = () =>
    options.defaultThinkingLevel;
  let onSessionCompactedRef: ((conversationId: ConversationId, summary: string) => void) | null =
    null;

  const getSessionArtifactLabels = (sessionId: string, extra?: ContentLabel): ContentLabel => {
    const conv = stores.sessionConversations.get(sessionId);
    const base = conv
      ? policy.getConversationLabels(conv.id)
      : { integrity: "trusted" as const, confidentiality: "private" as const };
    const effectiveBase: ContentLabel = {
      integrity: base.integrity,
      confidentiality: base.confidentiality === "public" ? "private" : base.confidentiality,
    };
    return extra ? joinContentLabel(effectiveBase, extra) : effectiveBase;
  };

  const deepWorkerConversations = new Map<
    ConversationId,
    { jobId: string; sessionId: string; runId: string; thinkingLevel: ModelThinkingLevel }
  >();

  const computeRunUsageForRun = (
    sessionId: string,
    runId: string,
    fallback: {
      fallbackModelId?: string;
      fallbackThinkingLevel?: string;
      fallbackStartedAt?: number;
    } = {},
  ): RunUsagePayload => {
    const spans = stores.telemetry.queryRunSpans(sessionId, runId);
    return computeRunUsageFromSpans(spans, {
      ...fallback,
      budgetRemainingUsd: stores.spendGuard.getRemainingDailyBudgetUsd(),
      nowMs: nowFn(),
    });
  };

  const envelopeStore = createTurnEnvelopeStore();
  const {
    resolveTurnSourceHosts,
    resolveTurnRunMode,
    resolveTurnOperatorInputText,
    resolveTurnProvenance,
  } = createTurnResolvers({
    envelopeStore,
    isDeepWorkerConversation: (conversationId) => deepWorkerConversations.has(conversationId),
    isScheduleSession: (conversationId) => {
      if (stores.scheduleConversationRunIds.has(conversationId)) return true;
      const sid = stores.resolveSessionIdForConversation(conversationId);
      return stores.sessions.get(sid)?.kind === "schedule";
    },
  });

  const telemetryHooks = new TelemetryHookCoordinator({
    telemetry: stores.telemetry,
    spendGuard: stores.spendGuard,
    resolveConversationMeta: (conversationId) => {
      const deepMeta = deepWorkerConversations.get(conversationId);
      if (deepMeta) {
        return {
          caller: "deep_worker",
          sessionId: deepMeta.sessionId,
          runId: deepMeta.runId,
          deepJobId: deepMeta.jobId,
          thinkingLevel: deepMeta.thinkingLevel,
        };
      }
      const sessionId = stores.resolveSessionIdForConversation(conversationId);
      const sessionRecord = stores.sessions.get(sessionId);
      const caller: TelemetryCaller =
        stores.scheduleConversationRunIds.has(conversationId) || sessionRecord?.kind === "schedule"
          ? "schedule"
          : "main";
      const runId =
        stores.scheduleConversationRunIds.get(conversationId) ??
        stores.sessionBridges.get(sessionId)?.getCurrentRunId() ??
        stores.activeScheduleRunIds.get(sessionId);
      return {
        caller,
        sessionId,
        thinkingLevel: getThinkingLevelRef(sessionId),
        ...(runId ? { runId } : {}),
      };
    },
    resolveMcpServer: options.resolveMcpServer,
    isRestrictedToolCall: (toolName, args) => options.isRestrictedToolCall(toolName, args),
    isRestrictedTurn: async (_conversationId, runtime) => {
      if (options.restrictedHosts.size === 0) return false;
      try {
        const hosts = await resolveTurnSourceHosts(runtime, context);
        return hosts.some((host) => {
          const normalized = host.trim().toLowerCase();
          const bareHost = normalized.startsWith("watch:")
            ? normalized.slice("watch:".length)
            : normalized;
          return options.restrictedHosts.has(normalized) || options.restrictedHosts.has(bareHost);
        });
      } catch {
        return false;
      }
    },
  });
  options.onTelemetryHooksReady?.(telemetryHooks);

  const activeChannels = {
    unharness: config.channels.unharness.enabled,
    telegram: config.channels.telegram.enabled,
  };

  const deepWorkerTask = createDeepWorkerTask({
    deepModel: options.deepModel,
    deepThinkingLevel: options.deepThinkingLevel,
    catalog,
    channels: activeChannels,
    getAgentBindings: () => {
      if (allExtensionsRef.length === 0) throw new Error("Agent extensions not initialized");
      return { extensions: allExtensionsRef, tools: allToolsRef };
    },
    onStart: (started) => {
      const parentSessionId = stores.resolveSessionIdForConversation(started.parentConversationId);
      const deepRunId = `run_deep_${started.id}`;
      stores.transientConversationToSession.set(started.childConversationId, parentSessionId);
      policy.inheritConversationLabels(started.parentConversationId, started.childConversationId);
      deepWorkerConversations.set(started.childConversationId, {
        jobId: started.id,
        sessionId: parentSessionId,
        runId: deepRunId,
        thinkingLevel: started.thinkingLevel,
      });
      const parentSpan = telemetryHooks.getActiveRunParentRef(started.parentConversationId);
      if (parentSpan) {
        telemetryHooks.registerPendingParent(started.childConversationId, {
          parent: parentSpan,
          caller: "deep_worker",
          sessionId: parentSessionId,
          runId: deepRunId,
          deepJobId: started.id,
          thinkingLevel: started.thinkingLevel,
        });
      }
      const modelStr = `${started.model.provider}/${started.model.modelId}`;
      stores.getActiveSubagentsMap(parentSessionId).set(started.id, {
        subagentId: started.id,
        label: started.label,
        tier: "deep",
        model: modelStr,
        startedAt: nowFn(),
      });
      const currentRunId = stores.sessionBridges.get(parentSessionId)?.getCurrentRunId();
      stores.events.emitDurable(
        {
          type: "run.started",
          runId: deepRunId,
          trigger: "event",
          model: modelStr,
        },
        parentSessionId,
      );
      stores.events.emitDurable(
        {
          type: "subagent.started",
          subagentId: started.id,
          label: started.label,
          goal: started.goal,
          tier: "deep",
          model: modelStr,
          ...(currentRunId ? { runId: currentRunId } : {}),
        },
        parentSessionId,
      );
    },
    onComplete: async (completion) => {
      const parentSessionId = stores.resolveSessionIdForConversation(
        completion.parentConversationId,
      );
      const deepRunId = `run_deep_${completion.id}`;
      telemetryHooks.closeActiveRun(
        completion.childConversationId,
        completion.status === "completed" ? undefined : completion.error,
      );
      const deepUsage = computeRunUsageForRun(parentSessionId, deepRunId, {
        fallbackModelId: providerHealth.answeringModel(completion.model).modelId,
        fallbackThinkingLevel: completion.thinkingLevel,
      });
      stores.transientConversationToSession.delete(completion.childConversationId);
      deepWorkerConversations.delete(completion.childConversationId);
      stores.getActiveSubagentsMap(parentSessionId).delete(completion.id);
      const rawSummary =
        completion.status === "completed"
          ? `Completed: ${completion.label}`
          : `Failed: ${completion.label} — ${completion.error ?? "unknown error"}`;
      stores.events.emitDurable(
        {
          type: "subagent.completed",
          subagentId: completion.id,
          label: completion.label,
          status: completion.status === "completed" ? "ok" : "error",
          summary: rawSummary.length > 600 ? `${rawSummary.slice(0, 599)}…` : rawSummary,
        },
        parentSessionId,
      );
      stores.events.emitDurable(
        {
          type: "run.finished",
          runId: deepRunId,
          status:
            completion.status === "budget_exceeded"
              ? "budget_exceeded"
              : completion.status === "completed"
                ? "completed"
                : "failed",
          usage: deepUsage,
          ...(completion.error ? { error: completion.error } : {}),
        },
        parentSessionId,
      );
      const messageBody =
        completion.status === "completed"
          ? `**${completion.label}**\n\n${completion.text ?? "(No output returned.)"}`
          : `**${completion.label}** failed: ${completion.error ?? "unknown error"}`;
      const childArtifacts = stores.childConversationArtifactIds.get(
        completion.childConversationId,
      );
      stores.childConversationArtifactIds.delete(completion.childConversationId);
      await stores.emitAssistantMessageWithDrafts({
        messageId: `msg_deep_${randomUUID().slice(0, 8)}`,
        origin: "proactive",
        source: `deep:${completion.id}`,
        text: messageBody,
        sessionId: parentSessionId,
        artifactIds: childArtifacts,
      });
      if (options.onDeepJobComplete) {
        await options.onDeepJobComplete(completion);
      }
    },
    onAbort: (aborted) => {
      const parentSessionId = stores.resolveSessionIdForConversation(aborted.parentConversationId);
      const deepRunId = `run_deep_${aborted.id}`;
      if (aborted.childConversationId) {
        telemetryHooks.closeActiveRun(aborted.childConversationId, "Aborted", { canceled: true });
        stores.transientConversationToSession.delete(aborted.childConversationId);
        deepWorkerConversations.delete(aborted.childConversationId);
      }
      const deepUsage = computeRunUsageForRun(parentSessionId, deepRunId, {
        fallbackModelId: providerHealth.answeringModel(options.deepModel).modelId,
        fallbackThinkingLevel: options.deepThinkingLevel,
      });
      stores.getActiveSubagentsMap(parentSessionId).delete(aborted.id);
      stores.events.emitDurable(
        {
          type: "subagent.completed",
          subagentId: aborted.id,
          label: aborted.label,
          status: "canceled",
          summary: `Aborted: ${aborted.label}`,
        },
        parentSessionId,
      );
      stores.events.emitDurable(
        {
          type: "run.finished",
          runId: deepRunId,
          status: "stopped",
          usage: deepUsage,
        },
        parentSessionId,
      );
    },
    recordPassiveResult: async ({
      jobId,
      label,
      status,
      summary,
      timestamp,
      parentConversationId,
      childConversationId,
    }) => {
      if (closing) return;
      const parentSessionId = stores.resolveSessionIdForConversation(parentConversationId);
      const targetConv = stores.sessionConversations.get(parentSessionId) ?? rootRef;
      if (!targetConv) return;
      policy.inheritConversationLabels(childConversationId, targetConv.id);
      const prefix =
        status === "completed"
          ? `[Background deep task completed: "${label}" (${jobId}) — result already delivered to user]`
          : `[Background deep task failed: "${label}" (${jobId}) — error already delivered to user]`;
      await targetConv.submit(
        {
          type: "write",
          requestId: `deep-result:${jobId}`,
          entry: {
            kind: "agent.deep_result",
            model: [{ role: "user", content: `${prefix}\n${summary}`, timestamp }],
          },
        },
        context,
      );
    },
  });

  const deepWorkerTools = createDeepWorkerTools(deepWorkerTask, catalog, {
    model: options.deepModel,
    thinkingLevel: options.deepThinkingLevel,
    now: nowFn,
  });

  const coreTools = [...options.baseTools, ...deepWorkerTools];
  const allTools = [...coreTools, ...options.extensionTools];
  allToolsRef = allTools;
  const allToolsByName = new Map<string, ToolRegistration>(allTools.map((t) => [t.name, t]));
  policy.setTools(allToolsByName);
  const rootTools =
    options.excludeFromRootTools && options.excludeFromRootTools.size > 0
      ? allTools.filter((t) => !options.excludeFromRootTools?.has(t.name))
      : allTools;

  const routingInstructions = buildRoutingInstructions({ catalog, channels: activeChannels });

  const configuredTimezone =
    options.configuredTimezone?.trim() || resolveConfiguredTimezone(config);

  const compactionHook = createCompactionHook({
    getModels: () => modelsRef,
    modelRef: options.compactionModel,
    thinkingLevel: options.compactionThinkingLevel,
    now: nowFn,
    telemetry: stores.telemetry,
    spendGuard: stores.spendGuard,
    getParentSpan: (conversationId) => telemetryHooks.getActiveRunParentRef(conversationId),
    resolveSessionId: (conversationId) => stores.resolveSessionIdForConversation(conversationId),
    onCompacted: (conversationId, summary) => {
      onSessionCompactedRef?.(conversationId, summary);
    },
  });

  const volatileEnvelopeHook = createVolatileEnvelopeHook({
    envelopeStore,
    resolveSessionId: (conversationId) => stores.conversationToSession.get(conversationId),
    lookupSubmission: (submissionId, hookContext) =>
      stores.store.storage.submission(submissionId, hookContext),
    configuredTimezone,
    now: nowFn,
  });

  let rawModelsRef: Models | null = null;
  const shadowRunner = options.shadowConfig
    ? new ShadowRunner({
        db: stores.store.appDb,
        telemetry: stores.telemetry,
        getModels: () => {
          if (!rawModelsRef) throw new Error("Shadow runner models not initialized");
          return rawModelsRef;
        },
        config: options.shadowConfig,
        resolveToolLabel: (toolName, args) => policy.getToolLabel(toolName, args).label,
        resolveConversationMeta: (conversationId) => {
          if (stores.scheduleConversationRunIds.has(conversationId)) {
            return {
              caller: "schedule",
              sessionId: stores.resolveSessionIdForConversation(conversationId),
              runId: stores.scheduleConversationRunIds.get(conversationId),
            };
          }
          if (stores.transientConversationToSession.has(conversationId)) {
            return {
              caller: "deep_worker",
              sessionId: stores.transientConversationToSession.get(conversationId),
            };
          }
          const sessionId = stores.resolveSessionIdForConversation(conversationId);
          return {
            caller: "main",
            provider: getSessionModelRef(sessionId).provider,
            sessionId,
            runId: stores.sessionBridges.get(sessionId)?.getCurrentRunId(),
          };
        },
        fallbackRates: options.fallbackRates,
        random: options.shadowRandom,
        now: nowFn,
      })
    : undefined;
  shadowRunner?.pruneRetention(nowFn());

  // Schedules run on the deep model or on the main session's, so sessions cover them.
  const providerHealth = new ProviderHealth(
    stores.store.appDb,
    (provider) =>
      options.model.provider === provider ||
      options.deepModel.provider === provider ||
      stores.sessions
        .list({ includeArchived: true })
        .some((record) => getSessionModelRef(record.id).provider === provider),
    resolveFallbackModelRefs(config.models.fallbacks),
    nowFn,
  );

  const coreExtension = defineExtension({
    name: "agent",
    tools: coreTools,
    tasks: [deepWorkerTask, ...(options.extraCoreTasks ?? [])],
    hooks: [
      telemetryHooks.createSpendGuardToolHook(),
      policy.createHook({
        resolveSourceHosts: resolveTurnSourceHosts,
        resolveSessionId: (runtime) =>
          stores.resolveSessionIdForConversation(runtime.conversationId),
        resolveRunMode: resolveTurnRunMode,
        resolveOperatorInputText: resolveTurnOperatorInputText,
        resolveTurnProvenance,
      }),
      telemetryHooks.createTelemetryToolHook(),
      volatileEnvelopeHook,
      telemetryHooks.createGenerationHook(),
      providerHealth.createGenerationHook(),
      ...(shadowRunner ? [shadowRunner.createGenerationHook(), shadowRunner.createToolHook()] : []),
      compactionHook,
    ],
    sections: createKernelPromptSections({
      soulPrompt: options.soulPrompt,
      routingInstructions,
    }),
  });

  const registry = createRegistry();
  registry.install(coreExtension);
  for (const ext of options.installedExtensions) {
    registry.install(ext);
  }
  const allExtensions = registry.snapshot().installed();
  allExtensionsRef = allExtensions;

  const waitController = new ProviderWaitController({
    db: stores.store.appDb,
    bus: stores.events,
    config: config.models.wait,
    sessionId: DEFAULT_SESSION_ID,
    now: nowFn,
    isClosing: () => closing,
    getActiveRun: () => {
      for (const [sid, bridge] of stores.sessionBridges.entries()) {
        const run = bridge.getCurrentRun();
        if (run) return { sessionId: sid, runId: run.runId, trigger: run.trigger };
      }
      return undefined;
    },
    onWaitNotify: options.onWaitNotify,
  });

  let harness: Harness;
  let models: Models;
  let rawModels: Models;
  const autoTitleAbort = new AbortController();
  const shouldRunLlmAutoTitle =
    Boolean(options.hasExplicitCompactionModel) || options.compactionModel.provider !== "faux";

  try {
    // A shadow run measures its own candidate, so no backup stands in for it.
    rawModelsRef = providerHealth.observe(options.buildModels(stores.store.credentials));
    rawModels = providerHealth.withBackup(rawModelsRef);
    models = stores.spendGuard.wrapModels(waitController.wrapModels(rawModels));
    modelsRef = models;
    options.onModelsReady?.(models);

    const selected = models.getModel(options.model.provider, options.model.modelId);
    if (!selected || !getSupportedThinkingLevels(selected).includes(options.defaultThinkingLevel)) {
      throw new Error("Unsupported model or thinking level");
    }
    const selectedDeep = models.getModel(options.deepModel.provider, options.deepModel.modelId);
    if (
      !selectedDeep ||
      !getSupportedThinkingLevels(selectedDeep).includes(options.deepThinkingLevel)
    ) {
      throw new Error("Unsupported deep model or thinking level");
    }
    const selectedCompaction = models.getModel(
      options.compactionModel.provider,
      options.compactionModel.modelId,
    );
    if (
      !selectedCompaction ||
      (options.hasExplicitCompactionThinkingLevel &&
        !getSupportedThinkingLevels(selectedCompaction).includes(options.compactionThinkingLevel))
    ) {
      throw new Error("Unsupported compaction model or thinking level");
    }
    harness = await Harness.open(
      stores.store.storage,
      {
        models,
        registry,
        now: options.explicitNow,
        settings: {
          extensions: allExtensions,
          retry: config.models.wait.enabled ? { enabled: false, maxRetries: 0 } : { maxRetries: 1 },
          compaction: {
            enabled: true,
            keepRecentTokens: config.context.keep_recent_tokens,
          },
          steeringMode: "all",
          followUpMode: "all",
        },
      },
      context,
    );
  } catch (error) {
    closing = true;
    clearInterval(stores.telemetryRetentionTimer);
    autoTitleAbort.abort();
    waitController.dispose();
    await options.onCloseExtra?.();
    await stores.store.storage.close(context);
    await stores.store.release();
    throw error;
  }

  try {
    const defaultTitle = config.channels.unharness.display_name || "Personal Assistant";
    const existingMain = stores.sessions.get(DEFAULT_SESSION_ID);

    const root = await harness.root(context, {
      agent: {
        model: options.model,
        thinkingLevel: options.defaultThinkingLevel,
        extensions: allExtensions,
        tools: rootTools,
      },
    });
    rootRef = root;

    const sessionManager = createKernelSessionManager({
      harness,
      root,
      models,
      rawModels,
      model: options.model,
      selectableModels: options.selectableModels,
      defaultThinkingLevel: options.defaultThinkingLevel,
      compactionModel: options.compactionModel,
      defaultTitle,
      sourceBackendId: config.channels.unharness.backend_id,
      contextConfig: config.context,
      allExtensions,
      rootTools,
      sessions: stores.sessions,
      events: stores.events,
      artifacts: stores.artifacts,
      policy,
      questions: stores.questions,
      telemetry: stores.telemetry,
      spendGuard: stores.spendGuard,
      telemetryHooks,
      waitController,
      providerHealth,
      envelopeStore,
      restrictedHosts: options.restrictedHosts,
      restrictedMcpServers: options.restrictedMcpServers,
      restrictedReadRoots: options.restrictedReadRoots,
      sessionConversations: stores.sessionConversations,
      conversationToSession: stores.conversationToSession,
      sessionBridges: stores.sessionBridges,
      activeSubagentsBySession: stores.activeSubagentsBySession,
      activeScheduleRunIds: stores.activeScheduleRunIds,
      scheduleConversationRunIds: stores.scheduleConversationRunIds,
      childConversationArtifactIds: stores.childConversationArtifactIds,
      shouldRunLlmAutoTitle,
      autoTitleAbort,
      isClosing: () => closing,
      withdrawOpenQuestions: stores.withdrawOpenQuestions,
      computeRunUsageForRun,
      validateUserInput: options.validateUserInput,
      now: nowFn,
    });
    getSessionModelRef = sessionManager.getModel;
    getThinkingLevelRef = sessionManager.getThinkingLevel;
    onSessionCompactedRef = sessionManager.onSessionCompacted;

    const effectiveMainModel = sessionManager.resolveSessionModel(existingMain);
    const effectiveMainThinking = sessionManager.resolveSessionThinkingLevel(
      existingMain,
      effectiveMainModel,
    );
    await root.configure(
      {
        model: effectiveMainModel,
        thinkingLevel: effectiveMainThinking,
        extensions: allExtensions,
        tools: rootTools,
      },
      context,
    );
    const mainRecord = stores.sessions.ensureMain(root.id, defaultTitle, nowFn());
    if (mainRecord.model && !modelRefsEqual(mainRecord.model, effectiveMainModel)) {
      stores.sessions.setModel(DEFAULT_SESSION_ID, null, nowFn());
    }
    if (mainRecord.thinkingLevel && mainRecord.thinkingLevel !== effectiveMainThinking) {
      stores.sessions.setThinkingLevel(DEFAULT_SESSION_ID, effectiveMainThinking, nowFn());
    }
    stores.sessionConversations.set(DEFAULT_SESSION_ID, root);
    stores.conversationToSession.set(root.id, DEFAULT_SESSION_ID);
    await sessionManager.attachSessionBridge(DEFAULT_SESSION_ID, root.id);

    // Reopen all persisted secondary sessions and attach their durable PiEventBridges.
    for (const rec of stores.sessions.list({ includeArchived: true })) {
      if (rec.id === DEFAULT_SESSION_ID) continue;
      const conv = await harness.conversation(rec.conversationId, context);
      if (!conv) continue;
      const effectiveModel = sessionManager.resolveSessionModel(rec);
      if (rec.model && !modelRefsEqual(rec.model, effectiveModel)) {
        stores.sessions.setModel(rec.id, null, nowFn());
      }
      const effectiveThinking = sessionManager.resolveSessionThinkingLevel(rec, effectiveModel);
      if (rec.thinkingLevel && rec.thinkingLevel !== effectiveThinking) {
        stores.sessions.setThinkingLevel(rec.id, effectiveThinking, nowFn());
      }
      if (!rec.archived) {
        await conv.configure(
          {
            model: effectiveModel,
            thinkingLevel: effectiveThinking,
            extensions: allExtensions,
            tools: rootTools,
          },
          context,
        );
      }
      stores.sessionConversations.set(rec.id, conv);
      stores.conversationToSession.set(conv.id, rec.id);
      await sessionManager.attachSessionBridge(rec.id, conv.id);
      // Archive any legacy BL-88 "Inbox Digests" session now that digests execute ephemerally
      // and deliver into the default Personal Assistant session.
      if (
        rec.id === "sched_inbox_digest" &&
        rec.kind === "schedule" &&
        rec.scheduleId === "inbox_digest" &&
        !rec.archived
      ) {
        await sessionManager.archiveSession(rec.id);
      }
    }

    stores.events.setSnapshotStateProvider((sessionId) => ({
      pendingApprovals: policy.listPending(nowFn(), sessionId),
      openQuestions: stores.questions.listOpen(sessionId, nowFn()),
      activeRuns: stores.sessionBridges.get(sessionId)?.getActiveRuns() ?? [],
      activeSubagents: [...(stores.activeSubagentsBySession.get(sessionId)?.values() ?? [])],
    }));

    const directTools = createDirectToolExecutor({
      policy,
      events: stores.events,
      artifacts: stores.artifacts,
      toolsByName: allToolsByName,
      getConversation: (sessionId) => stores.sessionConversations.get(sessionId) ?? root,
      getSessionArtifactLabels,
      askForFallbackTool: (requestId, prompt, sessionId) =>
        sessionManager.ask(requestId, prompt, "followUp", { sessionId }),
      onApprovalResolved: options.onApprovalResolved,
      now: nowFn,
    });

    harness.resume();

    return {
      harness,
      models,
      rawModels,
      root,
      deepWorkerTask,
      telemetryHooks,
      waitController,
      providerHealth,
      ...(shadowRunner ? { shadow: shadowRunner } : {}),
      allExtensions,
      allTools,
      sessionManager,
      directTools,
      isClosing: () => closing,
      computeRunUsageForRun,
      startDeepTask: (input, sessionId = DEFAULT_SESSION_ID) =>
        enqueueDeepJob(sessionManager.getSessionConversation(sessionId), deepWorkerTask, input, {
          model: options.deepModel,
          thinkingLevel: options.deepThinkingLevel,
          now: nowFn,
        }),
      listDeepJobs: (sessionId = DEFAULT_SESSION_ID) =>
        listDeepJobs(sessionManager.getSessionConversation(sessionId)),
      registerPendingSpanParent: (sessionId: string, parent: TraceSpanParentRef) => {
        const conv = stores.sessionConversations.get(sessionId) ?? root;
        telemetryHooks.registerPendingParent(conv.id, {
          parent,
          sessionId,
        });
      },
      getRunTrace: (sessionId: string, runId: string) => {
        const spans = stores.telemetry.queryRunSpans(sessionId, runId);
        if (spans.length === 0) return null;
        return buildUspRunTraceResponse({
          runId,
          spans,
          sessionTouchedRestrictedHost: stores.telemetry.sessionTouchedRestrictedHost(sessionId),
          redactor: {
            restrictedHosts: options.restrictedHosts,
            restrictedMcpServers: options.restrictedMcpServers,
            restrictedReadRoots: options.restrictedReadRoots,
          },
          fallbackModelId: sessionManager.getModel(sessionId).modelId,
          fallbackThinkingLevel: sessionManager.getThinkingLevel(sessionId),
          budgetRemainingUsd: stores.spendGuard.getRemainingDailyBudgetUsd(),
          nowMs: nowFn(),
        });
      },
      getUsageSummary: (days: number) => {
        const nowMs = nowFn();
        return buildUsageSummary({
          db: stores.store.appDb,
          days,
          retentionDays: config.budgets.telemetry.retention_days,
          nowMs,
          sessions: new Map(
            stores.sessions.list({ includeArchived: true }).map((s) => [s.id, s.title]),
          ),
          redactor: {
            restrictedHosts: options.restrictedHosts,
            restrictedMcpServers: options.restrictedMcpServers,
            restrictedReadRoots: options.restrictedReadRoots,
          },
          budgets: [
            ...stores.spendGuard.getDailyBudgetUsage(nowMs),
            ...(shadowRunner?.isEnabled()
              ? shadowRunner.spendGuard
                  .getDailyBudgetUsage(nowMs)
                  .filter((b) => b.key === "daily_usd")
                  .map((b) => ({ ...b, key: "shadow_daily_usd" as const }))
              : []),
          ],
        });
      },
      getSessionArtifactLabels,
      async close() {
        closing = true;
        providerHealth.close();
        clearInterval(stores.telemetryRetentionTimer);
        autoTitleAbort.abort();
        for (const bridge of stores.sessionBridges.values()) {
          await bridge.stop().catch(() => {});
        }
        stores.sessionBridges.clear();
        for (const conv of stores.sessionConversations.values()) {
          telemetryHooks.closeActiveRun(conv.id);
          shadowRunner?.cancelPrimaryTurn(conv.id);
        }
        shadowRunner?.close();
        await harness.close(context);
        waitController.dispose();
        await options.onCloseExtra?.();
        await stores.store.release();
      },
    };
  } catch (error) {
    closing = true;
    clearInterval(stores.telemetryRetentionTimer);
    autoTitleAbort.abort();
    for (const bridge of stores.sessionBridges.values()) {
      await bridge.stop().catch(() => {});
    }
    stores.sessionBridges.clear();
    await harness.close(context);
    waitController.dispose();
    await options.onCloseExtra?.();
    await stores.store.release();
    throw error;
  }
}
