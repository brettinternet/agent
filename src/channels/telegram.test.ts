import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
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
});
