import { describe, expect, test } from "bun:test";
import type { AssistantMessage, FauxResponseStep } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxText } from "@earendil-works/pi-ai/providers/faux";
import { formatStatusCommand } from "./channels/commands.ts";
import { AgentConfigSchema } from "./config.ts";
import { DEFAULT_SESSION_ID, type SessionEvent } from "./events/types.ts";
import { classifyProviderError } from "./provider-error.ts";
import {
  classifyProviderWaitError,
  type ProviderWaitNotifyEvent,
  parseResetAtMs,
} from "./provider-wait.ts";
import { openService } from "./service.ts";
import { fake, testDirectory } from "./tests/test-support.ts";

function makeErrorMessage(
  errorMessage: string,
  provider = "anthropic",
  stopReason: AssistantMessage["stopReason"] = "error",
): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "faux",
    provider,
    model: "faux-1",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    errorMessage,
    timestamp: Date.now(),
  };
}

async function waitFor<T>(
  check: () => T | undefined | false | null,
  timeoutMs = 4_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await Bun.sleep(15);
  }
}

describe("provider-wait classification and reset parsing", () => {
  test("parses reset_at from ISO timestamps, Retry-After seconds/ms/HTTP-date, epoch, and relative durations", () => {
    const nowMs = Date.parse("2026-12-18T12:00:00.000Z");

    expect(parseResetAtMs("Quota resets at 2026-12-18T13:30:00Z", nowMs)).toBe(
      Date.parse("2026-12-18T13:30:00.000Z"),
    );
    expect(parseResetAtMs("429 Too Many Requests; Retry-After: 45", nowMs)).toBe(nowMs + 45_000);
    expect(parseResetAtMs("429 rate_limit retry_after_ms=350", nowMs)).toBe(nowMs + 350);
    expect(parseResetAtMs("429; Retry-After: Fri, 18 Dec 2026 12:05:00 GMT", nowMs)).toBe(
      Date.parse("2026-12-18T12:05:00.000Z"),
    );
    expect(
      parseResetAtMs(`x-ratelimit-reset: ${Math.floor((nowMs + 120_000) / 1000)}`, nowMs),
    ).toBe(nowMs + 120_000);
    expect(parseResetAtMs("Usage limit reached, resets in 1h 30m", nowMs)).toBe(
      nowMs + 90 * 60_000,
    );
    expect(parseResetAtMs("429 Too Many Requests", nowMs)).toBeUndefined();
  });

  test("classifies rate_limit, quota_reset, retry_backoff, and rejects non-waitable errors", () => {
    const nowMs = Date.parse("2026-12-18T12:00:00.000Z");

    const rl = classifyProviderWaitError(
      makeErrorMessage("429 Too Many Requests: tokens per minute exceeded. Retry-After: 30"),
      nowMs,
    );
    expect(rl?.kind).toBe("rate_limit");
    expect(rl?.provider).toBe("Anthropic");
    expect(rl?.pool).toBe("tokens_per_minute");
    expect(rl?.resetAtMs).toBe(nowMs + 30_000);
    expect(rl?.retryNow).toBe(true);

    const quotaWithReset = classifyProviderWaitError(
      makeErrorMessage(
        "subscription_sharing_usage_limit_exceeded: resets at 2026-12-18T16:00:00Z",
        "openai-codex",
      ),
      nowMs,
    );
    expect(quotaWithReset?.kind).toBe("quota_reset");
    expect(quotaWithReset?.provider).toBe("OpenAI Codex");
    expect(quotaWithReset?.resetAtMs).toBe(Date.parse("2026-12-18T16:00:00.000Z"));
    expect(quotaWithReset?.retryNow).toBe(false);

    const transient = classifyProviderWaitError(
      makeErrorMessage("503 Service Unavailable: upstream overloaded", "openrouter"),
      nowMs,
    );
    expect(transient?.kind).toBe("retry_backoff");
    expect(transient?.provider).toBe("OpenRouter");
    expect(transient?.retryNow).toBe(true);

    expect(
      classifyProviderWaitError(makeErrorMessage("401 Unauthorized: invalid_api_key"), nowMs),
    ).toBeNull();
    expect(
      classifyProviderWaitError(makeErrorMessage("400 invalid_request_error: bad model"), nowMs),
    ).toBeNull();
    expect(
      classifyProviderWaitError(
        makeErrorMessage("prompt is too long: 210000 tokens > 200000 maximum"),
        nowMs,
      ),
    ).toBeNull();
    expect(classifyProviderError("400: API key not valid. Please pass a valid API key.")).toBe(
      "key_rejected",
    );
    // An empty account is not a wait, even when the text also mentions a limit.
    for (const text of [
      "402: Insufficient credits. Add more using the billing page",
      "402: This request requires more credits, or fewer max_tokens. Raise the weekly limit.",
    ]) {
      expect(classifyProviderWaitError(makeErrorMessage(text), nowMs)).toBeNull();
    }
  });
});

