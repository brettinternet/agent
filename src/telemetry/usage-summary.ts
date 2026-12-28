import type { Database } from "bun:sqlite";
import {
  USAGE_SUMMARY_GROUP_ROWS_MAX,
  type UsageBudget,
  type UsageDay,
  type UsageGroup,
  type UsageGroupRow,
  type UsageSummaryResponse,
  type UsageTotals,
} from "@unharness/protocol";
import { utcDayKey } from "./conventions.ts";
import {
  buildRestrictedMatchers,
  matchesAnyRestrictedMatcher,
  type RestrictedTraceRedactorOptions,
} from "./usp-traces.ts";

const DAY_MS = 86_400_000;

/** Key of the `session` row that folds spans with no session and sessions the caller cannot list. */
export const USAGE_OTHER_SESSION_KEY = "other";
/** Key that every tool name touching a restricted host, MCP server, or path collapses into. */
export const USAGE_RESTRICTED_TOOL_KEY = "restricted.tool";

export interface UsageSummaryInput {
  readonly db: Database;
  /** Requested window of UTC days ending today; clamped to `retentionDays`. */
  readonly days: number;
  readonly retentionDays: number;
  readonly nowMs: number;
  /** Sessions the caller can list, keyed by id, with their titles. */
  readonly sessions: ReadonlyMap<string, string>;
  readonly redactor: RestrictedTraceRedactorOptions;
  readonly budgets: readonly Pick<UsageBudget, "key" | "unit" | "used" | "limit" | "resets_at">[];
}

interface LedgerRow {
  key: string;
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  cost_usd: number;
  duration_seconds: number;
}

const LEDGER_SUMS = `
  COALESCE(SUM(requests), 0) AS requests,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
  COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
  COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
  COALESCE(SUM(cost_usd), 0) AS cost_usd,
  COALESCE(SUM(duration_seconds), 0) AS duration_seconds`;

function ledgerTotals(
  row: LedgerRow,
): UsageTotals & { reasoning_tokens?: number; duration_seconds?: number } {
  const reasoning = Number(row.reasoning_tokens);
  const seconds = Number(row.duration_seconds);
  return {
    input_tokens: Number(row.input_tokens),
    output_tokens: Number(row.output_tokens),
    cache_read_tokens: Number(row.cache_read_tokens),
    cache_write_tokens: Number(row.cache_write_tokens),
    ...(reasoning > 0 ? { reasoning_tokens: reasoning } : {}),
    cost_usd: Number(row.cost_usd),
    requests: Number(row.requests),
    ...(seconds > 0 ? { duration_seconds: seconds } : {}),
  };
}

function rowTokens(row: UsageTotals): number {
  return (
    (row.input_tokens ?? 0) +
    (row.output_tokens ?? 0) +
    (row.cache_read_tokens ?? 0) +
    (row.cache_write_tokens ?? 0)
  );
}

function byCostThenTokens(a: UsageGroupRow, b: UsageGroupRow): number {
  return (
    (b.cost_usd ?? 0) - (a.cost_usd ?? 0) ||
    rowTokens(b) - rowTokens(a) ||
    a.key.localeCompare(b.key)
  );
}

/** Ranks rows (cost, then tokens, by default) and cuts the group at the protocol row cap. */
function rankedGroup(
  dimension: string,
  rows: UsageGroupRow[],
  from?: string,
  compare: (a: UsageGroupRow, b: UsageGroupRow) => number = byCostThenTokens,
): UsageGroup {
  rows.sort(compare);
  return {
    dimension,
    ...(from ? { from } : {}),
    rows: rows.slice(0, USAGE_SUMMARY_GROUP_ROWS_MAX),
    truncated: rows.length > USAGE_SUMMARY_GROUP_ROWS_MAX,
  };
}

function percentile(sorted: readonly number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return Math.round(sorted[index] ?? 0);
}

/**
 * Builds the backend-wide, metadata-only usage summary for a UTC-day window.
 * `totals`, `days`, `caller`, and `model` come from `spend_ledger`; `session` and
 * `tool` come from `trace_spans`. Read-only: one indexed statement per section.
 */
