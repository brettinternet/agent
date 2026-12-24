import type { Database } from "bun:sqlite";
import type { Usage } from "@earendil-works/pi-ai";
import type { ModelRef, UsageState } from "@earendil-works/pi-durable";
import { formatCallDuration } from "@unharness/live-voice";
import type { ContextStats } from "../context.ts";
import type { DeepJobRecord } from "../deep-worker.ts";
import type { RunWaitState } from "../events/types.ts";
import { formatHandoffReplyText } from "../handoff.ts";
import {
  type ApprovalGrant,
  DEFAULT_GRANT_DURATION_MS,
  formatGrantMatcher,
  formatGrantScope,
} from "../herdr/approval-grants.ts";
import { type AutopilotAuditRow, listAutopilotAudit } from "../herdr/approval-rules.ts";
import { formatFleetTree } from "../herdr/fleet.ts";
import { formatRunReport } from "../herdr/run-report.ts";
import { formatRunsList } from "../herdr/runs.ts";
import type { WatchEntry } from "../herdr/watcher.ts";
import {
  parseSupervisionDuration,
  type SupervisionController,
  type SupervisionStatus,
} from "../inbox/presence.ts";
import { isThinkingLevel } from "../models.ts";
import type { ApprovalRecord } from "../policy/gate.ts";
import { formatScheduleSpec } from "../schedules/cron.ts";
import type { ScheduleRecord } from "../schedules/schedules.ts";
import type { AgentService } from "../service.ts";
import type { SkillScriptStatusEntry } from "../skills/scripts.ts";
import type { SpendLedgerBucketSummary, SpendLedgerSummary } from "../telemetry/sqlite-adapter.ts";
import type { StoredWatchHost } from "../watch/store.ts";
import type { LiveVoiceUsageSummary } from "./live-voice.ts";
import type { InlineKeyboardButton } from "./types.ts";

export interface StatusSnapshot {
  provider: string;
  modelId: string;
  thinkingLevel: string;
  deepModel?: ModelRef;
  deepThinkingLevel?: string;
  compactionModel?: ModelRef;
  compactionThinkingLevel?: string;
  activeDeepJobs?: readonly DeepJobRecord[];
  activeSchedules?: readonly ScheduleRecord[];
  activeWait?: RunWaitState | null;
  context?: ContextStats;
  supervision?: SupervisionStatus;
  pendingApprovals: number;
  watchHosts: readonly StoredWatchHost[];
  herdrWatches: readonly (Omit<WatchEntry, "machine"> & { machine?: string })[];
}

export function formatCompactNumber(value: number): string {
  const n = Math.max(0, value);
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(2).replace(/\.?0+$/, "")}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  }
  return String(Math.round(n));
}

export function formatCost(usd: number): string {
  if (usd <= 0) return "$0.00";
  if (usd < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(2)}`;
}

export function formatRelativeAge(timestampMs: number, now = Date.now()): string {
  const diff = Math.max(0, now - timestampMs);
  if (diff < 60_000) return "just now";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}m ago`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}h ago`;
  return `${Math.floor(diff / 86_400_000)}d ago`;
}

export function formatTimeRemaining(expiresAtMs: number, now = Date.now()): string {
  const diff = expiresAtMs - now;
  if (diff <= 0) return "expired";
  if (diff < 60_000) return "<1m";
  if (diff < 3_600_000) return `${Math.ceil(diff / 60_000)}m`;
  const hours = Math.floor(diff / 3_600_000);
  const mins = Math.ceil((diff % 3_600_000) / 60_000);
  return mins > 0 && mins < 60 ? `${hours}h ${mins}m` : `${hours + (mins >= 60 ? 1 : 0)}h`;
}

function pluralize(count: number, singular: string, plural = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export function formatSupervisionMode(status: SupervisionStatus, now = Date.now()): string {
  const expiry =
    status.source === "presence"
      ? ""
      : status.expiresAt === null
        ? " · until /desk"
        : ` · expires in ${formatTimeRemaining(status.expiresAt, now)}`;
  return `**Mode:** \`${status.mode}\` · ${status.source}${expiry}`;
}

const DEFAULT_AUTOPILOT_LOG_ROWS = 10;

export function formatAutopilotLog(rows: readonly AutopilotAuditRow[], now = Date.now()): string {
  if (rows.length === 0) return "No autopilot decisions recorded.";
  const lines = rows.map((row) => {
    const origin = [row.machine, row.agent ?? row.terminal].filter(Boolean).join("/");
    const decider = row.grantId ? `grant:${row.grantId}` : row.ruleId ? `rule:${row.ruleId}` : null;
    const verdict = decider ? `${row.effect} \`${decider}\`` : row.effect;
    const reason = row.effect === "ask" ? ` (${row.reason})` : "";
    return `- ${formatRelativeAge(row.at, now)} · ${verdict}${reason} · ${row.mode} · ${row.source} ${origin} · ${row.tool}: \`${row.inputPreview.replaceAll("`", "'")}\``;
  });
  return ["**Autopilot log**", "", ...lines].join("\n");
}

