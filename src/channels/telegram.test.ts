import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import {
  chunkTelegramText,
  parseAllowedUsers,
  TelegramChannel,
  type TelegramFetch,
} from "./telegram.ts";
import type { ApprovalDecisionEvent, IncomingMessage } from "./types.ts";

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
});
