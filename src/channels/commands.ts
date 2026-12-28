import type { Database } from "bun:sqlite";
import type { ModelRef } from "@earendil-works/pi-durable";
import { formatCallDuration } from "@unharness/live-voice";
import type {
  UsageBudget,
  UsageGroupRow,
  UsageSummaryResponse,
  UsageTotals,
} from "@unharness/protocol";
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
import { captureAppleNote } from "../macos/notes-extension.ts";
import { isThinkingLevel } from "../models.ts";
import type { ApprovalRecord } from "../policy/gate.ts";
import { formatScheduleSpec } from "../schedules/cron.ts";
import type { ScheduleRecord } from "../schedules/schedules.ts";
import type { AgentService } from "../service.ts";
import type { SkillScriptStatusEntry } from "../skills/scripts.ts";
import { computeCacheHitRatio } from "../telemetry/conventions.ts";
import type { StoredWatchHost } from "../watch/store.ts";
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

const USAGE_RANGES: Readonly<Record<string, number>> = { today: 1, "7d": 7, "30d": 30 };
export const USAGE_COMMAND_HINT = "Usage: `/usage [today|7d|30d]` (default `7d`).";
const USAGE_TEXT_ROWS = 5;
const USAGE_GROUP_TITLES: Readonly<Record<string, string>> = {
  caller: "By caller",
  model: "By model",
  session: "By session",
  tool: "By tool",
};

/** Maps a `/usage` argument to a UTC-day window, or `null` when it is not a known range. */
export function parseUsageRange(args: string): number | null {
  const arg = args.trim().toLowerCase();
  if (!arg) return 7;
  return USAGE_RANGES[arg] ?? null;
}

function usageTokens(t: UsageTotals): number {
  return (
    (t.input_tokens ?? 0) +
    (t.output_tokens ?? 0) +
    (t.cache_read_tokens ?? 0) +
    (t.cache_write_tokens ?? 0)
  );
}

function usageDurationSeconds(row: Record<string, unknown>): number {
  return typeof row.duration_seconds === "number" && Number.isFinite(row.duration_seconds)
    ? row.duration_seconds
    : 0;
}

function usageReasoningTokens(row: Record<string, unknown>): number {
  return typeof row.reasoning_tokens === "number" && Number.isFinite(row.reasoning_tokens)
    ? row.reasoning_tokens
    : 0;
}

function formatUsageTokenParts(t: UsageTotals): string[] {
  const parts = [
    `In \`${formatCompactNumber(t.input_tokens ?? 0)}\``,
    `Out \`${formatCompactNumber(t.output_tokens ?? 0)}\``,
  ];
  const reasoning = usageReasoningTokens(t);
  if (reasoning > 0) {
    parts.push(`Reasoning \`${formatCompactNumber(reasoning)}\``);
  }
  const cacheRead = t.cache_read_tokens ?? 0;
  const cacheWrite = t.cache_write_tokens ?? 0;
  if (cacheRead > 0 || cacheWrite > 0) {
    const ratio = computeCacheHitRatio(t.input_tokens ?? 0, cacheRead, cacheWrite);
    const hit = ratio === null ? "" : ` (${(ratio * 100).toFixed(1)}% hit)`;
    parts.push(
      `Cache \`${formatCompactNumber(cacheRead)}\` read / \`${formatCompactNumber(cacheWrite)}\` write${hit}`,
    );
  }
  return parts;
}

function formatUsageRow(dimension: string, row: UsageGroupRow): string[] {
  const name = `\`${(row.label || row.key).replaceAll("`", "'")}\``;
  if (dimension === "tool") {
    const parts = [pluralize(row.calls ?? 0, "call")];
    if ((row.errors ?? 0) > 0) parts.push(pluralize(row.errors ?? 0, "error"));
    if (row.p50_ms !== undefined) parts.push(`p50 ${row.p50_ms}ms`);
    if (row.p95_ms !== undefined) parts.push(`p95 ${row.p95_ms}ms`);
    return [`- ${name} — ${parts.join(" · ")}`];
  }
  const seconds = typeof row.duration_seconds === "number" ? row.duration_seconds : 0;
  if (usageTokens(row) === 0 && (row.cost_usd ?? 0) === 0 && seconds > 0) {
    return [`- ${name} — \`${formatCallDuration(seconds)}\``];
  }
  const duration = seconds > 0 ? ` · \`${formatCallDuration(seconds)}\`` : "";
  const cost = `- ${name} — **${formatCost(row.cost_usd ?? 0)}**${duration}`;
  return usageTokens(row) > 0 ? [cost, `  ${formatUsageTokenParts(row).join(" · ")}`] : [cost];
}

