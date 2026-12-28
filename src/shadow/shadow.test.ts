import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage, Context, Models } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { parseShadowReportArgs, runShadowReportCli } from "../../eval/shadow-report.ts";
import { AgentConfigSchema } from "../config.ts";
import { InboxStore } from "../inbox/store.ts";
import { InboxTriageRunner } from "../inbox/triage.ts";
import { openService } from "../service.ts";
import { testDirectory } from "../tests/test-support.ts";
import { buildShadowComparisonReport, renderShadowComparisonMarkdown } from "./report.ts";
import { ShadowRunStore } from "./store.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

function createDualFauxModels(options: {
  readonly primaryId?: string;
  readonly candidateId?: string;
  readonly primarySteps: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];
  readonly candidateSteps: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];
  readonly onCandidateContext?: (ctx: Context) => void;
}) {
  const primaryId = options.primaryId ?? "faux-1";
  const candidateId = options.candidateId ?? "faux-candidate";
  const primaryFaux = fauxProvider({ models: [{ id: primaryId }] });
  primaryFaux.setResponses(options.primarySteps);
  const candidateFaux = fauxProvider({ models: [{ id: candidateId }] });
  candidateFaux.setResponses(options.candidateSteps);

  const primaryModels = createModels();
  primaryModels.setProvider(primaryFaux.provider);
  const candidateModels = createModels();
  candidateModels.setProvider(candidateFaux.provider);

  const candidateCalls: Context[] = [];

  const models: Models = new Proxy(primaryModels, {
    get(target, prop, receiver) {
      if (prop === "getModel") {
        return (provider: string, modelId: string) => {
          if (provider === "faux" && modelId === candidateId) {
            return candidateModels.getModel(provider, modelId);
          }
          return target.getModel(provider, modelId);
        };
      }
      if (prop === "streamSimple") {
        return (
          model: Parameters<Models["streamSimple"]>[0],
          ctx: Context,
          opts?: Parameters<Models["streamSimple"]>[2],
        ) => {
          if (model.id === candidateId) {
            candidateCalls.push(ctx);
            options.onCandidateContext?.(ctx);
            return candidateModels.streamSimple(model, ctx, opts);
          }
          return target.streamSimple(model, ctx, opts);
        };
      }
      if (prop === "completeSimple") {
        return (
          model: Parameters<Models["completeSimple"]>[0],
          ctx: Context,
          opts?: Parameters<Models["completeSimple"]>[2],
        ) => {
          if (model.id === candidateId) {
            candidateCalls.push(ctx);
            options.onCandidateContext?.(ctx);
            return candidateModels.completeSimple(model, ctx, opts);
          }
          return target.completeSimple(model, ctx, opts);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  return { models, primaryFaux, candidateFaux, candidateCalls };
}

function makeCostedMessage(
  content: AssistantMessage["content"],
  stopReason: AssistantMessage["stopReason"],
  usage: { input: number; output: number; costUsd: number },
): AssistantMessage {
  return {
    role: "assistant",
    content,
    api: "faux",
    provider: "faux",
    model: "faux-1",
    usage: {
      input: usage.input,
      output: usage.output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: usage.input + usage.output,
      cost: {
        input: usage.costUsd / 2,
        output: usage.costUsd / 2,
        cacheRead: 0,
        cacheWrite: 0,
        total: usage.costUsd,
      },
    },
    stopReason,
    timestamp: Date.now(),
  };
}

describe("BL-82 Shadow-run candidate models", () => {
  test("samples a live turn, forks at input, replays reads, records non-executing mutations, and delivers nothing to channels or memory", async () => {
    const dir = await testDirectory();
    tempDirs.push(dir);

    const dual = createDualFauxModels({
      primarySteps: [
        // Primary calls read tool memory_search, then answers.
        fauxAssistantMessage([fauxToolCall("memory_search", { query: "favorite tea" })], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Primary answer: sencha."),
        // Second turn (unsampled)
        fauxAssistantMessage("Second primary answer."),
      ],
      candidateSteps: [
        // Candidate calls same read tool (should be replayed from primary) AND a mutating tool (must NOT execute).
        fauxAssistantMessage(
          [
            fauxToolCall("memory_search", { query: "favorite tea" }),
            fauxToolCall("memory_save", {
              content: "SHADOW_MUTATION_SHOULD_NEVER_PERSIST",
              category: "fact",
            }),
          ],
          { stopReason: "toolUse" },
        ),
        fauxAssistantMessage("CANDIDATE_PRIVATE_REPLY_SHOULD_NEVER_BE_DELIVERED"),
      ],
    });

    let rollIdx = 0;
    const rolls = [0.05, 0.95]; // First turn sampled (< 0.5), second turn skipped (>= 0.5)

    const config = AgentConfigSchema.parse({
      models: {
        primary: { provider: "faux", id: "faux-1" },
        shadow: {
          enabled: true,
          sample_rate: 0.5,
          candidate: { provider: "faux", id: "faux-candidate", thinking: "off" },
          budgets: { per_turn_usd: 0.25, daily_usd: 1.0, max_tool_steps_per_turn: 10 },
        },
      },
    });

    const service = await openService({
      directory: dir,
      config,
      model: { provider: "faux", modelId: "faux-1" },
      thinkingLevel: "off",
      buildModels: () => dual.models,
      shadowRandom: () => rolls[rollIdx++] ?? 0.99,
    });

    try {
      // Seed one real memory item for primary's memory_search to find.
      await service.memory.save({
        kind: "fact",
        provenance: "user_stated",
        title: "Favorite tea",
        body: "User's favorite tea is gyokuro sencha",
      });
      const beforeMemoryCount = service.memory.search("gyokuro", { limit: 10 }).length;
      expect(beforeMemoryCount).toBe(1);

      const reply1 = await service.ask("req-shadow-1", "What is my favorite tea?");
      expect(reply1).toBe("Primary answer: sencha.");

      await service.shadow?.flush();

      // Second turn should NOT be sampled (roll 0.95 >= 0.5).
      const reply2 = await service.ask("req-shadow-2", "Say hi");
      expect(reply2).toBe("Second primary answer.");
      await service.shadow?.flush();

      // Verify exactly 1 shadow run was recorded.
      const runs = service.shadow?.store.list() ?? [];
      expect(runs.length).toBe(1);
      const run = runs[0];
      if (!run) throw new Error("Expected shadow turn record");
      expect(run.kind).toBe("turn");
      expect(run.status).toBe("completed");
      expect(run.primaryModel).toBe("faux/faux-1");
      expect(run.candidateModel).toBe("faux/faux-candidate");
      expect(run.primaryTools).toEqual(["memory_search"]);
      expect(run.candidateTools).toEqual(["memory_search", "memory_save"]);
      expect(run.candidateReplayedReads).toBe(1);
      expect(run.candidateReadMisses).toBe(0);
      expect(run.candidateMutations).toEqual(["memory_save"]);
      expect(run.toolChoiceExactMatch).toBe(false);
      expect(run.toolChoiceJaccard).toBeCloseTo(0.5, 6);
      expect(run.decisionMatch).toBe(false);

      // Verify candidate's second call received BOTH the replayed read result AND the synthetic non-executing mutation notice.
      expect(dual.candidateCalls.length).toBe(2);
      const secondCallMessages = dual.candidateCalls[1]?.messages ?? [];
      const toolResults = secondCallMessages.filter((m) => m.role === "toolResult");
      expect(toolResults.length).toBe(2);
      const readResultText = JSON.stringify(toolResults[0]);
      const mutationResultText = JSON.stringify(toolResults[1]);
      expect(readResultText).toContain("gyokuro sencha");
      expect(mutationResultText).toContain("shadow dry-run");
      expect(mutationResultText).toContain("not executed");

      // Verify ZERO memory writes from candidate's memory_save call.
      expect(service.memory.search("SHADOW_MUTATION_SHOULD_NEVER_PERSIST", { limit: 10 })).toEqual(
        [],
      );

      // Verify ZERO channel/event delivery of candidate output.
      const replayedEvents = service.events.replay("main", 0, 500).events;
      const serializedEvents = JSON.stringify(replayedEvents);
      expect(serializedEvents).not.toContain("CANDIDATE_PRIVATE_REPLY_SHOULD_NEVER_BE_DELIVERED");
      expect(serializedEvents).not.toContain("SHADOW_MUTATION_SHOULD_NEVER_PERSIST");
    } finally {
      await service.close();
    }
  });

  test("enforces dedicated shadow SpendGuard budget independently of primary spend", async () => {
    const dir = await testDirectory();
    tempDirs.push(dir);

    const dual = createDualFauxModels({
      primarySteps: [
        // Turn 1 primary spends $0.05 (exceeds shadow's $0.01 daily cap, but primary cap is $10)
        makeCostedMessage([{ type: "text", text: "Primary 1" }], "stop", {
          input: 1000,
          output: 500,
          costUsd: 0.05,
        }),
        // Turn 2 primary spends $0.05
        makeCostedMessage([{ type: "text", text: "Primary 2" }], "stop", {
          input: 1000,
          output: 500,
          costUsd: 0.05,
        }),
      ],
      candidateSteps: [
        // Shadow 1 spends $0.02 -> exhausts shadow's $0.01 daily cap
        makeCostedMessage([{ type: "text", text: "Candidate 1" }], "stop", {
          input: 500,
          output: 200,
          costUsd: 0.02,
        }),
        // Shadow 2 must NEVER be invoked because shadow daily budget is already exhausted
        makeCostedMessage([{ type: "text", text: "Candidate 2 SHOULD NOT RUN" }], "stop", {
          input: 500,
          output: 200,
          costUsd: 0.02,
        }),
      ],
    });

    const config = AgentConfigSchema.parse({
      budgets: {
        per_turn_usd: 1.0,
        daily_usd: 10.0,
        max_tool_steps_per_turn: 25,
      },
      models: {
        primary: { provider: "faux", id: "faux-1" },
        shadow: {
          enabled: true,
          sample_rate: 1.0,
          candidate: { provider: "faux", id: "faux-candidate", thinking: "off" },
          budgets: {
            per_turn_usd: 0.05,
            daily_usd: 0.01,
            max_tool_steps_per_turn: 5,
          },
        },
      },
    });

    const service = await openService({
      directory: dir,
      config,
      model: { provider: "faux", modelId: "faux-1" },
      thinkingLevel: "off",
      buildModels: () => dual.models,
      fallbackRates: {
        "faux-1": { input: 5, output: 5 },
        "faux-candidate": { input: 5, output: 5 },
      },
    });

    try {
      expect(await service.ask("budget-1", "First turn")).toBe("Primary 1");
      await service.shadow?.flush();

      // Shadow 1 ran despite primary spending > shadow's $0.01 cap because budgets are isolated!
      expect(dual.candidateCalls.length).toBe(1);

      // Turn 2: primary still succeeds, while shadow 2 trips its dedicated daily budget before calling the model.
      expect(await service.ask("budget-2", "Second turn")).toBe("Primary 2");
      await service.shadow?.flush();

      expect(dual.candidateCalls.length).toBe(1);
      const runs = service.shadow?.store.list() ?? [];
      expect(runs.length).toBe(2);
      const statuses = runs.map((r) => r.status).sort();
      expect(statuses).toEqual(["budget_exceeded", "completed"]);

      // Verify spend_ledger attributes shadow spend under caller="shadow" separately from "main"
      // and exposes shadow_daily_usd alongside daily_usd in budgets.
      const usageSummary = service.getUsageSummary(1);
      const callers = usageSummary.groups?.find((g) => g.dimension === "caller")?.rows ?? [];
      const shadowBucket = callers.find((b) => b.key === "shadow");
      const mainBucket = callers.find((b) => b.key === "main");
      expect(shadowBucket?.cost_usd ?? 0).toBeGreaterThanOrEqual(0.01);
      expect(mainBucket?.cost_usd ?? 0).toBeGreaterThanOrEqual(0.01);
      const shadowBudget = usageSummary.budgets?.find((b) => b.key === "shadow_daily_usd");
      expect(shadowBudget?.unit).toBe("usd");
      expect(shadowBudget?.limit).toBe(0.01);
      expect(shadowBudget?.used ?? 0).toBeGreaterThanOrEqual(0.01);
    } finally {
      await service.close();
    }
  });

  test("shadow-runs sampled inbox triage evaluations and compares triage action and urgency", async () => {
    const dir = await testDirectory();
    tempDirs.push(dir);

    const dual = createDualFauxModels({
      primarySteps: [
        makeCostedMessage(
          [
            {
              type: "text",
              text: JSON.stringify({
                action: "notify_now",
                urgency: "high",
                summary: "Main branch CI build failed",
                reason: "CI failed on main",
              }),
            },
          ],
          "stop",
          { input: 400, output: 60, costUsd: 0.002 },
        ),
      ],
      candidateSteps: [
        makeCostedMessage(
          [
            {
              type: "text",
              text: JSON.stringify({ action: "batch", urgency: "normal", reason: "Can wait" }),
            },
          ],
          "stop",
          { input: 400, output: 55, costUsd: 0.0008 },
        ),
      ],
    });

    const config = AgentConfigSchema.parse({
      models: {
        primary: { provider: "faux", id: "faux-1" },
        shadow: {
          enabled: true,
          sample_rate: 1.0,
          triage_candidate: { provider: "faux", id: "faux-candidate", thinking: "off" },
          budgets: { per_turn_usd: 0.1, daily_usd: 1.0, max_tool_steps_per_turn: 5 },
        },
      },
    });

    const service = await openService({
      directory: dir,
      config,
      model: { provider: "faux", modelId: "faux-1" },
      thinkingLevel: "off",
      buildModels: () => dual.models,
    });

    try {
      const inboxStore = new InboxStore(service.store.appDb);
      const recorded = inboxStore.record("ci", {
        kind: "alert",
        urgency: "normal",
        summary: "Main branch build failed",
      });

      const triageRunner = new InboxTriageRunner({
        models: service.models,
        modelRef: { provider: "faux", modelId: "faux-1" },
        thinkingLevel: "off",
        store: inboxStore,
        config: {
          timeout_ms: 5_000,
          max_recent_events: 5,
          max_prefs_chars: 1_000,
          max_feedback_examples: 0,
        },
        telemetry: service.telemetry,
        spendGuard: service.spendGuard,
        onEvaluated: (input) => {
          service.shadow?.maybeScheduleShadowTriage(input);
        },
      });

      const outcome = await triageRunner.evaluate(recorded.event);
      expect(outcome.ok).toBe(true);
      if (outcome.ok) {
        expect(outcome.decision.action).toBe("notify_now");
      }

      await service.shadow?.flush();

      const runs = service.shadow?.store.list({ kind: "triage" }) ?? [];
      expect(runs.length).toBe(1);
      const triageRun = runs[0];
      if (!triageRun) throw new Error("Expected shadow triage record");
      expect(triageRun.status).toBe("completed");
      expect(triageRun.primaryTriageAction).toBe("notify_now");
      expect(triageRun.candidateTriageAction).toBe("batch");
      expect(triageRun.primaryTriageUrgency).toBe("high");
      expect(triageRun.candidateTriageUrgency).toBe("normal");
      expect(triageRun.triageActionMatch).toBe(false);
      expect(triageRun.triageUrgencyMatch).toBe(false);
      expect(triageRun.decisionMatch).toBe(false);
      expect(triageRun.primaryCostUsd).toBeGreaterThanOrEqual(0);
      expect(triageRun.candidateCostUsd).toBeGreaterThanOrEqual(0);
    } finally {
      await service.close();
    }
  });

  test("generates window-filtered comparison reports and CLI output for decisions, cost, and latency", async () => {
    const dir = await testDirectory();
    tempDirs.push(dir);
    const dbPath = join(dir, "app.sqlite");
    const db = new Database(dbPath);

    try {
      const store = new ShadowRunStore(db);
      const dayOld = Date.UTC(2026, 11, 1, 12, 0, 0); // 2026-12-01 (outside window)
      const dayIn1 = Date.UTC(2026, 11, 18, 10, 0, 0); // 2026-12-18 (inside window)
      const dayIn2 = Date.UTC(2026, 11, 19, 15, 0, 0); // 2026-12-19 (inside window)

      // Outside window — must be excluded
      store.record({
        kind: "turn",
        createdAt: dayOld,
        primaryModel: "openrouter/primary-a",
        candidateModel: "openrouter/cand-b",
        status: "completed",
        primaryLatencyMs: 9000,
        candidateLatencyMs: 9000,
        primaryCostUsd: 9.99,
        candidateCostUsd: 9.99,
        primaryTools: ["web_search"],
        candidateTools: [],
        toolChoiceExactMatch: false,
        toolChoiceJaccard: 0,
        decisionMatch: false,
      });

      // Inside window: turn 1 (exact match)
      store.record({
        kind: "turn",
        createdAt: dayIn1,
        primaryModel: "openrouter/primary-a",
        candidateModel: "openrouter/cand-b",
        status: "completed",
        primaryLatencyMs: 1200,
        candidateLatencyMs: 800,
        primaryCostUsd: 0.02,
        candidateCostUsd: 0.01,
        primaryTools: ["memory_search"],
        candidateTools: ["memory_search"],
        candidateReplayedReads: 1,
        candidateMutations: [],
        toolChoiceExactMatch: true,
        toolChoiceJaccard: 1,
        decisionMatch: true,
      });

      // Inside window: turn 2 (divergence + mutation recorded)
      store.record({
        kind: "turn",
        createdAt: dayIn2,
        primaryModel: "openrouter/primary-a",
        candidateModel: "openrouter/cand-b",
        status: "completed",
        primaryLatencyMs: 1600,
        candidateLatencyMs: 1000,
        primaryCostUsd: 0.03,
        candidateCostUsd: 0.015,
        primaryTools: ["memory_search"],
        candidateTools: ["memory_search", "memory_save"],
        candidateReplayedReads: 1,
        candidateMutations: ["memory_save"],
        toolChoiceExactMatch: false,
        toolChoiceJaccard: 0.5,
        decisionMatch: false,
      });

      // Inside window: triage (action match)
      store.record({
        kind: "triage",
        createdAt: dayIn2 + 1000,
        primaryModel: "openrouter/primary-a",
        candidateModel: "openrouter/cand-b",
        status: "completed",
        primaryLatencyMs: 500,
        candidateLatencyMs: 300,
        primaryCostUsd: 0.004,
        candidateCostUsd: 0.002,
        primaryTriageAction: "notify_now",
        candidateTriageAction: "notify_now",
        primaryTriageUrgency: "high",
        candidateTriageUrgency: "high",
        triageActionMatch: true,
        triageUrgencyMatch: true,
        decisionMatch: true,
      });

      const report = buildShadowComparisonReport(store, {
        fromDay: "2026-12-18",
        toDay: "2026-12-20",
      });

      expect(report.overall.totalRuns).toBe(3);
      expect(report.overall.completedRuns).toBe(3);
      expect(report.overall.decisions.overallAgreementRate).toBeCloseTo(2 / 3, 6);
      expect(report.overall.decisions.turns.toolChoiceExactMatchRate).toBeCloseTo(0.5, 6);
      expect(report.overall.decisions.turns.toolChoiceJaccardMean).toBeCloseTo(0.75, 6);
      expect(report.overall.decisions.turns.totalReplayedReads).toBe(2);
      expect(report.overall.decisions.turns.totalMutationsRecorded).toBe(1);
      expect(report.overall.decisions.turns.topDivergences).toEqual([
        { primaryTools: "memory_search", candidateTools: "memory_search, memory_save", count: 1 },
      ]);
      expect(report.overall.decisions.triage.actionAgreementRate).toBe(1);
      expect(report.overall.cost.primaryTotalUsd).toBeCloseTo(0.054, 6);
      expect(report.overall.cost.candidateTotalUsd).toBeCloseTo(0.027, 6);
      expect(report.overall.cost.deltaUsd).toBeCloseTo(-0.027, 6);
      expect(report.overall.cost.deltaPct).toBeCloseTo(-50, 4);
      expect(report.overall.latency.primaryP50Ms).toBe(1200);
      expect(report.overall.latency.candidateP50Ms).toBe(800);

      const markdown = renderShadowComparisonMarkdown(report);
      expect(markdown).toContain("# Shadow Model Comparison Report");
      expect(markdown).toContain("2026-12-18 .. 2026-12-20 (UTC)");
      expect(markdown).toContain("openrouter/cand-b");
      expect(markdown).toContain("Top Tool-Choice Divergences");
      expect(markdown).toContain("Triage Action Comparison");

      // CLI arg parsing & execution
      const parsedArgs = parseShadowReportArgs([
        "--state-dir",
        dir,
        "--from",
        "2026-12-18",
        "--to",
        "2026-12-20",
        "--json",
      ]);
      expect(parsedArgs.fromDay).toBe("2026-12-18");
      expect(parsedArgs.toDay).toBe("2026-12-20");
      expect(parsedArgs.json).toBe(true);
      expect(
        runShadowReportCli(["--state-dir", dir, "--from", "2026-12-18", "--to", "2026-12-20"]),
      ).toBe(0);
    } finally {
      db.close();
    }
  });
});
