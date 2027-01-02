import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { Conversation, Harness, ModelRef, UserInput } from "@earendil-works/pi-durable";
import type { UsageSummaryResponse } from "@unharness/protocol";
import type { ArtifactStore } from "../artifacts/store.ts";
import type { ContextStats } from "../context.ts";
import type { DeepJobRecord, EnqueueDeepJobInput } from "../deep-worker.ts";
import type { SessionEventBus } from "../events/bus.ts";
import { DEFAULT_SESSION_ID, type RunWaitState } from "../events/types.ts";
import type { ApprovalRecord, PolicyGate } from "../policy/gate.ts";
import type { ProviderHealth } from "../provider-health.ts";
import type {
  CreateQuestionInput,
  QuestionRecord,
  QuestionRequestHandler,
  QuestionStore,
} from "../questions/store.ts";
import type { AgentSessionRecord, SessionRegistry } from "../sessions.ts";
import type { ShadowRunner } from "../shadow/runner.ts";
import type { OwnedStore } from "../storage/store.ts";
import type { SpendGuard } from "../telemetry/spend-guard.ts";
import type { SqliteTelemetryContext, TraceSpanParentRef } from "../telemetry/sqlite-adapter.ts";
import type { UspRunTraceResponse } from "../telemetry/usp-traces.ts";
import type { ResolveAllApprovalsResult, ResolveApprovalResult } from "./direct-tools.ts";
import type { KernelRuntime, KernelStores } from "./runtime.ts";
import type {
  ArchiveSessionResult,
  CompactResult,
  CreateAgentSessionInput,
  CreateHandoffInput,
  CreateHandoffResult,
  KernelSessionManager,
  SessionChangeListener,
  SetSessionModelResult,
  SetThinkingLevelMeta,
  SubmitOptions,
} from "./sessions.ts";

export interface KernelService {
  readonly harness: Harness;
  readonly models: Models;
  readonly providerHealth: ProviderHealth;
  readonly root: Conversation;
  readonly sessions: SessionRegistry;
  readonly store: OwnedStore;
  readonly events: SessionEventBus;
  readonly artifacts: ArtifactStore;
  readonly policy: PolicyGate;
  readonly questions: QuestionStore;
  readonly telemetry: SqliteTelemetryContext;
  readonly spendGuard: SpendGuard;
  readonly shadow?: ShadowRunner;
  registerPendingSpanParent(sessionId: string, parent: TraceSpanParentRef): void;
  getRunTrace(sessionId: string, runId: string): UspRunTraceResponse | null;
  getUsageSummary(days: number): UsageSummaryResponse;
  readonly soulPrompt: string;
  readonly restrictedHosts: ReadonlySet<string>;
  readonly model: ModelRef;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly deepModel: ModelRef;
  readonly deepThinkingLevel: ModelThinkingLevel;
  readonly compactionModel: ModelRef;
  readonly compactionThinkingLevel: ModelThinkingLevel;
  readonly registeredToolNames: readonly string[];
  listSessions(options?: { includeArchived?: boolean }): AgentSessionRecord[];
  getSession(sessionId: string): AgentSessionRecord | null;
  createSession(input?: CreateAgentSessionInput): Promise<AgentSessionRecord>;
  renameSession(sessionId: string, title: string): AgentSessionRecord;
  resetSessionTitle(sessionId: string): AgentSessionRecord;
  archiveSession(sessionId: string): Promise<ArchiveSessionResult>;
  restoreSession(sessionId: string): AgentSessionRecord;
  deleteSession(sessionId: string): Promise<void>;
  onSessionChange(listener: SessionChangeListener): () => void;
  getSelectableModels(): readonly ModelRef[];
  getModel(sessionId?: string): ModelRef;
  setModel(
    model: ModelRef,
    sessionId?: string,
    meta?: SetThinkingLevelMeta,
  ): Promise<SetSessionModelResult>;
  getThinkingLevel(sessionId?: string): ModelThinkingLevel;
  getSupportedThinkingLevelsForModel(model: ModelRef): readonly ModelThinkingLevel[];
  getSupportedThinkingLevels(sessionId?: string): readonly ModelThinkingLevel[];
  setThinkingLevel(
    level: ModelThinkingLevel,
    sessionId?: string,
    meta?: SetThinkingLevelMeta,
  ): Promise<void>;
  startDeepTask(input: EnqueueDeepJobInput, sessionId?: string): Promise<DeepJobRecord>;
  listDeepJobs(sessionId?: string): Promise<DeepJobRecord[]>;
  recordProactiveAlert(input: {
    messageId: string;
    source: string;
    title: string;
    body: string;
    timestamp?: number;
  }): Promise<void>;
  submit(
    requestId: string,
    content: UserInput,
    whenBusy?: "followUp" | "steer",
    options?: SubmitOptions,
  ): ReturnType<Conversation["submit"]>;
  waitForReply: KernelSessionManager["waitForReply"];
  ask(
    requestId: string,
    content: UserInput,
    whenBusy?: "followUp" | "steer",
    options?: SubmitOptions,
  ): Promise<string | null>;
  contextStats(sessionId?: string): Promise<ContextStats>;
  resetContext(handoff?: string, sessionId?: string): Promise<void>;
  compactContext(instructions?: string, sessionId?: string): Promise<CompactResult>;
  createHandoff(input?: CreateHandoffInput): Promise<CreateHandoffResult>;
  resolveApproval(id: string, decision: "approved" | "denied"): Promise<ResolveApprovalResult>;
  executeApproved(approval: ApprovalRecord): Promise<ResolveApprovalResult>;
  resolveAllApprovals(
    decision: "approved" | "denied",
    sessionId?: string,
  ): Promise<ResolveAllApprovalsResult>;
  setQuestionRequestHandler(handler?: QuestionRequestHandler): void;
  askQuestion(input: CreateQuestionInput): Promise<QuestionRecord>;
  expireQuestions(nowMs?: number): QuestionRecord[];
  withdrawOpenQuestions(sessionId?: string): QuestionRecord[];
  getActiveWait(sessionId?: string): RunWaitState | null;
  getActiveWaitEntries(): ReadonlyArray<{
    sessionId: string;
    runId?: string;
    wait: RunWaitState;
  }>;
  retryWaitNow(runId?: string, sessionId?: string): boolean;
  stop(background?: boolean, sessionId?: string): Promise<void>;
  usage(): ReturnType<Harness["usage"]>;
  close(): Promise<void>;
}

