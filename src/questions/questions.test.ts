import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentConfigSchema } from "../config.ts";
import { DEEP_WORKER_INSTRUCTIONS } from "../deep-worker.ts";
import { DEFAULT_SESSION_ID, type DurableSessionEvent } from "../events/types.ts";
import { openService } from "../service.ts";
import { fake, testDirectory } from "../tests/test-support.ts";
import { buildToolCatalog } from "../tool-groups.ts";
import { parseOptionReply, QuestionStore } from "./store.ts";

describe("QuestionStore", () => {
  test("persists open questions across reopen, resolves atomically, expires, and withdraws", () => {
    let nowMs = 1_700_000_000_000;
    const db = new Database(":memory:");
    const store = new QuestionStore(db, { now: () => nowMs });

    const q1 = store.create({
      prompt: "Which slot works best?",
      options: [
        { id: "am", label: "10:00 AM" },
        { id: "pm", label: "3:00 PM" },
      ],
      allowText: false,
    });
    expect(q1.state).toBe("open");
    expect(store.listOpen()).toHaveLength(1);

    // Invalid option_id or missing option_id when allowText=false leaves question open.
    expect(
      store.answer(q1.id, {
        optionIds: ["bogus"],
        answerMessageId: "msg_bad_1",
      }),
    ).toEqual({ ok: false, error: "invalid_option" });
    expect(
      store.answer(q1.id, {
        text: "maybe tomorrow",
        answerMessageId: "msg_bad_2",
      }),
    ).toEqual({ ok: false, error: "option_required" });
    expect(store.get(q1.id)?.state).toBe("open");

    // First valid answer wins atomically and populates option label when text omitted.
    const first = store.answer(q1.id, {
      optionIds: ["pm"],
      answerMessageId: "msg_ok_1",
      resolvedBy: "dev_1",
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.answerText).toBe("3:00 PM");
      expect(first.matchedOptions[0]?.id).toBe("pm");
      expect(first.question.state).toBe("answered");
      expect(first.question.resolvedBy).toBe("dev_1");
    }

    // Second answer gets already_closed.
    const second = store.answer(q1.id, {
      optionIds: ["am"],
      answerMessageId: "msg_ok_2",
      resolvedBy: "dev_2",
    });
    expect(second).toEqual({ ok: false, error: "already_closed", state: "answered" });

    // Expiry transitions open -> expired.
    const qExp = store.create({
      prompt: "Approve tonight's backup window?",
      options: [{ id: "yes", label: "Yes" }],
      allowText: true,
      expiresAt: nowMs + 60_000,
    });
    nowMs += 60_001;
    const expired = store.expireDue();
    expect(expired.map((q) => q.id)).toEqual([qExp.id]);
    expect(store.get(qExp.id)?.state).toBe("expired");

    // Withdrawal closes all remaining open questions.
    const qOpen = store.create({
      prompt: "Want a summary?",
      allowText: true,
    });
    const withdrawn = store.withdrawOpen(DEFAULT_SESSION_ID);
    expect(withdrawn.map((q) => q.id)).toEqual([qOpen.id]);
    expect(store.get(qOpen.id)?.state).toBe("withdrawn");

    db.close();
  });

  test("migrates single-choice rows, keeping answers and open questions", () => {
    const db = new Database(":memory:");
    db.exec(`
      CREATE TABLE questions (
        question_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, prompt TEXT NOT NULL,
        options_json TEXT NOT NULL, allow_text INTEGER NOT NULL, run_id TEXT,
        state TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER,
        answer_message_id TEXT, answer_option_id TEXT, answer_text TEXT,
        resolved_by TEXT, resolved_at INTEGER
      );
      INSERT INTO questions VALUES
        ('q_done', 'main', 'Done?', '[{"id":"yes","label":"Yes"}]', 1, NULL,
         'answered', 1, NULL, 'msg_1', 'yes', 'Yes', 'dev', 2),
        ('q_open', 'main', 'Open?', '[{"id":"yes","label":"Yes"}]', 0, NULL,
         'open', 3, NULL, NULL, NULL, NULL, NULL, NULL);
    `);

    new QuestionStore(db);
    const store = new QuestionStore(db);

    expect(store.get("q_done")).toMatchObject({ answerOptionIds: ["yes"], answerText: "Yes" });
    expect(store.listOpen()).toMatchObject([{ id: "q_open", multiSelect: false }]);
    expect(store.answer("q_open", { optionIds: ["yes"], answerMessageId: "msg_2" }).ok).toBe(true);
    db.close();
  });

  test("reads typed numbers as list positions and keeps labels containing commas", () => {
    const options = [
      { id: "1", label: "Yes, delete it" },
      { id: "0", label: "No" },
    ];
    expect(parseOptionReply("1", options).optionIds).toEqual(["1"]);
    expect(parseOptionReply("Yes, delete it", options)).toEqual({ optionIds: ["1"], note: "" });
  });

  test("validates bounds on prompt, options, duplicate IDs, and allowText=false", () => {
    const db = new Database(":memory:");
    const store = new QuestionStore(db);

    expect(() => store.create({ prompt: "   " })).toThrow();
    expect(() => store.create({ prompt: "Pick one", allowText: false, options: [] })).toThrow();
    expect(() =>
      store.create({
        prompt: "Dupes",
        options: [
          { id: "a", label: "A" },
          { id: "a", label: "B" },
        ],
      }),
    ).toThrow();
    expect(() =>
      store.create({
        prompt: "Too many",
        options: Array.from({ length: 7 }, (_, i) => ({ id: `opt_${i}`, label: `Opt ${i}` })),
      }),
    ).toThrow();

    db.close();
  });
});

