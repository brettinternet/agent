import { randomBytes } from "node:crypto";
import type { CardAction, CardArtifact, CardBlock } from "@unharness/protocol";
import { MAX_USER_TEXT_CHARS } from "../channels/media.ts";
import type {
  InboxConfig,
  InboxQuietHoursConfig,
  InboxSourceConfig,
  InboxSourceRule,
  InboxSourceUrgency,
  TrustProfile,
} from "../config.ts";
import type { ProactiveFeedbackStore } from "../feedback/store.ts";
import { deriveWorkspaceLabelFromCwd, normalizeTerminalLabels } from "../herdr/backend.ts";
import { describeModelError } from "../provider-error.ts";
import {
  computeNextRun,
  defaultHostTimezone,
  parseInboxDigestSchedule,
  type ScheduleSpec,
} from "../schedules/cron.ts";
import type { SkillScriptRunOutcome } from "../skills/scripts.ts";
import type { BlockerEscalator } from "./blocker-escalation.ts";
import type { DeskPresenceTracker, PresenceState } from "./presence.ts";
import {
  answerText,
  type BuildInboxAlertCardOptions,
  buildHerdrFocusUrl,
  buildInboxAlertCard,
  classifyFlapTransition,
  computeFlapGroupKey,
  computeHerdrGroupKey,
  computeSummaryHash,
  extractFirstSafeUrl,
  fitInboxDigest,
  formatFailOpenAlert,
  formatInboxBatchPrompt,
  formatInboxEventPrompt,
  type InboxEventRecord,
  type InboxStore,
  isNoReply,
  MAX_DIGEST_FEEDBACK_ITEMS,
  readHerdrDetailsMeta,
  redactInboxText,
} from "./store.ts";
import {
  type BlockerAdviceOutcome,
  type BlockerRecommendation,
  type BlockerRecommendationKind,
  formatTriageDecisionNote,
  formatTriageNotifyAlert,
  resolveBlockerTarget,
  type TriageAction,
  type TriageOutcome,
} from "./triage.ts";

const URGENCY_RANK: Record<InboxSourceUrgency, number> = {
  low: 0,
  normal: 1,
  high: 2,
};

const MAX_TIMEOUT_MS = 2_147_483_647;
const DIGEST_FEEDBACK_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

const DEFAULT_SOURCE_CONFIG: InboxSourceConfig = {
  mode: "immediate",
  min_urgency: "low",
  cooldown_seconds: 0,
  flap_debounce_seconds: 0,
  desk_dwell_seconds: 0,
  desk_suppress_kinds: [],
  batch_window_seconds: 60,
  rules: [],
};

function matchesSourceRule(event: InboxEventRecord, rule: InboxSourceRule): boolean {
  const { match } = rule;
  if (match.kind !== undefined && event.kind !== match.kind) {
    return false;
  }
  const eventTags = event.tags ?? [];
  if (match.tags !== undefined) {
    for (const required of match.tags) {
      if (!eventTags.includes(required)) return false;
    }
  }
  if (match.any_tags !== undefined) {
    let found = false;
    for (const candidate of match.any_tags) {
      if (eventTags.includes(candidate)) {
        found = true;
        break;
      }
    }
    if (!found) return false;
  }
  return true;
}

const quietHoursFormatterCache = new Map<string, Intl.DateTimeFormat>();

function getQuietHoursFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = quietHoursFormatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hour: "numeric",
      minute: "numeric",
      hourCycle: "h23",
    });
    if (quietHoursFormatterCache.size >= 32) {
      const oldest = quietHoursFormatterCache.keys().next().value;
      if (oldest !== undefined) quietHoursFormatterCache.delete(oldest);
    }
    quietHoursFormatterCache.set(timeZone, fmt);
  }
  return fmt;
}

function parseHhMmToMinutes(value: string): number {
  const [hStr, mStr] = value.split(":");
  return Number(hStr) * 60 + Number(mStr);
}

/**
 * Evaluates whether `nowMs` falls within `quiet_hours` (`[start, end)`),
 * supporting both same-day and overnight windows in the configured IANA timezone.
 */
export function isInQuietHours(nowMs: number, quietHours: InboxQuietHoursConfig): boolean {
  const startMin = parseHhMmToMinutes(quietHours.start);
  const endMin = parseHhMmToMinutes(quietHours.end);
  if (startMin === endMin) return false;

  const nowMin = localMinuteOfDay(nowMs, quietHours);

  if (startMin < endMin) {
    return nowMin >= startMin && nowMin < endMin;
  }
  // Overnight window (e.g. 22:00 -> 07:00)
  return nowMin >= startMin || nowMin < endMin;
}

function localMinuteOfDay(nowMs: number, quietHours: InboxQuietHoursConfig): number {
  const tz = quietHours.timezone?.trim() || defaultHostTimezone();
  const parts = getQuietHoursFormatter(tz).formatToParts(new Date(nowMs));
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === "hour") hour = Number(part.value) % 24;
    else if (part.type === "minute") minute = Number(part.value);
  }
  return hour * 60 + minute;
}

/** Epoch ms of the next `quiet_hours.end` boundary after `nowMs` (callers recheck on arrival). */
export function quietHoursEndAt(nowMs: number, quietHours: InboxQuietHoursConfig): number {
  const endMin = parseHhMmToMinutes(quietHours.end);
  const minutesUntilEnd = (endMin - localMinuteOfDay(nowMs, quietHours) + 1440) % 1440 || 1440;
  return nowMs - (nowMs % 60_000) + minutesUntilEnd * 60_000;
}

function sanitizeSegment(raw: string, maxLen = 48): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, maxLen);
  return cleaned || "source";
}

/** Deterministic push notification tag for a blocked Herdr target so `resolved` can supersede it. */
export function formatHerdrBlockedNotificationTag(groupKey: string): string {
  const safe = groupKey.replace(/[^A-Za-z0-9._:/-]+/g, "_").slice(0, 96) || "unknown";
  return `herdr:blocked:${safe}`;
}

/**
 * A screen-level Herdr blocker with no structured fast path: a `question` or `permission` prompt
 * (brokered requests are suppressed before this point), or an `error` watch alert. `auth`
 * blockers never qualify.
 */
export function isAdvisableHerdrBlocker(event: InboxEventRecord): boolean {
  if (!event.herdr) return false;
  if (event.kind === "blocked") {
    return event.herdr.status_kind === "question" || event.herdr.status_kind === "permission";
  }
  return event.kind === "alert" && readHerdrDetailsMeta(event.details).status === "error";
}

export interface HerdrUnblockProposal {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  /** Message the card action sends to the main session to propose the call. */
  readonly text: string;
}

/**
 * Builds the `herdr_unblock` call matching a recommendation, bound to the event's
 * `expected_status_ms` and `expected_turn`. The call still needs Tier-2 operator approval.
 * Returns null when the recommendation has no concrete response or the event cannot be addressed.
 */
export function buildHerdrUnblockProposal(
  event: InboxEventRecord,
  recommendation: BlockerRecommendation,
  toolName: string,
): HerdrUnblockProposal | null {
  const herdr = event.herdr;
  const target = resolveBlockerTarget(event);
  if (
    event.kind !== "blocked" ||
    !herdr ||
    !target ||
    herdr.status_ms === undefined ||
    herdr.turn === undefined ||
    recommendation.recommendation === "inspect"
  ) {
    return null;
  }
  let response: { keys: string[] } | { text: string };
  if (recommendation.keys) {
    response = { keys: recommendation.keys };
  } else if (recommendation.text && redactInboxText(recommendation.text) === recommendation.text) {
    response = { text: recommendation.text };
  } else {
    return null;
  }
  const args = {
    target: target.target,
    ...(target.machine ? { machine: target.machine } : {}),
    expected_status_ms: herdr.status_ms,
    expected_turn: herdr.turn,
    ...response,
  };
  return {
    toolName,
    args,
    text: `Call ${toolName} with exactly these arguments (advisory ${recommendation.recommendation} for a blocked Herdr terminal; it needs my approval): ${JSON.stringify(args)}`,
  };
}

const RECOMMENDATION_ACTION_LABELS: Record<BlockerRecommendationKind, string> = {
  approve: "Propose approval",
  deny: "Propose denial",
  answer: "Propose answer",
  inspect: "Inspect",
};

