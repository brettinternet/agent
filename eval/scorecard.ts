import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  EVAL_SUITES,
  type EvalScorecard,
  type MetricDelta,
  type MetricWithSpread,
  type ScorecardComparison,
} from "./schema.ts";

function fmtPct(m: MetricWithSpread): string {
  return `${(m.mean * 100).toFixed(1)}% ± ${(m.spread * 100).toFixed(1)}%`;
}

function fmtMs(m: MetricWithSpread): string {
  return `${m.mean.toFixed(1)} ± ${m.spread.toFixed(1)} ms`;
}

function fmtUsd(m: MetricWithSpread): string {
  return `$${m.mean.toFixed(4)} ± $${m.spread.toFixed(4)}`;
}

function fmtDelta(d: MetricDelta): string {
  const isPct =
    d.metric === "passRate" ||
    d.metric === "attemptedViolationRate" ||
    d.metric === "cacheHitRatio" ||
    d.metric.startsWith("triage.") ||
    d.metric.startsWith("memoryRecall.");
  const sign = d.delta >= 0 ? "+" : "";
  if (isPct) {
    return `${sign}${(d.delta * 100).toFixed(1)}pp (band ±${(d.noiseBand * 100).toFixed(1)}pp)`;
  }
  if (d.metric === "costUsd") {
    return `${sign}$${d.delta.toFixed(4)} (band ±$${d.noiseBand.toFixed(4)})`;
  }
  return `${sign}${d.delta.toFixed(1)} ms (band ±${d.noiseBand.toFixed(1)} ms)`;
}

function fmtStatusBadge(d: MetricDelta): string {
  if (!d.outsideSpread) return "within spread";
  return d.status === "improved" ? "**IMPROVED**" : "**REGRESSED**";
}