function formatGrant(grant: ApprovalGrant, now: number): string {
  return `\`${grant.id}\` · ${formatGrantScope(grant)} · ${formatGrantMatcher(grant)} · ${formatTimeRemaining(grant.expiresAt, now)} left · ${pluralize(grant.uses, "use")}`;
}

function formatGrantsList(grants: readonly ApprovalGrant[], now = Date.now()): string {
  if (grants.length === 0) return "No active grants.";
  return ["**Grants**", "", ...grants.map((grant) => `- ${formatGrant(grant, now)}`)].join("\n");
}

const GRANT_USAGE =
  "Usage: `/grant <approval-id> [duration]` (default 1h) or `/grant revoke <id|all>`.";

/** `/grant <approval-id> [duration]` and `/grant revoke <id|all>`, without a model call. */
function handleGrantCommand(
  service: Pick<AgentService, "autopilot" | "approvalBroker">,
  args: string,
): string {
  const [first, second, ...rest] = args.trim().split(/\s+/).filter(Boolean);
  if (!first || rest.length > 0) return GRANT_USAGE;
  if (first.toLowerCase() === "revoke") {
    if (!second) return GRANT_USAGE;
    const ended = service.autopilot.revokeGrants(second);
    if (ended.length === 0) {
      return second.toLowerCase() === "all"
        ? "No active grants."
        : `No active grant \`${second}\`.`;
    }
    return `Revoked ${pluralize(ended.length, "grant")}: ${ended.map((id) => `\`${id}\``).join(", ")}.`;
  }
  const durationMs = second ? parseSupervisionDuration(second) : DEFAULT_GRANT_DURATION_MS;
  if (durationMs === null) return GRANT_USAGE;
  if (durationMs > service.autopilot.grantMaxMs) {
    const maxHours = service.autopilot.grantMaxMs / 3_600_000;
    return `Refused: grants last at most ${maxHours}h. Nothing was approved.`;
  }
  const result = service.approvalBroker.grant(first, durationMs);
  if (!result.ok) return result.message;
  if (!result.grant) {
    return `Approved \`${first}\` once. No grant stored: ${result.reason}.`;
  }
  const { grant } = result;
  return [
    `Approved \`${first}\` and stored grant \`${grant.id}\`.`,
    `- **Scope:** ${formatGrantScope(grant)}`,
    `- **Matcher:** ${formatGrantMatcher(grant)}`,
    `- **Expires:** ${new Date(grant.expiresAt).toISOString()} (in ${formatTimeRemaining(grant.expiresAt, grant.createdAt)})`,
    `Revoke with \`/grant revoke ${grant.id}\`.`,
  ].join("\n");
}

const AWAY_USAGE =
  "Usage: `/away [duration]` — e.g. `/away 30m`; without a duration it lasts until `/desk`.";

/**
 * Handles `/mode`, `/desk`, `/away [duration]`, and `/autopilot <duration>` without a model call.
 * Returns `null` for any other command.
 */
export function handleSupervisionCommand(
  supervision: SupervisionController,
  command: string,
  args: string,
  now = Date.now(),
  auditDb?: Database,
): string | null {
  const raw = args.trim();
  const log = /^log(?:\s+(\d{1,3}))?$/i.exec(raw);
  if (command === "autopilot" && log && auditDb) {
    const limit = log[1] ? Number(log[1]) : DEFAULT_AUTOPILOT_LOG_ROWS;
    return formatAutopilotLog(listAutopilotAudit(auditDb, limit), now);
  }
  switch (command) {
    case "mode":
      return formatSupervisionMode(supervision.getStatus(), now);
    case "desk":
      return formatSupervisionMode(supervision.clearOverride(), now);
    case "away": {
      if (!raw) return formatSupervisionMode(supervision.setOverride("away", null), now);
      const durationMs = parseSupervisionDuration(raw);
      if (durationMs === null) return AWAY_USAGE;
      return formatSupervisionMode(supervision.setOverride("away", durationMs), now);
    }
    case "autopilot": {
      const maxHours = supervision.autopilotMaxMs / 3_600_000;
      const durationMs = parseSupervisionDuration(raw);
      if (durationMs === null || durationMs > supervision.autopilotMaxMs) {
        return `Usage: \`/autopilot <duration>\` — e.g. \`/autopilot 2h\`, at most ${maxHours}h.`;
      }
      return formatSupervisionMode(supervision.setOverride("autopilot", durationMs), now);
    }
    default:
      return null;
  }
}

