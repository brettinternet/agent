import { utcDayKey } from "../telemetry/conventions.ts";
import type {
  ShadowRunKind,
  ShadowRunQueryFilter,
  ShadowRunRecord,
  ShadowRunStore,
} from "./store.ts";

export interface ShadowReportFilter {
  /** Rolling window in UTC days ending today (ignored if `fromDay`/`toDay` or `fromMs`/`toMs` are set). Default: 7. */
  readonly days?: number;
  readonly fromDay?: string;
  readonly toDay?: string;
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly kind?: ShadowRunKind;
  readonly primaryModel?: string;
  readonly candidateModel?: string;
  readonly nowMs?: number;
}

export interface ShadowToolDivergence {
  readonly primaryTools: string;
  readonly candidateTools: string;
  readonly count: number;
}

export interface ShadowTriageConfusion {
  readonly primaryAction: string;
  readonly candidateAction: string;
  readonly count: number;
}

export interface ShadowComparisonSummary {
  readonly totalRuns: number;
  readonly completedRuns: number;
  readonly budgetExceededRuns: number;
  readonly timeoutRuns: number;
  readonly errorRuns: number;
  readonly decisions: {
    readonly overallAgreementRate: number | null;
    readonly turns: {
      readonly count: number;
      readonly completed: number;
      readonly toolChoiceExactMatchRate: number | null;
      readonly toolChoiceJaccardMean: number | null;
      readonly totalReplayedReads: number;
      readonly totalReadMisses: number;
      readonly totalMutationsRecorded: number;
      readonly topDivergences: readonly ShadowToolDivergence[];
    };
    readonly triage: {
      readonly count: number;
      readonly completed: number;
      readonly actionAgreementRate: number | null;
      readonly urgencyAgreementRate: number | null;
      readonly confusion: readonly ShadowTriageConfusion[];
    };
  };
  readonly cost: {
    readonly primaryTotalUsd: number;
    readonly candidateTotalUsd: number;
    readonly deltaUsd: number;
    readonly deltaPct: number | null;
    readonly primaryMeanUsd: number | null;
    readonly candidateMeanUsd: number | null;
  };
  readonly latency: {
    readonly primaryMeanMs: number | null;
    readonly candidateMeanMs: number | null;
    readonly deltaMeanMs: number | null;
    readonly primaryP50Ms: number | null;
    readonly candidateP50Ms: number | null;
    readonly primaryP95Ms: number | null;
    readonly candidateP95Ms: number | null;
  };
}

export interface ShadowModelPairComparison extends ShadowComparisonSummary {
  readonly primaryModel: string;
  readonly candidateModel: string;
}

export interface ShadowComparisonReport {
  readonly generatedAt: string;
  readonly window: {
    readonly fromDay?: string;
    readonly toDay?: string;
    readonly fromMs?: number;
    readonly toMs?: number;
    readonly kind?: ShadowRunKind;
  };
  readonly overall: ShadowComparisonSummary;
  readonly byPair: readonly ShadowModelPairComparison[];
}

function mean(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] ?? null;
}

function formatToolsKey(tools: readonly string[]): string {
  return tools.length === 0 ? "(none)" : tools.join(", ");
}

