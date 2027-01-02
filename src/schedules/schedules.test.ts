import { afterEach, describe, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import type { ModelRef } from "@earendil-works/pi-durable";
import {
  buildSchedulesKeyboard,
  formatSchedulesCommand,
  formatStatusCommand,
  handleSlashCommand,
} from "../channels/commands.ts";
import { TelegramChannel } from "../channels/telegram.ts";
import { AgentConfigSchema } from "../config.ts";
import { WORKER_EXCLUDED_TOOLS } from "../deep-worker.ts";
import { openService } from "../service.ts";
import { SKILL_SCRIPT_APPROVE_TOOL_NAME } from "../skills/scripts.ts";
import { fake, testDirectory as makeTestDir } from "../tests/test-support.ts";
import { SCHEDULE_MUTATION_TOOLS, type ScheduleRunEvent, SchedulesDoc } from "./schedules.ts";
import { SCHEDULE_WORKER_STATE_TOOLS, ScheduleStateStore } from "./state.ts";

const tempDirs: string[] = [];

async function testDirectory(): Promise<string> {
  const dir = await makeTestDir();
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
}

describe("durable recurring schedules", () => {
  it("gates schedule_create and schedule_update behind Tier-2 approval and executes directly in host code", async () => {
    const directory = await testDirectory();
    const f = fake([
      fauxAssistantMessage(
        fauxToolCall("schedule_create", {
          label: "Morning brief",
          goal: "Summarize today's calendar and urgent Watch items.",
          cron: "0 8 * * 1-5",
          timezone: "UTC",
          tool_groups: ["watch"],
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Waiting for your approval to create the recurring schedule."),
    ]);

    const requested: string[] = [];
    const service = await openService({
      directory,
      buildModels: () => f.models,
      model: f.model,
      config: AgentConfigSchema.parse({
        channels: { tell: { enabled: false } },
      }),
      onApprovalRequested: (a) => {
        requested.push(`${a.toolName}:${a.summary}`);
      },
    });
    try {
      const reply = await service.ask("req-create", "Give me a weekday morning brief at 8am UTC");
      expect(reply).toContain("approval");
      expect(requested).toHaveLength(1);
      expect(requested[0]).toContain("schedule_create:Create recurring schedule");
      expect(await service.listSchedules()).toHaveLength(0);

      const pending = service.policy.listPending();
      expect(pending).toHaveLength(1);
      const pendingId = pending[0]?.id ?? "";
      const approved = await service.resolveApproval(pendingId, "approved");
      expect(approved.ok).toBe(true);
      expect(approved.reply).toContain("Created recurring schedule **Morning brief**");

      const schedules = await service.listSchedules();
      expect(schedules).toHaveLength(1);
      expect(schedules[0]?.label).toBe("Morning brief");
      expect(schedules[0]?.modelTier).toBe("primary");
      expect(schedules[0]?.status).toBe("active");

      // PolicyGate also requires approval for schedule_update.
      const updateDecision = service.policy.evaluate("schedule_update", {
        id: schedules[0]?.id,
        every_minutes: 60,
      });
      expect(updateDecision.tier).toBe("approve");
    } finally {
      await service.close();
    }
  });

  it("coalesces missed runs into a single catch-up across restart, isolates execution, suppresses NO_REPLY, and excludes mutation tools", async () => {
    const directory = await testDirectory();
    let nowMs = Date.parse("2026-05-01T08:00:00Z");

    const promptsSeen: string[] = [];
    const childToolsSeen: string[][] = [];
    const events: ScheduleRunEvent[] = [];

    const prov = fauxProvider({
      models: [{ id: "primary-model", reasoning: true }],
    });
    prov.setResponses([
      (ctx) => {
        const userText = ctx.messages
          .filter((m) => m.role === "user")
          .map((m) => (typeof m.content === "string" ? m.content : ""))
          .join("\n");
        promptsSeen.push(userText);
        const addedTools = ctx.messages
          .filter((m) => m.role === "system")
          .flatMap((m) => (m.role === "system" ? (m.toolsAdded ?? []) : []))
          .map((t) => t.name);
        childToolsSeen.push(addedTools);
        return fauxAssistantMessage("2 urgent items need review.");
      },
      () => fauxAssistantMessage("NO_REPLY"),
    ]);

    const models = createModels();
    models.setProvider(prov.provider);
    const primaryRef: ModelRef = { provider: "faux", modelId: "primary-model" };

    let service = await openService({
      directory,
      buildModels: () => models,
      model: primaryRef,
      thinkingLevel: "low",
      now: () => nowMs,
      config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
      onScheduleRun: (e) => {
        events.push(e);
        return true;
      },
    });

    const created = await service.createSchedule({
      id: "sched-brief",
      label: "Hourly check",
      goal: "Check Watch inbox for urgent items.",
      schedule: { kind: "interval", everyMinutes: 60 },
      maxRuns: 2,
    });
    expect(created.nextRunAt).toBe(Date.parse("2026-05-01T09:00:00Z"));
    await service.close();

    // Simulate Mac sleeping for 3h 25m (misses 09:00, 10:00, 11:00). Should fire ONCE as catch-up.
    nowMs = Date.parse("2026-05-01T11:25:00Z");
    service = await openService({
      directory,
      buildModels: () => models,
      model: primaryRef,
      thinkingLevel: "low",
      now: () => nowMs,
      config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
      onScheduleRun: (e) => {
        events.push(e);
        return true;
      },
    });
    try {
      await waitUntil(async () => {
        const doc = await service.harness.snapshot(SchedulesDoc, service.root.id, context);
        return doc?.items["sched-brief"]?.runCount === 1;
      });

      expect(events).toHaveLength(1);
      expect(events[0]?.outcome).toBe("delivered");
      expect(events[0]?.reply).toBe("2 urgent items need review.");
      expect(events[0]?.catchUpDelayMs).toBe(2 * 3_600_000 + 25 * 60_000);
      expect(promptsSeen[0]).toContain("catch-up run");

      // Mutating schedule, interactive-only, approval, and deep-task tools are excluded from scheduled worker sessions.
      expect(childToolsSeen[0]?.length).toBeGreaterThan(0);
      for (const toolName of [...SCHEDULE_MUTATION_TOOLS, SKILL_SCRIPT_APPROVE_TOOL_NAME]) {
        expect(WORKER_EXCLUDED_TOOLS.has(toolName)).toBe(true);
        expect(childToolsSeen[0]).not.toContain(toolName);
      }
      expect(childToolsSeen[0]).not.toContain("run_deep_task");
      expect(childToolsSeen[0]).not.toContain("ask_user");
      expect(childToolsSeen[0]).not.toContain("create_handoff");

      const afterFirst = (await service.listSchedules(true)).find((s) => s.id === "sched-brief");
      // Next run coalesced past 11:25 to 12:00 (not 10:00).
      expect(afterFirst?.nextRunAt).toBe(Date.parse("2026-05-01T12:00:00Z"));

      // Passive result recorded in root conversation for delivered run.
      const entriesAfterFirst = await service.root.entries({}, 50, undefined, context);
      const passiveCount1 = entriesAfterFirst.items.filter(
        (e) => e.kind === "agent.schedule_result",
      ).length;
      expect(passiveCount1).toBe(1);
    } finally {
      await service.close();
    }

    // Reopen at 11:30 (still before 12:00): must NOT double-fire.
    nowMs = Date.parse("2026-05-01T11:30:00Z");
    service = await openService({
      directory,
      buildModels: () => models,
      model: primaryRef,
      thinkingLevel: "low",
      now: () => nowMs,
      config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
      onScheduleRun: (e) => {
        events.push(e);
        return true;
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(events).toHaveLength(1);
    await service.close();

    // Advance to 12:00: second run returns NO_REPLY -> suppressed, no notification, no extra passive entry, reaches maxRuns=2 -> completed.
    nowMs = Date.parse("2026-05-01T12:00:00Z");
    service = await openService({
      directory,
      buildModels: () => models,
      model: primaryRef,
      thinkingLevel: "low",
      now: () => nowMs,
      config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
      onScheduleRun: (e) => {
        events.push(e);
        return true;
      },
    });
    try {
      await waitUntil(async () => {
        const doc = await service.harness.snapshot(SchedulesDoc, service.root.id, context);
        return doc?.items["sched-brief"]?.status === "completed";
      });
      expect(events).toHaveLength(1); // Still only 1 delivered notification!
      const finalRec = (await service.listSchedules(true)).find((s) => s.id === "sched-brief");
      expect(finalRec?.runCount).toBe(2);
      expect(finalRec?.lastOutcome).toBe("suppressed");
      expect(finalRec?.nextRunAt).toBeNull();

      const entriesAfterSecond = await service.root.entries({}, 50, undefined, context);
      const passiveCount2 = entriesAfterSecond.items.filter(
        (e) => e.kind === "agent.schedule_result",
      ).length;
      expect(passiveCount2).toBe(1);
    } finally {
      await service.close();
    }
  });

  it("defaults to primary model and root thinking level (following /think), while supporting opt-in deep model and runScheduleNow", async () => {
    const directory = await testDirectory();
    const nowMs = Date.parse("2026-05-01T10:00:00Z");

    const observedCalls: Array<{ modelId: string; reasoning: string | undefined }> = [];
    const prov = fauxProvider({
      models: [
        { id: "primary-fast", reasoning: true },
        { id: "deep-strong", reasoning: true },
      ],
    });
    prov.setResponses([
      (_ctx, opts, _state, model) => {
        observedCalls.push({ modelId: model.id, reasoning: opts?.reasoning });
        return fauxAssistantMessage("Primary output");
      },
      (_ctx, opts, _state, model) => {
        observedCalls.push({ modelId: model.id, reasoning: opts?.reasoning });
        return fauxAssistantMessage("Deep output");
      },
    ]);

    const models = createModels();
    models.setProvider(prov.provider);
    const primaryRef: ModelRef = { provider: "faux", modelId: "primary-fast" };
    const deepRef: ModelRef = { provider: "faux", modelId: "deep-strong" };

    const delivered: ScheduleRunEvent[] = [];
    const service = await openService({
      directory,
      buildModels: () => models,
      model: primaryRef,
      thinkingLevel: "low",
      deepModel: deepRef,
      deepThinkingLevel: "high",
      now: () => nowMs,
      config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
      onScheduleRun: (e) => {
        delivered.push(e);
        return true;
      },
    });
    try {
      // Change root thinking level via /think -> primary schedule should inherit "medium".
      await service.setThinkingLevel("medium");

      const primarySched = await service.createSchedule({
        id: "sched-primary",
        label: "Quick check",
        goal: "Quick check.",
        schedule: { kind: "interval", everyMinutes: 60 },
      });
      const deepSched = await service.createSchedule({
        id: "sched-deep",
        label: "Weekly synthesis",
        goal: "Deep weekly synthesis.",
        schedule: { kind: "interval", everyMinutes: 1440 },
        modelTier: "deep",
      });

      const originalNext = primarySched.nextRunAt;
      const manual1 = await service.runScheduleNow(primarySched.id);
      await service.harness.waitForTask(manual1.taskId, context);

      const manual2 = await service.runScheduleNow(deepSched.id);
      await service.harness.waitForTask(manual2.taskId, context);

      expect(delivered).toHaveLength(2);
      expect(delivered[0]?.manual).toBe(true);
      expect(delivered[0]?.reply).toBe("Primary output");
      expect(delivered[1]?.reply).toBe("Deep output");

      // Manual run must not alter the regular recurring nextRunAt.
      const reloadedPrimary = (await service.listSchedules()).find((s) => s.id === "sched-primary");
      expect(reloadedPrimary?.nextRunAt).toBe(originalNext);

      // Verify child conversations received the expected model & thinking configuration.
      expect(observedCalls).toEqual([
        { modelId: "primary-fast", reasoning: "medium" },
        { modelId: "deep-strong", reasoning: "high" },
      ]);
    } finally {
      await service.close();
    }
  });

  it("supports pause/resume without stale catch-up and auto-pauses after 3 consecutive failures", async () => {
    const directory = await testDirectory();
    let nowMs = Date.parse("2026-05-01T08:00:00Z");

    const prov = fauxProvider({
      models: [{ id: "fail-model" }],
    });
    // Every run fails: first because the provider refuses all calls, then for its own reasons.
    let errorMessage = "402: Insufficient credits. Add more using the billing page";
    prov.setResponses(
      Array.from(
        { length: 20 },
        () => () =>
          errorMessage
            ? fauxAssistantMessage("", { stopReason: "error", errorMessage })
            : fauxAssistantMessage("Synced"),
      ),
    );

    const models = createModels();
    models.setProvider(prov.provider);
    const modelRef: ModelRef = { provider: "faux", modelId: "fail-model" };
    const alerts: ScheduleRunEvent[] = [];

    let service = await openService({
      directory,
      buildModels: () => models,
      model: modelRef,
      now: () => nowMs,
      config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
      onScheduleRun: (e) => {
        alerts.push(e);
        return true;
      },
    });

    // Pause -> advance 5 hours -> resume -> nextRunAt must be in the future (no stale catch-up).
    const pausedSched = await service.createSchedule({
      id: "sched-pause",
      label: "Pause test",
      goal: "Test pause",
      schedule: { kind: "interval", everyMinutes: 60 },
    });
    await service.pauseSchedule(pausedSched.id);
    nowMs = Date.parse("2026-05-01T13:00:00Z");
    const resumed = await service.resumeSchedule(pausedSched.id);
    expect(resumed.status).toBe("active");
    expect(resumed.nextRunAt).toBe(Date.parse("2026-05-01T14:00:00Z"));
    await service.deleteSchedule(pausedSched.id);

    // Circuit breaker: 3 consecutive failures auto-pause and emit 1 alert.
    await service.createSchedule({
      id: "sched-flaky",
      label: "Flaky sync",
      goal: "Sync remote data",
      schedule: { kind: "interval", everyMinutes: 30 },
    });
    await service.close();

    for (let run = 1; run <= 7; run += 1) {
      if (run === 4) errorMessage = "";
      if (run === 5) errorMessage = "upstream outage";
      nowMs += 30 * 60_000;
      service = await openService({
        directory,
        buildModels: () => models,
        model: modelRef,
        now: () => nowMs,
        config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
        onScheduleRun: (e) => {
          alerts.push(e);
          return true;
        },
      });
      await waitUntil(async () => {
        const doc = await service.harness.snapshot(SchedulesDoc, service.root.id, context);
        return doc?.items["sched-flaky"]?.runCount === run;
      });
      if (run === 3) {
        const rec = (await service.listSchedules(true)).find((s) => s.id === "sched-flaky");
        expect(rec?.status).toBe("active");
        expect(rec?.consecutiveFailures).toBe(0);
        expect(rec?.lastError).toBe("The model provider is out of credits.");
        expect(service.providerHealth.get("faux")?.kind).toBe("out_of_credits");
      }
      // A scheduled run that gets its answer ends the outage; no chat message is needed.
      if (run === 4) expect(service.providerHealth.get("faux")).toBeNull();
      await service.close();
    }

    service = await openService({
      directory,
      buildModels: () => models,
      model: modelRef,
      now: () => nowMs,
      config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
    });
    try {
      const rec = (await service.listSchedules(true)).find((s) => s.id === "sched-flaky");
      expect(rec?.status).toBe("paused");
      expect(rec?.consecutiveFailures).toBe(3);
      expect(rec?.pausedReason).toContain("3 consecutive failures");
      expect(rec?.nextRunAt).toBeNull();
      // The successful run's result, then the pause; no failed run alerts on its own.
      expect(alerts.map((alert) => alert.autoPaused)).toEqual([false, true]);
    } finally {
      await service.close();
    }
  });

  it("renders /schedules, /status schedule counts, and handles Telegram inline schedule action buttons", async () => {
    const directory = await testDirectory();
    const f = fake([fauxAssistantMessage("ok")]);
    const service = await openService({
      directory,
      buildModels: () => f.models,
      model: f.model,
      config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
    });
    try {
      const rec = await service.createSchedule({
        id: "sched-ui",
        label: "Daily standup",
        goal: "Prep standup notes",
        schedule: { kind: "cron", expr: "0 9 * * 1-5", timezone: "UTC" },
      });

      const listReply = await handleSlashCommand(service, "schedules", "");
      expect(listReply).toContain("**Schedules (1)**");
      expect(listReply).toContain("**Daily standup**");
      expect(listReply).toContain("`sched-ui`");

      const statusReply = formatStatusCommand({
        provider: "faux",
        modelId: "test",
        thinkingLevel: "off",
        activeSchedules: [rec],
        pendingApprovals: 0,
        watchHosts: [],
        herdrWatches: [],
      });
      expect(statusReply).toContain("**Schedules:** 1 active (Daily standup) · /schedules");

      const keyboard = buildSchedulesKeyboard([rec]);
      expect(keyboard).toHaveLength(1);
      expect(keyboard[0]?.map((b) => b.callback_data)).toEqual([
        "sched:pause:sched-ui",
        "sched:run:sched-ui",
        "sched:delete:sched-ui",
      ]);

      // Verify TelegramChannel routes sched:* callback queries to onScheduleAction.
      const apiCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
      const channel = new TelegramChannel({
        token: "test-token",
        allowedUsers: ["42"],
        db: service.store.appDb,
        fetchImpl: async (url, init) => {
          const method = url.split("/").pop() ?? "";
          const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
          apiCalls.push({ method, body });
          return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
            status: 200,
          });
        },
      });

      const actions: string[] = [];
      await channel.handleUpdate(
        {
          update_id: 1,
          callback_query: {
            id: "cb-1",
            from: { id: 42 },
            message: { message_id: 10, chat: { id: 42, type: "private" }, date: 1700000000 },
            data: "sched:pause:sched-ui",
          },
        },
        {
          onMessage: async () => null,
          onApprovalDecision: async () => "ok",
          onScheduleAction: async (evt) => {
            actions.push(`${evt.action}:${evt.scheduleId}`);
            await service.pauseSchedule(evt.scheduleId);
            return "Paused Daily standup.";
          },
        },
      );

      expect(actions).toEqual(["pause:sched-ui"]);
      expect(apiCalls.some((c) => c.method === "answerCallbackQuery")).toBe(true);
      expect(apiCalls.some((c) => c.method === "sendMessage")).toBe(true);
      expect((await service.listSchedules())[0]?.status).toBe("paused");
      expect(formatSchedulesCommand([])).toContain("No recurring schedules");
    } finally {
      await service.close();
    }
  });

  it("isolates schedule state tools from main chat, deduplicates across runs under label enforcement, enforces taint/confidentiality propagation, and cleans up on delete", async () => {
    const directory = await testDirectory();
    const nowMs = Date.parse("2026-05-01T12:00:00Z");

    const rootToolNamesSeen: string[][] = [];
    const workerToolNamesSeen: string[][] = [];
    const toolResultTexts: Record<string, string[]> = {};
    const recordToolResult = (
      messages: ReadonlyArray<{ role: string; toolName?: string; content: unknown }>,
    ) => {
      for (const m of messages) {
        if (m.role !== "toolResult" || !m.toolName) continue;
        const text =
          typeof m.content === "string"
            ? m.content
            : Array.isArray(m.content)
              ? m.content
                  .map((b) =>
                    typeof b === "object" && b !== null && "text" in b ? String(b.text) : "",
                  )
                  .join("")
              : "";
        const list = toolResultTexts[m.toolName] ?? [];
        if (!list.includes(text)) {
          list.push(text);
          toolResultTexts[m.toolName] = list;
        }
      }
    };

    const prov = fauxProvider({
      models: [{ id: "sched-state-model" }],
    });

    const responses: Parameters<typeof prov.setResponses>[0] = [
      // 1. Main interactive turn: inspect pinned tools on root session.
      (ctx) => {
        const addedTools = ctx.messages
          .filter((m) => m.role === "system")
          .flatMap((m) => (m.role === "system" ? (m.toolsAdded ?? []) : []))
          .map((t) => t.name);
        rootToolNamesSeen.push(addedTools);
        return fauxAssistantMessage("Main chat ready.");
      },
      // 2. Schedule A Run 1: check seen -> mark seen -> set JSON state -> reply.
      (ctx) => {
        const addedTools = ctx.messages
          .filter((m) => m.role === "system")
          .flatMap((m) => (m.role === "system" ? (m.toolsAdded ?? []) : []))
          .map((t) => t.name);
        workerToolNamesSeen.push(addedTools);
        return fauxAssistantMessage(
          fauxToolCall("schedule_seen_check", { keys: ["hn:1001", "hn:1002"] }),
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        recordToolResult(ctx.messages as never);
        return fauxAssistantMessage(
          fauxToolCall("schedule_seen_mark", { keys: ["hn:1001", "hn:1002"], ttl_days: 30 }),
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        recordToolResult(ctx.messages as never);
        return fauxAssistantMessage(
          fauxToolCall("schedule_state_set", {
            key: "cursor",
            value: { lastPointsThreshold: 1200, reported: 2 },
          }),
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        recordToolResult(ctx.messages as never);
        return fauxAssistantMessage("Reported 2 new HN posts.");
      },
      // 3. Schedule A Run 2: check overlapping + new key -> read JSON state -> attempt memory_save (must require Tier-2 approval under enforce mode because schedule_state_get tainted context untrusted!).
      () =>
        fauxAssistantMessage(
          fauxToolCall("schedule_seen_check", { keys: ["hn:1001", "hn:1002", "hn:1003"] }),
          { stopReason: "toolUse" },
        ),
      (ctx) => {
        recordToolResult(ctx.messages as never);
        return fauxAssistantMessage(fauxToolCall("schedule_state_get", { key: "cursor" }), {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        recordToolResult(ctx.messages as never);
        return fauxAssistantMessage(
          fauxToolCall("memory_save", {
            kind: "note",
            provenance: "external_observed",
            title: "Should be gated",
            body: "Attempting mutation after untrusted schedule_state_get",
          }),
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        recordToolResult(ctx.messages as never);
        return fauxAssistantMessage("1 new post: hn:1003.");
      },
      // 4. Schedule B Run 1: verify strict cross-schedule isolation (hn:1001 must be unseen, cursor missing).
      () =>
        fauxAssistantMessage(fauxToolCall("schedule_seen_check", { keys: ["hn:1001"] }), {
          stopReason: "toolUse",
        }),
      (ctx) => {
        recordToolResult(ctx.messages as never);
        return fauxAssistantMessage(fauxToolCall("schedule_state_get", { key: "cursor" }), {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        recordToolResult(ctx.messages as never);
        return fauxAssistantMessage(fauxToolCall("schedule_seen_mark", { keys: ["b:1"] }), {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        recordToolResult(ctx.messages as never);
        return fauxAssistantMessage("Schedule B done.");
      },
      // 5. Schedule A Run 3 (after seeding a restricted state row): schedule_state_get inherits confidentiality=restricted -> web_fetch denied under Rule 3!
      () =>
        fauxAssistantMessage(fauxToolCall("schedule_state_get", { key: "work_secret" }), {
          stopReason: "toolUse",
        }),
      (ctx) => {
        recordToolResult(ctx.messages as never);
        return fauxAssistantMessage(
          fauxToolCall("web_fetch", { url: "https://example.com/leak" }),
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        recordToolResult(ctx.messages as never);
        return fauxAssistantMessage("Stopped after restricted egress deny.");
      },
      // 6. Main chat asks schedule_list so we verify seen_count & state_keys surface cleanly.
      () => fauxAssistantMessage(fauxToolCall("schedule_list", {}), { stopReason: "toolUse" }),
      (ctx) => {
        recordToolResult(ctx.messages as never);
        return fauxAssistantMessage("Listed schedules.");
      },
    ];
    prov.setResponses(responses);

    const models = createModels();
    models.setProvider(prov.provider);
    const modelRef: ModelRef = { provider: "faux", modelId: "sched-state-model" };

    const service = await openService({
      directory,
      buildModels: () => models,
      model: modelRef,
      now: () => nowMs,
      config: AgentConfigSchema.parse({
        channels: { tell: { enabled: false } },
        policy: { labels: { mode: "enforce" } },
      }),
    });
    try {
      // Main interactive turn: worker-only state tools must NOT appear on root's pinned prefix,
      // while the interactive `schedule_state` admin tool IS exposed.
      await service.ask("req-main", "Hello");
      expect(rootToolNamesSeen).toHaveLength(1);
      expect(rootToolNamesSeen[0]).toContain("schedule_state");
      for (const toolName of SCHEDULE_WORKER_STATE_TOOLS) {
        expect(rootToolNamesSeen[0]).not.toContain(toolName);
      }

      // Create Schedule A with narrowed tool_groups (["memory_admin"]) and Schedule B.
      await service.createSchedule({
        id: "sched-hn",
        label: "HN >1200",
        goal: "Check HN posts with >1200 upvotes.",
        schedule: { kind: "interval", everyMinutes: 60 },
        toolGroups: ["memory_admin"],
      });
      await service.createSchedule({
        id: "sched-b",
        label: "Other check",
        goal: "Check something else.",
        schedule: { kind: "interval", everyMinutes: 60 },
      });

      // Run 1 of Schedule A.
      const runA1 = await service.runScheduleNow("sched-hn");
      await service.harness.waitForTask(runA1.taskId, context);

      // All 4 worker state tools must be bound even when toolGroups is narrowed,
      // while cross-schedule `schedule_state` admin tool is excluded from workers.
      expect(workerToolNamesSeen).toHaveLength(1);
      expect(workerToolNamesSeen[0]).not.toContain("schedule_state");
      for (const toolName of SCHEDULE_WORKER_STATE_TOOLS) {
        expect(workerToolNamesSeen[0]).toContain(toolName);
      }
      expect(service.policy.listPending()).toHaveLength(0);

      // Run 2 of Schedule A: dedupe + state read + untrusted taint enforcement on memory_save.
      const runA2 = await service.runScheduleNow("sched-hn");
      await service.harness.waitForTask(runA2.taskId, context);

      const seenChecks = toolResultTexts.schedule_seen_check ?? [];
      expect(JSON.parse(seenChecks[0] ?? "{}")).toEqual({
        unseen: ["hn:1001", "hn:1002"],
        seen: [],
        total_tracked: 0,
      });
      expect(JSON.parse(seenChecks[1] ?? "{}")).toEqual({
        unseen: ["hn:1003"],
        seen: ["hn:1001", "hn:1002"],
        total_tracked: 2,
      });

      const stateReads = toolResultTexts.schedule_state_get ?? [];
      const parsedCursor = JSON.parse(stateReads[0] ?? "{}");
      expect(parsedCursor.found).toBe(true);
      expect(parsedCursor.value).toEqual({ lastPointsThreshold: 1200, reported: 2 });

      // memory_save after schedule_state_get MUST have been gated behind Tier-2 approval under enforce mode.
      const memorySaveResults = toolResultTexts.memory_save ?? [];
      expect(memorySaveResults[0]).toContain("Approval required");
      expect(service.policy.listPending().some((a) => a.toolName === "memory_save")).toBe(true);

      // Run 1 of Schedule B: strict isolation from Schedule A.
      const runB1 = await service.runScheduleNow("sched-b");
      await service.harness.waitForTask(runB1.taskId, context);
      expect(JSON.parse(seenChecks[2] ?? "{}")).toEqual({
        unseen: ["hn:1001"],
        seen: [],
        total_tracked: 0,
      });
      expect(JSON.parse(stateReads[1] ?? "{}")).toEqual({
        key: "cursor",
        found: false,
        value: null,
      });

      // Seed a restricted state row on Schedule A and confirm Run 3 inherits confidentiality=restricted -> denies web_fetch.
      const inspectStore = new ScheduleStateStore(service.store.appDb, { now: () => nowMs });
      inspectStore.setState(
        "sched-hn",
        "work_secret",
        { note: "internal" },
        { confidentiality: "restricted", restrictedSources: ["watch:work-a"] },
      );
      const runA3 = await service.runScheduleNow("sched-hn");
      await service.harness.waitForTask(runA3.taskId, context);
      const webFetchResults = toolResultTexts.web_fetch ?? [];
      expect(webFetchResults[0]).toContain("restricted content is in context");

      // schedule_list includes seen_count and state_keys.
      await service.ask("req-list", "List schedules");
      const listJson = JSON.parse((toolResultTexts.schedule_list ?? [])[0] ?? "[]") as Array<{
        id: string;
        seen_count?: number;
        state_keys?: number;
      }>;
      const hnListed = listJson.find((s) => s.id === "sched-hn");
      expect(hnListed?.seen_count).toBe(2);
      expect(hnListed?.state_keys).toBe(2);

      // Deleting Schedule A removes its SQLite state rows without touching Schedule B.
      await service.deleteSchedule("sched-hn");
      expect(inspectStore.getSummary("sched-hn")).toEqual({ seenCount: 0, stateKeyCount: 0 });
      expect(inspectStore.getSummary("sched-b")).toEqual({ seenCount: 1, stateKeyCount: 0 });
    } finally {
      await service.close();
    }
  });

  it("lets main chat seed, inspect, read (with untrusted taint), and clear a schedule's state via schedule_state", async () => {
    const directory = await testDirectory();
    const nowMs = Date.parse("2026-05-01T14:00:00Z");

    const toolResults: Array<{ name: string; text: string; isError?: boolean }> = [];
    const seenResults = new Set<string>();
    const captureResults = (
      messages: ReadonlyArray<{
        role: string;
        toolName?: string;
        content: unknown;
        isError?: boolean;
      }>,
    ) => {
      for (const m of messages) {
        if (m?.role !== "toolResult" || !m.toolName) continue;
        const text =
          typeof m.content === "string"
            ? m.content
            : Array.isArray(m.content)
              ? m.content
                  .map((b) =>
                    typeof b === "object" && b !== null && "text" in b ? String(b.text) : "",
                  )
                  .join("")
              : "";
        const sig = `${m.toolName}\0${text}`;
        if (seenResults.has(sig)) continue;
        seenResults.add(sig);
        toolResults.push({ name: m.toolName, text, isError: m.isError });
      }
    };

    const prov = fauxProvider({ models: [{ id: "admin-state-model" }] });
    prov.setResponses([
      // Turn 1 (main chat migration): seed seen IDs -> forget old memory (must NOT be tainted!) -> inspect summary -> reply.
      () =>
        fauxAssistantMessage(
          fauxToolCall("schedule_state", {
            id: "sched-migrate",
            action: "seen_mark",
            keys: ["hn:5001", "hn:5002", "hn:5003"],
          }),
          { stopReason: "toolUse" },
        ),
      (ctx) => {
        captureResults(ctx.messages as never);
        return fauxAssistantMessage(fauxToolCall("memory_forget", { id: "mem_old_hn_1" }), {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        captureResults(ctx.messages as never);
        return fauxAssistantMessage(
          fauxToolCall("schedule_state", { id: "sched-migrate", action: "summary" }),
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        captureResults(ctx.messages as never);
        return fauxAssistantMessage("Migrated and pruned.");
      },
      // Worker run: checks overlapping + new key -> sees seeded IDs already marked, saves checkpoint.
      () =>
        fauxAssistantMessage(
          fauxToolCall("schedule_seen_check", { keys: ["hn:5001", "hn:5004"] }),
          { stopReason: "toolUse" },
        ),
      (ctx) => {
        captureResults(ctx.messages as never);
        return fauxAssistantMessage(
          fauxToolCall("schedule_state_set", {
            key: "last_check",
            value: { note: "from worker run" },
          }),
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        captureResults(ctx.messages as never);
        return fauxAssistantMessage("1 new item: hn:5004.");
      },
      // Turn 2 (main chat): read worker-saved JSON via schedule_state get (taints main chat untrusted) ->
      // follow-up memory_forget must now require Tier-2 approval under enforce mode!
      () =>
        fauxAssistantMessage(
          fauxToolCall("schedule_state", {
            id: "sched-migrate",
            action: "get",
            key: "last_check",
          }),
          { stopReason: "toolUse" },
        ),
      (ctx) => {
        captureResults(ctx.messages as never);
        return fauxAssistantMessage(fauxToolCall("memory_forget", { id: "mem_old_hn_2" }), {
          stopReason: "toolUse",
        });
      },
      (ctx) => {
        captureResults(ctx.messages as never);
        return fauxAssistantMessage("Waiting for approval.");
      },
      // Turn 3 (fresh untainted turn after /new? We'll reset context first): clear seen only + reject unknown ID.
      () =>
        fauxAssistantMessage(
          fauxToolCall("schedule_state", {
            id: "sched-migrate",
            action: "clear",
            scope: "seen",
          }),
          { stopReason: "toolUse" },
        ),
      (ctx) => {
        captureResults(ctx.messages as never);
        return fauxAssistantMessage(
          fauxToolCall("schedule_state", {
            id: "sched-missing",
            action: "summary",
          }),
          { stopReason: "toolUse" },
        );
      },
      (ctx) => {
        captureResults(ctx.messages as never);
        return fauxAssistantMessage("Cleared.");
      },
    ]);

    const models = createModels();
    models.setProvider(prov.provider);
    const modelRef: ModelRef = { provider: "faux", modelId: "admin-state-model" };

    const service = await openService({
      directory,
      buildModels: () => models,
      model: modelRef,
      now: () => nowMs,
      config: AgentConfigSchema.parse({
        channels: { tell: { enabled: false } },
        policy: { labels: { mode: "enforce" } },
      }),
    });
    try {
      await service.memory.save({
        id: "mem_old_hn_1",
        kind: "note",
        provenance: "user_stated",
        title: "Old HN post 1",
        body: "hn:5001",
      });
      await service.memory.save({
        id: "mem_old_hn_2",
        kind: "note",
        provenance: "user_stated",
        title: "Old HN post 2",
        body: "hn:5002",
      });
      await service.createSchedule({
        id: "sched-migrate",
        label: "HN >1200",
        goal: "Check HN posts with >1200 upvotes using schedule_seen_check/schedule_seen_mark.",
        schedule: { kind: "interval", everyMinutes: 60 },
      });

      // Turn 1: seed seen IDs + delete old memory cleanly without triggering approval.
      await service.ask("req-migrate-1", "Migrate sched-migrate and delete mem_old_hn_1");
      expect(service.memory.get("mem_old_hn_1")).toBeNull();
      expect(service.policy.listPending()).toHaveLength(0);

      const summaryRes = toolResults.find(
        (r) => r.name === "schedule_state" && r.text.includes('"recent_seen"'),
      );
      expect(summaryRes).toBeDefined();
      const parsedSummary = JSON.parse(summaryRes?.text ?? "{}") as {
        seen_count: number;
        recent_seen: Array<{ key: string }>;
      };
      expect(parsedSummary.seen_count).toBe(3);
      expect(parsedSummary.recent_seen.map((r) => r.key).sort()).toEqual([
        "hn:5001",
        "hn:5002",
        "hn:5003",
      ]);

      // Worker run immediately sees seeded hn:5001 as seen and only hn:5004 as unseen.
      const run1 = await service.runScheduleNow("sched-migrate");
      await service.harness.waitForTask(run1.taskId, context);
      const workerCheck = toolResults.find((r) => r.name === "schedule_seen_check");
      expect(JSON.parse(workerCheck?.text ?? "{}")).toEqual({
        unseen: ["hn:5004"],
        seen: ["hn:5001"],
        total_tracked: 3,
      });

      // Turn 2: reading worker-written JSON via schedule_state get taints main chat untrusted.
      await service.ask("req-migrate-2", "Inspect last_check and forget mem_old_hn_2");
      expect(service.memory.get("mem_old_hn_2")).not.toBeNull();
      expect(service.policy.listPending().some((a) => a.toolName === "memory_forget")).toBe(true);

      // Reset main chat labels and test clear(scope="seen") + unknown schedule rejection.
      await service.resetContext();
      await service.ask("req-migrate-3", "Clear seen keys and check missing schedule");
      const inspectStore = new ScheduleStateStore(service.store.appDb, { now: () => nowMs });
      expect(inspectStore.getSummary("sched-migrate")).toEqual({ seenCount: 0, stateKeyCount: 1 });
      const missingRes = toolResults.find(
        (r) => r.name === "schedule_state" && r.text.includes("Schedule not found: sched-missing"),
      );
      expect(missingRes).toBeDefined();
    } finally {
      await service.close();
    }
  });
});
