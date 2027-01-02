import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { CredentialStore, Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ConversationId, Harness, ModelRef } from "@earendil-works/pi-durable";
import type { DraftSender } from "./artifacts/draft-tool.ts";
import type { ArtifactStoreOptions } from "./artifacts/store.ts";
import {
  type AcknowledgeEscalationsResult,
  acknowledgeEscalations,
  createEscalationTask,
  type EscalationRecord,
  listEscalations,
  type ScheduleEscalationInput,
  scheduleEscalation,
} from "./channels/escalation.ts";
import { LiveVoiceUsageStore } from "./channels/live-voice.ts";
import { validateUserInput } from "./channels/media.ts";
import { TellNotifier } from "./channels/tell.ts";
import type { VisualSender } from "./channels/visuals.ts";
import { adaptToolRegistrationsForCodemode } from "./codemode/query-tools.ts";
import { bindReadOnlyCodemodeTools } from "./codemode/runner.ts";
import {
  type AgentConfig,
  AgentConfigSchema,
  collectHostTrustProfiles,
  collectRestrictedHosts,
  listHostTrustProfiles,
  loadSoulPrompt,
  resolveHostTrustProfile,
} from "./config.ts";
import { type DeepJobCompleteHandler, type DeepJobRecord, listDeepJobs } from "./deep-worker.ts";
import type { SessionEventRetentionOptions } from "./events/bus.ts";
import { DEFAULT_SESSION_ID } from "./events/types.ts";
import {
  AGENT_EXTENSIONS,
  collectExtensionOperatorDestinations,
  collectExtensionRestrictedReadRoots,
  collectExtensionSkills,
  collectExtensionWorkerOnlyToolNames,
  getExtensionStatusSummary,
  instantiateAgentExtensions,
} from "./extensions/registry.ts";
import { FollowupStore } from "./followups/store.ts";
// Deliberate composition-root extension wiring: AgentService exposes these runtime handles
// directly to main.ts, channels, and inbox (memory, watch, herdr, skills, reminders, schedules,
// reader, and remote MCP). All config selection, status summaries, and domain store/task
// construction stay inside the owning extension modules.
import {
  AutopilotApprovals,
  ClaudeApprovalBroker,
  createHerdrFleet,
  createHerdrRuns,
  createHerdrRuntime,
  type Fleet,
  type HerdrClient,
  type HerdrWatcher,
  type HostTool,
  ReturnBrief,
  RunReporter,
  RunStore,
  type Runs,
  resolveHostTool,
  type WatchAlertHandler,
} from "./herdr/extension.ts";
import { DeskPresenceTracker, SupervisionController } from "./inbox/presence.ts";
import type { ResolveAllApprovalsResult, ResolveApprovalResult } from "./kernel/direct-tools.ts";
import { createKernelServiceFacade, type KernelService } from "./kernel/facade.ts";
import {
  extractSourceHostFromTurn,
  extractSourceHostsFromTurn,
  RUNTIME_SAFETY_INSTRUCTIONS,
} from "./kernel/prefix.ts";
import {
  assembleKernelRuntime,
  createBaseKernelTools,
  type KernelRuntime,
  openKernelStores,
  saveToolArtifact,
} from "./kernel/runtime.ts";
import type {
  ArchiveSessionResult,
  CompactResult,
  CreateAgentSessionInput,
  CreateHandoffInput,
  CreateHandoffResult,
  ReplyResult,
  SessionChangeEvent,
  SessionChangeListener,
  SetSessionModelResult,
  SetThinkingLevelMeta,
  SubmitOptions,
} from "./kernel/sessions.ts";
import { bunCommandRunner, type CommandRunner } from "./macos/runner.ts";
import { openMcpAuthStore } from "./mcp/auth.ts";
import { collectMcpApprovalTools, openMcpBridge, resolveMcpToolPolicy } from "./mcp/bridge.ts";
import { getMcpRemoteServers } from "./mcp/config.ts";
import { createMcpRemoteExtensions } from "./mcp/extension.ts";
import {
  createMemoryRuntime,
  type MemoryHygieneProposal,
  type MemoryStore,
  type TranscriptIndex,
} from "./memory/extension.ts";
import {
  resolveFallbackModelRefs,
  resolveModelSelection,
  resolveSelectableModels,
} from "./models.ts";
import {
  type ApprovalRequestHandler,
  buildApprovalProvenance,
  PolicyGate,
  type RunActionCall,
  resolveApprovalRisk,
} from "./policy/gate.ts";
import { buildPolicyLabelOverrides, type ContentLabel, joinContentLabel } from "./policy/labels.ts";
import { formatProviderAlert } from "./provider-health.ts";
import type { ProviderWaitNotifyEvent } from "./provider-wait.ts";
import type { QuestionRequestHandler } from "./questions/store.ts";
import { type BoundExtractHelper, createReaderExtractHelper } from "./reader/extension.ts";
import {
  createReminderTask,
  type ReminderNotifyFn,
  scheduleReminder,
} from "./reminders-extension.ts";
import {
  type CreateScheduleInput,
  createSchedule,
  createScheduleTask,
  deleteSchedule,
  listSchedules,
  pauseSchedule,
  resumeSchedule,
  runScheduleNow,
  type ScheduleRecord,
  type ScheduleRunHandler,
  ScheduleStateStore,
  type UpdateScheduleInput,
  updateSchedule,
} from "./schedules/extension.ts";
import type { ShadowRunnerConfig } from "./shadow/runner.ts";
import {
  createSkillsRuntime,
  formatSkillScriptEscalationPrompt,
  listSkillScriptStatuses,
  type SkillScriptRunOutcome,
  type SkillScriptStatusEntry,
  type SkillScriptStore,
  type StartedSkillScriptRun,
  type StartSkillScriptOptions,
  startSkillScriptRun,
} from "./skills/extension.ts";
import type { ServiceConfigSummary, SystemToolsOptions } from "./system/tools.ts";
import type { PerMillionTokenRates } from "./telemetry/conventions.ts";
import type { TelemetryHookCoordinator } from "./telemetry/hooks.ts";
import {
  buildToolCatalog,
  computeToolSchemaSizeReport,
  saveToolSchemaSnapshot,
  type ToolCatalog,
} from "./tool-groups.ts";
import { createWatchRuntime, type WatchStore } from "./watch/extension.ts";

export {
  type ArchiveSessionResult,
  type CompactResult,
  type CreateAgentSessionInput,
  type CreateHandoffInput,
  type CreateHandoffResult,
  extractSourceHostFromTurn,
  extractSourceHostsFromTurn,
  type ReplyResult,
  type ResolveAllApprovalsResult,
  type ResolveApprovalResult,
  RUNTIME_SAFETY_INSTRUCTIONS,
  type SessionChangeEvent,
  type SessionChangeListener,
  type SetSessionModelResult,
  type SetThinkingLevelMeta,
  type SubmitOptions,
};

