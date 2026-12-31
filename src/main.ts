import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { CARD_ARTIFACT_MIME_TYPE } from "@unharness/protocol";
import { MAX_INLINE_PREVIEW_BYTES } from "./artifacts/store.ts";
import {
  buildSchedulesKeyboard,
  executeScheduleAction,
  formatSchedulesCommand,
  handleSlashCommand,
} from "./channels/commands.ts";
import { buildUserInput } from "./channels/media.ts";
import { parseAllowedUsers, TelegramChannel } from "./channels/telegram.ts";
import {
  resolveAttentionRelayConfig,
  resolveAttentionWebhooksConfig,
  UnharnessChannel,
} from "./channels/unharness.ts";
import { transcribeAudioFile } from "./channels/voice.ts";
import {
  collectRestrictedHosts,
  loadConfig,
  resolveHostTrustProfile,
  resolveLocalPath,
} from "./config.ts";
import { DEFAULT_SESSION_ID } from "./events/types.ts";
import { getExtensionConfig } from "./extensions/registry.ts";
import { ProactiveResolutionStore } from "./feedback/resolutions.ts";
import { ProactiveFeedbackStore } from "./feedback/store.ts";
import { followupsExtension } from "./followups/extension.ts";
import { FollowupRouter } from "./followups/router.ts";
import { FollowupTriageRunner } from "./followups/triage.ts";
import {
  type ClaudeApprovalBroker,
  ClaudePermissionRequestSchema,
} from "./herdr/approval-broker.ts";
import { FleetAttentionMonitor } from "./herdr/attention.ts";
import type { HerdrSubscriptionHandle } from "./herdr/client.ts";
import { herdrExtension } from "./herdr/extension.ts";
import { Keepalive } from "./herdr/keepalive.ts";
import { PiBrokerQuestionRequestSchema, PiQuestionBroker } from "./herdr/question-broker.ts";
import {
  createHerdrInboxRouterHandler,
  withdrawCorrelatedHerdrAttention,
} from "./herdr/watcher.ts";
import { BlockerEscalator, type UnansweredBlocker } from "./inbox/blocker-escalation.ts";
import { type DirectEventBusAlert, InboxRouter } from "./inbox/router.ts";
import { type InboxServer, parseInboxTokens, startInboxServer } from "./inbox/server.ts";
import { buildHerdrFocusUrl, type InboxEventRecord, InboxStore, isNoReply } from "./inbox/store.ts";
import { BlockerAdvisor, type BlockerInspectionHost, InboxTriageRunner } from "./inbox/triage.ts";
import { normalizeMcpToolName } from "./mcp/bridge.ts";
import { getMcpRemoteServers, type McpServerConfig } from "./mcp/config.ts";
import {
  buildAgentModels,
  resolveCompactionModelSelection,
  resolveDeepModelSelection,
  resolveFallbackModelRefs,
  resolveModelSelection,
  resolveTriageModelSelection,
} from "./models.ts";
import { formatQuestionAnswer, parseOptionReply } from "./questions/store.ts";
import { type AgentService, openService } from "./service.ts";
import { resolveAgentVersion } from "./version.ts";
import { watchExtension } from "./watch/extension.ts";
import {
  createProactiveWatchDeltaHandler,
  createWatchInboxRouterHandler,
  resolveWatchIngestCredentials,
  startWatchIngestServer,
  type WatchIngestServer,
} from "./watch/ingest.ts";
import { WatchPullScheduler } from "./watch/pull.ts";
import { hasWatchDelta, type WatchIngestDelta } from "./watch/store.ts";

/**
 * Read-only inspection tools on the host that owns a blocked terminal: the daemon's own tools for
 * in-process Herdr events (`herdr:<machine>` clients), or the MCP bridge whose server name or
 * `host` matches the forwarding Inbox client. Repository tools only see the host's own filesystem,
 * so they are offered only for terminals on that host's local Herdr.
 */
function resolveBlockerInspectionHost(
  service: AgentService,
  mcpServers: Record<string, McpServerConfig>,
  event: InboxEventRecord,
): BlockerInspectionHost | null {
  const machine = event.herdr?.machine?.trim().toLowerCase() || "local";
  const target = event.herdr?.pane_id ?? "";
  const onHostFilesystem = machine === "local" && !target.includes("/");
  let toolName: (raw: string) => string;
  if (event.client.startsWith("herdr:")) {
    toolName = (raw) => raw;
  } else {
    const client = normalizeMcpToolName(event.client, "");
    const server = Object.entries(mcpServers).find(
      ([name, srv]) =>
        srv.enabled &&
        (normalizeMcpToolName(name, "") === client ||
          srv.host?.trim().toLowerCase() === event.client.trim().toLowerCase()),
    )?.[0];
    if (!server) return null;
    toolName = (raw) => normalizeMcpToolName(server, raw);
  }
  return {
    unblockTool: toolName("herdr_unblock"),
    has: (tool) =>
      (tool === "herdr_read" || onHostFilesystem) && service.hasReadOnlyTool(toolName(tool)),
    call: (tool, args) => service.callReadOnlyTool(toolName(tool), args),
  };
}