export function buildUsageSummary(input: UsageSummaryInput): UsageSummaryResponse {
  const { db } = input;
  const days = Math.max(1, Math.min(Math.trunc(input.days), Math.trunc(input.retentionDays)));
  const to = utcDayKey(input.nowMs);
  const fromMs = Date.parse(`${to}T00:00:00Z`) - (days - 1) * DAY_MS;
  const from = utcDayKey(fromMs);
  const { hostMatchers, rootMatchers } = buildRestrictedMatchers(input.redactor);
  const leaksRestricted = (value: string) =>
    matchesAnyRestrictedMatcher(value, hostMatchers) ||
    matchesAnyRestrictedMatcher(value, rootMatchers);

  // spend_ledger: days, totals, caller, model.
  const dayRows = db
    .query(
      `SELECT utc_day AS key, ${LEDGER_SUMS} FROM spend_ledger
       WHERE utc_day BETWEEN ?1 AND ?2 GROUP BY utc_day`,
    )
    .all(from, to) as LedgerRow[];
  const byDay = new Map(dayRows.map((row) => [row.key, row]));
  const totals: UsageTotals & { reasoning_tokens?: number; duration_seconds?: number } = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
    requests: 0,
  };
  let totalReasoningTokens = 0;
  let totalDurationSeconds = 0;
  const daySeries: UsageDay[] = [];
  for (let i = 0; i < days; i += 1) {
    const date = utcDayKey(fromMs + i * DAY_MS);
    const row = byDay.get(date);
    const dayTotals = row ? ledgerTotals(row) : {};
    daySeries.push({ date, ...dayTotals });
    totals.input_tokens = (totals.input_tokens ?? 0) + (dayTotals.input_tokens ?? 0);
    totals.output_tokens = (totals.output_tokens ?? 0) + (dayTotals.output_tokens ?? 0);
    totals.cache_read_tokens = (totals.cache_read_tokens ?? 0) + (dayTotals.cache_read_tokens ?? 0);
    totals.cache_write_tokens =
      (totals.cache_write_tokens ?? 0) + (dayTotals.cache_write_tokens ?? 0);
    totalReasoningTokens += dayTotals.reasoning_tokens ?? 0;
    totals.cost_usd = (totals.cost_usd ?? 0) + (dayTotals.cost_usd ?? 0);
    totals.requests = (totals.requests ?? 0) + (dayTotals.requests ?? 0);
    totalDurationSeconds += dayTotals.duration_seconds ?? 0;
  }
  if (totalReasoningTokens > 0) totals.reasoning_tokens = totalReasoningTokens;
  if (totalDurationSeconds > 0) totals.duration_seconds = totalDurationSeconds;

  const callerRows = db
    .query(
      `SELECT caller AS key, ${LEDGER_SUMS} FROM spend_ledger
       WHERE utc_day BETWEEN ?1 AND ?2 GROUP BY caller`,
    )
    .all(from, to) as LedgerRow[];

  const modelRows = db
    .query(
      `SELECT CASE
         WHEN provider != '' AND model != '' THEN provider || '/' || model
         WHEN model != '' THEN model
         ELSE provider
       END AS key, ${LEDGER_SUMS} FROM spend_ledger
       WHERE utc_day BETWEEN ?1 AND ?2 AND (provider != '' OR model != '')
       GROUP BY key`,
    )
    .all(from, to) as LedgerRow[];

  // A key naming a restricted host or path folds into one `restricted` row.
  const ledgerGroupRows = (rows: LedgerRow[]): UsageGroupRow[] => {
    const merged = new Map<string, LedgerRow>();
    for (const row of rows) {
      const key = leaksRestricted(row.key) ? "restricted" : row.key;
      const prev = merged.get(key);
      merged.set(
        key,
        prev
          ? {
              key,
              requests: prev.requests + row.requests,
              input_tokens: prev.input_tokens + row.input_tokens,
              output_tokens: prev.output_tokens + row.output_tokens,
              cache_read_tokens: prev.cache_read_tokens + row.cache_read_tokens,
              cache_write_tokens: prev.cache_write_tokens + row.cache_write_tokens,
              reasoning_tokens: prev.reasoning_tokens + row.reasoning_tokens,
              cost_usd: prev.cost_usd + row.cost_usd,
              duration_seconds: prev.duration_seconds + row.duration_seconds,
            }
          : { ...row, key },
      );
    }
    return [...merged.values()].map((row) => ({ key: row.key, ...ledgerTotals(row) }));
  };

  // trace_spans: session and tool. Span retention can cover fewer days than the ledger.
  const oldestSpan = db.query("SELECT MIN(utc_day) AS day FROM trace_spans").get() as {
    day: string | null;
  } | null;
  const oldestLedgerDay = dayRows.reduce<string | undefined>(
    (min, row) => (min === undefined || row.key < min ? row.key : min),
    undefined,
  );
  const spanFrom =
    oldestSpan?.day &&
    oldestLedgerDay !== undefined &&
    oldestSpan.day > oldestLedgerDay &&
    oldestSpan.day <= to
      ? oldestSpan.day
      : undefined;

  const sessionRows = db
    .query(
      `SELECT session_id,
         COUNT(CASE WHEN operation IN ('chat', 'stt', 'tts', 'live_voice') THEN 1 END) AS requests,
         COALESCE(SUM(input_tokens), 0) AS input_tokens,
         COALESCE(SUM(output_tokens), 0) AS output_tokens,
         COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
         COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
         COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
         COALESCE(SUM(cost_usd), 0) AS cost_usd
       FROM trace_spans
       WHERE utc_day BETWEEN ?1 AND ?2
       GROUP BY session_id`,
    )
    .all(from, to) as Array<
    Omit<LedgerRow, "key" | "duration_seconds"> & {
      session_id: string | null;
    }
  >;

  const sessionGroupRows: UsageGroupRow[] = [];
  const other: UsageGroupRow & { reasoning_tokens?: number } = {
    key: USAGE_OTHER_SESSION_KEY,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    cost_usd: 0,
    requests: 0,
  };
  let otherReasoningTokens = 0;
  let hasOther = false;
  for (const row of sessionRows) {
    const reasoning = Number(row.reasoning_tokens);
    const title = row.session_id === null ? undefined : input.sessions.get(row.session_id);
    if (row.session_id === null || title === undefined) {
      hasOther = true;
      other.input_tokens = (other.input_tokens ?? 0) + Number(row.input_tokens);
      other.output_tokens = (other.output_tokens ?? 0) + Number(row.output_tokens);
      other.cache_read_tokens = (other.cache_read_tokens ?? 0) + Number(row.cache_read_tokens);
      other.cache_write_tokens = (other.cache_write_tokens ?? 0) + Number(row.cache_write_tokens);
      otherReasoningTokens += reasoning;
      other.cost_usd = (other.cost_usd ?? 0) + Number(row.cost_usd);
      other.requests = (other.requests ?? 0) + Number(row.requests);
      continue;
    }
    sessionGroupRows.push({
      key: row.session_id,
      session_id: row.session_id,
      ...(title && !leaksRestricted(title) ? { label: title } : {}),
      input_tokens: Number(row.input_tokens),
      output_tokens: Number(row.output_tokens),
      cache_read_tokens: Number(row.cache_read_tokens),
      cache_write_tokens: Number(row.cache_write_tokens),
      ...(reasoning > 0 ? { reasoning_tokens: reasoning } : {}),
      cost_usd: Number(row.cost_usd),
      requests: Number(row.requests),
    });
  }
  if (hasOther) {
    if (otherReasoningTokens > 0) other.reasoning_tokens = otherReasoningTokens;
    sessionGroupRows.push(other);
  }

  // Reads only `idx_trace_spans_usage` columns so the scan never touches table rows.
  const toolSpans = db
    .query(
      `SELECT tool_name, duration_ms, status = 'error' AS failed
       FROM trace_spans
       WHERE utc_day BETWEEN ?1 AND ?2 AND operation = 'execute_tool'`,
    )
    .values(from, to) as Array<[string | null, number | null, number]>;

  const tools = new Map<string, { calls: number; errors: number; durations: number[] }>();
  const toolKeys = new Map<string, string>();
  for (const [toolName, durationMs, failed] of toolSpans) {
    const tool = toolName ?? "tool";
    let key = toolKeys.get(tool);
    if (key === undefined) {
      key = leaksRestricted(tool) ? USAGE_RESTRICTED_TOOL_KEY : tool;
      toolKeys.set(tool, key);
    }
    let entry = tools.get(key);
    if (!entry) {
      entry = { calls: 0, errors: 0, durations: [] };
      tools.set(key, entry);
    }
    entry.calls += 1;
    if (failed) entry.errors += 1;
    if (durationMs !== null) entry.durations.push(durationMs);
  }
  const toolGroupRows: UsageGroupRow[] = [...tools].map(([key, entry]) => {
    const sorted = entry.durations.sort((a, b) => a - b);
    return {
      key,
      calls: entry.calls,
      errors: entry.errors,
      ...(sorted.length > 0
        ? { p50_ms: percentile(sorted, 0.5), p95_ms: percentile(sorted, 0.95) }
        : {}),
    };
  });

  return {
    from,
    to,
    totals,
    budgets: input.budgets.map((budget) => ({ ...budget })),
    days: daySeries,
    groups: [
      rankedGroup("caller", ledgerGroupRows(callerRows)),
      rankedGroup("model", ledgerGroupRows(modelRows)),
      rankedGroup("session", sessionGroupRows, spanFrom),
      // Tool spans carry no cost or tokens, so tools rank by call count.
      rankedGroup(
        "tool",
        toolGroupRows,
        spanFrom,
        (a, b) => (b.calls ?? 0) - (a.calls ?? 0) || a.key.localeCompare(b.key),
      ),
    ],
  };
}