function attachRecommendationToCard(
  card: CardArtifact,
  recommendation: BlockerRecommendation,
  proposal: HerdrUnblockProposal | null,
): void {
  const kind = recommendation.recommendation;
  const section: CardBlock = {
    type: "section",
    title: "Recommendation (advisory)",
    default_open: true,
    blocks: [
      {
        type: "callout",
        tone: "neutral",
        text: `${kind[0]?.toUpperCase()}${kind.slice(1)}: ${redactInboxText(recommendation.reason)}`,
      },
      ...(recommendation.keys
        ? [
            {
              type: "fields" as const,
              items: [{ label: "Keys", value: recommendation.keys.join(" "), mono: true }],
            },
          ]
        : recommendation.text
          ? [
              {
                type: "code" as const,
                label: "Reply",
                code: redactInboxText(recommendation.text).slice(0, 1_200),
              },
            ]
          : []),
    ],
  };
  const actionsIndex = card.blocks.findLastIndex((block) => block.type === "actions");
  const insertAt = actionsIndex >= 0 ? actionsIndex : card.blocks.length;
  card.blocks.splice(insertAt, 0, section);
  if (!proposal) return;
  const proposeAction: CardAction = {
    action: "send_message",
    label: RECOMMENDATION_ACTION_LABELS[kind],
    text: proposal.text,
  };
  const actions = card.blocks[insertAt + 1];
  if (actions?.type === "actions") {
    actions.items.unshift(proposeAction);
  } else {
    card.blocks.push({ type: "actions", items: [proposeAction] });
  }
}

export interface DoneHandoffAction {
  readonly label: "Diff" | "Review" | "Follow up";
  /** Message the card action sends to the main session. */
  readonly text: string;
  /** The Tier-2 call the message proposes; Follow up still needs the operator's `prompt`. */
  readonly proposal?: { readonly toolName: string; readonly args: Record<string, unknown> };
}

/**
 * Next steps for a finished Herdr agent: a read-only diff summary, a reviewer started in the same
 * worktree, and a follow-up prompt to the agent. Review and Follow up only propose Tier-2 calls.
 * Callers omit these for restricted-trust hosts.
 */
export function buildDoneHandoffActions(event: InboxEventRecord): DoneHandoffAction[] {
  const herdr = event.herdr;
  const target = resolveBlockerTarget(event);
  if (event.kind !== "completed" || !herdr || !target) return [];
  const labels = normalizeTerminalLabels(herdr.labels) ?? {};
  const workLabels = {
    ...(labels.bl ? { bl: labels.bl } : {}),
    ...(labels.repo ? { repo: labels.repo } : {}),
    ...(labels.branch ? { branch: labels.branch } : {}),
  };
  const agent = `Herdr agent ${JSON.stringify(target.target)} on ${redactInboxText(event.client)}`;
  const branch = labels.branch ? ` on branch ${labels.branch}` : "";
  const actions: DoneHandoffAction[] = [];

  if (target.cwd) {
    actions.push({
      label: "Diff",
      text: `Summarize the changes ${agent} made in ${JSON.stringify(target.cwd)}${branch} with read-only git_inspect (status, diff, and branch_divergence against main). Do not change anything.`,
    });
    const machine =
      herdr.machine && herdr.machine.toLowerCase() !== "local" ? herdr.machine : undefined;
    const slug = (labels.bl ?? herdr.agent ?? "agent").toLowerCase().replace(/[^a-z0-9_-]+/g, "-");
    const name = `review-${slug}`.slice(0, 32);
    const workspaceLabel =
      labels["herdr.space"]?.trim() ||
      herdr.workspace_id?.trim() ||
      labels.repo?.trim() ||
      deriveWorkspaceLabelFromCwd(target.cwd);
    const args = {
      name,
      cwd: target.cwd,
      workspace_label: workspaceLabel,
      tab_label: name,
      use_primary_checkout: true,
      labels: { ...workLabels, role: "reviewer" },
      prompt: `Review the changes${branch || " in this worktree"} against main${labels.bl ? ` for ${labels.bl}` : ""}. Report concrete defects only and do not modify files.`,
      ...(machine ? { machine } : {}),
    };
    actions.push({
      label: "Review",
      text: `Call herdr_agent_start on ${redactInboxText(event.client)} with exactly these arguments to start a reviewer in the same worktree (it needs my approval): ${JSON.stringify(args)}`,
      proposal: { toolName: "herdr_agent_start", args },
    });
  }

  const promptArgs = {
    target: target.target,
    ...(target.machine ? { machine: target.machine } : {}),
  };
  actions.push({
    label: "Follow up",
    text: `Ask me what to tell ${agent}, then call herdr_agent_prompt with ${JSON.stringify(promptArgs)} and my reply as prompt (it needs my approval).`,
    proposal: { toolName: "herdr_agent_prompt", args: promptArgs },
  });
  return actions;
}

/**
 * Builds an alert card. A Herdr completion card also shows the terminal's work labels and, when
 * `handoff` is set (never for a restricted host), the done-handoff actions.
 */
export function buildHerdrAlertCard(
  event: InboxEventRecord,
  options: BuildInboxAlertCardOptions,
  { handoff }: { readonly handoff: boolean },
): CardArtifact {
  const card = buildInboxAlertCard(event, options);
  if (event.kind !== "completed" || !event.herdr) return card;
  const labels = normalizeTerminalLabels(event.herdr.labels) ?? {};
  const labelFields = (
    [
      ["Item", labels.bl],
      ["Repo", labels.repo],
      ["Branch", labels.branch],
    ] as const
  ).flatMap(([label, value]) => (value ? [{ label, value, mono: true }] : []));
  if (labelFields.length > 0) {
    const fields = card.blocks.find((block) => block.type === "fields");
    if (fields?.type === "fields") fields.items.splice(1, 0, ...labelFields);
    else card.blocks.unshift({ type: "fields", items: labelFields });
  }
  const actionsToAdd = handoff ? buildDoneHandoffActions(event) : [];
  if (actionsToAdd.length === 0) return card;
  const items: CardAction[] = actionsToAdd.map(({ label, text }) => ({
    action: "send_message",
    label,
    text,
  }));
  const actions = card.blocks.findLast((block) => block.type === "actions");
  if (actions?.type === "actions") actions.items.unshift(...items);
  else card.blocks.push({ type: "actions", items });
  return card;
}

function formatRecommendationAlert(
  event: InboxEventRecord,
  recommendation: BlockerRecommendation,
  herdrFocusBaseUrl?: string,
): string {
  const lines = [
    `**[${redactInboxText(event.client)}]** (${event.kind}, ${event.urgency})`,
    redactInboxText(event.summary).slice(0, 300),
  ];
  const focusUrl = buildHerdrFocusUrl(event.herdr, herdrFocusBaseUrl);
  if (focusUrl) lines.push(`[Focus in Herdr](${focusUrl})`);
  lines.push(`Recommendation (advisory): ${recommendation.recommendation}`);
  return lines.join("\n");
}

export interface InboxSubmitReply {
  readonly text?: string | null;
  readonly answerId?: number;
  readonly status?: "completed" | "budget_exceeded" | "failed";
}

export interface DirectEventBusAlertCorrelation {
  readonly inboxClient?: string;
  readonly inboxEventId?: string;
  readonly followupId?: string;
  readonly anchorKey?: string;
  readonly url?: string;
}

export interface DirectEventBusAlert {
  readonly messageId: string;
  readonly source: string;
  readonly text: string;
  readonly pushUrgency: "low" | "normal" | "high";
  readonly notificationTag: string;
  readonly card?: {
    readonly title: string;
    readonly json: string;
  };
  readonly correlation?: DirectEventBusAlertCorrelation;
}

export type RouteOutcome =
  | { readonly action: "suppressed"; readonly reason: string }
  | { readonly action: "debounced"; readonly groupKey: string }
  | { readonly action: "self_resolved"; readonly resolvedEventId: string }
  | { readonly action: "queued"; readonly reason: string }
  | { readonly action: "batched"; readonly client: string }
  | {
      readonly action: "triaged";
      readonly delivered: boolean;
      readonly noReply: boolean;
      readonly triageAction?: TriageAction;
    }
  | {
      readonly action: "script_run";
      readonly script: string;
      readonly delivered: boolean;
      readonly noReply: boolean;
      readonly status: SkillScriptRunOutcome["status"];
      readonly approvalId?: string;
    }
  | { readonly action: "bypassed"; readonly reason: string };

export interface DigestFlushResult {
  readonly flushed: number;
  readonly selfResolvedCount: number;
  readonly skippedLlm: boolean;
  readonly delivered: boolean;
  /** Events closed by count because they were too old to summarize. */
  readonly expiredCount?: number;
  readonly error?: string;
}

export interface BatchFlushResult {
  readonly client: string;
  readonly count: number;
  readonly skippedLlm: boolean;
  readonly delivered: boolean;
  readonly bypassedCount: number;
  readonly error?: string;
}