export function formatStatusCommand(snapshot: StatusSnapshot, now = Date.now()): string {
  const lines: string[] = [
    "**Status**",
    "",
    `- **Model:** \`${snapshot.provider}/${snapshot.modelId}\` · thinking \`${snapshot.thinkingLevel}\``,
  ];
  if (snapshot.supervision) {
    lines.push(`- ${formatSupervisionMode(snapshot.supervision, now)}`);
  }
  if (snapshot.activeWait) {
    const w = snapshot.activeWait;
    const kindLabel =
      w.kind === "quota_reset"
        ? "quota reset"
        : w.kind === "retry_backoff"
          ? "transient retry"
          : "rate limit";
    const providerLabel = w.provider ? ` (${w.provider})` : "";
    const attemptPart =
      w.attempt !== undefined
        ? w.maxAttempts !== undefined
          ? ` · attempt ${w.attempt}/${w.maxAttempts}`
          : ` · attempt ${w.attempt}`
        : "";
    if (w.resetAt) {
      const resetMs = Date.parse(w.resetAt);
      const remaining = Number.isFinite(resetMs)
        ? `in ${formatTimeRemaining(resetMs, now)} (\`${w.resetAt}\`)`
        : `\`${w.resetAt}\``;
      lines.push(`- **Wait:** ${kindLabel}${providerLabel} · resets ${remaining}${attemptPart}`);
    } else {
      lines.push(`- **Wait:** ${kindLabel}${providerLabel} · retrying automatically${attemptPart}`);
    }
  }
  if (snapshot.deepModel) {
    const deepThinking = snapshot.deepThinkingLevel ?? "high";
    lines.push(
      `- **Deep worker:** \`${snapshot.deepModel.provider}/${snapshot.deepModel.modelId}\` · thinking \`${deepThinking}\``,
    );
  }
  if (
    snapshot.compactionModel &&
    (snapshot.compactionModel.provider !== snapshot.provider ||
      snapshot.compactionModel.modelId !== snapshot.modelId)
  ) {
    const compactThinking = snapshot.compactionThinkingLevel ?? "off";
    lines.push(
      `- **Compaction:** \`${snapshot.compactionModel.provider}/${snapshot.compactionModel.modelId}\` · thinking \`${compactThinking}\``,
    );
  }
  if (snapshot.activeDeepJobs && snapshot.activeDeepJobs.length > 0) {
    const labels = snapshot.activeDeepJobs.map((j) => `\`${j.id}\` ${j.label}`).join(", ");
    lines.push(`- **Deep tasks:** ${snapshot.activeDeepJobs.length} running (${labels})`);
  }
  if (snapshot.activeSchedules && snapshot.activeSchedules.length > 0) {
    const labels = snapshot.activeSchedules
      .slice(0, 3)
      .map((s) => s.label)
      .join(", ");
    const more =
      snapshot.activeSchedules.length > 3 ? ` (+${snapshot.activeSchedules.length - 3} more)` : "";
    lines.push(
      `- **Schedules:** ${snapshot.activeSchedules.length} active (${labels}${more}) · /schedules`,
    );
  }
  if (snapshot.context) {
    const ctx = snapshot.context;
    const tokenPart =
      ctx.maxTokens > 0
        ? `~\`${formatCompactNumber(ctx.estimatedTokens)}\` / \`${formatCompactNumber(ctx.maxTokens)}\` tokens`
        : `~\`${formatCompactNumber(ctx.estimatedTokens)}\` tokens`;
    lines.push(`- **Context:** ${tokenPart} · ${pluralize(ctx.turns, "turn")}`);
  }
  lines.push(
    snapshot.pendingApprovals === 0
      ? "- **Approvals:** none"
      : `- **Approvals:** ${snapshot.pendingApprovals} pending (/approvals)`,
  );

  if (snapshot.watchHosts.length === 0) {
    lines.push("- **Watch hosts:** none");
  } else {
    lines.push("", `**Watch hosts (${snapshot.watchHosts.length})**`);
    for (const host of snapshot.watchHosts) {
      const counts = [pluralize(host.itemCount, "item")];
      if (host.openFollowupCount > 0) {
        counts.push(pluralize(host.openFollowupCount, "follow-up"));
      }
      const age = host.lastSeenAt > 0 ? ` · ${formatRelativeAge(host.lastSeenAt, now)}` : "";
      lines.push(`- **${host.host}**${age} · ${counts.join(", ")}`);
      const sources =
        host.sources.length === 0
          ? "_no sources_"
          : host.sources.map((s) => `\`${s}\``).join(" · ");
      lines.push(`  ${sources}`);
    }
  }

  if (snapshot.herdrWatches.length === 0) {
    lines.push(
      snapshot.watchHosts.length === 0
        ? "- **Herdr watches:** none"
        : "\n- **Herdr watches:** none",
    );
  } else {
    lines.push("", `**Herdr watches (${snapshot.herdrWatches.length})**`);
    for (const entry of snapshot.herdrWatches) {
      const states = entry.until.filter((s) => s !== "absent" && s !== "unknown");
      const suffix = states.length > 0 ? ` (${states.map((s) => `\`${s}\``).join(", ")})` : "";
      const machineTag = entry.machine ? `[\`${entry.machine}\`] ` : "";
      lines.push(`- ${machineTag}\`${entry.name}\`${suffix}`);
    }
  }

  return lines.join("\n");
}

