import { randomBytes } from "node:crypto";
import {
  type CardAction,
  type CardArtifact,
  type CardBlock,
  type CardFieldItem,
  parseSafeCardUrl,
} from "@unharness/protocol";
import type { InboxQuietHoursConfig, TrustProfile } from "../config.ts";
import {
  type DirectEventBusAlert,
  type DirectEventBusAlertCorrelation,
  isInQuietHours,
} from "../inbox/router.ts";
import { redactInboxText } from "../inbox/store.ts";
import { computeNextRun, parseInboxDigestSchedule, type ScheduleSpec } from "../schedules/cron.ts";
import {
  type FollowupRecord,
  type FollowupStore,
  normalizeUrgencyHint,
  type RelayFollowupCandidateEventInput,
  type RelayFollowupSyncEventInput,
  type SyncApplyResult,
} from "./store.ts";
import { type FollowupTriageOutcome, resolveDecisionUrgency } from "./triage.ts";

const MAX_TIMEOUT_MS = 2_147_483_647;
const HOUR_MS = 3_600_000;
const FOLLOWUP_SNOOZE_1D_SECONDS = 24 * 3_600;
const FOLLOWUP_SNOOZE_3D_SECONDS = 3 * 24 * 3_600;

export interface FollowupsDigestConfig {
  readonly enabled: boolean;
  readonly schedule: string;
  readonly timezone?: string;
  readonly max_items: number;
  readonly min_renotify_hours: number;
  readonly max_notifications_per_item: number;
  readonly quiet_hours?: InboxQuietHoursConfig;
}

export interface FollowupsConfig {
  readonly enabled: boolean;
  readonly digest: FollowupsDigestConfig;
  readonly retention_days: number;
  readonly restricted_retention_days: number;
}

export type HandleCandidateResult =
  | { readonly action: "skipped"; readonly reason: string; readonly followupId: string }
  | { readonly action: "ignored"; readonly followupId: string; readonly reason: string }
  | {
      readonly action: "tracked";
      readonly followupId: string;
      readonly notifiedImmediately: boolean;
    };

export interface FollowupDigestResult {
  readonly count: number;
  readonly delivered: boolean;
  readonly deferredQuietHours?: boolean;
}

export interface FollowupRouterOptions {
  readonly store: FollowupStore;
  readonly config: FollowupsConfig;
  readonly triageCandidate?: (
    host: string,
    candidate: RelayFollowupCandidateEventInput,
  ) => Promise<FollowupTriageOutcome>;
  readonly resolveTrustProfile?: (host: string) => TrustProfile;
  readonly restrictedHosts?: ReadonlySet<string>;
  readonly emitToEventBus?: (alert: DirectEventBusAlert) => void | Promise<void>;
  readonly deliverToTelegram?: (text: string) => Promise<boolean>;
  readonly now?: () => number;
  readonly autoScheduleTimers?: boolean;
}

function formatAge(ms: number): string {
  const hours = Math.max(0, Math.round(ms / HOUR_MS));
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours >= 6 ? `${days}d ${remHours}h` : `${days}d`;
}

/** Formats a concise, scannable cross-source follow-up digest. */
export function formatFollowupDigest(items: readonly FollowupRecord[], now: number): string {
  const header = `**Follow-ups needing attention (${items.length})**`;
  const lines = items.map((item) => {
    const age = formatAge(now - item.lastActivityAt);
    const badge = item.urgency === "high" ? " [high]" : "";
    const sourceLabel = `${item.sourceKind}/${item.channel}`;
    const summary = redactInboxText(item.summary).trim();
    return `- \`${item.id}\` (${sourceLabel}, ${age}${badge}): ${summary}`;
  });
  return [header, ...lines].join("\n");
}

/** Formats an immediate alert for a high-urgency `notify_now` follow-up candidate. */
export function formatImmediateFollowupAlert(item: FollowupRecord, now: number): string {
  const age = formatAge(now - item.lastActivityAt);
  const summary = redactInboxText(item.summary).trim();
  return `**Follow-up (${item.sourceKind}/${item.channel}, ${age})** \`${item.id}\`\n${summary}`;
}

