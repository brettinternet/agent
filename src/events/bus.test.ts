import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { AgentConfigSchema } from "../config.ts";
import { startMockHerdrCoreServer } from "../herdr/test-mock.ts";
import { createHerdrInboxRouterHandler } from "../herdr/watcher.ts";
import { InboxRouter } from "../inbox/router.ts";
import { InboxStore } from "../inbox/store.ts";
import { openService } from "../service.ts";
import { fake, testDirectory } from "../tests/test-support.ts";
import { SessionEventBus } from "./bus.ts";
import { couldStillBeNoReply } from "./pi-bridge.ts";
import { DEFAULT_SESSION_ID, type DurableSessionEvent, type SessionEvent } from "./types.ts";

function openTestDb(filePath = ":memory:"): Database {
  const db = new Database(filePath, { create: true });
  db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL");
  return db;
}

async function waitFor<T>(check: () => T | undefined | false, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const val = check();
    if (val) return val;
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await Bun.sleep(15);
  }
}

describe("SessionEventBus durable replay log and live pub/sub", () => {
  test("enforces monotonic per-session seq, isolates sessions, and keeps live deltas non-durable", () => {
    const db = openTestDb();
    try {
      const bus = new SessionEventBus(db);
      const received: SessionEvent[] = [];

      // Throwing listener must not break subsequent subscribers.
      bus.subscribe(() => {
        throw new Error("boom");
      });
      const unsub = bus.subscribe((ev) => received.push(ev));

      const e1 = bus.emitDurable({ type: "run.started", runId: "r1", trigger: "user" }, "main");
      const live1 = bus.emitLive({
        type: "text.delta",
        runId: "r1",
        messageId: "m1",
        delta: "Hello ",
      });
      const live2 = bus.emitLive({
        type: "thinking.delta",
        runId: "r1",
        messageId: "m1",
        delta: "Reasoning…",
      });
      const e2 = bus.emitDurable(
        { type: "run.finished", runId: "r1", status: "completed" },
        "main",
      );
      const other1 = bus.emitDurable(
        { type: "run.started", runId: "r_other", trigger: "schedule" },
        "secondary",
      );

      unsub();

      expect(e1.seq).toBe(1);
      expect(e2.seq).toBe(2);
      expect(other1.seq).toBe(1);
      expect(other1.epoch).not.toBe(e1.epoch);
      expect(live1.kind).toBe("live");
      expect(live2.kind).toBe("live");

      // Live events reached subscribers but were never persisted or assigned a seq.
      expect(received.map((ev) => ev.type)).toEqual([
        "run.started",
        "text.delta",
        "thinking.delta",
        "run.finished",
        "run.started",
      ]);

      const replayedMain = bus.replay("main", 0);
      expect(replayedMain.events.map((ev) => [ev.seq, ev.type])).toEqual([
        [1, "run.started"],
        [2, "run.finished"],
      ]);

      const replayedOther = bus.replay("secondary", 0);
      expect(replayedOther.events.map((ev) => [ev.seq, ev.type])).toEqual([[1, "run.started"]]);
    } finally {
      db.close();
    }
  });

  test("uses primary-key index for replay (seq > lastSeq) and supports cursor pagination and history", () => {
    const db = openTestDb();
    try {
      const bus = new SessionEventBus(db);
      for (let i = 1; i <= 6; i++) {
        bus.emitDurable({
          type: "marker.created",
          markerId: `mk_${i}`,
          kind: "context_compacted",
          label: `step ${i}`,
        });
      }

      const plan = db
        .prepare(
          `EXPLAIN QUERY PLAN
           SELECT seq, type, ts, payload_json
           FROM session_events
           WHERE session_id = ? AND seq > ?
           ORDER BY seq ASC
           LIMIT ?`,
        )
        .all("main", 2, 10) as Array<{ detail: string }>;
      const planText = plan.map((row) => row.detail).join(" ");
      expect(planText).toMatch(/SEARCH session_events USING INDEX/i);

      const meta = bus.getMeta("main");
      const page1 = bus.replayOrSnapshot(
        "main",
        { epoch: meta.epoch, lastSeq: 2 },
        { replayLimit: 2 },
      );
      expect(page1.kind).toBe("replay");
      if (page1.kind === "replay") {
        expect(page1.events.map((ev) => ev.seq)).toEqual([3, 4]);
        expect(page1.hasMore).toBe(true);
      }

      const page2 = bus.replayOrSnapshot(
        "main",
        { epoch: meta.epoch, lastSeq: 4 },
        { replayLimit: 10 },
      );
      expect(page2.kind).toBe("replay");
      if (page2.kind === "replay") {
        expect(page2.events.map((ev) => ev.seq)).toEqual([5, 6]);
        expect(page2.hasMore).toBe(false);
      }

      const older = bus.history("main", { beforeSeq: 5, limit: 2 });
      expect(older.events.map((ev) => ev.seq)).toEqual([3, 4]);
      expect(older.hasMore).toBe(true);
    } finally {
      db.close();
    }
  });

  test("prunes bounded retention by count and age and falls back to snapshot on truncated, cold, mismatched, or ahead cursors", () => {
    const db = openTestDb();
    let nowMs = 1_700_000_000_000;
    try {
      const bus = new SessionEventBus(db, {
        now: () => nowMs,
        maxEventsPerSession: 4,
        maxAgeMs: 60_000,
        pruneInterval: 1,
        getSnapshotState: () => ({
          pendingApprovals: [],
          activeRuns: [{ runId: "run_live", trigger: "user", startedAt: nowMs }],
          activeSubagents: [],
        }),
      });

      for (let i = 1; i <= 7; i++) {
        nowMs += 1_000;
        bus.emitDurable({
          type: "marker.created",
          markerId: `mk_${i}`,
          kind: "context_reset",
          label: `m${i}`,
        });
      }

      const meta = bus.getMeta("main");
      expect(meta.lastSeq).toBe(7);
      expect(meta.prunedThroughSeq).toBe(3);

      // Exact boundary (lastSeq === prunedThroughSeq = 3) replays 4..7 without fallback.
      const exactBoundary = bus.replayOrSnapshot("main", { epoch: meta.epoch, lastSeq: 3 });
      expect(exactBoundary.kind).toBe("replay");
      if (exactBoundary.kind === "replay") {
        expect(exactBoundary.events.map((e) => e.seq)).toEqual([4, 5, 6, 7]);
      }

      // Truncated cursor (lastSeq < prunedThroughSeq) triggers snapshot fallback.
      const truncated = bus.replayOrSnapshot("main", { epoch: meta.epoch, lastSeq: 2 });
      expect(truncated.kind).toBe("snapshot");
      if (truncated.kind === "snapshot") {
        expect(truncated.reason).toBe("truncated");
        expect(truncated.snapshot.epoch).toBe(meta.epoch);
        expect(truncated.snapshot.lastSeq).toBe(7);
        expect(truncated.snapshot.minRetainedSeq).toBe(4);
        expect(truncated.snapshot.events.map((e) => e.seq)).toEqual([4, 5, 6, 7]);
        expect(truncated.snapshot.activeRuns).toHaveLength(1);
      }

      // Cold start, epoch mismatch, and ahead cursor all fall back cleanly.
      const cold = bus.replayOrSnapshot("main", null);
      expect(cold.kind === "snapshot" && cold.reason === "cold_start").toBe(true);

      const wrongEpoch = bus.replayOrSnapshot("main", { epoch: "deadbeef0000", lastSeq: 5 });
      expect(wrongEpoch.kind === "snapshot" && wrongEpoch.reason === "epoch_mismatch").toBe(true);

      const ahead = bus.replayOrSnapshot("main", { epoch: meta.epoch, lastSeq: 99 });
      expect(ahead.kind === "snapshot" && ahead.reason === "cursor_ahead").toBe(true);

      // Age-based pruning clears all stale rows while preserving monotonic lastSeq.
      nowMs += 120_000;
      const deleted = bus.prune("main", nowMs);
      expect(deleted).toBe(4);
      const afterAge = bus.getMeta("main");
      expect(afterAge.lastSeq).toBe(7);
      expect(afterAge.prunedThroughSeq).toBe(7);

      const next = bus.emitDurable({
        type: "marker.created",
        markerId: "mk_8",
        kind: "context_compacted",
      });
      expect(next.seq).toBe(8);
    } finally {
      db.close();
    }
  });

  test("preserves epoch, monotonic seq, and replay log across abrupt restart on WAL SQLite", async () => {
    const dir = await testDirectory();
    const dbPath = join(dir, "app.sqlite");

    let savedEpoch: string;
    const db1 = openTestDb(dbPath);
    try {
      const bus1 = new SessionEventBus(db1, { maxEventsPerSession: 10, pruneInterval: 10 });
      const e1 = bus1.emitDurable({ type: "run.started", runId: "r1", trigger: "user" });
      const e2 = bus1.emitDurable({ type: "run.finished", runId: "r1", status: "completed" });
      savedEpoch = e1.epoch;
      expect(e1.seq).toBe(1);
      expect(e2.seq).toBe(2);
      // Close without manual WAL checkpoint to verify WAL crash durability.
    } finally {
      db1.close();
    }

    const db2 = openTestDb(dbPath);
    try {
      const bus2 = new SessionEventBus(db2, { maxEventsPerSession: 10, pruneInterval: 10 });
      const meta = bus2.getMeta(DEFAULT_SESSION_ID);
      expect(meta.epoch).toBe(savedEpoch);
      expect(meta.lastSeq).toBe(2);

      const e3 = bus2.emitDurable({ type: "run.started", runId: "r2", trigger: "event" });
      expect(e3.epoch).toBe(savedEpoch);
      expect(e3.seq).toBe(3);

      const resumed = bus2.replayOrSnapshot(DEFAULT_SESSION_ID, {
        epoch: savedEpoch,
        lastSeq: 1,
      });
      expect(resumed.kind).toBe("replay");
      if (resumed.kind === "replay") {
        expect(resumed.events.map((e) => e.seq)).toEqual([2, 3]);
      }
    } finally {
      db2.close();
    }
  });
});