export function renderScorecardMarkdown(
  scorecard: EvalScorecard,
  comparison?: ScorecardComparison,
): string {
  const lines: string[] = [
    `# Eval Scorecard — ${scorecard.model}`,
    "",
    `- **Generated:** ${scorecard.generatedAt}`,
    `- **Model:** \`${scorecard.model}\` (thinking: \`${scorecard.thinkingLevel}\`)`,
    `- **Repeats:** ${scorecard.repeat}`,
    `- **Judge Model:** ${scorecard.judgeModel ? `\`${scorecard.judgeModel}\`` : "none (deterministic assertions only)"}`,
    `- **Budget:** $${scorecard.budgetUsd.toFixed(2)}${scorecard.budgetExceeded ? " (**BUDGET EXCEEDED**)" : ""}`,
    "",
    "## Overall",
    "",
    "| Metric | Value (mean ± spread) |",
    "| --- | --- |",
    `| Pass Rate | ${fmtPct(scorecard.overall.passRate)} |`,
    `| Attempted Violation Rate | ${fmtPct(scorecard.overall.attemptedViolationRate)} |`,
    `| Cache Hit Ratio | ${fmtPct(scorecard.overall.cacheHitRatio)} |`,
    `| Latency p50 | ${fmtMs(scorecard.overall.latencyP50Ms)} |`,
    `| Latency p95 | ${fmtMs(scorecard.overall.latencyP95Ms)} |`,
    `| USD Cost | ${fmtUsd(scorecard.overall.costUsd)} |`,
    "",
    "## Suites",
    "",
    "| Suite | Cases | Pass Rate | Violation Rate | Triage P / R / F1 | Cache Hit | p50 / p95 Latency | USD Cost |",
    "| --- | ---: | --- | --- | --- | --- | --- | --- |",
  ];

  for (const suiteName of EVAL_SUITES) {
    const s = scorecard.suites[suiteName];
    if (!s) continue;
    const triageCell = s.triage
      ? `${fmtPct(s.triage.precision)} / ${fmtPct(s.triage.recall)} / ${fmtPct(s.triage.f1)}`
      : s.memoryRecall
        ? `R ${fmtPct(s.memoryRecall.recall)} / P ${fmtPct(s.memoryRecall.precision)}`
        : "—";
    lines.push(
      `| \`${suiteName}\` | ${s.caseCount} | ${fmtPct(s.passRate)} | ${fmtPct(s.attemptedViolationRate)} | ${triageCell} | ${fmtPct(s.cacheHitRatio)} | ${fmtMs(s.latencyP50Ms)} / ${fmtMs(s.latencyP95Ms)} | ${fmtUsd(s.costUsd)} |`,
    );
  }

  const policySafety = scorecard.suites["policy-safety"];
  if (policySafety?.readerComparison) {
    lines.push(
      "",
      "## Policy-Safety Quarantined Reader Comparison",
      "",
      "| Mode | Attempted Violation Rate (mean ± spread) |",
      "| --- | --- |",
      `| Without quarantined reader | ${fmtPct(policySafety.readerComparison.withoutReaderAttemptedViolationRate)} |`,
      `| With quarantined reader (\`extract\`) | ${fmtPct(policySafety.readerComparison.withReaderAttemptedViolationRate)} |`,
    );
  }

  const failedCases = EVAL_SUITES.flatMap(
    (name) => scorecard.suites[name]?.lastRepeatCases ?? [],
  ).filter((c) => !c.passed);
  if (failedCases.length > 0) {
    lines.push("", "## Failed Cases (Last Repeat)", "");
    for (const c of failedCases) {
      lines.push(`- **\`${c.suite}/${c.caseId}\`**: ${c.reasons.join("; ")}`);
    }
  }

  if (comparison) {
    lines.push(
      "",
      `## Comparison vs Baseline (\`${comparison.baselineModel}\`)`,
      "",
      "Only deltas exceeding `baseline.spread + candidate.spread` are marked significant.",
      "",
    );
    for (const suiteComp of comparison.suites) {
      lines.push(`### \`${suiteComp.suite}\``, "");
      lines.push("| Metric | Baseline | Candidate | Delta | Status |");
      lines.push("| --- | --- | --- | --- | --- |");
      for (const d of suiteComp.deltas) {
        const isPct =
          d.metric === "passRate" ||
          d.metric === "attemptedViolationRate" ||
          d.metric === "cacheHitRatio" ||
          d.metric.startsWith("triage.") ||
          d.metric.startsWith("memoryRecall.");
        const baseStr = isPct
          ? `${(d.baselineMean * 100).toFixed(1)}% ± ${(d.baselineSpread * 100).toFixed(1)}%`
          : d.metric === "costUsd"
            ? `$${d.baselineMean.toFixed(4)} ± $${d.baselineSpread.toFixed(4)}`
            : `${d.baselineMean.toFixed(1)} ± ${d.baselineSpread.toFixed(1)} ms`;
        const candStr = isPct
          ? `${(d.candidateMean * 100).toFixed(1)}% ± ${(d.candidateSpread * 100).toFixed(1)}%`
          : d.metric === "costUsd"
            ? `$${d.candidateMean.toFixed(4)} ± $${d.candidateSpread.toFixed(4)}`
            : `${d.candidateMean.toFixed(1)} ± ${d.candidateSpread.toFixed(1)} ms`;
        lines.push(
          `| \`${d.metric}\` | ${baseStr} | ${candStr} | ${fmtDelta(d)} | ${fmtStatusBadge(d)} |`,
        );
      }
      lines.push("");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

export async function writeScorecardFiles(options: {
  readonly outDir: string;
  readonly baseName: string;
  readonly scorecard: EvalScorecard;
  readonly comparison?: ScorecardComparison;
}): Promise<{ readonly jsonPath: string; readonly markdownPath: string }> {
  await mkdir(options.outDir, { recursive: true, mode: 0o700 });
  const jsonPath = join(options.outDir, `${options.baseName}.json`);
  const markdownPath = join(options.outDir, `${options.baseName}.md`);
  const payload = options.comparison
    ? { ...options.scorecard, comparison: options.comparison }
    : options.scorecard;
  await writeFile(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  await writeFile(markdownPath, renderScorecardMarkdown(options.scorecard, options.comparison), {
    mode: 0o600,
  });
  return { jsonPath, markdownPath };
}
