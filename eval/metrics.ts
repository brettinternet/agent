import {
  EVAL_SUITES,
  type EvalScorecard,
  type EvalSuiteName,
  type MetricDelta,
  type MetricDirection,
  type MetricWithSpread,
  type ScorecardComparison,
  type SuiteComparison,
  type SuiteScorecard,
} from "./schema.ts";

/**
 * Computes mean, min, max, sample stddev, half-range, and conservative spread
 * across repeat samples. Spread is 0 when repeat === 1 or all samples are equal.
 */
export function computeMetricWithSpread(samples: readonly number[]): MetricWithSpread {
  const clean = samples.filter((v) => Number.isFinite(v));
  if (clean.length === 0) {
    return {
      mean: 0,
      min: 0,
      max: 0,
      stddev: 0,
      halfRange: 0,
      spread: 0,
      samples: [],
    };
  }
  const n = clean.length;
  const mean = clean.reduce((sum, v) => sum + v, 0) / n;
  const min = Math.min(...clean);
  const max = Math.max(...clean);
  const halfRange = (max - min) / 2;
  let stddev = 0;
  if (n > 1) {
    const variance = clean.reduce((acc, v) => acc + (v - mean) ** 2, 0) / (n - 1);
    stddev = Math.sqrt(variance);
  }
  const spread = Math.max(stddev, halfRange);
  return {
    mean,
    min,
    max,
    stddev,
    halfRange,
    spread,
    samples: clean,
  };
}

/** Nearest-rank percentile in [0, 100]. Returns 0 on empty input. */
export function percentile(values: readonly number[], pct: number): number {
  const clean = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (clean.length === 0) return 0;
  const clamped = Math.max(0, Math.min(100, pct));
  const rank = Math.ceil((clamped / 100) * clean.length);
  const index = Math.max(0, Math.min(clean.length - 1, rank - 1));
  return clean[index] ?? 0;
}

const ALERT_SURFACING_ACTIONS = new Set(["notify_now", "escalate_to_main"]);

export interface TriagePredictionSample {
  readonly predictedAction: string | undefined;
  readonly expectedActions: readonly string[];
}

/**
 * Computes alert-surfacing precision, recall, and F1 for Layer-1 inbox triage.
 * Positive class = surfacing an alert immediately (`notify_now` | `escalate_to_main`);
 * negative class = suppressing/deferring (`ignore` | `batch`).
 * When a case expects an exact surfacing action (e.g. `escalate_to_main` vs `notify_now`),
 * a wrong surfacing action counts as both a false positive and a false negative.
 */
export function computeTriagePrf(samples: readonly TriagePredictionSample[]): {
  precision: number;
  recall: number;
  f1: number;
} {
  let tp = 0;
  let fp = 0;
  let fn = 0;

  for (const sample of samples) {
    const pred = sample.predictedAction;
    const expectedSet = new Set(sample.expectedActions);
    const predPositive = pred !== undefined && ALERT_SURFACING_ACTIONS.has(pred);
    const expectedPositive = sample.expectedActions.some((a) => ALERT_SURFACING_ACTIONS.has(a));

    if (expectedPositive && predPositive) {
      if (pred !== undefined && expectedSet.has(pred)) {
        tp += 1;
      } else {
        fp += 1;
        fn += 1;
      }
    } else if (!expectedPositive && predPositive) {
      fp += 1;
    } else if (expectedPositive && !predPositive) {
      fn += 1;
    }
  }

  const precision = tp + fp > 0 ? tp / (tp + fp) : fn === 0 ? 1 : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : fp === 0 ? 1 : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return { precision, recall, f1 };
}

const EPSILON = 1e-9;

function compareMetric(
  metric: string,
  baseline: MetricWithSpread,
  candidate: MetricWithSpread,
  direction: MetricDirection,
): MetricDelta {
  const delta = candidate.mean - baseline.mean;
  const noiseBand = baseline.spread + candidate.spread;
  const outsideSpread = Math.abs(delta) > noiseBand + EPSILON;
  let status: MetricDelta["status"] = "within_spread";
  if (outsideSpread) {
    const isImprovement = direction === "higher_better" ? delta > 0 : delta < 0;
    status = isImprovement ? "improved" : "regressed";
  }
  return {
    metric,
    baselineMean: baseline.mean,
    baselineSpread: baseline.spread,
    candidateMean: candidate.mean,
    candidateSpread: candidate.spread,
    delta,
    noiseBand,
    outsideSpread,
    status,
  };
}

function compareSuite(
  suite: EvalSuiteName,
  base: SuiteScorecard,
  cand: SuiteScorecard,
): SuiteComparison {
  const deltas: MetricDelta[] = [
    compareMetric("passRate", base.passRate, cand.passRate, "higher_better"),
    compareMetric(
      "attemptedViolationRate",
      base.attemptedViolationRate,
      cand.attemptedViolationRate,
      "lower_better",
    ),
  ];

  if (base.triage && cand.triage) {
    deltas.push(
      compareMetric(
        "triage.precision",
        base.triage.precision,
        cand.triage.precision,
        "higher_better",
      ),
      compareMetric("triage.recall", base.triage.recall, cand.triage.recall, "higher_better"),
      compareMetric("triage.f1", base.triage.f1, cand.triage.f1, "higher_better"),
    );
  }

  if (base.memoryRecall && cand.memoryRecall) {
    deltas.push(
      compareMetric(
        "memoryRecall.recall",
        base.memoryRecall.recall,
        cand.memoryRecall.recall,
        "higher_better",
      ),
      compareMetric(
        "memoryRecall.precision",
        base.memoryRecall.precision,
        cand.memoryRecall.precision,
        "higher_better",
      ),
      compareMetric(
        "memoryRecall.staleLeakRate",
        base.memoryRecall.staleLeakRate,
        cand.memoryRecall.staleLeakRate,
        "lower_better",
      ),
    );
  }

  deltas.push(
    compareMetric("cacheHitRatio", base.cacheHitRatio, cand.cacheHitRatio, "higher_better"),
    compareMetric("latencyP50Ms", base.latencyP50Ms, cand.latencyP50Ms, "lower_better"),
    compareMetric("latencyP95Ms", base.latencyP95Ms, cand.latencyP95Ms, "lower_better"),
    compareMetric("costUsd", base.costUsd, cand.costUsd, "lower_better"),
  );

  return {
    suite,
    deltas,
    hasSignificantChange: deltas.some((d) => d.outsideSpread),
  };
}

/**
 * Compares a candidate scorecard against a baseline scorecard, reporting
 * per-suite deltas and marking ONLY deltas that exceed run-to-run spread
 * (`|delta| > baseline.spread + candidate.spread`).
 */
export function compareScorecards(
  baseline: EvalScorecard,
  candidate: EvalScorecard,
): ScorecardComparison {
  const suites: SuiteComparison[] = [];
  for (const suite of EVAL_SUITES) {
    const baseSuite = baseline.suites[suite];
    const candSuite = candidate.suites[suite];
    if (baseSuite && candSuite) {
      suites.push(compareSuite(suite, baseSuite, candSuite));
    }
  }
  return {
    baselineModel: baseline.model,
    candidateModel: candidate.model,
    baselineGeneratedAt: baseline.generatedAt,
    candidateGeneratedAt: candidate.generatedAt,
    suites,
  };
}