export interface OpenServiceOptions {
  directory: string;
  buildModels: (credentials: CredentialStore) => Models;
  model: ModelRef;
  selectableModels?: readonly ModelRef[];
  thinkingLevel?: ModelThinkingLevel;
  deepModel?: ModelRef;
  deepThinkingLevel?: ModelThinkingLevel;
  compactionModel?: ModelRef;
  compactionThinkingLevel?: ModelThinkingLevel;
  config?: AgentConfig;
  rootDir?: string;
  soulPrompt?: string;
  runner?: CommandRunner;
  platform?: NodeJS.Platform;
  chatDbPath?: string;
  onApprovalRequested?: ApprovalRequestHandler;
  onQuestionRequested?: QuestionRequestHandler;
  onReminderFired?: ReminderNotifyFn;
  onScheduleRun?: ScheduleRunHandler;
  onSkillScriptDeliver?: (outcome: SkillScriptRunOutcome) => Promise<void> | void;
  onDeepJobComplete?: DeepJobCompleteHandler;
  onHerdrAlert?: WatchAlertHandler;
  onSendVisual?: VisualSender;
  onSendDraft?: DraftSender;
  scheduleMinIntervalMinutes?: number;
  eventRetention?: SessionEventRetentionOptions;
  artifactRetention?: ArtifactStoreOptions;
  onWaitNotify?: (event: ProviderWaitNotifyEvent) => void | Promise<void>;
  /** Override configured/host baseline IANA timezone (defaults to inbox config or host timezone). */
  configuredTimezone?: string;
  /** Optional per-MTok fallback pricing overrides for SpendGuard (primarily for deterministic tests). */
  fallbackRates?: Readonly<Record<string, PerMillionTokenRates>>;
  /** Optional RNG override for deterministic shadow-run sampling in tests. */
  shadowRandom?: () => number;
  now?: () => number;
}

export interface AgentService extends KernelService {
  /** Call once the channels are up: alerts raised before then are delivered now. */
  startProviderAlerts(sendChat?: (text: string) => Promise<void>): void;
  readonly memory: MemoryStore;
  readonly transcriptIndex: TranscriptIndex;
  readonly watch: WatchStore;
  readonly followups: FollowupStore;
  readonly liveVoiceUsage: LiveVoiceUsageStore;
  readonly extract: BoundExtractHelper;
  readonly skillScripts: SkillScriptStore;
  readonly tell: TellNotifier;
  readonly herdr: { client: HerdrClient; watcher: HerdrWatcher } | null;
  /** Effective supervision mode (desk/away/autopilot) shared by every presence consumer. */
  readonly supervision: SupervisionController;
  /** True when `name` is a registered tool that PolicyGate allows at Tier-1 as read-only. */
  hasReadOnlyTool(name: string): boolean;
  /** Calls a registered Tier-1 read-only tool host-side, re-checking PolicyGate for `args`. */
  callReadOnlyTool(name: string, args: Record<string, unknown>): Promise<string>;
  /** Fleet hosts for `fleet_status` and `/fleet`; null when no host exists. */
  readonly fleet: Fleet | null;
  /** Run records and `/dispatch`, `/run adopt`, `/runs`, `/run close`. */
  readonly runs: Runs;
  /** Follows open runs to their end: run reports, `/run <id>`, `fleet_status` `runs`. */
  readonly runReporter: RunReporter | null;
  /** Return brief on coming back to `desk` and `/brief`. */
  readonly brief: ReturnBrief;
  /** Host-enforced autopilot rules, operator grants (`/grants`), and their audit. */
  readonly autopilot: AutopilotApprovals;
  /** Claude Code and Codex `PermissionRequest` broker (`/grant`). */
  readonly approvalBroker: ClaudeApprovalBroker;
  /** Registers an extra active-broker check (e.g. `PiQuestionBroker`) to prevent duplicate `ask_user` cards. */
  setHerdrBrokerActiveCheck(check?: (groupKey: string) => boolean): void;
  /** A fleet host's tool for keepalive (in process, federated machine, or bridged); null when absent. */
  hostToolFor(host: string, rawTool: string): HostTool | null;
  /** Runs a keepalive call host-side once PolicyGate `evaluateRunAction` allows it. */
  executeRunAction(call: RunActionCall, derived: readonly RunActionCall[]): Promise<string>;
  listSkillScripts(): SkillScriptStatusEntry[];
  runSkillScript(
    scriptRef: string,
    options?: Partial<StartSkillScriptOptions>,
  ): Promise<StartedSkillScriptRun>;
  /** Runs the memory hygiene analyzer and, when findings exist, launches an approval-gated deep-worker pass. */
  runMemoryHygienePass(
    sessionId?: string,
  ): Promise<{ proposal: MemoryHygieneProposal; job: DeepJobRecord | null }>;
  remind(due: number, text: string, id?: string): ReturnType<typeof scheduleReminder>;
  scheduleEscalation(input: ScheduleEscalationInput, sessionId?: string): Promise<EscalationRecord>;
  listEscalations(includeInactive?: boolean, sessionId?: string): Promise<EscalationRecord[]>;
  acknowledgeEscalations(
    target?: string,
    reason?: string,
    sessionId?: string,
  ): Promise<AcknowledgeEscalationsResult>;
  createSchedule(input: CreateScheduleInput): Promise<ScheduleRecord>;
  updateSchedule(id: string, patch: UpdateScheduleInput): Promise<ScheduleRecord>;
  listSchedules(includeInactive?: boolean): Promise<ScheduleRecord[]>;
  pauseSchedule(id: string): Promise<ScheduleRecord>;
  resumeSchedule(id: string): Promise<ScheduleRecord>;
  deleteSchedule(id: string): Promise<ScheduleRecord>;
  runScheduleNow(id: string): ReturnType<typeof runScheduleNow>;
  /** Extension config, platform, command runner, and state dir for operator-only host commands such as `/note`. */
  readonly hostContext: {
    readonly extensions: Record<string, unknown>;
    readonly platform: NodeJS.Platform;
    readonly runner: CommandRunner;
    readonly stateDir: string;
  };
}

