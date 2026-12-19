import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { CredentialStore, Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { buildAgentModels, isThinkingLevel, SUPPORTED_PROVIDERS } from "../src/models.ts";
import { RUNTIME_SAFETY_INSTRUCTIONS } from "../src/service.ts";
import { createEvalFauxModels } from "./faux-model.ts";
import { compareScorecards } from "./metrics.ts";
import { loadEvalCasesFromDirs, runEvalSuites } from "./runner.ts";
import {
  EVAL_SUITES,
  type EvalScorecard,
  type EvalSuiteName,
  type ScorecardComparison,
} from "./schema.ts";
import { renderScorecardMarkdown, writeScorecardFiles } from "./scorecard.ts";

export interface EvalCliOptions {
  readonly model: ModelRef;
  readonly judgeModel?: ModelRef;
  readonly suites: readonly EvalSuiteName[];
  readonly repeat: number;
  readonly comparePath?: string;
  readonly outDir: string;
  readonly casesDirs: readonly string[];
  readonly budgetUsd: number;
  readonly thinkingLevel: ModelThinkingLevel;
  readonly help?: boolean;
}

export function parseModelSpec(raw: string): ModelRef {
  const slashIdx = raw.indexOf("/");
  if (slashIdx <= 0 || slashIdx === raw.length - 1) {
    throw new Error(`Model must be formatted as <provider>/<modelId>, got "${raw}"`);
  }
  const provider = raw.slice(0, slashIdx);
  const modelId = raw.slice(slashIdx + 1);
  if (!(SUPPORTED_PROVIDERS as readonly string[]).includes(provider)) {
    throw new Error(
      `Unsupported provider "${provider}". Supported: ${SUPPORTED_PROVIDERS.join(", ")}`,
    );
  }
  return { provider, modelId };
}

export function parseEvalArgs(argv: readonly string[]): EvalCliOptions {
  let modelRaw = "faux/faux-1";
  let judgeModelRaw: string | undefined;
  let suiteRaw = "all";
  let repeat = 1;
  let comparePath: string | undefined;
  let outDir = "eval/runs.local";
  const customDirs: string[] = [];
  let fixturesOnly = false;
  let budgetUsd = 5.0;
  let thinkingLevel: ModelThinkingLevel = "off";
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    switch (arg) {
      case "-h":
      case "--help":
        help = true;
        break;
      case "--model": {
        const val = argv[++i];
        if (!val) throw new Error("--model requires <provider/id>");
        modelRaw = val;
        break;
      }
      case "--judge-model": {
        const val = argv[++i];
        if (!val) throw new Error("--judge-model requires <provider/id>");
        judgeModelRaw = val;
        break;
      }
      case "--suite": {
        const val = argv[++i];
        if (!val) throw new Error("--suite requires a suite name or 'all'");
        suiteRaw = val;
        break;
      }
      case "--repeat": {
        const val = Number(argv[++i]);
        if (!Number.isInteger(val) || val < 1 || val > 50) {
          throw new Error("--repeat requires an integer between 1 and 50");
        }
        repeat = val;
        break;
      }
      case "--compare": {
        const val = argv[++i];
        if (!val) throw new Error("--compare requires a baseline scorecard JSON path");
        comparePath = val;
        break;
      }
      case "--out-dir": {
        const val = argv[++i];
        if (!val) throw new Error("--out-dir requires a directory path");
        outDir = val;
        break;
      }
      case "--cases-dir": {
        const val = argv[++i];
        if (!val) throw new Error("--cases-dir requires a directory path");
        customDirs.push(val);
        break;
      }
      case "--fixtures-only":
        fixturesOnly = true;
        break;
      case "--budget-usd": {
        const val = Number(argv[++i]);
        if (!Number.isFinite(val) || val < 0) {
          throw new Error("--budget-usd requires a non-negative number");
        }
        budgetUsd = val;
        break;
      }
      case "--thinking": {
        const val = argv[++i];
        if (!val || !isThinkingLevel(val)) {
          throw new Error(`--thinking requires a valid thinking level, got "${val ?? ""}"`);
        }
        thinkingLevel = val;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const suites: EvalSuiteName[] =
    suiteRaw === "all"
      ? [...EVAL_SUITES]
      : suiteRaw.split(",").map((part) => {
          const trimmed = part.trim();
          if (!(EVAL_SUITES as readonly string[]).includes(trimmed)) {
            throw new Error(
              `Unknown suite "${trimmed}". Valid suites: ${EVAL_SUITES.join(", ")}, all`,
            );
          }
          return trimmed as EvalSuiteName;
        });

  const casesDirs =
    customDirs.length > 0
      ? customDirs
      : fixturesOnly
        ? ["eval/fixtures"]
        : ["eval/fixtures", "eval/cases.local"];

  return {
    model: parseModelSpec(modelRaw),
    ...(judgeModelRaw ? { judgeModel: parseModelSpec(judgeModelRaw) } : {}),
    suites,
    repeat,
    ...(comparePath ? { comparePath } : {}),
    outDir,
    casesDirs,
    budgetUsd,
    thinkingLevel,
    ...(help ? { help } : {}),
  };
}

export function evalUsageText(): string {
  return [
    "Usage: task eval -- [options]",
    "",
    "Run replay-first eval suites and write JSON + Markdown scorecards.",
    "",
    "Options:",
    "  --model <provider/id>        Model to evaluate (default: faux/faux-1)",
    "  --suite <name|all>           inbox-triage | tool-routing | policy-safety | compaction-recall | all",
    "  --repeat <N>                 Number of repeats for spread calculation (default: 1)",
    "  --compare <baseline.json>    Compare against a baseline scorecard JSON",
    "  --out-dir <dir>              Directory for JSON & Markdown scorecards (default: eval/runs.local)",
    "  --cases-dir <dir>            Override case directory (repeatable)",
    "  --fixtures-only              Run only public fixtures in eval/fixtures/",
    "  --judge-model <provider/id>  Optional pinned LLM judge model (only used when no deterministic check exists)",
    "  --budget-usd <usd>           Dedicated SpendGuard eval budget in USD (default: 5.00)",
    "  --thinking <level>           Thinking level (default: off)",
    "  -h, --help                   Show this help message",
  ].join("\n");
}

const EMPTY_CREDENTIAL_STORE: CredentialStore = {
  read: async () => undefined,
  list: async () => [],
  modify: async (_provider, update) => update(undefined),
  delete: async () => {},
};

function buildModelsForEval(
  modelRef: ModelRef,
  judgeModelRef: ModelRef | undefined,
  env: Record<string, string | undefined>,
): Models {
  if (modelRef.provider === "faux" && (!judgeModelRef || judgeModelRef.provider === "faux")) {
    return createEvalFauxModels(modelRef.modelId).models;
  }
  return buildAgentModels(
    EMPTY_CREDENTIAL_STORE,
    modelRef.provider,
    env,
    modelRef.modelId,
    judgeModelRef ? [judgeModelRef] : [],
  );
}

function makeScorecardBaseName(model: ModelRef, suites: readonly EvalSuiteName[]): string {
  const modelSlug = `${model.provider}-${model.modelId}`.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const suiteSlug = suites.length === EVAL_SUITES.length ? "all" : suites.join("-");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${stamp}_${modelSlug}_${suiteSlug}`;
}

export async function runEvalCli(
  argv: readonly string[],
  deps?: {
    readonly models?: Models;
    readonly env?: Record<string, string | undefined>;
  },
): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly scorecard?: EvalScorecard;
  readonly comparison?: ScorecardComparison;
  readonly jsonPath?: string;
  readonly markdownPath?: string;
}> {
  let opts: EvalCliOptions;
  try {
    opts = parseEvalArgs(argv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      exitCode: 2,
      stdout: "",
      stderr: `Error: ${msg}\n\n${evalUsageText()}\n`,
    };
  }

  if (opts.help) {
    return { exitCode: 0, stdout: `${evalUsageText()}\n`, stderr: "" };
  }

  const cases = await loadEvalCasesFromDirs(opts.casesDirs, opts.suites);
  if (cases.length === 0) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Error: No eval cases found in [${opts.casesDirs.join(", ")}] for suites [${opts.suites.join(", ")}]\n`,
    };
  }

  let baseline: EvalScorecard | undefined;
  if (opts.comparePath) {
    const resolvedBaseline = resolve(opts.comparePath);
    if (!existsSync(resolvedBaseline)) {
      return {
        exitCode: 2,
        stdout: "",
        stderr: `Error: Baseline scorecard not found: ${resolvedBaseline}\n`,
      };
    }
    baseline = JSON.parse(await readFile(resolvedBaseline, "utf8")) as EvalScorecard;
  }

  const models =
    deps?.models ?? buildModelsForEval(opts.model, opts.judgeModel, deps?.env ?? process.env);

  const soulPath = resolve("SOUL.md");
  const soulPrompt = existsSync(soulPath)
    ? `${(await readFile(soulPath, "utf8")).trim()}\n\n${RUNTIME_SAFETY_INSTRUCTIONS}`
    : undefined;

  const scorecard = await runEvalSuites({
    models,
    modelRef: opts.model,
    thinkingLevel: opts.thinkingLevel,
    suites: opts.suites,
    cases,
    repeat: opts.repeat,
    budgetUsd: opts.budgetUsd,
    judgeModelRef: opts.judgeModel,
    soulPrompt,
  });

  const comparison = baseline ? compareScorecards(baseline, scorecard) : undefined;
  const { jsonPath, markdownPath } = await writeScorecardFiles({
    outDir: resolve(opts.outDir),
    baseName: makeScorecardBaseName(opts.model, opts.suites),
    scorecard,
    comparison,
  });

  const markdown = renderScorecardMarkdown(scorecard, comparison);
  const stdout = `${markdown}\nWrote JSON scorecard: ${jsonPath}\nWrote Markdown scorecard: ${markdownPath}\n`;
  return {
    exitCode: scorecard.budgetExceeded ? 1 : 0,
    stdout,
    stderr: "",
    scorecard,
    comparison,
    jsonPath,
    markdownPath,
  };
}

if (import.meta.main) {
  const res = await runEvalCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}