async function main() {
  const config = loadConfig(process.cwd(), process.env);
  const watchConfig = getExtensionConfig(config.extensions, watchExtension);
  const herdrConfig = getExtensionConfig(config.extensions, herdrExtension);
  const followupsConfig = getExtensionConfig(config.extensions, followupsExtension);
  const mcpServers = getMcpRemoteServers(config.extensions);
  const primary = resolveModelSelection(process.env, config.models.primary);
  const deep = resolveDeepModelSelection(process.env, primary, config.models.deep);
  const compaction = resolveCompactionModelSelection(
    process.env,
    primary,
    config.models.compaction,
  );
  const triage =
    (config.inbox.enabled || herdrConfig.enabled || followupsConfig.enabled) &&
    config.inbox.triage.enabled
      ? resolveTriageModelSelection(process.env, primary, config.models.triage)
      : null;
  const fallbackModels = resolveFallbackModelRefs(config.models.fallbacks);
  const { model, thinkingLevel } = primary;
  const stateDir = process.env.AGENT_STATE_DIR || ".state";

  let telegram: TelegramChannel | null = null;
  let unharness: UnharnessChannel | null = null;
  const service = await openService({
    directory: stateDir,
    buildModels: (credentials) =>
      buildAgentModels(credentials, model.provider, process.env, model.modelId, [
        deep.model,
        compaction.model,
        ...fallbackModels,
        ...(triage ? [triage.model] : []),
      ]),
    model,
    thinkingLevel,
    deepModel: deep.model,
    deepThinkingLevel: deep.thinkingLevel,
    compactionModel: compaction.model,
    compactionThinkingLevel: compaction.thinkingLevel,
    config,
    onReminderFired: async (rem) => {
      const chatId = telegram?.getLastChatId();
      if (!telegram || !chatId) return false;
      await telegram.sendText(chatId, rem.reply, { entryId: rem.answerId });
      return true;
    },
    onScheduleRun: async (event) => {
      const chatId = telegram?.getLastChatId();
      if (!telegram || !chatId) return false;
      let body: string;
      if (event.outcome === "delivered" && event.reply) {
        body = `**${event.label}**\n\n${event.reply}`;
      } else if (event.autoPaused) {
        body = `**${event.label}** (\`${event.id}\`) was auto-paused after consecutive failures.\nLast error: ${event.error ?? "unknown error"}`;
      } else {
        body = `**${event.label}** (\`${event.id}\`) failed: ${event.error ?? "unknown error"}`;
      }
      await telegram.sendText(chatId, body);
      return true;
    },
    onDeepJobComplete: async (completion) => {
      const chatId = telegram?.getLastChatId();
      if (!telegram || !chatId) return;
      const body =
        completion.status === "completed"
          ? `**${completion.label}**\n\n${completion.text ?? "(No output returned.)"}`
          : `**${completion.label}** failed: ${completion.error ?? "unknown error"}`;
      await telegram.sendText(chatId, body);
    },
    onWaitNotify: async (event) => {
      const chatId = telegram?.getLastChatId();
      if (telegram && chatId) {
        await telegram.sendText(chatId, event.message);
      }
      if (event.trigger !== "user") {
        await service.tell.notify({
          title: "Agent waiting on provider",
          body: event.message,
          level: "low",
        });
      }
    },
    onSendVisual: config.channels.telegram.enabled
      ? async (png, caption) => {
          const chatId = telegram?.getLastChatId();
          if (!telegram || !chatId) {
            throw new Error("No active Telegram chat ID available for sending visual");
          }
          await telegram.sendPhoto(chatId, png, caption);
        }
      : undefined,
    onSendDraft: config.channels.telegram.enabled
      ? async (draft) => {
          const chatId = telegram?.getLastChatId();
          if (!telegram || !chatId) return;
          await telegram.sendDraft(chatId, draft.body);
        }
      : undefined,
  });

  const report = (value: object) => process.stdout.write(`${JSON.stringify(value)}\n`);

  const periodicWatchPullEnabled =
    watchConfig.pull_interval_seconds > 0 && watchConfig.pull_sources.length > 0;
  let inboxStore: InboxStore | null = null;
  let inboxServer: InboxServer | null = null;
  let inboxRouter: InboxRouter | null = null;
  let questionBroker: PiQuestionBroker | null = null;
  let approvalBroker: ClaudeApprovalBroker | null = null;
  let approvalBrokerExpiryTimer: ReturnType<typeof setInterval> | null = null;
  let brokerDocSub: HerdrSubscriptionHandle | null = null;
  let followupRouter: FollowupRouter | null = null;
  let blockerEscalator: BlockerEscalator | null = null;
  let unsubscribeBlockerEscalator: (() => void) | null = null;
  const onEscalatableWatchAlert = config.channels.tell.escalation.enabled
    ? async (alert: {
        host: string;
        priority: "high" | "emergency";
        title: string;
        body: string;
      }) => {
        await service.scheduleEscalation({
          priority: alert.priority,
          title: alert.title,
          body: alert.body,
          source: `watch:${alert.host}`,
        });
      }
    : undefined;
  const directWatchDeltaHandler =
    watchConfig.proactive_triage && (watchConfig.ingest_enabled || periodicWatchPullEnabled)
      ? createProactiveWatchDeltaHandler({
          minPriority: watchConfig.proactive_min_priority,
          submitAndWait: async (requestId, prompt, sourceHost) => {
            const submission = await service.submit(requestId, prompt, "followUp", { sourceHost });
            return service.waitForReply(submission);
          },
          deliverToTelegram: async (text, answerId) => {
            const lastChatId = telegram?.getLastChatId();
            if (!telegram || !lastChatId) return false;
            await telegram.sendText(lastChatId, text, { entryId: answerId });
            return true;
          },
          isUnharnessEnabled: config.channels.unharness.enabled,
          onEscalatableAlert: onEscalatableWatchAlert,
        })
      : undefined;
  // With the Agent Inbox enabled, Watch deltas take the unified InboxRouter path.
  let inboxWatchDeltaHandler: ReturnType<typeof createWatchInboxRouterHandler> | null = null;
  const onWatchDelta = directWatchDeltaHandler
    ? (delta: WatchIngestDelta) => {
        if (config.inbox.enabled && inboxStore && inboxRouter) {
          inboxWatchDeltaHandler ??= createWatchInboxRouterHandler({
            minPriority: watchConfig.proactive_min_priority,
            store: inboxStore,
            router: inboxRouter,
            mcpServers,
            onEscalatableAlert: onEscalatableWatchAlert,
          });
          return inboxWatchDeltaHandler(delta);
        }
        return directWatchDeltaHandler(delta);
      }
    : undefined;

  let watchServer: WatchIngestServer | null = null;
  if (watchConfig.ingest_enabled) {
    const credentials = resolveWatchIngestCredentials(process.env);
    watchServer = startWatchIngestServer({
      bind: watchConfig.ingest_bind,
      port: watchConfig.ingest_port,
      credentials,
      store: service.watch,
      onDelta: onWatchDelta,
    });
  }

  let watchPuller: WatchPullScheduler | null = null;
  if (periodicWatchPullEnabled) {
    watchPuller = new WatchPullScheduler({
      sources: watchConfig.pull_sources,
      intervalSeconds: watchConfig.pull_interval_seconds,
      resolveTrustProfile: (host) => resolveHostTrustProfile(config, host),
      deliverSnapshot: (snapshot) => {
        const stored = service.watch.ingest(snapshot);
        if (onWatchDelta && hasWatchDelta(stored)) {
          Promise.resolve(
            onWatchDelta({
              host: stored.host,
              newItems: stored.newItems,
              escalatedItems: stored.escalatedItems,
              newFollowups: stored.newFollowups,
            }),
          ).catch(() => {});
        }
      },
      onSourceError: (host, error) => {
        process.stderr.write(`watch-pull [${host}]: ${error.message}\n`);
      },
      onLeaseError: (host, error) => {
        process.stderr.write(`watch-pull [${host}]: ${error.message}\n`);
      },
    });
    watchPuller.start();
  }

  const feedbackStore = new ProactiveFeedbackStore(service.store.appDb);
  const resolutionStore = new ProactiveResolutionStore(service.store.appDb);
  const emitProactiveEventBusAlert = async (alert: DirectEventBusAlert): Promise<void> => {
    resolutionStore.recordCorrelation({
      messageId: alert.messageId,
      sessionId: DEFAULT_SESSION_ID,
      origin: "proactive",
      source: alert.source,
      inboxClient: alert.correlation?.inboxClient,
      inboxEventId: alert.correlation?.inboxEventId,
      followupId: alert.correlation?.followupId,
      anchorKey: alert.correlation?.anchorKey,
      url: alert.correlation?.url,
    });
    const recordPassive = () =>
      service
        .recordProactiveAlert({
          messageId: alert.messageId,
          source: alert.source,
          title: alert.card?.title ?? alert.source,
          body: alert.text,
        })
        .catch(() => {});

    if (alert.card) {
      try {
        const cardInlinePreview =
          Buffer.byteLength(alert.card.json, "utf8") <= MAX_INLINE_PREVIEW_BYTES
            ? alert.card.json
            : null;
        const cardRecord = await service.artifacts.put({
          sessionId: DEFAULT_SESSION_ID,
          kind: "card",
          title: alert.card.title,
          mimeType: CARD_ARTIFACT_MIME_TYPE,
          data: alert.card.json,
          inlinePreview: cardInlinePreview,
        });
        service.events.emitDurable(
          {
            type: "artifact.created",
            artifactId: cardRecord.id,
            messageId: alert.messageId,
            kind: cardRecord.kind,
            title: cardRecord.title,
            mimeType: cardRecord.mimeType,
            byteSize: cardRecord.sizeBytes,
            etag: cardRecord.etag,
            ...(cardRecord.inlinePreview !== null
              ? { inlinePreview: cardRecord.inlinePreview }
              : {}),
          },
          DEFAULT_SESSION_ID,
        );
        service.events.emitDurable(
          {
            type: "message.created",
            messageId: alert.messageId,
            role: "assistant",
            origin: "proactive",
            source: alert.source,
            pushUrgency: alert.pushUrgency,
            notificationTag: alert.notificationTag,
            parts: [{ type: "artifact", artifactId: cardRecord.id }],
          },
          DEFAULT_SESSION_ID,
        );
        await recordPassive();
        return;
      } catch {
        // Fall back to plain-text alert emission if artifact persistence fails.
      }
    }
    service.events.emitDurable(
      {
        type: "message.created",
        messageId: alert.messageId,
        role: "assistant",
        origin: "proactive",
        source: alert.source,
        pushUrgency: alert.pushUrgency,
        notificationTag: alert.notificationTag,
        parts: [{ type: "text", text: alert.text }],
      },
      DEFAULT_SESSION_ID,
    );
    await recordPassive();
  };
  const fleetAttention = service.fleet?.attention ?? null;
  const runReporter = service.runReporter;
  const attentionMonitor =
    service.fleet && fleetAttention
      ? new FleetAttentionMonitor({
          fleet: service.fleet,
          attention: fleetAttention,
          mode: () => service.supervision.getStatus().mode,
          herdrFocusBaseUrl: config.inbox.herdr_focus_base_url,
          stuckRun: (entry, status, mode) => runReporter?.stuckRun(entry, status, mode) ?? null,
          onStatus: (status) =>
            runReporter?.observe(status, {
              mode: service.supervision.getStatus().mode,
              deliver: (report) =>
                emitProactiveEventBusAlert({
                  messageId: `msg_fleet_run_${crypto.randomUUID()}`,
                  source: "fleet:run",
                  text: report.text,
                  pushUrgency: report.urgency,
                  notificationTag: report.tag,
                  card: {
                    title: report.card.title ?? report.text,
                    json: JSON.stringify(report.card),
                  },
                  ...(report.focusUrl ? { correlation: { url: report.focusUrl } } : {}),
                }),
            }),
          notify: (notice) =>
            emitProactiveEventBusAlert({
              messageId: `msg_fleet_attention_${crypto.randomUUID()}`,
              source: "fleet:attention",
              text: notice.text,
              pushUrgency: notice.urgency,
              notificationTag: notice.tag,
              ...(notice.focusUrl ? { correlation: { url: notice.focusUrl } } : {}),
            }),
          withdraw: (tag) => unharness?.supersedePushTag(tag, "Attention resolved"),
          onError: (error) =>
            process.stderr.write(
              `fleet-attention: ${error instanceof Error ? error.message : String(error)}\n`,
            ),
        })
      : null;
  const keepaliveConfig = config.supervision.keepalive;
  const keepalive = service.fleet
    ? new Keepalive({
        store: service.runs.store,
        fleet: service.fleet,
        mode: () => service.supervision.getStatus().mode,
        continuePrompt: keepaliveConfig.continue_prompt,
        minIntervalSeconds: keepaliveConfig.min_interval_seconds,
        toolFor: (host, rawTool) => service.hostToolFor(host, rawTool),
        execute: (call, derived) => service.executeRunAction(call, derived),
        escalate: (run, text) =>
          emitProactiveEventBusAlert({
            messageId: `msg_fleet_keepalive_${crypto.randomUUID()}`,
            source: "fleet:keepalive",
            text,
            pushUrgency: "high",
            notificationTag: `fleet:keepalive:${run.id}`,
          }),
        onError: (error) =>
          process.stderr.write(
            `fleet-keepalive: ${error instanceof Error ? error.message : String(error)}\n`,
          ),
      })
    : null;
  if (followupsConfig.enabled) {
    const restrictedHosts = collectRestrictedHosts(config);
    const followupTriageRunner = triage
      ? new FollowupTriageRunner({
          models: service.models,
          modelRef: triage.model,
          thinkingLevel: triage.thinkingLevel,
          timeoutMs: config.inbox.triage.timeout_ms,
          maxPrefsChars: config.inbox.triage.max_prefs_chars,
          telemetry: service.telemetry,
          spendGuard: service.spendGuard,
          loadPreferences: (maxChars) => service.memory.readNotificationPreferences(maxChars),
        })
      : null;
    followupRouter = new FollowupRouter({
      store: service.followups,
      config: followupsConfig,
      restrictedHosts,
      resolveTrustProfile: (host) => resolveHostTrustProfile(config, host),
      triageCandidate: followupTriageRunner
        ? (host, candidate) => followupTriageRunner.evaluate(host, candidate)
        : undefined,
      deliverToTelegram: async (text) => {
        const lastChatId = telegram?.getLastChatId();
        if (!telegram || !lastChatId) return false;
        await telegram.sendText(lastChatId, text);
        return true;
      },
      emitToEventBus: emitProactiveEventBusAlert,
    });
    followupRouter.start();
  }

  if (config.inbox.enabled || service.herdr) {
    inboxStore = new InboxStore(service.store.appDb, {
      retentionDays: config.inbox.retention_days,
    });
    const triageRunner = triage
      ? new InboxTriageRunner({
          models: service.models,
          modelRef: triage.model,
          thinkingLevel: triage.thinkingLevel,
          store: inboxStore,
          config: config.inbox.triage,
          feedbackStore,
          telemetry: service.telemetry,
          spendGuard: service.spendGuard,
          onEvaluated: service.shadow
            ? (input) => {
                service.shadow?.maybeScheduleShadowTriage(input);
              }
            : undefined,
          loadPreferences: (maxChars) => service.memory.readNotificationPreferences(maxChars),
        })
      : null;
    const supervision = service.supervision;
    const blockerAdvisor = triage
      ? new BlockerAdvisor({
          models: service.models,
          modelRef: triage.model,
          thinkingLevel: triage.thinkingLevel,
          timeoutMs: config.inbox.triage.timeout_ms,
          telemetry: service.telemetry,
          spendGuard: service.spendGuard,
          resolveHost: (event) => resolveBlockerInspectionHost(service, mcpServers, event),
        })
      : null;
    const herdrClient = service.herdr?.client;
    const defaultBrokerDwellSeconds = config.inbox.sources["herdr:*"]?.desk_dwell_seconds ?? 60;
    questionBroker = new PiQuestionBroker({
      db: service.store.appDb,
      questions: service.questions,
      presence: supervision,
      events: service.events,
      defaultDeskDwellSeconds: defaultBrokerDwellSeconds,
      herdrFocusBaseUrl: config.inbox.herdr_focus_base_url,
      autopilot: service.autopilot,
      writeDoc: herdrClient
        ? (key, value, machine) => herdrClient.setDoc(key, value, machine)
        : undefined,
    });
    approvalBroker = service.approvalBroker;
    const activeQuestionBroker = questionBroker;
    service.setHerdrBrokerActiveCheck((groupKey) =>
      activeQuestionBroker.hasActiveForHerdrGroupKey(groupKey),
    );
    const fleetQuestionBroker = questionBroker;
    const fleetApprovalBroker = approvalBroker;
    service.fleet?.addPendingSource(() => [
      ...fleetQuestionBroker
        .listActiveHerdrGroupKeys()
        .map((groupKey) => ({ groupKey, kind: "operator_question" as const })),
      ...fleetApprovalBroker
        .listActiveHerdrGroupKeys()
        .map((groupKey) => ({ groupKey, kind: "operator_approval" as const })),
    ]);
    approvalBrokerExpiryTimer = setInterval(() => {
      approvalBroker?.expireDue();
      questionBroker?.expireDue();
    }, 30_000);
    approvalBrokerExpiryTimer.unref?.();
    const focusBaseUrl = config.inbox.herdr_focus_base_url;
    const brokerBlocker = (record: {
      client: string;
      herdrGroupKey: string | null;
      machine: string | null;
      agent: string | null;
      paneId: string | null;
    }): UnansweredBlocker[] =>
      record.herdrGroupKey
        ? [
            {
              client: record.client,
              groupKey: record.herdrGroupKey,
              label: record.agent || record.paneId || "Agent",
              focusUrl: buildHerdrFocusUrl(
                { machine: record.machine ?? undefined, pane_id: record.paneId ?? undefined },
                focusBaseUrl,
              ),
            },
          ]
        : [];
    const escalator = new BlockerEscalator({
      escalation: config.channels.tell.escalation,
      sources: config.inbox.sources,
      mode: () => supervision.getStatus().mode,
      listOpenRequests: () => [
        ...fleetQuestionBroker.listOpen().flatMap(brokerBlocker),
        ...fleetApprovalBroker.listPending().flatMap(brokerBlocker),
      ],
      schedule: (input) => service.scheduleEscalation(input),
      listActive: () => service.listEscalations(),
      acknowledge: (tag) => service.acknowledgeEscalations(tag, "blocker_closed"),
      onError: (error) =>
        process.stderr.write(
          `blocker-escalation: ${error instanceof Error ? error.message : String(error)}\n`,
        ),
    });
    blockerEscalator = escalator;
    unsubscribeBlockerEscalator = service.events.subscribe((event) => {
      if (event.type === "supervision.mode_changed") escalator.handleModeChange(event.data.to);
      else if (event.type.startsWith("question.") || event.type.startsWith("approval.")) {
        escalator.requestSync();
      }
    });
    escalator.syncRequests();
    inboxRouter = new InboxRouter({
      store: inboxStore,
      config: config.inbox,
      presence: supervision,
      feedbackStore,
      resolveTrustProfile: (client) => resolveHostTrustProfile(config, client),
      triageEvent: triageRunner ? (event) => triageRunner.evaluate(event) : undefined,
      runSkillScript: async ({ scriptRef, event, sourceHost, presence }) => {
        const started = await service.runSkillScript(scriptRef, {
          trigger: "inbox",
          eventId: event.id,
          sourceHost,
          input: {
            trigger: "inbox",
            presence,
            event: {
              id: event.id,
              client: event.client,
              kind: event.kind,
              urgency: event.urgency,
              project: event.project,
              tags: event.tags ?? [],
              summary: event.summary,
              details: event.details,
              herdr: event.herdr ?? null,
              createdAt: event.createdAt,
            },
          },
          wait: true,
        });
        return (
          started.outcome ?? {
            runId: started.runId,
            scriptRef,
            trigger: "inbox",
            status: "failed",
            notify: false,
            notificationText: null,
            notificationUrgency: "normal",
            outputText: "",
            toolCalls: 0,
            durationMs: 0,
            error: "Skill script inbox run did not return an outcome.",
          }
        );
      },
      submitAndWait: async (requestId, prompt, sourceHost) => {
        const submission = await service.submit(requestId, prompt, "followUp", { sourceHost });
        return service.waitForReply(submission);
      },
      deliverToTelegram: async (text, entryId) => {
        const lastChatId = telegram?.getLastChatId();
        if (!telegram || !lastChatId) return false;
        await telegram.sendText(lastChatId, text, { entryId });
        return true;
      },
      emitToEventBus: emitProactiveEventBusAlert,
      deskAttention: attentionMonitor !== null,
      onHerdrEvent: () => attentionMonitor?.requestRefresh(),
      // Run members' completions wait for the run report, which the attention refresh drives.
      ...(attentionMonitor && runReporter
        ? { isRunCompletion: (event) => runReporter.isRunCompletion(event) }
        : {}),
      adviseBlocker: blockerAdvisor ? (event) => blockerAdvisor.advise(event) : undefined,
      blockerEscalation: escalator,
      hasActiveHerdrBrokerRequest: (groupKey) =>
        Boolean(
          questionBroker?.hasActiveForHerdrGroupKey(groupKey) ||
            approvalBroker?.hasActiveForHerdrGroupKey(groupKey),
        ),
      onHerdrResolved: ({ groupKey, event }) => {
        void questionBroker?.cancelByHerdrGroupKey(groupKey, "resolved_at_desk").catch(() => {});
        approvalBroker?.cancelByHerdrGroupKey(groupKey, "resolved_at_desk");
        withdrawCorrelatedHerdrAttention({
          groupKey,
          questions: service.questions,
          policy: service.policy,
          events: service.events,
          supersedePushTag: (tag, body) => unharness?.supersedePushTag(tag, body),
          summary: event.summary,
        });
      },
    });
    supervision.setLeaveDeskHandler(() => {
      void inboxRouter?.promoteDeskDwellForAway().catch(() => {});
      questionBroker?.promoteForAway();
    });
    inboxRouter.start();
    if (config.inbox.enabled) {
      const credentials = parseInboxTokens(process.env.AGENT_INBOX_TOKENS);
      inboxServer = startInboxServer({
        bind: config.inbox.bind,
        port: config.inbox.port,
        credentials,
        store: inboxStore,
        presence: supervision.presence,
        supervision,
        questionBroker,
        approvalBroker,
        rateLimitPerMinute: config.inbox.rate_limit_per_minute,
        adapters: config.inbox.adapters,
        allowQueryToken: config.inbox.allow_query_token,
        onEvent: async (event) => {
          await inboxRouter?.handleEvent(event);
        },
        recordFollowupIdempotencyKey: (client, key) =>
          service.followups.recordIdempotencyKey(client, key),
        onFollowupCandidate: async (client, candidate) => {
          await followupRouter?.handleCandidate(client, candidate);
        },
        onFollowupSync: (client, sync) => {
          followupRouter?.handleSync(client, sync);
        },
      });
    }
  }

  if (config.channels.telegram.enabled) {
    const botToken = process.env.TELEGRAM_BOT_TOKEN ?? "";
    const allowedUsers = parseAllowedUsers(process.env.TELEGRAM_ALLOWED_USERS);
    telegram = new TelegramChannel({
      token: botToken,
      allowedUsers,
      db: service.store.appDb,
      pollTimeoutSeconds: config.channels.telegram.poll_timeout_seconds,
      debounceMs: config.channels.telegram.debounce_ms,
      adaptiveDebounce: config.channels.telegram.adaptive_debounce,
      transcribeVoice: config.voice.stt.enabled
        ? (audioPath, opts) =>
            transcribeAudioFile(
              audioPath,
              config.voice.stt,
              {
                onUsage: (usage) => {
                  service.telemetry.recordExternalUsage({
                    caller: "stt",
                    operation: "stt",
                    provider: usage.provider,
                    model: usage.model,
                    requests: 1,
                    ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
                    ...(usage.outputTokens !== undefined
                      ? { outputTokens: usage.outputTokens }
                      : {}),
                    durationSeconds: usage.durationSeconds,
                    costUsd: usage.costUsd,
                    costSource: usage.costSource,
                  });
                },
              },
              opts?.durationSeconds !== undefined
                ? { durationSeconds: opts.durationSeconds }
                : undefined,
            )
        : undefined,
      mediaEnabled: config.channels.telegram.media.enabled,
      maxDownloadBytes: config.channels.telegram.media.max_download_mb * 1024 * 1024,
      maxImagesPerMessage: config.channels.telegram.media.max_images_per_message,
    });

    service.policy.setApprovalRequestHandler(async (approval) => {
      const pendingCount = service.policy.listPending().length;
      await telegram?.sendApprovalPrompt(approval, undefined, { pendingCount });
      await service.tell.notify({
        title: "Agent approval needed",
        body: approval.summary,
        level: "high",
      });
    });

    service.setQuestionRequestHandler(async (question) => {
      await telegram?.sendQuestionPrompt(question);
    });

    await telegram.start({
      onMessage: async (msg) => {
        await service.acknowledgeEscalations("all", "reply").catch(() => {});
        const content = buildUserInput(
          msg.text || (msg.images && msg.images.length > 0 ? "[Image]" : ""),
          msg.images,
        );
        const submission = await service.submit(
          msg.requestId,
          content,
          config.channels.telegram.when_busy,
          { conversational: true, receivedAt: msg.receivedAt },
        );
        return {
          wait: () => service.waitForReply(submission),
        };
      },
      onApprovalDecision: async (event) => {
        if (event.approvalId !== "all" && approvalBroker?.getByApprovalId(event.approvalId)) {
          const resolved = approvalBroker.resolveByOperator(event.approvalId, event.decision);
          if (!resolved.ok) return `Approval ${event.approvalId}: ${resolved.error}.`;
          return event.decision === "approved"
            ? `Allowed Claude Code permission request (${event.approvalId}).`
            : `Denied Claude Code permission request (${event.approvalId}).`;
        }
        const res =
          event.approvalId === "all"
            ? await service.resolveAllApprovals(event.decision)
            : await service.resolveApproval(event.approvalId, event.decision);
        if (res.reply) {
          await telegram?.sendText(event.chatId, res.reply);
        }
        return res.message;
      },
      onQuestionAnswer: async (event) => {
        const question = service.questions.get(event.questionId);
        if (event.text !== undefined && question?.state !== "open") return null;
        if (!question) return "Question not found.";
        let reply: { optionIds: string[]; note: string };
        if (event.text !== undefined) {
          reply = parseOptionReply(event.text, question.options);
        } else {
          const option = question.options[event.optionIndex ?? -1];
          if (!option) return "Invalid option.";
          reply = { optionIds: [option.id], note: "" };
        }
        const messageId = `msg_tg_q_${Date.now().toString(36)}`;
        const answerResult = service.questions.answer(event.questionId, {
          sessionId: DEFAULT_SESSION_ID,
          optionIds: reply.optionIds,
          text: reply.note,
          answerMessageId: messageId,
          resolvedBy: `telegram:${event.actorId}`,
        });
        if (!answerResult.ok) {
          if (answerResult.error === "expired") {
            service.events.emitDurable(
              {
                type: "question.resolved",
                sessionId: answerResult.question.sessionId,
                questionId: event.questionId,
                status: "expired",
              },
              answerResult.question.sessionId,
            );
            return "Question expired.";
          }
          if (answerResult.error === "already_closed") {
            return `Question already ${answerResult.state}.`;
          }
          if (answerResult.error === "option_required") {
            return "Reply to the question with its option numbers.";
          }
          return "Could not answer question.";
        }

        const requestId = `tg:q:${messageId}`;
        const optionIds = answerResult.matchedOptions.map((opt) => opt.id);
        service.events.emitDurable(
          {
            type: "message.created",
            messageId,
            role: "user",
            origin: "user",
            channel: "telegram",
            disposition: "started",
            replyTo: event.questionId,
            ...(optionIds.length > 0 ? { optionIds } : {}),
            parts: [{ type: "text", text: answerResult.answerText }],
          },
          DEFAULT_SESSION_ID,
        );
        const isBrokerOwned = questionBroker?.ownsQuestion(event.questionId) === true;
        service.events.emitDurable(
          {
            type: "question.resolved",
            sessionId: DEFAULT_SESSION_ID,
            questionId: event.questionId,
            status: "answered",
            answerMessageId: messageId,
            resolvedBy: `telegram:${event.actorId}`,
          },
          DEFAULT_SESSION_ID,
        );
        if (isBrokerOwned && questionBroker) {
          await questionBroker.handleQuestionAnswered(event.questionId, {
            optionIds,
            text: answerResult.note,
            resolvedBy: `telegram:${event.actorId}`,
          });
          return `Answered: ${answerResult.answerText}`;
        }

        const llmText = formatQuestionAnswer(
          event.questionId,
          answerResult.matchedOptions,
          answerResult.answerText,
        );
        const submission = await service.submit(
          requestId,
          llmText,
          config.channels.telegram.when_busy,
          { conversational: true },
        );
        void service
          .waitForReply(submission)
          .then(async (reply) => {
            if (reply?.text && !isNoReply(reply.text)) {
              await telegram?.sendText(event.chatId, reply.text, { entryId: reply.answerId });
            }
          })
          .catch(() => {});

        return `Answered: ${answerResult.answerText}`;
      },
      onScheduleAction: (event) => executeScheduleAction(service, event.action, event.scheduleId),
      onSlashCommand: async (command, args) => {
        if (command === "schedules" && (!args.trim() || args.trim().toLowerCase() === "all")) {
          const includeInactive = args.trim().toLowerCase() === "all";
          const schedules = await service.listSchedules(includeInactive);
          const keyboard = buildSchedulesKeyboard(schedules);
          return {
            text: formatSchedulesCommand(schedules),
            ...(keyboard.length > 0 ? { inlineKeyboard: keyboard } : {}),
          };
        }
        return handleSlashCommand(service, command, args);
      },
    });
  } else {
    service.policy.setApprovalRequestHandler(async (approval) => {
      await service.tell.notify({
        title: "Agent approval needed",
        body: `${approval.id}: ${approval.summary}`,
        level: "high",
      });
    });
  }

  if (config.channels.unharness.enabled) {
    const uhCfg = config.channels.unharness;
    const staticDir = uhCfg.static_dir ? resolveLocalPath(process.cwd(), uhCfg.static_dir) : null;
    const attentionRelayRes = resolveAttentionRelayConfig(uhCfg.attention_relay, process.env);
    if (attentionRelayRes.enabled && !attentionRelayRes.ok) {
      console.error(
        `[unharness] attention_relay disabled at startup (fail-closed): ${attentionRelayRes.reason}`,
      );
    }
    const attentionWebhooksRes = resolveAttentionWebhooksConfig(
      uhCfg.attention_webhooks,
      process.env,
    );
    for (const err of attentionWebhooksRes.errors) {
      console.error(`[unharness] skipping misconfigured attention_webhook: ${err}`);
    }
    unharness = new UnharnessChannel({
      service,
      bind: uhCfg.bind,
      port: uhCfg.port,
      backendId: uhCfg.backend_id,
      displayName: uhCfg.display_name,
      version: resolveAgentVersion(),
      defaultBusyMode: uhCfg.when_busy,
      maxAttachmentBytes: uhCfg.max_attachment_mb * 1024 * 1024,
      publicOrigin: uhCfg.public_origin || undefined,
      allowedOrigins: uhCfg.allowed_origins,
      trustCloudflareHeaders: uhCfg.trust_cloudflare_headers,
      vapidSubject: uhCfg.vapid_subject || undefined,
      staticDir,
      messageFeedback: uhCfg.message_feedback,
      feedbackStore,
      resolutionStore,
      inboxStore: inboxStore ?? undefined,
      attentionRelay:
        attentionRelayRes.enabled && attentionRelayRes.ok
          ? {
              auth: attentionRelayRes.auth,
              backendNames: attentionRelayRes.backendNames,
            }
          : undefined,
      attentionWebhooks:
        attentionWebhooksRes.webhooks.length > 0 ? attentionWebhooksRes.webhooks : undefined,
      ownsBrokerQuestion: questionBroker
        ? (questionId) => questionBroker?.ownsQuestion(questionId) === true
        : undefined,
      onQuestionAnswered: questionBroker
        ? async (questionId, answer) => {
            const res = await questionBroker?.handleQuestionAnswered(questionId, answer);
            return res?.handled === true;
          }
        : undefined,
      onQuestionDismissed: questionBroker
        ? (questionId) => {
            questionBroker?.dismissByQuestionId(questionId);
          }
        : undefined,
      onApprovalResolved: approvalBroker
        ? (approval, decision) => {
            return approvalBroker?.handleApprovalResolved(approval.id, decision) !== null;
          }
        : undefined,
      liveVoiceConfig: uhCfg.live_voice,
      ttsConfig: uhCfg.tts,
      voiceConfig: config.voice.stt.enabled ? config.voice.stt : undefined,
    });
    unharness.start();
    void unharness.refreshLiveVoiceModels();
  }
  attentionMonitor?.start();
  keepalive?.start(config.supervision.attention.refresh_seconds * 1000);
  service.brief.observeMode(service.supervision.getStatus().mode);
  const unsubscribeBrief = service.events.subscribe((event) => {
    if (event.type !== "supervision.mode_changed") return;
    void service.brief
      .handleModeChange(event.data.from, event.data.to)
      .then(async (brief) => {
        if (!brief) return;
        await emitProactiveEventBusAlert({
          messageId: `msg_return_brief_${crypto.randomUUID()}`,
          source: "fleet:brief",
          text: brief.text,
          pushUrgency: "low",
          notificationTag: "fleet:brief",
        });
        if (config.channels.tell.enabled) {
          await service.tell.notify({ title: "Return brief", body: brief.summary, level: "low" });
        }
      })
      .catch((error) =>
        process.stderr.write(
          `return-brief: ${error instanceof Error ? error.message : String(error)}\n`,
        ),
      );
  });

  if (service.herdr && inboxStore && inboxRouter) {
    service.herdr.watcher.setAlertHandler(
      createHerdrInboxRouterHandler({
        store: inboxStore,
        router: inboxRouter,
      }),
    );
    await service.herdr.watcher.start();
    if (questionBroker || approvalBroker) {
      const questionReqPrefix = "agent.broker.question.req.";
      const approvalReqPrefix = "agent.broker.approval.req.";
      const herdrClientRef = service.herdr.client;
      brokerDocSub = herdrClientRef.subscribeDocs([questionReqPrefix, approvalReqPrefix], {
        onDoc: (doc) => {
          if (doc.name.startsWith(questionReqPrefix) && questionBroker) {
            const requestId = doc.name.slice(questionReqPrefix.length).trim();
            if (!requestId || !/^[A-Za-z0-9._:-]{1,64}$/.test(requestId)) return;
            if (doc.value === null) {
              void questionBroker.cancel(requestId, "cancelled_via_doc").catch(() => {});
              return;
            }
            if (typeof doc.value !== "object" || Array.isArray(doc.value)) return;
            const rec = doc.value as Record<string, unknown>;
            if (rec.action === "cancel") {
              const reason =
                typeof rec.reason === "string" && rec.reason.trim()
                  ? rec.reason.trim().slice(0, 120)
                  : "cancelled_via_doc";
              void questionBroker.cancel(requestId, reason).catch(() => {});
              return;
            }
            const parsed = PiBrokerQuestionRequestSchema.safeParse({
              ...rec,
              request_id: requestId,
              ...(doc.machine && !rec.machine ? { machine: doc.machine } : {}),
            });
            if (!parsed.success) return;
            const clientName = doc.machine?.trim() || "herdr-doc";
            try {
              questionBroker.submit(clientName, parsed.data);
            } catch {
              // Ignore duplicate/conflict from malformed federated doc writes.
            }
            return;
          }

          if (doc.name.startsWith(approvalReqPrefix) && approvalBroker) {
            const requestId = doc.name.slice(approvalReqPrefix.length).trim();
            if (!requestId || !/^[A-Za-z0-9._:-]{1,64}$/.test(requestId)) return;
            if (doc.value === null) {
              approvalBroker.cancel(requestId, "cancelled_via_doc");
              return;
            }
            if (typeof doc.value !== "object" || Array.isArray(doc.value)) return;
            const rec = doc.value as Record<string, unknown>;
            if (rec.action === "cancel") {
              const reason =
                typeof rec.reason === "string" && rec.reason.trim()
                  ? rec.reason.trim().slice(0, 120)
                  : "cancelled_via_doc";
              approvalBroker.cancel(requestId, reason);
              return;
            }
            const parsed = ClaudePermissionRequestSchema.safeParse({
              ...rec,
              request_id: requestId,
              ...(doc.machine && !rec.machine ? { machine: doc.machine } : {}),
            });
            if (!parsed.success) return;
            const clientName = doc.machine?.trim() || "herdr-doc";
            void approvalBroker
              .submit(clientName, parsed.data)
              .then((submitted) => {
                if (submitted.status === "passthrough") {
                  return herdrClientRef.setDoc(
                    `agent.broker.approval.${submitted.requestId}`,
                    {
                      request_id: submitted.requestId,
                      status: "passthrough",
                      hook_output: {},
                      resolved_at: Date.now(),
                    },
                    parsed.data.machine,
                  );
                }
              })
              .catch(() => {
                // Best-effort federated approval doc transport.
              });
          }
        },
        onError: () => {
          // Best-effort federated doc transport; HTTP broker remains active.
        },
      });
    }
  }

  const rawDrainMs = Number(process.env.AGENT_SHUTDOWN_DRAIN_MS);
  const shutdownDrainMs =
    Number.isFinite(rawDrainMs) && rawDrainMs >= 0 ? Math.min(rawDrainMs, 120_000) : 25_000;

  let closePromise: Promise<void> | null = null;
  let resolveShutdownSignal: (() => void) | null = null;
  const close = (): Promise<void> => {
    if (closePromise) return closePromise;
    closePromise = (async () => {
      resolveShutdownSignal?.();
      process.stdin.destroy();

      // Phase 1: Stop accepting new ingress and flush already-received messages.
      if (telegram) await telegram.stopPolling();
      if (unharness) await unharness.stop();
      if (watchPuller) await watchPuller.stop();
      if (watchServer) await watchServer.stop();
      service.herdr?.watcher.stop();
      await attentionMonitor?.stop();
      keepalive?.stop();
      brokerDocSub?.close();
      if (approvalBrokerExpiryTimer) clearInterval(approvalBrokerExpiryTimer);
      questionBroker?.stop();
      unsubscribeBlockerEscalator?.();
      unsubscribeBrief();
      blockerEscalator?.stop();
      service.supervision.stop();
      if (inboxServer) await inboxServer.stop();
      if (inboxRouter) await inboxRouter.stop();
      followupRouter?.stop();

      // Phase 2: Drain active turns and outbound replies within the grace window.
      if (shutdownDrainMs > 0) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          (async () => {
            await service.harness.waitForIdle(context);
            if (telegram) await telegram.waitForReplies();
          })().catch(() => {}),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, shutdownDrainMs);
          }),
        ]);
        if (timer) clearTimeout(timer);
      }

      // Phase 3: Final teardown (harness closes before MCP bridge and SQLite lock).
      if (telegram) await telegram.stop();
      await service.close();
      cleanupSessionResources();
    })();
    return closePromise;
  };

  process.once("SIGINT", () => {
    void close();
  });
  process.once("SIGTERM", () => {
    void close();
  });

  report({
    status: "ready",
    provider: model.provider,
    model: model.modelId,
    thinkingLevel,
    deepProvider: deep.model.provider,
    deepModel: deep.model.modelId,
    deepThinkingLevel: deep.thinkingLevel,
    telegram: Boolean(telegram),
    unharness: unharness ? unharness.url : false,
    watchIngest: watchServer ? watchServer.url : false,
    watchPullIntervalSeconds: watchPuller ? watchConfig.pull_interval_seconds : 0,
    inbox: inboxServer ? inboxServer.mcpUrl : false,
    herdr: Boolean(service.herdr),
  });

  // Headless NDJSON stdin control loop (also keeps daemon alive when running under Hum/launchd).
  const keepAliveForServices = Boolean(
    telegram || unharness || watchServer || watchPuller || inboxServer || service.herdr,
  );
  try {
    let pending = "";
    process.stdin.setEncoding("utf8");
    try {
      for await (const chunk of process.stdin) {
        pending += chunk;
        for (;;) {
          const end = pending.indexOf("\n");
          if (end === -1) break;
          if (end > 32_768) throw new Error("Input too large");
          const line = pending.slice(0, end);
          pending = pending.slice(end + 1);
          if (!line.trim()) continue;
          try {
            const command = JSON.parse(line);
            switch (command.op) {
              case "input": {
                if (typeof command.id !== "string" || typeof command.text !== "string") {
                  throw new Error("Invalid input");
                }
                const submission = await service.submit(command.id, command.text, command.mode);
                report({ status: "accepted", submission: submission.id });
                break;
              }
              case "wait":
                await service.root.waitForIdle(context);
                report({ status: "idle" });
                break;
              case "remind":
                if (typeof command.text !== "string") throw new Error("Invalid reminder");
                await service.remind(command.due, command.text, command.id);
                report({ status: "scheduled" });
                break;
              case "approve":
              case "deny": {
                if (typeof command.id !== "string") throw new Error("Invalid approval id");
                const decision = command.op === "approve" ? "approved" : "denied";
                const res =
                  command.id.trim().toLowerCase() === "all"
                    ? await service.resolveAllApprovals(decision)
                    : await service.resolveApproval(command.id, decision);
                report({ status: res.ok ? command.op : "rejected", id: command.id });
                break;
              }
              case "stop":
                if (command.background !== undefined && typeof command.background !== "boolean") {
                  throw new Error("Invalid stop");
                }
                await service.stop(command.background);
                report({ status: "stopped" });
                break;
              default:
                throw new Error("Unsupported command");
            }
          } catch {
            report({ status: "rejected" });
          }
        }
        if (pending.length > 32_768) throw new Error("Input too large");
      }
    } catch (error) {
      if (!closePromise) throw error;
    }
    if (pending.trim()) report({ status: "rejected" });

    // If running as a background daemon with Telegram or Watch ingest, wait until SIGINT/SIGTERM.
    if (keepAliveForServices && !closePromise) {
      await new Promise<void>((resolve) => {
        resolveShutdownSignal = resolve;
      });
    }
  } finally {
    await close();
  }
}

main().catch(() => {
  process.stderr.write("Agent service failed; check private configuration and state ownership.\n");
  process.exitCode = 1;
});