function summarizeRuns(runs: readonly ShadowRunRecord[]): ShadowComparisonSummary {
  let completedRuns = 0;
  let budgetExceededRuns = 0;
  let timeoutRuns = 0;
  let errorRuns = 0;

  const completed: ShadowRunRecord[] = [];
  const turnRuns: ShadowRunRecord[] = [];
  const completedTurns: ShadowRunRecord[] = [];
  const triageRuns: ShadowRunRecord[] = [];
  const completedTriages: ShadowRunRecord[] = [];

  for (const run of runs) {
    if (run.kind === "turn") turnRuns.push(run);
    else triageRuns.push(run);

    switch (run.status) {
      case "completed":
        completedRuns += 1;
        completed.push(run);
        if (run.kind === "turn") completedTurns.push(run);
        else completedTriages.push(run);
        break;
      case "budget_exceeded":
        budgetExceededRuns += 1;
        break;
      case "timeout":
        timeoutRuns += 1;
        break;
      case "error":
        errorRuns += 1;
        break;
    }
  }

  const overallAgreementRate =
    completed.length > 0
      ? completed.filter((r) => r.decisionMatch).length / completed.length
      : null;

  // Turn tool-choice stats
  const exactMatches = completedTurns.filter((r) => r.toolChoiceExactMatch === true).length;
  const jaccards = completedTurns
    .map((r) => r.toolChoiceJaccard)
    .filter((v): v is number => v !== null && Number.isFinite(v));

  let totalReplayedReads = 0;
  let totalReadMisses = 0;
  let totalMutationsRecorded = 0;
  const divergenceCounts = new Map<string, ShadowToolDivergence>();

  for (const run of completedTurns) {
    totalReplayedReads += run.candidateReplayedReads;
    totalReadMisses += run.candidateReadMisses;
    totalMutationsRecorded += run.candidateMutations.length;
    if (run.toolChoiceExactMatch === false) {
      const pKey = formatToolsKey(run.primaryTools);
      const cKey = formatToolsKey(run.candidateTools);
      const mapKey = `${pKey}\u0000${cKey}`;
      const existing = divergenceCounts.get(mapKey);
      if (existing) {
        divergenceCounts.set(mapKey, { ...existing, count: existing.count + 1 });
      } else {
        divergenceCounts.set(mapKey, { primaryTools: pKey, candidateTools: cKey, count: 1 });
      }
    }
  }

  const topDivergences = [...divergenceCounts.values()]
    .sort((a, b) => b.count - a.count || a.primaryTools.localeCompare(b.primaryTools))
    .slice(0, 10);

  // Triage stats
  const triageActionMatches = completedTriages.filter((r) => r.triageActionMatch === true).length;
  const triageUrgencyMatches = completedTriages.filter((r) => r.triageUrgencyMatch === true).length;
  const confusionCounts = new Map<string, ShadowTriageConfusion>();
  for (const run of completedTriages) {
    const pAct = run.primaryTriageAction ?? "unknown";
    const cAct = run.candidateTriageAction ?? "unknown";
    const key = `${pAct}\u0000${cAct}`;
    const existing = confusionCounts.get(key);
    if (existing) {
      confusionCounts.set(key, { ...existing, count: existing.count + 1 });
    } else {
      confusionCounts.set(key, { primaryAction: pAct, candidateAction: cAct, count: 1 });
    }
  }
  const confusion = [...confusionCounts.values()].sort(
    (a, b) => b.count - a.count || a.primaryAction.localeCompare(b.primaryAction),
  );

  // Cost stats (across all runs that recorded cost, or completed runs for means)
  let primaryTotalUsd = 0;
  let candidateTotalUsd = 0;
  for (const run of runs) {
    primaryTotalUsd += run.primaryCostUsd;
    candidateTotalUsd += run.candidateCostUsd;
  }
  const deltaUsd = candidateTotalUsd - primaryTotalUsd;
  const deltaPct = primaryTotalUsd > 0 ? (deltaUsd / primaryTotalUsd) * 100 : null;

  const primaryCostsCompleted = completed.map((r) => r.primaryCostUsd);
  const candidateCostsCompleted = completed.map((r) => r.candidateCostUsd);

  // Latency stats (completed runs only so timeouts/errors don't skew p50/p95)
  const primaryLatencies = completed.map((r) => r.primaryLatencyMs);
  const candidateLatencies = completed.map((r) => r.candidateLatencyMs);
  const primaryMeanMs = mean(primaryLatencies);
  const candidateMeanMs = mean(candidateLatencies);
  const deltaMeanMs =
    primaryMeanMs !== null && candidateMeanMs !== null ? candidateMeanMs - primaryMeanMs : null;

  return {
    totalRuns: runs.length,
    completedRuns,
    budgetExceededRuns,
    timeoutRuns,
    errorRuns,
    decisions: {
      overallAgreementRate,
      turns: {
        count: turnRuns.length,
        completed: completedTurns.length,
        toolChoiceExactMatchRate:
          completedTurns.length > 0 ? exactMatches / completedTurns.length : null,
        toolChoiceJaccardMean: mean(jaccards),
        totalReplayedReads,
        totalReadMisses,
        totalMutationsRecorded,
        topDivergences,
      },
      triage: {
        count: triageRuns.length,
        completed: completedTriages.length,
        actionAgreementRate:
          completedTriages.length > 0 ? triageActionMatches / completedTriages.length : null,
        urgencyAgreementRate:
          completedTriages.length > 0 ? triageUrgencyMatches / completedTriages.length : null,
        confusion,
      },
    },
    cost: {
      primaryTotalUsd,
      candidateTotalUsd,
      deltaUsd,
      deltaPct,
      primaryMeanUsd: mean(primaryCostsCompleted),
      candidateMeanUsd: mean(candidateCostsCompleted),
    },
    latency: {
      primaryMeanMs,
      candidateMeanMs,
      deltaMeanMs,
      primaryP50Ms: percentile(primaryLatencies, 50),
      candidateP50Ms: percentile(candidateLatencies, 50),
      primaryP95Ms: percentile(primaryLatencies, 95),
      candidateP95Ms: percentile(candidateLatencies, 95),
    },
  };
}