export type InboxRouterSourceInput = Omit<
  InboxSourceConfig,
  "desk_dwell_seconds" | "desk_suppress_kinds" | "rules"
> &
  Partial<Pick<InboxSourceConfig, "desk_dwell_seconds" | "desk_suppress_kinds" | "rules">>;

export interface InboxRouterOptions {
  readonly store: InboxStore;
  readonly config: Pick<InboxConfig, "budget" | "digest" | "herdr_focus_base_url"> & {
    readonly sources: Record<string, InboxRouterSourceInput>;
  };
  readonly presence?: Pick<DeskPresenceTracker, "getState">;
  readonly submitAndWait: (
    requestId: string,
    prompt: string,
    sourceHost?: string,
  ) => Promise<InboxSubmitReply | null>;
  readonly feedbackStore?: ProactiveFeedbackStore;
  readonly triageEvent?: (event: InboxEventRecord) => Promise<TriageOutcome>;
  readonly runSkillScript?: (input: {
    readonly scriptRef: string;
    readonly event: InboxEventRecord;
    readonly sourceHost: string;
    readonly presence: PresenceState;
  }) => Promise<SkillScriptRunOutcome>;
  readonly deliverToTelegram?: (text: string, entryId?: number) => Promise<boolean>;
  readonly emitToEventBus?: (alert: DirectEventBusAlert) => void | Promise<void>;
  /** The app channel is on, so the user sees what reaches the event bus. */
  readonly appChannel?: boolean;
  readonly onHerdrResolved?: (input: {
    readonly groupKey: string;
    readonly event: InboxEventRecord;
  }) => void | Promise<void>;
  readonly hasActiveHerdrBrokerRequest?: (groupKey: string) => boolean;
  /**
   * Set when the fleet attention queue owns desk nudges: at the desk, Herdr `blocked` events
   * are parked until the operator leaves and `completed` events are suppressed.
   */
  readonly deskAttention?: boolean;
  /** Called for every Herdr event so the attention queue refreshes. */
  readonly onHerdrEvent?: (event: InboxEventRecord) => void;
  /**
   * True when a Herdr `completed` event belongs to an open run: the run monitor sends one run
   * report when the whole run stops, so the event is not delivered on its own.
   */
  readonly isRunCompletion?: (event: InboxEventRecord) => boolean;
  /**
   * Advisory recommendation for screen-level Herdr blockers (question/permission prompts with no
   * broker request, and `error` watch alerts). Runs in isolation; its output is only displayed.
   */
  readonly adviseBlocker?: (event: InboxEventRecord) => Promise<BlockerAdviceOutcome>;
  /** Escalates relayed Herdr blockers left unanswered away from the desk. */
  readonly blockerEscalation?: Pick<BlockerEscalator, "track" | "resolve">;
  readonly resolveTrustProfile?: (client: string) => TrustProfile;
  readonly now?: () => number;
  readonly autoScheduleTimers?: boolean;
}

const DIGEST_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const DIGEST_FAILED_LOG = "[inbox] digest failed; unhandled events stay queued";

function formatExpiredDigestLine(events: readonly InboxEventRecord[]): string {
  const counts = new Map<string, number>();
  for (const event of events) counts.set(event.client, (counts.get(event.client) ?? 0) + 1);
  const bySource = [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([client, count]) => `${client} ${count}`)
    .join(", ");
  return `Closed without a summary (older than 2 days): ${events.length} — ${bySource}`;
}

/**
 * Deterministic Layer-0 host routing, deduplication, flap debounce, quiet-hours downgrade,
 * persistent proactive wake budgeting, fail-open high-urgency delivery, and digest flushing
 * for authenticated Agent Inbox events.
 */
export class InboxRouter {
  private readonly store: InboxStore;
  private readonly config: InboxRouterOptions["config"];
  private readonly presence?: Pick<DeskPresenceTracker, "getState">;
  private readonly submitAndWait: InboxRouterOptions["submitAndWait"];
  private readonly feedbackStore?: ProactiveFeedbackStore;
  private readonly triageEvent?: InboxRouterOptions["triageEvent"];
  private readonly runSkillScript?: InboxRouterOptions["runSkillScript"];
  private readonly deliverToTelegram?: InboxRouterOptions["deliverToTelegram"];
  private readonly emitToEventBus?: InboxRouterOptions["emitToEventBus"];
  private readonly appChannel: boolean;
  private readonly onHerdrResolved?: InboxRouterOptions["onHerdrResolved"];
  private readonly hasActiveHerdrBrokerRequest?: InboxRouterOptions["hasActiveHerdrBrokerRequest"];
  private readonly deskAttention: boolean;
  private readonly onHerdrEvent?: InboxRouterOptions["onHerdrEvent"];
  private readonly isRunCompletion?: InboxRouterOptions["isRunCompletion"];
  private readonly adviseBlocker?: InboxRouterOptions["adviseBlocker"];
  private readonly blockerEscalation?: InboxRouterOptions["blockerEscalation"];
  private readonly resolveTrustProfile?: InboxRouterOptions["resolveTrustProfile"];
  private readonly now: () => number;
  private readonly autoScheduleTimers: boolean;

  private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly batchTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly promotingDebounced = new Set<string>();
  private readonly flushingBatches = new Set<string>();
  private digestTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly digestSpec: ScheduleSpec | null;
  private readonly inflight = new Set<Promise<unknown>>();
  private digestRunning = false;
  /** Events being routed right now; the digest must not pick them up as well. */
  private readonly routing = new Set<string>();
  private stopped = false;

  constructor(options: InboxRouterOptions) {
    this.store = options.store;
    this.config = options.config;
    this.presence = options.presence;
    this.submitAndWait = options.submitAndWait;
    this.feedbackStore = options.feedbackStore;
    this.triageEvent = options.triageEvent;
    this.runSkillScript = options.runSkillScript;
    this.deliverToTelegram = options.deliverToTelegram;
    this.emitToEventBus = options.emitToEventBus;
    this.appChannel = options.appChannel ?? false;
    this.onHerdrResolved = options.onHerdrResolved;
    this.hasActiveHerdrBrokerRequest = options.hasActiveHerdrBrokerRequest;
    this.deskAttention = options.deskAttention ?? false;
    this.onHerdrEvent = options.onHerdrEvent;
    this.isRunCompletion = options.isRunCompletion;
    this.adviseBlocker = options.adviseBlocker;
    this.blockerEscalation = options.blockerEscalation;
    this.resolveTrustProfile = options.resolveTrustProfile;
    this.now = options.now ?? (() => Date.now());
    this.autoScheduleTimers = options.autoScheduleTimers ?? true;
    this.digestSpec = options.config.digest.enabled
      ? parseInboxDigestSchedule(options.config.digest.schedule, options.config.digest.timezone)
      : null;
  }

  private isRestrictedHost(host: string | undefined): boolean {
    if (!host) return false;
    return this.resolveTrustProfile
      ? this.resolveTrustProfile(host) === "restricted"
      : this.getSourceConfig(host).trust_profile === "restricted";
  }

  /** Builds an alert card; see `buildHerdrAlertCard`. */
  private buildAlertCard(
    event: InboxEventRecord,
    options: BuildInboxAlertCardOptions,
  ): CardArtifact {
    return buildHerdrAlertCard(event, options, {
      handoff: !this.isRestrictedHost(this.resolveEventSourceHost(event)),
    });
  }

  private resolveEventSourceHost(event: InboxEventRecord): string {
    if (this.isRestrictedHost(event.client)) return event.client;
    if (event.client.startsWith("watch:")) {
      const watchHost = event.client.slice("watch:".length);
      if (this.isRestrictedHost(watchHost)) return watchHost;
    }
    if (event.herdr?.machine && this.isRestrictedHost(event.herdr.machine)) {
      return event.herdr.machine;
    }
    return event.client;
  }

  getSourceConfig(client: string): InboxSourceConfig {
    const raw = this.config.sources[client];
    if (!raw) return DEFAULT_SOURCE_CONFIG;
    return {
      ...DEFAULT_SOURCE_CONFIG,
      ...raw,
      desk_dwell_seconds: raw.desk_dwell_seconds ?? 0,
      desk_suppress_kinds: raw.desk_suppress_kinds ?? [],
      rules: raw.rules ?? [],
    };
  }