export async function openService(options: OpenServiceOptions): Promise<AgentService> {
  const rootDir = options.rootDir ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const config = options.config ?? AgentConfigSchema.parse({});
  const mcpServers = getMcpRemoteServers(config.extensions);
  const defaultThinkingLevel: ModelThinkingLevel = options.thinkingLevel ?? "off";
  const deepModel: ModelRef = options.deepModel ?? options.model;
  const deepThinkingLevel: ModelThinkingLevel = options.deepThinkingLevel ?? defaultThinkingLevel;
  const compactionModel: ModelRef = options.compactionModel ?? options.model;
  const compactionThinkingLevel: ModelThinkingLevel = options.compactionThinkingLevel ?? "off";
  const nowFn = options.now ?? Date.now;
  const soul = options.soulPrompt ?? loadSoulPrompt(rootDir);

  const stores = await openKernelStores({
    directory: options.directory,
    config,
    fallbackRates: options.fallbackRates,
    eventRetention: options.eventRetention,
    artifactRetention: options.artifactRetention,
    onQuestionRequested: options.onQuestionRequested,
    now: nowFn,
  });

  let runtimeRef: KernelRuntime | null = null;
  let telemetryHooksRef: TelemetryHookCoordinator | null = null;
  let modelsRef: Models | null = null;
  let catalogRef: ToolCatalog | null = null;

  const liveVoiceUsage = new LiveVoiceUsageStore(
    stores.store.appDb,
    nowFn,
    (provider, transport, deltaSeconds, ts, costUsd) => {
      stores.telemetry.recordLedgerUsage({
        caller: "live_voice",
        provider,
        model: transport,
        durationSeconds: deltaSeconds,
        costUsd,
        nowMs: ts,
      });
    },
    (provider, transport, ts) => {
      stores.telemetry.recordLedgerUsage({
        caller: "live_voice",
        provider,
        model: transport,
        requests: 1,
        nowMs: ts,
      });
    },
  );

  const memoryRuntime = createMemoryRuntime(config.extensions, {
    appDb: stores.store.appDb,
    memoryDir: stores.store.memoryDir,
  });
  const { memory, transcriptIndex } = memoryRuntime;
  const hostTrustProfiles = collectHostTrustProfiles(config);
  const restrictedHosts = collectRestrictedHosts(config);
  const { watch, localWatchPath } = createWatchRuntime(config.extensions, {
    appDb: stores.store.appDb,
    rootDir,
    restrictedHosts,
  });
  const followups = new FollowupStore(stores.store.appDb);
  const supervision = new SupervisionController({
    db: stores.store.appDb,
    presence: new DeskPresenceTracker({ now: nowFn }),
    events: stores.events,
    autopilotMaxHours: config.supervision.autopilot_max_hours,
    now: nowFn,
  });
  const runStore = new RunStore(stores.store.appDb, { now: nowFn });
  const mcpAuth = openMcpAuthStore(stores.store.path);
  const mcpBridge = await openMcpBridge(
    mcpServers,
    rootDir,
    (message) => {
      process.stderr.write(`${message}\n`);
    },
    {
      authStore: mcpAuth,
      appDb: stores.store.appDb,
      hostTrustProfiles,
      labelOverrides: buildPolicyLabelOverrides(config.policy),
      artifacts: stores.artifacts,
      resolveSessionId: stores.resolveSessionIdForConversation,
      onArtifactCreated: (record, targetSessionId) => {
        const runId = stores.sessionBridges.get(targetSessionId)?.getCurrentRunId();
        stores.events.emitDurable(
          {
            type: "artifact.created",
            artifactId: record.id,
            ...(runId ? { runId } : {}),
            kind: record.kind,
            title: record.title,
            mimeType: record.mimeType,
            byteSize: record.sizeBytes,
            etag: record.etag,
            ...(record.inlinePreview !== null ? { inlinePreview: record.inlinePreview } : {}),
          },
          targetSessionId,
        );
      },
      onToolResult: (result) => runStore.recordToolResult(result),
    },
  );

  const runtimeExtensions = [
    ...AGENT_EXTENSIONS,
    ...createMcpRemoteExtensions({
      servers: mcpServers,
      bridge: mcpBridge,
      hostTrustProfiles,
    }),
  ];

  const effectiveApproveTools = [
    ...new Set([
      ...config.policy.approve,
      ...collectMcpApprovalTools(mcpServers, hostTrustProfiles),
      ...mcpBridge.approvalTools,
    ]),
  ];
  const policy = new PolicyGate(
    stores.store.appDb,
    {
      ...config.policy,
      approve: effectiveApproveTools,
    },
    {
      onApprovalRequested: options.onApprovalRequested,
      mcpServers,
      hostTrustProfiles,
      integrations: config.extensions,
      extensions: runtimeExtensions,
      artifacts: stores.artifacts,
      telemetry: stores.telemetry,
      platform: options.platform,
      runner: options.runner ?? bunCommandRunner,
      keepaliveLimits: {
        maxActions: config.supervision.keepalive.max_actions,
        maxHours: config.supervision.keepalive.max_hours,
      },
      getParentSpan: (conversationId) => {
        const numeric = Number(conversationId);
        if (!Number.isSafeInteger(numeric)) return undefined;
        return telemetryHooksRef?.getActiveRunParentRef(numeric as ConversationId);
      },
    },
  );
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
  policy.addApprovalListener((approval) => {
    const targetSessionId = approval.sessionId || DEFAULT_SESSION_ID;
    const bridgeRunId = stores.sessionBridges.get(targetSessionId)?.getCurrentRunId();
    const conv = stores.sessionConversations.get(targetSessionId);
    const provenance =
      approval.provenance ??
      (conv ? buildApprovalProvenance(policy.getConversationLabels(conv.id)) : undefined);
    stores.events.emitDurable(
      {
        type: "approval.requested",
        sessionId: targetSessionId,
        approvalId: approval.id,
        toolName: approval.toolName,
        argsJson: approval.argsJson,
        actionHash: approval.actionHash,
        title: approval.title,
        risk: resolveApprovalRisk({
          warnings: approval.warnings,
          summary: approval.summary,
          provenance,
        }),
        ...(approval.hostBadge ? { hostBadge: approval.hostBadge } : {}),
        ...(approval.warnings.length > 0 ? { warnings: approval.warnings } : {}),
        ...(provenance ? { provenance } : {}),
        expiresAt: approval.expiresAt,
        ...(bridgeRunId ? { runId: bridgeRunId } : {}),
      },
      targetSessionId,
    );
  });

  const tell = new TellNotifier(config.channels.tell, options.runner);
  const escalationTask = createEscalationTask({ tell, now: nowFn });
  const reminderTask = createReminderTask(async (rem) => {
    // A model answer reaches the app through its run; the unprocessed text has none.
    if (rem.unprocessed) {
      stores.events.emitDurable(
        {
          type: "message.created",
          messageId: `msg_rem_${rem.id}`,
          role: "assistant",
          origin: "proactive",
          source: `reminder:${rem.id}`,
          parts: [{ type: "text", text: rem.reply }],
        },
        stores.resolveSessionIdForConversation(rem.unprocessed.conversationId),
      );
    }
    if (options.onReminderFired) {
      const delivered = await options.onReminderFired(rem);
      if (delivered !== false) return;
    }
    if (config.channels.tell.enabled) {
      await tell.notify({ title: "Follow-up", body: rem.reply, level: "normal" });
    }
  });

  const herdr = createHerdrRuntime(config.extensions, {
    appDb: stores.store.appDb,
    runner: options.runner,
    hostTrustProfiles,
    onAlert: options.onHerdrAlert,
  });
  const fleet = createHerdrFleet(config.extensions, {
    herdr,
    servers: mcpServers,
    policyDeny: config.policy.deny,
    hostTrustProfiles,
    mcpBridge,
    attention: { db: stores.store.appDb, config: config.supervision.attention },
  });
  const runs = createHerdrRuns(config.extensions, {
    store: runStore,
    fleet,
    herdr,
    servers: mcpServers,
    mcpBridge,
    templates: config.supervision.run_templates,
    limits: {
      maxActions: config.supervision.keepalive.max_actions,
      maxHours: config.supervision.keepalive.max_hours,
    },
    propose: async (toolName, args, sessionId) => {
      const res = await policy.proposeApproval(toolName, args, sessionId);
      if ("denied" in res) throw new Error(res.denied);
      return `Approval required (\`${res.approval.id}\`): ${res.approval.summary}`;
    },
  });
  // Tier-1 inspection tool for a run's host: in process for `local`, else the host's bridge.
  const inspectToolName = (host: string, tool: string): string | null =>
    host.trim().toLowerCase() === "local"
      ? tool
      : (resolveHostTool(config.extensions, { herdr, mcpBridge, servers: mcpServers }, host, tool)
          ?.toolName ?? null);
  const runReporter = fleet
    ? new RunReporter({
        store: runStore,
        fleet,
        settleSeconds: config.supervision.runs.settle_seconds,
        progressMinutes: config.supervision.runs.progress_minutes,
        herdrFocusBaseUrl: config.inbox.herdr_focus_base_url,
        now: nowFn,
        inspector: {
          has: (host, tool) => {
            const name = inspectToolName(host, tool);
            return name !== null && bindReadOnlyTool(name) !== null;
          },
          call: (host, tool, args) => callReadOnlyTool(inspectToolName(host, tool) ?? tool, args),
        },
      })
    : null;
  const brief = new ReturnBrief({
    db: stores.store.appDb,
    fleet,
    runs: runReporter,
    herdrFocusBaseUrl: config.inbox.herdr_focus_base_url,
    minAwayMinutes: config.supervision.brief_min_away_minutes,
    now: nowFn,
  });
  fleet?.addPendingSource(() =>
    policy
      .listPending()
      .flatMap((approval) =>
        approval.herdrGroupKey
          ? [{ groupKey: approval.herdrGroupKey, kind: "operator_approval" as const }]
          : [],
      ),
  );
  const resolveTrustProfile = (host: string) => resolveHostTrustProfile(config, host);
  const autopilot = new AutopilotApprovals({
    db: stores.store.appDb,
    config: config.supervision.autopilot,
    supervision,
    events: stores.events,
    resolveTrustProfile,
    now: nowFn,
  });
  const herdrClient = herdr?.client;
  const approvalBroker = new ClaudeApprovalBroker({
    db: stores.store.appDb,
    policy,
    questions: stores.questions,
    presence: supervision,
    events: stores.events,
    restrictedHosts,
    resolveTrustProfile,
    autopilot,
    now: nowFn,
    writeDoc: herdrClient
      ? (key, value, machine) => herdrClient.setDoc(key, value, machine)
      : undefined,
  });
  let extraHerdrBrokerActiveCheck: ((groupKey: string) => boolean) | undefined;
  const isHerdrBrokerActive = (groupKey: string): boolean =>
    approvalBroker.hasActiveForHerdrGroupKey(groupKey) ||
    Boolean(extraHerdrBrokerActiveCheck?.(groupKey));

  const extensionDisposables: Array<() => void> = [];
  const disposeExtensions = () => {
    for (const dispose of extensionDisposables) {
      dispose();
    }
  };

  const systemServiceCallbacks: NonNullable<
    Pick<SystemToolsOptions, "getServiceMeta" | "getServiceConfig" | "getInboxRecent">
  > = {
    getServiceMeta: async () => ({
      pendingApprovals: policy.listPending().length,
      activeDeepJobs: runtimeRef
        ? (await listDeepJobs(runtimeRef.root)).filter((j) => j.status === "running").length
        : 0,
      activeSchedules: runtimeRef
        ? (await listSchedules(runtimeRef.root)).filter((s) => s.status === "active").length
        : 0,
    }),
    getServiceConfig: () => {
      const extensionStatus = getExtensionStatusSummary(config.extensions, runtimeExtensions, {
        rootDir,
        platform,
        fullConfig: config,
      });
      const memoryStatus = extensionStatus.memory as
        | { coreFiles: readonly string[]; maxCoreChars: number }
        | undefined;
      return {
        version: { gitSha: process.env.AGENT_GIT_SHA?.trim() || null },
        model: {
          provider: options.model.provider,
          modelId: options.model.modelId,
          thinking:
            runtimeRef?.sessionManager.getThinkingLevel(DEFAULT_SESSION_ID) ?? defaultThinkingLevel,
        },
        deepModel: {
          provider: deepModel.provider,
          modelId: deepModel.modelId,
          thinking: deepThinkingLevel,
        },
        tools: {
          coreTools: catalogRef?.coreTools ?? [],
          groups: catalogRef?.groups.map((g) => g.id) ?? [],
          groupTools: Object.fromEntries(
            (catalogRef?.groups ?? []).map((g) => [g.id, g.tools] as const),
          ),
          ...(catalogRef && runtimeRef
            ? {
                schemaReport: computeToolSchemaSizeReport(
                  catalogRef,
                  runtimeRef.allTools,
                  config.context.tool_schema_warn_chars,
                ),
              }
            : {}),
        },
        context: {
          maxTokens: config.context.max_tokens,
          keepRecentTokens: config.context.keep_recent_tokens,
          idleResetHours: config.context.idle_rollover_minutes / 60,
        },
        memory: {
          coreFiles: memoryStatus?.coreFiles ?? [],
          maxCoreChars: memoryStatus?.maxCoreChars ?? 0,
        },
        policy: {
          deny: config.policy.deny,
          approve: effectiveApproveTools,
        },
        hostTrustProfiles: listHostTrustProfiles(config),
        channels: {
          unharness: config.channels.unharness.enabled,
          telegram: config.channels.telegram.enabled,
          telegramVoice: config.voice.stt.enabled,
          telegramMedia: config.channels.telegram.media.enabled,
          tell: config.channels.tell.enabled,
        },
        integrations: {
          ...(extensionStatus as unknown as ServiceConfigSummary["integrations"]),
          inbox: {
            enabled: config.inbox.enabled,
            retentionDays: config.inbox.retention_days,
            triageEnabled: config.inbox.triage.enabled,
            digest: {
              enabled: config.inbox.digest.enabled,
              schedule: config.inbox.digest.schedule,
            },
            budget: {
              maxPerSourcePerHour: config.inbox.budget.max_per_source_per_hour,
              maxTotalPerDay: config.inbox.budget.max_total_per_day,
              failOpenHighUrgency: config.inbox.budget.fail_open_high_urgency,
            },
            sources: Object.entries(config.inbox.sources).map(([client, src]) => ({
              client,
              mode: src.mode,
              minUrgency: src.min_urgency,
              ...(src.cooldown_seconds > 0 ? { cooldownSeconds: src.cooldown_seconds } : {}),
              ...(src.flap_debounce_seconds > 0
                ? { flapDebounceSeconds: src.flap_debounce_seconds }
                : {}),
              ...(src.desk_dwell_seconds > 0 ? { deskDwellSeconds: src.desk_dwell_seconds } : {}),
              ...(src.quiet_hours
                ? { quietHours: `${src.quiet_hours.start}-${src.quiet_hours.end}` }
                : {}),
            })),
          },
          mcpServers: Object.entries(mcpServers)
            .filter(([, srv]) => srv.enabled)
            .map(([name, srv]) => {
              const hostKey = (srv.host ?? name).trim().toLowerCase();
              const hostTrust = hostTrustProfiles.get(hostKey);
              const effectiveTrust =
                srv.trust_profile === "restricted" || hostTrust === "restricted"
                  ? ("restricted" as const)
                  : ("standard" as const);
              return {
                name,
                ...(srv.host ? { host: srv.host } : {}),
                trustProfile: effectiveTrust,
                ...(srv.delegation ? { delegation: srv.delegation } : {}),
                ...(srv.macos_bridge ? { macosBridge: true } : {}),
                lazy: srv.lazy,
                transport: srv.transport,
                authType: srv.auth.type,
                allowTools: srv.allow_tools,
                ...(mcpBridge.serverDiagnostics.get(name)?.missingTools.length
                  ? { missingTools: mcpBridge.serverDiagnostics.get(name)?.missingTools }
                  : {}),
                approveTools: [
                  ...new Set(
                    srv.allow_tools.filter(
                      (tool) => resolveMcpToolPolicy(name, srv, tool, hostTrust).tier === "approve",
                    ),
                  ),
                ],
                autoAllowTools: srv.auto_allow_tools,
                requireApproval: srv.require_approval,
              };
            }),
        },
      };
    },
    getInboxRecent: (limit) => {
      const db = stores.store.appDb;
      const hasTable = (name: string) =>
        Boolean(
          db
            .query<{ name: string }, [string]>(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
            )
            .get(name),
        );

      const events = hasTable("agent_inbox_events")
        ? db
            .query<
              {
                id: string;
                client: string;
                kind: string;
                urgency: string;
                status: string;
                created_at: number;
                summary: string;
                details: string | null;
                decision_note: string | null;
              },
              [number]
            >(
              `SELECT id, client, kind, urgency, status, created_at, summary, details, decision_note
               FROM agent_inbox_events
               ORDER BY created_at DESC
               LIMIT ?`,
            )
            .all(limit)
            .map((row) => ({
              id: row.id,
              client: row.client,
              kind: row.kind,
              urgency: row.urgency,
              status: row.status,
              createdAt: row.created_at,
              summary: row.summary,
              details: row.details,
              decisionNote: row.decision_note,
            }))
        : [];

      const feedback = hasTable("proactive_feedback")
        ? db
            .query<
              {
                message_id: string;
                rating: "up" | "down";
                note: string | null;
                inbox_client: string | null;
                message_excerpt: string | null;
                updated_at: number;
              },
              [number]
            >(
              `SELECT message_id, rating, note, inbox_client, message_excerpt, updated_at
               FROM proactive_feedback
               ORDER BY updated_at DESC
               LIMIT ?`,
            )
            .all(Math.min(limit, 10))
            .map((row) => ({
              messageId: row.message_id,
              rating: row.rating,
              note: row.note,
              inboxClient: row.inbox_client,
              messageExcerpt: row.message_excerpt,
              updatedAt: row.updated_at,
            }))
        : [];

      return { events, feedback };
    },
  };

  const scriptOperatorDestinations = collectExtensionOperatorDestinations(
    config.extensions,
    runtimeExtensions,
  );
  const workerOnlyToolNames = collectExtensionWorkerOnlyToolNames(runtimeExtensions);

  let boundExtractRef: BoundExtractHelper | null = null;
  const {
    catalog: skills,
    store: skillScripts,
    task: skillScriptTask,
  } = createSkillsRuntime(config.extensions, {
    rootDir,
    appDb: stores.store.appDb,
    builtinSkills: collectExtensionSkills(AGENT_EXTENSIONS),
    taskOptions: {
      policy,
      restrictedHosts,
      operatorSuppliedDestinations: scriptOperatorDestinations,
      getTools: () => (runtimeRef?.allTools ?? []).filter((t) => !workerOnlyToolNames.has(t.name)),
      telemetry: stores.telemetry,
      extract: (artifactOrText, question, schema, callOptions) => {
        if (!boundExtractRef) {
          throw new Error("Quarantined reader is not initialized");
        }
        return boundExtractRef(artifactOrText, question, schema, callOptions);
      },
      onEscalate: async ({
        runId,
        scriptRef,
        trigger,
        sessionId,
        sourceHost,
        errorName,
        errorMessage,
        outputText,
      }) => {
        if (!runtimeRef) {
          throw new Error("Agent runtime not initialized");
        }
        const prompt = formatSkillScriptEscalationPrompt({
          runId,
          scriptRef,
          trigger,
          errorName,
          errorMessage,
          outputText,
        });
        return runtimeRef.sessionManager.ask(`skill-script-err:${runId}`, prompt, "followUp", {
          sessionId,
          ...(sourceHost ? { sourceHost } : {}),
        });
      },
      onDeliver: async (outcome) => {
        if (options.onSkillScriptDeliver) {
          await options.onSkillScriptDeliver(outcome);
        }
      },
      now: nowFn,
    },
  });

  const scheduleState = new ScheduleStateStore(stores.store.appDb, { now: nowFn });

  const scheduleTask = createScheduleTask({
    getPrimaryModel: () => ({
      model: options.model,
      thinkingLevel:
        runtimeRef?.sessionManager.getThinkingLevel(DEFAULT_SESSION_ID) ?? defaultThinkingLevel,
    }),
    deepModel,
    deepThinkingLevel,
    channels: {
      unharness: config.channels.unharness.enabled,
      telegram: config.channels.telegram.enabled,
    },
    stateStore: scheduleState,
    catalog: () => {
      if (!catalogRef) throw new Error("Tool catalog not initialized");
      return catalogRef;
    },
    getAgentBindings: () => {
      if (!runtimeRef) throw new Error("Agent extensions not initialized");
      return { extensions: runtimeRef.allExtensions, tools: runtimeRef.allTools };
    },
    runSkillScript: async ({
      scriptRef,
      scheduleId,
      scheduleLabel,
      runSeq,
      scheduledFor,
      startedAt,
      manual,
    }) => {
      if (!runtimeRef) {
        throw new Error("Agent runtime not initialized");
      }
      const started = await startSkillScriptRun(
        runtimeRef.harness,
        runtimeRef.root,
        skillScriptTask,
        scriptRef,
        {
          trigger: "schedule",
          sessionId: DEFAULT_SESSION_ID,
          scheduleId,
          scheduleLabel,
          runSeq,
          input: {
            trigger: "schedule",
            scheduleId,
            scheduleLabel,
            runSeq,
            scheduledFor,
            startedAt,
            manual,
          },
          wait: true,
        },
      );
      return (
        started.outcome ?? {
          runId: started.runId,
          scriptRef,
          trigger: "schedule",
          status: "failed",
          notify: false,
          notificationText: null,
          notificationUrgency: "normal",
          outputText: "",
          toolCalls: 0,
          durationMs: 0,
          error: "Skill script schedule run did not return an outcome.",
        }
      );
    },
    onRunStart: async ({ scheduleId, label, runSeq, childConversationId, surfaceSession }) => {
      if (!surfaceSession || !runtimeRef) return;
      const session = await runtimeRef.sessionManager.ensureScheduleSession(scheduleId, label);
      stores.transientConversationToSession.set(childConversationId, session.id);
      const runId = `run_sched_${scheduleId}_${runSeq}_${randomUUID().slice(0, 6)}`;
      stores.activeScheduleRunIds.set(`${scheduleId}:${runSeq}`, runId);
      stores.scheduleConversationRunIds.set(childConversationId, runId);
      stores.events.emitDurable(
        {
          type: "run.started",
          runId,
          trigger: "schedule",
          model: `${options.model.provider}/${options.model.modelId}`,
        },
        session.id,
      );
    },
    onRunFinish: async ({
      scheduleId,
      runSeq,
      childConversationId,
      surfaceSession,
      status,
      error,
    }) => {
      stores.transientConversationToSession.delete(childConversationId);
      stores.scheduleConversationRunIds.delete(childConversationId);
      if (!surfaceSession || !runtimeRef) return;
      const session = stores.sessions.getByScheduleId(scheduleId);
      const runId = stores.activeScheduleRunIds.get(`${scheduleId}:${runSeq}`);
      stores.activeScheduleRunIds.delete(`${scheduleId}:${runSeq}`);
      if (session && runId) {
        runtimeRef.telemetryHooks.closeActiveRun(
          childConversationId,
          status === "completed" ? undefined : error,
        );
        const usage = runtimeRef.computeRunUsageForRun(session.id, runId, {
          fallbackModelId: runtimeRef.providerHealth.answeringModel(
            runtimeRef.sessionManager.getModel(session.id),
          ).modelId,
          fallbackThinkingLevel: runtimeRef.sessionManager.getThinkingLevel(session.id),
        });
        stores.events.emitDurable(
          {
            type: "run.finished",
            runId,
            status: status === "completed" ? "completed" : "failed",
            usage,
            ...(error ? { error } : {}),
          },
          session.id,
        );
      }
    },
    onRunComplete: async (event) => {
      const targetSessionId = event.surfaceSession
        ? (stores.sessions.getByScheduleId(event.id)?.id ?? DEFAULT_SESSION_ID)
        : DEFAULT_SESSION_ID;
      if (event.outcome !== "suppressed") {
        const eventBody =
          event.outcome === "delivered" && event.reply
            ? `**${event.label}**\n\n${event.reply}`
            : event.autoPaused
              ? `**${event.label}** (\`${event.id}\`) was auto-paused after consecutive failures.\nLast error: ${event.error ?? "unknown error"}`
              : `**${event.label}** (\`${event.id}\`) failed: ${event.error ?? "unknown error"}`;
        await stores.emitAssistantMessageWithDrafts({
          messageId: `msg_sched_${randomUUID().slice(0, 8)}`,
          origin: "schedule",
          source: `schedule:${event.id}`,
          text: eventBody,
          sessionId: targetSessionId,
        });
      }
      if (options.onScheduleRun) {
        const delivered = await options.onScheduleRun(event);
        if (delivered !== false) return;
      }
      if (config.channels.tell.enabled) {
        const body =
          event.outcome === "delivered" && event.reply
            ? event.reply
            : event.autoPaused
              ? `Auto-paused after consecutive failures: ${event.error ?? "unknown error"}`
              : `Failed: ${event.error ?? "unknown error"}`;
        await tell.notify({
          title: `Schedule: ${event.label}`,
          body,
          level: event.autoPaused ? "high" : "normal",
        });
      }
    },
    recordPassiveResult: async ({
      scheduleId,
      label,
      runSeq,
      outcome,
      autoPaused,
      summary,
      timestamp,
      surfaceSession,
    }) => {
      if (!runtimeRef || runtimeRef.isClosing()) return;
      const targetConv = surfaceSession
        ? stores.sessionConversations.get(stores.sessions.getByScheduleId(scheduleId)?.id ?? "")
        : runtimeRef.root;
      if (!targetConv) return;
      const prefix = autoPaused
        ? `[Recurring schedule auto-paused: "${label}" (${scheduleId}) — alert already delivered to user]`
        : outcome === "delivered"
          ? `[Recurring schedule ran: "${label}" (${scheduleId}, run #${runSeq}) — result already delivered to user]`
          : `[Recurring schedule failed: "${label}" (${scheduleId}, run #${runSeq}) — error already delivered to user]`;
      await targetConv.submit(
        {
          type: "write",
          requestId: `schedule-result:${scheduleId}:${runSeq}`,
          entry: {
            kind: "agent.schedule_result",
            model: [{ role: "user", content: `${prefix}\n${summary}`, timestamp }],
          },
        },
        context,
      );
    },
  });

  const scheduleMutationOptions = {
    now: nowFn,
    minIntervalMinutes: options.scheduleMinIntervalMinutes,
    abortTask: (
      taskId: Parameters<Harness["abortTask"]>[0],
      ctx: Parameters<Harness["abortTask"]>[1],
    ) => {
      if (!runtimeRef) throw new Error("Agent harness not initialized");
      return runtimeRef.harness.abortTask(taskId, ctx);
    },
    stateStore: scheduleState,
  };

  const installedAgentExtensions = instantiateAgentExtensions(
    {
      config: config.extensions,
      fullConfig: config,
      rootDir,
      stateDir: stores.store.path,
      env: process.env,
      platform,
      runner: options.runner,
      now: nowFn,
      memory,
      transcriptIndex,
      restrictedHosts,
      hostTrustProfiles,
      mcpBridge,
      artifacts: stores.artifacts,
      models: () => modelsRef ?? undefined,
      defaultModel: options.model,
      telemetry: stores.telemetry,
      spendGuard: stores.spendGuard,
      resolveSessionId: stores.resolveSessionIdForConversation,
      resolveToolLabel: (toolName, args, resultText) =>
        policy.getToolLabel(toolName, args, resultText),
      watch,
      followups,
      localWatchPath,
      herdr,
      fleet,
      runs: runStore,
      runReporter,
      skills,
      skillScripts: {
        store: skillScripts,
        task: skillScriptTask,
      },
      tell,
      chatDbPath: options.chatDbPath,
      reminders: {
        task: reminderTask,
        abortTask: (taskId, ctx) => {
          if (!runtimeRef) throw new Error("Agent harness not initialized");
          return runtimeRef.harness.abortTask(taskId, ctx);
        },
      },
      schedules: {
        task: scheduleTask,
        stateStore: scheduleState,
        getConversationLabels: (conversationId) => policy.getConversationLabels(conversationId),
        getRoot: () => {
          if (!runtimeRef) throw new Error("Agent root conversation not initialized");
          return runtimeRef.root;
        },
        getCatalog: () => {
          if (!catalogRef) throw new Error("Tool catalog not initialized");
          return catalogRef;
        },
        minIntervalMinutes: options.scheduleMinIntervalMinutes,
        abortTask: scheduleMutationOptions.abortTask,
      },
      system: systemServiceCallbacks,
      onDispose: (dispose) => {
        extensionDisposables.push(dispose);
      },
      visuals: {
        enabled: Boolean(options.onSendVisual || config.channels.unharness.enabled),
        sender: options.onSendVisual,
        saveArtifact: ({ conversationId, callId, svg, title }) =>
          saveToolArtifact(
            { stores, policy, getSessionArtifactLabels },
            { conversationId, callId, kind: "svg", title, mimeType: "image/svg+xml", data: svg },
          ),
      },
    },
    runtimeExtensions,
  );
  const extensionTools = installedAgentExtensions.flatMap((ext) => [...(ext.tools ?? [])]);

  const baseTools = createBaseKernelTools({
    stores,
    policy,
    getSessionArtifactLabels,
    getCreateHandoff: () => runtimeRef?.sessionManager.createHandoff ?? null,
    onSendDraft: options.onSendDraft,
    isHerdrBrokerActive,
    now: nowFn,
  });

  const catalog = buildToolCatalog(
    [
      ...baseTools.map((t) => t.name),
      ...extensionTools.map((t) => t.name).filter((name) => !workerOnlyToolNames.has(name)),
      "run_deep_task",
      "deep_task_status",
    ],
    Object.keys(mcpServers),
    runtimeExtensions,
  );
  catalogRef = catalog;

  const mcpServerNames = Object.keys(mcpServers).sort((a, b) => b.length - a.length);
  const restrictedMcpServers = new Set<string>();
  for (const [serverName, srv] of Object.entries(mcpServers)) {
    const backingHost = (srv.host ?? serverName).toLowerCase();
    if (srv.trust_profile === "restricted" || restrictedHosts.has(backingHost)) {
      restrictedMcpServers.add(serverName.toLowerCase());
    }
  }
  const restrictedReadRoots = collectExtensionRestrictedReadRoots(
    config.extensions,
    runtimeExtensions,
  );
  const resolveMcpServer = (toolName: string): string | undefined => {
    for (const server of mcpServerNames) {
      if (toolName.startsWith(`mcp_${server}_`)) return server;
    }
    return undefined;
  };
  const isRestrictedToolCall = (toolName: string, args: Record<string, unknown>): boolean => {
    if (restrictedHosts.size === 0 && restrictedMcpServers.size === 0) return false;
    const mcpServer = resolveMcpServer(toolName);
    if (mcpServer && restrictedMcpServers.has(mcpServer.toLowerCase())) return true;
    const lowerTool = toolName.toLowerCase();
    for (const host of restrictedHosts) {
      if (lowerTool.startsWith(`mcp_${host.replace(/-/g, "_")}_`)) return true;
    }
    const stringFields = ["machine", "host", "tenant", "source_ref"] as const;
    for (const field of stringFields) {
      const raw = args[field];
      if (typeof raw !== "string") continue;
      const lower = raw.trim().toLowerCase();
      if (!lower) continue;
      if (restrictedHosts.has(lower)) return true;
      for (const host of restrictedHosts) {
        if (
          lower.startsWith(`${host}:`) ||
          lower.startsWith(`${host}/`) ||
          lower.endsWith(`:${host}`) ||
          lower.includes(`:${host}:`) ||
          lower.includes(`:${host}/`) ||
          lower.includes(`host=${host}`)
        ) {
          return true;
        }
      }
    }
    if (Array.isArray(args.tags)) {
      for (const tag of args.tags) {
        if (typeof tag === "string" && restrictedHosts.has(tag.trim().toLowerCase())) {
          return true;
        }
      }
    }
    if (restrictedReadRoots.length > 0) {
      for (const field of ["path", "file", "root", "cwd"] as const) {
        const raw = args[field];
        if (typeof raw !== "string") continue;
        for (const rootPath of restrictedReadRoots) {
          if (rootPath && raw.includes(rootPath)) return true;
        }
      }
    }
    return false;
  };

  async function acknowledgeEscalationsForSession(
    target = "all",
    reason = "manual",
    sessionId = DEFAULT_SESSION_ID,
  ): Promise<AcknowledgeEscalationsResult> {
    const activeRuntime = runtimeRef;
    if (!activeRuntime) throw new Error("Agent runtime not initialized");
    const conv = activeRuntime.sessionManager.getSessionConversation(sessionId);
    return acknowledgeEscalations(conv, target, reason, {
      tell,
      abortTask: (taskId, ctx) => activeRuntime.harness.abortTask(taskId, ctx),
      now: nowFn,
    });
  }

  const rawShadow = config.models.shadow;
  const shadowConfig: ShadowRunnerConfig = {
    enabled: rawShadow.enabled,
    sample_rate: rawShadow.sample_rate,
    ...(rawShadow.candidate ? { candidate: resolveModelSelection({}, rawShadow.candidate) } : {}),
    ...(rawShadow.triage_candidate
      ? { triage_candidate: resolveModelSelection({}, rawShadow.triage_candidate) }
      : {}),
    timeout_ms: rawShadow.timeout_ms,
    max_concurrency: rawShadow.max_concurrency,
    retention_days: rawShadow.retention_days,
    max_runs: rawShadow.max_runs,
    budgets: rawShadow.budgets,
  };

  const selectableModels =
    options.selectableModels ??
    resolveSelectableModels(options.model, [
      deepModel,
      ...resolveFallbackModelRefs(config.models.fallbacks),
    ]);

  const runtime = await assembleKernelRuntime({
    stores,
    config,
    soulPrompt: soul,
    buildModels: options.buildModels,
    model: options.model,
    selectableModels,
    defaultThinkingLevel,
    deepModel,
    deepThinkingLevel,
    compactionModel,
    compactionThinkingLevel,
    hasExplicitCompactionModel: options.compactionModel !== undefined,
    hasExplicitCompactionThinkingLevel: options.compactionThinkingLevel !== undefined,
    explicitNow: options.now,
    configuredTimezone: options.configuredTimezone,
    policy,
    catalog,
    baseTools,
    extensionTools,
    excludeFromRootTools: workerOnlyToolNames,
    installedExtensions: installedAgentExtensions,
    extraCoreTasks: [escalationTask],
    restrictedHosts,
    restrictedMcpServers,
    restrictedReadRoots,
    resolveMcpServer,
    isRestrictedToolCall,
    validateUserInput,
    onApprovalResolved: async (sessionId) => {
      await acknowledgeEscalationsForSession("all", "approval", sessionId);
    },
    onDeepJobComplete: options.onDeepJobComplete,
    onWaitNotify: options.onWaitNotify,
    onModelsReady: (m) => {
      modelsRef = m;
    },
    onTelemetryHooksReady: (hooks) => {
      telemetryHooksRef = hooks;
    },
    onCloseExtra: async () => {
      disposeExtensions();
      herdr?.watcher.stop();
      supervision.stop();
      await Promise.allSettled([mcpBridge.close(), mcpAuth.close()]);
    },
    shadowConfig,
    shadowRandom: options.shadowRandom,
    fallbackRates: options.fallbackRates,
    now: nowFn,
  });
  runtimeRef = runtime;
  saveToolSchemaSnapshot(
    stores.store.appDb,
    computeToolSchemaSizeReport(catalog, runtime.allTools, config.context.tool_schema_warn_chars),
    nowFn(),
  );

  const bindReadOnlyTool = (name: string) => {
    const registration = runtime.allTools.find((tool) => tool.name === name);
    if (!registration) return null;
    const { boundTools } = bindReadOnlyCodemodeTools({
      tools: adaptToolRegistrationsForCodemode([registration]),
      policy,
      maxToolCalls: 1,
    });
    return boundTools[0] ?? null;
  };

  async function callReadOnlyTool(name: string, args: Record<string, unknown>): Promise<string> {
    const tool = bindReadOnlyTool(name);
    if (!tool) throw new Error(`"${name}" is not an available Tier-1 read-only tool`);
    const result = await tool.execute(args, { signal: AbortSignal.timeout(30_000) });
    return typeof result === "string" ? result : JSON.stringify(result ?? "");
  }

  const memoryHygiene = memoryRuntime.startHygieneScheduler({
    isClosing: () => runtime.isClosing(),
    getSessionConversation: (sessionId) => runtime.sessionManager.getSessionConversation(sessionId),
    deepWorkerTask: runtime.deepWorkerTask,
    deepModel,
    deepThinkingLevel,
    now: nowFn,
  });
  extensionDisposables.push(memoryHygiene.dispose);

  const kernelFacade = createKernelServiceFacade({
    stores,
    runtime,
    policy,
    soulPrompt: soul,
    restrictedHosts,
    model: options.model,
    deepModel,
    deepThinkingLevel,
    compactionModel,
    compactionThinkingLevel,
  });

  const boundExtract = createReaderExtractHelper(config.extensions, {
    models: runtime.models,
    fallbackModel: options.model,
    artifacts: stores.artifacts,
    telemetry: stores.telemetry,
    spendGuard: stores.spendGuard,
    now: nowFn,
  });
  boundExtractRef = boundExtract;

  return {
    ...kernelFacade,
    get thinkingLevel() {
      return kernelFacade.thinkingLevel;
    },
    memory,
    transcriptIndex,
    watch,
    followups,
    liveVoiceUsage,
    extract: boundExtract,
    skillScripts,
    tell,
    herdr,
    supervision,
    hasReadOnlyTool: (name) => bindReadOnlyTool(name) !== null,
    callReadOnlyTool,
    fleet,
    runs,
    runReporter,
    brief,
    autopilot,
    approvalBroker,
    setHerdrBrokerActiveCheck: (check) => {
      extraHerdrBrokerActiveCheck = check;
    },
    hostToolFor: (host, rawTool) => {
      const resolved = resolveHostTool(
        config.extensions,
        { herdr, mcpBridge, servers: mcpServers },
        host,
        rawTool,
      );
      if (resolved) return resolved;
      // In-process non-Herdr tools (system_action) run on the local host only.
      const local = host.trim().toLowerCase() === "local" && !rawTool.startsWith("herdr_");
      return local && runtime.allTools.some((t) => t.name === rawTool)
        ? { toolName: rawTool }
        : null;
    },
    executeRunAction: async (call, derived) => {
      const decision = policy.evaluateRunAction(call, derived);
      if (decision.tier === "deny") throw new Error(decision.reason);
      if (decision.tier === "approve") {
        throw new Error(`${call.toolName} requires approval outside the run record`);
      }
      const registration = runtime.allTools.find((t) => t.name === call.toolName);
      if (!registration) throw new Error(`${call.toolName} is not registered`);
      const [tool] = adaptToolRegistrationsForCodemode([registration]);
      if (!tool) throw new Error(`${call.toolName} is not registered`);
      const result = await tool.execute(call.args, { signal: AbortSignal.timeout(120_000) });
      return typeof result === "string" ? result : JSON.stringify(result ?? "");
    },
    listSkillScripts: () => listSkillScriptStatuses(skills, skillScripts),
    runSkillScript: (scriptRef, opts = {}) => {
      const targetSessionId = opts.sessionId ?? DEFAULT_SESSION_ID;
      const targetConv = runtime.sessionManager.getSessionConversation(targetSessionId);
      return startSkillScriptRun(runtime.harness, targetConv, skillScriptTask, scriptRef, {
        trigger: opts.trigger ?? "command",
        sessionId: targetSessionId,
        ...(opts.input ? { input: opts.input } : {}),
        ...(opts.sourceHost ? { sourceHost: opts.sourceHost } : {}),
        ...(opts.eventId ? { eventId: opts.eventId } : {}),
        ...(opts.scheduleId ? { scheduleId: opts.scheduleId } : {}),
        ...(opts.scheduleLabel ? { scheduleLabel: opts.scheduleLabel } : {}),
        ...(opts.runSeq !== undefined ? { runSeq: opts.runSeq } : {}),
        ...(opts.runId ? { runId: opts.runId } : {}),
        ...(opts.wait !== undefined ? { wait: opts.wait } : {}),
      });
    },
    runMemoryHygienePass: memoryHygiene.runPass,
    remind: (due, text, id) => scheduleReminder(runtime.root, reminderTask, due, text, id),
    startProviderAlerts: (sendChat) => {
      runtime.providerHealth.onAlert(async (alert) => {
        const { title, body } = formatProviderAlert(alert);
        stores.events.emitDurable(
          {
            type: "message.created",
            messageId: `msg_provider_${crypto.randomUUID().slice(0, 8)}`,
            role: "assistant",
            origin: "proactive",
            source: "provider",
            pushUrgency: alert.state === "started" ? "high" : "normal",
            notificationTag: `provider:${alert.outage.provider}`,
            parts: [{ type: "text", text: body }],
          },
          DEFAULT_SESSION_ID,
        );
        await Promise.allSettled([
          sendChat?.(body),
          tell.notify({ title, body, level: alert.state === "started" ? "high" : "low" }),
        ]);
      });
    },
    scheduleEscalation: (input, sessionId = DEFAULT_SESSION_ID) =>
      scheduleEscalation(
        runtime.sessionManager.getSessionConversation(sessionId),
        escalationTask,
        config.channels.tell.escalation,
        input,
        nowFn,
      ),
    listEscalations: (includeInactive = false, sessionId = DEFAULT_SESSION_ID) =>
      listEscalations(runtime.sessionManager.getSessionConversation(sessionId), includeInactive),
    acknowledgeEscalations: (target = "all", reason = "manual", sessionId = DEFAULT_SESSION_ID) =>
      acknowledgeEscalationsForSession(target, reason, sessionId),
    createSchedule: (input) =>
      createSchedule(runtime.root, scheduleTask, input, scheduleMutationOptions),
    updateSchedule: (id, patch) =>
      updateSchedule(runtime.root, scheduleTask, id, patch, scheduleMutationOptions),
    listSchedules: (includeInactive = false) => listSchedules(runtime.root, includeInactive),
    pauseSchedule: (id) => pauseSchedule(runtime.root, id, scheduleMutationOptions),
    resumeSchedule: (id) => resumeSchedule(runtime.root, scheduleTask, id, scheduleMutationOptions),
    deleteSchedule: (id) => deleteSchedule(runtime.root, id, scheduleMutationOptions),
    runScheduleNow: (id) => runScheduleNow(runtime.root, scheduleTask, id),
    hostContext: {
      extensions: config.extensions,
      platform,
      runner: options.runner ?? bunCommandRunner,
      stateDir: stores.store.path,
    },
  };
}
