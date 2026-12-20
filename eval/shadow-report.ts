import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  buildShadowComparisonReport,
  renderShadowComparisonMarkdown,
  type ShadowReportFilter,
} from "../src/shadow/report.ts";
import { type ShadowRunKind, ShadowRunStore } from "../src/shadow/store.ts";

const UTC_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export interface ShadowReportCliOptions {
  readonly stateDir: string;
  readonly days?: number;
  readonly fromDay?: string;
  readonly toDay?: string;
  readonly kind?: ShadowRunKind;
  readonly primaryModel?: string;
  readonly candidateModel?: string;
  readonly json?: boolean;
  readonly help?: boolean;
}

export function parseShadowReportArgs(
  argv: readonly string[],
  defaultStateDir = process.env.AGENT_STATE_DIR || ".state",
): ShadowReportCliOptions {
  let stateDir = defaultStateDir;
  let days: number | undefined;
  let fromDay: string | undefined;
  let toDay: string | undefined;
  let kind: ShadowRunKind | undefined;
  let primaryModel: string | undefined;
  let candidateModel: string | undefined;
  let json = false;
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
      case "--days": {
        const val = argv[++i];
        const parsed = Number(val);
        if (!val || !Number.isInteger(parsed) || parsed < 1 || parsed > 365) {
          throw new Error("--days requires an integer between 1 and 365");
        }
        days = parsed;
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
      case "--kind": {
        const val = argv[++i];
        if (val !== "turn" && val !== "triage") {
          throw new Error("--kind requires 'turn' or 'triage'");
        }
        kind = val;
        break;
      }
      case "--primary": {
        const val = argv[++i];
        if (!val) throw new Error("--primary requires <provider/id>");
        primaryModel = val;
        break;
      }
      case "--candidate": {
        const val = argv[++i];
        if (!val) throw new Error("--candidate requires <provider/id>");
        candidateModel = val;
        break;
      }
      case "--json":
        json = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return {
    stateDir,
    ...(days !== undefined ? { days } : {}),
    ...(fromDay ? { fromDay } : {}),
    ...(toDay ? { toDay } : {}),
    ...(kind ? { kind } : {}),
    ...(primaryModel ? { primaryModel } : {}),
    ...(candidateModel ? { candidateModel } : {}),
    ...(json ? { json } : {}),
    ...(help ? { help } : {}),
  };
}

function usage(): string {
  return [
    "Usage: task eval:shadow -- [options]",
    "",
    "Compare shadow-run candidate models against the primary model over a window.",
    "",
    "Options:",
    "  --days N                Rolling UTC-day window ending today (default: 7)",
    "  --from YYYY-MM-DD       Start UTC day (inclusive)",
    "  --to YYYY-MM-DD         End UTC day (inclusive)",
    "  --kind turn|triage      Filter to conversation turns or inbox triage runs",
    "  --primary <provider/id> Filter by primary model",
    "  --candidate <prov/id>   Filter by candidate model",
    "  --json                  Emit structured JSON instead of Markdown",
    "  --state-dir <path>      Override state directory (default: .state)",
    "  -h, --help              Show this help",
  ].join("\n");
}

export function runShadowReportCli(argv: readonly string[]): number {
  const opts = parseShadowReportArgs(argv);
  if (opts.help) {
    console.log(usage());
    return 0;
  }

  const dbPath = join(resolve(opts.stateDir), "app.sqlite");
  if (!existsSync(dbPath)) {
    console.error(`No app.sqlite found at ${dbPath}`);
    return 1;
  }

  const db = new Database(dbPath, { readonly: false });
  try {
    const store = new ShadowRunStore(db);
    const filter: ShadowReportFilter = {
      ...(opts.days !== undefined ? { days: opts.days } : {}),
      ...(opts.fromDay ? { fromDay: opts.fromDay } : {}),
      ...(opts.toDay ? { toDay: opts.toDay } : {}),
      ...(opts.kind ? { kind: opts.kind } : {}),
      ...(opts.primaryModel ? { primaryModel: opts.primaryModel } : {}),
      ...(opts.candidateModel ? { candidateModel: opts.candidateModel } : {}),
    };
    const report = buildShadowComparisonReport(store, filter);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(renderShadowComparisonMarkdown(report));
    }
    return 0;
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    process.exit(runShadowReportCli(process.argv.slice(2)));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