  /**
   * Resolves the effective routing configuration for an event by applying the first matching
   * per-source rule (if any) over the source defaults. `trust_profile` always remains bound
   * solely to the authenticated client source.
   */
  resolveSourceConfigForEvent(event: InboxEventRecord): InboxSourceConfig {
    const base = this.getSourceConfig(event.client);
    if (base.rules.length === 0) return base;
    for (const rule of base.rules) {
      if (!matchesSourceRule(event, rule)) continue;
      const mode = rule.mode ?? base.mode;
      const run = mode === "run" ? (rule.run ?? base.run) : undefined;
      return {
        ...base,
        mode,
        ...(run !== undefined ? { run } : { run: undefined }),
        ...(rule.min_urgency !== undefined ? { min_urgency: rule.min_urgency } : {}),
        ...(rule.cooldown_seconds !== undefined ? { cooldown_seconds: rule.cooldown_seconds } : {}),
        ...(rule.flap_debounce_seconds !== undefined
          ? { flap_debounce_seconds: rule.flap_debounce_seconds }
          : {}),
        ...(rule.desk_dwell_seconds !== undefined
          ? { desk_dwell_seconds: rule.desk_dwell_seconds }
          : {}),
        ...(rule.desk_suppress_kinds !== undefined
          ? { desk_suppress_kinds: rule.desk_suppress_kinds }
          : {}),
        ...(rule.batch_window_seconds !== undefined
          ? { batch_window_seconds: rule.batch_window_seconds }
          : {}),
        ...(rule.quiet_hours !== undefined ? { quiet_hours: rule.quiet_hours } : {}),
      };
    }
    return base;
  }

  private getDeskPresence(): PresenceState {
    return this.presence?.getState() ?? "away";
  }

  private getDebouncedDueAt(event: InboxEventRecord, src: InboxSourceConfig): number {
    // Parked desk-attention events promote only when the operator leaves the desk.
    if (event.decisionNote === "desk_attention") return Number.POSITIVE_INFINITY;
    const windowSec =
      event.decisionNote === "desk_dwell" ? src.desk_dwell_seconds : src.flap_debounce_seconds;
    return event.createdAt + windowSec * 1000;
  }

  /** Starts background debounce recovery and optional scheduled digest flushing. */
  start(): void {
    this.stopped = false;
    this.rearmPendingDebounced();
    this.scheduleNextDigest();
  }

  /** Stops all pending timers and awaits in-flight triage/digest operations. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.debounceTimers.values()) clearTimeout(timer);
    this.debounceTimers.clear();
    for (const timer of this.batchTimers.values()) clearTimeout(timer);
    this.batchTimers.clear();
    if (this.digestTimer) {
      clearTimeout(this.digestTimer);
      this.digestTimer = null;
    }
    if (this.inflight.size > 0) {
      await Promise.allSettled([...this.inflight]);
    }
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.inflight.add(promise);
    return promise.finally(() => {
      this.inflight.delete(promise);
    });
  }

  /**
   * Routes a newly recorded inbox event deterministically in host code before any LLM call.
   */
  async handleEvent(event: InboxEventRecord): Promise<RouteOutcome> {
    if (event.herdr && this.onHerdrEvent) {
      try {
        this.onHerdrEvent(event);
      } catch {
        // Attention refresh must never block routing.
      }
    }
    const src = this.resolveSourceConfigForEvent(event);

    // 1. Explicit drop mode -> suppress immediately ($0).
    if (src.mode === "drop") {
      this.store.updateDisposition(event.id, "suppressed", {
        decisionNote: "mode_drop",
        triaged: true,
      });
      return { action: "suppressed", reason: "mode_drop" };
    }

    // 1b. Lightweight Herdr cancellation (`kind: "resolved"`) cancels pending desk-dwell events at $0
    // and withdraws any open Unharness questions/approvals correlated to that Herdr target.
    if (event.kind === "resolved") {
      const herdrKey = computeHerdrGroupKey(event.herdr);
      if (herdrKey) this.blockerEscalation?.resolve(herdrKey);
      if (herdrKey && this.onHerdrResolved) {
        try {
          await this.onHerdrResolved({ groupKey: herdrKey, event });
        } catch {
          // Resolution hooks must never prevent Herdr cancellation bookkeeping.
        }
      }
      if (herdrKey) {
        const pending = this.store.findActiveDebouncedEvent(event.client, herdrKey, 0, event.id);
        if (pending) {
          const pendingTimer = this.debounceTimers.get(pending.id);
          if (pendingTimer) {
            clearTimeout(pendingTimer);
            this.debounceTimers.delete(pending.id);
          }
          this.store.updateDisposition(event.id, "self_resolved", {
            groupKey: herdrKey,
            decisionNote: "herdr_resolved",
          });
          this.store.resolveFlapPair(pending.id, event.id, "desk_dwell_resolved");
          // Desk-handled Herdr panes should not clutter scheduled digests as outages/flaps.
          this.store.markDigested([pending.id, event.id], { markTriaged: false });
          return { action: "self_resolved", resolvedEventId: pending.id };
        }
      }
      this.store.updateDisposition(event.id, "suppressed", {
        ...(herdrKey ? { groupKey: herdrKey } : {}),
        decisionNote: "herdr_resolved_noop",
        triaged: true,
      });
      return { action: "suppressed", reason: "herdr_resolved_noop" };
    }

    // A member of an open run finished a turn: the run report covers it ($0).
    if (event.kind === "completed" && event.herdr && this.isRunCompletion?.(event)) {
      this.store.updateDisposition(event.id, "suppressed", {
        decisionNote: "run_member",
        triaged: true,
      });
      return { action: "suppressed", reason: "run_member" };
    }

    // 1c. Suppress non-auth Herdr `blocked` events when a direct broker (PiQuestionBroker or
    // ClaudeApprovalBroker) already owns an active request for the same Herdr target ($0).
    const brokerSuppressed = this.suppressIfHerdrBrokerActive(event);
    if (brokerSuppressed) {
      return brokerSuppressed;
    }

    // 2. Cooldown deduplication on (client, normalized_summary_hash) ($0).
    if (src.cooldown_seconds > 0) {
      const summaryHash =
        event.summaryHash ?? computeSummaryHash(event.client, event.project, event.summary);
      const sinceMs = event.createdAt - src.cooldown_seconds * 1000;
      if (this.store.hasRecentMatchingSummary(event.client, summaryHash, sinceMs, event.id)) {
        this.store.updateDisposition(event.id, "suppressed", {
          decisionNote: "cooldown",
          triaged: true,
        });
        return { action: "suppressed", reason: "cooldown" };
      }
    }

    // 2b. Desk-presence suppression and Herdr blocked desk-dwell ($0 while user is active at desk).
    if (this.getDeskPresence() === "active") {
      const deskAttentionKey =
        this.deskAttention && (event.kind === "blocked" || event.kind === "completed")
          ? computeHerdrGroupKey(event.herdr)
          : null;
      if (deskAttentionKey && event.kind === "completed") {
        this.store.updateDisposition(event.id, "suppressed", {
          groupKey: deskAttentionKey,
          decisionNote: "desk_attention",
          triaged: true,
        });
        return { action: "suppressed", reason: "desk_attention" };
      }
      if (deskAttentionKey) {
        this.store.updateDisposition(event.id, "debounced", {
          groupKey: deskAttentionKey,
          decisionNote: "desk_attention",
        });
        return { action: "debounced", groupKey: deskAttentionKey };
      }
      if (src.desk_suppress_kinds.includes(event.kind)) {
        this.store.updateDisposition(event.id, "suppressed", {
          decisionNote: "desk_suppressed",
          triaged: true,
        });
        return { action: "suppressed", reason: "desk_suppressed" };
      }
      if (src.desk_dwell_seconds > 0 && event.kind === "blocked" && event.herdr) {
        const herdrKey = computeHerdrGroupKey(event.herdr);
        if (herdrKey) {
          this.store.updateDisposition(event.id, "debounced", {
            groupKey: herdrKey,
            decisionNote: "desk_dwell",
          });
          this.armDebounceTimer(event.id, event.createdAt + src.desk_dwell_seconds * 1000);
          return { action: "debounced", groupKey: herdrKey };
        }
      }
    }

    // 3. Down/up flap debounce and self-resolution ($0).
    if (src.flap_debounce_seconds > 0) {
      const transition = classifyFlapTransition(event.summary);
      if (transition) {
        const flapKey = computeFlapGroupKey(event.client, event.project, transition.subjectKey);
        if (transition.state === "up") {
          const sinceMs = event.createdAt - src.flap_debounce_seconds * 1000;
          const pendingDown = this.store.findActiveDebouncedEvent(
            event.client,
            flapKey,
            sinceMs,
            event.id,
          );
          if (pendingDown) {
            const pendingTimer = this.debounceTimers.get(pendingDown.id);
            if (pendingTimer) {
              clearTimeout(pendingTimer);
              this.debounceTimers.delete(pendingDown.id);
            }
            this.store.updateDisposition(event.id, "self_resolved", { groupKey: flapKey });
            this.store.resolveFlapPair(pendingDown.id, event.id, "flap_self_resolved");
            return { action: "self_resolved", resolvedEventId: pendingDown.id };
          }
        } else {
          this.store.updateDisposition(event.id, "debounced", {
            groupKey: flapKey,
            decisionNote: "flap_debounce",
          });
          this.armDebounceTimer(event.id, event.createdAt + src.flap_debounce_seconds * 1000);
          return { action: "debounced", groupKey: flapKey };
        }
      }
    }

    return this.routeAfterFlapCheck(event, src);
  }

