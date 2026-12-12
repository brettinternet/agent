import type { Database } from "bun:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { ApprovalRecord } from "../policy/gate.ts";
import { markdownToTelegramHtml } from "./telegram-format.ts";
import type { Channel, ChannelHandlers, IncomingMessage } from "./types.ts";

const MAX_TELEGRAM_CHUNK = 3400;
const MAX_TELEGRAM_HTML = 4096;
const MAX_TELEGRAM_CAPTION = 1024;
const MAX_VOICE_BYTES = 20 * 1024 * 1024;
const TYPING_REFRESH_MS = 4000;
const TRANSIENT_NETWORK_RE =
  /\b(ECONNRESET|ETIMEDOUT|EPIPE|ECONNABORTED|ECONNREFUSED|FailedToOpenSocket)\b|socket connection was closed unexpectedly/i;

function isTransientNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && TRANSIENT_NETWORK_RE.test(code)) return true;
  return TRANSIENT_NETWORK_RE.test(error.message);
}

async function retryTransientNetwork<T>(
  fn: () => Promise<T>,
  maxAttempts = 3,
  baseDelayMs = 150,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (attempt >= maxAttempts || !isTransientNetworkError(error)) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * attempt));
    }
  }
  throw lastError;
}

const TELEGRAM_COMMANDS = [
  { command: "status", description: "Model, Watch hosts, Herdr watches, pending approvals" },
  { command: "usage", description: "Token usage and estimated spend" },
  { command: "approvals", description: "List pending Tier-2 tool approvals" },
  { command: "stop", description: "Abort the active assistant run" },
] as const;

interface TelegramUser {
  id: number;
  username?: string;
}

interface TelegramVoiceLike {
  file_id: string;
  duration?: number;
  file_size?: number;
  mime_type?: string;
}

interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number; type: string };
  date: number;
  text?: string;
  caption?: string;
  voice?: TelegramVoiceLike;
  audio?: TelegramVoiceLike;
}

interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

interface TelegramApiResponse<T> {
  ok: boolean;
  result?: T;
  description?: string;
}

export type TelegramFetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface TelegramChannelOptions {
  token: string;
  allowedUsers: readonly string[];
  db: Database;
  pollTimeoutSeconds?: number;
  apiBaseUrl?: string;
  fetchImpl?: TelegramFetch;
  transcribeVoice?: (audioPath: string) => Promise<string>;
}

export function chunkTelegramText(text: string, maxLen = MAX_TELEGRAM_CHUNK): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  if (trimmed.length <= maxLen) return [trimmed];
  const chunks: string[] = [];
  let remaining = trimmed;
  while (remaining.length > maxLen) {
    let splitAt = remaining.lastIndexOf("\n", maxLen);
    if (splitAt < Math.floor(maxLen / 2)) {
      splitAt = remaining.lastIndexOf(" ", maxLen);
    }
    if (splitAt < 1) splitAt = maxLen;
    chunks.push(remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
  }
  if (remaining) chunks.push(remaining);
  return chunks;
}

export function parseAllowedUsers(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s));
}

/**
 * Two-way Telegram Bot adapter using long-polling (`getUpdates`).
 * - Requires zero inbound ports or public webhooks.
 * - Buffers messages on Telegram's side while the Mac sleeps.
 * - Persists update offset & active chat ID durably in SQLite.
 * - Supports one-tap inline Approve/Deny buttons for Tier-2 tool approvals.
 */
export class TelegramChannel implements Channel {
  readonly name = "telegram";
  private readonly token: string;
  private readonly allowedUsers: ReadonlySet<string>;
  private readonly db: Database;
  private readonly pollTimeoutSeconds: number;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: TelegramFetch;
  private readonly transcribeVoice?: (audioPath: string) => Promise<string>;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private handlers: ChannelHandlers | null = null;

  constructor(options: TelegramChannelOptions) {
    if (!options.token.trim()) {
      throw new Error("TELEGRAM_BOT_TOKEN is required when Telegram channel is enabled");
    }
    if (options.allowedUsers.length === 0) {
      throw new Error(
        "TELEGRAM_ALLOWED_USERS must list at least one numeric user ID (fail-closed)",
      );
    }
    this.token = options.token.trim();
    this.allowedUsers = new Set(options.allowedUsers);
    this.db = options.db;
    this.pollTimeoutSeconds = options.pollTimeoutSeconds ?? 30;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.telegram.org").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.transcribeVoice = options.transcribeVoice;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS channel_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
  }

