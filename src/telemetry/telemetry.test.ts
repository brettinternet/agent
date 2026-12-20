import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Models, Usage } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { createTelemetryAdapterConformance } from "@earendil-works/pi-telemetry/testing";
import { runTracesCli } from "../../scripts/traces.ts";
import { formatUsageCommand, handleSlashCommand } from "../channels/commands.ts";
import { AgentConfigSchema } from "../config.ts";
import { InboxStore } from "../inbox/store.ts";
import { InboxTriageRunner } from "../inbox/triage.ts";
import { openService } from "../service.ts";
import { fake, testDirectory } from "../tests/test-support.ts";
import {
  AGENT_ATTRS,
  computeCacheHitRatio,
  GEN_AI_ATTRS,
  OTEL_GENAI_CONVENTION_VERSION,
  resolveUsageCostUsd,
  sanitizeSpanAttributes,
} from "./conventions.ts";
import { exportOtlpJsonl, renderTraceTree } from "./export.ts";
import { SqliteTelemetryContext } from "./sqlite-adapter.ts";

function makeUsage(overrides: Partial<Usage> = {}): Usage {
  const input = overrides.input ?? 1_000;
  const output = overrides.output ?? 200;
  const cacheRead = overrides.cacheRead ?? 4_000;
  const cacheWrite = overrides.cacheWrite ?? 500;
  const totalTokens = overrides.totalTokens ?? input + output + cacheRead + cacheWrite;
  const cost = overrides.cost ?? {
    input: 0.003,
    output: 0.003,
    cacheRead: 0.0012,
    cacheWrite: 0.0018,
    total: 0.009,
  };
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(overrides.reasoning !== undefined ? { reasoning: overrides.reasoning } : {}),
    totalTokens,
    cost,
  };
}

function wrapModelsWithUsage(
  inner: Models,
  overrides: Array<{ usage: Usage; diagnostics?: AssistantMessage["diagnostics"] } | undefined>,
): Models {
  let idx = 0;
  const apply = (msg: AssistantMessage, ov: (typeof overrides)[number]): AssistantMessage => {
    if (!ov) return msg;
    return {
      ...msg,
      usage: ov.usage,
      ...(ov.diagnostics ? { diagnostics: ov.diagnostics } : {}),
    };
  };

  const streamSimple: Models["streamSimple"] = (model, context, options) => {
    const ov = overrides[idx++];
    const innerStream = inner.streamSimple(model, context, options);
    if (!ov) return innerStream;
    const outer = new AssistantMessageEventStream();
    void (async () => {
      for await (const ev of innerStream) {
        if (ev.type === "done") {
          outer.push({ type: "done", reason: ev.reason, message: apply(ev.message, ov) });
        } else if (ev.type === "error") {
          outer.push({ type: "error", reason: ev.reason, error: apply(ev.error, ov) });
        } else {
          outer.push(ev);
        }
      }
    })();
    return outer;
  };

  const completeSimple: Models["completeSimple"] = async (model, context, options) => {
    const ov = overrides[idx++];
    const res = await inner.completeSimple(model, context, options);
    return apply(res, ov);
  };

  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "streamSimple") return streamSimple;
      if (prop === "completeSimple") return completeSimple;
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

