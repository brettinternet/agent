import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { utcDayKey } from "../src/telemetry/conventions.ts";
import {
  exportOtlpJsonl,
  renderShadowPolicySummary,
  renderTraceTree,
} from "../src/telemetry/export.ts";
import { SqliteTelemetryContext, type TraceQueryFilter } from "../src/telemetry/sqlite-adapter.ts";

const UTC_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface TracesCliOptions {
  readonly stateDir: string;
  readonly last?: number;
  readonly runId?: string;
  readonly sessionId?: string;
  readonly day?: string;
  readonly fromDay?: string;
  readonly toDay?: string;
  readonly days?: number;
  readonly shadowSummary?: boolean;
  readonly exportFormat?: "jsonl";
  readonly help?: boolean;
}

export function parseTracesArgs(
  argv: readonly string[],
  defaultStateDir = process.env.AGENT_STATE_DIR || ".state",
): TracesCliOptions {
  let stateDir = defaultStateDir;
  let last: number | undefined;
  let runId: string | undefined;
  let sessionId: string | undefined;
  let day: string | undefined;
  let fromDay: string | undefined;
  let toDay: string | undefined;
  let days: number | undefined;
  let shadowSummary = false;
  let exportFormat: "jsonl" | undefined;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    switch (arg) {
      case "-h":
      case "--help":
        help = true;
        break;
      case "--dir":
      case "--state-dir": {
        const val = argv[++i];
        if (!val) throw new Error(`${arg} requires a directory path`);
        stateDir = val;
        break;
      }
      case "--last": {
        const val = argv[++i];
        const parsed = Number(val);
        if (!val || !Number.isInteger(parsed) || parsed < 1 || parsed > 500) {
          throw new Error("--last requires an integer between 1 and 500");
        }
        last = parsed;
        break;
      }
      case "--run": {
        const val = argv[++i];
        if (!val) throw new Error("--run requires a run ID");
        runId = val;
        break;
      }
      case "--session": {
        const val = argv[++i];
        if (!val) throw new Error("--session requires a session ID");
        sessionId = val;
        break;
      }
      case "--day": {
        const val = argv[++i];
        if (!val || !UTC_DAY_RE.test(val)) {
          throw new Error("--day requires a UTC date in YYYY-MM-DD format");
        }
        day = val;
        break;
      }
      case "--from": {
        const val = argv[++i];
        if (!val || !UTC_DAY_RE.test(val)) {
          throw new Error("--from requires a UTC date in YYYY-MM-DD format");
        }
        fromDay = val;
        break;
      }
      case "--to": {
        const val = argv[++i];
        if (!val || !UTC_DAY_RE.test(val)) {
          throw new Error("--to requires a UTC date in YYYY-MM-DD format");
        }
        toDay = val;
        break;
      }
      case "--days": {
        const val = argv[++i];
        const parsed = Number(val);
        if (!val || !Number.isInteger(parsed) || parsed < 1 || parsed > 365) {
          throw new Error("--days requires an integer between 1 and 365");
        }
        days = parsed;
        break;
      }
      case "--shadow-summary":
        shadowSummary = true;
        break;
      case "--export": {
        const val = argv[++i];
        if (val !== "jsonl") {
          throw new Error("--export currently supports only 'jsonl'");
        }
        exportFormat = "jsonl";
        break;
      }
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (day && (fromDay || toDay || days !== undefined)) {
    throw new Error("--day cannot be combined with --from, --to, or --days");
  }
  if (days !== undefined && (fromDay || toDay)) {
    throw new Error("--days cannot be combined with --from or --to");
  }
  if (fromDay && toDay && fromDay > toDay) {
    throw new Error("--from date must be on or before --to date");
  }
  if (shadowSummary && exportFormat) {
    throw new Error("--shadow-summary cannot be combined with --export");
  }

  return {
    stateDir,
    ...(last !== undefined ? { last } : {}),
    ...(runId ? { runId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(day ? { day } : {}),
    ...(fromDay ? { fromDay } : {}),
    ...(toDay ? { toDay } : {}),
    ...(days !== undefined ? { days } : {}),
    ...(shadowSummary ? { shadowSummary } : {}),
    ...(exportFormat ? { exportFormat } : {}),
    ...(help ? { help } : {}),
  };
}

export function tracesUsageText(): string {
  return [
    "Usage: task traces -- [options]",
    "",
    "Inspect SQLite trace trees, summarize policy.label.shadow spans, or export secret-free OTLP-compatible JSONL.",
    "",
    "Options:",
    "  --last <N>            Show the latest N traces (default: 10)",
    "  --run <runId>         Filter traces by run ID",
    "  --session <id>        Filter traces by session ID",
    "  --day <YYYY-MM-DD>    Filter traces by UTC day",
    "  --from <YYYY-MM-DD>   Filter traces from UTC day (inclusive)",
    "  --to <YYYY-MM-DD>     Filter traces through UTC day (inclusive)",
    "  --days <N>            Filter traces over the last N UTC days ending today",
    "  --shadow-summary      Summarize policy.label.shadow spans by rule, tool, and would-be tier",
    "  --export jsonl        Export matching traces as OTLP-compatible JSONL",
    "  --dir <path>          Override state directory (default: .state)",
    "  -h, --help            Show this help message",
  ].join("\n");
}

function resolveDateRange(
  opts: TracesCliOptions,
  nowMs: number,
): { readonly day?: string; readonly fromDay?: string; readonly toDay?: string } {
  if (opts.day) return { day: opts.day };
  if (opts.days !== undefined) {
    const toDay = utcDayKey(nowMs);
    const fromDay = utcDayKey(nowMs - (opts.days - 1) * 86_400_000);
    return { fromDay, toDay };
  }
  return {
    ...(opts.fromDay ? { fromDay: opts.fromDay } : {}),
    ...(opts.toDay ? { toDay: opts.toDay } : {}),
  };
}

export function runTracesCli(
  argv: readonly string[],
  defaultStateDir = process.env.AGENT_STATE_DIR || ".state",
  nowMs = Date.now(),
): { exitCode: number; stdout: string; stderr: string } {
  let opts: TracesCliOptions;
  try {
    opts = parseTracesArgs(argv, defaultStateDir);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 2,
      stdout: "",
      stderr: `Error: ${msg}\n\n${tracesUsageText()}\n`,
    };
  }

  if (opts.help) {
    return { exitCode: 0, stdout: `${tracesUsageText()}\n`, stderr: "" };
  }

  const range = resolveDateRange(opts, nowMs);
  const dbPath = join(resolve(opts.stateDir), "app.sqlite");
  if (!existsSync(dbPath)) {
    return {
      exitCode: 0,
      stdout:
        opts.exportFormat === "jsonl"
          ? ""
          : opts.shadowSummary
            ? `${renderShadowPolicySummary([], range)}\n`
            : "No trace spans found.\n",
      stderr: "",
    };
  }

  const db = new Database(dbPath, { readonly: true });
  try {
    const tableExists = db
      .query("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'trace_spans'")
      .get();
    if (!tableExists) {
      return {
        exitCode: 0,
        stdout:
          opts.exportFormat === "jsonl"
            ? ""
            : opts.shadowSummary
              ? `${renderShadowPolicySummary([], range)}\n`
              : "No trace spans found.\n",
        stderr: "",
      };
    }

    // Reuse SqliteTelemetryContext's read queries over the readonly connection.
    const reader = Object.create(SqliteTelemetryContext.prototype) as SqliteTelemetryContext;
    (reader as unknown as { db: Database }).db = db;

    if (opts.shadowSummary) {
      const shadowSpans = reader.querySpansByName("policy.label.shadow", {
        ...range,
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      });
      return {
        exitCode: 0,
        stdout: `${renderShadowPolicySummary(shadowSpans, range)}\n`,
        stderr: "",
      };
    }

    const filter: TraceQueryFilter = {
      ...(opts.last !== undefined ? { last: opts.last } : {}),
      ...(opts.runId ? { runId: opts.runId } : {}),
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ...range,
    };

    const spans = reader.querySpans(filter);

    if (opts.exportFormat === "jsonl") {
      return { exitCode: 0, stdout: exportOtlpJsonl(spans), stderr: "" };
    }

    return { exitCode: 0, stdout: `${renderTraceTree(spans)}\n`, stderr: "" };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  const result = runTracesCli(process.argv.slice(2));
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exit(result.exitCode);
}