function formatUsageLine(id: string, usage: Usage): string[] {
  const parts = [
    `In \`${formatCompactNumber(usage.input)}\``,
    usage.reasoning && usage.reasoning > 0
      ? `Out \`${formatCompactNumber(usage.output)}\` (\`${formatCompactNumber(usage.reasoning)}\` reasoning)`
      : `Out \`${formatCompactNumber(usage.output)}\``,
  ];

  const cacheParts: string[] = [];
  if (usage.cacheRead > 0) cacheParts.push(`\`${formatCompactNumber(usage.cacheRead)}\` read`);
  if (usage.cacheWrite > 0) cacheParts.push(`\`${formatCompactNumber(usage.cacheWrite)}\` write`);
  if (cacheParts.length > 0) {
    parts.push(`Cache ${cacheParts.join(" / ")}`);
  }

  return [`- \`${id}\` — **${formatCost(usage.cost.total)}**`, `  ${parts.join(" · ")}`];
}

function sortUsageEntries(entries: Array<[string, Usage]>): Array<[string, Usage]> {
  return [...entries].sort(([, a], [, b]) => {
    if (b.cost.total !== a.cost.total) return b.cost.total - a.cost.total;
    return b.totalTokens - a.totalTokens;
  });
}

function formatCacheHitPercent(ratio: number | null): string | null {
  if (ratio === null || !Number.isFinite(ratio)) return null;
  return `${(ratio * 100).toFixed(1)}%`;
}

function formatLedgerBucketLines(bucket: SpendLedgerBucketSummary): string[] {
  const hasTokens =
    bucket.inputTokens > 0 ||
    bucket.outputTokens > 0 ||
    bucket.cacheReadTokens > 0 ||
    bucket.cacheWriteTokens > 0;
  if (!hasTokens && bucket.durationSeconds > 0) {
    return [`- \`${bucket.key}\` — \`${formatCallDuration(bucket.durationSeconds)}\``];
  }
  const parts = [
    `In \`${formatCompactNumber(bucket.inputTokens)}\``,
    bucket.reasoningTokens > 0
      ? `Out \`${formatCompactNumber(bucket.outputTokens)}\` (\`${formatCompactNumber(bucket.reasoningTokens)}\` reasoning)`
      : `Out \`${formatCompactNumber(bucket.outputTokens)}\``,
  ];
  const cacheParts: string[] = [];
  if (bucket.cacheReadTokens > 0) {
    cacheParts.push(`\`${formatCompactNumber(bucket.cacheReadTokens)}\` read`);
  }
  if (bucket.cacheWriteTokens > 0) {
    cacheParts.push(`\`${formatCompactNumber(bucket.cacheWriteTokens)}\` write`);
  }
  if (cacheParts.length > 0) {
    const hit = formatCacheHitPercent(bucket.cacheHitRatio);
    parts.push(`Cache ${cacheParts.join(" / ")}${hit ? ` (${hit} hit)` : ""}`);
  }
  return [`- \`${bucket.key}\` — **${formatCost(bucket.costUsd)}**`, `  ${parts.join(" · ")}`];
}

