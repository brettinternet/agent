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
import { openService } from "../service.ts";
import { fake, testDirectory as makeTestDir } from "../tests/test-support.ts";
import { type ScheduleRunEvent, SchedulesDoc } from "./schedules.ts";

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
        context: { lazy_loading: true },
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

      // Mutating schedule tools and deep-task tools are excluded from scheduled worker sessions.
      expect(childToolsSeen[0]?.length).toBeGreaterThan(0);
      expect(childToolsSeen[0]).not.toContain("schedule_create");
      expect(childToolsSeen[0]).not.toContain("schedule_delete");
      expect(childToolsSeen[0]).not.toContain("run_deep_task");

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
    // Return error stopReason so generation fails deterministically across 3 runs (retry maxRetries: 1 -> 2 attempts per run).
    prov.setResponses(
      Array.from({ length: 10 }, () =>
        fauxAssistantMessage("", { stopReason: "error", errorMessage: "upstream outage" }),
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

    for (let run = 1; run <= 3; run += 1) {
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
      expect(alerts).toHaveLength(1);
      expect(alerts[0]?.autoPaused).toBe(true);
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
});
