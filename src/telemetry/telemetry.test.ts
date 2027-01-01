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
import type {
  LiveProviderEvent,
  LiveProviderSession,
  LiveVoiceProvider,
} from "@unharness/live-voice";
import { IdempotencyStore, UspSessionHub } from "@unharness/protocol/server";
import { runTracesCli } from "../../scripts/traces.ts";
import { formatCost, formatUsageCommand, handleSlashCommand } from "../channels/commands.ts";
import { UnharnessLiveVoiceManager } from "../channels/unharness/live-voice.ts";
import type { UspSessionRuntime } from "../channels/unharness/streams.ts";
import { AgentConfigSchema } from "../config.ts";
import { InboxStore } from "../inbox/store.ts";
import { InboxTriageRunner } from "../inbox/triage.ts";
import { openService } from "../service.ts";
import { generateSessionTitle } from "../sessions.ts";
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
import { buildUsageSummary } from "./usage-summary.ts";

function summarizeLedger(db: Database) {
  return buildUsageSummary({
    db,
    days: 1,
    retentionDays: 30,
    nowMs: Date.now(),
    sessions: new Map(),
    redactor: { restrictedHosts: new Set() },
    budgets: [],
  });
}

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

    const totals = summarizeLedger(db2).totals ?? {};
    expect(totals.cost_usd ?? 0).toBeCloseTo(0.05, 6);
    expect(
      computeCacheHitRatio(
        totals.input_tokens ?? 0,
        totals.cache_read_tokens ?? 0,
        totals.cache_write_tokens ?? 0,
      ),
    ).toBeCloseTo(0.75, 4);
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
  it("records linked parent/child spans from production paths for main turns, tools, MCP calls, deep workers, triage, compaction, and Live Voice delegations", async () => {
    const dir = await testDirectory();
    const fixedNow = Date.UTC(2026, 5, 15, 12, 0, 0);
    let clock = fixedNow;

    // Minimal local HTTP MCP server for exercising the real MCP bridge -> ToolTask span path.
    const mcpServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        if (req.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
        const body = (await req.json()) as {
          id?: number | string;
          method: string;
          params?: { name?: string };
        };
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id: body.id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "demo-mcp", version: "1.0.0" },
              },
            },
            { headers: { "mcp-session-id": "mcp-sess-1" } },
          );
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "ping",
                  description: "Ping demo MCP server",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          });
        }
        if (body.method === "tools/call" && body.params?.name === "ping") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "pong" }] },
          });
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          error: { code: -32601, message: "unknown" },
        });
      },
    });
    const mcpUrl = `http://127.0.0.1:${mcpServer.port}/mcp`;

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
      // 1a. Main turn calls built-in memory_search + bridged MCP tool mcp_demo_ping
      () => {
        clock += 25;
        return fauxAssistantMessage(
          [fauxToolCall("memory_search", { query: "project" }), fauxToolCall("mcp_demo_ping", {})],
          { stopReason: "toolUse" },
        );
      },
      // 1b. Main turn final answer (long enough to exceed keep_recent_tokens=1000 for compaction)
      () => {
        clock += 30;
        return fauxAssistantMessage(
          `Main answer after tool and MCP. ${"Telemetry span verification context. ".repeat(140)}`,
        );
      },
      // 2. Deep worker response
      () => {
        clock += 40;
        return fauxAssistantMessage("Deep worker completed result.");
      },
      // 3. Live Voice delegated turn response (submitted by real UnharnessLiveVoiceManager)
      () => {
        clock += 20;
        return fauxAssistantMessage(
          `Live voice delegated reply. ${"Calendar availability details. ".repeat(140)}`,
        );
      },
      // 4. Compaction summary response (invoked by real CompactionTask.beforeCompact)
      () => {
        clock += 15;
        return fauxAssistantMessage(
          "## Goal\nContinue testing telemetry spans.\n\n## Critical Context\n- MCP ping succeeded.",
        );
      },
      // 5. Layer-1 triage response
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
      // 6. Isolated schedule run (billed to main)
      () => {
        clock += 10;
        return fauxAssistantMessage("Nightly check: all green.");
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
          input: 900,
          output: 120,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0.0012, output: 0.0008, cacheRead: 0, cacheWrite: 0, total: 0.002 },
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
      {
        usage: makeUsage({
          input: 300,
          output: 40,
          cacheRead: 0,
          cacheWrite: 0,
          cost: { input: 0.002, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.004 },
        }),
      },
    ]);

    let service: Awaited<ReturnType<typeof openService>> | null = null;
    try {
      const svc = await openService({
        directory: dir,
        buildModels: () => wrappedModels,
        model: f.model,
        config: AgentConfigSchema.parse({
          channels: { tell: { enabled: false } },
          context: { max_tokens: 100_000, keep_recent_tokens: 1_000 },
          extensions: {
            demo: {
              type: "mcp_remote",
              enabled: true,
              transport: "http",
              url: mcpUrl,
              allow_insecure_local: true,
              allow_tools: ["ping"],
              auto_allow_tools: ["ping"],
            },
          },
        }),
        now: () => clock,
      });
      service = svc;

      // 1. Main turn with built-in tool call + real MCP bridge tool call
      const sub1 = await svc.submit(
        "req-main-1",
        "Search memory for project and ping demo MCP",
        "followUp",
      );
      const reply1 = await svc.waitForReply(sub1);
      expect(reply1?.text).toContain("Main answer after tool and MCP.");

      // 2. Deep worker job
      const job = await svc.startDeepTask({
        label: "Investigate trace",
        goal: "Check telemetry",
        toolGroups: [],
      });
      expect(job.id).toBeTruthy();
      await svc.harness.waitForTask(job.taskId, BACKGROUND_CONTEXT);

      // 3. Live Voice delegation through the real UnharnessLiveVoiceManager production path
      const lvListeners = new Set<(event: LiveProviderEvent) => void>();
      let lvSessionRef: LiveProviderSession | null = null;
      const mockLvProvider: LiveVoiceProvider = {
        id: "openai",
        transports: ["websocket"],
        async startWebSocketCall() {
          const session: LiveProviderSession = {
            onEvent(listener) {
              lvListeners.add(listener);
              return () => lvListeners.delete(listener);
            },
            appendContext() {},
            async close() {},
          };
          lvSessionRef = session;
          return {
            providerCallId: "prov_call_1",
            session,
            audioSink: {
              write() {},
              flush() {},
              close() {},
            },
            audioStream: (async function* () {})(),
            sampleRate: 24_000,
            encoding: "pcm16",
          };
        },
      };

      const hub = new UspSessionHub({ now: () => clock });
      const log = hub.createSession({ id: "main", title: "Main", default: true, epoch: "ep_1" });
      const lvRuntime: UspSessionRuntime = { log, queuedMessages: [], pendingRunStarts: new Set() };
      let delegatedWaitPromise: Promise<unknown> | null = null;
      const lvManager = new UnharnessLiveVoiceManager({
        liveVoiceConfig: AgentConfigSchema.parse({
          channels: { unharness: { live_voice: { enabled: true } } },
        }).channels.unharness.live_voice,
        liveVoiceProvider: mockLvProvider,
        liveMeteringIntervalMs: null,
        maxAttachmentBytes: 1024 * 1024,
        defaultBusyMode: "follow_up",
        soulPrompt: "SOUL",
        restrictedHosts: new Set(),
        idempotency: new IdempotencyStore({ now: () => clock }),
        getAllowedOrigins: () => ["https://app.example.com"],
        readJsonBody: async (req) => ({ ok: true as const, data: await req.json() }),
        getSessionRuntime: (sid) => (sid === "main" ? lvRuntime : null),
        isSessionBusy: () => false,
        releaseRunStart: () => {},
        markEmittedRequestId: () => {},
        emitDurableEvent: () => {},
        putArtifact: async () => ({ id: "art_1", etag: "etag_1" }),
        acknowledgeEscalations: async () => {},
        checkLiveVoiceDailyBudget: (nowMs, channelCapMinutes) =>
          svc.spendGuard.checkLiveVoiceDailyMinutes(
            svc.liveVoiceUsage.getDailySeconds(nowMs),
            nowMs,
            channelCapMinutes,
          ),
        recordLiveVoiceCallStart: (provider, transport, nowMs) =>
          svc.liveVoiceUsage.recordCallStart(provider, transport, nowMs),
        recordLiveVoiceSeconds: (provider, transport, deltaSeconds, nowMs) =>
          svc.liveVoiceUsage.recordSeconds(provider, transport, deltaSeconds, nowMs),
        openDelegateSpan: (attributes) =>
          svc.telemetry.openSpan({ name: "agent.live_voice.delegate", attributes }),
        registerPendingSpanParent: (sid, parent) => svc.registerPendingSpanParent(sid, parent),
        submitAndWait: async ({ requestId, content, whenBusy, sessionId }) => {
          const sub = await svc.submit(requestId, content, whenBusy, { sessionId });
          const wait = () => svc.waitForReply(sub);
          const p = wait();
          delegatedWaitPromise = p;
          return { wait: () => p };
        },
        stopSession: async () => {},
        answerQuestion: () => ({ ok: false }),
        countPendingApprovals: () => 0,
        now: () => clock,
      });

      const createCallRes = await lvManager.handleCreateCall(
        "main",
        new Request("http://localhost/sessions/main/live/calls", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            transport: "websocket",
            idempotency_key: "01900000-0000-7000-8000-000000000001",
          }),
        }),
        "dev_1",
      );
      expect(createCallRes.status).toBe(201);
      expect(lvSessionRef).not.toBeNull();
      const createdCall = (await createCallRes.json()) as { call_id: string };
      for (const listener of lvListeners) {
        listener({
          type: "input_transcript",
          text: "What is on my calendar?",
          finalized: true,
          turnId: "lv_turn_1",
        });
        listener({
          type: "action",
          action: { kind: "delegate", task: "What is on my calendar?" },
          turnId: "lv_turn_1",
        });
      }
      // Wait for LiveCallController's async delegation to submit and finish.
      for (let i = 0; i < 50 && !delegatedWaitPromise; i++) {
        await Bun.sleep(5);
      }
      expect(delegatedWaitPromise).not.toBeNull();
      const lvReply = (await delegatedWaitPromise) as { text?: string } | null;
      expect(lvReply?.text).toContain("Live voice delegated reply.");
      await lvManager.handleEndCall("main", createdCall.call_id);
      service.liveVoiceUsage.recordSeconds("openai", "websocket", 90, clock, 0.15);

      // 4. Production compaction path via service.compactContext() -> CompactionTask.beforeCompact
      const compactRes = await service.compactContext("Summarize earlier telemetry turns", "main");
      expect(compactRes.compacted).toBe(true);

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

      // Verify linked spans across ALL production callers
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

      const mainTools = allSpans.filter(
        (s) => s.name === "gen_ai.execute_tool" && s.parentId === mainTurn?.id,
      );
      const memoryTool = mainTools.find((s) => s.toolName === "memory_search");
      expect(memoryTool).toBeDefined();
      // Raw arguments must never appear in span attributes
      expect(JSON.stringify(memoryTool?.attributes)).not.toContain("project");

      // MCP tool span produced by real openMcpBridge -> ToolTask path
      const mcpTool = mainTools.find((s) => s.toolName === "mcp_demo_ping");
      expect(mcpTool).toBeDefined();
      expect(mcpTool?.status.status).toBe("ok");

      const deepRoot = allSpans.find((s) => s.name === "agent.deep_worker");
      expect(deepRoot).toBeDefined();
      const deepChat = allSpans.find(
        (s) => s.name === "gen_ai.chat" && s.parentId === deepRoot?.id,
      );
      expect(deepChat).toBeDefined();
      expect(deepChat?.costUsd).toBeCloseTo(0.031, 6);

      // Live Voice delegation span produced by real UnharnessLiveVoiceManager
      const lvDelegate = allSpans.find((s) => s.name === "agent.live_voice.delegate");
      expect(lvDelegate).toBeDefined();
      expect(lvDelegate?.caller).toBe("live_voice");
      expect(lvDelegate?.attributes[AGENT_ATTRS.LIVE_VOICE_CALL_ID]).toBe(createdCall.call_id);
      const lvChildTurn = allSpans.find(
        (s) => s.name === "agent.turn" && s.parentId === lvDelegate?.id,
      );
      expect(lvChildTurn).toBeDefined();
      expect(lvChildTurn?.traceId).toBe(lvDelegate?.traceId);

      // Compaction span produced by real CompactionTask.beforeCompact
      const compactionSpan = allSpans.find((s) => s.name === "agent.compaction");
      expect(compactionSpan).toBeDefined();
      expect(compactionSpan?.caller).toBe("compaction");
      expect(compactionSpan?.sessionId).toBe("main");
      expect(compactionSpan?.costUsd).toBeCloseTo(0.002, 6);
      expect(compactionSpan?.inputTokens).toBe(900);

      const triageSpan = allSpans.find((s) => s.name === "agent.triage");
      expect(triageSpan).toBeDefined();
      expect(triageSpan?.costUsd).toBeCloseTo(0.001, 6);

      // 6. Isolated schedule run, attributed to main by resolveConversationMeta
      const schedule = await service.createSchedule({
        id: "nightly_check",
        label: "Nightly check",
        goal: "Check telemetry health.",
        schedule: { kind: "interval", everyMinutes: 1_440 },
        quietIfNothing: false,
      });
      const scheduleRun = await service.runScheduleNow(schedule.id);
      await service.harness.waitForTask(scheduleRun.taskId, BACKGROUND_CONTEXT);

      // Shared usage summary: ledger sections equal spend_ledger; session rows plus `other`
      // add up to trace_spans; budgets match SpendGuard.
      const day = "2026-06-15";
      const db = service.store.appDb;
      const summary = service.getUsageSummary(1);
      expect([summary.from, summary.to]).toEqual([day, day]);
      const group = (dimension: string) =>
        summary.groups?.find((g) => g.dimension === dimension)?.rows ?? [];
      const ledgerTotal = db
        .query(
          "SELECT SUM(cost_usd) AS cost, SUM(input_tokens) AS input, SUM(requests) AS requests FROM spend_ledger WHERE utc_day = ?1",
        )
        .get(day) as { cost: number; input: number; requests: number };
      expect(summary.totals?.cost_usd).toBeCloseTo(ledgerTotal.cost, 9);
      expect(summary.totals?.input_tokens).toBe(ledgerTotal.input);
      expect(summary.totals?.requests).toBe(ledgerTotal.requests);
      expect(summary.days?.[0]?.cost_usd).toBeCloseTo(ledgerTotal.cost, 9);
      const ledgerBy = (keyExpr: string) =>
        (
          db
            .query(
              `SELECT ${keyExpr} AS key, SUM(cost_usd) AS cost, SUM(input_tokens) AS input, SUM(duration_seconds) AS seconds
               FROM spend_ledger WHERE utc_day = ?1 AND ${keyExpr} != '' GROUP BY key ORDER BY key`,
            )
            .all(day) as Array<{ key: string; cost: number; input: number; seconds: number }>
        ).map((r) => [r.key, Number(r.cost.toFixed(9)), r.input, r.seconds]);
      const groupRows = (dimension: string) =>
        group(dimension)
          .map((r) => [
            r.key,
            Number((r.cost_usd ?? 0).toFixed(9)),
            r.input_tokens,
            r.duration_seconds ?? 0,
          ])
          .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      expect(groupRows("caller")).toEqual(ledgerBy("caller"));
      expect(groupRows("model")).toEqual(
        ledgerBy(
          "CASE WHEN provider != '' AND model != '' THEN provider || '/' || model ELSE provider || model END",
        ),
      );

      const spanTotal = db
        .query(
          "SELECT SUM(cost_usd) AS cost, SUM(input_tokens) AS input FROM trace_spans WHERE utc_day = ?1",
        )
        .get(day) as { cost: number; input: number };
      const sessionRows = group("session");
      expect(sessionRows.reduce((sum, r) => sum + (r.cost_usd ?? 0), 0)).toBeCloseTo(
        spanTotal.cost,
        9,
      );
      expect(sessionRows.reduce((sum, r) => sum + (r.input_tokens ?? 0), 0)).toBe(spanTotal.input);
      expect(sessionRows.map((r) => r.key).sort()).toEqual(["main", "other"]);
      const mainRow = sessionRows.find((r) => r.key === "main");
      expect(mainRow?.label).toBe(service.getSession("main")?.title);
      // main = its turns (0.0054 + 0.0065), deep worker (0.031), Live Voice turn (0.0034),
      // compaction (0.002), and the isolated schedule (0.004); triage (0.001) has no session.
      expect(mainRow?.cost_usd).toBeCloseTo(0.0523, 9);
      expect(sessionRows.find((r) => r.key === "other")?.cost_usd).toBeCloseTo(0.001, 9);
      const toolRows = group("tool");
      expect(toolRows.find((r) => r.key === "memory_search")?.calls).toBe(1);
      expect(toolRows.find((r) => r.key === "mcp_demo_ping")?.p95_ms).toBeGreaterThanOrEqual(0);

      const budgets = new Map(summary.budgets?.map((b) => [b.key, b]));
      const dailyUsd = budgets.get("daily_usd");
      expect(dailyUsd?.limit).toBe(service.spendGuard.getBudgets().daily_usd);
      expect(dailyUsd?.used).toBeCloseTo(
        (dailyUsd?.limit ?? 0) - (service.spendGuard.getRemainingDailyBudgetUsd() ?? 0),
        6,
      );
      expect(dailyUsd?.resets_at).toBe("2026-06-16T00:00:00.000Z");
      const liveVoice = budgets.get("live_voice_daily_minutes");
      expect(liveVoice?.limit).toBe(service.spendGuard.getBudgets().live_voice_daily_minutes * 60);
      expect(liveVoice?.used).toBe(service.liveVoiceUsage.getDailySeconds(clock));

      // Verify /usage reads from spend_ledger with spend, tokens, and prompt-cache hit ratio
      const usageReply = await handleSlashCommand(service, "usage", "", "main");
      expect(usageReply).toBeTruthy();
      expect(usageReply).toContain("**Usage**");
      expect(usageReply).toContain("% hit)");
      expect(usageReply).toContain("**By caller**");
      expect(usageReply).toContain("`main`");
      expect(usageReply).toContain("`deep_worker`");
      expect(usageReply).toContain("`compaction`");
      expect(usageReply).toContain("`triage`");
      expect(usageReply).toContain("`live_voice`");
      // Live Voice minutes and estimated per-model USD share one ledger row.
      const liveVoiceModel = group("model").find((r) => r.key === "openai/websocket");
      expect(liveVoiceModel?.cost_usd).toBeCloseTo(0.15, 9);
      expect(liveVoiceModel?.duration_seconds).toBeGreaterThanOrEqual(90);
      expect(usageReply).toMatch(/`openai\/websocket` — \*\*\$0\.15\*\* · `[^`]+`/);
      expect(usageReply).toContain("2026-06-09 → 2026-06-15 UTC");
      expect(usageReply).toContain("**By session**\n");
      expect(await handleSlashCommand(service, "usage", "today", "main")).toStartWith(
        `**Usage** — **${formatCost(ledgerTotal.cost)}** · 2026-06-15 UTC`,
      );
      expect(await handleSlashCommand(service, "usage", "30d", "main")).toContain(
        "2026-05-17 → 2026-06-15 UTC",
      );
      expect(await handleSlashCommand(service, "usage", "90d", "main")).toBe(
        "Usage: `/usage [today|7d|30d]` (default `7d`).",
      );

      // Verify `scripts/traces.ts` CLI tree rendering and OTLP JSONL export
      const treeRes = runTracesCli(["--dir", dir, "--last", "10"]);
      expect(treeRes.exitCode).toBe(0);
      expect(treeRes.stdout).toContain("agent.turn");
      expect(treeRes.stdout).toContain("gen_ai.chat");
      expect(treeRes.stdout).toContain("gen_ai.execute_tool");
      expect(treeRes.stdout).toContain("mcp_demo_ping");

      const dayRes = runTracesCli(["--dir", dir, "--day", "2026-06-15", "--export", "jsonl"]);
      expect(dayRes.exitCode).toBe(0);
      const lines = dayRes.stdout.trim().split("\n").filter(Boolean);
      expect(lines.length).toBeGreaterThanOrEqual(4);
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
      if (service) await service.close();
      mcpServer.stop(true);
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

describe("Usage summary", () => {
  const nowMs = Date.UTC(2026, 11, 25, 12, 0, 0);

  it("collapses restricted tool names and labels and folds unlisted or sessionless spans into other", () => {
    const db = new Database(":memory:");
    const telemetry = new SqliteTelemetryContext(db, () => nowMs);
    const span = (attributes: Record<string, string | number | boolean>) =>
      telemetry.openSpan({ name: "gen_ai.execute_tool", attributes }).end();
    const tool = (name: string) =>
      span({ [GEN_AI_ATTRS.OPERATION_NAME]: "execute_tool", [GEN_AI_ATTRS.TOOL_NAME]: name });
    const chat = (sessionId: string | null, costUsd: number) =>
      span({
        [GEN_AI_ATTRS.OPERATION_NAME]: "chat",
        [GEN_AI_ATTRS.USAGE_INPUT_TOKENS]: 100,
        [AGENT_ATTRS.COST_USD]: costUsd,
        ...(sessionId ? { [AGENT_ATTRS.SESSION_ID]: sessionId } : {}),
      });
    tool("memory_search");
    tool("mcp_work_a_exec");
    tool("mcp_work_a_list");
    tool("read_/srv/private/notes");
    // Hyphen- and underscore-delimited names still name the restricted host.
    tool("work-a-status");
    tool("work_a_disk");
    tool("work-ab");
    telemetry.recordLedgerUsage({ caller: "main", provider: "work-a", model: "m", costUsd: 0.1 });
    telemetry.recordLedgerUsage({
      caller: "main",
      provider: "work-a-ollama",
      model: "llama3",
      costUsd: 0.2,
    });
    chat("main", 0.01);
    chat("s_disk", 0.03);
    chat("s_work", 0.02);
    chat("s_deleted", 0.04);
    chat(null, 0.08);

    const summary = buildUsageSummary({
      db,
      days: 1,
      retentionDays: 30,
      nowMs,
      sessions: new Map([
        ["main", "Main"],
        ["s_work", "Debug work-a disk"],
        ["s_disk", "work-a-disk cleanup"],
      ]),
      redactor: {
        restrictedHosts: new Set(["work-a"]),
        restrictedMcpServers: new Set(["work-a"]),
        restrictedReadRoots: ["/srv/private"],
      },
      budgets: [],
    });

    const json = JSON.stringify(summary.groups);
    expect(json).not.toMatch(/work[-_]a(?![a-z0-9])|\/srv\/private/i);
    const rows = (dimension: string) =>
      summary.groups?.find((g) => g.dimension === dimension)?.rows ?? [];
    expect(rows("tool")).toEqual([
      { key: "restricted.tool", calls: 5, errors: 0, p50_ms: 0, p95_ms: 0 },
      { key: "memory_search", calls: 1, errors: 0, p50_ms: 0, p95_ms: 0 },
      { key: "work-ab", calls: 1, errors: 0, p50_ms: 0, p95_ms: 0 },
    ]);
    expect(rows("model").map((r) => r.key)).toEqual(["restricted"]);
    expect(rows("model")[0]?.cost_usd).toBeCloseTo(0.3, 9);
    const sessions = rows("session");
    expect(sessions.map((r) => [r.key, r.label, r.cost_usd])).toEqual([
      ["other", undefined, 0.12],
      ["s_disk", undefined, 0.03],
      ["s_work", undefined, 0.02],
      ["main", "Main", 0.01],
    ]);

    // Span groups report their own `from` when spans cover fewer days than the ledger.
    telemetry.recordLedgerUsage({ caller: "main", costUsd: 0.5, nowMs: nowMs - 2 * 86_400_000 });
    const wider = buildUsageSummary({
      db,
      days: 3,
      retentionDays: 30,
      nowMs,
      sessions: new Map(),
      redactor: { restrictedHosts: new Set() },
      budgets: [],
    });
    expect(wider.from).toBe("2026-12-23");
    expect(wider.groups?.map((g) => [g.dimension, g.from])).toEqual([
      ["caller", undefined],
      ["model", undefined],
      ["session", "2026-12-25"],
      ["tool", "2026-12-25"],
    ]);
    db.close();
  });

  it("tracks STT, TTS, reasoning tokens, duration totals/days, and zero-cost audio days in summary and /usage", async () => {
    const dir = await testDirectory();
    const db = new Database(join(dir, "app.sqlite"), { create: true });
    let clock = nowMs;
    const telemetry = new SqliteTelemetryContext(db, () => clock);

    // Day 1 (two days ago): zero-cost local STT / Live Voice only.
    clock = nowMs - 2 * 86_400_000;
    telemetry.recordExternalUsage({
      caller: "stt",
      operation: "stt",
      provider: "mlx_whisper",
      model: "whisper-large-v3-turbo",
      requests: 1,
      durationSeconds: 45,
      costUsd: 0,
      costSource: "local",
      nowMs: clock,
    });

    // Day 3 (today): cloud STT (session-less -> other), session-attributed TTS, and reasoning chat.
    clock = nowMs;
    telemetry.recordExternalUsage({
      caller: "stt",
      operation: "stt",
      provider: "deepgram",
      model: "nova-3",
      requests: 1,
      durationSeconds: 60,
      costUsd: 0.0043,
      costSource: "estimate",
      nowMs: clock,
    });
    telemetry.recordExternalUsage({
      caller: "tts",
      operation: "tts",
      sessionId: "main",
      provider: "openrouter",
      model: "deepgram/aura-2",
      requests: 1,
      costUsd: 0.012,
      costSource: "estimate",
      nowMs: clock,
    });
    telemetry.recordLedgerUsage({
      caller: "main",
      provider: "openrouter",
      model: "openai/o3",
      requests: 1,
      inputTokens: 1_000,
      outputTokens: 200,
      reasoningTokens: 450,
      costUsd: 0.05,
      nowMs: clock,
    });
    telemetry
      .openSpan({
        name: "gen_ai.chat",
        attributes: {
          [GEN_AI_ATTRS.OPERATION_NAME]: "chat",
          [AGENT_ATTRS.CALLER]: "main",
          [AGENT_ATTRS.SESSION_ID]: "main",
          [GEN_AI_ATTRS.USAGE_INPUT_TOKENS]: 1_000,
          [GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS]: 200,
          [GEN_AI_ATTRS.USAGE_REASONING_TOKENS]: 450,
          [AGENT_ATTRS.COST_USD]: 0.05,
        },
      })
      .end();

    const summary = buildUsageSummary({
      db,
      days: 3,
      retentionDays: 30,
      nowMs,
      sessions: new Map([["main", "Main"]]),
      redactor: { restrictedHosts: new Set() },
      budgets: [{ key: "shadow_daily_usd", unit: "usd", used: 0.01, limit: 0.5 }],
    });

    expect(summary.totals?.cost_usd).toBeCloseTo(0.0663, 9);
    expect(summary.totals?.requests).toBe(4);
    expect((summary.totals as Record<string, unknown>)?.reasoning_tokens).toBe(450);
    expect((summary.totals as Record<string, unknown>)?.duration_seconds).toBe(105);
    expect((summary.days?.[0] as Record<string, unknown>)?.duration_seconds).toBe(45);
    expect((summary.days?.[2] as Record<string, unknown>)?.reasoning_tokens).toBe(450);

    const rows = (dimension: string) =>
      summary.groups?.find((g) => g.dimension === dimension)?.rows ?? [];
    expect(
      rows("caller")
        .map((r) => r.key)
        .sort(),
    ).toEqual(["main", "stt", "tts"]);
    const mainSession = rows("session").find((r) => r.key === "main");
    const otherSession = rows("session").find((r) => r.key === "other");
    expect(mainSession?.cost_usd).toBeCloseTo(0.062, 9);
    expect((mainSession as Record<string, unknown>)?.reasoning_tokens).toBe(450);
    expect(otherSession?.cost_usd).toBeCloseTo(0.0043, 9);

    const formatted = formatUsageCommand(summary);
    expect(formatted).toContain("Reasoning `450`");
    expect(formatted).toContain("Audio `1m 45s`");
    expect(formatted).toContain("- 2026-12-23 — **$0.00** · `45s`");
    expect(formatted).toContain("- `shadow_daily_usd` — **$0.01** / $0.50");
    db.close();
  });

  it("builds a 30-day summary at the retention cap (50,000 spans, 10,000 ledger rows) in under 100 ms", async () => {
    const dir = await testDirectory();
    const db = new Database(join(dir, "app.sqlite"), { create: true });
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    new SqliteTelemetryContext(db, () => nowMs);
    const dayKey = (i: number) => new Date(nowMs - i * 86_400_000).toISOString().slice(0, 10);
    const insertSpan = db.prepare(
      `INSERT INTO trace_spans (trace_id, span_id, name, caller, session_id, operation, model, tool_name,
         started_at, ended_at, duration_ms, settled, status, input_tokens, output_tokens,
         cache_read_tokens, cost_usd, attributes_json, utc_day)
       VALUES (?1, ?2, ?3, 'main', ?4, ?5, ?6, ?7, ?8, ?8, ?9, 1, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`,
    );
    const insertLedger = db.prepare(
      `INSERT INTO spend_ledger (utc_day, caller, provider, model, requests, input_tokens,
         output_tokens, cost_usd, updated_at) VALUES (?1, ?2, 'p', ?3, 1, 100, 10, 0.01, ?4)`,
    );
    db.transaction(() => {
      for (let i = 0; i < 50_000; i += 1) {
        const isTool = i % 2 === 0;
        const attrs = JSON.stringify({
          "gen_ai.operation.name": isTool ? "execute_tool" : "chat",
          "agent.session.id": `s_${i % 40}`,
          "agent.caller": "main",
          "agent.run.id": `run_${i % 5_000}`,
        });
        insertSpan.run(
          `t${i % 5_000}`,
          `span_${i}`,
          isTool ? "gen_ai.execute_tool" : "gen_ai.chat",
          i % 41 === 0 ? null : `s_${i % 40}`,
          isTool ? "execute_tool" : "chat",
          isTool ? null : `model_${i % 6}`,
          isTool ? `tool_${i % 60}` : null,
          nowMs - (i % 30) * 86_400_000,
          i % 997,
          i % 23 === 0 ? "error" : "ok",
          isTool ? 0 : 1_200,
          isTool ? 0 : 150,
          isTool ? 0 : 4_000,
          isTool ? 0 : 0.004,
          attrs,
          dayKey(i % 30),
        );
      }
      for (let i = 0; i < 10_000; i += 1) {
        insertLedger.run(dayKey(i % 30), `caller_${i % 10}`, `model_${Math.floor(i / 30)}`, nowMs);
      }
    })();

    const input = {
      db,
      days: 30,
      retentionDays: 30,
      nowMs,
      sessions: new Map(Array.from({ length: 40 }, (_, i) => [`s_${i}`, `Session ${i}`])),
      redactor: { restrictedHosts: new Set(["work-a"]) },
      budgets: [],
    };
    buildUsageSummary(input);
    const timings: number[] = [];
    let summary = buildUsageSummary(input);
    for (let run = 0; run < 5; run += 1) {
      const started = performance.now();
      summary = buildUsageSummary(input);
      timings.push(performance.now() - started);
    }
    timings.sort((a, b) => a - b);
    const median = timings[2] ?? Number.POSITIVE_INFINITY;
    console.log(
      `usage summary 30d @ 50,000 spans / 10,000 ledger rows: median ${median.toFixed(1)} ms, max ${(timings[4] ?? 0).toFixed(1)} ms`,
    );
    expect(summary.days?.length).toBe(30);
    expect(summary.totals?.requests).toBe(10_000);
    const model = summary.groups?.find((g) => g.dimension === "model");
    expect(model?.rows.length).toBe(50);
    expect(model?.truncated).toBe(true);
    expect(median).toBeLessThan(100);
    db.close();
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
    const usageText = formatUsageCommand(summarizeLedger(db));
    expect(usageText).toContain("(75.0% hit)");
    expect(usageText).toContain("$0.01");
    db.close();
  });

  it("checks per-run (per_turn_usd) and daily budgets for triage, compaction, and auto-title, and enforces Live Voice minutes via SpendGuard", async () => {
    const dir = await testDirectory();
    let providerCalls = 0;
    const f = fake([
      () => {
        providerCalls += 1;
        return fauxAssistantMessage(
          `Initial reply. ${"Budget check conversation history padding. ".repeat(140)}`,
        );
      },
      () => {
        providerCalls += 1;
        return fauxAssistantMessage(
          `Second reply. ${"Additional history so compaction cut is non-empty. ".repeat(140)}`,
        );
      },
      () => {
        providerCalls += 1;
        return fauxAssistantMessage("Should not be called once per-run budget is exhausted.");
      },
    ]);

    const service = await openService({
      directory: dir,
      buildModels: () => f.models,
      model: f.model,
      config: AgentConfigSchema.parse({
        channels: { tell: { enabled: false } },
        context: { max_tokens: 100_000, keep_recent_tokens: 1_000 },
        budgets: {
          per_turn_usd: 0.05,
          daily_usd: 10,
          live_voice_daily_minutes: 2,
        },
      }),
    });

    try {
      // Seed two turns so the conversation has enough tokens (>1000) to be eligible for compaction.
      const sub1 = await service.submit(
        "req-budget-1",
        "Seed turn 1 for budget checks",
        "followUp",
      );
      await service.waitForReply(sub1);
      const sub2 = await service.submit(
        "req-budget-2",
        "Seed turn 2 for budget checks",
        "followUp",
      );
      await service.waitForReply(sub2);
      expect(providerCalls).toBe(2);

      // Simulate an active run on the root conversation that has already reached per_turn_usd ($0.05),
      // while daily_usd ($10.00) is still nowhere near exhausted.
      const rootConvId = service.root.id;
      service.spendGuard.beginRun(rootConvId, "main");
      service.spendGuard.recordModelUsage({
        conversationId: rootConvId,
        caller: "main",
        provider: "faux",
        modelId: "faux-1",
        usage: makeUsage({
          cost: { input: 0.03, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.05 },
        }),
      });

      // 1. Triage checked against per-run budget -> blocked before calling provider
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
        conversationId: rootConvId,
      });
      const rec = inboxStore.record("ci-bot", {
        kind: "completed",
        urgency: "normal",
        summary: "Build passed",
      });
      const triageRes = await triageRunner.evaluate(rec.event);
      expect(triageRes.ok).toBe(false);
      if (!triageRes.ok) {
        expect(triageRes.kind).toBe("budget_exceeded");
        expect(triageRes.error).toContain("Per-turn USD spend limit reached");
      }
      expect(providerCalls).toBe(2);

      // 2. Auto-title checked against per-run budget -> returns null without calling provider
      const titleRes = await generateSessionTitle({
        models: service.models,
        modelRef: f.model,
        userText: "Plan next quarter architecture review",
        telemetry: service.telemetry,
        spendGuard: service.spendGuard,
        conversationId: rootConvId,
        sessionId: "main",
      });
      expect(titleRes).toBeNull();
      expect(providerCalls).toBe(2);

      // 3. Compaction checked against per-run budget -> declines without calling provider
      const compactBlocked = await service.compactContext("Summarize", "main");
      expect(compactBlocked.compacted).toBe(false);
      expect(providerCalls).toBe(2);

      // 4. Live Voice daily minutes enforced through SpendGuard.checkLiveVoiceDailyMinutes
      const okCheck = service.spendGuard.checkLiveVoiceDailyMinutes(60, undefined, 10);
      expect(okCheck.ok).toBe(true);
      const guardTrip = service.spendGuard.checkLiveVoiceDailyMinutes(120, undefined, 10);
      expect(guardTrip.ok).toBe(false);
      if (!guardTrip.ok) {
        expect(guardTrip.trip.limit).toBe("live_voice_daily_minutes");
        expect(guardTrip.trip.cap).toBe(2);
      }
      // Tighter channel cap is also enforced through the same guard
      const channelTrip = service.spendGuard.checkLiveVoiceDailyMinutes(60, undefined, 1);
      expect(channelTrip.ok).toBe(false);
      if (!channelTrip.ok) {
        expect(channelTrip.trip.cap).toBe(1);
      }
    } finally {
      service.spendGuard.endRun(service.root.id);
      await service.close();
    }
  });

  it("summarizes policy.label.shadow spans by rule, tool, and would-be tier for a date range via task traces", async () => {
    const dir = await testDirectory();
    const db = new Database(join(dir, "app.sqlite"), { create: true });
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");

    const day1 = Date.UTC(2026, 5, 10, 12, 0, 0); // 2026-06-10 (outside range)
    const day2 = Date.UTC(2026, 5, 12, 12, 0, 0); // 2026-06-12 (in range)
    const day3 = Date.UTC(2026, 5, 15, 12, 0, 0); // 2026-06-15 (in range)

    const recordShadow = (
      nowMs: number,
      rule: string,
      tool: string,
      wouldBeTier: "approve" | "deny",
      baseTier: "allow" | "approve" = "allow",
    ) => {
      const t = new SqliteTelemetryContext(db, () => nowMs);
      const span = t.openSpan({
        name: "policy.label.shadow",
        attributes: {
          [GEN_AI_ATTRS.TOOL_NAME]: tool,
          [AGENT_ATTRS.POLICY_LABEL_MODE]: "shadow",
          [AGENT_ATTRS.POLICY_RULE]: rule,
          [AGENT_ATTRS.POLICY_BASE_TIER]: baseTier,
          [AGENT_ATTRS.POLICY_WOULD_BE_TIER]: wouldBeTier,
          [AGENT_ATTRS.POLICY_ESCALATION_KIND]:
            baseTier === "approve" && wouldBeTier === "approve" ? "already_approve" : "escalated",
        },
      });
      span.end();
    };

    recordShadow(day1, "untrusted_mutation_approve", "notes_write", "approve", "allow");
    recordShadow(day2, "untrusted_mutation_approve", "reminders_add", "approve", "allow");
    recordShadow(day3, "untrusted_mutation_approve", "reminders_add", "approve", "allow");
    recordShadow(day3, "untrusted_egress_background_deny", "web_fetch", "deny", "allow");
    recordShadow(day3, "untrusted_mutation_approve", "imessage_send", "approve", "approve");
    db.close();

    const rangeRes = runTracesCli([
      "--dir",
      dir,
      "--shadow-summary",
      "--from",
      "2026-06-12",
      "--to",
      "2026-06-15",
    ]);
    expect(rangeRes.exitCode).toBe(0);
    expect(rangeRes.stdout).toContain("policy.label.shadow summary (2026-06-12..2026-06-15)");
    expect(rangeRes.stdout).toContain("4 would-be escalations (3 escalated, 1 already_approve)");
    expect(rangeRes.stdout).toContain("untrusted_mutation_approve");
    expect(rangeRes.stdout).toContain("reminders_add");
    expect(rangeRes.stdout).toContain("imessage_send");
    expect(rangeRes.stdout).toContain("untrusted_egress_background_deny");
    expect(rangeRes.stdout).toContain("web_fetch");
    expect(rangeRes.stdout).toContain("By kind: escalated=3, already_approve=1");
    expect(rangeRes.stdout).toContain(
      "By rule: untrusted_mutation_approve=3, untrusted_egress_background_deny=1",
    );
    expect(rangeRes.stdout).toContain("By tool: reminders_add=2, imessage_send=1, web_fetch=1");
    expect(rangeRes.stdout).toContain("By would-be tier: approve=3, deny=1");
    expect(rangeRes.stdout).not.toContain("notes_write");

    // --days 7 ending on 2026-06-15 includes all 5 spans (2026-06-09..2026-06-15)
    const weekRes = runTracesCli(["--dir", dir, "--shadow-summary", "--days", "7"], dir, day3);
    expect(weekRes.exitCode).toBe(0);
    expect(weekRes.stdout).toContain("policy.label.shadow summary (2026-06-09..2026-06-15)");
    expect(weekRes.stdout).toContain("5 would-be escalations (4 escalated, 1 already_approve)");
    expect(weekRes.stdout).toContain("notes_write");
  });
});