export function resolveShadowWindowQuery(filter: ShadowReportFilter): {
  readonly query: ShadowRunQueryFilter;
  readonly window: ShadowComparisonReport["window"];
} {
  const nowMs = filter.nowMs ?? Date.now();
  let fromDay = filter.fromDay;
  let toDay = filter.toDay;

  if (filter.fromMs === undefined && filter.toMs === undefined && !fromDay && !toDay) {
    const days = filter.days ?? 7;
    toDay = utcDayKey(nowMs);
    fromDay = utcDayKey(nowMs - Math.max(0, days - 1) * 86_400_000);
  }

  return {
    query: {
      ...(filter.fromMs !== undefined ? { fromMs: filter.fromMs } : {}),
      ...(filter.toMs !== undefined ? { toMs: filter.toMs } : {}),
      ...(fromDay ? { fromDay } : {}),
      ...(toDay ? { toDay } : {}),
      ...(filter.kind ? { kind: filter.kind } : {}),
      ...(filter.primaryModel ? { primaryModel: filter.primaryModel } : {}),
      ...(filter.candidateModel ? { candidateModel: filter.candidateModel } : {}),
    },
    window: {
      ...(fromDay ? { fromDay } : {}),
      ...(toDay ? { toDay } : {}),
      ...(filter.fromMs !== undefined ? { fromMs: filter.fromMs } : {}),
      ...(filter.toMs !== undefined ? { toMs: filter.toMs } : {}),
      ...(filter.kind ? { kind: filter.kind } : {}),
    },
  };
}

export function buildShadowComparisonReport(
  store: ShadowRunStore,
  filter: ShadowReportFilter = {},
): ShadowComparisonReport {
  const nowMs = filter.nowMs ?? Date.now();
  const { query, window } = resolveShadowWindowQuery({ ...filter, nowMs });
  const runs = store.list(query);

  const overall = summarizeRuns(runs);
  const pairGroups = new Map<string, ShadowRunRecord[]>();
  for (const run of runs) {
    const key = `${run.primaryModel}\u0000${run.candidateModel}`;
    const bucket = pairGroups.get(key);
    if (bucket) bucket.push(run);
    else pairGroups.set(key, [run]);
  }

  const byPair: ShadowModelPairComparison[] = [];
  for (const [key, groupRuns] of pairGroups.entries()) {
    const [primaryModel, candidateModel] = key.split("\u0000") as [string, string];
    byPair.push({
      primaryModel,
      candidateModel,
      ...summarizeRuns(groupRuns),
    });
  }
  byPair.sort(
    (a, b) =>
      b.totalRuns - a.totalRuns ||
      a.candidateModel.localeCompare(b.candidateModel) ||
      a.primaryModel.localeCompare(b.primaryModel),
  );

  return {
    generatedAt: new Date(nowMs).toISOString(),
    window,
    overall,
    byPair,
  };
}

function fmtPct(rate: number | null): string {
  return rate === null ? "n/a" : `${(rate * 100).toFixed(1)}%`;
}

function fmtUsd(usd: number | null): string {
  if (usd === null) return "n/a";
  if (Math.abs(usd) > 0 && Math.abs(usd) < 0.01) return `$${usd.toFixed(4)}`;
  return `$${usd.toFixed(4)}`;
}

function fmtSignedUsd(usd: number): string {
  const sign = usd > 0 ? "+" : usd < 0 ? "-" : "";
  return `${sign}$${Math.abs(usd).toFixed(4)}`;
}

function fmtMs(ms: number | null): string {
  return ms === null ? "n/a" : `${Math.round(ms)}ms`;
}

function fmtSignedMs(ms: number | null): string {
  if (ms === null) return "n/a";
  const rounded = Math.round(ms);
  return `${rounded > 0 ? "+" : ""}${rounded}ms`;
}

