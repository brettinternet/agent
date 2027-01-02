import type { Database } from "bun:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import { DEFAULT_TIME_GAP_MS, formatCompactDuration } from "../context.ts";
import { stripEntryLinks } from "../events/history-links.ts";
import { isNoReply } from "../inbox/store.ts";
import type { ApprovalRecord } from "../policy/gate.ts";
import type { QuestionRecord } from "../questions/store.ts";
import {
  AttachmentError,
  extractVideoFrame,
  formatUntrustedAttachment,
  isAudioDocument,
  MAX_DOWNLOAD_BYTES,
  MAX_IMAGES_PER_MESSAGE,
  type MediaProcessorDeps,
  prepareAttachment,
  prepareImageAttachment,
} from "./media.ts";
import { markdownToTelegramHtml } from "./telegram-format.ts";
import type {
  Channel,
  ChannelHandlers,
  IncomingMessage,
  InlineKeyboardButton,
  SlashCommandReply,
  SubmittedMessage,
  SubmittedReply,
} from "./types.ts";

const MAX_TELEGRAM_CHUNK = 3400;
const MAX_TELEGRAM_HTML = 4096;
const MAX_TELEGRAM_CAPTION = 1024;
const MAX_TELEGRAM_COPY_BUTTON = 256;
const TYPING_REFRESH_MS = 4000;
const MAX_COALESCED_CHARS = 15_000;
const MAX_COALESCED_MESSAGES = 20;
const MAX_SENT_ANSWERS = 256;
const MAX_QUOTED_CHARS = 400;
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
  { command: "status", description: "Model, deep worker, context, Watch hosts, Herdr, approvals" },
  { command: "deep", description: "Run a task directly on the deep-reasoning background worker" },
  {
    command: "think",
    description: "Show or change root thinking effort (off/minimal/low/medium/high)",
  },
  { command: "note", description: "Save an Apple Note to the default folder (/note <text>)" },
  { command: "new", description: "Start a fresh conversation thread" },
  { command: "handoff", description: "Create a portable handoff artifact from this thread" },
  { command: "compact", description: "Summarize older turns to shrink active context" },
  { command: "usage", description: "Spend, budgets, and usage (today, 7d, 30d)" },
  { command: "schedules", description: "List, pause, resume, run, or delete recurring schedules" },
  { command: "approvals", description: "List pending Tier-2 tool approvals" },
  { command: "mode", description: "Show supervision mode (desk/away/autopilot)" },
  { command: "away", description: "Relay agent requests to your phone (/away [30m])" },
  { command: "desk", description: "Clear the mode override and follow presence" },
  {
    command: "autopilot",
    description: "Put the assistant in charge for a bounded time (/autopilot 2h)",
  },
  { command: "grant", description: "Approve and allow similar requests (/grant <id> [2h])" },
  { command: "grants", description: "Active approval grants with scope, matcher, and uses" },
  { command: "fleet", description: "Tree of coding agents, their work, and what they wait on" },
  { command: "brief", description: "What happened since the last brief" },
  { command: "dispatch", description: "Start an agent from a run template (approval-gated)" },
  { command: "runs", description: "Open runs, their agents, and keepalive budget" },
  { command: "ack", description: "Acknowledge active escalation alerts (/ack [id|all])" },
  { command: "stop", description: "Abort active run (/stop all includes background tasks)" },
] as const;

interface TelegramUser {
  id: number;
  is_bot?: boolean;
  username?: string;
}

interface TelegramVoiceLike {
  file_id: string;
  duration?: number;
  file_size?: number;
  mime_type?: string;
}

interface TelegramPhotoSize {
  file_id: string;
  width: number;
  height: number;
  file_size?: number;
}

interface TelegramDocument {
  file_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  thumbnail?: TelegramPhotoSize;
}

interface TelegramVideo {
  file_id: string;
  duration?: number;
  width?: number;
  height?: number;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  thumbnail?: TelegramPhotoSize;
}

interface TelegramVideoNote {
  file_id: string;
  duration?: number;
  length?: number;
  file_size?: number;
  thumbnail?: TelegramPhotoSize;
}

interface TelegramAnimation {
  file_id: string;
  duration?: number;
  width?: number;
  height?: number;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
  thumbnail?: TelegramPhotoSize;
}

interface TelegramSticker {
  file_id: string;
  emoji?: string;
  is_animated?: boolean;
  is_video?: boolean;
  file_size?: number;
  thumbnail?: TelegramPhotoSize;
}

interface TelegramQuotedMessage {
  message_id: number;
  from?: TelegramUser;
  date?: number;
  text?: string;
  caption?: string;
  voice?: TelegramVoiceLike;
  audio?: TelegramVoiceLike;
  photo?: unknown[];
  document?: { file_name?: string };
  video?: { file_name?: string };
  video_note?: { duration?: number };
  animation?: { file_name?: string };
  sticker?: { emoji?: string };
}

interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number; type: string };
  date: number;
  media_group_id?: string;
  text?: string;
  caption?: string;
  voice?: TelegramVoiceLike;
  audio?: TelegramVoiceLike;
  photo?: TelegramPhotoSize[];
  document?: TelegramDocument;
  video?: TelegramVideo;
  video_note?: TelegramVideoNote;
  animation?: TelegramAnimation;
  sticker?: TelegramSticker;
  reply_to_message?: TelegramQuotedMessage;
}

function formatQuotedReply(
  quoted: TelegramQuotedMessage | undefined,
  currentMsgDateSec: number,
  entryId?: number | null,
): string | null {
  if (!quoted) return null;
  let snippet = quoted.text?.trim() || "";
  if (!snippet) {
    const caption = quoted.caption?.trim();
    if (quoted.voice || quoted.audio) {
      snippet = caption ? `[voice note] ${caption}` : "[voice note]";
    } else if (quoted.photo) {
      snippet = caption ? `[photo] ${caption}` : "[photo]";
    } else if (quoted.document) {
      const label = quoted.document.file_name ? `[file: ${quoted.document.file_name}]` : "[file]";
      snippet = caption ? `${label} ${caption}` : label;
    } else if (quoted.video_note) {
      snippet = caption ? `[video note] ${caption}` : "[video note]";
    } else if (quoted.video) {
      const label = quoted.video.file_name ? `[video: ${quoted.video.file_name}]` : "[video]";
      snippet = caption ? `${label} ${caption}` : label;
    } else if (quoted.animation) {
      snippet = caption ? `[animation] ${caption}` : "[animation]";
    } else if (quoted.sticker) {
      snippet = quoted.sticker.emoji ? `[sticker ${quoted.sticker.emoji}]` : "[sticker]";
    } else if (caption) {
      snippet = caption;
    }
  }
  if (!snippet) return null;

  const normalized = snippet.replace(/\s+/g, " ").trim();
  const truncated =
    normalized.length > MAX_QUOTED_CHARS
      ? `${normalized.slice(0, MAX_QUOTED_CHARS - 1).trimEnd()}…`
      : normalized;
  const author = quoted.from?.is_bot ? "assistant" : "your earlier message";
  const ageMs =
    typeof quoted.date === "number" ? Math.max(0, (currentMsgDateSec - quoted.date) * 1000) : 0;
  const meta: string[] = [];
  if (ageMs >= DEFAULT_TIME_GAP_MS) {
    meta.push(`${formatCompactDuration(ageMs)} ago`);
  }
  if (typeof entryId === "number" && Number.isSafeInteger(entryId) && entryId > 0) {
    meta.push(`entry #${entryId}`);
  }
  const metaSuffix = meta.length > 0 ? ` (${meta.join(", ")})` : "";
  return `[Replying to ${author}${metaSuffix}: "${truncated}"]`;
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
  debounceMs?: number;
  adaptiveDebounce?: boolean;
  maxDebounceMs?: number;
  apiBaseUrl?: string;
  fetchImpl?: TelegramFetch;
  transcribeVoice?: (audioPath: string, options?: { durationSeconds?: number }) => Promise<string>;
  mediaEnabled?: boolean;
  maxDownloadBytes?: number;
  maxImagesPerMessage?: number;
  mediaDeps?: MediaProcessorDeps;
}