describe("durable provider wait lifecycle", () => {
  test("simulated 429 with reset time enters wait on bus/summary/status, notifies once, and completes after reset", async () => {
    const dir = await testDirectory();
    let calls = 0;
    const step: FauxResponseStep = () => {
      calls += 1;
      if (calls === 1) {
        return makeErrorMessage("429 Too Many Requests; retry_after_ms=180", "faux");
      }
      return fauxAssistantMessage([fauxText("Recovered after rate limit reset")]);
    };

    const notifications: ProviderWaitNotifyEvent[] = [];
    const { models, model } = fake([step, step]);
    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config: AgentConfigSchema.parse({
        models: {
          wait: {
            enabled: true,
            base_delay_ms: 50,
            max_delay_ms: 500,
          },
        },
      }),
      onWaitNotify: (ev) => {
        notifications.push(ev);
      },
    });

    const waitEvents: SessionEvent[] = [];
    const unsubscribe = service.events.subscribeSession(DEFAULT_SESSION_ID, (ev) => {
      if (ev.kind === "live" && ev.type === "run.wait.updated") {
        waitEvents.push(ev);
      }
    });

    try {
      const replyPromise = service.ask("req-429-reset", "Hello during 429");

      const entered = await waitFor(() =>
        waitEvents.find(
          (ev) =>
            ev.kind === "live" && ev.data.type === "run.wait.updated" && ev.data.wait !== null,
        ),
      );
      expect(entered.kind).toBe("live");
      if (entered.kind === "live" && entered.data.type === "run.wait.updated") {
        expect(entered.data.wait?.kind).toBe("rate_limit");
        expect(entered.data.wait?.provider).toBe("Faux");
        expect(entered.data.wait?.resetAt).toBeDefined();
        expect(entered.data.wait?.retryNow).toBe(true);
      }

      // Active wait is visible in /status and snapshot activeRuns.
      const activeWait = service.getActiveWait();
      expect(activeWait?.kind).toBe("rate_limit");
      expect(activeWait?.resetAt).toBeDefined();
      const statusMd = formatStatusCommand({
        provider: service.model.provider,
        modelId: service.model.modelId,
        thinkingLevel: service.thinkingLevel,
        activeWait,
        pendingApprovals: 0,
        watchHosts: [],
        herdrWatches: [],
      });
      expect(statusMd).toContain("**Wait:** rate limit (Faux)");
      expect(statusMd).toContain("resets in");

      const reply = await replyPromise;
      expect(reply).toBe("Recovered after rate limit reset");
      expect(calls).toBe(2);
      expect(service.getActiveWait()).toBeNull();
      expect(notifications.length).toBe(1);
      expect(notifications[0]?.wait.kind).toBe("rate_limit");

      const cleared = waitEvents.find(
        (ev) => ev.kind === "live" && ev.data.type === "run.wait.updated" && ev.data.wait === null,
      );
      expect(cleared).toBeDefined();
    } finally {
      unsubscribe();
      await service.close();
    }
  });

  test("simulated 429 without reset time omits resetAt, backs off, and completes on retry", async () => {
    const dir = await testDirectory();
    let calls = 0;
    const step: FauxResponseStep = () => {
      calls += 1;
      if (calls === 1) {
        return makeErrorMessage("429 Too Many Requests", "faux");
      }
      return fauxAssistantMessage([fauxText("Recovered without reset header")]);
    };

    const { models, model } = fake([step, step]);
    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config: AgentConfigSchema.parse({
        models: {
          wait: {
            enabled: true,
            base_delay_ms: 80,
            max_delay_ms: 500,
          },
        },
      }),
    });

    const waitEvents: SessionEvent[] = [];
    const unsubscribe = service.events.subscribeSession(DEFAULT_SESSION_ID, (ev) => {
      if (ev.kind === "live" && ev.type === "run.wait.updated") {
        waitEvents.push(ev);
      }
    });

    try {
      const reply = await service.ask("req-429-no-reset", "Hello bare 429");
      expect(reply).toBe("Recovered without reset header");
      expect(calls).toBe(2);

      const entered = waitEvents.find(
        (ev) => ev.kind === "live" && ev.data.type === "run.wait.updated" && ev.data.wait !== null,
      );
      expect(entered).toBeDefined();
      if (entered?.kind === "live" && entered.data.type === "run.wait.updated") {
        expect(entered.data.wait?.kind).toBe("rate_limit");
        expect(entered.data.wait?.provider).toBe("Faux");
        expect(entered.data.wait?.resetAt).toBeUndefined();
        expect(entered.data.wait?.attempt).toBe(1);
        expect(entered.data.wait?.retryNow).toBe(true);
      }
    } finally {
      unsubscribe();
      await service.close();
    }
  });

  test("waiting turn survives a restart mid-wait and completes after the reset", async () => {
    const dir = await testDirectory();
    const waitConfig = AgentConfigSchema.parse({
      models: {
        wait: {
          enabled: true,
          base_delay_ms: 100,
          max_delay_ms: 1_000,
        },
      },
    });

    const firstFake = fake([
      () => makeErrorMessage("429 Too Many Requests; retry_after_ms=350", "faux"),
    ]);
    const service1 = await openService({
      directory: dir,
      buildModels: () => firstFake.models,
      model: firstFake.model,
      config: waitConfig,
    });

    let originalRunId: string | undefined;
    try {
      const submission1 = await service1.submit("req-restart-wait", "Survive restart");
      expect(submission1.id).toBeGreaterThan(0);

      await waitFor(() => service1.getActiveWait()?.kind === "rate_limit");
      originalRunId = service1.getActiveWaitEntries()[0]?.runId;
      expect(originalRunId).toBeDefined();
    } finally {
      // Graceful close mid-wait must preserve the durable task and persisted wait row.
      await service1.close();
    }

    let resumedCalls = 0;
    const secondFake = fake([
      () => {
        resumedCalls += 1;
        return fauxAssistantMessage([fauxText("Completed after restart mid-wait")]);
      },
    ]);
    const service2 = await openService({
      directory: dir,
      buildModels: () => secondFake.models,
      model: secondFake.model,
      config: waitConfig,
    });

    const resumedEvents: SessionEvent[] = [];
    const unsubscribe = service2.events.subscribeSession(DEFAULT_SESSION_ID, (ev) => {
      resumedEvents.push(ev);
    });

    try {
      // Wait for the resumed turn to finish after the remaining reset window elapses.
      const finished = await waitFor(() => {
        const replayed = service2.events.replay(DEFAULT_SESSION_ID, 0, 200);
        return replayed.events.find(
          (ev) => ev.data.type === "run.finished" && ev.data.status === "completed",
        );
      });
      expect(finished.data.type).toBe("run.finished");
      if (finished.data.type === "run.finished") {
        expect(finished.data.runId).toBe(originalRunId ?? "");
      }
      expect(resumedCalls).toBe(1);
      expect(service2.getActiveWait()).toBeNull();

      const replayed = service2.events.replay(DEFAULT_SESSION_ID, 0, 200);
      const assistantMsg = replayed.events.find(
        (ev) => ev.data.type === "message.created" && ev.data.role === "assistant",
      );
      expect(assistantMsg).toBeDefined();
      if (assistantMsg?.data.type === "message.created") {
        const textPart = assistantMsg.data.parts.find((p) => p.type === "text");
        expect(textPart && "text" in textPart ? textPart.text : "").toBe(
          "Completed after restart mid-wait",
        );
      }
    } finally {
      unsubscribe();
      await service2.close();
    }
  });

  test("honors Stop during a wait, clears wait state, and finishes run as stopped", async () => {
    const dir = await testDirectory();
    const { models, model } = fake([
      () => makeErrorMessage("429 Too Many Requests; Retry-After: 60", "faux"),
    ]);
    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config: AgentConfigSchema.parse({
        models: {
          wait: {
            enabled: true,
            base_delay_ms: 50,
            max_delay_ms: 500,
          },
        },
      }),
    });

    const events: SessionEvent[] = [];
    const unsubscribe = service.events.subscribeSession(DEFAULT_SESSION_ID, (ev) => {
      events.push(ev);
    });

    try {
      const replyPromise = service.ask("req-stop-wait", "Stop me during wait");

      await waitFor(() =>
        events.find(
          (ev) =>
            ev.kind === "live" && ev.data.type === "run.wait.updated" && ev.data.wait !== null,
        ),
      );
      expect(service.getActiveWait()?.kind).toBe("rate_limit");

      await service.stop(false);
      const reply = await replyPromise;
      expect(reply).toBeNull();
      expect(service.getActiveWait()).toBeNull();

      const cleared = await waitFor(() =>
        events.find(
          (ev) =>
            ev.kind === "live" && ev.data.type === "run.wait.updated" && ev.data.wait === null,
        ),
      );
      expect(cleared).toBeDefined();

      const finished = await waitFor(() =>
        events.find((ev) => ev.kind === "durable" && ev.data.type === "run.finished"),
      );
      if (finished.kind === "durable" && finished.data.type === "run.finished") {
        expect(finished.data.status).toBe("stopped");
      }
    } finally {
      unsubscribe();
      await service.close();
    }
  });

  test("supports retry_now on rate_limit, refuses retry_now on quota_reset with reset_at, and queues follow-ups", async () => {
    const dir = await testDirectory();
    let calls = 0;
    const step: FauxResponseStep = () => {
      calls += 1;
      if (calls === 1) {
        return makeErrorMessage("429 Too Many Requests; Retry-After: 60", "faux");
      }
      if (calls === 2) {
        return fauxAssistantMessage([fauxText("First turn completed via retry_now")]);
      }
      return fauxAssistantMessage([fauxText("Queued follow-up completed")]);
    };

    const { models, model } = fake([step, step, step]);
    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
    });

    try {
      const firstPromise = service.ask("req-retry-now-1", "First message");
      await waitFor(() => service.getActiveWait()?.kind === "rate_limit");

      // Queue a follow-up while the first turn is waiting.
      const followUpPromise = service.ask("req-retry-now-2", "Follow-up message", "followUp");

      // Trigger retry_now immediately instead of waiting 60s.
      expect(service.retryWaitNow()).toBe(true);

      const firstReply = await firstPromise;
      expect(firstReply).toBe("First turn completed via retry_now");

      const followUpReply = await followUpPromise;
      expect(followUpReply).toBe("Queued follow-up completed");
      expect(calls).toBe(3);
    } finally {
      await service.close();
    }

    // Verify quota_reset with known reset_at sets retry_now=false and refuses retryWaitNow().
    const dir2 = await testDirectory();
    const { models: models2, model: model2 } = fake([
      () =>
        makeErrorMessage("subscription_sharing_usage_limit_exceeded: resets in 10 minutes", "faux"),
    ]);
    const service2 = await openService({
      directory: dir2,
      buildModels: () => models2,
      model: model2,
    });
    try {
      const p = service2.ask("req-quota-no-retry", "Quota test");
      const wait = await waitFor(() => service2.getActiveWait());
      expect(wait.kind).toBe("quota_reset");
      expect(wait.retryNow).toBe(false);
      expect(service2.retryWaitNow()).toBe(false);

      await service2.stop(false);
      expect(await p).toBeNull();
    } finally {
      await service2.close();
    }
  });

  test("scheduled run completes after reset instead of failing and notifies only past threshold", async () => {
    const dir = await testDirectory();
    let calls = 0;
    const step: FauxResponseStep = () => {
      calls += 1;
      if (calls === 1) {
        return makeErrorMessage("429 Too Many Requests; retry_after_ms=120", "faux");
      }
      return fauxAssistantMessage([fauxText("Morning briefing delivered after reset")]);
    };

    const shortNotifications: ProviderWaitNotifyEvent[] = [];
    const scheduleCompletions: Array<{ outcome: string; reply?: string }> = [];
    const { models, model } = fake([step, step]);
    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config: AgentConfigSchema.parse({
        models: {
          wait: {
            enabled: true,
            base_delay_ms: 50,
            max_delay_ms: 500,
            // Threshold higher than 120ms wait -> should NOT notify.
            proactive_notify_threshold_ms: 10_000,
          },
        },
      }),
      onWaitNotify: (ev) => {
        shortNotifications.push(ev);
      },
      onScheduleRun: (ev) => {
        scheduleCompletions.push({ outcome: ev.outcome, reply: ev.reply ?? undefined });
      },
    });

    try {
      const sched = await service.createSchedule({
        label: "Morning briefing",
        goal: "Summarize the day",
        schedule: { kind: "interval", everyMinutes: 60 },
      });
      await service.runScheduleNow(sched.id);

      await waitFor(() => scheduleCompletions.length > 0);
      expect(scheduleCompletions[0]?.outcome).toBe("delivered");
      expect(scheduleCompletions[0]?.reply).toContain("Morning briefing delivered after reset");
      expect(shortNotifications.length).toBe(0);
    } finally {
      await service.close();
    }

    // Now test proactive wait exceeding the configured threshold -> notifies once.
    const dir2 = await testDirectory();
    let calls2 = 0;
    const step2: FauxResponseStep = () => {
      calls2 += 1;
      if (calls2 === 1) {
        return makeErrorMessage("429 Too Many Requests; retry_after_ms=150", "faux");
      }
      return fauxAssistantMessage([fauxText("Briefing after long wait")]);
    };
    const longNotifications: ProviderWaitNotifyEvent[] = [];
    const longCompletions: Array<{ outcome: string }> = [];
    const { models: models2, model: model2 } = fake([step2, step2]);
    const service2 = await openService({
      directory: dir2,
      buildModels: () => models2,
      model: model2,
      config: AgentConfigSchema.parse({
        models: {
          wait: {
            enabled: true,
            base_delay_ms: 50,
            max_delay_ms: 500,
            // Threshold lower than 150ms wait -> notifies once.
            proactive_notify_threshold_ms: 50,
          },
        },
      }),
      onWaitNotify: (ev) => {
        longNotifications.push(ev);
      },
      onScheduleRun: (ev) => {
        longCompletions.push({ outcome: ev.outcome });
      },
    });

    try {
      const sched2 = await service2.createSchedule({
        label: "Evening briefing",
        goal: "Wrap up the day",
        schedule: { kind: "interval", everyMinutes: 60 },
      });
      await service2.runScheduleNow(sched2.id);

      await waitFor(() => longCompletions.length > 0);
      expect(longCompletions[0]?.outcome).toBe("delivered");
      expect(longNotifications.length).toBe(1);
      expect(longNotifications[0]?.trigger).toBe("schedule");
    } finally {
      await service2.close();
    }
  });
});