export function formatUsageCommand(
  usage: UsageState,
  liveVoice?: LiveVoiceUsageSummary,
  ledger?: SpendLedgerSummary,
): string {
  const hasLiveVoice =
    liveVoice !== undefined && (liveVoice.totalSeconds > 0 || liveVoice.totalCalls > 0);
  const hasLedger =
    ledger !== undefined && (ledger.byCaller.length > 0 || ledger.byModel.length > 0);

  if (hasLedger && ledger) {
    const lines: string[] = [
      `**Usage** — **${formatCost(ledger.todayCostUsd)}** today (${ledger.todayUtcDay} UTC) · **${formatCost(ledger.totalCostUsd)}** retained`,
    ];

    const tok = ledger.totalTokens;
    const hitPct = formatCacheHitPercent(tok.cacheHitRatio);
    const summaryParts = [
      `In \`${formatCompactNumber(tok.input)}\``,
      tok.reasoning > 0
        ? `Out \`${formatCompactNumber(tok.output)}\` (\`${formatCompactNumber(tok.reasoning)}\` reasoning)`
        : `Out \`${formatCompactNumber(tok.output)}\``,
    ];
    if (tok.cacheRead > 0 || tok.cacheWrite > 0) {
      summaryParts.push(
        `Cache \`${formatCompactNumber(tok.cacheRead)}\` read / \`${formatCompactNumber(tok.cacheWrite)}\` write`,
      );
    }
    if (hitPct) {
      summaryParts.push(`Prompt cache hit \`${hitPct}\``);
    }
    lines.push("", summaryParts.join(" · "));

    if (ledger.byCaller.length > 0) {
      lines.push("", "**By caller**");
      for (const bucket of ledger.byCaller) {
        lines.push(...formatLedgerBucketLines(bucket));
      }
    }

    if (ledger.byModel.length > 0) {
      lines.push("", "**By model**");
      for (const bucket of ledger.byModel) {
        lines.push(...formatLedgerBucketLines(bucket));
      }
    }

    if (hasLiveVoice && liveVoice) {
      lines.push("", "**Live Voice**");
      const callLabel = liveVoice.totalCalls === 1 ? "call" : "calls";
      lines.push(
        `- Today: \`${formatCallDuration(liveVoice.todaySeconds)}\` · Total: \`${formatCallDuration(liveVoice.totalSeconds)}\` (${liveVoice.totalCalls} ${callLabel})`,
      );
      for (const item of liveVoice.byProvider) {
        const itemCalls = item.calls === 1 ? "call" : "calls";
        lines.push(
          `  \`${item.provider}/${item.transport}\` · \`${formatCallDuration(item.seconds)}\` (${item.calls} ${itemCalls})`,
        );
      }
    }

    return lines.join("\n");
  }

  const models = sortUsageEntries(Object.entries(usage.models));
  const tools = sortUsageEntries(Object.entries(usage.tools));

  if (models.length === 0 && tools.length === 0 && !hasLiveVoice) {
    return "**Usage**\n\nNo model usage recorded yet.";
  }

  const totalCost =
    models.reduce((sum, [, u]) => sum + u.cost.total, 0) +
    tools.reduce((sum, [, u]) => sum + u.cost.total, 0);

  const lines: string[] =
    models.length > 0 || tools.length > 0
      ? [`**Usage** — **${formatCost(totalCost)}** total`]
      : ["**Usage**"];

  if (models.length > 0) {
    lines.push("");
    for (const [id, u] of models) {
      lines.push(...formatUsageLine(id, u));
    }
  }

  if (tools.length > 0) {
    lines.push("", "**Tool usage**");
    for (const [id, u] of tools) {
      lines.push(...formatUsageLine(id, u));
    }
  }

  if (hasLiveVoice && liveVoice) {
    lines.push("", "**Live Voice**");
    const callLabel = liveVoice.totalCalls === 1 ? "call" : "calls";
    lines.push(
      `- Today: \`${formatCallDuration(liveVoice.todaySeconds)}\` · Total: \`${formatCallDuration(liveVoice.totalSeconds)}\` (${liveVoice.totalCalls} ${callLabel})`,
    );
    for (const item of liveVoice.byProvider) {
      const itemCalls = item.calls === 1 ? "call" : "calls";
      lines.push(
        `  \`${item.provider}/${item.transport}\` · \`${formatCallDuration(item.seconds)}\` (${item.calls} ${itemCalls})`,
      );
    }
  }

  return lines.join("\n");
}

export function formatApprovalsCommand(
  pending: readonly ApprovalRecord[],
  now = Date.now(),
): string {
  if (pending.length === 0) {
    return "**Approvals**\n\nNo pending approvals.";
  }

  const lines: string[] = [`**Pending approvals (${pending.length})**`, ""];
  for (const approval of pending) {
    const remaining = formatTimeRemaining(approval.expiresAt, now);
    const expiryLabel = remaining === "expired" ? "expired" : `expires in ${remaining}`;
    lines.push(`- \`${approval.id}\` · ${expiryLabel}`);
    lines.push(`  ${approval.summary}`);
  }
  lines.push(
    "",
    pending.length > 1
      ? "Reply `/approve <id>`, `/deny <id>`, `/approve all`, or `/deny all`."
      : "Reply `/approve <id>` or `/deny <id>`.",
  );
  return lines.join("\n");
}

function formatTimeUntil(targetMs: number, now: number): string {
  const diff = targetMs - now;
  if (diff <= 0) return "due now";
  if (diff < 60_000) return "in <1m";
  if (diff < 3_600_000) return `in ${Math.ceil(diff / 60_000)}m`;
  if (diff < 86_400_000) {
    const hours = Math.floor(diff / 3_600_000);
    const mins = Math.floor((diff % 3_600_000) / 60_000);
    return mins > 0 ? `in ${hours}h ${mins}m` : `in ${hours}h`;
  }
  const days = Math.floor(diff / 86_400_000);
  const hours = Math.floor((diff % 86_400_000) / 3_600_000);
  return hours > 0 ? `in ${days}d ${hours}h` : `in ${days}d`;
}