export interface KernelServiceFacadeInput {
  readonly stores: KernelStores;
  readonly runtime: KernelRuntime;
  readonly policy: PolicyGate;
  readonly soulPrompt: string;
  readonly restrictedHosts: ReadonlySet<string>;
  readonly model: ModelRef;
  readonly deepModel: ModelRef;
  readonly deepThinkingLevel: ModelThinkingLevel;
  readonly compactionModel: ModelRef;
  readonly compactionThinkingLevel: ModelThinkingLevel;
}

export function createKernelServiceFacade(input: KernelServiceFacadeInput): KernelService {
  const { stores, runtime } = input;
  const { sessionManager, directTools } = runtime;

  return {
    harness: runtime.harness,
    models: runtime.models,
    root: runtime.root,
    sessions: stores.sessions,
    store: stores.store,
    events: stores.events,
    artifacts: stores.artifacts,
    policy: input.policy,
    questions: stores.questions,
    telemetry: stores.telemetry,
    spendGuard: stores.spendGuard,
    ...(runtime.shadow ? { shadow: runtime.shadow } : {}),
    registerPendingSpanParent: runtime.registerPendingSpanParent,
    getRunTrace: runtime.getRunTrace,
    getUsageSummary: runtime.getUsageSummary,
    soulPrompt: input.soulPrompt,
    restrictedHosts: input.restrictedHosts,
    model: input.model,
    get thinkingLevel() {
      return sessionManager.getThinkingLevel(DEFAULT_SESSION_ID);
    },
    deepModel: input.deepModel,
    deepThinkingLevel: input.deepThinkingLevel,
    compactionModel: input.compactionModel,
    compactionThinkingLevel: input.compactionThinkingLevel,
    registeredToolNames: runtime.allTools.map((t) => t.name),
    listSessions: (opts) => stores.sessions.list(opts),
    getSession: (sessionId) => stores.sessions.get(sessionId),
    createSession: sessionManager.createSession,
    renameSession: sessionManager.renameSession,
    resetSessionTitle: sessionManager.resetSessionTitle,
    archiveSession: sessionManager.archiveSession,
    restoreSession: sessionManager.restoreSession,
    deleteSession: sessionManager.deleteSession,
    onSessionChange: sessionManager.onSessionChange,
    getSelectableModels: sessionManager.getSelectableModels,
    getModel: sessionManager.getModel,
    setModel: sessionManager.setModel,
    getThinkingLevel: sessionManager.getThinkingLevel,
    getSupportedThinkingLevelsForModel: sessionManager.getSupportedThinkingLevelsForModel,
    getSupportedThinkingLevels: sessionManager.getSupportedThinkingLevels,
    setThinkingLevel: sessionManager.setThinkingLevel,
    startDeepTask: runtime.startDeepTask,
    listDeepJobs: runtime.listDeepJobs,
    recordProactiveAlert: sessionManager.recordProactiveAlert,
    submit: sessionManager.submit,
    waitForReply: sessionManager.waitForReply,
    ask: sessionManager.ask,
    contextStats: sessionManager.contextStats,
    resetContext: sessionManager.resetContext,
    compactContext: sessionManager.compactContext,
    createHandoff: sessionManager.createHandoff,
    resolveApproval: directTools.resolveApproval,
    executeApproved: directTools.executeApproved,
    resolveAllApprovals: directTools.resolveAllApprovals,
    setQuestionRequestHandler: stores.setQuestionRequestHandler,
    askQuestion: stores.askQuestion,
    expireQuestions: stores.expireQuestions,
    withdrawOpenQuestions: stores.withdrawOpenQuestions,
    getActiveWait: (sessionId?: string) => runtime.waitController.getActiveWait(sessionId),
    getActiveWaitEntries: () => runtime.waitController.getActiveWaitEntries(),
    providerHealth: runtime.providerHealth,
    retryWaitNow: (runId?: string, sessionId?: string) =>
      runtime.waitController.retryNow(runId, sessionId),
    stop: (background = false, sessionId = DEFAULT_SESSION_ID) =>
      sessionManager.stopSession(background, sessionId),
    usage: () => runtime.harness.usage(context),
    close: runtime.close,
  };
}