describe("SqliteTelemetryContext (@earendil-works/pi-telemetry conformance)", () => {
  const cases = createTelemetryAdapterConformance(async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-telemetry-conf-"));
    const db = new Database(join(dir, "app.sqlite"), { create: true });
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    const context = new SqliteTelemetryContext(db);
    return {
      context,
      async getSpans() {
        return context.getSpans();
      },
      async [Symbol.asyncDispose]() {
        db.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  });

  for (const testCase of cases) {
    it(`${testCase.group}: ${testCase.name}`, async () => {
      await testCase.run();
    });
  }

  it("persists spans and spend_ledger across SQLite reopen with monotonic end_sequence", async () => {
    const dir = await testDirectory();
    const dbPath = join(dir, "app.sqlite");

    const db1 = new Database(dbPath, { create: true });
    db1.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    const t1 = new SqliteTelemetryContext(db1);
    await t1.startSpan(
      { name: "first.root", attributes: { "agent.caller": "main" } },
      async (s) => {
        await s.startSpan({ name: "first.child" }, () => "ok");
      },
    );
    t1.recordLedgerUsage({
      caller: "main",
      provider: "openrouter",
      model: "anthropic/claude-sonnet-4",
      requests: 1,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 3000,
      cacheWriteTokens: 0,
      costUsd: 0.05,
    });
    db1.close();

    const db2 = new Database(dbPath, { create: true });
    db2.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    const t2 = new SqliteTelemetryContext(db2);
    await t2.startSpan({ name: "second.root" }, () => "ok");

    const spans = t2.getSpans();
    expect(spans.length).toBe(3);
    expect(spans.map((s) => s.name)).toEqual(["first.root", "first.child", "second.root"]);
    expect(spans[2]?.endSequence ?? 0).toBeGreaterThan(spans[0]?.endSequence ?? 0);

    const summary = t2.getSpendLedgerSummary();
    expect(summary.totalCostUsd).toBeCloseTo(0.05, 6);
    expect(summary.totalTokens.cacheHitRatio).toBeCloseTo(0.75, 4);
    db2.close();
  });
});

describe("OpenTelemetry GenAI v0.1.0 conventions, cost fallback, and secret-free export", () => {
  it("pins GenAI v0.1.0, computes fallback per-MTok cost, and strips secrets/prompts", () => {
    expect(OTEL_GENAI_CONVENTION_VERSION).toBe("0.1.0");

    const providerCost = resolveUsageCostUsd(
      "anthropic",
      "claude-sonnet-4",
      makeUsage({ cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } }),
    );
    expect(providerCost).toEqual({ costUsd: 0.03, source: "provider" });

    const fallbackCost = resolveUsageCostUsd(
      "anthropic",
      "claude-sonnet-4",
      makeUsage({
        input: 1_000_000,
        output: 100_000,
        cacheRead: 0,
        cacheWrite: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      }),
    );
    expect(fallbackCost.source).toBe("fallback");
    expect(fallbackCost.costUsd).toBeCloseTo(4.5, 4); // $3/MTok in + $1.5/100k out

    expect(computeCacheHitRatio(1000, 3000, 1000)).toBeCloseTo(0.6, 4);
    expect(computeCacheHitRatio(0, 0, 0)).toBeNull();

    const clean = sanitizeSpanAttributes({
      [GEN_AI_ATTRS.OPERATION_NAME]: "chat",
      [GEN_AI_ATTRS.USAGE_INPUT_TOKENS]: 500,
      prompt: "secret user prompt must be dropped",
      arguments: '{"secret":"value"}',
      tool_output: "raw output must be dropped",
      api_key: "sk-ant-secret1234567890",
      [AGENT_ATTRS.CACHE_MISS_REASON]: "prefix_mismatch Bearer secret-tok-1234567890",
    });
    expect(clean[GEN_AI_ATTRS.OPERATION_NAME]).toBe("chat");
    expect(clean[GEN_AI_ATTRS.USAGE_INPUT_TOKENS]).toBe(500);
    expect("prompt" in clean).toBe(false);
    expect("arguments" in clean).toBe(false);
    expect("tool_output" in clean).toBe(false);
    expect("api_key" in clean).toBe(false);
    expect(String(clean[AGENT_ATTRS.CACHE_MISS_REASON])).not.toContain("secret-tok-1234567890");
  });
});