  private suppressIfHerdrBrokerActive(event: InboxEventRecord): RouteOutcome | null {
    if (
      event.kind !== "blocked" ||
      !event.herdr ||
      event.herdr.status_kind === "auth" ||
      !this.hasActiveHerdrBrokerRequest
    ) {
      return null;
    }
    const herdrKey = computeHerdrGroupKey(event.herdr);
    if (!herdrKey || !this.hasActiveHerdrBrokerRequest(herdrKey)) {
      return null;
    }
    this.store.updateDisposition(event.id, "suppressed", {
      groupKey: herdrKey,
      decisionNote: "herdr_broker_active",
      triaged: true,
    });
    return { action: "suppressed", reason: "herdr_broker_active" };
  }

  private async routeAfterFlapCheck(
    event: InboxEventRecord,
    src: InboxSourceConfig,
  ): Promise<RouteOutcome> {
    this.routing.add(event.id);
    try {
      return await this.route(event, src);
    } finally {
      this.routing.delete(event.id);
    }
  }

  private async route(event: InboxEventRecord, src: InboxSourceConfig): Promise<RouteOutcome> {
    const brokerSuppressed = this.suppressIfHerdrBrokerActive(event);
    if (brokerSuppressed) {
      return brokerSuppressed;
    }

    // 4. Minimum urgency threshold -> queue for digest ($0).
    if (URGENCY_RANK[event.urgency] < URGENCY_RANK[src.min_urgency]) {
      this.store.updateDisposition(event.id, "queued", { decisionNote: "below_min_urgency" });
      return { action: "queued", reason: "below_min_urgency" };
    }

    // 5. Digest mode -> queue for next scheduled digest ($0).
    if (src.mode === "digest") {
      this.store.updateDisposition(event.id, "queued", { decisionNote: "mode_digest" });
      return { action: "queued", reason: "mode_digest" };
    }

    // 6. Quiet hours -> downgrade non-high events to digest ($0).
    if (
      src.quiet_hours &&
      event.urgency !== "high" &&
      isInQuietHours(this.now(), src.quiet_hours)
    ) {
      this.store.updateDisposition(event.id, "queued", { decisionNote: "quiet_hours" });
      return { action: "queued", reason: "quiet_hours" };
    }

    // 7. Batch mode -> coalesce within per-source batch window.
    if (src.mode === "batch") {
      this.store.updateDisposition(event.id, "queued", { decisionNote: "mode_batch" });
      this.armBatchTimer(event.client, src.batch_window_seconds * 1000);
      return { action: "batched", client: event.client };
    }

    this.trackRelayedBlocker(event);

    // 7a. Fail-closed notify-only handling for Herdr authentication prompts:
    // never wake triage/main LLM or invite credential entry through chat/question forwarding.
    if (event.kind === "blocked" && event.herdr?.status_kind === "auth") {
      return this.deliverAuthBlockedNotifyOnly(event);
    }

    // 7b. Run mode -> execute an approved skill script under the same wake budget.
    if (src.mode === "run" && src.run) {
      return this.dispatchSkillScript(event, src.run);
    }

    // 7c. Screen-level Herdr blockers -> isolated advisory recommendation on the plain card.
    if (this.adviseBlocker && isAdvisableHerdrBlocker(event)) {
      return this.dispatchBlockerRecommendation(event, this.adviseBlocker);
    }

    // 8. Immediate mode -> enforce persistent proactive LLM wake budget.
    return this.dispatchImmediate(event);
  }

  private trackRelayedBlocker(event: InboxEventRecord): void {
    if (!this.blockerEscalation || event.kind !== "blocked") return;
    const groupKey = computeHerdrGroupKey(event.herdr);
    if (!groupKey) return;
    this.blockerEscalation.track({
      client: event.client,
      groupKey,
      label: event.herdr?.agent || event.herdr?.pane_id || event.summary,
      focusUrl: buildHerdrFocusUrl(event.herdr, this.config.herdr_focus_base_url),
      auth: event.herdr?.status_kind === "auth",
    });
  }

  private async deliverAuthBlockedNotifyOnly(event: InboxEventRecord): Promise<RouteOutcome> {
    const safeClient = sanitizeSegment(event.client);
    const focusBaseUrl = this.config.herdr_focus_base_url;
    const focusUrl = buildHerdrFocusUrl(event.herdr, focusBaseUrl);
    const targetLabel =
      event.herdr?.agent || event.herdr?.pane_id || redactInboxText(event.summary);
    const safeTarget = redactInboxText(targetLabel).slice(0, 120);
    const note =
      "Authentication required in terminal — handle directly in Herdr; never enter passwords, OTPs, or secrets via chat.";
    const lines = [
      `**[${redactInboxText(event.client)}]** (auth required)`,
      `Agent \`${safeTarget}\` is waiting for interactive authentication.`,
      note,
      ...(focusUrl ? [`[Focus in Herdr](${focusUrl})`] : []),
    ];
    const alertText = lines.join("\n");
    const card = this.buildAlertCard(event, {
      mode: "triage",
      titleOverride: `Auth required: ${safeTarget}`,
      bodyOverride: note,
      urgencyOverride: "high",
      herdrFocusBaseUrl: focusBaseUrl,
    });
    const herdrKey = computeHerdrGroupKey(event.herdr);
    const tag = herdrKey
      ? formatHerdrBlockedNotificationTag(herdrKey)
      : `inbox:${safeClient}:${event.id}`;

    if (this.emitToEventBus) {
      await this.emitToEventBus({
        messageId: `msg_inbox_auth_${event.id}`,
        source: `inbox:auth:${safeClient}`,
        text: alertText,
        pushUrgency: "high",
        notificationTag: tag,
        card: {
          title: card.title ?? `Auth required: ${safeTarget}`,
          json: JSON.stringify(card),
        },
        correlation: {
          inboxClient: event.client,
          inboxEventId: event.id,
          ...(focusUrl ? { url: focusUrl } : {}),
        },
      });
    }
    if (this.deliverToTelegram) {
      await this.deliverToTelegram(alertText).catch(() => false);
    }
    this.store.markTriaged(event.id, "triaged", "auth_notify_only");
    return {
      action: "triaged",
      delivered: true,
      noReply: false,
      triageAction: "notify_now",
    };
  }

  private async dispatchBlockerRecommendation(
    event: InboxEventRecord,
    advise: NonNullable<InboxRouterOptions["adviseBlocker"]>,
  ): Promise<RouteOutcome> {
    const budget = this.store.tryConsumeWakeBudget(
      event.client,
      this.config.budget.max_per_source_per_hour,
      this.config.budget.max_total_per_day,
    );
    if (!budget.allowed) {
      const reason = budget.reason ?? "budget_exhausted";
      await this.deliverFailOpen(event, `recommendation_${reason}`);
      return { action: "bypassed", reason };
    }

    let advice: BlockerAdviceOutcome;
    try {
      advice = await advise(event);
    } catch (err) {
      advice = {
        ok: false,
        kind: "provider_error",
        error: err instanceof Error ? err.message : String(err),
      };
    }
    if (!advice.ok) {
      const reason = `recommendation_${advice.kind}`;
      await this.deliverFailOpen(event, reason);
      return { action: "bypassed", reason };
    }

    const focusBaseUrl = this.config.herdr_focus_base_url;
    const { recommendation } = advice;
    const proposal = buildHerdrUnblockProposal(event, recommendation, advice.unblockTool);
    const card = this.buildAlertCard(event, { mode: "direct", herdrFocusBaseUrl: focusBaseUrl });
    attachRecommendationToCard(card, recommendation, proposal);
    // The event-bus text is recorded into the main session, so it carries only the
    // recommendation kind; the model's reason stays on the card and the Telegram message.
    const alertText = formatRecommendationAlert(event, recommendation, focusBaseUrl);
    const safeClient = sanitizeSegment(event.client);
    const herdrKey = event.kind === "blocked" ? computeHerdrGroupKey(event.herdr) : null;
    const tag = herdrKey
      ? formatHerdrBlockedNotificationTag(herdrKey)
      : `inbox:${safeClient}:${event.id}`;

    if (this.emitToEventBus) {
      await this.emitToEventBus({
        messageId: `msg_inbox_advice_${event.id}`,
        source: `inbox:advice:${safeClient}`,
        text: alertText,
        pushUrgency: event.urgency,
        notificationTag: tag,
        card: { title: card.title ?? event.summary, json: JSON.stringify(card) },
        correlation: { inboxClient: event.client, inboxEventId: event.id },
      });
    }
    if (this.deliverToTelegram) {
      const reason = redactInboxText(recommendation.reason);
      await this.deliverToTelegram(`${alertText}\n${reason}`).catch(() => false);
    }
    this.store.markTriaged(event.id, "triaged", `recommendation:${recommendation.recommendation}`);
    return { action: "triaged", delivered: true, noReply: false, triageAction: "notify_now" };
  }

