import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { hostname } from "node:os";
import { type AutopilotConfig, AutopilotConfigSchema } from "../config.ts";
import { SessionEventBus } from "../events/bus.ts";
import type { DurableSessionEvent } from "../events/types.ts";
import { DeskPresenceTracker, SupervisionController } from "../inbox/presence.ts";
import { InboxRouter } from "../inbox/router.ts";
import { parseInboxTokens, startInboxServer } from "../inbox/server.ts";
import { expandHerdrGroupKeyAliases, InboxStore } from "../inbox/store.ts";
import { QuestionStore } from "../questions/store.ts";
import { AutopilotApprovals } from "./approval-rules.ts";
import {
  PiBrokerQuestionRequestSchema,
  PiQuestionBroker,
  type PiQuestionBrokerOptions,
} from "./question-broker.ts";

function createTestHarness(
  options: {
    initialNow?: number;
    defaultDeskDwellSeconds?: number;
    herdrFocusBaseUrl?: string;
    autoScheduleTimers?: boolean;
    writeDoc?: PiQuestionBrokerOptions["writeDoc"];
    autopilot?: AutopilotConfig;
  } = {},
) {
  let currentNow = options.initialNow ?? 1_700_000_000_000;
  const now = () => currentNow;
  const advance = (ms: number) => {
    currentNow += ms;
    return currentNow;
  };

  const db = new Database(":memory:");
  const questions = new QuestionStore(db, { now });
  const events = new SessionEventBus(db, { now });
  const presence = new DeskPresenceTracker({ now, autoScheduleTimers: false });
  const supervision = new SupervisionController({
    db,
    presence,
    events,
    now,
    autoScheduleTimers: false,
  });

  const emitted: DurableSessionEvent[] = [];
  events.subscribe((ev) => {
    if (ev.kind === "durable") emitted.push(ev);
  });

  const broker = new PiQuestionBroker({
    db,
    questions,
    presence: supervision,
    events,
    defaultDeskDwellSeconds: options.defaultDeskDwellSeconds ?? 60,
    herdrFocusBaseUrl: options.herdrFocusBaseUrl,
    writeDoc: options.writeDoc,
    now,
    autoScheduleTimers: options.autoScheduleTimers ?? false,
    autopilot: options.autopilot
      ? new AutopilotApprovals({ db, config: options.autopilot, supervision, now })
      : undefined,
  });

  return { db, questions, events, presence, supervision, broker, emitted, now, advance };
}

describe("PiBrokerQuestionRequestSchema", () => {
  test("rejects allowText=false with no options and enforces bounds", () => {
    expect(() =>
      PiBrokerQuestionRequestSchema.parse({
        questions: [{ header: "Deploy", question: "Proceed?", options: [], allowText: false }],
      }),
    ).toThrow();

    expect(() =>
      PiBrokerQuestionRequestSchema.parse({
        request_id: "bad id with spaces",
        questions: [{ header: "Q", question: "What?" }],
      }),
    ).toThrow();

    expect(() =>
      PiBrokerQuestionRequestSchema.parse({
        questions: [],
      }),
    ).toThrow();

    const valid = PiBrokerQuestionRequestSchema.parse({
      request_id: "req_1:abc-2",
      machine: "work-a",
      agent: "pi-dev",
      pane_id: "work-a/t7",
      questions: [
        {
          header: "Runtime",
          question: "Which target?",
          options: [{ label: "Bun", description: "Fast JS runtime" }],
        },
      ],
    });
    expect(valid.expires_in_seconds).toBe(900);
    expect(valid.questions[0]?.multiSelect).toBe(false);
    expect(valid.questions[0]?.allowText).toBe(true);
  });
});

