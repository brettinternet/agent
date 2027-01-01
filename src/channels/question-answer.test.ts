import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SessionEventBus } from "../events/bus.ts";
import { PiQuestionBroker } from "../herdr/question-broker.ts";
import { QuestionStore } from "../questions/store.ts";
import { createQuestionAnswerHandler, type QuestionAnswerHandlerDeps } from "./question-answer.ts";
import { TelegramChannel, type TelegramUpdate } from "./telegram.ts";
import type { ChannelHandlers } from "./types.ts";

function createHarness() {
  let nowMs = 1_700_000_000_000;
  const now = () => nowMs;
  const db = new Database(":memory:");
  const questions = new QuestionStore(db, { now });
  const events = new SessionEventBus(db, { now });
  const broker = new PiQuestionBroker({
    db,
    questions,
    presence: { getState: () => "away" },
    events,
    now,
    autoScheduleTimers: false,
  });

  const sent: Array<Record<string, unknown>> = [];
  let messageId = 100;
  let failingSends = 0;
  const channel = new TelegramChannel({
    token: "test-token",
    allowedUsers: ["1001"],
    db,
    fetchImpl: (async (_input: URL | RequestInfo, init?: RequestInit) => {
      sent.push(init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {});
      messageId += 1;
      if (failingSends > 0) {
        failingSends -= 1;
        return new Response("{}", { status: 502 });
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: messageId } }), {
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });

  const submitted: unknown[] = [];
  const service = {
    questions,
    events,
    submit: async (_requestId: string, content: unknown) => {
      submitted.push(content);
      return {};
    },
    waitForReply: async () => null,
  } as unknown as QuestionAnswerHandlerDeps["service"];
  const handlers: ChannelHandlers = {
    onMessage: async () => null,
    onApprovalDecision: async () => "n/a",
    onQuestionAnswer: createQuestionAnswerHandler({
      service,
      broker,
      whenBusy: "followUp",
      sendReply: async () => {},
    }),
  };

  let updateId = 0;
  const update = (partial: Omit<TelegramUpdate, "update_id">) => {
    updateId += 1;
    return channel.handleUpdate({ update_id: updateId, ...partial }, handlers);
  };
  const chat = { id: 1001, type: "private" as const };

  return {
    db,
    questions,
    broker,
    channel,
    sent,
    submitted,
    failSends: (count: number) => {
      failingSends = count;
    },
    advance: (ms: number) => {
      nowMs += ms;
    },
    tap: (data: string) =>
      update({
        callback_query: {
          id: "cb",
          from: { id: 1001 },
          message: { message_id: 1, chat, date: 1, text: "Question" },
          data,
        },
      }),
    reply: (toMessageId: number, text: string) =>
      update({
        message: {
          message_id: 500 + updateId,
          chat,
          from: { id: 1001 },
          date: 1,
          text,
          reply_to_message: { message_id: toMessageId, date: 1 },
        },
      }),
    /** Message id of the latest prompt that asked for a typed reply. */
    lastPromptId: () => 101 + sent.findLastIndex((body) => JSON.stringify(body).includes("[2/2]")),
    async close() {
      await channel.stop();
      db.close();
    },
  };
}

const request = {
  request_id: "req-group",
  questions: [
    { header: "Strategy", question: "Rollout?", options: [{ label: "Canary" }] },
    { header: "Note", question: "Anything else?", options: [] },
  ],
};

describe("stepping a grouped question over Telegram", () => {
  test("asks one member at a time and answers the group only once all are in", async () => {
    const h = createHarness();
    try {
      const { activeQuestionId } = h.broker.submit("pi", request);
      const group = h.questions.get(activeQuestionId ?? "");
      if (!group) throw new Error("Expected a grouped question");
      await h.channel.sendQuestionPrompt(group, "1001");
      expect(h.sent.at(-1)?.text).toContain("[1/2] Strategy");

      await h.tap(`q:${group.id}:0:0`);
      expect(h.sent.at(-1)?.text).toContain("[2/2] Note");
      expect(h.questions.get(group.id)?.state).toBe("open");

      // A second tap on the first prompt records nothing.
      await h.tap(`q:${group.id}:0:0`);
      expect(h.questions.get(group.id)?.draftAnswers).toHaveLength(1);

      await h.reply(h.lastPromptId(), "ship it; tonight");
      expect(h.broker.get("req-group")?.result).toMatchObject({
        status: "answered",
        answers: [
          { index: 0, selectedOptions: ["Canary"], customText: null },
          { index: 1, selectedOptions: [], customText: "ship it; tonight" },
        ],
      });
      expect(h.submitted).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  test("an options-only reply with anything unrecognized records nothing", async () => {
    const h = createHarness();
    const lastText = () => String(h.sent.findLast((body) => body.text !== undefined)?.text);
    try {
      const pick = {
        options: [{ id: "a", label: "Alpha" }],
        multiSelect: true,
        allowText: false,
      };
      const plain = h.questions.create({ prompt: "Pick", ...pick });
      const group = h.questions.create({
        prompt: "Two things",
        items: [
          { header: "A", prompt: "A?", ...pick },
          { header: "B", prompt: "B?", ...pick },
        ],
      });

      await h.channel.sendQuestionPrompt(plain, "1001");
      const plainPrompt = 100 + h.sent.length;
      await h.reply(plainPrompt, "1, 9");
      expect(lastText()).toContain("Unrecognized: 9.");
      expect(h.questions.get(plain.id)?.state).toBe("open");
      await h.reply(plainPrompt, "1");
      expect(h.questions.get(plain.id)?.answerOptionIds).toEqual(["a"]);

      await h.channel.sendQuestionPrompt(group, "1001");
      const groupPrompt = 100 + h.sent.length;
      await h.reply(groupPrompt, `1, ${"x".repeat(500)}`);
      expect(lastText()).toContain("Unrecognized: x");
      expect(lastText().length).toBeLessThan(200);
      expect(h.questions.get(group.id)?.draftAnswers).toHaveLength(0);

      // The emoji is the 80th code point and straddles the 80th UTF-16 unit.
      const typed = `[label](https://example.com)${"x".repeat(51)}😀`;
      await h.reply(groupPrompt, `1, ${typed}tail`);
      const body = h.sent.findLast((sent) => sent.text !== undefined);
      expect(body?.parse_mode).toBeUndefined();
      expect(body?.text).toContain(`Unrecognized: ${typed}….`);
      expect(String(body?.text).isWellFormed()).toBe(true);
    } finally {
      await h.close();
    }
  });

  test("a lost next-question prompt is asked again on the next tap", async () => {
    const h = createHarness();
    try {
      const { activeQuestionId } = h.broker.submit("pi", request);
      const group = h.questions.get(activeQuestionId ?? "");
      if (!group) throw new Error("Expected a grouped question");
      await h.channel.sendQuestionPrompt(group, "1001");

      // The callback acknowledgement, the edit, and the second prompt all fail.
      h.failSends(3);
      await h.tap(`q:${group.id}:0:0`).catch(() => {});
      const before = h.sent.length;
      await h.tap(`q:${group.id}:0:0`);

      expect(h.sent.slice(before).some((body) => String(body.text).startsWith("[2/2]"))).toBe(true);
    } finally {
      await h.close();
    }
  });

  test("a desk cancel or expiry closes a partly answered group without delivering it", async () => {
    for (const close of ["cancel", "expire"] as const) {
      const h = createHarness();
      try {
        const { activeQuestionId } = h.broker.submit("pi", request);
        const id = activeQuestionId ?? "";
        const group = h.questions.get(id);
        if (!group) throw new Error("Expected a grouped question");
        await h.channel.sendQuestionPrompt(group, "1001");
        await h.tap(`q:${id}:0:0`);
        const promptId = h.lastPromptId();

        if (close === "cancel") await h.broker.cancel("req-group", "answered_at_desk");
        else h.advance(16 * 60_000);
        await h.reply(promptId, "too late");

        expect(h.questions.get(id)?.state).toBe(close === "cancel" ? "withdrawn" : "expired");
        expect(h.broker.get("req-group")?.result?.status).toBe(
          close === "cancel" ? "cancelled" : "expired",
        );
        expect(h.questions.get(id)?.answerText).toBeNull();
      } finally {
        await h.close();
      }
    }
  });

  test("answering elsewhere first wins over a half-collected set", async () => {
    const h = createHarness();
    try {
      const group = h.questions.create({
        prompt: "Two things",
        items: [
          { header: "A", prompt: "A?", options: [{ id: "y", label: "Yes" }] },
          { header: "B", prompt: "B?", options: [{ id: "y", label: "Yes" }] },
        ],
      });
      await h.channel.sendQuestionPrompt(group, "1001");
      await h.tap(`q:${group.id}:0:0`);
      h.questions.answer(group.id, {
        answers: [
          { id: "q1", text: "from the app" },
          { id: "q2", text: "from the app" },
        ],
        answerMessageId: "msg_app",
      });
      await h.tap(`q:${group.id}:0:1`);

      expect(h.questions.get(group.id)?.answerMessageId).toBe("msg_app");
      expect(h.sent.at(-1)?.text).toContain("already answered");
      expect(h.submitted).toHaveLength(0);
    } finally {
      await h.close();
    }
  });
});