function formatUsageBudget(budget: UsageBudget): string {
  const amount = (value: number) =>
    budget.unit === "usd"
      ? formatCost(value)
      : budget.unit === "seconds"
        ? formatCallDuration(value)
        : String(value);
  return `- \`${budget.key}\` — **${amount(budget.used)}** / ${amount(budget.limit)}`;
}

/** Renders the shared usage summary for `/usage` on Telegram and Unharness. */
export function formatUsageCommand(summary: UsageSummaryResponse): string {
  const totals = summary.totals ?? {};
  const range =
    summary.from === summary.to ? `${summary.to} UTC` : `${summary.from} → ${summary.to} UTC`;
  const lines = [`**Usage** — **${formatCost(totals.cost_usd ?? 0)}** · ${range}`];

  const groups = (summary.groups ?? []).filter((g) => g.rows.length > 0);
  const totalSeconds = usageDurationSeconds(totals);
  if (usageTokens(totals) > 0 || totalSeconds > 0) {
    const parts = usageTokens(totals) > 0 ? formatUsageTokenParts(totals) : [];
    if ((totals.requests ?? 0) > 0) parts.push(pluralize(totals.requests ?? 0, "request"));
    if (totalSeconds > 0) parts.push(`Audio \`${formatCallDuration(totalSeconds)}\``);
    if (parts.length > 0) lines.push("", parts.join(" · "));
  }

  if ((summary.budgets ?? []).length > 0) {
    lines.push("", "**Budgets today**", ...(summary.budgets ?? []).map(formatUsageBudget));
  }

  const activeDays = (summary.days ?? []).filter(
    (d) => (d.cost_usd ?? 0) > 0 || usageTokens(d) > 0 || usageDurationSeconds(d) > 0,
  );
  if (summary.from !== summary.to && activeDays.length > 0) {
    lines.push("", "**By day**");
    for (const day of activeDays) {
      const daySeconds = usageDurationSeconds(day);
      const duration = daySeconds > 0 ? ` · \`${formatCallDuration(daySeconds)}\`` : "";
      lines.push(`- ${day.date} — **${formatCost(day.cost_usd ?? 0)}**${duration}`);
    }
  }

  for (const group of groups) {
    const title = USAGE_GROUP_TITLES[group.dimension] ?? group.dimension;
    lines.push("", group.from ? `**${title}** (since ${group.from})` : `**${title}**`);
    for (const row of group.rows.slice(0, USAGE_TEXT_ROWS)) {
      lines.push(...formatUsageRow(group.dimension, row));
    }
    const hidden = group.rows.length - USAGE_TEXT_ROWS;
    if (hidden > 0) lines.push(`- +${hidden}${group.truncated ? "+" : ""} more`);
  }

  if (
    groups.length === 0 &&
    usageTokens(totals) === 0 &&
    (totals.cost_usd ?? 0) === 0 &&
    totalSeconds === 0 &&
    (totals.requests ?? 0) === 0
  ) {
    lines.push("", "No usage recorded in this window.");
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
      const activeModel = service.getModel(sessionId);
      return formatStatusCommand({
        provider: activeModel.provider,
        modelId: activeModel.modelId,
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
      const activeModel = service.getModel(sessionId);
      const current = service.getThinkingLevel(sessionId);
      const supported = service.getSupportedThinkingLevels(sessionId);
      if (!requested) {
        return `Root thinking: \`${current}\` (\`${activeModel.provider}/${activeModel.modelId}\`) · Deep worker: \`${service.deepThinkingLevel}\` (\`${service.deepModel.provider}/${service.deepModel.modelId}\`).\nSet with \`/think <${supported.join("|")}>\`.`;
      }
      if (!isThinkingLevel(requested)) {
        return `Invalid thinking level \`${requested}\`. Valid levels: ${supported.map((l) => `\`${l}\``).join(", ")}.`;
      }
      try {
        await service.setThinkingLevel(requested, sessionId, { changedBy: "user" });
        return `Root thinking set to \`${requested}\` for \`${activeModel.provider}/${activeModel.modelId}\`.`;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    }
    case "usage": {
      const days = parseUsageRange(args);
      return days === null ? USAGE_COMMAND_HINT : formatUsageCommand(service.getUsageSummary(days));
    }
    case "new": {
      const note = args.trim();
      await service.resetContext(note || undefined, sessionId);
      return note
        ? `Started a fresh thread with note: ${note}`
        : "Started a fresh thread. Earlier messages stay searchable via history recall and durable memory.";
    }
    case "note":
      return captureAppleNote(service.hostContext, args);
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