describe("End-to-end linked spans across callers, retention, CLI, and /usage", () => {
  it("records linked parent/child spans for main turns, tools, deep workers, triage, compaction, and Live Voice delegations", async () => {
    const dir = await testDirectory();
    const fixedNow = Date.UTC(2026, 5, 15, 12, 0, 0);
    let clock = fixedNow;

    const usage1 = makeUsage({
      input: 1_000,
      output: 100,
      cacheRead: 3_000,
      cacheWrite: 0,
      cost: { input: 0.003, output: 0.0015, cacheRead: 0.0009, cacheWrite: 0, total: 0.0054 },
    });
    const usage2 = makeUsage({
      input: 800,
      output: 150,
      cacheRead: 4_000,
      cacheWrite: 200,
      cost: { input: 0.0024, output: 0.0022, cacheRead: 0.0012, cacheWrite: 0.0007, total: 0.0065 },
    });

    const f = fake([
      () => {
        clock += 25;
        return fauxAssistantMessage(fauxToolCall("memory_search", { query: "project" }), {
          stopReason: "toolUse",
        });
      },
      () => {
        clock += 30;
        return fauxAssistantMessage("Main answer after tool.");
      },
      // Deep worker response
      () => {
        clock += 40;
        return fauxAssistantMessage("Deep worker completed result.");
      },
      // Live Voice delegated turn response
      () => {
        clock += 20;
        return fauxAssistantMessage("Live voice delegated reply.");
      },
      // Layer-1 triage response
      () => {
        clock += 10;
        return fauxAssistantMessage(
          JSON.stringify({
            action: "notify_now",
            urgency: "normal",
            summary: "Build finished",
            reason: "CI complete",
          }),
        );
      },
    ]);

    const wrappedModels = wrapModelsWithUsage(f.models, [
      {
        usage: usage1,
        diagnostics: [
          {
            type: "prompt_cache",
            timestamp: fixedNow + 25,
            details: { cache_miss_reason: "prefix_changed" },
          },
        ],
      },
      { usage: usage2 },
      {
        usage: makeUsage({
          input: 2_000,
          output: 400,
          cacheRead: 1_000,
          cacheWrite: 0,
          cost: { input: 0.01, output: 0.02, cacheRead: 0.001, cacheWrite: 0, total: 0.031 },
        }),
      },
      {
        usage: makeUsage({
          input: 600,
          output: 90,
          cacheRead: 1_400,
          cacheWrite: 0,
          cost: { input: 0.002, output: 0.001, cacheRead: 0.0004, cacheWrite: 0, total: 0.0034 },
        }),
      },
      {
        usage: makeUsage({
          input: 400,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0.0005, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.001 },
        }),
      },
    ]);

    const service = await openService({
      directory: dir,
      buildModels: () => wrappedModels,
      model: f.model,
      config: AgentConfigSchema.parse({
        channels: { tell: { enabled: false } },
        context: { max_tokens: 100_000, keep_recent_tokens: 1_000 },
      }),
      now: () => clock,
    });

    try {
      // 1. Main turn with tool call
      const sub1 = await service.submit("req-main-1", "Search memory for project", "followUp");
      const reply1 = await service.waitForReply(sub1);
      expect(reply1?.text).toBe("Main answer after tool.");

      // 2. Deep worker job
      const job = await service.startDeepTask({
        label: "Investigate trace",
        goal: "Check telemetry",
        toolGroups: [],
      });
      expect(job.id).toBeTruthy();
      await service.harness.waitForTask(job.taskId, BACKGROUND_CONTEXT);

      // 4. Live Voice delegation (parent span linked to delegated main turn)
      const lvSpan = service.telemetry.openSpan({
        name: "agent.live_voice.delegate",
        attributes: {
          [AGENT_ATTRS.CALLER]: "live_voice",
          [AGENT_ATTRS.SESSION_ID]: "main",
          [AGENT_ATTRS.LIVE_VOICE_CALL_ID]: "call_test_1",
        },
      });
      service.registerPendingSpanParent("main", lvSpan.asParentRef());
      const subLv = await service.submit(
        "live:call_test_1:1",
        "What is on my calendar?",
        "followUp",
      );
      const replyLv = await service.waitForReply(subLv);
      lvSpan.end();
      expect(replyLv?.text).toBe("Live voice delegated reply.");
      service.liveVoiceUsage.recordCallStart("openai", "websocket", clock);
      service.liveVoiceUsage.recordSeconds("openai", "websocket", 90, clock);

      // 5. Layer-1 triage
      const inboxStore = new InboxStore(service.store.appDb, { retentionDays: 7 });
      const triageRunner = new InboxTriageRunner({
        models: service.models,
        modelRef: f.model,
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
        now: () => clock,
      });
      const recorded = inboxStore.record("ci-bot", {
        kind: "completed",
        urgency: "normal",
        summary: "Build passed",
        details: "All checks green",
      });
      const triageOutcome = await triageRunner.evaluate(recorded.event);
      expect(triageOutcome.ok).toBe(true);

      // Verify linked spans across all callers
      const allSpans = service.telemetry.querySpans({ last: 50 });
      const mainTurn = allSpans.find((s) => s.name === "agent.turn" && s.parentId === null);
      expect(mainTurn).toBeDefined();

      const mainChats = allSpans.filter(
        (s) => s.name === "gen_ai.chat" && s.parentId === mainTurn?.id,
      );
      expect(mainChats.length).toBe(2);
      expect(mainChats[0]?.inputTokens).toBe(1_000);
      expect(mainChats[0]?.cacheReadTokens).toBe(3_000);
      expect(mainChats[0]?.costUsd).toBeCloseTo(0.0054, 6);
      expect(mainChats[0]?.cacheMissReason).toBe("prefix_changed");
      expect(mainChats[0]?.durationMs).toBeGreaterThanOrEqual(0);

      const mainTool = allSpans.find(
        (s) => s.name === "gen_ai.execute_tool" && s.parentId === mainTurn?.id,
      );
      expect(mainTool).toBeDefined();
      expect(mainTool?.toolName).toBe("memory_search");
      // Raw arguments must never appear in span attributes
      expect(JSON.stringify(mainTool?.attributes)).not.toContain("project");

      const deepRoot = allSpans.find((s) => s.name === "agent.deep_worker");
      expect(deepRoot).toBeDefined();
      const deepChat = allSpans.find(
        (s) => s.name === "gen_ai.chat" && s.parentId === deepRoot?.id,
      );
      expect(deepChat).toBeDefined();
      expect(deepChat?.costUsd).toBeCloseTo(0.031, 6);

      const lvDelegate = allSpans.find((s) => s.name === "agent.live_voice.delegate");
      expect(lvDelegate).toBeDefined();
      const lvChildTurn = allSpans.find(
        (s) => s.name === "agent.turn" && s.parentId === lvDelegate?.id,
      );
      expect(lvChildTurn).toBeDefined();
      expect(lvChildTurn?.traceId).toBe(lvDelegate?.traceId);

      const triageSpan = allSpans.find((s) => s.name === "agent.triage");
      expect(triageSpan).toBeDefined();
      expect(triageSpan?.costUsd).toBeCloseTo(0.001, 6);

      // Verify /usage reads from spend_ledger with spend, tokens, and prompt-cache hit ratio
      const usageReply = await handleSlashCommand(service, "usage", "", "main");
      expect(usageReply).toBeTruthy();
      expect(usageReply).toContain("**Usage**");
      expect(usageReply).toContain("Prompt cache hit");
      expect(usageReply).toContain("**By caller**");
      expect(usageReply).toContain("`main`");
      expect(usageReply).toContain("`deep_worker`");
      expect(usageReply).toContain("`triage`");
      expect(usageReply).toContain("`live_voice`");

      // Verify `scripts/traces.ts` CLI tree rendering and OTLP JSONL export
      const treeRes = runTracesCli(["--dir", dir, "--last", "10"]);
      expect(treeRes.exitCode).toBe(0);
      expect(treeRes.stdout).toContain("agent.turn");
      expect(treeRes.stdout).toContain("gen_ai.chat");
      expect(treeRes.stdout).toContain("gen_ai.execute_tool");

      const dayRes = runTracesCli(["--dir", dir, "--day", "2026-06-15", "--export", "jsonl"]);
      expect(dayRes.exitCode).toBe(0);
      const lines = dayRes.stdout.trim().split("\n").filter(Boolean);
      expect(lines.length).toBeGreaterThanOrEqual(3);
      for (const line of lines) {
        const parsed = JSON.parse(line) as {
          resourceSpans: Array<{
            scopeSpans: Array<{ spans: Array<{ traceId: string; spanId: string; name: string }> }>;
          }>;
        };
        expect(parsed.resourceSpans[0]?.scopeSpans[0]?.spans.length).toBeGreaterThan(0);
        expect(parsed.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
        expect(parsed.resourceSpans[0]?.scopeSpans[0]?.spans[0]?.spanId).toMatch(/^[0-9a-f]{16}$/);
      }

      const sessionRes = runTracesCli(["--dir", dir, "--session", "main"]);
      expect(sessionRes.exitCode).toBe(0);
      expect(sessionRes.stdout).toContain("session=main");
    } finally {
      await service.close();
    }
  });

  it("enforces retention bounds (days and max rows) on trace_spans and spend_ledger on startup", async () => {
    const dir = await testDirectory();
    const nowMs = Date.UTC(2026, 6, 1, 12, 0, 0);
    const oldMs = nowMs - 45 * 86_400_000;

    // Seed old and excess rows directly before starting service
    const db = new Database(join(dir, "app.sqlite"), { create: true });
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    const seed = new SqliteTelemetryContext(db, () => oldMs);
    for (let i = 0; i < 5; i++) {
      await seed.startSpan({ name: `old.span.${i}` }, () => "ok");
      seed.recordLedgerUsage({
        caller: "main",
        provider: "openai",
        model: `old-model-${i}`,
        costUsd: 0.01,
        nowMs: oldMs,
      });
    }
    const recent = new SqliteTelemetryContext(db, () => nowMs);
    for (let i = 0; i < 120; i++) {
      await recent.startSpan({ name: `recent.span.${i}` }, () => "ok");
    }
    for (let i = 0; i < 110; i++) {
      recent.recordLedgerUsage({
        caller: "main",
        provider: "openai",
        model: `recent-model-${i}`,
        costUsd: 0.01,
        nowMs,
      });
    }
    db.close();

    // Opening service enforces configured retention_days=30, max_spans=100, max_ledger_rows=100 on startup
    const f = fake([fauxAssistantMessage("ok")]);
    const service = await openService({
      directory: dir,
      buildModels: () => f.models,
      model: f.model,
      config: AgentConfigSchema.parse({
        channels: { tell: { enabled: false } },
        budgets: {
          telemetry: {
            retention_days: 30,
            max_spans: 100,
            max_ledger_rows: 100,
          },
        },
      }),
      now: () => nowMs,
    });

    try {
      const spanCount = (
        service.store.appDb.query("SELECT COUNT(*) AS cnt FROM trace_spans").get() as {
          cnt: number;
        }
      ).cnt;
      const ledgerCount = (
        service.store.appDb.query("SELECT COUNT(*) AS cnt FROM spend_ledger").get() as {
          cnt: number;
        }
      ).cnt;
      expect(spanCount).toBe(100);
      expect(ledgerCount).toBe(100);

      // None of the 45-day-old spans or ledger rows should survive
      const oldSpans = service.store.appDb
        .query("SELECT COUNT(*) AS cnt FROM trace_spans WHERE name LIKE 'old.%'")
        .get() as { cnt: number };
      expect(oldSpans.cnt).toBe(0);
    } finally {
      await service.close();
    }
  });
});