/**
 * Returns true when a single message looks self-contained enough to submit immediately
 * instead of waiting out the burst-coalescing debounce window.
 */
export function shouldFlushImmediately(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.length >= 48 || trimmed.includes("\n")) return true;
  return /[.!?…]$/.test(trimmed);
}

interface BufferedMessage {
  updateId: number;
  messageId: number;
  senderId: string;
  text: string;
  images?: ImageContent[];
  mediaGroupId?: string;
  receivedAt: number;
}

interface ChatBuffer {
  chatId: string;
  handlers: ChannelHandlers;
  messages: BufferedMessage[];
  totalChars: number;
  totalImages: number;
  startedAt: number;
  timer: ReturnType<typeof setTimeout> | null;
}

function selectBestPhoto(
  photos: readonly TelegramPhotoSize[],
  maxBytes: number,
): TelegramPhotoSize | undefined {
  for (let i = photos.length - 1; i >= 0; i -= 1) {
    const candidate = photos[i];
    if (!candidate) continue;
    if (candidate.file_size === undefined || candidate.file_size <= maxBytes) {
      return candidate;
    }
  }
  return photos[photos.length - 1];
}

function hasInboundMedia(msg: TelegramMessage): boolean {
  return Boolean(
    msg.voice ||
      msg.audio ||
      (msg.photo && msg.photo.length > 0) ||
      msg.document ||
      msg.video ||
      msg.video_note ||
      msg.animation ||
      msg.sticker,
  );
}

