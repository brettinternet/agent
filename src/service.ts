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
import {
  type AgentConfig,
  AgentConfigSchema,
  collectHostTrustProfiles,
  collectRestrictedHosts,
  listHostTrustProfiles,
  loadSoulPrompt,
  resolveLocalPath,
} from "./config.ts";
import {
  type DeepJobCompleteHandler,
  type DeepJobRecord,
  enqueueDeepJob,
  listDeepJobs,
} from "./deep-worker.ts";
import type { SessionEventRetentionOptions } from "./events/bus.ts";
import { DEFAULT_SESSION_ID } from "./events/types.ts";
import {
  AGENT_EXTENSIONS,
  collectExtensionSkills,
  getExtensionConfig,
  getExtensionStatusSummary,
  instantiateAgentExtensions,
} from "./extensions/registry.ts";
import { githubIntegration } from "./github/integration.ts";
import { HerdrClient } from "./herdr/client.ts";
import { herdrExtension } from "./herdr/extension.ts";
import { HerdrWatcher, type WatchAlertHandler } from "./herdr/watcher.ts";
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
  SetThinkingLevelMeta,
  SubmitOptions,
} from "./kernel/sessions.ts";
import { macosExtension } from "./macos/extension.ts";
import { resolveNotesVaultDir } from "./macos/notes-extension.ts";
import type { CommandRunner } from "./macos/runner.ts";
import { collectMcpApprovalTools, openMcpBridge, resolveMcpToolPolicy } from "./mcp/bridge.ts";
import { getMcpRemoteServers } from "./mcp/config.ts";
import { createMcpRemoteExtensions } from "./mcp/extension.ts";
import { memoryExtension } from "./memory/extension.ts";
import {
  analyzeMemoryHygiene,
  buildMemoryHygieneWorkerGoal,
  MEMORY_HYGIENE_WORKER_TOOLS,
  type MemoryHygieneProposal,
} from "./memory/hygiene.ts";
import { MemoryStore } from "./memory/store.ts";
import { TranscriptIndex } from "./memory/transcript-index.ts";
import {
  type ApprovalRequestHandler,
  buildApprovalProvenance,
  PolicyGate,
  resolveApprovalRisk,
} from "./policy/gate.ts";
import { type ContentLabel, joinContentLabel } from "./policy/labels.ts";
import type { ProviderWaitNotifyEvent } from "./provider-wait.ts";
import type { QuestionRequestHandler } from "./questions/store.ts";
import { readerExtension } from "./reader/extension.ts";
import { type BoundExtractHelper, createExtractHelper } from "./reader/extract.ts";
import { createReminderTask, type ReminderNotifyFn, scheduleReminder } from "./reminders.ts";
import { reposExtension } from "./repos/extension.ts";
import { resolveSelfRepoDisplayPath } from "./repos/git-inspect.ts";
import { computeNextRun, parseScheduleInput } from "./schedules/cron.ts";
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
  type UpdateScheduleInput,
  updateSchedule,
} from "./schedules/schedules.ts";
import { skillsExtension } from "./skills/extension.ts";
import { SkillCatalog } from "./skills/loader.ts";
import {
  createSkillScriptTask,
  formatSkillScriptEscalationPrompt,
  listSkillScriptStatuses,
  type SkillScriptRunOutcome,
  type SkillScriptStatusEntry,
  SkillScriptStore,
  type StartedSkillScriptRun,
  type StartSkillScriptOptions,
  startSkillScriptRun,
} from "./skills/scripts.ts";
import { systemExtension } from "./system/extension.ts";
import type { SystemToolsOptions } from "./system/tools.ts";
import type { PerMillionTokenRates } from "./telemetry/conventions.ts";
import type { TelemetryHookCoordinator } from "./telemetry/hooks.ts";
import { buildToolCatalog, type ToolCatalog } from "./tool-groups.ts";
import { watchExtension } from "./watch/extension.ts";
import { WatchStore } from "./watch/store.ts";
import { webExtension } from "./web/extension.ts";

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
  type SetThinkingLevelMeta,
  type SubmitOptions,
};

export interface OpenServiceOptions {
  directory: string;
  buildModels: (credentials: CredentialStore) => Models;
  model: ModelRef;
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
  now?: () => number;
}

export interface AgentService extends KernelService {
  readonly memory: MemoryStore;
  readonly transcriptIndex: TranscriptIndex;
  readonly watch: WatchStore;
  readonly liveVoiceUsage: LiveVoiceUsageStore;
  readonly extract: BoundExtractHelper;
  readonly skillScripts: SkillScriptStore;
  readonly tell: TellNotifier;
  readonly herdr: { client: HerdrClient; watcher: HerdrWatcher } | null;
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
}

