import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context, Models, SystemMessage } from "@earendil-works/pi-ai";
import { describeDeferredToolSupport } from "../src/models.ts";
import { runEvalCli } from "./cli.ts";
import { createEvalFauxModels } from "./faux-model.ts";
import { isOutsideCombinedSpread, renderEvalMatrixMarkdown, runEvalMatrix } from "./matrix.ts";
import { computeMetricWithSpread } from "./metrics.ts";
import { loadEvalCasesFromDirs } from "./runner.ts";

describe("BL-62 dispatch & compaction benchmark matrix", () => {
  test("describeDeferredToolSupport detects pi-ai compat flags and explains unsupported providers", () => {
    expect(
      describeDeferredToolSupport({
        provider: "anthropic",
        id: "claude-opus-5",
        api: "anthropic-messages",
        compat: { supportsMidConvoToolChanges: true },
      } as never),
    ).toMatchObject({
      supported: true,
      mechanism: "anthropic_mid_convo_tool_changes",
    });

    expect(
      describeDeferredToolSupport({
        provider: "openrouter",
        id: "google/gemini-2.5-flash",
        api: "openai-completions",
        compat: {},
      } as never),
    ).toMatchObject({
      supported: false,
      mechanism: "none",
    });
  });

  test("runEvalMatrix compares lazy, pinned, deferred (skipped when unsupported), codemode, and custom vs builtin compaction across thresholds", async () => {
    const cases = await loadEvalCasesFromDirs(
      ["eval/fixtures"],
      ["tool-routing", "compaction-recall"],
    );
    const faux = createEvalFauxModels("faux-1");
    const report = await runEvalMatrix({
      models: [{ ref: { provider: "faux", modelId: "faux-1" }, registry: faux.models }],
      cases,
      repeat: 2,
      budgetUsd: 5,
      thresholds: [0.5, 0.75, 0.9],
    });

    expect(report.models).toHaveLength(1);
    const m = report.models[0];
    if (!m) throw new Error("expected model result");
    expect(m.model).toBe("faux/faux-1");
    expect(m.deferredSupport.supported).toBe(false);

    const byArm = new Map(m.dispatch.map((d) => [d.arm, d]));
    expect(byArm.get("lazy")?.status).toBe("completed");
    expect(byArm.get("lazy")?.accuracy.mean).toBe(1);
    expect(byArm.get("pinned")?.status).toBe("completed");
    expect(byArm.get("pinned")?.accuracy.mean).toBe(1);
    expect(byArm.get("codemode")?.status).toBe("completed");
    expect(byArm.get("codemode")?.accuracy.mean).toBe(1);
    expect(byArm.get("deferred")?.status).toBe("skipped");
    expect(byArm.get("deferred")?.skipReason).toContain(
      "does not expose pi-ai deferred tool loading",
    );

    // Schema count sanity: dispatch runs against the full production tool surface;
    // codemode and lazy both expose fewer top-level schemas than pinned.
    expect(report.productionToolCount).toBeGreaterThanOrEqual(70);
    expect(byArm.get("pinned")?.schemaCount ?? 0).toBeGreaterThanOrEqual(70);
    expect((byArm.get("lazy")?.schemaCount ?? 999) < (byArm.get("pinned")?.schemaCount ?? 0)).toBe(
      true,
    );
    expect(
      (byArm.get("codemode")?.schemaCount ?? 999) < (byArm.get("pinned")?.schemaCount ?? 0),
    ).toBe(true);

    // Compaction arms: 2 modes x 3 thresholds = 6 rows
    expect(m.compaction).toHaveLength(6);
    const custom50 = m.compaction.find((c) => c.mode === "custom" && c.threshold === 0.5);
    const builtin50 = m.compaction.find((c) => c.mode === "builtin" && c.threshold === 0.5);
    const custom90 = m.compaction.find((c) => c.mode === "custom" && c.threshold === 0.9);
    const builtin90 = m.compaction.find((c) => c.mode === "builtin" && c.threshold === 0.9);

    expect(custom50?.compactionTriggered).toBe(true);
    expect(custom50?.accuracy.mean).toBe(1);
    expect(custom50?.anchorRecallRate.mean).toBe(1);

    // Built-in compaction runs Pi Durable's own CompactionTask with no hook: it lacks #N anchors
    // (anchorRecallRate = 0), but primary accuracy is scored strictly on whether the answer is recalled.
    expect(builtin50?.compactionTriggered).toBe(true);
    expect(builtin50?.accuracy.mean).toBe(1);
    expect(builtin50?.anchorRecallRate.mean).toBe(0);

    // Late threshold (90%) defers compaction and preserves verbatim accuracy
    expect(custom90?.compactionTriggered).toBe(false);
    expect(custom90?.accuracy.mean).toBe(1);
    expect(builtin90?.compactionTriggered).toBe(false);
    expect(builtin90?.accuracy.mean).toBe(1);

    const md = renderEvalMatrixMarkdown(report);
    expect(md).toContain("Tool Dispatch Arms");
    expect(md).toContain("Compaction Arms");
    expect(md).toContain("| `codemode` |");
    expect(md).toContain("| `deferred` | skipped |");
  });

  test("CLI --matrix runs end-to-end and writes JSON + Markdown reports", async () => {
    const outDir = await mkdtemp(join(tmpdir(), "agent-bl62-matrix-"));
    try {
      const res = await runEvalCli([
        "--matrix",
        "--model",
        "faux/faux-1",
        "--repeat",
        "2",
        "--fixtures-only",
        "--out-dir",
        outDir,
      ]);
      expect(res.exitCode).toBe(0);
      expect(res.stderr).toBe("");
      expect(res.jsonPath).toBeTruthy();
      expect(res.markdownPath).toBeTruthy();
      expect(res.matrixReport?.models[0]?.model).toBe("faux/faux-1");

      if (!res.jsonPath) throw new Error("expected jsonPath");
      const jsonText = await readFile(res.jsonPath, "utf8");
      const parsed = JSON.parse(jsonText) as { schema_version: number; models: unknown[] };
      expect(parsed.schema_version).toBe(1);
      expect(parsed.models).toHaveLength(1);
    } finally {
      await rm(outDir, { recursive: true, force: true });
    }
  });

  test("deferred arm keeps top-level tools frozen and anchors mid-conversation toolsAdded when supported", async () => {
    const cases = await loadEvalCasesFromDirs(["eval/fixtures"], ["tool-routing"]);
    const baseFaux = createEvalFauxModels("faux-deferred");
    const observedContexts: Context[] = [];

    const deferredModels: Models = new Proxy(baseFaux.models, {
      get(target, prop, receiver) {
        if (prop === "getModel") {
          return (provider: string, modelId: string) => {
            const m = target.getModel(provider, modelId);
            if (!m) return m;
            return {
              ...m,
              compat: {
                supportsToolSearch: true,
                supportsAdditionalTools: true,
                supportsMidConvoSystemMessages: true,
              },
            };
          };
        }
        if (prop === "completeSimple") {
          return (
            model: Parameters<Models["completeSimple"]>[0],
            context: Context,
            options?: Parameters<Models["completeSimple"]>[2],
          ) => {
            observedContexts.push({
              systemPrompt: context.systemPrompt,
              tools: context.tools ? [...context.tools] : undefined,
              messages: [...context.messages],
            });
            return target.completeSimple(model, context, options);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    const report = await runEvalMatrix({
      models: [{ ref: { provider: "faux", modelId: "faux-deferred" }, registry: deferredModels }],
      cases,
      dispatchArms: ["deferred"],
      includeCompaction: false,
      repeat: 1,
    });

    const arm = report.models[0]?.dispatch[0];
    expect(arm?.arm).toBe("deferred");
    expect(arm?.status).toBe("completed");
    expect(arm?.accuracy.mean).toBe(1);

    // Every call kept the top-level tool list frozen at the initial core + enable_tools count,
    // and at least one call anchored newly enabled tools via a mid-conversation SystemMessage.
    const topLevelCounts = new Set(observedContexts.map((c) => c.tools?.length ?? 0));
    expect(topLevelCounts.size).toBe(1);
    const hasMidConvoAddition = observedContexts.some((c) =>
      c.messages.some(
        (msg) =>
          msg.role === "system" &&
          Array.isArray((msg as SystemMessage).toolsAdded) &&
          ((msg as SystemMessage).toolsAdded?.length ?? 0) > 0,
      ),
    );
    expect(hasMidConvoAddition).toBe(true);

    // Noise rule check: 77.8 +- 19.2 vs 66.7 +- 0 is inside combined spread, while 95 +- 2 vs 70 +- 3 is outside.
    expect(
      isOutsideCombinedSpread(
        computeMetricWithSpread([0.556, 0.889, 0.889]),
        computeMetricWithSpread([0.667, 0.667, 0.667]),
      ),
    ).toBe(false);
    expect(
      isOutsideCombinedSpread(
        computeMetricWithSpread([0.93, 0.95, 0.97]),
        computeMetricWithSpread([0.67, 0.7, 0.73]),
      ),
    ).toBe(true);
  });
});