function formatDurationLabel(seconds?: number): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return "";
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded}s`;
  const mins = Math.floor(rounded / 60);
  const secs = rounded % 60;
  return secs > 0 ? `${mins}m${secs}s` : `${mins}m`;
}

function isSubmittedMessage(value: unknown): value is SubmittedMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    "wait" in value &&
    typeof (value as SubmittedMessage).wait === "function"
  );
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
    // Never cut between the two halves of a surrogate pair.
    if (splitAt > 1 && (remaining.codePointAt(splitAt - 1) ?? 0) > 0xffff) splitAt -= 1;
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
  private readonly debounceMs: number;
  private readonly adaptiveDebounce: boolean;
  private readonly maxDebounceMs: number;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: TelegramFetch;
  private readonly transcribeVoice?: (
    audioPath: string,
    options?: { durationSeconds?: number },
  ) => Promise<string>;
  private readonly mediaEnabled: boolean;
  private readonly maxDownloadBytes: number;
  private readonly maxImagesPerMessage: number;
  private readonly mediaDeps?: MediaProcessorDeps;
  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private handlers: ChannelHandlers | null = null;
  private pollOffset = 0;
  private highWaterUpdateId = -1;
  private readonly pendingUpdateIds = new Set<number>();
  private readonly chatChains = new Map<string, Promise<void>>();
  private readonly buffers = new Map<string, ChatBuffer>();
  private readonly typing = new Map<
    string,
    { count: number; timer: ReturnType<typeof setInterval> }
  >();
  private readonly pendingReactions = new Map<string, Promise<void>>();
  private readonly pendingSubmits = new Set<Promise<void>>();
  private readonly pendingReplies = new Set<Promise<void>>();
  private readonly sentAnswers = new Set<string>();
  private readonly approvalMessages = new Map<
    string,
    { chatId: string; messageId: number; text: string }
  >();
  private stopped = false;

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
    this.debounceMs = Math.max(0, options.debounceMs ?? 0);
    this.adaptiveDebounce = options.adaptiveDebounce ?? false;
    this.maxDebounceMs =
      options.maxDebounceMs ??
      (this.debounceMs > 0 ? Math.min(Math.max(this.debounceMs * 4, 5000), 15_000) : 0);
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.telegram.org").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.transcribeVoice = options.transcribeVoice;
    this.mediaEnabled = options.mediaEnabled ?? true;
    this.maxDownloadBytes = Math.min(
      Math.max(1024, options.maxDownloadBytes ?? MAX_DOWNLOAD_BYTES),
      MAX_DOWNLOAD_BYTES,
    );
    this.maxImagesPerMessage = Math.min(
      Math.max(1, options.maxImagesPerMessage ?? MAX_IMAGES_PER_MESSAGE),
      MAX_IMAGES_PER_MESSAGE,
    );
    this.mediaDeps = options.mediaDeps;
    this.initSchema();
    this.pollOffset = this.getOffset();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS channel_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS telegram_message_entries (
        chat_id TEXT NOT NULL,
        message_id INTEGER NOT NULL,
        entry_id INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_telegram_message_entries_chat_entry
        ON telegram_message_entries (chat_id, entry_id, message_id DESC);
    `);
  }

  private recordMessageEntry(chatId: string, messageId: number, entryId: number): void {
    if (
      !Number.isSafeInteger(messageId) ||
      messageId <= 0 ||
      !Number.isSafeInteger(entryId) ||
      entryId <= 0
    ) {
      return;
    }
    this.db
      .prepare(
        `INSERT INTO telegram_message_entries (chat_id, message_id, entry_id, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(chat_id, message_id) DO UPDATE SET
           entry_id = excluded.entry_id,
           created_at = excluded.created_at`,
      )
      .run(chatId, messageId, entryId, Date.now());
  }

  private lookupMessageEntry(chatId: string, messageId: number): number | null {
    if (!Number.isSafeInteger(messageId) || messageId <= 0) return null;
    const row = this.db
      .prepare("SELECT entry_id FROM telegram_message_entries WHERE chat_id = ? AND message_id = ?")
      .get(chatId, messageId) as { entry_id: number } | null;
    return row && Number.isSafeInteger(row.entry_id) && row.entry_id > 0 ? row.entry_id : null;
  }

  /**
   * Reverse-resolves a Pi Durable `entryId` to its Telegram `message_id` in O(log N)
   * using `idx_telegram_message_entries_chat_entry`, with a bounded `±50` nearest-bubble
   * fallback for non-bubble entries (e.g. `tool-result`).
   */
  private lookupEntryMessageId(chatId: string, entryId: number): number | null {
    if (!Number.isSafeInteger(entryId) || entryId <= 0) return null;
    const exact = this.db
      .prepare(
        `SELECT message_id FROM telegram_message_entries
         WHERE chat_id = ? AND entry_id = ?
         ORDER BY message_id DESC
         LIMIT 1`,
      )
      .get(chatId, entryId) as { message_id: number } | null;
    if (exact && Number.isSafeInteger(exact.message_id) && exact.message_id > 0) {
      return exact.message_id;
    }
    const next = this.db
      .prepare(
        `SELECT message_id FROM telegram_message_entries
         WHERE chat_id = ? AND entry_id > ? AND entry_id <= ?
         ORDER BY entry_id ASC, message_id DESC
         LIMIT 1`,
      )
      .get(chatId, entryId, entryId + 50) as { message_id: number } | null;
    if (next && Number.isSafeInteger(next.message_id) && next.message_id > 0) {
      return next.message_id;
    }
    const prev = this.db
      .prepare(
        `SELECT message_id FROM telegram_message_entries
         WHERE chat_id = ? AND entry_id < ? AND entry_id >= ?
         ORDER BY entry_id DESC, message_id DESC
         LIMIT 1`,
      )
      .get(chatId, entryId, Math.max(1, entryId - 50)) as { message_id: number } | null;
    return prev && Number.isSafeInteger(prev.message_id) && prev.message_id > 0
      ? prev.message_id
      : null;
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

  async sendText(
    chatId: string,
    text: string,
    options?: { entryId?: number; inlineKeyboard?: InlineKeyboardButton[][] },
  ): Promise<void> {
    const entryId = options?.entryId;
    const inlineKeyboard =
      options?.inlineKeyboard && options.inlineKeyboard.length > 0
        ? options.inlineKeyboard
        : undefined;
    const recordEntry = (sent: { message_id?: number } | undefined) => {
      if (typeof entryId === "number" && typeof sent?.message_id === "number") {
        this.recordMessageEntry(chatId, sent.message_id, entryId);
      }
    };

    const { text: strippedText, entryIds: citedEntryIds } = stripEntryLinks(text);
    const replyTargetMessageId =
      citedEntryIds.length === 1 && citedEntryIds[0] !== undefined
        ? this.lookupEntryMessageId(chatId, citedEntryIds[0])
        : null;

    const chunks = chunkTelegramText(strippedText);
    for (let chunkIdx = 0; chunkIdx < chunks.length; chunkIdx += 1) {
      const chunk = chunks[chunkIdx];
      if (!chunk) continue;
      const replyParameters =
        replyTargetMessageId !== null && chunkIdx === 0
          ? { message_id: replyTargetMessageId, allow_sending_without_reply: true }
          : undefined;
      const replyMarkup =
        inlineKeyboard && chunkIdx === chunks.length - 1
          ? { inline_keyboard: inlineKeyboard }
          : undefined;
      let sent: { message_id?: number } | undefined;
      const html = markdownToTelegramHtml(chunk);
      if (html && html.length <= MAX_TELEGRAM_HTML) {
        try {
          sent = await this.apiCall<{ message_id?: number } | undefined>("sendMessage", {
            chat_id: chatId,
            text: html,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            ...(replyParameters ? { reply_parameters: replyParameters } : {}),
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          });
          recordEntry(sent);
          continue;
        } catch {
          // Fall back to plain text if Telegram rejects HTML entities/tags.
        }
      }
      sent = await this.apiCall<{ message_id?: number } | undefined>("sendMessage", {
        chat_id: chatId,
        text: chunk,
        disable_web_page_preview: true,
        ...(replyParameters ? { reply_parameters: replyParameters } : {}),
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
      recordEntry(sent);
    }
  }

  /** Sends a status line that may quote the user, as typed: no Markdown, no link preview. */
  private async sendStatus(chatId: string, text: string): Promise<void> {
    for (const chunk of chunkTelegramText(text)) {
      await this.apiCall("sendMessage", {
        chat_id: chatId,
        text: chunk,
        disable_web_page_preview: true,
      });
    }
  }

  /** Delivers a `create_draft` artifact as a standalone copyable plain-text message. */
  async sendDraft(chatId: string, body: string, options?: { entryId?: number }): Promise<void> {
    const trimmed = body.trim();
    if (!trimmed) return;
    const entryId = options?.entryId;
    const recordEntry = (sent: { message_id?: number } | undefined) => {
      if (typeof entryId === "number" && typeof sent?.message_id === "number") {
        this.recordMessageEntry(chatId, sent.message_id, entryId);
      }
    };

    const chunks = chunkTelegramText(trimmed);
    const useCopyButton =
      chunks.length === 1 &&
      (chunks[0]?.length ?? 0) > 0 &&
      (chunks[0]?.length ?? 0) <= MAX_TELEGRAM_COPY_BUTTON;
    for (const chunk of chunks) {
      if (useCopyButton) {
        try {
          const sent = await this.apiCall<{ message_id?: number } | undefined>("sendMessage", {
            chat_id: chatId,
            text: chunk,
            disable_web_page_preview: true,
            reply_markup: {
              inline_keyboard: [[{ text: "Copy", copy_text: { text: chunk } }]],
            },
          });
          recordEntry(sent);
          continue;
        } catch {
          // Fall back to plain message without inline copy button if Telegram rejects copy_text.
        }
      }
      const sent = await this.apiCall<{ message_id?: number } | undefined>("sendMessage", {
        chat_id: chatId,
        text: chunk,
        disable_web_page_preview: true,
      });
      recordEntry(sent);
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

  private acquireTyping(chatId: string): void {
    const existing = this.typing.get(chatId);
    if (existing) {
      existing.count += 1;
      return;
    }
    const ping = () => {
      void this.apiCall("sendChatAction", { chat_id: chatId, action: "typing" }).catch(() => {});
    };
    ping();
    const timer = setInterval(ping, TYPING_REFRESH_MS);
    this.typing.set(chatId, { count: 1, timer });
  }

  private releaseTyping(chatId: string): void {
    const existing = this.typing.get(chatId);
    if (!existing) return;
    existing.count -= 1;
    if (existing.count <= 0) {
      clearInterval(existing.timer);
      this.typing.delete(chatId);
    }
  }

  private clearAllTyping(): void {
    for (const state of this.typing.values()) {
      clearInterval(state.timer);
    }
    this.typing.clear();
  }

  private async withTyping<T>(chatId: string, fn: () => Promise<T>): Promise<T> {
    this.acquireTyping(chatId);
    try {
      return await fn();
    } finally {
      this.releaseTyping(chatId);
    }
  }

  private beginUpdate(updateId: number): void {
    this.pendingUpdateIds.add(updateId);
    if (updateId > this.highWaterUpdateId) {
      this.highWaterUpdateId = updateId;
    }
    if (updateId + 1 > this.pollOffset) {
      this.pollOffset = updateId + 1;
    }
  }

  private completeUpdate(updateId: number): void {
    this.pendingUpdateIds.delete(updateId);
    let nextDurable: number;
    if (this.pendingUpdateIds.size === 0) {
      nextDurable = this.highWaterUpdateId + 1;
    } else {
      let minPending = Number.POSITIVE_INFINITY;
      for (const id of this.pendingUpdateIds) {
        if (id < minPending) minPending = id;
      }
      nextDurable = minPending;
    }
    if (nextDurable > this.getOffset()) {
      this.setState("telegram.offset", String(nextDurable));
    }
  }

  private trackPendingSubmit(promise: Promise<void>): void {
    const tracked = promise.finally(() => {
      this.pendingSubmits.delete(tracked);
    });
    this.pendingSubmits.add(tracked);
  }

  private recordSentAnswer(key: string): void {
    this.sentAnswers.add(key);
    if (this.sentAnswers.size > MAX_SENT_ANSWERS) {
      const oldest = this.sentAnswers.values().next().value;
      if (oldest !== undefined) this.sentAnswers.delete(oldest);
    }
  }

  private startReaction(chatId: string, messageId: number): void {
    const key = `${chatId}:${messageId}`;
    const promise = this.setReaction(chatId, messageId, "👀").finally(() => {
      if (this.pendingReactions.get(key) === promise) {
        this.pendingReactions.delete(key);
      }
    });
    this.pendingReactions.set(key, promise);
  }

  private async clearReactions(chatId: string, messageIds: readonly number[]): Promise<void> {
    await Promise.all(
      messageIds.map(async (id) => {
        const pending = this.pendingReactions.get(`${chatId}:${id}`);
        if (pending) await pending.catch(() => {});
        await this.setReaction(chatId, id, null);
      }),
    );
  }

  private discardChatBuffer(chatId: string): void {
    const buf = this.buffers.get(chatId);
    if (!buf) return;
    if (buf.timer) clearTimeout(buf.timer);
    this.buffers.delete(chatId);
    const messageIds = buf.messages.map((m) => m.messageId);
    for (const msg of buf.messages) {
      this.completeUpdate(msg.updateId);
    }
    void this.clearReactions(chatId, messageIds);
  }

  private async enqueueBufferedMessage(
    chatId: string,
    handlers: ChannelHandlers,
    item: BufferedMessage,
  ): Promise<void> {
    let buf = this.buffers.get(chatId);
    const addedLen = item.text.length + (buf ? 2 : 0);
    const addedImages = item.images?.length ?? 0;
    if (
      buf &&
      (buf.totalChars + addedLen > MAX_COALESCED_CHARS ||
        buf.messages.length >= MAX_COALESCED_MESSAGES ||
        buf.totalImages + addedImages > this.maxImagesPerMessage)
    ) {
      await this.flushChatBuffer(chatId);
      buf = undefined;
    }

    if (!buf) {
      buf = {
        chatId,
        handlers,
        messages: [item],
        totalChars: item.text.length,
        totalImages: addedImages,
        startedAt: Date.now(),
        timer: null,
      };
      this.buffers.set(chatId, buf);
    } else {
      buf.messages.push(item);
      buf.totalChars += addedLen;
      buf.totalImages += addedImages;
      buf.handlers = handlers;
    }

    if (
      this.debounceMs <= 0 ||
      this.stopped ||
      (this.adaptiveDebounce &&
        buf.messages.length === 1 &&
        !item.mediaGroupId &&
        shouldFlushImmediately(item.text))
    ) {
      await this.flushChatBuffer(chatId);
      return;
    }

    if (buf.timer) clearTimeout(buf.timer);
    const remainingMax = Math.max(0, this.maxDebounceMs - (Date.now() - buf.startedAt));
    const delay = Math.min(this.debounceMs, remainingMax);
    if (delay <= 0) {
      await this.flushChatBuffer(chatId);
      return;
    }
    buf.timer = setTimeout(() => {
      const task = this.flushChatBuffer(chatId).catch(() => {});
      this.trackPendingSubmit(task);
    }, delay);
  }

  private async flushChatBuffer(chatId: string): Promise<void> {
    const buf = this.buffers.get(chatId);
    if (!buf) return;
    if (buf.timer) clearTimeout(buf.timer);
    this.buffers.delete(chatId);

    const first = buf.messages[0];
    const last = buf.messages[buf.messages.length - 1];
    if (!first || !last) return;

    const messageIds = buf.messages.map((m) => m.messageId);
    const updateIds = buf.messages.map((m) => m.updateId);
    const requestId =
      buf.messages.length === 1
        ? `tg:${chatId}:${first.messageId}`
        : `tg:${chatId}:${first.messageId}-${last.messageId}`;
    const images: ImageContent[] = [];
    for (const msg of buf.messages) {
      if (msg.images) images.push(...msg.images);
    }
    const textParts = buf.messages.map((m) => m.text).filter((t) => t.length > 0);
    const incoming: IncomingMessage = {
      channel: this.name,
      requestId,
      senderId: first.senderId,
      chatId,
      text: textParts.join("\n\n"),
      ...(images.length > 0 ? { images } : {}),
      receivedAt: last.receivedAt,
    };

    this.acquireTyping(chatId);
    let handedOff = false;
    try {
      const result = await buf.handlers.onMessage(incoming);
      for (const id of updateIds) this.completeUpdate(id);

      if (isSubmittedMessage(result)) {
        handedOff = true;
        const replyTask = this.awaitSubmittedReply(chatId, messageIds, result);
        this.pendingReplies.add(replyTask);
        void replyTask.finally(() => this.pendingReplies.delete(replyTask));
        return;
      }
      if (result) {
        await this.sendText(chatId, result);
      }
    } finally {
      for (const id of updateIds) {
        if (this.pendingUpdateIds.has(id)) this.completeUpdate(id);
      }
      if (!handedOff) {
        this.releaseTyping(chatId);
        await this.clearReactions(chatId, messageIds);
      }
    }
  }

  private async awaitSubmittedReply(
    chatId: string,
    messageIds: readonly number[],
    submitted: SubmittedMessage,
  ): Promise<void> {
    try {
      const reply = await submitted.wait();
      if (!this.stopped && reply) {
        if (typeof reply.entryId === "number") {
          for (const messageId of messageIds) {
            this.recordMessageEntry(chatId, messageId, reply.entryId);
          }
        }
        await this.sendReply(chatId, reply);
      }
    } catch {
      // Closed harness or transient send error; cleaned up in finally.
    } finally {
      this.releaseTyping(chatId);
      if (!this.stopped) {
        await this.clearReactions(chatId, messageIds);
      }
    }
  }

  /** Sends a run's answer or failure notice once, however many messages were waiting for it. */
  async sendReply(
    chatId: string,
    reply: Pick<SubmittedReply, "text" | "answerId" | "failureId">,
  ): Promise<void> {
    if (!reply.text || isNoReply(reply.text)) return;
    const id = reply.answerId ?? reply.failureId;
    if (id !== undefined) {
      const key = `${chatId}:${String(id)}`;
      if (this.sentAnswers.has(key)) return;
      this.recordSentAnswer(key);
    }
    await this.sendText(chatId, reply.text, {
      entryId: typeof reply.answerId === "number" ? reply.answerId : undefined,
    });
  }

  /** Flushes all buffered messages and waits for their durable submission. */
  async flushPending(): Promise<void> {
    while (this.chatChains.size > 0) {
      await Promise.allSettled([...this.chatChains.values()]);
    }
    const chatIds = [...this.buffers.keys()];
    await Promise.allSettled(chatIds.map((chatId) => this.flushChatBuffer(chatId)));
    while (this.pendingSubmits.size > 0) {
      await Promise.allSettled([...this.pendingSubmits]);
    }
  }

  async sendApprovalPrompt(
    approval: ApprovalRecord,
    chatId?: string,
    options?: { pendingCount?: number },
  ): Promise<void> {
    const targetChat = chatId ?? this.getLastChatId();
    if (!targetChat) return;
    const text = `Approval needed (${approval.id}):\n${approval.summary}`;
    const pendingCount = options?.pendingCount ?? 1;
    const inlineKeyboard: Array<Array<{ text: string; callback_data: string }>> = [
      [
        { text: "Approve", callback_data: `appr:approve:${approval.id}` },
        { text: "Deny", callback_data: `appr:deny:${approval.id}` },
      ],
    ];
    if (pendingCount >= 2) {
      inlineKeyboard.push([
        { text: `Approve All (${pendingCount})`, callback_data: "appr:approve:all" },
        { text: `Deny All (${pendingCount})`, callback_data: "appr:deny:all" },
      ]);
    }
    const sent = await this.apiCall<{ message_id?: number } | undefined>("sendMessage", {
      chat_id: targetChat,
      text,
      reply_markup: {
        inline_keyboard: inlineKeyboard,
      },
    });
    if (typeof sent?.message_id === "number") {
      this.approvalMessages.set(approval.id, {
        chatId: targetChat,
        messageId: sent.message_id,
        text,
      });
      if (this.approvalMessages.size > 64) {
        const oldest = this.approvalMessages.keys().next().value;
        if (oldest !== undefined) this.approvalMessages.delete(oldest);
      }
    }
  }

  async sendQuestionPrompt(question: QuestionRecord, chatId?: string): Promise<void> {
    const targetChat = chatId ?? this.getLastChatId();
    if (!targetChat) return;

    // A grouped question is asked one member at a time: the first one without an answer.
    const member = question.draftAnswers.length;
    const item = question.items?.[member];
    if (question.items && !item) return;
    const view = item ?? question;
    const step = item ? `[${member + 1}/${question.items?.length}] ${item.header}\n\n` : "";
    const prompt = `${step}${view.prompt}`;

    // A button tap answers at once, so multi-select is answered by a typed reply instead.
    const listOptions = view.multiSelect || view.options.some((opt) => opt.description);
    const optionList = listOptions
      ? `\n\n${view.options
          .map(
            (opt, idx) =>
              `${idx + 1}. ${opt.label}${opt.description ? ` — ${opt.description}` : ""}`,
          )
          .join("\n")}`
      : "";
    const suffix = item ? `:${member}` : "";
    const inlineKeyboard: InlineKeyboardButton[][] = view.multiSelect
      ? []
      : view.options.map((opt, idx) => [
          { text: opt.label, callback_data: `q:${question.id}:${idx}${suffix}` },
        ]);

    let hint = "";
    if (view.multiSelect) {
      hint = `Reply to this message with the numbers, e.g. "1, 2"${view.allowText ? ", plus any note" : ""}.`;
    } else if (inlineKeyboard.length > 0) {
      hint = view.allowText
        ? "Tap an option or reply with your answer."
        : "Tap one of the options below.";
    } else if (item) {
      hint = "Reply to this message with your answer.";
    }
    // Telegram rejects messages over 4096 characters; shorten the prompt, never the options.
    // The summary opens a group, but only in the room the question and its options leave.
    const room = 3900 - optionList.length - prompt.length - 2;
    const overview =
      item && member === 0 && room > 0 ? `${question.prompt.slice(0, room)}\n\n` : "";
    const body = `${overview}${prompt.slice(0, 3900 - optionList.length)}${optionList}`;
    const text = hint ? `${body}\n\n${hint}` : body;

    const forceReply = view.multiSelect || (item !== undefined && inlineKeyboard.length === 0);
    const sent = await this.apiCall<{ message_id?: number } | undefined>("sendMessage", {
      chat_id: targetChat,
      text,
      ...(inlineKeyboard.length > 0 ? { reply_markup: { inline_keyboard: inlineKeyboard } } : {}),
      ...(forceReply ? { reply_markup: { force_reply: true } } : {}),
    });
    // Every member of a group collects typed replies, so none of them leaks into the chat.
    if ((view.multiSelect || item) && sent?.message_id !== undefined) {
      this.setState(
        `telegram.question.${targetChat}.${sent.message_id}`,
        item ? `${question.id}#${member}` : question.id,
      );
    }
  }

  /** Processes one Telegram update (exported for direct deterministic testing). */
  handleUpdate(update: TelegramUpdate, handlers: ChannelHandlers): Promise<void> {
    this.beginUpdate(update.update_id);

    if (update.callback_query) {
      return this.handleCallbackQuery(update.update_id, update.callback_query, handlers);
    }

    const msg = update.message;
    if (!msg?.from) {
      this.completeUpdate(update.update_id);
      return Promise.resolve();
    }
    const senderId = String(msg.from.id);
    if (!this.allowedUsers.has(senderId)) {
      this.completeUpdate(update.update_id);
      return Promise.resolve();
    }

    const chatId = String(msg.chat.id);
    this.setState("telegram.last_chat_id", chatId);

    const rawText = typeof msg.text === "string" ? msg.text.trim() : "";
    const hasMedia = hasInboundMedia(msg);
    if (!rawText && !hasMedia) {
      this.completeUpdate(update.update_id);
      return Promise.resolve();
    }

    // Slash commands run immediately without waiting for active turns or debounce buffers.
    if (rawText.startsWith("/") && !hasMedia && handlers.onSlashCommand) {
      const space = rawText.indexOf(" ");
      const command = (space === -1 ? rawText.slice(1) : rawText.slice(1, space))
        .split("@")[0]
        ?.toLowerCase();
      const args = space === -1 ? "" : rawText.slice(space + 1).trim();
      if (command) {
        if (command === "stop" || command === "new") {
          this.discardChatBuffer(chatId);
        }
        return this.handleSlashCommand(
          update.update_id,
          msg,
          chatId,
          senderId,
          command,
          args,
          rawText,
          handlers,
        );
      }
    }

    // Acknowledge receipt in the background without blocking ingestion (preserving media + text order).
    this.startReaction(chatId, msg.message_id);
    const prev = this.chatChains.get(chatId) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(async () => {
        await this.ingestMessage(update.update_id, msg, chatId, senderId, rawText, handlers);
      })
      .finally(() => {
        if (this.chatChains.get(chatId) === next) {
          this.chatChains.delete(chatId);
        }
      });
    this.chatChains.set(chatId, next);
    return next;
  }

  private async handleCallbackQuery(
    updateId: number,
    cb: TelegramCallbackQuery,
    handlers: ChannelHandlers,
  ): Promise<void> {
    try {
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
      const schedMatch = /^sched:(pause|resume|run|delete):([a-zA-Z0-9_-]+)$/.exec(data);
      if (schedMatch) {
        const action = schedMatch[1] as "pause" | "resume" | "run" | "delete";
        const scheduleId = schedMatch[2] ?? "";
        const chatId = cb.message ? String(cb.message.chat.id) : (this.getLastChatId() ?? actorId);
        await this.apiCall("answerCallbackQuery", {
          callback_query_id: cb.id,
          text: `Running ${action}…`,
        }).catch(() => {});
        let outcome: string;
        try {
          outcome = handlers.onScheduleAction
            ? await handlers.onScheduleAction({ scheduleId, action, actorId, chatId })
            : `Schedule action not configured (${action} ${scheduleId}).`;
        } catch (error) {
          outcome = `Failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        await this.sendText(chatId, outcome);
        return;
      }

      const questionMatch = /^q:([a-zA-Z0-9_-]+):(\d+)(?::(\d+))?$/.exec(data);
      if (questionMatch) {
        const questionId = questionMatch[1] ?? "";
        const optionIndex = Number(questionMatch[2]);
        const chatId = cb.message ? String(cb.message.chat.id) : (this.getLastChatId() ?? actorId);
        await this.apiCall("answerCallbackQuery", {
          callback_query_id: cb.id,
          text: "Recording answer…",
        }).catch(() => {});
        const baseText = cb.message?.text ?? questionId;
        const member = questionMatch[3] === undefined ? undefined : Number(questionMatch[3]);
        let outcome: string;
        let next: QuestionRecord | undefined;
        try {
          const answered = handlers.onQuestionAnswer
            ? await handlers.onQuestionAnswer({
                questionId,
                optionIndex,
                ...(member !== undefined ? { member } : {}),
                actorId,
                chatId,
              })
            : "Question answering is not configured.";
          if (answered !== null && typeof answered === "object") {
            ({ outcome, next } = answered);
          } else {
            outcome = answered ?? "Question already closed.";
          }
        } catch (error) {
          outcome = `Failed: ${error instanceof Error ? error.message : String(error)}`;
        }
        if (cb.message) {
          await this.apiCall("editMessageText", {
            chat_id: cb.message.chat.id,
            message_id: cb.message.message_id,
            text: `${baseText}\n\n✓ ${outcome}`,
          }).catch(() => {});
        }
        if (next) await this.sendQuestionPrompt(next, chatId);
        return;
      }

      const match = /^appr:(approve|deny):(all|[a-zA-Z0-9_-]+)$/.exec(data);
      if (!match) return;
      const decision = match[1] === "approve" ? "approved" : "denied";
      const approvalId = match[2] ?? "";
      const isAll = approvalId === "all";
      const chatId = cb.message ? String(cb.message.chat.id) : (this.getLastChatId() ?? actorId);
      const pendingLabel =
        decision === "approved"
          ? isAll
            ? "Approving all…"
            : "Approved — running…"
          : isAll
            ? "Denying all…"
            : "Denying…";

      // Immediately acknowledge the tap and clear inline buttons before executing.
      await this.apiCall("answerCallbackQuery", {
        callback_query_id: cb.id,
        text: pendingLabel,
      }).catch(() => {});
      const baseText = cb.message?.text ?? approvalId;
      if (cb.message) {
        await this.apiCall("editMessageText", {
          chat_id: cb.message.chat.id,
          message_id: cb.message.message_id,
          text: `${baseText}\n\n⏳ ${pendingLabel}`,
        }).catch(() => {});
      }

      let outcome: string;
      try {
        outcome = await handlers.onApprovalDecision({
          approvalId,
          decision,
          actorId,
          chatId,
        });
      } catch (error) {
        outcome = `Failed: ${error instanceof Error ? error.message : String(error)}`;
      }

      if (cb.message) {
        await this.apiCall("editMessageText", {
          chat_id: cb.message.chat.id,
          message_id: cb.message.message_id,
          text: `${baseText}\n\n→ ${outcome}`,
        }).catch(() => {});
      }

      if (isAll) {
        const bulkSuffix =
          decision === "approved" ? "Resolved via Approve All" : "Resolved via Deny All";
        for (const [trackedId, tracked] of [...this.approvalMessages.entries()]) {
          this.approvalMessages.delete(trackedId);
          if (
            cb.message &&
            String(tracked.chatId) === String(cb.message.chat.id) &&
            tracked.messageId === cb.message.message_id
          ) {
            continue;
          }
          await this.apiCall("editMessageText", {
            chat_id: tracked.chatId,
            message_id: tracked.messageId,
            text: `${tracked.text}\n\n→ ${bulkSuffix}`,
          }).catch(() => {});
        }
      } else {
        this.approvalMessages.delete(approvalId);
      }
    } finally {
      this.completeUpdate(updateId);
    }
  }

  private async handleSlashCommand(
    updateId: number,
    msg: TelegramMessage,
    chatId: string,
    senderId: string,
    command: string,
    args: string,
    rawText: string,
    handlers: ChannelHandlers,
  ): Promise<void> {
    this.startReaction(chatId, msg.message_id);
    const incoming: IncomingMessage = {
      channel: this.name,
      requestId: `tg:${chatId}:${msg.message_id}`,
      senderId,
      chatId,
      text: rawText,
      receivedAt: msg.date * 1000,
    };
    let reply: string | SlashCommandReply | null | undefined;
    try {
      reply = await handlers.onSlashCommand?.(command, args, incoming);
    } catch (error) {
      this.completeUpdate(updateId);
      await this.clearReactions(chatId, [msg.message_id]);
      throw error;
    }
    if (reply !== null && reply !== undefined) {
      try {
        if (typeof reply === "string") {
          await this.sendText(chatId, reply);
        } else {
          await this.sendText(chatId, reply.text, { inlineKeyboard: reply.inlineKeyboard });
        }
      } finally {
        this.completeUpdate(updateId);
        await this.clearReactions(chatId, [msg.message_id]);
      }
      return;
    }

    // Unknown slash command falls through as a regular message.
    await this.enqueueBufferedMessage(chatId, handlers, {
      updateId,
      messageId: msg.message_id,
      senderId,
      text: rawText,
      receivedAt: msg.date * 1000,
    });
  }

  private async ingestMessage(
    updateId: number,
    msg: TelegramMessage,
    chatId: string,
    senderId: string,
    rawText: string,
    handlers: ChannelHandlers,
  ): Promise<void> {
    let text = rawText;
    let images: ImageContent[] = [];
    let buffered = false;
    try {
      if (!text && hasInboundMedia(msg)) {
        const extracted = await this.ingestMedia(msg, chatId);
        if (!extracted) return;
        text = extracted.text;
        images = extracted.images;
      }

      if (!text && images.length === 0) return;

      const asked =
        rawText && !hasInboundMedia(msg) && msg.reply_to_message
          ? this.getState(`telegram.question.${chatId}.${msg.reply_to_message.message_id}`)
          : null;
      if (asked && handlers.onQuestionAnswer) {
        const [questionId = "", member] = asked.split("#");
        const answered = await handlers.onQuestionAnswer({
          questionId,
          text: rawText,
          ...(member !== undefined ? { member: Number(member) } : {}),
          actorId: senderId,
          chatId,
        });
        if (answered !== null) {
          if (typeof answered === "string") {
            await this.sendStatus(chatId, answered);
          } else {
            // A lost confirmation must not cost the user the next question.
            await this.sendStatus(chatId, answered.outcome).catch(() => {});
            await this.sendQuestionPrompt(answered.next, chatId);
          }
          return;
        }
      }

      const quotedEntryId = msg.reply_to_message
        ? this.lookupMessageEntry(chatId, msg.reply_to_message.message_id)
        : null;
      const quotedHeader = formatQuotedReply(msg.reply_to_message, msg.date, quotedEntryId);
      if (quotedHeader) {
        text = text ? `${quotedHeader}\n${text}` : quotedHeader;
      }

      buffered = true;
      await this.enqueueBufferedMessage(chatId, handlers, {
        updateId,
        messageId: msg.message_id,
        senderId,
        text,
        ...(images.length > 0 ? { images } : {}),
        ...(msg.media_group_id ? { mediaGroupId: msg.media_group_id } : {}),
        receivedAt: msg.date * 1000,
      });
    } finally {
      if (!buffered) {
        this.completeUpdate(updateId);
        await this.setReaction(chatId, msg.message_id, null);
      }
    }
  }

  private async ingestMedia(
    msg: TelegramMessage,
    chatId: string,
  ): Promise<{ text: string; images: ImageContent[] } | null> {
    const caption = msg.caption?.trim() ?? "";
    const maxMb = Math.round(this.maxDownloadBytes / (1024 * 1024));

    // 1. Voice notes and audio files
    const voiceMedia = msg.voice ?? msg.audio;
    if (voiceMedia) {
      if (!this.transcribeVoice) {
        await this.sendText(chatId, "Voice note transcription is disabled in configuration.");
        return null;
      }
      if (voiceMedia.file_size && voiceMedia.file_size > this.maxDownloadBytes) {
        await this.sendText(chatId, `Voice note exceeds the ${maxMb} MiB limit.`);
        return null;
      }
      try {
        const transcript = await this.withTyping(chatId, () =>
          this.downloadAndTranscribe(voiceMedia.file_id, voiceMedia.duration),
        );
        if (!transcript) {
          await this.sendText(chatId, "Voice note transcribed to empty text.");
          return null;
        }
        const text = caption
          ? `[Voice note] ${transcript}\n[Caption] ${caption}`
          : `[Voice note] ${transcript}`;
        return { text, images: [] };
      } catch (error) {
        await this.sendText(
          chatId,
          `Voice transcription failed: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      }
    }

    if (!this.mediaEnabled) {
      await this.sendText(chatId, "Inbound media attachments are disabled in configuration.");
      return null;
    }

    // 2. Photos
    if (msg.photo && msg.photo.length > 0) {
      const photo = selectBestPhoto(msg.photo, this.maxDownloadBytes);
      if (!photo) return null;
      if (photo.file_size && photo.file_size > this.maxDownloadBytes) {
        await this.sendText(chatId, `Photo exceeds the ${maxMb} MiB limit.`);
        return null;
      }
      try {
        const image = await this.withTyping(chatId, async () => {
          const { bytes, filePath } = await this.downloadTelegramFile(photo.file_id);
          return prepareImageAttachment(bytes, { filename: filePath }, this.mediaDeps);
        });
        const text = caption || (msg.media_group_id ? "" : "[Photo]");
        return { text, images: [image] };
      } catch (error) {
        await this.sendText(
          chatId,
          `Could not process photo: ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      }
    }

    // 3. Documents (images, audio, text/code, PDF, Office/RTF)
    if (msg.document) {
      const doc = msg.document;
      const fileName = doc.file_name?.trim() || "attachment";
      const mimeType = doc.mime_type?.trim();

      if (isAudioDocument(fileName, mimeType)) {
        if (!this.transcribeVoice) {
          await this.sendText(chatId, "Voice/audio transcription is disabled in configuration.");
          return null;
        }
        if (doc.file_size && doc.file_size > this.maxDownloadBytes) {
          await this.sendText(chatId, `Audio file exceeds the ${maxMb} MiB limit.`);
          return null;
        }
        try {
          const transcript = await this.withTyping(chatId, () =>
            this.downloadAndTranscribe(doc.file_id),
          );
          if (!transcript) {
            await this.sendText(chatId, "Audio file transcribed to empty text.");
            return null;
          }
          const text = caption
            ? `[Audio: ${fileName}] ${transcript}\n[Caption] ${caption}`
            : `[Audio: ${fileName}] ${transcript}`;
          return { text, images: [] };
        } catch (error) {
          await this.sendText(
            chatId,
            `Audio transcription failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        }
      }

      if (doc.file_size && doc.file_size > this.maxDownloadBytes) {
        await this.sendText(chatId, `File "${fileName}" exceeds the ${maxMb} MiB limit.`);
        return null;
      }

      try {
        const prepared = await this.withTyping(chatId, async () => {
          const { bytes } = await this.downloadTelegramFile(doc.file_id);
          return prepareAttachment(
            bytes,
            { filename: fileName, mimeType, maxBytes: this.maxDownloadBytes },
            this.mediaDeps,
          );
        });
        if (prepared.kind === "image") {
          const label = `[Image: ${fileName}]`;
          return { text: caption ? `${label}\n${caption}` : label, images: [prepared.image] };
        }
        const pageSuffix = prepared.extracted.pageCount
          ? `, ${prepared.extracted.pageCount} pages`
          : "";
        const header = `[Attached file: ${fileName}${pageSuffix}]`;
        const body = formatUntrustedAttachment(prepared);
        const text = caption ? `${header}\n${body}\n\n[Caption] ${caption}` : `${header}\n${body}`;
        return { text, images: [] };
      } catch (error) {
        if (error instanceof AttachmentError) {
          if (error.code === "unsupported_media_type") {
            if (caption) {
              const meta = mimeType ? `${fileName} (${mimeType})` : fileName;
              return { text: `[Unsupported binary attachment: ${meta}]\n${caption}`, images: [] };
            }
            await this.sendText(
              chatId,
              `Unsupported file type for "${fileName}". Supported media: photos, images, text/code files, PDFs, Office/RTF docs, voice/audio, videos, and stickers.`,
            );
            return null;
          }
          if (error.code === "too_large") {
            await this.sendText(chatId, `File "${fileName}" exceeds the ${maxMb} MiB limit.`);
            return null;
          }
        }
        await this.sendText(
          chatId,
          `Could not read "${fileName}": ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      }
    }

    // 4. Stickers
    if (msg.sticker) {
      const sticker = msg.sticker;
      const label = sticker.emoji ? `[Sticker ${sticker.emoji}]` : "[Sticker]";
      try {
        const fileId =
          !sticker.is_animated && !sticker.is_video ? sticker.file_id : sticker.thumbnail?.file_id;
        if (!fileId) {
          return { text: label, images: [] };
        }
        const image = await this.withTyping(chatId, async () => {
          const { bytes, filePath } = await this.downloadTelegramFile(fileId);
          return prepareImageAttachment(bytes, { filename: filePath }, this.mediaDeps);
        });
        return { text: label, images: [image] };
      } catch {
        return { text: label, images: [] };
      }
    }

    // 5. Video notes (round video messages)
    if (msg.video_note) {
      const vn = msg.video_note;
      const dur = formatDurationLabel(vn.duration);
      const header = dur ? `[Video note (${dur})]` : "[Video note]";
      const images: ImageContent[] = [];
      let transcript = "";

      await this.withTyping(chatId, async () => {
        if (vn.thumbnail?.file_id) {
          try {
            const { bytes, filePath } = await this.downloadTelegramFile(vn.thumbnail.file_id);
            images.push(
              await prepareImageAttachment(bytes, { filename: filePath }, this.mediaDeps),
            );
          } catch {
            // Best-effort thumbnail.
          }
        }
        if (this.transcribeVoice && (!vn.file_size || vn.file_size <= this.maxDownloadBytes)) {
          try {
            transcript = await this.downloadAndTranscribe(vn.file_id, vn.duration);
          } catch {
            // Fall back to visual frame if transcription fails.
          }
        }
      });

      const parts = [transcript ? `${header} ${transcript}` : header];
      if (caption) parts.push(`[Caption] ${caption}`);
      return { text: parts.join("\n"), images };
    }

    // 6. Videos and Animations (GIFs)
    const videoMedia = msg.video ?? msg.animation;
    if (videoMedia) {
      const isAnim = Boolean(msg.animation && !msg.video);
      const kind = isAnim ? "Animation" : "Video";
      const dur = formatDurationLabel(videoMedia.duration);
      const namePart = videoMedia.file_name ? `: ${videoMedia.file_name}` : "";
      const durPart = dur ? ` (${dur})` : "";
      const header = `[${kind}${namePart}${durPart} — preview frame attached]`;

      const image = await this.withTyping(chatId, async () => {
        // Prefer extracting a full-res keyframe via ffmpeg when within download limit.
        if (!videoMedia.file_size || videoMedia.file_size <= this.maxDownloadBytes) {
          try {
            const { bytes, filePath } = await this.downloadTelegramFile(videoMedia.file_id);
            const frame = await extractVideoFrame(
              bytes,
              { ext: extname(filePath) || ".mp4" },
              this.mediaDeps,
            );
            if (frame) return frame;
          } catch {
            // Fall through to Telegram thumbnail.
          }
        }
        if (videoMedia.thumbnail?.file_id) {
          try {
            const { bytes, filePath } = await this.downloadTelegramFile(
              videoMedia.thumbnail.file_id,
            );
            return await prepareImageAttachment(bytes, { filename: filePath }, this.mediaDeps);
          } catch {
            return null;
          }
        }
        return null;
      });

      if (!image) {
        if (caption) {
          return { text: `[${kind}${namePart}${durPart}]\n${caption}`, images: [] };
        }
        await this.sendText(
          chatId,
          `Could not extract a preview frame from this ${kind.toLowerCase()}.`,
        );
        return null;
      }
      return { text: caption ? `${header}\n${caption}` : header, images: [image] };
    }

    return null;
  }

  private async downloadTelegramFile(
    fileId: string,
  ): Promise<{ bytes: Uint8Array; filePath: string }> {
    const info = await retryTransientNetwork(() =>
      this.apiCall<{ file_id: string; file_path?: string; file_size?: number }>("getFile", {
        file_id: fileId,
      }),
    );
    if (!info.file_path) throw new Error("Telegram getFile returned no file_path");
    if (info.file_size && info.file_size > this.maxDownloadBytes) {
      const maxMb = Math.round(this.maxDownloadBytes / (1024 * 1024));
      throw new Error(`File exceeds ${maxMb} MiB limit`);
    }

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
    if (bytes.byteLength > this.maxDownloadBytes) {
      const maxMb = Math.round(this.maxDownloadBytes / (1024 * 1024));
      throw new Error(`Downloaded file exceeds ${maxMb} MiB limit`);
    }
    return { bytes, filePath };
  }

  private async downloadAndTranscribe(fileId: string, durationSeconds?: number): Promise<string> {
    if (!this.transcribeVoice) throw new Error("Voice transcriber not configured");
    const { bytes, filePath } = await this.downloadTelegramFile(fileId);

    const workDir = await mkdtemp(join(tmpdir(), "agent-tg-voice-"));
    try {
      const ext = extname(filePath) || ".ogg";
      const localPath = join(workDir, `voice${ext}`);
      await writeFile(localPath, bytes, { mode: 0o600 });
      return (
        await this.transcribeVoice(
          localPath,
          durationSeconds !== undefined ? { durationSeconds } : undefined,
        )
      ).trim();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  }

  async start(handlers: ChannelHandlers): Promise<void> {
    if (this.abortController) return;
    this.stopped = false;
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
            offset: Math.max(this.pollOffset, this.getOffset()),
            timeout: this.pollTimeoutSeconds,
            allowed_updates: ["message", "callback_query"],
          },
          signal,
        );
        backoffMs = 1000;
        for (const update of updates) {
          if (signal.aborted) break;
          if (this.handlers) {
            const task = this.handleUpdate(update, this.handlers).catch(() => {});
            this.trackPendingSubmit(task);
          }
        }
      } catch {
        if (signal.aborted) break;
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
        backoffMs = Math.min(backoffMs * 2, 30_000);
      }
    }
  }

  /**
   * Stops fetching new updates from Telegram and flushes any already-buffered
   * messages to the durable inbox while keeping outbound reply delivery open.
   */
  async stopPolling(): Promise<void> {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.loopPromise) {
      await this.loopPromise.catch(() => {});
      this.loopPromise = null;
    }
    await this.flushPending();
  }

  /** Waits for all in-flight submitted reply deliveries to finish. */
  async waitForReplies(): Promise<void> {
    while (this.pendingReplies.size > 0) {
      await Promise.allSettled([...this.pendingReplies]);
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    await this.stopPolling();
    this.clearAllTyping();
  }
}