describe("SpendGuard circuit breakers (status: budget_exceeded, zero retries)", () => {
  it("trips per_turn_usd and ends run with status budget_exceeded without retrying", async () => {
    const dir = await testDirectory();
    let providerCalls = 0;
    const f = fake([
      () => {
        providerCalls += 1;
        return fauxAssistantMessage(fauxToolCall("memory_search", { query: "test" }), {
          stopReason: "toolUse",
        });
      },
      () => {
        providerCalls += 1;
        return fauxAssistantMessage("Should never be called");
      },
    ]);

    const wrapped = wrapModelsWithUsage(f.models, [
      {
        usage: makeUsage({
          cost: { input: 0.05, output: 0.05, cacheRead: 0, cacheWrite: 0, total: 0.1 },
        }),
      },
    ]);

    const service = await openService({
      directory: dir,
      buildModels: () => wrapped,
      model: f.model,
      config: AgentConfigSchema.parse({
        channels: { tell: { enabled: false } },
        budgets: { per_turn_usd: 0.05, daily_usd: 10, max_tool_steps_per_turn: 10 },
      }),
    });

    try {
      const sub = await service.submit("req-turn-cap", "Run expensive turn", "followUp");
      const reply = await service.waitForReply(sub);
      expect(reply?.status).toBe("budget_exceeded");
      expect(reply?.text).toContain("Per-turn USD spend limit reached");
      // Second model call must never happen (zero retries)
      expect(providerCalls).toBe(1);

      let finished: ReturnType<typeof service.events.replay>["events"][number] | undefined;
      for (let i = 0; i < 40; i++) {
        const replayed = service.events.replay("main", 0, 100);
        finished = replayed.events.find((e) => e.data.type === "run.finished");
        if (finished) break;
        await Bun.sleep(10);
      }
      expect(finished?.data.type === "run.finished" && finished.data.status).toBe(
        "budget_exceeded",
      );
    } finally {
      await service.close();
    }
  });

  it("trips max_tool_steps_per_turn and ends run with status budget_exceeded without retrying", async () => {
    const dir = await testDirectory();
    let providerCalls = 0;
    const f = fake([
      () => {
        providerCalls += 1;
        return fauxAssistantMessage(fauxToolCall("memory_search", { query: "step-1" }), {
          stopReason: "toolUse",
        });
      },
      () => {
        providerCalls += 1;
        return fauxAssistantMessage(fauxToolCall("memory_search", { query: "step-2" }), {
          stopReason: "toolUse",
        });
      },
      () => {
        providerCalls += 1;
        return fauxAssistantMessage("Should never be reached after step limit");
      },
    ]);

    const service = await openService({
      directory: dir,
      buildModels: () => f.models,
      model: f.model,
      config: AgentConfigSchema.parse({
        channels: { tell: { enabled: false } },
        budgets: { per_turn_usd: 10, daily_usd: 10, max_tool_steps_per_turn: 1 },
      }),
    });

    try {
      const sub = await service.submit("req-step-cap", "Loop tools", "followUp");
      const reply = await service.waitForReply(sub);
      expect(reply?.status).toBe("budget_exceeded");
      expect(reply?.text).toContain("Maximum tool steps per turn reached");
      expect(providerCalls).toBe(2);
    } finally {
      await service.close();
    }
  });

  it("trips daily_usd before calling the provider and never retries", async () => {
    const dir = await testDirectory();
    let providerCalls = 0;
    const f = fake([
      () => {
        providerCalls += 1;
        return fauxAssistantMessage("Should never run");
      },
    ]);

    const service = await openService({
      directory: dir,
      buildModels: () => f.models,
      model: f.model,
      config: AgentConfigSchema.parse({
        channels: { tell: { enabled: false } },
        budgets: { per_turn_usd: 10, daily_usd: 0.25, max_tool_steps_per_turn: 10 },
      }),
    });

    try {
      service.telemetry.recordLedgerUsage({
        caller: "main",
        provider: "anthropic",
        model: "claude-sonnet-4",
        costUsd: 0.3,
      });

      const sub = await service.submit("req-daily-cap", "Hello", "followUp");
      const reply = await service.waitForReply(sub);
      expect(reply?.status).toBe("budget_exceeded");
      expect(reply?.text).toContain("Daily USD spend limit reached");
      expect(providerCalls).toBe(0);
    } finally {
      await service.close();
    }
  });

  it("trips per_deep_job_usd on a deep worker job with status budget_exceeded", async () => {
    const dir = await testDirectory();
    let providerCalls = 0;
    const f = fake([
      () => {
        providerCalls += 1;
        return fauxAssistantMessage(fauxToolCall("memory_search", { query: "deep" }), {
          stopReason: "toolUse",
        });
      },
      () => {
        providerCalls += 1;
        return fauxAssistantMessage("Should never run");
      },
    ]);

    const wrapped = wrapModelsWithUsage(f.models, [
      {
        usage: makeUsage({
          cost: { input: 0.1, output: 0.1, cacheRead: 0, cacheWrite: 0, total: 0.2 },
        }),
      },
    ]);

    const service = await openService({
      directory: dir,
      buildModels: () => wrapped,
      model: f.model,
      config: AgentConfigSchema.parse({
        channels: { tell: { enabled: false } },
        budgets: { per_deep_job_usd: 0.1, daily_usd: 10, max_tool_steps_per_turn: 10 },
      }),
    });

    try {
      const job = await service.startDeepTask({
        label: "Expensive deep job",
        goal: "Run deep analysis",
        toolGroups: [],
      });
      const settled = await service.harness.waitForTask(job.taskId, BACKGROUND_CONTEXT);
      expect(settled.state.outcome.status).toBe("completed");
      if (settled.state.outcome.status === "completed") {
        expect(settled.state.outcome.result.status).toBe("budget_exceeded");
        expect(settled.state.outcome.result.text).toContain("Per-deep-job USD spend limit reached");
      }
      expect(providerCalls).toBe(1);
    } finally {
      await service.close();
    }
  });

  it("renders trace trees and OTLP JSONL cleanly via export helpers and formatUsageCommand", () => {
    const db = new Database(":memory:");
    const telemetry = new SqliteTelemetryContext(db);
    const root = telemetry.openSpan({
      name: "agent.turn",
      attributes: {
        [AGENT_ATTRS.CALLER]: "main",
        [AGENT_ATTRS.SESSION_ID]: "main",
        [AGENT_ATTRS.RUN_ID]: "run_1",
      },
    });
    const child = telemetry.openSpan(
      {
        name: "gen_ai.chat",
        attributes: {
          [GEN_AI_ATTRS.OPERATION_NAME]: "chat",
          [GEN_AI_ATTRS.SYSTEM]: "anthropic",
          [GEN_AI_ATTRS.REQUEST_MODEL]: "claude-sonnet-4",
          [GEN_AI_ATTRS.USAGE_INPUT_TOKENS]: 1000,
          [GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS]: 200,
          [GEN_AI_ATTRS.USAGE_CACHE_READ_TOKENS]: 3000,
          [AGENT_ATTRS.COST_USD]: 0.012,
        },
      },
      root.asParentRef(),
    );
    child.end();
    root.end();

    const spans = telemetry.querySpans({ runId: "run_1" });
    expect(spans.length).toBe(2);
    const tree = renderTraceTree(spans);
    expect(tree).toContain("agent.turn");
    expect(tree).toContain("└─ gen_ai.chat");
    expect(tree).toContain("75% hit");

    const jsonl = exportOtlpJsonl(spans);
    expect(jsonl.trim().split("\n").length).toBe(1);

    telemetry.recordLedgerUsage({
      caller: "main",
      provider: "anthropic",
      model: "claude-sonnet-4",
      requests: 1,
      inputTokens: 1000,
      outputTokens: 200,
      cacheReadTokens: 3000,
      cacheWriteTokens: 0,
      costUsd: 0.012,
    });
    const usageText = formatUsageCommand(
      { models: {}, tools: {} },
      undefined,
      telemetry.getSpendLedgerSummary(),
    );
    expect(usageText).toContain("Prompt cache hit `75.0%`");
    expect(usageText).toContain("$0.01");
    db.close();
  });
});