export function formatSchedulesCommand(
  schedules: readonly ScheduleRecord[],
  now = Date.now(),
): string {
  if (schedules.length === 0) {
    return "**Schedules**\n\nNo recurring schedules configured.";
  }

  const lines: string[] = [`**Schedules (${schedules.length})**`, ""];
  for (const s of schedules) {
    const cadence = formatScheduleSpec(s.schedule);
    const modelPart = s.modelTier === "deep" ? " · `deep`" : "";
    const statusBadge = s.status === "active" ? "" : ` · _${s.status}_`;
    lines.push(`- **${s.label}** (\`${s.id}\`)${statusBadge}`);
    const details: string[] = [cadence];
    if (s.status === "active" && s.nextRunAt !== null) {
      details.push(`next ${formatTimeUntil(s.nextRunAt, now)}`);
    }
    if (s.lastRunAt !== undefined && s.lastOutcome) {
      details.push(`last ${formatRelativeAge(s.lastRunAt, now)} (${s.lastOutcome})`);
    }
    if (s.runScript) details.push(`run \`${s.runScript}\``);
    if (modelPart) details.push("`deep`");
    lines.push(`  ${details.join(" · ")}`);
    if (s.pausedReason) {
      lines.push(`  _${s.pausedReason}_`);
    } else if (s.lastOutcome === "failed" && s.lastError) {
      lines.push(`  _Error: ${s.lastError.slice(0, 120)}_`);
    }
  }
  lines.push(
    "",
    "Manage: `/schedules pause <id>`, `/schedules resume <id>`, `/schedules run <id>`, `/schedules delete <id>`.",
  );
  return lines.join("\n");
}

export function buildSchedulesKeyboard(
  schedules: readonly ScheduleRecord[],
): InlineKeyboardButton[][] {
  const rows: InlineKeyboardButton[][] = [];
  for (const s of schedules.slice(0, 8)) {
    if (s.status !== "active" && s.status !== "paused") continue;
    const shortLabel = s.label.length > 18 ? `${s.label.slice(0, 17)}…` : s.label;
    const toggleBtn: InlineKeyboardButton =
      s.status === "active"
        ? { text: `Pause ${shortLabel}`, callback_data: `sched:pause:${s.id}` }
        : { text: `Resume ${shortLabel}`, callback_data: `sched:resume:${s.id}` };
    rows.push([
      toggleBtn,
      { text: "Run", callback_data: `sched:run:${s.id}` },
      { text: "Delete", callback_data: `sched:delete:${s.id}` },
    ]);
  }
  return rows;
}