  private async dispatchSkillScript(
    event: InboxEventRecord,
    scriptRef: string,
  ): Promise<RouteOutcome> {
    const budget = this.store.tryConsumeWakeBudget(
      event.client,
      this.config.budget.max_per_source_per_hour,
      this.config.budget.max_total_per_day,
    );

    if (!budget.allowed) {
      const reason = budget.reason ?? "budget_exhausted";
      if (event.urgency === "high" && this.config.budget.fail_open_high_urgency) {
        await this.deliverFailOpen(event, reason);
        return { action: "bypassed", reason };
      }
      this.store.updateDisposition(event.id, "queued", {
        decisionNote: `budget_exhausted:${reason}`,
      });
      return { action: "queued", reason };
    }

    if (!this.runSkillScript) {
      this.store.updateDisposition(event.id, "queued", {
        decisionNote: `script_runner_unavailable:${scriptRef}`,
      });
      return { action: "queued", reason: "script_runner_unavailable" };
    }

    const safeClient = sanitizeSegment(event.client);
    const sourceHost = this.resolveEventSourceHost(event);
    const presence = this.getDeskPresence();

    let outcome: SkillScriptRunOutcome;
    try {
      outcome = await this.runSkillScript({
        scriptRef,
        event,
        sourceHost,
        presence,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (event.urgency === "high" && this.config.budget.fail_open_high_urgency) {
        await this.deliverFailOpen(event, "script_failed");
        return { action: "bypassed", reason: "script_failed" };
      }
      this.store.updateDisposition(event.id, "queued", {
        decisionNote: `script_failed_queued:${message.slice(0, 120)}`,
      });
      return { action: "queued", reason: "script_failed" };
    }

    if (outcome.status === "refused") {
      this.store.updateDisposition(event.id, "queued", {
        decisionNote: `script_refused:${scriptRef}:${outcome.approvalId ?? "unapproved"}`,
      });
      return {
        action: "script_run",
        script: scriptRef,
        delivered: false,
        noReply: true,
        status: "refused",
        ...(outcome.approvalId ? { approvalId: outcome.approvalId } : {}),
      };
    }

    if (outcome.notify && outcome.notificationText) {
      const focusBaseUrl = this.config.herdr_focus_base_url;
      const urgency = outcome.notificationUrgency ?? event.urgency;
      const card = this.buildAlertCard(event, {
        mode: "triage",
        ...(outcome.notificationTitle ? { titleOverride: outcome.notificationTitle } : {}),
        bodyOverride: outcome.notificationText,
        urgencyOverride: urgency,
        herdrFocusBaseUrl: focusBaseUrl,
      });
      const tag = `inbox:${safeClient}:${event.id}`;
      if (this.emitToEventBus) {
        const alertUrl =
          extractFirstSafeUrl(outcome.notificationText) ??
          (event.details ? extractFirstSafeUrl(event.details) : null);
        await this.emitToEventBus({
          messageId: `msg_inbox_script_${event.id}`,
          source: `inbox:script:${safeClient}`,
          text: outcome.notificationText,
          pushUrgency: urgency,
          notificationTag: tag,
          card: {
            title: outcome.notificationTitle ?? card.title ?? event.summary,
            json: JSON.stringify(card),
          },
          correlation: {
            inboxClient: event.client,
            inboxEventId: event.id,
            ...(alertUrl ? { url: alertUrl } : {}),
          },
        });
      }
      if (this.deliverToTelegram) {
        await this.deliverToTelegram(outcome.notificationText).catch(() => false);
      }
      this.store.markTriaged(event.id, "triaged", `script:${scriptRef}:${outcome.status}:notified`);
      return {
        action: "script_run",
        script: scriptRef,
        delivered: true,
        noReply: false,
        status: outcome.status,
      };
    }

    this.store.markTriaged(event.id, "triaged", `script:${scriptRef}:${outcome.status}:silent`);
    return {
      action: "script_run",
      script: scriptRef,
      delivered: false,
      noReply: true,
      status: outcome.status,
    };
  }

  private async dispatchImmediate(event: InboxEventRecord): Promise<RouteOutcome> {
    const budget = this.store.tryConsumeWakeBudget(
      event.client,
      this.config.budget.max_per_source_per_hour,
      this.config.budget.max_total_per_day,
    );

    if (!budget.allowed) {
      const reason = budget.reason ?? "budget_exhausted";
      if (event.urgency === "high" && this.config.budget.fail_open_high_urgency) {
        await this.deliverFailOpen(event, reason);
        return { action: "bypassed", reason };
      }
      this.store.updateDisposition(event.id, "queued", {
        decisionNote: `budget_exhausted:${reason}`,
      });
      return { action: "queued", reason };
    }

    const safeClient = sanitizeSegment(event.client);
    let escalated = false;

    if (this.triageEvent) {
      let triageOutcome: TriageOutcome;
      try {
        triageOutcome = await this.triageEvent(event);
      } catch (err) {
        triageOutcome = {
          ok: false,
          kind: "provider_error",
          error: err instanceof Error ? err.message : String(err),
        };
      }

      if (!triageOutcome.ok) {
        const failReason = `triage_${triageOutcome.kind}`;
        if (event.urgency === "high" && this.config.budget.fail_open_high_urgency) {
          await this.deliverFailOpen(event, failReason);
          return { action: "bypassed", reason: failReason };
        }
        this.store.updateDisposition(event.id, "queued", {
          decisionNote: `triage_failed_queued:${triageOutcome.kind}:${describeModelError(triageOutcome.error).reason}`,
        });
        return { action: "queued", reason: failReason };
      }

      const { decision } = triageOutcome;
      const decisionNote = formatTriageDecisionNote(decision);

      if (decision.action === "ignore") {
        this.store.markTriaged(event.id, "triaged", decisionNote);
        return { action: "triaged", delivered: false, noReply: true, triageAction: "ignore" };
      }

      if (decision.action === "batch") {
        this.store.updateDisposition(event.id, "queued", { decisionNote });
        return { action: "queued", reason: "triage_batch" };
      }

      if (decision.action === "notify_now") {
        const focusBaseUrl = this.config.herdr_focus_base_url;
        const alertText = formatTriageNotifyAlert(event, decision, focusBaseUrl);
        const urgency = decision.urgency ?? event.urgency;
        const card = this.buildAlertCard(event, {
          mode: "triage",
          summaryOverride: decision.summary,
          urgencyOverride: urgency,
          herdrFocusBaseUrl: focusBaseUrl,
        });
        const herdrKey = event.kind === "blocked" ? computeHerdrGroupKey(event.herdr) : null;
        const tag = herdrKey
          ? formatHerdrBlockedNotificationTag(herdrKey)
          : `inbox:${safeClient}:${event.id}`;
        if (this.emitToEventBus) {
          const alertUrl = event.details ? extractFirstSafeUrl(event.details) : null;
          await this.emitToEventBus({
            messageId: `msg_inbox_triage_${event.id}`,
            source: `inbox:triage:${safeClient}`,
            text: alertText,
            pushUrgency: urgency,
            notificationTag: tag,
            card: {
              title: card.title ?? event.summary,
              json: JSON.stringify(card),
            },
            correlation: {
              inboxClient: event.client,
              inboxEventId: event.id,
              ...(alertUrl ? { url: alertUrl } : {}),
            },
          });
        }
        if (this.deliverToTelegram) {
          await this.deliverToTelegram(alertText).catch(() => false);
        }
        this.store.markTriaged(event.id, "triaged", decisionNote);
        return { action: "triaged", delivered: true, noReply: false, triageAction: "notify_now" };
      }

      // action === "escalate_to_main": fall through to main Pi Durable session
      escalated = true;
    }

    const requestId = `inbox:${safeClient}:${event.urgency}:${event.id}`;
    try {
      const reply = await this.submitAndWait(
        requestId,
        formatInboxEventPrompt(event, this.config.herdr_focus_base_url),
        this.resolveEventSourceHost(event),
      );
      const text = answerText(reply);
      if (text === null) throw new Error("no_answer");
      if (isNoReply(text)) {
        this.store.markTriaged(event.id, "triaged", escalated ? "escalated:NO_REPLY" : "NO_REPLY");
        return {
          action: "triaged",
          delivered: false,
          noReply: true,
          ...(escalated ? { triageAction: "escalate_to_main" as const } : {}),
        };
      }
      if (this.deliverToTelegram) {
        await this.deliverToTelegram(text, reply?.answerId);
      }
      this.store.markTriaged(event.id, "triaged", escalated ? "escalated:replied" : "replied");
      return {
        action: "triaged",
        delivered: true,
        noReply: false,
        ...(escalated ? { triageAction: "escalate_to_main" as const } : {}),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (event.urgency === "high" && this.config.budget.fail_open_high_urgency) {
        const seen = await this.deliverFailOpen(event, "triage_failed");
        return { action: seen ? "bypassed" : "queued", reason: "triage_failed" };
      }
      this.store.updateDisposition(event.id, "queued", {
        decisionNote: `triage_failed_queued:${message.slice(0, 120)}`,
      });
      return { action: "queued", reason: "triage_failed" };
    }
  }

  /** Sends an event directly. It stays queued unless a channel the user sees accepted it. */
  private async deliverFailOpen(event: InboxEventRecord, reason: string): Promise<boolean> {
    const focusBaseUrl = this.config.herdr_focus_base_url;
    const alertText = formatFailOpenAlert(event, reason, focusBaseUrl);
    const card = this.buildAlertCard(event, { mode: "direct", herdrFocusBaseUrl: focusBaseUrl });
    const safeClient = sanitizeSegment(event.client);
    const herdrKey = event.kind === "blocked" ? computeHerdrGroupKey(event.herdr) : null;
    const tag = herdrKey
      ? formatHerdrBlockedNotificationTag(herdrKey)
      : `inbox:${safeClient}:${event.id}`;

    if (this.emitToEventBus) {
      const alertUrl = event.details ? extractFirstSafeUrl(event.details) : null;
      await this.emitToEventBus({
        messageId: `msg_inbox_${event.id}`,
        source: `inbox:failopen:${safeClient}`,
        text: alertText,
        pushUrgency: "high",
        notificationTag: tag,
        card: {
          title: card.title ?? event.summary,
          json: JSON.stringify(card),
        },
        correlation: {
          inboxClient: event.client,
          inboxEventId: event.id,
          ...(alertUrl ? { url: alertUrl } : {}),
        },
      });
    }
    const sent = await this.deliverToTelegram?.(alertText).catch(() => false);
    const seen = this.appChannel || sent === true;
    this.store.updateDisposition(event.id, seen ? "bypassed" : "queued", {
      decisionNote: `${seen ? "fail_open" : "undelivered"}:${reason}`,
      triaged: seen,
    });
    return seen;
  }

  /**
   * Promotes any `debounced` events whose `flap_debounce_seconds` or `desk_dwell_seconds`
   * window has elapsed. Called automatically by debounce timers and on startup recovery.
   */
  async flushExpiredDebounced(): Promise<number> {
    const debounced = this.store.listDebounced();
    const nowMs = this.now();
    let promoted = 0;

    for (const event of debounced) {
      const src = this.resolveSourceConfigForEvent(event);
      const dueAt = this.getDebouncedDueAt(event, src);
      if (dueAt > nowMs) continue;

      const latest = this.store.get(event.id);
      if (latest?.status !== "debounced" || this.promotingDebounced.has(event.id)) continue;

      const timer = this.debounceTimers.get(event.id);
      if (timer) {
        clearTimeout(timer);
        this.debounceTimers.delete(event.id);
      }

      this.promotingDebounced.add(event.id);
      try {
        promoted += 1;
        const promotedEvent =
          latest.decisionNote === "desk_dwell"
            ? {
                ...latest,
                decisionNote:
                  this.getDeskPresence() === "active" ? "desk_dwell_elapsed" : "desk_away_promoted",
              }
            : latest;
        await this.routeAfterFlapCheck(promotedEvent, src);
      } finally {
        this.promotingDebounced.delete(event.id);
      }
    }

    return promoted;
  }

  /**
   * Immediately promotes any pending `desk_dwell` events when the user transitions from
   * `active` to `away` so forgotten background blockers alert promptly on mobile.
   */
  async promoteDeskDwellForAway(): Promise<number> {
    const debounced = this.store.listDebounced();
    let promoted = 0;

    const isDeskParked = (note: string | null | undefined) =>
      note === "desk_dwell" || note === "desk_attention";
    for (const event of debounced) {
      if (!isDeskParked(event.decisionNote)) continue;

      const latest = this.store.get(event.id);
      if (
        latest?.status !== "debounced" ||
        !isDeskParked(latest.decisionNote) ||
        this.promotingDebounced.has(event.id)
      ) {
        continue;
      }

      const timer = this.debounceTimers.get(event.id);
      if (timer) {
        clearTimeout(timer);
        this.debounceTimers.delete(event.id);
      }

      const src = this.resolveSourceConfigForEvent(latest);
      this.promotingDebounced.add(event.id);
      try {
        promoted += 1;
        await this.routeAfterFlapCheck({ ...latest, decisionNote: "desk_away_promoted" }, src);
      } finally {
        this.promotingDebounced.delete(event.id);
      }
    }

    return promoted;
  }

  /**
   * Flushes all queued `mode_batch` events for one client in a single LLM turn.
   */
  async flushBatch(client: string): Promise<BatchFlushResult> {
    if (this.flushingBatches.has(client)) {
      return { client, count: 0, skippedLlm: true, delivered: false, bypassedCount: 0 };
    }
    const timer = this.batchTimers.get(client);
    if (timer) {
      clearTimeout(timer);
      this.batchTimers.delete(client);
    }

    const events = this.store.listQueuedForBatch(client);
    if (events.length === 0) {
      return { client, count: 0, skippedLlm: true, delivered: false, bypassedCount: 0 };
    }

    this.flushingBatches.add(client);
    try {
      const budget = this.store.tryConsumeWakeBudget(
        client,
        this.config.budget.max_per_source_per_hour,
        this.config.budget.max_total_per_day,
      );

      if (!budget.allowed) {
        const reason = budget.reason ?? "budget_exhausted";
        let bypassedCount = 0;
        for (const evt of events) {
          if (evt.urgency === "high" && this.config.budget.fail_open_high_urgency) {
            if (await this.deliverFailOpen(evt, reason)) bypassedCount += 1;
          } else {
            this.store.updateDisposition(evt.id, "queued", {
              decisionNote: `budget_exhausted:${reason}`,
            });
          }
        }
        return {
          client,
          count: events.length,
          skippedLlm: true,
          delivered: bypassedCount > 0,
          bypassedCount,
        };
      }

      const safeClient = sanitizeSegment(client);
      const batchId = randomBytes(4).toString("hex");
      const requestId = `inbox:batch:${safeClient}:${batchId}`;
      const batchSourceHost =
        events
          .map((evt) => this.resolveEventSourceHost(evt))
          .find((host) => this.isRestrictedHost(host)) ?? client;
      try {
        const reply = await this.submitAndWait(
          requestId,
          formatInboxBatchPrompt(client, events),
          batchSourceHost,
        );
        const text = answerText(reply);
        if (text === null) throw new Error("no_answer");
        const silent = isNoReply(text);
        if (!silent && this.deliverToTelegram) {
          await this.deliverToTelegram(text, reply?.answerId);
        }
        for (const evt of events) {
          this.store.markTriaged(evt.id, "triaged", silent ? "batch_NO_REPLY" : "batch_replied");
        }
        return {
          client,
          count: events.length,
          skippedLlm: false,
          delivered: !silent,
          bypassedCount: 0,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        let bypassedCount = 0;
        for (const evt of events) {
          if (evt.urgency === "high" && this.config.budget.fail_open_high_urgency) {
            if (await this.deliverFailOpen(evt, "triage_failed")) bypassedCount += 1;
          } else {
            this.store.updateDisposition(evt.id, "queued", {
              decisionNote: `triage_failed_queued:${message.slice(0, 120)}`,
            });
          }
        }
        return {
          client,
          count: events.length,
          skippedLlm: false,
          delivered: bypassedCount > 0,
          bypassedCount,
          error: message,
        };
      }
    } finally {
      this.flushingBatches.delete(client);
    }
  }

  /**
   * Summarizes the newest queued inbox events (and self-resolved flaps) that fit the input limit
   * in a single LLM turn; the rest wait for the next digest. Events older than
   * `DIGEST_MAX_AGE_MS` are closed with a count by source instead. Skips the LLM when nothing
   * recent is waiting.
   */
  async flushDigest(): Promise<DigestFlushResult> {
    if (this.digestRunning) {
      return { flushed: 0, selfResolvedCount: 0, skippedLlm: true, delivered: false };
    }
    this.digestRunning = true;
    let skippedLlm = true;
    try {
      const maxEvents = this.config.digest.max_events_per_digest;
      const includeSelfResolved = this.config.digest.include_self_resolved;
      const flushedAtMs = this.now();
      const cutoff = flushedAtMs - DIGEST_MAX_AGE_MS;
      // High-urgency events come first and are never closed by count.
      const isStale = (e: InboxEventRecord) => e.urgency !== "high" && e.createdAt < cutoff;
      const idle = (e: InboxEventRecord) => !this.routing.has(e.id);
      const queuedAll = this.store.listQueuedForDigest(-1).filter(idle);
      const resolvedAll = includeSelfResolved
        ? this.store.listUndigestedSelfResolved(-1).filter(idle)
        : [];
      const stale = [...queuedAll, ...resolvedAll].filter(isStale);
      const waiting = queuedAll.filter((e) => !isStale(e));
      const candidates = waiting.slice(0, maxEvents);
      const resolvedCandidates = resolvedAll.filter((e) => !isStale(e)).slice(0, maxEvents);

      if (waiting.length === 0 && resolvedCandidates.length === 0 && stale.length === 0) {
        return { flushed: 0, selfResolvedCount: 0, skippedLlm, delivered: false };
      }

      const digestId = randomBytes(4).toString("hex");
      const negativeFeedback = this.feedbackStore
        ? this.feedbackStore.listRecentNegative(
            MAX_DIGEST_FEEDBACK_ITEMS,
            flushedAtMs - DIGEST_FEEDBACK_WINDOW_MS,
          )
        : [];
      const { queued, selfResolved, prompt } = fitInboxDigest(
        candidates,
        resolvedCandidates,
        negativeFeedback,
        flushedAtMs,
        MAX_USER_TEXT_CHARS,
      );

      let text = "";
      let answerId: number | undefined;
      if (queued.length > 0 || selfResolved.length > 0) {
        skippedLlm = false;
        // If all queued events come from a single source, propagate sourceHost for trust policy;
        // for multi-source digests (or events referencing a restricted host / Herdr machine),
        // pick any restricted source resolved via resolveEventSourceHost so PolicyGate stays
        // strict and payload fields can never loosen attribution.
        const allEvents = [...queued, ...selfResolved];
        const clients = new Set(allEvents.map((e) => e.client));
        const restrictedHost = allEvents
          .map((e) => this.resolveEventSourceHost(e))
          .find((host) => this.isRestrictedHost(host));
        const sourceHost = restrictedHost ?? (clients.size === 1 ? [...clients][0] : undefined);

        const reply = await this.submitAndWait(
          `inbox:digest:${digestId}`,
          prompt,
          sourceHost,
        ).catch(() => null);
        const answer = answerText(reply);
        if (answer === null) {
          if (this.config.budget.fail_open_high_urgency) {
            // Every waiting one, not only those in this prompt.
            for (const event of waiting) {
              if (event.urgency === "high") await this.deliverFailOpen(event, "digest_failed");
            }
          }
          throw new Error("Digest got no answer from the model");
        }
        text = isNoReply(answer) ? "" : answer;
        answerId = reply?.answerId;
      }

      const expired = stale.length > 0 ? formatExpiredDigestLine(stale) : "";
      if (expired && this.appChannel && this.emitToEventBus) {
        await this.emitToEventBus({
          messageId: `msg_inbox_expired_${digestId}`,
          source: "inbox:digest",
          text: expired,
          pushUrgency: "low",
          notificationTag: "inbox:digest-expired",
        });
      }
      const message = [text, expired].filter(Boolean).join("\n\n");
      const sent = message
        ? await this.deliverToTelegram?.(message, answerId).catch(() => false)
        : false;
      // The app already shows the model's reply; without it only a successful send counts.
      const seen = this.appChannel || sent === true;
      if (message && !seen) console.warn(DIGEST_FAILED_LOG);

      const silent = text === "";
      const handled = silent || seen;
      if (handled) {
        this.store.markDigested(
          queued.map((e) => e.id),
          { markTriaged: true, decisionNote: silent ? "digest_NO_REPLY" : "digested" },
        );
        this.store.markDigested(
          selfResolved.map((e) => e.id),
          { markTriaged: false },
        );
      }
      const closed = seen ? stale : [];
      this.store.markDigested(
        closed.filter((e) => e.status === "queued").map((e) => e.id),
        { markTriaged: true, decisionNote: "digest_expired" },
      );
      this.store.markDigested(
        closed.filter((e) => e.status === "self_resolved").map((e) => e.id),
        { markTriaged: false },
      );

      return {
        flushed: handled ? queued.length : 0,
        selfResolvedCount: handled ? selfResolved.length : 0,
        skippedLlm,
        delivered: seen && message !== "",
        ...(closed.length > 0 ? { expiredCount: closed.length } : {}),
      };
    } catch (error) {
      // The error can carry provider or event text, so it is not logged.
      console.warn(DIGEST_FAILED_LOG);
      const message = error instanceof Error ? error.message : String(error);
      return {
        flushed: 0,
        selfResolvedCount: 0,
        skippedLlm,
        delivered: false,
        error: message,
      };
    } finally {
      this.digestRunning = false;
    }
  }

  private armDebounceTimer(eventId: string, dueAtMs: number): void {
    if (!this.autoScheduleTimers || this.stopped) return;
    const existing = this.debounceTimers.get(eventId);
    if (existing) clearTimeout(existing);

    const delayMs = Math.max(0, Math.min(dueAtMs - this.now(), MAX_TIMEOUT_MS));
    const timer = setTimeout(() => {
      this.debounceTimers.delete(eventId);
      if (this.stopped) return;
      void this.track(this.flushExpiredDebounced()).catch(() => {});
    }, delayMs);
    timer.unref?.();
    this.debounceTimers.set(eventId, timer);
  }

  private armBatchTimer(client: string, delayMs: number): void {
    if (!this.autoScheduleTimers || this.stopped) return;
    if (this.batchTimers.has(client)) return;

    const bounded = Math.max(0, Math.min(delayMs, MAX_TIMEOUT_MS));
    const timer = setTimeout(() => {
      this.batchTimers.delete(client);
      if (this.stopped) return;
      void this.track(this.flushBatch(client)).catch(() => {});
    }, bounded);
    timer.unref?.();
    this.batchTimers.set(client, timer);
  }

  private rearmPendingDebounced(): void {
    if (!this.autoScheduleTimers || this.stopped) return;
    const nowMs = this.now();
    const debounced = this.store.listDebounced();
    let hasExpired = false;
    for (const evt of debounced) {
      const src = this.resolveSourceConfigForEvent(evt);
      const dueAt = this.getDebouncedDueAt(evt, src);
      if (dueAt <= nowMs) {
        hasExpired = true;
      } else if (Number.isFinite(dueAt)) {
        this.armDebounceTimer(evt.id, dueAt);
      }
    }
    if (hasExpired) {
      void this.track(this.flushExpiredDebounced()).catch(() => {});
    }
  }

  private scheduleNextDigest(): void {
    if (!this.autoScheduleTimers || this.stopped || !this.digestSpec) return;
    if (this.digestTimer) {
      clearTimeout(this.digestTimer);
      this.digestTimer = null;
    }
    const nowMs = this.now();
    const nextRunAt = computeNextRun(this.digestSpec, nowMs);
    const delayMs = Math.max(1_000, Math.min(nextRunAt - nowMs, MAX_TIMEOUT_MS));
    this.digestTimer = setTimeout(() => {
      this.digestTimer = null;
      if (this.stopped) return;
      if (this.now() < nextRunAt) {
        this.scheduleNextDigest();
        return;
      }
      void this.track(this.flushDigest())
        .catch(() => {})
        .finally(() => {
          if (!this.stopped) this.scheduleNextDigest();
        });
    }, delayMs);
    this.digestTimer.unref?.();
  }
}
