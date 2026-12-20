import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeDeferredToolSupport } from "../src/models.ts";
import { runEvalCli } from "./cli.ts";
import { createEvalFauxModels } from "./faux-model.ts";
import { renderEvalMatrixMarkdown, runEvalMatrix } from "./matrix.ts";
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

    // Schema count sanity: codemode exposes fewer top-level schemas than pinned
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

    // Built-in compaction lacks #N anchors, so anchor recall drops to 0 when compaction fires
    expect(builtin50?.compactionTriggered).toBe(true);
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
});