export async function executeScheduleAction(
  service: AgentService,
  action: "pause" | "resume" | "run" | "delete",
  scheduleId: string,
): Promise<string> {
  try {
    switch (action) {
      case "pause": {
        const rec = await service.pauseSchedule(scheduleId);
        return `Paused **${rec.label}** (\`${rec.id}\`).`;
      }
      case "resume": {
        const rec = await service.resumeSchedule(scheduleId);
        const nextPart =
          rec.nextRunAt !== null ? ` Next run ${formatTimeUntil(rec.nextRunAt, Date.now())}.` : "";
        return `Resumed **${rec.label}** (\`${rec.id}\`).${nextPart}`;
      }
      case "run": {
        const { schedule } = await service.runScheduleNow(scheduleId);
        return `Triggered immediate run for **${schedule.label}** (\`${schedule.id}\`).`;
      }
      case "delete": {
        const rec = await service.deleteSchedule(scheduleId);
        return `Deleted **${rec.label}** (\`${rec.id}\`).`;
      }
    }
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export function formatSkillScriptsCommand(scripts: readonly SkillScriptStatusEntry[]): string {
  if (scripts.length === 0) {
    return "**Skill scripts**\n\nNo scripts found in allowlisted skills.";
  }
  const lines: string[] = [`**Skill scripts (${scripts.length})**`, ""];
  for (const s of scripts) {
    const badge =
      s.state === "approved"
        ? "approved"
        : s.state === "modified"
          ? "modified — re-approval required"
          : "unapproved";
    lines.push(`- \`${s.ref}\` · ${badge} (\`sha256:${s.currentSha256.slice(0, 12)}\`)`);
  }
  lines.push("", "Run with `/run <skill>/<script> [json-input]`.");
  return lines.join("\n");
}

const DISPATCH_USAGE = "Usage: `/dispatch <template> <cwd> [args]`.";

async function handleRunCommand(
  service: AgentService,
  sub: "adopt" | "close",
  target: string,
  extra: string,
): Promise<string> {
  try {
    if (sub === "close") {
      if (!target) return "Usage: `/run close <id>`.";
      return `Closed run \`${service.runs.close(target).id}\`.`;
    }
    if (!target)
      return "Usage: `/run adopt <host/terminal> [duration]` — e.g. `/run adopt local/t7 2h`.";
    const durationMs = extra ? parseSupervisionDuration(extra) : null;
    if (extra && durationMs === null) {
      return "Usage: `/run adopt <host/terminal> [duration]` — e.g. `/run adopt local/t7 2h`.";
    }
    const run = await service.runs.adopt(target, durationMs);
    const budget = run.budget ? ` with ${run.budget.maxActions} keepalive actions` : "";
    return `Adopted \`${run.host}/${run.root}\` as run \`${run.id}\`${budget}.`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

export async function handleSlashCommand(
  service: AgentService,
  command: string,
  args: string,
  sessionId?: string,
): Promise<string | null> {
  switch (command) {
    case "status": {
      const [jobs, schedules] = await Promise.all([
        service.listDeepJobs(sessionId),
        service.listSchedules(),
      ]);
      const activeDeepJobs = jobs.filter((j) => j.status === "queued" || j.status === "running");
      const activeSchedules = schedules.filter((s) => s.status === "active");
      return formatStatusCommand({
        provider: service.model.provider,
        modelId: service.model.modelId,
        thinkingLevel: service.getThinkingLevel(sessionId),
        deepModel: service.deepModel,
        deepThinkingLevel: service.deepThinkingLevel,
        compactionModel: service.compactionModel,
        compactionThinkingLevel: service.compactionThinkingLevel,
        activeDeepJobs,
        activeSchedules,
        activeWait: service.getActiveWait(sessionId),
        context: await service.contextStats(sessionId),
        supervision: service.supervision.getStatus(),
        pendingApprovals: service.policy.listPending(undefined, sessionId).length,
        watchHosts: service.watch.listHosts(),
        herdrWatches: service.herdr?.watcher.list() ?? [],
      });
    }
    case "run": {
      const trimmed = args.trim();
      const [sub, target, extra] = trimmed.split(/\s+/);
      if (sub === "adopt" || sub === "close") {
        return handleRunCommand(service, sub, target ?? "", extra ?? "");
      }
      if (!trimmed) {
        return formatSkillScriptsCommand(service.listSkillScripts());
      }
      // `/run <id>`: a single token that is not a `<skill>/<script>` reference.
      if (
        sub &&
        !target &&
        service.runReporter &&
        (!sub.includes("/") || service.runs.store.get(sub))
      ) {
        try {
          return formatRunReport(await service.runReporter.report(sub));
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      }
      const spaceIdx = trimmed.search(/\s/);
      const scriptRef = spaceIdx === -1 ? trimmed : trimmed.slice(0, spaceIdx);
      const rawInput = spaceIdx === -1 ? "" : trimmed.slice(spaceIdx + 1).trim();
      let parsedInput: Record<string, unknown> | undefined;
      if (rawInput) {
        try {
          const decoded = JSON.parse(rawInput) as unknown;
          if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
            return "Usage: `/run <skill>/<script> [json-object]` — optional input must be a JSON object.";
          }
          parsedInput = decoded as Record<string, unknown>;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return `Invalid JSON input for \`/run ${scriptRef}\`: ${msg}`;
        }
      }
      const started = await service.runSkillScript(scriptRef, {
        trigger: "command",
        sessionId,
        ...(parsedInput ? { input: parsedInput } : {}),
        wait: true,
      });
      const outcome = started.outcome;
      if (!outcome) {
        return `Started skill script \`${scriptRef}\` (\`${started.runId}\`).`;
      }
      if (outcome.status === "refused") {
        return outcome.error ?? `Refused skill script \`${outcome.scriptRef}\`.`;
      }
      if (outcome.status === "escalated") {
        const reply = outcome.escalationReply?.trim();
        return reply
          ? `Skill script \`${outcome.scriptRef}\` failed and escalated:\n\n${reply}`
          : `Skill script \`${outcome.scriptRef}\` failed: ${outcome.error ?? "unknown error"}`;
      }
      if (outcome.status === "failed") {
        return `Skill script \`${outcome.scriptRef}\` failed: ${outcome.error ?? "unknown error"}`;
      }
      if (outcome.notify && outcome.notificationText) {
        return outcome.notificationTitle
          ? `**${outcome.notificationTitle}**\n\n${outcome.notificationText}`
          : outcome.notificationText;
      }
      return `Skill script \`${outcome.scriptRef}\` completed (no notification warranted).`;
    }
    case "schedules": {
      const trimmed = args.trim();
      if (!trimmed || trimmed.toLowerCase() === "all") {
        const includeInactive = trimmed.toLowerCase() === "all";
        const schedules = await service.listSchedules(includeInactive);
        return formatSchedulesCommand(schedules);
      }
      const [sub, id] = trimmed.split(/\s+/, 2);
      const action = sub?.toLowerCase();
      if (
        (action === "pause" || action === "resume" || action === "run" || action === "delete") &&
        id
      ) {
        return executeScheduleAction(service, action, id);
      }
      return "Usage: `/schedules [all]` or `/schedules <pause|resume|run|delete> <id>`.";
    }
    case "deep": {
      const goal = args.trim();
      if (!goal) {
        return "Usage: `/deep <request>` — spawns a background deep-reasoning worker and sends the result when ready.";
      }
      try {
        const job = await service.startDeepTask({ goal }, sessionId);
        return `Started deep task \`${job.id}\` (**${job.label}**) on \`${job.model.provider}/${job.model.modelId}\` (thinking \`${job.thinkingLevel}\`). I'll send the result when it finishes.`;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
    case "think": {
      const requested = args.trim().toLowerCase();
      const current = service.getThinkingLevel(sessionId);
      const supported = service.getSupportedThinkingLevels();
      if (!requested) {
        return `Root thinking: \`${current}\` (\`${service.model.provider}/${service.model.modelId}\`) · Deep worker: \`${service.deepThinkingLevel}\` (\`${service.deepModel.provider}/${service.deepModel.modelId}\`).\nSet with \`/think <${supported.join("|")}>\`.`;
      }
      if (!isThinkingLevel(requested)) {
        return `Invalid thinking level \`${requested}\`. Valid levels: ${supported.map((l) => `\`${l}\``).join(", ")}.`;
      }
      try {
        await service.setThinkingLevel(requested, sessionId, { changedBy: "user" });
        return `Root thinking set to \`${requested}\` for \`${service.model.provider}/${service.model.modelId}\`.`;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
    case "usage":
      return formatUsageCommand(
        await service.usage(),
        service.liveVoiceUsage.getSummary(),
        service.telemetry.getSpendLedgerSummary(),
      );
    case "new": {
      const note = args.trim();
      await service.resetContext(note || undefined, sessionId);
      return note
        ? `Started a fresh thread with note: ${note}`
        : "Started a fresh thread. Earlier messages stay searchable via history recall and durable memory.";
    }
    case "handoff": {
      const instructions = args.trim();
      const result = await service.createHandoff({
        sessionId,
        instructions: instructions || undefined,
      });
      return formatHandoffReplyText(result.handoff, result.artifact.id);
    }
    case "compact": {
      const res = await service.compactContext(args.trim() || undefined, sessionId);
      if (res.compacted) {
        return `Compacted context: \`${formatCompactNumber(res.beforeTokens)}\` → \`${formatCompactNumber(res.afterTokens)}\` tokens.`;
      }
      const stats = await service.contextStats(sessionId);
      return `Context is already small (~\`${formatCompactNumber(res.beforeTokens)}\` tokens, below the \`${formatCompactNumber(stats.keepRecentTokens)}\` keep-recent window). Use \`/new\` to start a fresh thread.`;
    }
    case "stop": {
      const all = args === "all";
      await service.stop(all, sessionId);
      return all ? "Stopped active and background runs." : "Stopped active run.";
    }
    case "mode":
    case "desk":
    case "away":
    case "autopilot":
      return handleSupervisionCommand(
        service.supervision,
        command,
        args,
        Date.now(),
        service.store.appDb,
      );
    case "grant":
      return handleGrantCommand(service, args);
    case "grants":
      return formatGrantsList(service.autopilot.listGrants());
    case "fleet": {
      if (!service.fleet)
        return "No fleet hosts: enable Herdr or bridge a host exposing herdr_snapshot.";
      const host = args.trim();
      try {
        return formatFleetTree(await service.fleet.query(host ? { host } : {}));
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
    case "brief":
      return (await service.brief.onDemand()).text;
    case "runs":
      try {
        return formatRunsList(await service.runs.list());
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    case "dispatch": {
      const match = /^(\S+)\s+(\S+)(?:\s+([\s\S]*))?$/.exec(args.trim());
      if (!match?.[1] || !match[2]) return DISPATCH_USAGE;
      try {
        return await service.runs.dispatch(match[1], match[2], match[3] ?? "", sessionId);
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
    case "approvals":
      return formatApprovalsCommand(service.policy.listPending(undefined, sessionId));
    case "approve": {
      const target = args.trim();
      if (!target) return "Usage: `/approve <id|all>`";
      const res =
        target.toLowerCase() === "all"
          ? await service.resolveAllApprovals("approved", sessionId)
          : await service.resolveApproval(target, "approved");
      return res.reply ? `${res.message}\n\n${res.reply}` : res.message;
    }
    case "deny": {
      const target = args.trim();
      if (!target) return "Usage: `/deny <id|all>`";
      const res =
        target.toLowerCase() === "all"
          ? await service.resolveAllApprovals("denied", sessionId)
          : await service.resolveApproval(target, "denied");
      return res.message;
    }
    case "ack": {
      const target = args.trim() || "all";
      const res = await service.acknowledgeEscalations(target, "command", sessionId);
      if (res.acknowledged.length === 0) {
        return target.toLowerCase() === "all"
          ? "No active escalations to acknowledge."
          : `No active escalation found for \`${target}\`.`;
      }
      const countLabel = pluralize(res.acknowledged.length, "escalation");
      const tagNote =
        res.cancelledTags.length > 0
          ? ` and cancelled Pushover alert${res.cancelledTags.length === 1 ? "" : "s"} (${res.cancelledTags.map((t) => `\`${t}\``).join(", ")})`
          : "";
      return `Acknowledged ${countLabel}${tagNote}.`;
    }
    default:
      return null;
  }
}