/** Builds a structured Unharness `CardArtifact` (`version: 1`) for a proactive follow-up alert or digest item. */
export function buildFollowupAlertCard(item: FollowupRecord, now: number): CardArtifact {
  const age = formatAge(now - item.lastActivityAt);
  const title = redactInboxText(item.summary).trim().slice(0, 300) || `Follow-up ${item.id}`;
  const subtitle = `${redactInboxText(item.sourceKind)}/${redactInboxText(item.channel)} · ${age}`;
  const fields: CardFieldItem[] = [
    { label: "Source", value: redactInboxText(item.source).slice(0, 120) },
    ...(item.author
      ? [{ label: "Author", value: redactInboxText(item.author).slice(0, 120) }]
      : []),
    { label: "ID", value: item.id, mono: true },
  ];
  const blocks: CardBlock[] = [{ type: "fields", items: fields }];

  const safeDetails = item.details ? redactInboxText(item.details).trim() : "";
  if (safeDetails) {
    const bounded =
      safeDetails.length > 600 ? `${safeDetails.slice(0, 599).trimEnd()}…` : safeDetails;
    blocks.push({ type: "callout", tone: "neutral", text: bounded });
  }

  const actions: CardAction[] = [];
  const safeUrl = item.url ? parseSafeCardUrl(item.url) : null;
  if (safeUrl) {
    actions.push({ action: "open_url", label: "Open", url: safeUrl.href });
  }
  actions.push(
    { action: "resolve", label: "Done", state: "done" },
    {
      action: "resolve",
      label: "Snooze 1d",
      state: "snoozed",
      snooze_seconds: FOLLOWUP_SNOOZE_1D_SECONDS,
    },
    {
      action: "resolve",
      label: "Snooze 3d",
      state: "snoozed",
      snooze_seconds: FOLLOWUP_SNOOZE_3D_SECONDS,
      placement: "overflow",
    },
  );
  blocks.push({ type: "actions", items: actions });

  return {
    version: 1,
    title,
    subtitle,
    badge: item.urgency === "high" ? "High" : "Follow-up",
    tone: item.urgency === "high" ? "warn" : "accent",
    blocks,
  };
}

/**
 * Coordinates follow-up candidate triage, deterministic resolution syncs, and scheduled digests.
 * Agent owns all lifecycle state; Watch relays supply zero-LLM candidate + resolution facts.
 */
export class FollowupRouter {
  private readonly store: FollowupStore;
  private readonly config: FollowupsConfig;
  private readonly triageCandidate?: FollowupRouterOptions["triageCandidate"];
  private readonly resolveTrustProfile?: FollowupRouterOptions["resolveTrustProfile"];
  private readonly restrictedHosts?: ReadonlySet<string>;
  private readonly emitToEventBus?: FollowupRouterOptions["emitToEventBus"];
  private readonly deliverToTelegram?: FollowupRouterOptions["deliverToTelegram"];
  private readonly now: () => number;
  private readonly autoScheduleTimers: boolean;

  private digestSpec: ScheduleSpec | null = null;
  private digestTimer: ReturnType<typeof setTimeout> | null = null;
  private flushingDigest = false;
  private stopped = false;

  constructor(options: FollowupRouterOptions) {
    this.store = options.store;
    this.config = options.config;
    this.triageCandidate = options.triageCandidate;
    this.resolveTrustProfile = options.resolveTrustProfile;
    this.restrictedHosts = options.restrictedHosts;
    this.emitToEventBus = options.emitToEventBus;
    this.deliverToTelegram = options.deliverToTelegram;
    this.now = options.now ?? (() => Date.now());
    this.autoScheduleTimers = options.autoScheduleTimers ?? true;
  }