describe("PiQuestionBroker", () => {
  test("immediately surfaces question #0 when away or dwell is 0 and redacts secrets", () => {
    const { broker, questions, emitted } = createTestHarness();

    const syntheticApiKey = `sk_live_${"x".repeat(16)}`;
    const syntheticPassword = `pass_${"y".repeat(14)}`;
    const syntheticPat = `ghp_${"a".repeat(36)}`;
    const submitted = broker.submit("pi-client", {
      request_id: "req-away-1",
      machine: "work-a",
      agent: "pi",
      pane_id: "t7",
      questions: [
        {
          header: "Auth",
          question: `Use api_key=${syntheticApiKey} for staging?`,
          options: [
            {
              label: "Yes",
              description: `Uses password=${syntheticPassword}`,
              preview: `export TOKEN=${syntheticPat}`,
            },
            { label: "No" },
          ],
        },
      ],
    });

    expect(submitted.status).toBe("open");
    expect(submitted.deduplicated).toBe(false);
    expect(submitted.herdrGroupKey).toBe("herdr:work-a:t7");
    expect(submitted.activeQuestionId).not.toBeNull();

    const openQuestion = submitted.activeQuestionId
      ? questions.get(submitted.activeQuestionId)
      : null;
    expect(openQuestion).not.toBeNull();
    expect(openQuestion?.herdrGroupKey).toBe("herdr:work-a:t7");
    expect(openQuestion?.prompt).not.toContain(syntheticApiKey);
    expect(openQuestion?.prompt).not.toContain(syntheticPassword);
    expect(openQuestion?.prompt).toContain("[REDACTED]");

    const stored = broker.get("req-away-1");
    expect(stored?.questions[0]?.question).not.toContain(syntheticApiKey);
    expect(stored?.questions[0]?.options[0]?.description).not.toContain(syntheticPassword);
    expect(stored?.questions[0]?.options[0]?.preview).not.toContain(syntheticPat);

    const requestedEvents = emitted.filter((ev) => ev.type === "question.requested");
    expect(requestedEvents).toHaveLength(1);

    // Idempotent duplicate submit from same client returns existing record; different client throws.
    const dup = broker.submit("pi-client", {
      request_id: "req-away-1",
      questions: [{ header: "Other", question: "Ignored" }],
    });
    expect(dup.deduplicated).toBe(true);
    expect(dup.activeQuestionId).toBe(submitted.activeQuestionId);

    expect(() =>
      broker.submit("other-client", {
        request_id: "req-away-1",
        questions: [{ header: "Other", question: "Conflict" }],
      }),
    ).toThrow();
  });

  test("defers while desk is active with dwell > 0, promotes on dwell due or away transition", () => {
    const { broker, presence, questions, emitted, now, advance } = createTestHarness({
      defaultDeskDwellSeconds: 120,
    });
    presence.report("desk-host", { state: "active", ttl_seconds: 300 });

    const deferred = broker.submit("pi-client", {
      request_id: "req-dwell-1",
      machine: "work-a",
      pane_id: "t1",
      questions: [{ header: "Lint", question: "Auto-fix warnings?" }],
    });
    expect(deferred.status).toBe("deferred");
    expect(deferred.activeQuestionId).toBeNull();
    expect(deferred.dueAt).toBe(now() + 120_000);
    expect(questions.listOpen()).toHaveLength(0);

    // Effective dwell = 0 overrides desk active deferral.
    const immediate = broker.submit("pi-client", {
      request_id: "req-immediate-1",
      desk_dwell_seconds: 0,
      questions: [{ header: "Urgent", question: "Approve rollback?" }],
    });
    expect(immediate.status).toBe("open");
    expect(questions.listOpen()).toHaveLength(1);

    // Second deferred item with longer dwell to test promoteForAway vs flushDeferredDue.
    broker.submit("pi-client", {
      request_id: "req-dwell-2",
      desk_dwell_seconds: 300,
      questions: [{ header: "Tests", question: "Run slow suite?" }],
    });

    // Advance past 120s -> only req-dwell-1 becomes due.
    advance(120_000);
    const flushed = broker.flushDeferredDue();
    expect(flushed.map((r) => r.requestId)).toEqual(["req-dwell-1"]);
    expect(broker.get("req-dwell-1")?.state).toBe("open");
    expect(broker.get("req-dwell-2")?.state).toBe("deferred");

    // Transition to away -> promoteForAway surfaces req-dwell-2 immediately.
    const promoted = broker.promoteForAway();
    expect(promoted.map((r) => r.requestId)).toEqual(["req-dwell-2"]);
    expect(broker.get("req-dwell-2")?.state).toBe("open");

    const requestedEvents = emitted.filter((ev) => ev.type === "question.requested");
    expect(requestedEvents).toHaveLength(3);
  });

  test("promotes a deferred question when an away override is set while presence is active", () => {
    const { broker, presence, supervision, questions } = createTestHarness({
      defaultDeskDwellSeconds: 300,
    });
    supervision.setLeaveDeskHandler(() => {
      broker.promoteForAway();
    });
    presence.report("desk-host", { state: "active", ttl_seconds: 600 });

    const deferred = broker.submit("pi-client", {
      request_id: "req-override-1",
      questions: [{ header: "Deploy", question: "Ship it?" }],
    });
    expect(deferred.status).toBe("deferred");
    expect(questions.listOpen()).toHaveLength(0);

    supervision.setOverride("away", null);
    expect(broker.get("req-override-1")?.state).toBe("open");
    expect(questions.listOpen()).toHaveLength(1);
  });

  test("surfaces a multi-question request as one group, parses single/multi-select + custom text, resolves waiter, and writes doc best-effort", async () => {
    const docWrites: Array<{ key: string; value: unknown; machine?: string }> = [];
    const { broker, questions, emitted } = createTestHarness({
      writeDoc: async (key, value, machine) => {
        docWrites.push({ key, value, machine });
      },
    });

    const submitted = broker.submit("pi-client", {
      request_id: "req-multi-1",
      machine: "work-a",
      agent: "pi-coder",
      questions: [
        {
          header: "Strategy",
          question: "Choose rollout strategy",
          options: [{ label: "Canary" }, { label: "Blue/Green" }],
          multiSelect: false,
          allowText: false,
        },
        {
          header: "Checks",
          question: "Which checks should run?",
          options: [{ label: "Lint" }, { label: "Unit" }, { label: "E2E" }],
          multiSelect: true,
          allowText: true,
        },
      ],
    });

    expect(submitted.activeQuestionId).not.toBeNull();
    const q1Id = submitted.activeQuestionId ?? "";

    // Unrelated questionId is ignored.
    const unrelated = await broker.handleQuestionAnswered("q_unrelated", { text: "hi" });
    expect(unrelated).toEqual({ handled: false });

    const waiterPromise = broker.waitForResult("req-multi-1", 5_000);

    const group = questions.get(q1Id);
    expect(group?.items?.map((item) => item.header)).toEqual(["Strategy", "Checks"]);
    expect(group?.items?.[1]?.multiSelect).toBe(true);
    expect(group?.items?.[1]?.options.map((opt) => opt.label)).toEqual(["Lint", "Unit", "E2E"]);

    // A reply to one member is not an answer to the request.
    expect(await broker.handleQuestionAnswered(q1Id, { optionIds: ["opt_2"] })).toEqual({
      handled: false,
    });

    const done = await broker.handleQuestionAnswered(q1Id, {
      answers: [
        { id: "q1", option_ids: ["opt_2"] },
        // Typed positions and labels, plus custom text.
        { id: "q2", text: "1, E2E, smoke-test" },
      ],
      resolvedBy: "user:mobile",
    });
    if (!done.handled || !done.completed) {
      throw new Error("Expected the group to complete the broker request");
    }

    expect(done.result.status).toBe("answered");
    expect(done.result.cancelled).toBe(false);
    expect(done.result.answers).toHaveLength(2);
    expect(done.result.answers[0]?.selectedOptions).toEqual(["Blue/Green"]);
    expect(done.result.answers[0]?.customText).toBeNull();
    expect(done.result.answers[1]?.selectedOptions).toEqual(["Lint", "E2E"]);
    expect(done.result.answers[1]?.customText).toBe("smoke-test");

    const waited = await waiterPromise;
    expect(waited).toEqual(done.result);

    expect(docWrites).toHaveLength(1);
    expect(docWrites[0]?.key).toBe("agent.broker.question.req-multi-1");
    expect(docWrites[0]?.machine).toBe("work-a");
    expect(docWrites[0]?.value).toEqual(done.result);

    expect(emitted.filter((ev) => ev.type === "question.requested")).toHaveLength(1);
  });

  test("a request half-stepped before grouping stays answerable after the store migrates", async () => {
    const db = new Database(":memory:");
    const now = 1_700_000_000_000;
    // The tables as the previous version left them: question 1 of 3 answered, question 2 open.
    db.exec(`
      CREATE TABLE questions (
        question_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt TEXT NOT NULL,
        options_json TEXT NOT NULL, multi_select INTEGER NOT NULL DEFAULT 0,
        allow_text INTEGER NOT NULL, run_id TEXT, state TEXT NOT NULL,
        created_at INTEGER NOT NULL, expires_at INTEGER, answer_message_id TEXT,
        answer_option_ids_json TEXT, answer_text TEXT, resolved_by TEXT, resolved_at INTEGER,
        herdr_group_key TEXT
      );
      CREATE TABLE pi_question_broker (
        request_id TEXT PRIMARY KEY, client TEXT NOT NULL, session_id TEXT NOT NULL,
        machine TEXT, agent TEXT, pane_id TEXT, herdr_group_key TEXT,
        questions_json TEXT NOT NULL, answers_json TEXT NOT NULL,
        current_index INTEGER NOT NULL DEFAULT 0, active_question_id TEXT, state TEXT NOT NULL,
        due_at INTEGER, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        resolved_at INTEGER, cancel_reason TEXT, result_json TEXT
      );
      INSERT INTO questions (question_id, session_id, prompt, options_json, allow_text, state,
        created_at) VALUES ('q_old', 'main', '[2/3] Two', '[]', 1, 'open', ${now});
    `);
    const items = ["One", "Two", "Three"].map((header) => ({
      header,
      question: `${header}?`,
      options: [],
      multiSelect: false,
      allowText: true,
    }));
    const first = { index: 0, header: "One", question: "One?", selectedOptions: [] };
    db.prepare(
      `INSERT INTO pi_question_broker (request_id, client, session_id, questions_json,
         answers_json, current_index, active_question_id, state, created_at, expires_at)
       VALUES ('req-old', 'pi', 'main', ?, ?, 1, 'q_old', 'open', ?, ?)`,
    ).run(JSON.stringify(items), JSON.stringify([first]), now, now + 900_000);

    const questions = new QuestionStore(db, { now: () => now });
    const broker = new PiQuestionBroker({
      db,
      questions,
      presence: { getState: () => "away" },
      now: () => now,
      autoScheduleTimers: false,
    });
    expect(questions.answer("q_old", { text: "second", answerMessageId: "msg_1" }).ok).toBe(true);
    const step = await broker.handleQuestionAnswered("q_old", { text: "second" });
    if (!step.handled || step.completed) throw new Error("Expected the last question to surface");
    expect(questions.get(step.nextQuestionId)?.prompt).toContain("[3/3] Three");
    const done = await broker.handleQuestionAnswered(step.nextQuestionId, { text: "third" });
    if (!done.handled || !done.completed) throw new Error("Expected completion");
    expect(done.result.answers.map((answer) => answer.index)).toEqual([0, 1, 2]);
    db.close();
  });

  test("surfaces a group whose member is a bare command label instead of throwing", () => {
    const { broker, questions } = createTestHarness({ defaultDeskDwellSeconds: 0 });
    const { activeQuestionId } = broker.submit("pi", {
      questions: [
        { header: "Run", question: "Command:" },
        { header: "Why", question: "Why?" },
      ],
    });
    expect(questions.get(activeQuestionId ?? "")?.items?.[0]?.prompt).toBe("Command:");
  });

  test("cancels open and deferred requests by id and herdr_group_key and tolerates writeDoc errors", async () => {
    const { broker, presence, questions, emitted } = createTestHarness({
      writeDoc: async () => {
        throw new Error("federated doc offline");
      },
    });

    const openSub = broker.submit("pi-client", {
      request_id: "req-cancel-open",
      machine: "work-a",
      pane_id: "t9",
      questions: [{ header: "Deploy", question: "Ship now?" }],
    });
    const waiter = broker.waitForResult("req-cancel-open", 5_000);

    const cancelled = await broker.cancel("req-cancel-open", "answered_at_desk");
    expect(cancelled?.status).toBe("cancelled");
    expect(cancelled?.reason).toBe("answered_at_desk");
    expect(await waiter).toEqual(cancelled);

    const qId = openSub.activeQuestionId ?? "";
    expect(questions.get(qId)?.state).toBe("withdrawn");
    expect(
      emitted.some(
        (ev) =>
          ev.type === "question.resolved" &&
          ev.data.questionId === qId &&
          ev.data.status === "withdrawn",
      ),
    ).toBe(true);

    // Group cancellation across deferred and open requests.
    presence.report("desk-host", { state: "active", ttl_seconds: 300 });
    broker.submit("pi-client", {
      request_id: "req-group-deferred",
      machine: "work-b",
      pane_id: "t3",
      desk_dwell_seconds: 120,
      questions: [{ header: "Q1", question: "First?" }],
    });
    broker.submit("pi-client", {
      request_id: "req-group-open",
      machine: "work-b",
      pane_id: "t3",
      desk_dwell_seconds: 0,
      questions: [{ header: "Q2", question: "Second?" }],
    });
    broker.submit("pi-client", {
      request_id: "req-other-group",
      machine: "work-b",
      pane_id: "t4",
      desk_dwell_seconds: 0,
      questions: [{ header: "Q3", question: "Other?" }],
    });

    const groupCancelled = await broker.cancelByHerdrGroupKey("herdr:work-b:t3", "herdr_resolved");
    expect(groupCancelled.map((r) => r.requestId)).toEqual([
      "req-group-deferred",
      "req-group-open",
    ]);
    expect(broker.get("req-group-deferred")?.state).toBe("cancelled");
    expect(broker.get("req-group-open")?.state).toBe("cancelled");
    expect(broker.get("req-other-group")?.state).toBe("open");
  });

  test("expires overdue requests fail-closed and waitForResult returns pending/deferred on timeout", async () => {
    const { broker, presence, questions, emitted, advance } = createTestHarness();

    presence.report("desk-host", { state: "active", ttl_seconds: 600 });
    broker.submit("pi-client", {
      request_id: "req-deferred-timeout",
      desk_dwell_seconds: 120,
      expires_in_seconds: 600,
      questions: [{ header: "D", question: "Deferred?" }],
    });
    const deferredWait = await broker.waitForResult("req-deferred-timeout", 10);
    expect(deferredWait?.status).toBe("deferred");

    const openSub = broker.submit("pi-client", {
      request_id: "req-exp-1",
      desk_dwell_seconds: 0,
      expires_in_seconds: 60,
      questions: [{ header: "E", question: "Expire me?" }],
    });

    const abortController = new AbortController();
    abortController.abort();
    const abortedWait = await broker.waitForResult("req-exp-1", 5_000, abortController.signal);
    expect(abortedWait?.status).toBe("pending");

    const waiter = broker.waitForResult("req-exp-1", 5_000);
    advance(60_000);
    const expired = broker.expireDue();
    expect(expired.map((r) => r.requestId)).toEqual(["req-exp-1"]);

    const waited = await waiter;
    expect(waited?.status).toBe("expired");
    if (waited?.status === "expired") {
      expect(waited.cancelled).toBe(true);
    }

    const qId = openSub.activeQuestionId ?? "";
    expect(questions.get(qId)?.state).toBe("withdrawn");
    expect(
      emitted.some(
        (ev) =>
          ev.type === "question.resolved" &&
          ev.data.questionId === qId &&
          ev.data.status === "expired",
      ),
    ).toBe(true);

    // Unknown request returns null.
    expect(await broker.waitForResult("does-not-exist", 10)).toBeNull();
  });

  test("autoScheduleTimers promotes deferred requests and stop() clears pending timers", async () => {
    const db = new Database(":memory:");
    const questions = new QuestionStore(db);
    const presence = new DeskPresenceTracker({ autoScheduleTimers: false });
    presence.report("desk-host", { state: "active", ttl_seconds: 300 });

    const broker = new PiQuestionBroker({
      db,
      questions,
      presence,
      defaultDeskDwellSeconds: 60,
      autoScheduleTimers: true,
    });

    const submitted = broker.submit("pi-client", {
      request_id: "req-timer-stop",
      desk_dwell_seconds: 60,
      questions: [{ header: "T", question: "Timer test?" }],
    });
    expect(submitted.status).toBe("deferred");
    broker.stop();
    expect(broker.get("req-timer-stop")?.state).toBe("deferred");
  });

  test("authenticated Inbox HTTP /v1/broker/questions enforces bearer auth, client isolation, long-poll answers, and cancel", async () => {
    const db = new Database(":memory:");
    const questions = new QuestionStore(db);
    const events = new SessionEventBus(db);
    const presence = new DeskPresenceTracker({ autoScheduleTimers: false });
    const inboxStore = new InboxStore(db);
    const broker = new PiQuestionBroker({
      db,
      questions,
      presence,
      events,
      autoScheduleTimers: false,
    });
    const tokenA = `alpha-${"a".repeat(20)}`;
    const tokenB = `bravo-${"b".repeat(20)}`;
    const server = startInboxServer({
      bind: "127.0.0.1",
      port: 0,
      credentials: parseInboxTokens(`pi-a:${tokenA},pi-b:${tokenB}`),
      store: inboxStore,
      presence,
      questionBroker: broker,
    });

    try {
      const unauth = await fetch(`${server.url}/v1/broker/questions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ questions: [{ header: "H", question: "Q?" }] }),
      });
      expect(unauth.status).toBe(401);

      const submitRes = await fetch(`${server.url}/v1/broker/questions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          request_id: "http-piq-1",
          machine: "work-a",
          pane_id: "work-a/t7",
          questions: [
            {
              header: "Deploy",
              question: "Proceed with canary?",
              options: [{ label: "Yes" }, { label: "No" }],
            },
          ],
        }),
      });
      expect(submitRes.status).toBe(201);
      const submitJson = (await submitRes.json()) as {
        request_id: string;
        status: string;
        active_question_id: string;
      };
      expect(submitJson.request_id).toBe("http-piq-1");
      expect(submitJson.status).toBe("open");
      expect(submitJson.active_question_id).toBeTruthy();

      const crossGet = await fetch(`${server.url}/v1/broker/questions/http-piq-1`, {
        headers: { Authorization: `Bearer ${tokenB}` },
      });
      expect(crossGet.status).toBe(403);

      const pollPromise = fetch(`${server.url}/v1/broker/questions/http-piq-1?wait_ms=5000`, {
        headers: { Authorization: `Bearer ${tokenA}` },
      });
      await Bun.sleep(20);
      expect(broker.ownsQuestion(submitJson.active_question_id)).toBe(true);
      await broker.handleQuestionAnswered(submitJson.active_question_id, {
        optionIds: ["opt_1"],
        text: "Yes",
        resolvedBy: "dev_mobile",
      });

      const pollRes = await pollPromise;
      expect(pollRes.status).toBe(200);
      const pollJson = (await pollRes.json()) as {
        status: string;
        cancelled: boolean;
        answers: Array<{ selectedOptions: string[] }>;
      };
      expect(pollJson.status).toBe("answered");
      expect(pollJson.cancelled).toBe(false);
      expect(pollJson.answers[0]?.selectedOptions).toEqual(["Yes"]);

      const submit2 = await fetch(`${server.url}/v1/broker/questions`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenA}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          request_id: "http-piq-2",
          questions: [{ header: "Race", question: "Answered at desk?" }],
        }),
      });
      expect(submit2.status).toBe(201);
      const delRes = await fetch(
        `${server.url}/v1/broker/questions/http-piq-2?reason=answered_at_desk`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${tokenA}` },
        },
      );
      expect(delRes.status).toBe(200);
      const delJson = (await delRes.json()) as {
        status: string;
        cancelled: boolean;
        reason: string;
      };
      expect(delJson.status).toBe("cancelled");
      expect(delJson.cancelled).toBe(true);
      expect(delJson.reason).toBe("answered_at_desk");
    } finally {
      broker.stop();
      await server.stop();
      db.close();
    }
  });

  test("InboxRouter suppresses Herdr blocked alerts while PiQuestionBroker owns the pane (including alias and desk-dwell promotion)", async () => {
    const h = createTestHarness({ defaultDeskDwellSeconds: 60 });
    const inboxStore = new InboxStore(h.db, { now: h.now });
    const submittedPrompts: string[] = [];
    const authAlerts: string[] = [];

    const router = new InboxRouter({
      store: inboxStore,
      config: {
        budget: {
          max_per_source_per_hour: 10,
          max_total_per_day: 100,
          fail_open_high_urgency: true,
        },
        digest: {
          enabled: false,
          schedule: "0 9 * * *",
          timezone: "UTC",
          max_events_per_digest: 50,
          include_self_resolved: true,
        },
        sources: {
          "herdr:work-a": {
            mode: "immediate",
            min_urgency: "low",
            desk_dwell_seconds: 60,
            cooldown_seconds: 0,
            flap_debounce_seconds: 0,
            batch_window_seconds: 60,
          },
        },
      },
      presence: h.presence,
      now: h.now,
      autoScheduleTimers: false,
      hasActiveHerdrBrokerRequest: (groupKey) => h.broker.hasActiveForHerdrGroupKey(groupKey),
      submitAndWait: async (_reqId, prompt) => {
        submittedPrompts.push(prompt);
        return { text: "Escalated", answerId: 1 };
      },
      emitToEventBus: (alert) => {
        authAlerts.push(alert.text);
      },
    });

    try {
      // 1. Away: PiQuestionBroker owns herdr:work-a:t78 -> HerdrWatcher blocked with alias work-a/t78 is suppressed.
      h.presence.report("desk-host", { state: "away", ttl_seconds: 300 });
      h.broker.submit("pi-client", {
        request_id: "piq-dedup-1",
        machine: "work-a",
        agent: "pi",
        pane_id: "t78",
        expires_in_seconds: 60,
        questions: [
          {
            header: "Directory access",
            question: "Allow directory access?",
            options: [{ label: "Allow once" }, { label: "Deny" }],
          },
        ],
      });

      const { event: blockedEvt } = inboxStore.record("herdr:work-a", {
        kind: "blocked",
        urgency: "high",
        summary: "pi blocked on directory access",
        herdr: { machine: "work-a", agent: "pi", pane_id: "work-a/t78", status_kind: "permission" },
      });
      const outcome = await router.handleEvent(blockedEvt);
      expect(outcome).toEqual({ action: "suppressed", reason: "herdr_broker_active" });
      expect(submittedPrompts).toHaveLength(0);

      // 2. Auth blockers still notify even if a broker request is active.
      const { event: authEvt } = inboxStore.record("herdr:work-a", {
        kind: "blocked",
        urgency: "high",
        summary: "Auth required",
        herdr: { machine: "work-a", agent: "pi", pane_id: "work-a/t78", status_kind: "auth" },
      });
      const authOutcome = await router.handleEvent(authEvt);
      expect(authOutcome.action).toBe("triaged");
      expect(authAlerts).toHaveLength(1);

      // 3. Once the broker request expires, a new blocked alert is no longer suppressed.
      h.advance(61_000);
      const { event: afterExpiryEvt } = inboxStore.record("herdr:work-a", {
        kind: "blocked",
        urgency: "high",
        summary: "Still blocked after broker expiry",
        herdr: { machine: "work-a", agent: "pi", pane_id: "t78", status_kind: "permission" },
      });
      const afterExpiryOutcome = await router.handleEvent(afterExpiryEvt);
      expect(afterExpiryOutcome.action).toBe("triaged");
      expect(submittedPrompts).toHaveLength(1);

      // 4. Desk-dwell race: blocked arrives while active (debounced), broker arrives next (deferred),
      //    then active -> away promotes both -> debounced blocked event suppresses cleanly.
      h.presence.report("desk-host", { state: "active", ttl_seconds: 300 });
      const { event: dwellEvt } = inboxStore.record("herdr:work-a", {
        kind: "blocked",
        urgency: "high",
        summary: "Blocked while at desk",
        herdr: { machine: "work-a", agent: "pi", pane_id: "t79", status_kind: "question" },
      });
      const dwellOutcome = await router.handleEvent(dwellEvt);
      expect(dwellOutcome).toEqual({ action: "debounced", groupKey: "herdr:work-a:t79" });

      h.broker.submit("pi-client", {
        request_id: "piq-dedup-2",
        machine: "work-a",
        agent: "pi",
        pane_id: "work-a/t79",
        questions: [{ header: "Choice", question: "Pick one?" }],
      });

      h.presence.report("desk-host", { state: "away", ttl_seconds: 300 });
      h.broker.promoteForAway();
      await router.promoteDeskDwellForAway();
      expect(submittedPrompts).toHaveLength(1);
      expect(inboxStore.get(dwellEvt.id)?.decisionNote).toBe("herdr_broker_active");
    } finally {
      router.stop();
      h.broker.stop();
      h.db.close();
    }
  });
});

describe("PiQuestionBroker autopilot approvals", () => {
  const autopilot = (): AutopilotConfig =>
    AutopilotConfigSchema.parse({
      rules: [{ id: "tests", effect: "allow", source: "pi", command_prefix: ["bun test"] }],
      roots: { "work-a": ["/Users/example/dev"] },
    });
  const question = {
    header: "Command guard",
    question: "Run `bun test`?",
    options: [{ label: "Allow once" }, { label: "Block" }],
  };
  const approval = (over: Record<string, unknown> = {}) => ({
    kind: "command",
    command: "bun test src/herdr",
    cwd: "/Users/example/dev/watch",
    rule_id: "guard.unknown-command",
    allow_option: "Allow once",
    deny_option: "Block",
    ...over,
  });

  test("answers a matching single-question approval with allow_option without surfacing it", async () => {
    const { db, supervision, broker, emitted } = createTestHarness({ autopilot: autopilot() });
    try {
      supervision.setOverride("autopilot", 3_600_000);
      const res = broker.submit("work-a", {
        request_id: "piq-auto",
        machine: "work-a",
        agent: "pi-1",
        questions: [question],
        approval: approval(),
      });
      expect(res.status).toBe("answered");
      expect(res.activeQuestionId).toBeNull();
      const result = await broker.waitForResult("piq-auto", 0);
      expect(result).toMatchObject({
        status: "answered",
        answers: [{ selectedOptions: ["Allow once"], resolvedBy: "rule:tests" }],
      });
      expect(emitted.filter((ev) => ev.type === "question.requested")).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  test.each([
    ["no approval", { questions: [question] }],
    ["more than one question", { questions: [question, question], approval: approval() }],
  ])("relays a request with %s", (_case, body) => {
    const { db, supervision, broker, emitted } = createTestHarness({ autopilot: autopilot() });
    try {
      supervision.setOverride("autopilot", 3_600_000);
      const res = broker.submit("work-a", { machine: "work-a", ...body });
      expect(res.status).toBe("open");
      expect(emitted.filter((ev) => ev.type === "question.requested")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  test.each([
    ["a command over 4000 characters", approval({ command: `bun test ${"x".repeat(4000)}` })],
    ["an allow_option naming no option", approval({ allow_option: "Yes" })],
    ["a deny_option naming no option", approval({ deny_option: "No" })],
  ])("rejects a request with %s", (_case, body) => {
    const { db, supervision, broker } = createTestHarness({ autopilot: autopilot() });
    try {
      supervision.setOverride("autopilot", 3_600_000);
      expect(() =>
        broker.submit("work-a", { machine: "work-a", questions: [question], approval: body }),
      ).toThrow();
    } finally {
      db.close();
    }
  });

  test("aliases local with local hostname, supersedes open ask_user for same pane, formats Command as fenced markdown with focus link, and disables allowText on approval prompts", () => {
    expect(expandHerdrGroupKeyAliases("herdr:local:t91", "work-a")).toEqual(
      expect.arrayContaining([
        "herdr:local:t91",
        "herdr:local:local/t91",
        "herdr:work-a:t91",
        "herdr:work-a:work-a/t91",
      ]),
    );
    expect(expandHerdrGroupKeyAliases("herdr:work-a:t91", "work-a")).toEqual(
      expect.arrayContaining(["herdr:local:t91", "herdr:work-a:t91"]),
    );

    const localHost = (hostname().split(".")[0] ?? "local").trim().toLowerCase() || "local";
    const { db, questions, broker, emitted } = createTestHarness({
      herdrFocusBaseUrl: "https://inbox.example.com",
    });
    try {
      // Simulate watcher/assistant having created an ask_user using herdr:local:t91 before the broker arrives.
      const prior = questions.create({
        prompt: "Prior ask_user for t91",
        options: [{ id: "allow", label: "Allow once" }],
        herdrGroupKey: "herdr:local:t91",
      });

      const sub = broker.submit("pi-client", {
        request_id: "piq-fmt-1",
        machine: localHost,
        agent: "pi",
        pane_id: "t91",
        questions: [
          {
            header: "Directory access",
            question:
              "Allow directory access to /Users/example/dev?\nCommand: rg -l foo\nDestructive-command checks remain enabled.",
            options: [
              { label: "Deny" },
              { label: "Allow once" },
              { label: "Allow for this session" },
            ],
          },
        ],
        approval: approval({
          command: "rg -l foo",
          allow_option: "Allow once",
          deny_option: "Deny",
        }),
      });

      // Local alias matches both local and host key, and prior non-broker ask_user is withdrawn.
      expect(broker.hasActiveForHerdrGroupKey("herdr:local:t91")).toBe(true);
      expect(questions.get(prior.id)?.state).toBe("withdrawn");
      expect(
        emitted.some(
          (ev) =>
            ev.type === "question.resolved" &&
            ev.data.questionId === prior.id &&
            ev.data.status === "withdrawn",
        ),
      ).toBe(true);

      const surfaced = sub.activeQuestionId ? questions.get(sub.activeQuestionId) : null;
      expect(surfaced).not.toBeNull();
      expect(surfaced?.allowText).toBe(false);
      expect(surfaced?.prompt).toContain("**Directory access**");
      expect(surfaced?.prompt).toContain("[Focus in Herdr](https://inbox.example.com/focus/herdr?");
      expect(surfaced?.prompt).toContain("```sh\nrg -l foo\n```");
      expect(surfaced?.prompt).toContain("*Destructive-command checks remain enabled.*");

      // Multiline Command: with internal blank lines stays inside one fenced block, rule id becomes
      // inline code, and verbose multi-sentence explanation collapses into <details>.
      const multiSub = broker.submit("pi-client", {
        request_id: "piq-fmt-multi",
        machine: localHost,
        agent: "pi",
        pane_id: "t6q",
        questions: [
          {
            header: "Shell approval",
            question: [
              "Allow unverified shell command?",
              "Incomplete embedded-code analysis found a destructive pattern",
              "[heredoc.shell:incomplete-analysis]",
              "",
              "Embedded-code analysis did not finish, so the guard fell back to scanning the command text for destructive patterns and found one. Re-running may succeed if the analyser ran out of budget on a loaded machine.",
              "",
              "Command:",
              "python3 -c '",
              "import sqlite3",
              "",
              'conn = sqlite3.connect("/tmp/test.db")',
              "",
              "print(conn)'",
            ].join("\n"),
            options: [{ label: "Deny" }, { label: "Allow once" }],
          },
        ],
        approval: approval({
          command: "python3 -c 'print(1)'",
          allow_option: "Allow once",
          deny_option: "Deny",
        }),
      });
      const multiSurfaced = multiSub.activeQuestionId
        ? questions.get(multiSub.activeQuestionId)
        : null;
      expect(multiSurfaced?.prompt).toContain("`heredoc.shell:incomplete-analysis`");
      expect(multiSurfaced?.prompt).toContain("<details><summary>Details</summary>");
      expect(multiSurfaced?.prompt).toContain(
        "```sh\npython3 -c '\nimport sqlite3\n\nconn = sqlite3.connect(\"/tmp/test.db\")\n\nprint(conn)'\n```",
      );
    } finally {
      broker.stop();
      db.close();
    }
  });

  test("dismissByQuestionId detaches mobile surfacing without cancelling remote Pi or re-relaying duplicates", async () => {
    const docWrites: Array<{ key: string; value: unknown }> = [];
    const { db, questions, broker, advance } = createTestHarness({
      writeDoc: async (key, value) => {
        docWrites.push({ key, value });
      },
    });
    try {
      const submitted = broker.submit("work-a", {
        request_id: "piq-dismiss-local",
        machine: "work-a",
        agent: "pi",
        pane_id: "t100",
        expires_in_seconds: 300,
        questions: [
          {
            header: "Secrets",
            question: "Add release secrets?",
            options: [{ label: "Done" }, { label: "Skip" }],
          },
        ],
      });
      const questionId = submitted.activeQuestionId;
      expect(questionId).toBeTruthy();
      expect(broker.listOpen()).toHaveLength(1);
      expect(broker.listActiveHerdrGroupKeys()).toEqual(["herdr:work-a:t100"]);

      // Dismiss detaches the surfaced card without writing a terminal broker doc or cancelling Pi.
      const detached = broker.dismissByQuestionId(questionId ?? "");
      expect(detached).toBe(true);
      expect(broker.ownsQuestion(questionId ?? "")).toBe(false);
      expect(broker.listOpen()).toHaveLength(0);
      expect(broker.listActiveHerdrGroupKeys()).toEqual([]);
      expect(docWrites).toHaveLength(0);

      // Still suppresses duplicate Herdr blocker relays while user handles it at the machine.
      expect(broker.hasActiveForHerdrGroupKey("herdr:work-a:t100")).toBe(true);
      const record = broker.get("piq-dismiss-local");
      expect(record?.state).toBe("open");
      expect(record?.activeQuestionId).toBeNull();
      expect(record?.dismissedAt).not.toBeNull();
      expect(record?.result).toBeNull();

      // Long-poll wait sees non-terminal pending rather than cancelled.
      const waited = await broker.waitForResult("piq-dismiss-local", 0);
      expect(waited?.status).toBe("pending");

      // Second dismiss is a no-op.
      expect(broker.dismissByQuestionId(questionId ?? "")).toBe(false);

      // When the pane later resolves at the machine or expires, broker closes cleanly.
      advance(301_000);
      const expired = broker.expireDue();
      expect(expired).toHaveLength(1);
      expect(expired[0]?.requestId).toBe("piq-dismiss-local");
      expect(broker.hasActiveForHerdrGroupKey("herdr:work-a:t100")).toBe(false);
      expect(questions.get(questionId ?? "")?.state).toBe("open"); // Caller withdraws QuestionStore.
    } finally {
      broker.stop();
      db.close();
    }
  });
});