export async function openService(options: OpenServiceOptions): Promise<AgentService> {
  const rootDir = options.rootDir ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const isDarwin = platform === "darwin";
  const config = options.config ?? AgentConfigSchema.parse({});
  const skillsConfig = getExtensionConfig(config.extensions, skillsExtension);
  const memoryConfig = getExtensionConfig(config.extensions, memoryExtension);
  const watchConfig = getExtensionConfig(config.extensions, watchExtension);
  const herdrConfig = getExtensionConfig(config.extensions, herdrExtension);
  const macosConfig = getExtensionConfig(config.extensions, macosExtension);
  const reposConfig = getExtensionConfig(config.extensions, reposExtension);
  const webConfig = getExtensionConfig(config.extensions, webExtension);
  const systemConfig = getExtensionConfig(config.extensions, systemExtension);
  const mcpServers = getMcpRemoteServers(config.extensions);
  const defaultThinkingLevel: ModelThinkingLevel = options.thinkingLevel ?? "off";
  const deepModel: ModelRef = options.deepModel ?? options.model;
  const deepThinkingLevel: ModelThinkingLevel = options.deepThinkingLevel ?? defaultThinkingLevel;
  const compactionModel: ModelRef = options.compactionModel ?? options.model;
  const compactionThinkingLevel: ModelThinkingLevel = options.compactionThinkingLevel ?? "off";
  const nowFn = options.now ?? Date.now;
  const soul = options.soulPrompt ?? loadSoulPrompt(rootDir);
  const skills = new SkillCatalog(rootDir, skillsConfig, collectExtensionSkills(AGENT_EXTENSIONS));

  const stores = await openKernelStores({
    directory: options.directory,
    config,
    fallbackRates: options.fallbackRates,
    eventRetention: options.eventRetention,
    artifactRetention: options.artifactRetention,
    onQuestionRequested: options.onQuestionRequested,
    now: nowFn,
  });

  let memoryHygieneTimer: ReturnType<typeof setTimeout> | null = null;
  let runtimeRef: KernelRuntime | null = null;
  let telemetryHooksRef: TelemetryHookCoordinator | null = null;
  let modelsRef: Models | null = null;
  let catalogRef: ToolCatalog | null = null;

  const liveVoiceUsage = new LiveVoiceUsageStore(
    stores.store.appDb,
    nowFn,
    (provider, transport, deltaSeconds, ts) => {
      stores.telemetry.recordLedgerUsage({
        caller: "live_voice",
        provider,
        model: transport,
        durationSeconds: deltaSeconds,
        nowMs: ts,
      });
    },
  );

  const memory = new MemoryStore(stores.store.appDb, stores.store.memoryDir, {
    coreFiles: memoryConfig.core_files,
    maxCoreChars: memoryConfig.max_core_chars,
  });
  const skillScripts = new SkillScriptStore(stores.store.appDb);
  const transcriptIndex = new TranscriptIndex(stores.store.appDb);
  const hostTrustProfiles = collectHostTrustProfiles(config);
  const restrictedHosts = collectRestrictedHosts(config);
  const localWatchPath = resolveLocalPath(rootDir, watchConfig.local_path);
  const watch = new WatchStore(stores.store.appDb, {
    retentionDays: watchConfig.retention_days,
    restrictedRetentionDays: watchConfig.restricted_retention_days,
    restrictedHosts,
    localWatchPath,
  });
  const mcpBridge = await openMcpBridge(
    mcpServers,
    rootDir,
    (message) => {
      process.stderr.write(`${message}\n`);
    },
    {
      authStore: stores.store.mcpAuth,
      hostTrustProfiles,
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
      herdrRestrictedReadRoots: herdrConfig.restricted_read_roots,
      integrations: config.extensions,
      extensions: runtimeExtensions,
      artifacts: stores.artifacts,
      telemetry: stores.telemetry,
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
    if (options.onReminderFired) {
      const delivered = await options.onReminderFired(rem);
      if (delivered !== false) return;
    }
    if (config.channels.tell.enabled) {
      await tell.notify({ title: "Follow-up", body: rem.reply, level: "normal" });
    }
  });

  const notesVaultDir = resolveNotesVaultDir(rootDir, config.extensions);
  let herdr: { client: HerdrClient; watcher: HerdrWatcher } | null = null;
  if (herdrConfig.enabled) {
    const client = new HerdrClient(herdrConfig, options.runner, { hostTrustProfiles });
    const watcher = new HerdrWatcher(stores.store.appDb, client, {
      ignoreFocused: herdrConfig.ignore_focused,
      autoWatchBlocked: herdrConfig.auto_watch_blocked,
      autoWatchDwellMs: herdrConfig.auto_watch_dwell_seconds * 1000,
      onAlert: options.onHerdrAlert,
    });
    herdr = { client, watcher };
  }

  const extensionDisposables: Array<() => void> = [];
  const disposeExtensions = () => {
    for (const dispose of extensionDisposables) {
      dispose();
    }
  };

  const repoAllowedRoots = reposConfig.enabled
    ? reposConfig.allowed_roots.length > 0
      ? reposConfig.allowed_roots
      : herdrConfig.allowed_roots
    : [];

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
    getServiceConfig: () => ({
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
      },
      context: {
        maxTokens: config.context.max_tokens,
        keepRecentTokens: config.context.keep_recent_tokens,
        idleResetHours: config.context.idle_rollover_minutes / 60,
      },
      memory: {
        coreFiles: memoryConfig.core_files,
        maxCoreChars: memoryConfig.max_core_chars,
      },
      policy: {
        deny: config.policy.deny,
        approve: effectiveApproveTools,
        allowReminderLists: config.policy.allow_reminder_lists,
        allowNoteFolders: config.policy.allow_note_folders,
        allowCalendars: config.policy.allow_calendars,
      },
      hostTrustProfiles: listHostTrustProfiles(config),
      channels: {
        unharness: config.channels.unharness.enabled,
        telegram: config.channels.telegram.enabled,
        telegramVoice: config.channels.telegram.voice.enabled,
        telegramMedia: config.channels.telegram.media.enabled,
        tell: config.channels.tell.enabled,
      },
      integrations: {
        macos: {
          calendar: isDarwin && macosConfig.calendar,
          reminders: isDarwin && macosConfig.reminders,
          contacts: isDarwin && macosConfig.contacts,
          notes: isDarwin && macosConfig.notes,
          mail: isDarwin && macosConfig.mail,
          imessageRead: isDarwin && macosConfig.imessage_read,
          imessageSend: isDarwin && macosConfig.imessage_send,
          notesVault: Boolean(notesVaultDir),
        },
        watch: {
          localEnabled: Boolean(localWatchPath),
          ingestEnabled: watchConfig.ingest_enabled,
          pullSourceCount: watchConfig.pull_sources.length,
          retentionDays: watchConfig.retention_days,
          restrictedRetentionDays: watchConfig.restricted_retention_days,
        },
        herdr: {
          enabled: herdrConfig.enabled,
          defaultKind: herdrConfig.default_kind,
          defaultWorktree: herdrConfig.default_worktree,
          ignoreFocused: herdrConfig.ignore_focused,
          allowedKinds: herdrConfig.allowed_kinds,
          allowedMachineCount: herdrConfig.allowed_machines.length,
          restrictedReadRootCount: Object.values(herdrConfig.restricted_read_roots).reduce(
            (sum, roots) => sum + roots.length,
            0,
          ),
        },
        repos: {
          enabled: reposConfig.enabled,
          allowedRootCount: repoAllowedRoots.length,
          selfRepoPath: resolveSelfRepoDisplayPath(rootDir, repoAllowedRoots),
        },
        web: {
          searchEnabled: webConfig.search_enabled,
          fetchEnabled: webConfig.fetch_enabled,
        },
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
        system: {
          enabled: systemConfig.enabled,
          allowActions: systemConfig.allow_actions,
          outdatedPackages: systemConfig.outdated_packages,
          allowedLaunchdLabels: systemConfig.allowed_launchd_labels,
        },
        ...getExtensionStatusSummary(config.extensions, runtimeExtensions),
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
    }),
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

  const githubConfig = getExtensionConfig(config.extensions, githubIntegration);
  const scriptOperatorDestinations = githubConfig.allowed_repos.map(
    (repo) => `github:${repo.toLowerCase()}`,
  );

  let boundExtractRef: BoundExtractHelper | null = null;
  const skillScriptTask = createSkillScriptTask({
    catalog: skills,
    store: skillScripts,
    policy,
    restrictedHosts,
    operatorSuppliedDestinations: scriptOperatorDestinations,
    getTools: () => runtimeRef?.allTools ?? [],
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
  });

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
          fallbackModelId: options.model.modelId,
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
  };

  const readerCfg = getExtensionConfig(config.extensions, readerExtension);
  const readerModelRef: ModelRef = (() => {
    const raw = readerCfg.model?.trim();
    if (raw) {
      const slash = raw.indexOf("/");
      if (slash > 0 && slash < raw.length - 1) {
        return { provider: raw.slice(0, slash), modelId: raw.slice(slash + 1) };
      }
    }
    return options.model;
  })();

  const installedAgentExtensions = instantiateAgentExtensions(
    {
      config: config.extensions,
      fullConfig: config,
      rootDir,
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
      readerModelRef,
      readerThinkingLevel: readerCfg.thinking,
      telemetry: stores.telemetry,
      spendGuard: stores.spendGuard,
      resolveSessionId: stores.resolveSessionIdForConversation,
      resolveToolLabel: (toolName, args, resultText) =>
        policy.getToolLabel(toolName, args, resultText),
      watch,
      localWatchPath,
      herdr,
      skills,
      skillScripts: {
        store: skillScripts,
        task: skillScriptTask,
      },
      tell,
      notesVaultDir,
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
        saveArtifact: async ({ png, title, caption }) => {
          const artLabels = getSessionArtifactLabels(DEFAULT_SESSION_ID);
          const record = await stores.artifacts.put({
            sessionId: DEFAULT_SESSION_ID,
            kind: "image",
            title,
            mimeType: "image/png",
            data: png,
            integrity: artLabels.integrity,
            confidentiality: artLabels.confidentiality,
            ...(caption ? { inlinePreview: caption } : {}),
          });
          stores.events.emitDurable(
            {
              type: "artifact.created",
              artifactId: record.id,
              ...(stores.sessionBridges.get(DEFAULT_SESSION_ID)?.getCurrentRunId()
                ? { runId: stores.sessionBridges.get(DEFAULT_SESSION_ID)?.getCurrentRunId() }
                : {}),
              kind: record.kind,
              title: record.title,
              mimeType: record.mimeType,
              byteSize: record.sizeBytes,
              etag: record.etag,
              ...(record.inlinePreview !== null ? { inlinePreview: record.inlinePreview } : {}),
            },
            DEFAULT_SESSION_ID,
          );
          return { artifactId: record.id };
        },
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
    now: nowFn,
  });

  const catalog = buildToolCatalog(
    [
      ...baseTools.map((t) => t.name),
      ...extensionTools.map((t) => t.name),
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
  const restrictedReadRoots = Object.values(herdrConfig.restricted_read_roots).flat();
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

  const runtime = await assembleKernelRuntime({
    stores,
    config,
    soulPrompt: soul,
    buildModels: options.buildModels,
    model: options.model,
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
      if (memoryHygieneTimer) {
        clearTimeout(memoryHygieneTimer);
        memoryHygieneTimer = null;
      }
      disposeExtensions();
      herdr?.watcher.stop();
      await mcpBridge.close();
    },
    now: nowFn,
  });
  runtimeRef = runtime;

  async function runMemoryHygienePass(
    sessionId = DEFAULT_SESSION_ID,
  ): Promise<{ proposal: MemoryHygieneProposal; job: DeepJobRecord | null }> {
    const proposal = analyzeMemoryHygiene(memory, { now: nowFn() });
    if (proposal.findings.length === 0) {
      return { proposal, job: null };
    }
    const job = await enqueueDeepJob(
      runtime.sessionManager.getSessionConversation(sessionId),
      runtime.deepWorkerTask,
      {
        label: "Weekly memory hygiene",
        goal: buildMemoryHygieneWorkerGoal(proposal),
        allowedTools: [...MEMORY_HYGIENE_WORKER_TOOLS],
      },
      {
        model: deepModel,
        thinkingLevel: deepThinkingLevel,
        now: nowFn,
      },
    );
    return { proposal, job };
  }

  if (memoryConfig.hygiene.enabled) {
    const hygieneSpec = parseScheduleInput({
      cron: memoryConfig.hygiene.schedule,
      timezone: memoryConfig.hygiene.timezone,
    });
    const scheduleNextHygiene = (afterMs: number) => {
      if (runtime.isClosing()) return;
      const nextAt = computeNextRun(hygieneSpec, afterMs);
      if (nextAt === null) return;
      const delayMs = Math.max(1_000, Math.min(nextAt - nowFn(), 2_147_483_647));
      memoryHygieneTimer = setTimeout(() => {
        memoryHygieneTimer = null;
        if (runtime.isClosing()) return;
        const firedAt = nowFn();
        if (firedAt + 1_000 < nextAt) {
          scheduleNextHygiene(firedAt);
          return;
        }
        void runMemoryHygienePass(DEFAULT_SESSION_ID)
          .catch(() => {
            // Background hygiene failure must not crash daemon.
          })
          .finally(() => {
            scheduleNextHygiene(nowFn());
          });
      }, delayMs);
      memoryHygieneTimer.unref?.();
    };
    scheduleNextHygiene(nowFn());
  }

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

  const boundExtract = createExtractHelper({
    models: runtime.models,
    modelRef: readerModelRef,
    thinkingLevel: readerCfg.thinking,
    artifacts: stores.artifacts,
    maxInputChars: readerCfg.max_input_chars,
    maxTokens: readerCfg.max_tokens,
    timeoutMs: readerCfg.timeout_ms,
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
    liveVoiceUsage,
    extract: boundExtract,
    skillScripts,
    tell,
    herdr,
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
    runMemoryHygienePass,
    remind: (due, text, id) => scheduleReminder(runtime.root, reminderTask, due, text, id),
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
  };
}
