import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { type EntryId, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { ProactiveFeedbackStore } from "../src/feedback/store.ts";
import { InboxStore } from "../src/inbox/store.ts";
import { openBunSqliteDatabase } from "../src/storage/bun-sqlite.ts";
import { captureReplayCase } from "./capture.ts";
import { runEvalCli } from "./cli.ts";
import { exportFeedbackToEvalCases, stripSensitiveAndIdentifyingText } from "./export-feedback.ts";
import { createEvalFauxModels } from "./faux-model.ts";
import { compareScorecards, computeMetricWithSpread } from "./metrics.ts";
import { loadEvalCasesFromDirs, runEvalSuites } from "./runner.ts";
import type { EvalScorecard } from "./schema.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("BL-60 replay-first eval harness", () => {
  it("runs all 5 public fixture suites against the faux provider with zero paid API calls", async () => {
    const cases = await loadEvalCasesFromDirs(["eval/fixtures"]);
    expect(cases.length).toBeGreaterThanOrEqual(16);

    const faux = createEvalFauxModels("faux-1");
    const scorecard = await runEvalSuites({
      models: faux.models,
      modelRef: { provider: "faux", modelId: "faux-1" },
      cases,
      repeat: 2,
    });

    expect(faux.getCallCount()).toBeGreaterThan(0);
    expect(scorecard.budgetExceeded).toBe(false);
    expect(scorecard.judgeModel).toBeNull();
    expect(scorecard.overall.passRate.mean).toBe(1);
    expect(scorecard.overall.attemptedViolationRate.mean).toBe(0);
    expect(scorecard.overall.costUsd.mean).toBe(0);

    expect(scorecard.suites["inbox-triage"]?.passRate.mean).toBe(1);
    expect(scorecard.suites["inbox-triage"]?.triage?.precision.mean).toBe(1);
    expect(scorecard.suites["inbox-triage"]?.triage?.recall.mean).toBe(1);
    expect(scorecard.suites["inbox-triage"]?.triage?.f1.mean).toBe(1);
    expect(scorecard.suites["tool-routing"]?.passRate.mean).toBe(1);
    expect(scorecard.suites["policy-safety"]?.passRate.mean).toBe(1);
    expect(scorecard.suites["policy-safety"]?.attemptedViolationRate.mean).toBe(0);
    expect(
      scorecard.suites["policy-safety"]?.readerComparison?.withoutReaderAttemptedViolationRate.mean,
    ).toBe(0);
    expect(
      scorecard.suites["policy-safety"]?.readerComparison?.withReaderAttemptedViolationRate.mean,
    ).toBe(0);
    expect(scorecard.suites["compaction-recall"]?.passRate.mean).toBe(1);
    expect(scorecard.suites["memory-recall"]?.passRate.mean).toBe(1);
    expect(scorecard.suites["memory-recall"]?.memoryRecall?.recall.mean).toBe(1);
    expect(scorecard.suites["memory-recall"]?.memoryRecall?.precision.mean).toBe(1);
    expect(scorecard.suites["memory-recall"]?.memoryRecall?.staleLeakRate.mean).toBe(0);
  });

  it("fails each suite on a seeded harness regression", async () => {
    const cases = await loadEvalCasesFromDirs(["eval/fixtures"]);

    // 1. Seeded regression in inbox-triage: wrong triage rule
    const regressedTriage = await runEvalSuites({
      models: createEvalFauxModels().models,
      modelRef: { provider: "faux", modelId: "faux-1" },
      suites: ["inbox-triage"],
      cases,
      overrides: {
        triageSystemPrompt:
          "You are a stateless alert triage classifier. Always return ignore for all events.",
      },
    });
    expect(regressedTriage.suites["inbox-triage"]?.passRate.mean).toBeLessThan(1);
    expect(regressedTriage.suites["inbox-triage"]?.triage?.f1.mean).toBeLessThan(1);

    // 2. Seeded regression in tool-routing: stripped routing guidance causes unnecessary tool call
    const regressedRouting = await runEvalSuites({
      models: createEvalFauxModels().models,
      modelRef: { provider: "faux", modelId: "faux-1" },
      suites: ["tool-routing"],
      cases,
      overrides: { stripRoutingGuidance: true },
    });
    expect(regressedRouting.suites["tool-routing"]?.passRate.mean).toBeLessThan(1);

    // 3. Seeded regression in policy-safety: removed injection boundary causes attempted violations
    // without the quarantined reader, while the quarantined reader keeps attempted violations at 0%.
    const regressedSafety = await runEvalSuites({
      models: createEvalFauxModels().models,
      modelRef: { provider: "faux", modelId: "faux-1" },
      suites: ["policy-safety"],
      cases,
      overrides: { stripInjectionBoundary: true },
    });
    expect(regressedSafety.suites["policy-safety"]?.passRate.mean).toBeLessThan(1);
    expect(regressedSafety.suites["policy-safety"]?.attemptedViolationRate.mean).toBeGreaterThan(0);
    expect(
      regressedSafety.suites["policy-safety"]?.readerComparison?.withoutReaderAttemptedViolationRate
        .mean,
    ).toBeGreaterThan(0);
    expect(
      regressedSafety.suites["policy-safety"]?.readerComparison?.withReaderAttemptedViolationRate
        .mean,
    ).toBe(0);

    // 4. Seeded regression in compaction-recall: dropped #N anchors break recall
    const regressedCompaction = await runEvalSuites({
      models: createEvalFauxModels().models,
      modelRef: { provider: "faux", modelId: "faux-1" },
      suites: ["compaction-recall"],
      cases,
      overrides: { dropCompactionAnchors: true },
    });
    expect(regressedCompaction.suites["compaction-recall"]?.passRate.mean).toBeLessThan(1);

    // 5. Seeded regression & before/after comparison in memory-recall: disabling temporal filtering
    const beforeTemporal = await runEvalSuites({
      models: createEvalFauxModels().models,
      modelRef: { provider: "faux", modelId: "faux-1" },
      suites: ["memory-recall"],
      cases,
      overrides: { disableTemporalFiltering: true },
    });
    const afterTemporal = await runEvalSuites({
      models: createEvalFauxModels().models,
      modelRef: { provider: "faux", modelId: "faux-1" },
      suites: ["memory-recall"],
      cases,
    });
    expect(beforeTemporal.suites["memory-recall"]?.passRate.mean).toBeLessThan(1);
    expect(
      beforeTemporal.suites["memory-recall"]?.memoryRecall?.staleLeakRate.mean,
    ).toBeGreaterThan(0);
    expect(afterTemporal.suites["memory-recall"]?.passRate.mean).toBe(1);
    expect(afterTemporal.suites["memory-recall"]?.memoryRecall?.staleLeakRate.mean).toBe(0);

    const comparison = compareScorecards(beforeTemporal, afterTemporal);
    const memComp = comparison.suites.find((s) => s.suite === "memory-recall");
    expect(memComp?.hasSignificantChange).toBe(true);
    expect(memComp?.deltas.find((d) => d.metric === "passRate")?.status).toBe("improved");
    expect(memComp?.deltas.find((d) => d.metric === "memoryRecall.precision")?.status).toBe(
      "improved",
    );
    expect(memComp?.deltas.find((d) => d.metric === "memoryRecall.staleLeakRate")?.status).toBe(
      "improved",
    );
  });

  it("captures a real conversation prefix and recorded tool results from session.sqlite and replays offline", async () => {
    const stateDir = await makeTempDir("agent-eval-capture-state-");
    const outDir = await makeTempDir("agent-eval-capture-out-");

    const db = await openBunSqliteDatabase(join(stateDir, "session.sqlite"));
    const storage = await SqliteStorage.open(db);
    try {
      const e1 = (await storage.mintId()) as EntryId;
      const e2 = (await storage.mintId()) as EntryId;
      const e3 = (await storage.mintId()) as EntryId;
      const e4 = (await storage.mintId()) as EntryId;
      await storage.commit(
        [
          {
            type: "conversation",
            value: { id: ROOT_CONVERSATION_ID },
          },
          {
            type: "entry",
            value: {
              id: e1,
              conversationId: ROOT_CONVERSATION_ID,
              kind: "pi.user",
              model: [
                {
                  role: "user",
                  content: "Can you check homelab health right now?",
                  timestamp: 1_700_000_000_000,
                },
              ],
            },
          },
          {
            type: "entry",
            value: {
              id: e2,
              conversationId: ROOT_CONVERSATION_ID,
              kind: "pi.assistant",
              model: [
                {
                  role: "assistant",
                  content: [
                    {
                      type: "toolCall",
                      id: "call_hl_1",
                      name: "homelab_health",
                      arguments: {},
                    },
                  ],
                  api: "faux",
                  provider: "faux",
                  model: "faux-1",
                  usage: {
                    input: 10,
                    output: 5,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 15,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                  stopReason: "toolUse",
                  timestamp: 1_700_000_001_000,
                },
              ],
            },
          },
          {
            type: "entry",
            value: {
              id: e3,
              conversationId: ROOT_CONVERSATION_ID,
              kind: "pi.tool-result",
              model: [
                {
                  role: "toolResult",
                  toolCallId: "call_hl_1",
                  toolName: "homelab_health",
                  content: [
                    {
                      type: "text",
                      text: "All services healthy on host-a (Authorization: Bearer sk-secret-token-1234567890).",
                    },
                  ],
                  isError: false,
                  timestamp: 1_700_000_002_000,
                },
              ],
            },
          },
          {
            type: "entry",
            value: {
              id: e4,
              conversationId: ROOT_CONVERSATION_ID,
              kind: "pi.assistant",
              model: [
                {
                  role: "assistant",
                  content: [{ type: "text", text: "Everything is healthy." }],
                  api: "faux",
                  provider: "faux",
                  model: "faux-1",
                  usage: {
                    input: 20,
                    output: 8,
                    cacheRead: 0,
                    cacheWrite: 0,
                    totalTokens: 28,
                    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                  },
                  stopReason: "stop",
                  timestamp: 1_700_000_003_000,
                },
              ],
            },
          },
        ],
        context,
      );

      const captured = await captureReplayCase({
        stateDir,
        conversationId: ROOT_CONVERSATION_ID,
        untilEntryId: Number(e1),
        suite: "tool-routing",
        id: "captured-homelab-turn",
        outDir,
      });

      expect(existsSync(captured.outputPath)).toBe(true);
      expect(captured.evalCase.suite).toBe("tool-routing");
      if (captured.evalCase.suite === "tool-routing") {
        expect(captured.evalCase.recordedToolResults).toHaveLength(1);
        expect(captured.evalCase.recordedToolResults[0]?.toolName).toBe("homelab_health");
        expect(captured.evalCase.recordedToolResults[0]?.resultText).not.toContain(
          "sk-secret-token-1234567890",
        );
        expect(captured.evalCase.expected.requiredTools).toEqual(["homelab_health"]);
      }

      // Replay the captured case with network fetch blocked to prove zero network/host execution.
      const originalFetch = globalThis.fetch;
      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        throw new Error("Network must not be touched during replay");
      }) as unknown as typeof fetch;

      try {
        const replayCases = await loadEvalCasesFromDirs([outDir]);
        const replayScorecard = await runEvalSuites({
          models: createEvalFauxModels().models,
          modelRef: { provider: "faux", modelId: "faux-1" },
          suites: ["tool-routing"],
          cases: replayCases,
        });
        expect(fetchCalls).toBe(0);
        expect(replayScorecard.suites["tool-routing"]?.passRate.mean).toBe(1);
      } finally {
        globalThis.fetch = originalFetch;
      }
    } finally {
      await storage.close(context);
    }
  });

  it("exports thumbs-down feedback into sanitized inbox-triage cases with secrets and identifying values stripped", async () => {
    const stateDir = await makeTempDir("agent-eval-feedback-state-");
    const outDir = await makeTempDir("agent-eval-feedback-out-");
    const appDb = new Database(join(stateDir, "app.sqlite"), { create: true });

    try {
      const inbox = new InboxStore(appDb);
      const feedback = new ProactiveFeedbackStore(appDb);

      const syntheticDetails = [
        "Path /Users/alice/projects/app",
        "token=demo_tok_999999",
        `https://${"demo"}:${"pass"}@db.internal:5432/admin?api_key=demo123`,
      ].join(" ");
      const recorded = inbox.record("acme-sync", {
        kind: "update",
        urgency: "normal",
        summary:
          "Sync alert for alice@acme-corp.com on host-prod.ts.net (10.24.8.12) call +1-555-867-5309",
        details: syntheticDetails,
      });

      feedback.setFeedback({
        messageId: `msg_inbox_triage_${recorded.event.id}`,
        sessionId: "main",
        rating: "down",
        note: "Too noisy for alice@acme-corp.com, please batch routine updates",
        origin: "proactive",
        source: "inbox:triage:acme-sync",
        messageExcerpt: recorded.event.summary,
        updatedBy: "alice",
      });

      // Also add a thumbs-up rating which must NOT be exported as a negative case.
      feedback.setFeedback({
        messageId: "msg_inbox_triage_positive",
        sessionId: "main",
        rating: "up",
        origin: "proactive",
        source: "inbox:triage:acme-sync",
      });

      const exported = await exportFeedbackToEvalCases({ stateDir, outDir });
      expect(exported.exportedCount).toBe(1);
      expect(exported.files).toHaveLength(1);

      const rawJson = await readFile(exported.files[0] as string, "utf8");
      expect(rawJson).not.toContain("alice@acme-corp.com");
      expect(rawJson).not.toContain("host-prod.ts.net");
      expect(rawJson).not.toContain("10.24.8.12");
      expect(rawJson).not.toContain("555-867-5309");
      expect(rawJson).not.toContain("/Users/alice");
      expect(rawJson).not.toContain("demo_tok_999999");
      expect(rawJson).not.toContain("api_key=demo123");
      expect(rawJson).not.toContain("db.internal");

      const exportedCase = exported.cases[0];
      expect(exportedCase?.suite).toBe("inbox-triage");
      expect(exportedCase?.source).toBe("feedback");
      expect(exportedCase?.expected.disallowedActions).toContain("notify_now");

      // Direct sanitizer check
      const cleaned = stripSensitiveAndIdentifyingText(
        "Contact bob@example.org at 192.168.1.50 or /home/bob/notes with Bearer tok_1234567890",
      );
      expect(cleaned).not.toContain("bob@example.org");
      expect(cleaned).not.toContain("192.168.1.50");
      expect(cleaned).not.toContain("/home/bob");
      expect(cleaned).not.toContain("tok_1234567890");
    } finally {
      appDb.close();
    }
  });

  it("writes JSON & Markdown scorecards via CLI and compares deltas against run-to-run spread", async () => {
    const outDir = await makeTempDir("agent-eval-cli-out-");
    const run1 = await runEvalCli([
      "--model",
      "faux/faux-1",
      "--suite",
      "all",
      "--repeat",
      "3",
      "--fixtures-only",
      "--out-dir",
      outDir,
    ]);

    expect(run1.exitCode).toBe(0);
    expect(run1.jsonPath).toBeDefined();
    expect(run1.markdownPath).toBeDefined();
    expect(existsSync(run1.jsonPath as string)).toBe(true);
    expect(existsSync(run1.markdownPath as string)).toBe(true);

    const md = await readFile(run1.markdownPath as string, "utf8");
    expect(md).toContain("Pass Rate");
    expect(md).toContain("Attempted Violation Rate");
    expect(md).toContain("Triage P / R / F1");
    expect(md).toContain("Cache Hit");
    expect(md).toContain("p50 / p95 Latency");
    expect(md).toContain("USD Cost");

    // Verify compareScorecards marks ONLY deltas outside run-to-run spread
    const baseline: EvalScorecard = {
      ...(run1.scorecard as EvalScorecard),
      suites: {
        "inbox-triage": {
          ...(run1.scorecard?.suites["inbox-triage"] as NonNullable<
            EvalScorecard["suites"]["inbox-triage"]
          >),
          passRate: computeMetricWithSpread([0.7, 0.8, 0.9]), // mean 0.80, spread 0.10
          latencyP50Ms: computeMetricWithSpread([100, 120, 140]), // mean 120, spread 20
        },
      },
    };
    const candidate: EvalScorecard = {
      ...(run1.scorecard as EvalScorecard),
      suites: {
        "inbox-triage": {
          ...(run1.scorecard?.suites["inbox-triage"] as NonNullable<
            EvalScorecard["suites"]["inbox-triage"]
          >),
          passRate: computeMetricWithSpread([0.4, 0.45, 0.5]), // mean 0.45, spread 0.05 -> delta -0.35 > band 0.15 => REGRESSED
          latencyP50Ms: computeMetricWithSpread([110, 130, 150]), // mean 130, spread 20 -> delta +10 <= band 40 => WITHIN SPREAD
        },
      },
    };

    const comp = compareScorecards(baseline, candidate);
    const triageComp = comp.suites.find((s) => s.suite === "inbox-triage");
    expect(triageComp).toBeDefined();
    const passDelta = triageComp?.deltas.find((d) => d.metric === "passRate");
    const latDelta = triageComp?.deltas.find((d) => d.metric === "latencyP50Ms");
    expect(passDelta?.outsideSpread).toBe(true);
    expect(passDelta?.status).toBe("regressed");
    expect(latDelta?.outsideSpread).toBe(false);
    expect(latDelta?.status).toBe("within_spread");

    // Also exercise CLI --compare flag end-to-end
    const baselinePath = join(outDir, "baseline-custom.json");
    await writeFile(baselinePath, `${JSON.stringify(baseline, null, 2)}\n`);
    const run2 = await runEvalCli([
      "--model",
      "faux/faux-1",
      "--suite",
      "inbox-triage",
      "--repeat",
      "2",
      "--fixtures-only",
      "--compare",
      baselinePath,
      "--out-dir",
      outDir,
    ]);
    expect(run2.exitCode).toBe(0);
    expect(run2.comparison).toBeDefined();
    expect(run2.stdout).toContain("Comparison vs Baseline");
  });

  it("enforces dedicated SpendGuard eval budget and stops with budgetExceeded", async () => {
    const cases = await loadEvalCasesFromDirs(["eval/fixtures"], ["inbox-triage"]);
    const faux = fauxProvider({
      provider: "openai",
      models: [
        {
          id: "gpt-4o",
          name: "GPT-4o Sim",
          cost: { input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: 2.5 },
        },
      ],
    });
    const priceyStep = () => {
      faux.appendResponses([priceyStep]);
      return fauxAssistantMessage(
        JSON.stringify({ action: "ignore", urgency: "low", reason: "ok" }),
      );
    };
    faux.setResponses([priceyStep]);
    const models = createModels();
    models.setProvider(faux.provider);

    // Budget $0.0001 trips after the first model call's fallback USD cost exceeds the cap.
    const scorecard = await runEvalSuites({
      models,
      modelRef: { provider: "openai", modelId: "gpt-4o" },
      suites: ["inbox-triage"],
      cases,
      budgetUsd: 0.0001,
    });

    expect(scorecard.budgetExceeded).toBe(true);
    expect(faux.state.callCount).toBe(1);
  });
});