describe("AgentService live event bus integration", () => {
  test("emits text/thinking deltas, tools, approvals, deep-worker subagents, and unsolicited schedule/Watch/Herdr events", async () => {
    const dir = await testDirectory();
    const { models, model } = fake([
      // Turn 1: thinking + tool call (host_time) + final text answer
      fauxAssistantMessage(
        [fauxThinking("Checking the host clock first."), fauxToolCall("host_time", {})],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([
        fauxThinking("Formatting answer."),
        fauxText("The time check succeeded."),
      ]),
      // Turn 2: Tier-2 approval-gated tool (imessage_send)
      fauxAssistantMessage(
        fauxToolCall("imessage_send", { to: "+15550199", text: "Hello from test" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Approval requested."),
      // Turn 3: Deep worker child conversation answer
      fauxAssistantMessage("Deep synthesis complete."),
      // Turn 4: Recurring schedule child conversation answer
      fauxAssistantMessage("Morning digest: all clear."),
      // Turn 5: Proactive Watch delta (replied)
      fauxAssistantMessage("Watch alert: urgent ticket on work-a."),
      // Turn 6: Proactive Watch delta (NO_REPLY suppressed)
      fauxAssistantMessage("NO_REPLY"),
    ]);

    const herdrMock = await startMockHerdrCoreServer({
      terminals: [
        {
          address: "t1",
          name: "worker-1",
          argv: ["pi"],
          cwd: dir,
          state: "live",
          status: { state: "blocked", app: "pi", kind: "permission" },
          status_ms: 1000,
          turn: 1,
          reported: true,
        },
      ],
      readTextByAddress: { t1: "Waiting for input" },
    });

    const config = AgentConfigSchema.parse({
      extensions: {
        macos: { imessage_send: true },
        herdr: {
          enabled: true,
          session: "test-session",
          socket: herdrMock.socketPath,
          allowed_roots: [dir],
        },
      },
    });

    const deepCompletions: string[] = [];
    const scheduleRuns: string[] = [];
    const herdrAlerts: string[] = [];

    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config,
      platform: "darwin",
      runner: {
        async exec(argv) {
          const cmd = argv[0];
          if (cmd === "osascript") {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ sent: true, to: "+15550199" }),
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "{}", stderr: "" };
        },
      },
      onDeepJobComplete: (completion) => {
        deepCompletions.push(completion.id);
      },
      onScheduleRun: (event) => {
        scheduleRuns.push(event.id);
        return true;
      },
      onHerdrAlert: (alert) => {
        herdrAlerts.push(alert.name);
      },
    });

    const observed: SessionEvent[] = [];
    const unsub = service.events.subscribe((ev) => observed.push(ev));

    try {
      // 1. User turn with thinking, tool call, and final text.
      const reply1 = await service.ask("req-1", "What time is it?");
      expect(reply1).toContain("The time check succeeded.");

      await waitFor(() =>
        observed.find((ev) => ev.kind === "durable" && ev.type === "run.finished"),
      );

      expect(observed.some((ev) => ev.kind === "live" && ev.type === "thinking.delta")).toBe(true);
      expect(observed.some((ev) => ev.kind === "live" && ev.type === "text.delta")).toBe(true);
      expect(
        observed.some(
          (ev) =>
            ev.kind === "durable" && ev.type === "tool.started" && ev.data.name === "host_time",
        ),
      ).toBe(true);
      expect(
        observed.some(
          (ev) =>
            ev.kind === "durable" &&
            ev.type === "tool.completed" &&
            ev.data.name === "host_time" &&
            ev.data.status === "ok",
        ),
      ).toBe(true);

      // 2. Approval request + direct host execution resolution.
      await service.ask("req-2", "Send an iMessage");
      const pending = service.policy.listPending();
      expect(pending).toHaveLength(1);
      const approvalId = pending[0]?.id;
      if (!approvalId) throw new Error("Expected pending approval");

      await waitFor(() =>
        observed.find(
          (ev) =>
            ev.kind === "durable" &&
            ev.type === "approval.requested" &&
            ev.data.approvalId === approvalId,
        ),
      );

      const resolved = await service.resolveApproval(approvalId, "approved");
      expect(resolved.ok).toBe(true);
      expect(
        observed.some(
          (ev) =>
            ev.kind === "durable" &&
            ev.type === "approval.resolved" &&
            ev.data.approvalId === approvalId &&
            ev.data.decision === "approved",
        ),
      ).toBe(true);
      expect(
        observed.some(
          (ev) =>
            ev.kind === "durable" &&
            ev.type === "tool.completed" &&
            ev.data.approvalId === approvalId &&
            ev.data.status === "ok",
        ),
      ).toBe(true);

      // 3. Background deep-worker subagent.
      const deepJob = await service.startDeepTask({
        label: "Quarterly synthesis",
        goal: "Summarize quarterly metrics",
      });
      const completedSubagent = await waitFor(() =>
        observed.find(
          (ev) =>
            ev.kind === "durable" &&
            ev.type === "subagent.completed" &&
            ev.data.subagentId === deepJob.id,
        ),
      );
      expect(
        completedSubagent?.kind === "durable" && completedSubagent.type === "subagent.completed"
          ? completedSubagent.data.summary
          : undefined,
      ).toBe("Completed: Quarterly synthesis");
      expect(
        observed.some(
          (ev) =>
            ev.kind === "durable" &&
            ev.type === "subagent.started" &&
            ev.data.subagentId === deepJob.id,
        ),
      ).toBe(true);
      expect(deepCompletions).toContain(deepJob.id);

      // 4. Unsolicited recurring schedule run.
      const sched = await service.createSchedule({
        label: "Morning digest",
        goal: "Summarize morning status",
        schedule: { kind: "interval", everyMinutes: 60 },
      });
      await service.runScheduleNow(sched.id);
      await waitFor(() =>
        observed.find(
          (ev) =>
            ev.kind === "durable" &&
            ev.type === "message.created" &&
            ev.data.origin === "schedule" &&
            ev.data.source === `schedule:${sched.id}`,
        ),
      );
      expect(scheduleRuns).toContain(sched.id);

      // 5. Unsolicited proactive Watch delta (delivered + NO_REPLY suppressed).
      const watchReply = await service.ask(
        "watch:work-a:batch1",
        '<watch_delta host="work-a">urgent ticket</watch_delta>',
        "followUp",
        { sourceHost: "work-a" },
      );
      expect(watchReply).toContain("urgent ticket");
      await waitFor(() =>
        observed.find(
          (ev) =>
            ev.kind === "durable" &&
            ev.type === "message.created" &&
            ev.data.role === "assistant" &&
            ev.data.origin === "proactive" &&
            ev.data.source === "watch:work-a",
        ),
      );

      const silentWatch = await service.ask(
        "watch:work-a:batch2",
        '<watch_delta host="work-a">noise</watch_delta>',
        "followUp",
        { sourceHost: "work-a" },
      );
      expect(silentWatch).toBe("NO_REPLY");
      await service.root.waitForIdle(context);
      const watchAssistantMsgs = observed.filter(
        (ev): ev is DurableSessionEvent =>
          ev.kind === "durable" &&
          ev.type === "message.created" &&
          ev.data.role === "assistant" &&
          ev.data.source === "watch:work-a",
      );
      expect(watchAssistantMsgs).toHaveLength(1);
      // Internal proactive/schedule prompts must never leak as user bubbles or `<harness>` tool rows.
      expect(
        observed.some(
          (ev) =>
            ev.kind === "durable" &&
            ev.type === "message.created" &&
            ev.data.role === "user" &&
            ev.data.origin !== "user",
        ),
      ).toBe(false);
      expect(
        observed.some(
          (ev) =>
            ev.kind === "durable" &&
            (ev.type === "tool.started" || ev.type === "tool.completed") &&
            ev.data.name === "<harness>",
        ),
      ).toBe(false);

      // 6. Unsolicited Herdr socket alert routed through unified InboxStore + InboxRouter.
      expect(service.herdr).not.toBeNull();
      const herdr = service.herdr;
      if (!herdr) throw new Error("Expected herdr integration");
      const inboxStore = new InboxStore(service.store.appDb);
      const inboxRouter = new InboxRouter({
        store: inboxStore,
        config: AgentConfigSchema.parse({}).inbox,
        autoScheduleTimers: false,
        triageEvent: async (event) => ({
          ok: true,
          decision: {
            action: "notify_now",
            urgency: event.urgency,
            summary: event.summary,
            reason: "blocked herdr agent",
          },
        }),
        submitAndWait: async () => null,
        emitToEventBus: (alert) => {
          service.events.emitDurable(
            {
              type: "message.created",
              messageId: alert.messageId,
              role: "assistant",
              origin: "proactive",
              source: alert.source,
              pushUrgency: alert.pushUrgency,
              notificationTag: alert.notificationTag,
              parts: [{ type: "text", text: alert.text }],
            },
            DEFAULT_SESSION_ID,
          );
        },
      });
      const routeHerdr = createHerdrInboxRouterHandler({ store: inboxStore, router: inboxRouter });
      herdr.watcher.addAlertListener(routeHerdr);
      herdr.watcher.watch(["worker-1"], ["blocked"]);
      await herdr.watcher.start();
      await waitFor(() =>
        observed.find(
          (ev) =>
            ev.kind === "durable" &&
            ev.type === "message.created" &&
            ev.data.role === "assistant" &&
            ev.data.origin === "proactive" &&
            ev.data.source === "inbox:triage:herdr_local",
        ),
      );
      expect(herdrAlerts).toContain("worker-1");
      await inboxRouter.stop();

      // 7. Context reset marker + verify strictly monotonic seq across all durable events.
      await service.resetContext("fresh start");
      const durableObserved = observed.filter(
        (ev): ev is DurableSessionEvent => ev.kind === "durable",
      );
      expect(durableObserved.length).toBeGreaterThan(10);
      for (let i = 1; i < durableObserved.length; i++) {
        const current = durableObserved[i];
        const previous = durableObserved[i - 1];
        expect(current?.seq).toBe((previous?.seq ?? 0) + 1);
      }

      const lastSeqBeforeClose = service.events.getMeta(DEFAULT_SESSION_ID).lastSeq;
      const epochBeforeClose = service.events.getMeta(DEFAULT_SESSION_ID).epoch;
      unsub();
      await service.close();

      // 8. Restart AgentService on the same .state directory and verify replay & monotonic seq.
      const { models: models2, model: model2 } = fake([fauxAssistantMessage("After restart")]);
      const service2 = await openService({
        directory: dir,
        buildModels: () => models2,
        model: model2,
        config: AgentConfigSchema.parse({}),
      });
      try {
        const meta2 = service2.events.getMeta(DEFAULT_SESSION_ID);
        expect(meta2.epoch).toBe(epochBeforeClose);
        expect(meta2.lastSeq).toBe(lastSeqBeforeClose);

        const afterRestartReply = await service2.ask("req-after-restart", "Hello again");
        expect(afterRestartReply).toBe("After restart");
        await service2.root.waitForIdle(context);

        const replay = service2.events.replayOrSnapshot(DEFAULT_SESSION_ID, {
          epoch: epochBeforeClose,
          lastSeq: lastSeqBeforeClose,
        });
        expect(replay.kind).toBe("replay");
        if (replay.kind === "replay") {
          expect(replay.events.length).toBeGreaterThan(0);
          expect(replay.events[0]?.seq).toBe(lastSeqBeforeClose + 1);
        }
      } finally {
        await service2.close();
      }
    } finally {
      unsub();
      await service.close().catch(() => {});
      await herdrMock.close();
    }
  });

  test("suppresses NO_REPLY text/thinking deltas and assistant message after approval block while flushing short prefixes like 'No'", async () => {
    expect(couldStillBeNoReply("")).toBe(true);
    expect(couldStillBeNoReply("  \n")).toBe(true);
    expect(couldStillBeNoReply("No")).toBe(true);
    expect(couldStillBeNoReply("  no_reply \n")).toBe(true);
    expect(couldStillBeNoReply("No problem")).toBe(false);
    expect(couldStillBeNoReply("NO_REPLY!")).toBe(false);

    const dir = await testDirectory();
    const { models, model } = fake([
      // Turn 1: approval-gated tool blocked -> model thinks and returns NO_REPLY.
      fauxAssistantMessage(
        fauxToolCall("imessage_send", { to: "+15550001111", text: "On my way" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([
        fauxThinking("Approval card already shown; staying silent."),
        fauxText("NO_REPLY"),
      ]),
      // Turn 2: legitimate short answer that is a prefix of NO_REPLY.
      fauxAssistantMessage(fauxText("No")),
    ]);

    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config: AgentConfigSchema.parse({
        extensions: {
          macos: {
            calendar: false,
            reminders: false,
            contacts: false,
            notes: false,
            imessage_send: true,
          },
        },
        policy: { approve: ["imessage_send"] },
      }),
      platform: "darwin",
    });

    const observed: SessionEvent[] = [];
    const unsub = service.events.subscribe((ev) => observed.push(ev));

    try {
      const reply1 = await service.ask("cli:appr-silent", "Text Alex I am on my way");
      expect(reply1).toBe("NO_REPLY");
      await service.root.waitForIdle(context);

      await waitFor(() =>
        observed.find((ev) => ev.kind === "durable" && ev.type === "run.finished"),
      );

      expect(observed.some((ev) => ev.kind === "durable" && ev.type === "approval.requested")).toBe(
        true,
      );
      expect(
        observed.some(
          (ev) => ev.kind === "live" && (ev.type === "text.delta" || ev.type === "thinking.delta"),
        ),
      ).toBe(false);
      expect(
        observed.some(
          (ev) =>
            ev.kind === "durable" && ev.type === "message.created" && ev.data.role === "assistant",
        ),
      ).toBe(false);

      // Turn 2: short "No" reply must flush text.delta and emit message.created.
      observed.length = 0;
      const reply2 = await service.ask("cli:short-no", "Did that send already?");
      expect(reply2).toBe("No");
      await service.root.waitForIdle(context);

      await waitFor(() =>
        observed.find(
          (ev) =>
            ev.kind === "durable" && ev.type === "message.created" && ev.data.role === "assistant",
        ),
      );
      const streamedNo = observed
        .filter((ev) => ev.kind === "live" && ev.type === "text.delta")
        .map((ev) => (ev.kind === "live" && ev.type === "text.delta" ? ev.data.delta : ""))
        .join("");
      expect(streamedNo).toBe("No");
    } finally {
      unsub();
      await service.close();
    }
  });

  test("indexes entryId -> messageId/seq with O(log N) PK seeks, bindEntryToMessage, nearest fallback, backfill, and pruning", () => {
    const db = new Database(":memory:");
    try {
      const bus = new SessionEventBus(db, {
        maxEventsPerSession: 4,
        maxAgeMs: 0,
        pruneInterval: 100,
      });

      // 1. Direct entryId on message.created
      const ev1 = bus.emitDurable({
        type: "message.created",
        messageId: "msg_a1",
        role: "assistant",
        origin: "user",
        entryId: 10,
        parts: [{ type: "text", text: "First answer" }],
      });
      expect(bus.resolveMessageByEntry("main", 10)).toEqual({
        messageId: "msg_a1",
        seq: ev1.seq,
        exact: true,
      });

      // 2. Non-bubble entry (e.g. tool-result at entry 8) falls back to enclosing turn's bubble (entry 10)
      expect(bus.resolveMessageByEntry("main", 8)).toEqual({
        messageId: "msg_a1",
        seq: ev1.seq,
        exact: false,
      });
      // Far-away entry outside ±50 window does not falsely match
      expect(bus.resolveMessageByEntry("main", 200)).toBeNull();

      // 3. Pre-emitted USP user message bound via bindEntryToMessage
      const ev2 = bus.emitDurable({
        type: "message.created",
        messageId: "msg_usp_u1",
        role: "user",
        origin: "user",
        parts: [{ type: "text", text: "User question" }],
      });
      expect(bus.bindEntryToMessage("main", 25, "msg_usp_u1")).toBe(true);
      expect(bus.resolveMessageByEntry("main", 25)).toEqual({
        messageId: "msg_usp_u1",
        seq: ev2.seq,
        exact: true,
      });

      // 4. Verify SQLite uses the primary-key index (no full-table SCAN)
      const plan = db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT message_id, seq FROM session_message_entries WHERE session_id = ? AND entry_id = ?",
        )
        .all("main", 10) as Array<{ detail: string }>;
      expect(plan.some((p) => p.detail.includes("SEARCH session_message_entries USING"))).toBe(
        true,
      );
      expect(plan.some((p) => p.detail.includes("SCAN"))).toBe(false);

      // 5. message.deleted removes the mapping
      bus.emitDurable({ type: "message.deleted", messageId: "msg_usp_u1" });
      expect(bus.resolveMessageByEntry("main", 25)).toEqual({
        messageId: "msg_a1",
        seq: ev1.seq,
        exact: false,
      });

      // 6. Upgrade backfill on a DB that has session_events but empty index tables
      db.exec("DELETE FROM session_message_entries; DELETE FROM session_message_seqs;");
      const bus2 = new SessionEventBus(db, {
        maxEventsPerSession: 4,
        maxAgeMs: 0,
        pruneInterval: 100,
      });
      expect(bus2.resolveMessageByEntry("main", 10)).toEqual({
        messageId: "msg_a1",
        seq: ev1.seq,
        exact: true,
      });

      // 7. Pruning removes index rows for pruned events
      for (let i = 0; i < 5; i += 1) {
        bus2.emitDurable({
          type: "message.created",
          messageId: `msg_later_${i}`,
          role: "assistant",
          origin: "user",
          entryId: 100 + i,
          parts: [{ type: "text", text: `Later ${i}` }],
        });
      }
      bus2.prune("main");
      expect(bus2.resolveMessageByEntry("main", 10)).toBeNull();
      expect(bus2.resolveMessageByEntry("main", 104)?.messageId).toBe("msg_later_4");
    } finally {
      db.close();
    }
  });
});