  private getState(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM channel_state WHERE key = ?").get(key) as {
      value: string;
    } | null;
    return row ? row.value : null;
  }

  private setState(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO channel_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(key, value);
  }

  getOffset(): number {
    const stored = this.getState("telegram.offset");
    const parsed = stored ? Number(stored) : 0;
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  }

  getLastChatId(): string | null {
    return this.getState("telegram.last_chat_id");
  }

  private async apiCall<T>(
    method: string,
    body: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.fetchImpl(`${this.apiBaseUrl}/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
      keepalive: false,
    });
    if (!response.ok) {
      throw new Error(`Telegram ${method} returned HTTP ${response.status}`);
    }
    const payload = (await response.json()) as TelegramApiResponse<T>;
    if (!payload.ok) {
      throw new Error(`Telegram ${method} error: ${payload.description ?? "unknown"}`);
    }
    return payload.result as T;
  }

  async sendText(chatId: string, text: string): Promise<void> {
    for (const chunk of chunkTelegramText(text)) {
      const html = markdownToTelegramHtml(chunk);
      if (html && html.length <= MAX_TELEGRAM_HTML) {
        try {
          await this.apiCall("sendMessage", {
            chat_id: chatId,
            text: html,
            parse_mode: "HTML",
            disable_web_page_preview: true,
          });
          continue;
        } catch {
          // Fall back to plain text if Telegram rejects HTML entities/tags.
        }
      }
      await this.apiCall("sendMessage", {
        chat_id: chatId,
        text: chunk,
        disable_web_page_preview: true,
      });
    }
  }

  async sendPhoto(chatId: string, png: Uint8Array, caption?: string): Promise<void> {
    const sendMultipart = async (captionText?: string, htmlMode = false) => {
      const form = new FormData();
      form.append("chat_id", chatId);
      const copy = new Uint8Array(png.byteLength);
      copy.set(png);
      form.append("photo", new Blob([copy.buffer], { type: "image/png" }), "visual.png");
      if (captionText) {
        form.append("caption", captionText.slice(0, MAX_TELEGRAM_CAPTION));
        if (htmlMode) form.append("parse_mode", "HTML");
      }
      const response = await this.fetchImpl(`${this.apiBaseUrl}/bot${this.token}/sendPhoto`, {
        method: "POST",
        body: form,
        keepalive: false,
      });
      if (!response.ok) {
        throw new Error(`Telegram sendPhoto returned HTTP ${response.status}`);
      }
      const payload = (await response.json()) as TelegramApiResponse<unknown>;
      if (!payload.ok) {
        throw new Error(`Telegram sendPhoto error: ${payload.description ?? "unknown"}`);
      }
    };

    const trimmed = caption?.trim();
    if (trimmed) {
      const html = markdownToTelegramHtml(trimmed);
      if (html && html.length <= MAX_TELEGRAM_CAPTION) {
        try {
          await sendMultipart(html, true);
          return;
        } catch {
          // Fall back to plain caption if Telegram rejects HTML entities.
        }
      }
    }
    await sendMultipart(trimmed);
  }

  private async setReaction(
    chatId: string,
    messageId: number,
    emoji: string | null,
  ): Promise<void> {
    await this.apiCall("setMessageReaction", {
      chat_id: chatId,
      message_id: messageId,
      reaction: emoji ? [{ type: "emoji", emoji }] : [],
    }).catch(() => {});
  }

  private async withTyping<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
    const ping = () => {
      void this.apiCall("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
    };
    ping();
    const timer = setInterval(ping, TYPING_REFRESH_MS);
    try {
      return await fn();
    } finally {
      clearInterval(timer);
    }
  }

  async sendApprovalPrompt(approval: ApprovalRecord, chatId?: string): Promise<void> {
    const targetChat = chatId ?? this.getLastChatId();
    if (!targetChat) return;
    await this.apiCall("sendMessage", {
      chat_id: targetChat,
      text: `Approval needed (${approval.id}):\n${approval.summary}`,
      reply_markup: {
        inline_keyboard: [
          [
            { text: "Approve", callback_data: `appr:approve:${approval.id}` },
            { text: "Deny", callback_data: `appr:deny:${approval.id}` },
          ],
        ],
      },
    });
  }

  /** Processes one Telegram update (exported for direct deterministic testing). */
  async handleUpdate(update: TelegramUpdate, handlers: ChannelHandlers): Promise<void> {
    // Advance durable offset immediately so crash/restart never loops on poison updates.
    if (update.update_id >= this.getOffset()) {
      this.setState("telegram.offset", String(update.update_id + 1));
    }

    if (update.callback_query) {
      const cb = update.callback_query;
      const actorId = String(cb.from.id);
      if (!this.allowedUsers.has(actorId)) {
        await this.apiCall("answerCallbackQuery", {
          callback_query_id: cb.id,
          text: "Unauthorized",
          show_alert: true,
        }).catch(() => {});
        return;
      }
      const data = cb.data ?? "";
      const match = /^appr:(approve|deny):([a-zA-Z0-9_-]+)$/.exec(data);
      if (!match) return;
      const decision = match[1] === "approve" ? "approved" : "denied";
      const approvalId = match[2] ?? "";
      const chatId = cb.message ? String(cb.message.chat.id) : (this.getLastChatId() ?? actorId);
      const outcome = await handlers.onApprovalDecision({
        approvalId,
        decision,
        actorId,
        chatId,
      });
      await this.apiCall("answerCallbackQuery", {
        callback_query_id: cb.id,
        text: outcome.slice(0, 180),
      }).catch(() => {});
      if (cb.message) {
        await this.apiCall("editMessageText", {
          chat_id: cb.message.chat.id,
          message_id: cb.message.message_id,
          text: `${cb.message.text ?? approvalId}\n\n→ ${outcome}`,
        }).catch(() => {});
      }
      return;
    }

    const msg = update.message;
    if (!msg?.from) return;
    const senderId = String(msg.from.id);
    if (!this.allowedUsers.has(senderId)) return;

    const chatId = String(msg.chat.id);
    this.setState("telegram.last_chat_id", chatId);

    let text = typeof msg.text === "string" ? msg.text.trim() : "";
    const media = msg.voice ?? msg.audio;
    if (!text && !media) return;

    await this.setReaction(chatId, msg.message_id, "👀");
    try {
      if (!text && media) {
        if (!this.transcribeVoice) {
          await this.sendText(chatId, "Voice note transcription is disabled in configuration.");
          return;
        }
        if (media.file_size && media.file_size > MAX_VOICE_BYTES) {
          await this.sendText(chatId, "Voice note exceeds the 20 MiB limit.");
          return;
        }
        try {
          const transcript = await this.withTyping(chatId, () =>
            this.downloadAndTranscribe(media.file_id),
          );
          if (!transcript) {
            await this.sendText(chatId, "Voice note transcribed to empty text.");
            return;
          }
          const caption = msg.caption?.trim();
          text = caption
            ? `[Voice note] ${transcript}\n[Caption] ${caption}`
            : `[Voice note] ${transcript}`;
        } catch (error) {
          await this.sendText(
            chatId,
            `Voice transcription failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          return;
        }
      }

      if (!text) return;

      const incoming: IncomingMessage = {
        channel: this.name,
        requestId: `tg:${chatId}:${msg.message_id}`,
        senderId,
        chatId,
        text,
        receivedAt: msg.date * 1000,
      };

      if (text.startsWith("/") && handlers.onSlashCommand) {
        const space = text.indexOf(" ");
        const command = (space === -1 ? text.slice(1) : text.slice(1, space))
          .split("@")[0]
          ?.toLowerCase();
        const args = space === -1 ? "" : text.slice(space + 1).trim();
        if (command) {
          const reply = await handlers.onSlashCommand(command, args, incoming);
          if (reply !== null) {
            await this.sendText(chatId, reply);
            return;
          }
        }
      }

      const reply = await this.withTyping(chatId, () => handlers.onMessage(incoming));
      if (reply) {
        await this.sendText(chatId, reply);
      }
    } finally {
      await this.setReaction(chatId, msg.message_id, null);
    }
  }

  private async downloadAndTranscribe(fileId: string): Promise<string> {
    if (!this.transcribeVoice) throw new Error("Voice transcriber not configured");
    const info = await retryTransientNetwork(() =>
      this.apiCall<{ file_id: string; file_path?: string }>("getFile", {
        file_id: fileId,
      }),
    );
    if (!info.file_path) throw new Error("Telegram getFile returned no file_path");

    const filePath = info.file_path;
    const bytes = await retryTransientNetwork(async () => {
      const response = await this.fetchImpl(
        `${this.apiBaseUrl}/file/bot${this.token}/${filePath}`,
        { keepalive: false },
      );
      if (!response.ok) {
        throw new Error(`Telegram file download failed (HTTP ${response.status})`);
      }
      return new Uint8Array(await response.arrayBuffer());
    });
    if (bytes.byteLength > MAX_VOICE_BYTES) {
      throw new Error("Downloaded voice note exceeds 20 MiB limit");
    }

    const workDir = await mkdtemp(join(tmpdir(), "agent-tg-voice-"));
    try {
      const ext = extname(filePath) || ".ogg";
      const localPath = join(workDir, `voice${ext}`);
      await writeFile(localPath, bytes, { mode: 0o600 });
      return (await this.transcribeVoice(localPath)).trim();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }

  async start(handlers: ChannelHandlers): Promise<void> {
    if (this.abortController) return;
    this.handlers = handlers;
    this.abortController = new AbortController();
    void this.apiCall("setMyCommands", { commands: TELEGRAM_COMMANDS }).catch(() => {});
    this.loopPromise = this.pollLoop(this.abortController.signal);
  }

  private async pollLoop(signal: AbortSignal): Promise<void> {
    let backoffMs = 1000;
    while (!signal.aborted) {
      try {
        const updates = await this.apiCall<TelegramUpdate[]>(
          "getUpdates",
          {
            offset: this.getOffset(),
            timeout: this.pollTimeoutSeconds,
            allowed_updates: ["message", "callback_query"],
          },
          signal,
        );
        backoffMs = 1000;
        for (const update of updates) {
          if (signal.aborted) break;
          if (this.handlers) {
            await this.handleUpdate(update, this.handlers);
          }
        }
      } catch {
        if (signal.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 30_000);
      }
    }
  }

  async stop(): Promise<void> {
    if (!this.abortController) return;
    this.abortController.abort();
    this.abortController = null;
    if (this.loopPromise) {
      await this.loopPromise.catch(() => {});
      this.loopPromise = null;
    }
  }
}