describe("ask_user tool & service integration", () => {
  test("is Tier-1 auto-allowed, persists question, emits question.requested without blocking, and withdraws on resetContext", async () => {
    const dir = await testDirectory();
    const { models, model } = fake([
      fauxAssistantMessage(
        fauxToolCall("ask_user", {
          prompt: "Should I move the 14:00 sync?",
          options: [
            { id: "move", label: "Move to 15:30" },
            { id: "skip", label: "Skip today" },
          ],
          allow_text: true,
          expires_in_seconds: 600,
        }),
        { stopReason: "toolUse" },
      ),
    ]);
    const config = AgentConfigSchema.parse({
      channels: { tell: { enabled: false } },
      extensions: {
        macos: { calendar: false, reminders: false, contacts: false, notes: false },
      },
    });

    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config,
    });

    try {
      // Tier-1 allow (never gated by PolicyGate).
      expect(service.policy.evaluate("ask_user", { prompt: "Hi?" })).toEqual({ tier: "allow" });

      const durableEvents: DurableSessionEvent[] = [];
      service.events.subscribe((ev) => {
        if (ev.kind === "durable") durableEvents.push(ev);
      });

      // Tool call terminates the turn immediately without a redundant follow-up LLM call.
      const reply = await service.ask("cli:q1", "Help with my afternoon conflict");
      expect(reply).toBeNull();
      expect(
        durableEvents.some((e) => e.type === "message.created" && e.data.role === "assistant"),
      ).toBe(false);

      const open = service.questions.listOpen();
      expect(open).toHaveLength(1);
      const firstOpen = open[0];
      if (!firstOpen) throw new Error("Expected open question");
      expect(firstOpen.prompt).toBe("Should I move the 14:00 sync?");
      expect(firstOpen.options).toEqual([
        { id: "move", label: "Move to 15:30" },
        { id: "skip", label: "Skip today" },
      ]);
      expect(firstOpen.allowText).toBe(true);
      expect(firstOpen.expiresAt).not.toBeNull();

      const requestedEv = durableEvents.find((e) => e.type === "question.requested");
      expect(requestedEv).toBeDefined();
      if (requestedEv?.type === "question.requested") {
        expect(requestedEv.data.questionId).toBe(firstOpen.id);
        expect(requestedEv.data.runId).toBeDefined();
      }

      // Context reset withdraws open questions and emits question.resolved (withdrawn).
      await service.resetContext("fresh start");
      expect(service.questions.listOpen()).toHaveLength(0);
      expect(service.questions.get(firstOpen.id)?.state).toBe("withdrawn");
      const resolvedEv = durableEvents.find((e) => e.type === "question.resolved");
      expect(resolvedEv).toBeDefined();
      if (resolvedEv?.type === "question.resolved") {
        expect(resolvedEv.data.questionId).toBe(firstOpen.id);
        expect(resolvedEv.data.status).toBe("withdrawn");
      }
    } finally {
      await service.close();
    }
  });

  test("ask_user asks several questions as one grouped question", async () => {
    const dir = await testDirectory();
    const { models, model } = fake([
      fauxAssistantMessage(
        fauxToolCall("ask_user", {
          prompt: "Release settings",
          questions: [
            { header: "Slot", prompt: "When?", options: [{ id: "am", label: "Morning" }] },
            { header: "Note", prompt: "Anything else?" },
          ],
        }),
        { stopReason: "toolUse" },
      ),
    ]);
    const config = AgentConfigSchema.parse({ channels: { tell: { enabled: false } } });
    const service = await openService({ directory: dir, buildModels: () => models, model, config });
    try {
      await service.ask("cli:group", "Plan the release");
      expect(service.questions.listOpen()).toMatchObject([
        {
          prompt: "Release settings",
          options: [],
          allowText: false,
          items: [
            { id: "q1", header: "Slot", allowText: true },
            { id: "q2", header: "Note", options: [] },
          ],
        },
      ]);
    } finally {
      await service.close();
    }
  });

  test("ask_user persists herdr_group_key and withdraws across bare/machine-prefixed aliases", async () => {
    const dir = await testDirectory();
    const { models, model } = fake([
      fauxAssistantMessage(
        fauxToolCall("ask_user", {
          prompt: "Allow directory access for t7?",
          options: [
            { id: "allow_once", label: "Allow once" },
            { id: "deny", label: "Deny" },
          ],
          herdr_group_key: "herdr:work-a:t7",
        }),
        { stopReason: "toolUse" },
      ),
    ]);
    const config = AgentConfigSchema.parse({
      channels: { tell: { enabled: false } },
      extensions: {
        macos: { calendar: false, reminders: false, contacts: false, notes: false },
      },
    });
    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config,
    });

    try {
      await service.ask("cli:q-herdr", "Handle blocked pane");
      const open = service.questions.listOpen();
      expect(open).toHaveLength(1);
      expect(open[0]?.herdrGroupKey).toBe("herdr:work-a:t7");

      const withdrawn = service.questions.withdrawByHerdrGroupKey("herdr:work-a:work-a/t7");
      expect(withdrawn).toHaveLength(1);
      expect(service.questions.listOpen()).toHaveLength(0);
    } finally {
      await service.close();
    }
  });

  test("ask_user skips creating a duplicate card when an active Herdr broker already owns the target", async () => {
    const dir = await testDirectory();
    const { models, model } = fake([
      fauxAssistantMessage(
        fauxToolCall("ask_user", {
          prompt: "Duplicate ask_user for t91",
          options: [
            { id: "deny", label: "Deny" },
            { id: "allow_once", label: "Allow once" },
          ],
          herdr_group_key: "herdr:local:t91",
        }),
        { stopReason: "toolUse" },
      ),
    ]);
    const config = AgentConfigSchema.parse({
      channels: { tell: { enabled: false } },
      extensions: {
        macos: { calendar: false, reminders: false, contacts: false, notes: false },
      },
    });
    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config,
    });

    try {
      service.setHerdrBrokerActiveCheck((groupKey) => groupKey === "herdr:local:t91");
      await service.ask("cli:q-dedup", "Handle blocked pane");
      expect(service.questions.listOpen()).toHaveLength(0);
    } finally {
      await service.close();
    }
  });

  test("ask_user is in core tools for main session and deep worker instructions forbid asking directly", () => {
    const catalog = buildToolCatalog(["ask_user", "memory_search", "history_read"]);
    expect(catalog.coreTools).toContain("ask_user");
    expect(DEEP_WORKER_INSTRUCTIONS).toContain("Do not ask the user questions directly");
  });

  test("QuestionStore.dismiss withdraws open questions idempotently and rejects answered or expired questions", () => {
    let nowMs = 1_700_000_000_000;
    const db = new Database(":memory:");
    const store = new QuestionStore(db, { now: () => nowMs });
    try {
      const openQ = store.create({
        prompt: "Handle on remote host?",
        options: [{ id: "ok", label: "OK" }],
        allowText: true,
      });

      const first = store.dismiss(openQ.id, { resolvedBy: "dev_phone" });
      expect(first.ok).toBe(true);
      if (first.ok) {
        expect(first.alreadyWithdrawn).toBe(false);
        expect(first.question.state).toBe("withdrawn");
        expect(first.question.resolvedBy).toBe("dev_phone");
      }

      const second = store.dismiss(openQ.id, { resolvedBy: "dev_other" });
      expect(second.ok).toBe(true);
      if (second.ok) {
        expect(second.alreadyWithdrawn).toBe(true);
        expect(second.question.resolvedBy).toBe("dev_phone");
      }

      const answeredQ = store.create({
        prompt: "Already answered?",
        options: [{ id: "yes", label: "Yes" }],
      });
      expect(
        store.answer(answeredQ.id, {
          optionIds: ["yes"],
          answerMessageId: "msg_1",
          resolvedBy: "dev_a",
        }).ok,
      ).toBe(true);
      const afterAnswer = store.dismiss(answeredQ.id, { resolvedBy: "dev_b" });
      expect(afterAnswer).toEqual({ ok: false, error: "already_closed", state: "answered" });

      const expQ = store.create({
        prompt: "Expiring?",
        options: [{ id: "yes", label: "Yes" }],
        expiresAt: nowMs + 1_000,
      });
      nowMs += 2_000;
      const afterExpiry = store.dismiss(expQ.id, { resolvedBy: "dev_a" });
      expect(afterExpiry.ok).toBe(false);
      if (!afterExpiry.ok) {
        expect(afterExpiry.error).toBe("expired");
      }
      expect(store.get(expQ.id)?.state).toBe("expired");

      expect(store.dismiss("q_missing")).toEqual({ ok: false, error: "not_found" });
    } finally {
      db.close();
    }
  });
});