  start(): void {
    this.stopped = false;
    this.store.prune({
      retentionDays: this.config.retention_days,
      restrictedRetentionDays: this.config.restricted_retention_days,
      restrictedHosts: this.restrictedHosts,
      now: this.now(),
    });
    if (!this.config.enabled || !this.config.digest.enabled) return;
    try {
      this.digestSpec = parseInboxDigestSchedule(
        this.config.digest.schedule,
        this.config.digest.timezone?.trim() || undefined,
      );
    } catch {
      this.digestSpec = null;
      return;
    }
    if (this.autoScheduleTimers) {
      this.scheduleNextDigest();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.digestTimer) {
      clearTimeout(this.digestTimer);
      this.digestTimer = null;
    }
  }

  private scheduleNextDigest(): void {
    if (this.stopped || !this.digestSpec) return;
    if (this.digestTimer) {
      clearTimeout(this.digestTimer);
      this.digestTimer = null;
    }
    const now = this.now();
    const nextMs = computeNextRun(this.digestSpec, now);
    const delayMs = Math.max(1_000, Math.min(nextMs - now, MAX_TIMEOUT_MS));
    this.digestTimer = setTimeout(() => {
      this.digestTimer = null;
      if (this.stopped) return;
      const current = this.now();
      if (current < nextMs) {
        this.scheduleNextDigest();
        return;
      }
      void this.flushDigest(current)
        .catch(() => {})
        .finally(() => {
          this.scheduleNextDigest();
        });
    }, delayMs);
    this.digestTimer.unref?.();
  }

  async handleCandidate(
    host: string,
    candidate: RelayFollowupCandidateEventInput,
  ): Promise<HandleCandidateResult> {
    const now = this.now();
    const inspection = this.store.inspectCandidate(host, candidate, now);
    if (inspection.action === "skip") {
      return {
        action: "skipped",
        reason: inspection.reason,
        followupId: inspection.existing.id,
      };
    }

    const trustProfile = this.resolveTrustProfile?.(host) ?? "standard";
    const fallbackUrgency = normalizeUrgencyHint(candidate.urgency_hint);

    let action: "ignore" | "track" | "notify_now" = "track";
    let urgency = fallbackUrgency;
    let summary = candidate.summary;
    let triageReason = "tracked without triage model";

    if (this.triageCandidate) {
      const outcome = await this.triageCandidate(host, candidate);
      if (outcome.ok) {
        action = outcome.decision.action;
        urgency = resolveDecisionUrgency(outcome.decision.urgency, fallbackUrgency);
        summary = outcome.decision.summary ?? candidate.summary;
        triageReason = outcome.decision.reason;
      } else {
        // Fail safely: track the candidate for the next digest instead of silently dropping it.
        triageReason = `triage fallback (${outcome.kind}): ${outcome.error}`;
      }
    }

    if (action === "ignore") {
      const record = this.store.recordCandidateDecision({
        host,
        candidate,
        decision: {
          status: "dismissed",
          urgency,
          summary,
          triageReason,
          resolvedReason: `triage_ignored: ${triageReason}`,
        },
        trustProfile,
        now,
      });
      return { action: "ignored", followupId: record.id, reason: triageReason };
    }

    const record = this.store.recordCandidateDecision({
      host,
      candidate,
      decision: {
        status: "open",
        urgency,
        summary,
        triageReason,
      },
      trustProfile,
      now,
    });

    let notifiedImmediately = false;
    if (action === "notify_now") {
      const quiet =
        this.config.digest.quiet_hours !== undefined &&
        isInQuietHours(now, this.config.digest.quiet_hours);
      if (!quiet) {
        const text = formatImmediateFollowupAlert(record, now);
        const card = buildFollowupAlertCard(record, now);
        notifiedImmediately = await this.deliverAlert({
          source: `followup:${record.sourceKind}`,
          text,
          pushUrgency: record.urgency,
          notificationTag: `followup:${record.id}`,
          card: {
            title: card.title ?? "Follow-up",
            json: JSON.stringify(card),
          },
          correlation: {
            inboxClient: record.host,
            followupId: record.id,
            anchorKey: record.anchorKey,
            ...(record.url ? { url: record.url } : {}),
          },
        });
        if (notifiedImmediately) {
          this.store.markNotified([record.id], now);
        }
      }
    }

    return { action: "tracked", followupId: record.id, notifiedImmediately };
  }

