import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { QuestionStore } from "../questions/store.ts";
import {
  chunkTelegramText,
  parseAllowedUsers,
  TelegramChannel,
  type TelegramFetch,
} from "./telegram.ts";
import type { ApprovalDecisionEvent, ChannelHandlers, IncomingMessage } from "./types.ts";

function mockTelegramFetch() {
  const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
  const fetchImpl: TelegramFetch = async (url, init) => {
    const method = url.split("/").pop() ?? "";
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    sent.push({ method, body });
    return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
  };
  return { sent, fetchImpl };
}

describe("TelegramChannel", () => {
  it("fails closed when allowedUsers is empty and ignores unauthorized senders", async () => {
    const db = new Database(":memory:");
    try {
      expect(() => new TelegramChannel({ token: "synthetic-token", allowedUsers: [], db })).toThrow(
        /fail-closed/,
      );

      const { sent, fetchImpl } = mockTelegramFetch();
      const channel = new TelegramChannel({
        token: "synthetic-token",
        allowedUsers: ["1001"],
        db,
        fetchImpl,
      });

      const received: IncomingMessage[] = [];
      const decisions: ApprovalDecisionEvent[] = [];

      // Unauthorized user message must be silently dropped while offset advances.
      await channel.handleUpdate(
        {
          update_id: 50,
          message: {
            message_id: 1,
            from: { id: 9999 },
            chat: { id: 9999, type: "private" },
            date: 1700000000,
            text: "Ignore me",
          },
        },
        {
          onMessage: async (m) => {
            received.push(m);
            return "reply";
          },
          onApprovalDecision: async (d) => {
            decisions.push(d);
            return "ok";
          },
        },
      );
      expect(received.length).toBe(0);
      expect(channel.getOffset()).toBe(51);

      // Authorized message processed and reply delivered.
      await channel.handleUpdate(
        {
          update_id: 51,
          message: {
            message_id: 2,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1700000001,
            text: "Check my calendar",
          },
        },
        {
          onMessage: async (m) => {
            received.push(m);
            return "You have 1 meeting.";
          },
          onApprovalDecision: async () => "ok",
        },
      );
      expect(received.length).toBe(1);
      expect(received[0]?.requestId).toBe("tg:1001:2");
      expect(channel.getLastChatId()).toBe("1001");
      expect(
        sent.some((c) => c.method === "sendMessage" && c.body.text === "You have 1 meeting."),
      ).toBe(true);

      // Inline approval callback from unauthorized user is rejected.
      await channel.handleUpdate(
        {
          update_id: 52,
          callback_query: {
            id: "cb-bad",
            from: { id: 9999 },
            data: "appr:approve:appr_abc",
          },
        },
        {
          onMessage: async () => null,
          onApprovalDecision: async (d) => {
            decisions.push(d);
            return "approved";
          },
        },
      );
      expect(decisions.length).toBe(0);

      // Inline approval callback from authorized user routes decision.
      await channel.handleUpdate(
        {
          update_id: 53,
          callback_query: {
            id: "cb-ok",
            from: { id: 1001 },
            message: {
              message_id: 9,
              chat: { id: 1001, type: "private" },
              date: 1700000002,
              text: "Approval needed (appr_abc)",
            },
            data: "appr:approve:appr_abc",
          },
        },
        {
          onMessage: async () => null,
          onApprovalDecision: async (d) => {
            decisions.push(d);
            return "Approved appr_abc";
          },
        },
      );
      expect(decisions).toEqual([
        { approvalId: "appr_abc", decision: "approved", actorId: "1001", chatId: "1001" },
      ]);
      expect(channel.getOffset()).toBe(54);
    } finally {
      db.close();
    }
  });

  it("chunks long replies cleanly and parses allowed user IDs", () => {
    expect(parseAllowedUsers("123, 456, invalid, 789")).toEqual(["123", "456", "789"]);
    const chunks = chunkTelegramText(`${"hello ".repeat(300)}\n${"world ".repeat(300)}`, 1000);
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.every((c) => c.length <= 1000)).toBe(true);
  });

  it("sends Markdown formatted as Telegram HTML and falls back to plain text on 400", async () => {
    const db = new Database(":memory:");
    try {
      const sent: Array<Record<string, unknown>> = [];
      let failHtml = false;
      const channel = new TelegramChannel({
        token: "synthetic-token",
        allowedUsers: ["1001"],
        db,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          sent.push(body);
          if (failHtml && body.parse_mode === "HTML") {
            return new Response(JSON.stringify({ ok: false, description: "Bad Request" }), {
              status: 400,
            });
          }
          return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
        },
      });

      await channel.sendText("1001", "### Heading\n- **Bold** and `code`");
      expect(sent[0]?.parse_mode).toBe("HTML");
      expect(sent[0]?.text).toBe("<b>Heading</b>\n• <b>Bold</b> and <code>code</code>");

      failHtml = true;
      await channel.sendText("1001", "**fallback**");
      expect(sent[1]?.parse_mode).toBe("HTML");
      expect(sent[2]?.parse_mode).toBeUndefined();
      expect(sent[2]?.text).toBe("**fallback**");
    } finally {
      db.close();
    }
  });

  it("sends drafts as standalone plain-text messages with copy_text button when <=256 chars", async () => {
    const db = new Database(":memory:");
    try {
      const sent: Array<Record<string, unknown>> = [];
      let nextMsgId = 100;
      let rejectCopyButton = false;
      const channel = new TelegramChannel({
        token: "synthetic-token",
        allowedUsers: ["1001"],
        db,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
          sent.push(body);
          if (rejectCopyButton && body.reply_markup) {
            return new Response(JSON.stringify({ ok: false, description: "Bad Request" }), {
              status: 400,
            });
          }
          nextMsgId += 1;
          return new Response(JSON.stringify({ ok: true, result: { message_id: nextMsgId } }), {
            status: 200,
          });
        },
      });

      const shortDraft = "Does `session/heartbeat/` have a backend endpoint?";
      await channel.sendText("1001", "**Draft:**", { entryId: 42 });
      await channel.sendDraft("1001", shortDraft, { entryId: 42 });

      expect(sent.length).toBe(2);
      expect(sent[0]?.parse_mode).toBe("HTML");
      expect(sent[0]?.text).toBe("<b>Draft:</b>");
      expect(sent[1]?.parse_mode).toBeUndefined();
      expect(sent[1]?.text).toBe(shortDraft);
      expect(sent[1]?.reply_markup).toEqual({
        inline_keyboard: [[{ text: "Copy", copy_text: { text: shortDraft } }]],
      });

      // Long draft (>256 chars) omits copy_text button
      const longDraft = "x".repeat(300);
      await channel.sendDraft("1001", longDraft);
      expect(sent[2]?.parse_mode).toBeUndefined();
      expect(sent[2]?.text).toBe(longDraft);
      expect(sent[2]?.reply_markup).toBeUndefined();

      // Falls back cleanly if Telegram rejects copy_text button
      rejectCopyButton = true;
      await channel.sendDraft("1001", "Fallback copy");
      expect(sent[3]?.reply_markup).toBeDefined();
      expect(sent[4]?.reply_markup).toBeUndefined();
      expect(sent[4]?.text).toBe("Fallback copy");
    } finally {
      db.close();
    }
  });

  it("uploads PNG visuals via sendPhoto multipart with HTML caption", async () => {
    const db = new Database(":memory:");
    try {
      let receivedForm: FormData | null = null;
      const channel = new TelegramChannel({
        token: "synthetic-token",
        allowedUsers: ["1001"],
        db,
        fetchImpl: async (_url, init) => {
          if (init?.body instanceof FormData) receivedForm = init.body;
          return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
        },
      });
      await channel.sendPhoto("1001", new Uint8Array([0x89, 0x50, 0x4e, 0x47]), "**Schedule**");
      expect(receivedForm).not.toBeNull();
      const form = receivedForm as unknown as FormData;
      expect(form.get("chat_id")).toBe("1001");
      expect(form.get("caption")).toBe("<b>Schedule</b>");
      expect(form.get("parse_mode")).toBe("HTML");
      expect(form.get("photo")).toBeInstanceOf(Blob);
    } finally {
      db.close();
    }
  });

  it("coalesces burst messages within debounceMs, defers durable offset until submit, and discards buffer on /stop", async () => {
    const db = new Database(":memory:");
    try {
      const { sent, fetchImpl } = mockTelegramFetch();
      const channel = new TelegramChannel({
        token: "synthetic-token",
        allowedUsers: ["1001"],
        db,
        debounceMs: 40,
        fetchImpl,
      });

      const received: IncomingMessage[] = [];
      const handlers = {
        onMessage: async (m: IncomingMessage) => {
          received.push(m);
          return "Combined reply";
        },
        onApprovalDecision: async () => "ok",
        onSlashCommand: async (cmd: string) => (cmd === "stop" ? "Stopped." : null),
      };

      await channel.handleUpdate(
        {
          update_id: 100,
          message: {
            message_id: 10,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1700000010,
            text: "Hey",
          },
        },
        handlers,
      );
      await channel.handleUpdate(
        {
          update_id: 101,
          message: {
            message_id: 11,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1700000011,
            text: "check my mail from Alice",
          },
        },
        handlers,
      );

      // Still inside debounce window: nothing submitted yet, durable offset has not advanced.
      expect(received.length).toBe(0);
      expect(channel.getOffset()).toBe(0);

      // Wait for debounce flush.
      await new Promise((resolve) => setTimeout(resolve, 90));
      expect(received.length).toBe(1);
      expect(received[0]?.requestId).toBe("tg:1001:10-11");
      expect(received[0]?.text).toBe("Hey\n\ncheck my mail from Alice");
      expect(channel.getOffset()).toBe(102);
      expect(
        sent.filter((c) => c.method === "sendMessage" && c.body.text === "Combined reply").length,
      ).toBe(1);

      // /stop discards an unsent buffered message and executes immediately.
      await channel.handleUpdate(
        {
          update_id: 102,
          message: {
            message_id: 12,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1700000012,
            text: "Nevermind this",
          },
        },
        handlers,
      );
      await channel.handleUpdate(
        {
          update_id: 103,
          message: {
            message_id: 13,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1700000013,
            text: "/stop",
          },
        },
        handlers,
      );
      await new Promise((resolve) => setTimeout(resolve, 70));
      expect(received.length).toBe(1);
      expect(channel.getOffset()).toBe(104);
      expect(sent.some((c) => c.method === "sendMessage" && c.body.text === "Stopped.")).toBe(true);
      await channel.stop();
    } finally {
      db.close();
    }
  });

  it("handles mid-run messages and slash commands without blocking and deduplicates shared answerId replies", async () => {
    const db = new Database(":memory:");
    const { sent, fetchImpl } = mockTelegramFetch();
    const channel = new TelegramChannel({
      token: "synthetic-token",
      allowedUsers: ["1001"],
      db,
      debounceMs: 0,
      fetchImpl,
    });
    try {
      const sharedReply = Promise.withResolvers<{ answerId: number; text: string }>();
      const received: IncomingMessage[] = [];
      const commands: string[] = [];

      const handlers = {
        onMessage: async (m: IncomingMessage) => {
          received.push(m);
          return { wait: () => sharedReply.promise };
        },
        onApprovalDecision: async () => "ok",
        onSlashCommand: async (cmd: string) => {
          commands.push(cmd);
          return "status ok";
        },
      };

      // Turn 1 starts but stays in-flight; handleUpdate must return immediately after submit.
      await channel.handleUpdate(
        {
          update_id: 200,
          message: {
            message_id: 20,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1700000020,
            text: "Check mail",
          },
        },
        handlers,
      );

      // Mid-run steering message and /status both process immediately while turn 1 is still pending.
      await channel.handleUpdate(
        {
          update_id: 201,
          message: {
            message_id: 21,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1700000021,
            text: "Only from Alice",
          },
        },
        handlers,
      );
      await channel.handleUpdate(
        {
          update_id: 202,
          message: {
            message_id: 22,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1700000022,
            text: "/status",
          },
        },
        handlers,
      );

      expect(received.map((m) => m.text)).toEqual(["Check mail", "Only from Alice"]);
      expect(commands).toEqual(["status"]);
      expect(channel.getOffset()).toBe(203);

      // Both submissions settle on the same assistant entry ID: reply must be sent only once.
      sharedReply.resolve({ answerId: 99, text: "Checked Alice's mail." });
      await new Promise((resolve) => setTimeout(resolve, 20));

      const replies = sent.filter(
        (c) => c.method === "sendMessage" && c.body.text === "Checked Alice's mail.",
      );
      expect(replies.length).toBe(1);
    } finally {
      await channel.stop().catch(() => {});
      db.close();
    }
  });

  it("drains buffered messages and delivers in-flight replies during stopPolling + waitForReplies", async () => {
    const db = new Database(":memory:");
    const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
    const channel = new TelegramChannel({
      token: "synthetic-token",
      allowedUsers: ["1001"],
      db,
      debounceMs: 5_000,
      fetchImpl: async (url, init) => {
        const method = String(url).split("/").pop() ?? "";
        sent.push({
          method,
          body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
        });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
          status: 200,
        });
      },
    });

    try {
      const deferred = Promise.withResolvers<{ answerId: number; text: string }>();
      const handlers: ChannelHandlers = {
        onMessage: async () => ({ wait: () => deferred.promise }),
        onApprovalDecision: async () => "ok",
      };

      await channel.handleUpdate(
        {
          update_id: 300,
          message: {
            message_id: 30,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1700000030,
            text: "Buffered before shutdown",
          },
        },
        handlers,
      );

      // stopPolling flushes the 5s debounce buffer immediately without dropping outbound delivery.
      await channel.stopPolling();
      expect(channel.getOffset()).toBe(301);

      const waitPromise = channel.waitForReplies();
      deferred.resolve({ answerId: 100, text: "Delivered during drain" });
      await waitPromise;
      await channel.stop();

      const replies = sent.filter(
        (c) => c.method === "sendMessage" && c.body.text === "Delivered during drain",
      );
      expect(replies.length).toBe(1);
    } finally {
      await channel.stop().catch(() => {});
      db.close();
    }
  });

  it("includes quoted reply_to_message context with author, age, truncation, and discards buffer on /new", async () => {
    const db = new Database(":memory:");
    const { fetchImpl } = mockTelegramFetch();
    const channel = new TelegramChannel({
      token: "synthetic-token",
      allowedUsers: ["1001"],
      db,
      debounceMs: 30,
      fetchImpl,
    });
    try {
      const received: IncomingMessage[] = [];
      const commands: string[] = [];
      const handlers = {
        onMessage: async (m: IncomingMessage) => {
          received.push(m);
          return "Got it";
        },
        onApprovalDecision: async () => "ok",
        onSlashCommand: async (cmd: string) => {
          commands.push(cmd);
          return "Fresh thread.";
        },
      };

      const longQuoted = `Flight options:\n\n${"Option A details ".repeat(40)}`;
      await channel.handleUpdate(
        {
          update_id: 400,
          message: {
            message_id: 40,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_010_800,
            text: "Book the second one",
            reply_to_message: {
              message_id: 10,
              from: { id: 42, is_bot: true },
              date: 1_700_000_000, // 3h earlier
              text: longQuoted,
            },
          },
        },
        handlers,
      );
      await channel.handleUpdate(
        {
          update_id: 401,
          message: {
            message_id: 41,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_010_801,
            text: "window seat please",
          },
        },
        handlers,
      );
      await new Promise((resolve) => setTimeout(resolve, 70));

      expect(received.length).toBe(1);
      const combined = received[0]?.text ?? "";
      expect(combined).toStartWith('[Replying to assistant (3h ago): "Flight options: Option A');
      expect(combined).toContain('…"]\nBook the second one\n\nwindow seat please');

      // Media-only reply fallback + /new discards buffered text.
      await channel.handleUpdate(
        {
          update_id: 402,
          message: {
            message_id: 42,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_010_900,
            text: "What was in that chart?",
            reply_to_message: {
              message_id: 15,
              from: { id: 1001, is_bot: false },
              date: 1_700_010_890,
              photo: [{}],
              caption: "Weekly burn",
            },
          },
        },
        handlers,
      );
      await channel.flushPending();
      expect(received[1]?.text).toBe(
        '[Replying to your earlier message: "[photo] Weekly burn"]\nWhat was in that chart?',
      );

      await channel.handleUpdate(
        {
          update_id: 403,
          message: {
            message_id: 43,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_010_950,
            text: "Drop me",
          },
        },
        handlers,
      );
      await channel.handleUpdate(
        {
          update_id: 404,
          message: {
            message_id: 44,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_010_951,
            text: "/new",
          },
        },
        handlers,
      );
      await new Promise((resolve) => setTimeout(resolve, 60));
      expect(commands).toEqual(["new"]);
      expect(received.length).toBe(2);
    } finally {
      await channel.stop();
      db.close();
    }
  });

  it("flushes complete single messages immediately under adaptiveDebounce without blocking on setReaction", async () => {
    const db = new Database(":memory:");
    let releaseReaction!: () => void;
    const reactionBlocker = new Promise<void>((resolve) => {
      releaseReaction = resolve;
    });
    const fetchImpl: TelegramFetch = async (url) => {
      const method = url.split("/").pop() ?? "";
      if (method === "setMessageReaction") {
        await reactionBlocker;
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    };
    const channel = new TelegramChannel({
      token: "synthetic-token",
      allowedUsers: ["1001"],
      db,
      debounceMs: 5_000,
      adaptiveDebounce: true,
      fetchImpl,
    });
    try {
      const received: IncomingMessage[] = [];
      const handlers = {
        onMessage: async (m: IncomingMessage) => {
          received.push(m);
          return { wait: async () => null };
        },
        onApprovalDecision: async () => "ok",
      };

      // Even while setMessageReaction is stalled and debounceMs is 5s, a complete question flushes immediately.
      await channel.handleUpdate(
        {
          update_id: 500,
          message: {
            message_id: 50,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_020_000,
            text: "What time is my next meeting?",
          },
        },
        handlers,
      );
      expect(received.length).toBe(1);
      expect(received[0]?.text).toBe("What time is my next meeting?");

      // Short fragment without sentence punctuation stays buffered for burst coalescing.
      await channel.handleUpdate(
        {
          update_id: 501,
          message: {
            message_id: 51,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_020_001,
            text: "quick question",
          },
        },
        handlers,
      );
      expect(received.length).toBe(1);

      releaseReaction();
      await channel.flushPending();
      await channel.waitForReplies();
      expect(received.length).toBe(2);
      expect(received[1]?.text).toBe("quick question");
    } finally {
      releaseReaction();
      await channel.stop();
      db.close();
    }
  });

  it("persists telegram_message_id -> entry_id across restarts, multi-chunk replies, and chat isolation", async () => {
    const db = new Database(":memory:");
    let nextSentId = 900;
    const fetchImpl: TelegramFetch = async (url) => {
      const method = url.split("/").pop() ?? "";
      if (method === "sendMessage") {
        nextSentId += 1;
        return new Response(JSON.stringify({ ok: true, result: { message_id: nextSentId } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    };

    const channel1 = new TelegramChannel({
      token: "synthetic-token",
      allowedUsers: ["1001", "2002"],
      db,
      fetchImpl,
    });
    const received: IncomingMessage[] = [];
    const longReply = `${"Chunked reply body ".repeat(220)}end.`;
    const handlers = {
      onMessage: async (m: IncomingMessage) => {
        received.push(m);
        return {
          wait: async () =>
            received.length === 1 ? { entryId: 101, answerId: 102, text: longReply } : null,
        };
      },
      onApprovalDecision: async () => "ok",
    };

    try {
      await channel1.handleUpdate(
        {
          update_id: 600,
          message: {
            message_id: 60,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_030_000,
            text: "Original question",
          },
        },
        handlers,
      );
      await channel1.flushPending();
      await channel1.waitForReplies();
      // Multi-chunk reply should have sent at least 2 Telegram messages (901, 902...).
      expect(nextSentId).toBeGreaterThanOrEqual(902);
    } finally {
      await channel1.stop();
    }

    // Reopen TelegramChannel on the same SQLite DB to verify persistence across restarts.
    const channel2 = new TelegramChannel({
      token: "synthetic-token",
      allowedUsers: ["1001", "2002"],
      db,
      fetchImpl,
    });
    try {
      // Replying to the second chunk of the assistant's reply resolves entry #102 + age.
      await channel2.handleUpdate(
        {
          update_id: 601,
          message: {
            message_id: 61,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_030_000 + 7_200,
            text: "Follow up on that",
            reply_to_message: {
              message_id: 902,
              from: { id: 999, is_bot: true },
              date: 1_700_030_000,
              text: "Chunked reply body ...",
            },
          },
        },
        handlers,
      );
      await channel2.flushPending();
      expect(received[1]?.text).toBe(
        '[Replying to assistant (2h ago, entry #102): "Chunked reply body ..."]\nFollow up on that',
      );

      // Replying to the user's own earlier uncaptioned voice note still links to entry #101.
      await channel2.handleUpdate(
        {
          update_id: 602,
          message: {
            message_id: 62,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_030_010,
            text: "Actually change that",
            reply_to_message: {
              message_id: 60,
              from: { id: 1001, is_bot: false },
              date: 1_700_030_000,
              voice: { file_id: "v1" },
            },
          },
        },
        handlers,
      );
      await channel2.flushPending();
      expect(received[2]?.text).toBe(
        '[Replying to your earlier message (entry #101): "[voice note]"]\nActually change that',
      );

      // Different chat_id must NOT resolve chat 1001's entry mapping.
      await channel2.handleUpdate(
        {
          update_id: 603,
          message: {
            message_id: 63,
            from: { id: 2002 },
            chat: { id: 2002, type: "private" },
            date: 1_700_030_020,
            text: "Cross-chat reply",
            reply_to_message: {
              message_id: 902,
              from: { id: 999, is_bot: true },
              date: 1_700_030_000,
              text: "Some other message",
            },
          },
        },
        handlers,
      );
      await channel2.flushPending();
      expect(received[3]?.text).toBe(
        '[Replying to assistant: "Some other message"]\nCross-chat reply',
      );
    } finally {
      await channel2.stop();
      db.close();
    }
  });

  it("ingests inbound photos, coalesces media-group albums, extracts documents, and handles stickers and video notes", async () => {
    const db = new Database(":memory:");
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1]);
    const webpBytes = new Uint8Array([
      0x52, 0x49, 0x46, 0x46, 0x10, 0, 0, 0, 0x57, 0x45, 0x42, 0x50,
    ]);
    const textBytes = new TextEncoder().encode("status: green\nitems: 3\n");
    const zipBytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0, 0, 0, 0]);

    const files: Record<string, { file_path: string; bytes: Uint8Array }> = {
      "photo-lg": { file_path: "photos/lg.jpg", bytes: jpegBytes },
      "album-1": { file_path: "photos/a1.jpg", bytes: jpegBytes },
      "album-2": { file_path: "photos/a2.jpg", bytes: jpegBytes },
      "doc-txt": { file_path: "docs/summary.yaml", bytes: textBytes },
      "doc-zip": { file_path: "docs/archive.zip", bytes: zipBytes },
      "sticker-1": { file_path: "stickers/wave.webp", bytes: webpBytes },
      "vn-thumb": { file_path: "thumbs/vn.jpg", bytes: jpegBytes },
      "vn-mp4": { file_path: "videos/vn.mp4", bytes: new Uint8Array([0, 0, 0, 1]) },
    };

    const sent: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchImpl: TelegramFetch = async (url, init) => {
      if (url.includes("/file/bot")) {
        const rel = url.split("/file/bot")[1]?.split("/").slice(1).join("/") ?? "";
        const entry = Object.values(files).find((f) => f.file_path === rel);
        if (!entry) return new Response("not found", { status: 404 });
        return new Response(new Uint8Array(entry.bytes), { status: 200 });
      }
      const method = url.split("/").pop() ?? "";
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      sent.push({ method, body });
      if (method === "getFile") {
        const id = String(body.file_id ?? "");
        const entry = files[id];
        if (!entry) return new Response(JSON.stringify({ ok: false }), { status: 200 });
        return new Response(
          JSON.stringify({
            ok: true,
            result: { file_id: id, file_path: entry.file_path, file_size: entry.bytes.byteLength },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    };

    const channel = new TelegramChannel({
      token: "synthetic-token",
      allowedUsers: ["1001"],
      db,
      debounceMs: 60,
      adaptiveDebounce: true,
      fetchImpl,
      transcribeVoice: async () => "Quick update from the road.",
    });

    const received: IncomingMessage[] = [];
    const handlers: ChannelHandlers = {
      onMessage: async (m) => {
        received.push(m);
        return null;
      },
      onApprovalDecision: async () => "ok",
    };

    try {
      // 1. Single photo picks largest variant under size cap and attaches caption.
      await channel.handleUpdate(
        {
          update_id: 600,
          message: {
            message_id: 60,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_030_000,
            caption: "What is this error?",
            photo: [
              { file_id: "photo-sm", width: 90, height: 90, file_size: 1000 },
              { file_id: "photo-lg", width: 1280, height: 960, file_size: 12 },
            ],
          },
        },
        handlers,
      );
      expect(received.length).toBe(1);
      expect(received[0]?.text).toBe("What is this error?");
      expect(received[0]?.images?.length).toBe(1);
      expect(received[0]?.images?.[0]?.mimeType).toBe("image/jpeg");

      // 2. Two-photo album (media_group_id) coalesces into a single turn even with adaptiveDebounce.
      await channel.handleUpdate(
        {
          update_id: 601,
          message: {
            message_id: 61,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_030_001,
            media_group_id: "grp-1",
            caption: "Compare these two screenshots.",
            photo: [{ file_id: "album-1", width: 800, height: 600 }],
          },
        },
        handlers,
      );
      await channel.handleUpdate(
        {
          update_id: 602,
          message: {
            message_id: 62,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_030_001,
            media_group_id: "grp-1",
            photo: [{ file_id: "album-2", width: 800, height: 600 }],
          },
        },
        handlers,
      );
      await channel.flushPending();
      expect(received.length).toBe(2);
      expect(received[1]?.text).toBe("Compare these two screenshots.");
      expect(received[1]?.images?.length).toBe(2);

      // 3. Text/YAML document extracts content inline with caption.
      await channel.handleUpdate(
        {
          update_id: 603,
          message: {
            message_id: 63,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_030_002,
            caption: "Review this config.",
            document: {
              file_id: "doc-txt",
              file_name: "summary.yaml",
              mime_type: "application/x-yaml",
              file_size: textBytes.byteLength,
            },
          },
        },
        handlers,
      );
      await channel.flushPending();
      expect(received.length).toBe(3);
      expect(received[2]?.text).toContain("[Attached file: summary.yaml]");
      expect(received[2]?.text).toContain(
        '<external_data source="attachment" kind="text" untrusted="true">',
      );
      expect(received[2]?.text).toContain("status: green");
      expect(received[2]?.text).toContain("[Caption] Review this config.");

      // 4. Unsupported binary document without caption notifies user directly without calling onMessage.
      await channel.handleUpdate(
        {
          update_id: 604,
          message: {
            message_id: 64,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_030_003,
            document: {
              file_id: "doc-zip",
              file_name: "archive.zip",
              mime_type: "application/zip",
              file_size: zipBytes.byteLength,
            },
          },
        },
        handlers,
      );
      await channel.flushPending();
      expect(received.length).toBe(3);
      expect(
        sent.some(
          (s) =>
            s.method === "sendMessage" && String(s.body.text).includes("Unsupported file type"),
        ),
      ).toBe(true);

      // 5. Static WebP sticker attaches image + emoji label.
      await channel.handleUpdate(
        {
          update_id: 605,
          message: {
            message_id: 65,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_030_004,
            sticker: { file_id: "sticker-1", emoji: "👋" },
          },
        },
        handlers,
      );
      await channel.flushPending();
      expect(received.length).toBe(4);
      expect(received[3]?.text).toBe("[Sticker 👋]");
      expect(received[3]?.images?.[0]?.mimeType).toBe("image/webp");

      // 6. Video note combines thumbnail image + audio transcript.
      await channel.handleUpdate(
        {
          update_id: 606,
          message: {
            message_id: 66,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_030_005,
            video_note: {
              file_id: "vn-mp4",
              duration: 12,
              thumbnail: { file_id: "vn-thumb", width: 240, height: 240 },
            },
          },
        },
        handlers,
      );
      await channel.flushPending();
      expect(received.length).toBe(5);
      expect(received[4]?.text).toBe("[Video note (12s)] Quick update from the road.");
      expect(received[4]?.images?.length).toBe(1);
    } finally {
      await channel.stop();
      db.close();
    }
  });

  it("acknowledges Telegram approval taps immediately before awaiting execution and supports Approve All bulk controls", async () => {
    const db = new Database(":memory:");
    const apiCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    let nextMessageId = 100;
    const channel = new TelegramChannel({
      token: "synthetic-token",
      allowedUsers: ["1001"],
      db,
      fetchImpl: async (url, init) => {
        const method = url.split("/").pop() ?? "";
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        apiCalls.push({ method, body });
        const result = method === "sendMessage" ? { message_id: nextMessageId++ } : true;
        return new Response(JSON.stringify({ ok: true, result }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      },
    });
    try {
      const baseApproval = {
        toolName: "calendar_create",
        argsJson: "{}",
        argsHash: "hash",
        actionHash: "sha256:hash",
        title: "Create calendar event",
        hostBadge: "local",
        warnings: [] as string[],
        previewJson: "{}",
        sessionId: "main",
        status: "pending" as const,
        createdAt: 1_700_000_000_000,
        expiresAt: 1_700_000_900_000,
        resolvedAt: null,
      };

      // Single pending approval renders only Approve/Deny; second renders Approve All (2) / Deny All (2).
      await channel.sendApprovalPrompt(
        { ...baseApproval, id: "appr_1", summary: "Create event A" },
        "1001",
        { pendingCount: 1 },
      );
      await channel.sendApprovalPrompt(
        { ...baseApproval, id: "appr_2", summary: "Create event B" },
        "1001",
        { pendingCount: 2 },
      );

      const firstMarkup = apiCalls[0]?.body.reply_markup as
        | { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }
        | undefined;
      expect(firstMarkup?.inline_keyboard.length).toBe(1);

      const secondMarkup = apiCalls[1]?.body.reply_markup as
        | { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> }
        | undefined;
      expect(secondMarkup?.inline_keyboard.length).toBe(2);
      expect(secondMarkup?.inline_keyboard[1]).toEqual([
        { text: "Approve All (2)", callback_data: "appr:approve:all" },
        { text: "Deny All (2)", callback_data: "appr:deny:all" },
      ]);

      // Verify immediate answerCallbackQuery + in-progress editMessageText happen BEFORE onApprovalDecision resolves.
      apiCalls.length = 0;
      let releaseDecision!: (value: string) => void;
      const decisionGate = new Promise<string>((resolve) => {
        releaseDecision = resolve;
      });
      const events: Array<{ approvalId: string; decision: string }> = [];

      const updatePromise = channel.handleUpdate(
        {
          update_id: 700,
          callback_query: {
            id: "cb-all",
            from: { id: 1001 },
            message: {
              message_id: 101,
              chat: { id: 1001, type: "private" },
              date: 1_700_000_010,
              text: "Approval needed (appr_2):\nCreate event B",
            },
            data: "appr:approve:all",
          },
        },
        {
          onMessage: async () => null,
          onApprovalDecision: async (event) => {
            events.push({ approvalId: event.approvalId, decision: event.decision });
            // By the time onApprovalDecision starts, answerCallbackQuery and the in-progress edit MUST already be sent.
            expect(apiCalls.map((c) => c.method)).toEqual([
              "answerCallbackQuery",
              "editMessageText",
            ]);
            expect(String(apiCalls[1]?.body.text ?? "")).toContain("⏳ Approving all…");
            expect(apiCalls[1]?.body.reply_markup).toBeUndefined();
            return decisionGate;
          },
        },
      );

      releaseDecision("Approved and ran 2 approvals.");
      await updatePromise;

      expect(events).toEqual([{ approvalId: "all", decision: "approved" }]);
      // Final edit updates the tapped card AND clears stale buttons on the other tracked card (message 100).
      const edits = apiCalls.filter((c) => c.method === "editMessageText");
      expect(edits.length).toBe(3);
      expect(edits[1]?.body.message_id).toBe(101);
      expect(String(edits[1]?.body.text ?? "")).toContain("→ Approved and ran 2 approvals.");
      expect(edits[2]?.body.message_id).toBe(100);
      expect(String(edits[2]?.body.text ?? "")).toContain("→ Resolved via Approve All");
    } finally {
      await channel.stop();
      db.close();
    }
  });

  it("sendQuestionPrompt renders inline quick-reply buttons or plain prompt and handles q: callback taps", async () => {
    const db = new Database(":memory:");
    const apiCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchMock = (async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input);
      const method = url.slice(url.lastIndexOf("/") + 1);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      apiCalls.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 200 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const channel = new TelegramChannel({
      token: "test-token",
      allowedUsers: ["1001"],
      db,
      fetchImpl: fetchMock,
    });

    try {
      await channel.sendQuestionPrompt(
        {
          id: "q_tg_1",
          sessionId: "main",
          prompt: "Which calendar slot?",
          options: [
            { id: "am", label: "10:00 AM" },
            { id: "pm", label: "3:00 PM" },
          ],
          allowText: true,
          items: null,
          draftAnswers: [],
          runId: null,
          state: "open",
          createdAt: 1_700_000_000_000,
          expiresAt: null,
          answerMessageId: null,
          answerOptionIds: [],
          multiSelect: false,
          answerText: null,
          resolvedBy: null,
          resolvedAt: null,
        },
        "1001",
      );

      expect(apiCalls).toHaveLength(1);
      expect(apiCalls[0]?.method).toBe("sendMessage");
      expect(String(apiCalls[0]?.body.text)).toContain("Which calendar slot?");
      expect(apiCalls[0]?.body.reply_markup).toEqual({
        inline_keyboard: [
          [{ text: "10:00 AM", callback_data: "q:q_tg_1:0" }],
          [{ text: "3:00 PM", callback_data: "q:q_tg_1:1" }],
        ],
      });

      // Text-only question omits reply_markup.
      await channel.sendQuestionPrompt(
        {
          id: "q_tg_2",
          sessionId: "main",
          prompt: "What should the subject line be?",
          options: [],
          allowText: true,
          items: null,
          draftAnswers: [],
          runId: null,
          state: "open",
          createdAt: 1_700_000_000_000,
          expiresAt: null,
          answerMessageId: null,
          answerOptionIds: [],
          multiSelect: false,
          answerText: null,
          resolvedBy: null,
          resolvedAt: null,
        },
        "1001",
      );
      expect(apiCalls[1]?.body.reply_markup).toBeUndefined();

      // Tapping an inline button invokes onQuestionAnswer and edits the message.
      apiCalls.length = 0;
      const answered: Array<{ questionId: string; optionIndex: number }> = [];
      await channel.handleUpdate(
        {
          update_id: 901,
          callback_query: {
            id: "cb-q-1",
            from: { id: 1001 },
            message: {
              message_id: 200,
              chat: { id: 1001, type: "private" },
              date: 1_700_000_020,
              text: "Which calendar slot?",
            },
            data: "q:q_tg_1:1",
          },
        },
        {
          onMessage: async () => null,
          onApprovalDecision: async () => "n/a",
          onQuestionAnswer: async (event) => {
            answered.push({ questionId: event.questionId, optionIndex: event.optionIndex ?? -1 });
            return "Answered: 3:00 PM";
          },
        },
      );
      expect(answered).toEqual([{ questionId: "q_tg_1", optionIndex: 1 }]);
      expect(apiCalls.map((c) => c.method)).toEqual(["answerCallbackQuery", "editMessageText"]);
      expect(String(apiCalls[1]?.body.text)).toContain("✓ Answered: 3:00 PM");
    } finally {
      await channel.stop();
      db.close();
    }
  });

  it("answers a multi-select question from a typed reply instead of buttons", async () => {
    const db = new Database(":memory:");
    const apiCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchMock = (async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input);
      apiCalls.push({
        method: url.slice(url.lastIndexOf("/") + 1),
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {},
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 200 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    const channel = new TelegramChannel({
      token: "test-token",
      allowedUsers: ["1001"],
      db,
      fetchImpl: fetchMock,
    });

    try {
      await channel.sendQuestionPrompt(
        new QuestionStore(db).create({
          id: "q_multi",
          prompt: "Which checks should run?",
          options: [
            { id: "lint", label: "Lint", description: "Static analysis" },
            { id: "tests", label: "Tests" },
          ],
          multiSelect: true,
        }),
        "1001",
      );
      expect(String(apiCalls[0]?.body.text)).toContain("1. Lint — Static analysis\n2. Tests");
      expect(apiCalls[0]?.body.reply_markup).toEqual({ force_reply: true });

      const answered: Array<{ questionId: string; text?: string }> = [];
      await channel.handleUpdate(
        {
          update_id: 902,
          message: {
            message_id: 201,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_000_030,
            text: "1, 2",
            reply_to_message: { message_id: 200, date: 1_700_000_020 },
          },
        },
        {
          onMessage: async () => {
            throw new Error("A question reply must not start an ordinary turn");
          },
          onApprovalDecision: async () => "n/a",
          onQuestionAnswer: async ({ questionId, text }) => {
            answered.push({ questionId, text });
            return "Answered: Lint, Tests";
          },
        },
      );
      expect(answered).toEqual([{ questionId: "q_multi", text: "1, 2" }]);
      expect(apiCalls.map((c) => JSON.stringify(c.body)).join()).toContain("Answered: Lint, Tests");
    } finally {
      await channel.stop();
      db.close();
    }
  });

  it("suppresses NO_REPLY replies on interactive messages so approval turns do not send a redundant message", async () => {
    const db = new Database(":memory:");
    const apiCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchMock = (async (input: URL | RequestInfo, init?: RequestInit) => {
      const url = String(input);
      const method = url.slice(url.lastIndexOf("/") + 1);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      apiCalls.push({ method, body });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 300 } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const channel = new TelegramChannel({
      token: "test-token",
      allowedUsers: ["1001"],
      db,
      debounceMs: 0,
      fetchImpl: fetchMock,
    });

    try {
      await channel.handleUpdate(
        {
          update_id: 950,
          message: {
            message_id: 50,
            from: { id: 1001 },
            chat: { id: 1001, type: "private" },
            date: 1_700_000_050,
            text: "Keep baja awake for 10 minutes",
          },
        },
        {
          onMessage: async () => ({
            wait: async () => ({
              entryId: 10,
              answerId: 11,
              text: "NO_REPLY",
              status: "completed",
            }),
          }),
          onApprovalDecision: async () => "n/a",
        },
      );
      await channel.flushPending();
      await channel.waitForReplies();
      expect(apiCalls.filter((c) => c.method === "sendMessage")).toHaveLength(0);
    } finally {
      await channel.stop();
      db.close();
    }
  });

  it("strips entry:<id> citations to plain text and attaches reply_parameters for a single mapped citation", async () => {
    const db = new Database(":memory:");
    const apiCalls: Array<{ method: string; body: Record<string, unknown> }> = [];
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = url.split("/").pop() ?? "";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      apiCalls.push({ method, body });
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 900 + apiCalls.length } }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    }) as typeof fetch;

    const channel = new TelegramChannel({
      token: "test-token",
      allowedUsers: ["1001"],
      db,
      debounceMs: 0,
      fetchImpl: fetchMock,
    });

    try {
      // Seed historical mapping via sendText with entryId.
      await channel.sendText("1001", "Earlier answer about backups", { entryId: 42 });
      const seededMessageId = 901;

      // Verify reverse lookup uses idx_telegram_message_entries_chat_entry (no SCAN).
      const plan = db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT message_id FROM telegram_message_entries WHERE chat_id = ? AND entry_id = ? ORDER BY message_id DESC LIMIT 1",
        )
        .all("1001", 42) as Array<{ detail: string }>;
      expect(plan.some((p) => p.detail.includes("idx_telegram_message_entries_chat_entry"))).toBe(
        true,
      );

      // Single citation -> strips link to plain text and sets reply_parameters.
      apiCalls.length = 0;
      await channel.sendText("1001", "We covered that in [the backup summary](entry:42).");
      expect(apiCalls).toHaveLength(1);
      expect(apiCalls[0]?.body.text).toBe("We covered that in the backup summary.");
      expect(apiCalls[0]?.body.reply_parameters).toEqual({
        message_id: seededMessageId,
        allow_sending_without_reply: true,
      });

      // Multiple distinct citations -> strips links and omits reply_parameters.
      apiCalls.length = 0;
      await channel.sendText("1001", "Compare [first](entry:42) and [second](entry:999).");
      expect(apiCalls).toHaveLength(1);
      expect(apiCalls[0]?.body.text).toBe("Compare first and second.");
      expect(apiCalls[0]?.body.reply_parameters).toBeUndefined();
    } finally {
      await channel.stop();
      db.close();
    }
  });
});