export function renderShadowComparisonMarkdown(report: ShadowComparisonReport): string {
  const lines: string[] = [];
  const windowLabel =
    report.window.fromDay && report.window.toDay
      ? `${report.window.fromDay} .. ${report.window.toDay} (UTC)`
      : report.window.fromMs !== undefined || report.window.toMs !== undefined
        ? `${report.window.fromMs ?? "*"} .. ${report.window.toMs ?? "*"}`
        : "all recorded runs";

  lines.push("# Shadow Model Comparison Report");
  lines.push("");
  lines.push(`- **Window:** ${windowLabel}`);
  if (report.window.kind) {
    lines.push(`- **Kind:** ${report.window.kind}`);
  }
  lines.push(
    `- **Runs:** ${report.overall.totalRuns} total (${report.overall.completedRuns} completed, ${report.overall.budgetExceededRuns} budget_exceeded, ${report.overall.timeoutRuns} timeout, ${report.overall.errorRuns} error)`,
  );
  lines.push("");

  if (report.overall.totalRuns === 0) {
    lines.push("No shadow runs recorded in this window.");
    return lines.join("\n");
  }

  lines.push("## Model Pair Summary");
  lines.push("");
  lines.push(
    "| Primary | Candidate | Runs (ok/total) | Decision Match | Tool Exact / Jaccard | Triage Action | Primary USD | Candidate USD | Cost Delta | Latency p50 (P / C) | Latency p95 (P / C) |",
  );
  lines.push("| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");

  for (const pair of report.byPair) {
    const toolCol =
      pair.decisions.turns.completed > 0
        ? `${fmtPct(pair.decisions.turns.toolChoiceExactMatchRate)} / ${fmtPct(pair.decisions.turns.toolChoiceJaccardMean)}`
        : "n/a";
    const triageCol =
      pair.decisions.triage.completed > 0
        ? fmtPct(pair.decisions.triage.actionAgreementRate)
        : "n/a";
    const costDeltaCol =
      pair.cost.deltaPct !== null
        ? `${fmtSignedUsd(pair.cost.deltaUsd)} (${pair.cost.deltaPct >= 0 ? "+" : ""}${pair.cost.deltaPct.toFixed(1)}%)`
        : fmtSignedUsd(pair.cost.deltaUsd);
    lines.push(
      `| \`${pair.primaryModel}\` | \`${pair.candidateModel}\` | ${pair.completedRuns}/${pair.totalRuns} | ${fmtPct(pair.decisions.overallAgreementRate)} | ${toolCol} | ${triageCol} | ${fmtUsd(pair.cost.primaryTotalUsd)} | ${fmtUsd(pair.cost.candidateTotalUsd)} | ${costDeltaCol} | ${fmtMs(pair.latency.primaryP50Ms)} / ${fmtMs(pair.latency.candidateP50Ms)} | ${fmtMs(pair.latency.primaryP95Ms)} / ${fmtMs(pair.latency.candidateP95Ms)} |`,
    );
  }
  lines.push("");

  lines.push("## Overall Metrics");
  lines.push("");
  lines.push(`- **Decision agreement:** ${fmtPct(report.overall.decisions.overallAgreementRate)}`);
  lines.push(
    `- **Cost:** primary ${fmtUsd(report.overall.cost.primaryTotalUsd)} (mean ${fmtUsd(report.overall.cost.primaryMeanUsd)}) vs candidate ${fmtUsd(report.overall.cost.candidateTotalUsd)} (mean ${fmtUsd(report.overall.cost.candidateMeanUsd)}), delta ${fmtSignedUsd(report.overall.cost.deltaUsd)}${report.overall.cost.deltaPct !== null ? ` (${report.overall.cost.deltaPct >= 0 ? "+" : ""}${report.overall.cost.deltaPct.toFixed(1)}%)` : ""}`,
  );
  lines.push(
    `- **Latency:** mean ${fmtMs(report.overall.latency.primaryMeanMs)} vs ${fmtMs(report.overall.latency.candidateMeanMs)} (${fmtSignedMs(report.overall.latency.deltaMeanMs)}), p50 ${fmtMs(report.overall.latency.primaryP50Ms)} vs ${fmtMs(report.overall.latency.candidateP50Ms)}, p95 ${fmtMs(report.overall.latency.primaryP95Ms)} vs ${fmtMs(report.overall.latency.candidateP95Ms)}`,
  );

  if (report.overall.decisions.turns.count > 0) {
    lines.push(
      `- **Dry-run tool execution:** ${report.overall.decisions.turns.totalReplayedReads} replayed reads, ${report.overall.decisions.turns.totalReadMisses} read misses, ${report.overall.decisions.turns.totalMutationsRecorded} non-executing mutations recorded`,
    );
  }

  if (report.overall.decisions.turns.topDivergences.length > 0) {
    lines.push("");
    lines.push("## Top Tool-Choice Divergences");
    lines.push("");
    lines.push("| Primary Tools | Candidate Tools | Count |");
    lines.push("| --- | --- | ---: |");
    for (const div of report.overall.decisions.turns.topDivergences) {
      lines.push(`| \`${div.primaryTools}\` | \`${div.candidateTools}\` | ${div.count} |`);
    }
  }

  if (report.overall.decisions.triage.confusion.length > 0) {
    lines.push("");
    lines.push("## Triage Action Comparison");
    lines.push("");
    lines.push("| Primary Action | Candidate Action | Count |");
    lines.push("| --- | --- | ---: |");
    for (const row of report.overall.decisions.triage.confusion) {
      lines.push(`| \`${row.primaryAction}\` | \`${row.candidateAction}\` | ${row.count} |`);
    }
  }

  return lines.join("\n");
}