  handleSync(host: string, sync: RelayFollowupSyncEventInput): SyncApplyResult {
    return this.store.applySync(host, sync, this.now());
  }

  async flushDigest(nowOverride?: number): Promise<FollowupDigestResult> {
    if (this.flushingDigest) return { count: 0, delivered: false };
    this.flushingDigest = true;
    try {
      const now = nowOverride ?? this.now();
      this.store.prune({
        retentionDays: this.config.retention_days,
        restrictedRetentionDays: this.config.restricted_retention_days,
        restrictedHosts: this.restrictedHosts,
        now,
      });

      if (
        this.config.digest.quiet_hours !== undefined &&
        isInQuietHours(now, this.config.digest.quiet_hours)
      ) {
        return { count: 0, delivered: false, deferredQuietHours: true };
      }

      const due = this.store.listDueForDigest({
        now,
        minRenotifyMs: this.config.digest.min_renotify_hours * HOUR_MS,
        maxNotificationsPerItem: this.config.digest.max_notifications_per_item,
        maxItems: this.config.digest.max_items,
      });
      if (due.length === 0) {
        return { count: 0, delivered: false };
      }

      let delivered = false;
      const notifiedIds = new Set<string>();

      if (this.emitToEventBus) {
        for (const item of due) {
          const card = buildFollowupAlertCard(item, now);
          try {
            await this.emitToEventBus({
              messageId: `msg_fup_${randomBytes(5).toString("hex")}`,
              source: "followups:digest",
              text: formatImmediateFollowupAlert(item, now),
              pushUrgency: item.urgency,
              notificationTag: "followups:digest",
              card: {
                title: card.title ?? "Follow-up",
                json: JSON.stringify(card),
              },
              correlation: {
                inboxClient: item.host,
                followupId: item.id,
                anchorKey: item.anchorKey,
                ...(item.url ? { url: item.url } : {}),
              },
            });
            delivered = true;
            notifiedIds.add(item.id);
          } catch {
            // Best-effort delivery; try remaining items and channels.
          }
        }
      }

      if (this.deliverToTelegram) {
        const text = formatFollowupDigest(due, now);
        try {
          const sent = await this.deliverToTelegram(text);
          if (sent) {
            delivered = true;
            for (const item of due) notifiedIds.add(item.id);
          }
        } catch {
          // Best-effort delivery.
        }
      }

      if (notifiedIds.size > 0) {
        this.store.markNotified([...notifiedIds], now);
      }
      return { count: due.length, delivered };
    } finally {
      this.flushingDigest = false;
    }
  }

  private async deliverAlert(opts: {
    source: string;
    text: string;
    pushUrgency: "low" | "normal" | "high";
    notificationTag: string;
    card?: { readonly title: string; readonly json: string };
    correlation?: DirectEventBusAlertCorrelation;
  }): Promise<boolean> {
    let delivered = false;
    if (this.emitToEventBus) {
      try {
        await this.emitToEventBus({
          messageId: `msg_fup_${randomBytes(5).toString("hex")}`,
          source: opts.source,
          text: opts.text,
          pushUrgency: opts.pushUrgency,
          notificationTag: opts.notificationTag,
          ...(opts.card ? { card: opts.card } : {}),
          ...(opts.correlation ? { correlation: opts.correlation } : {}),
        });
        delivered = true;
      } catch {
        // Best-effort delivery; try remaining channels.
      }
    }
    if (this.deliverToTelegram) {
      try {
        const sent = await this.deliverToTelegram(opts.text);
        if (sent) delivered = true;
      } catch {
        // Best-effort delivery.
      }
    }
    return delivered;
  }
}
