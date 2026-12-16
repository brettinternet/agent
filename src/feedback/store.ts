import type { Database } from "bun:sqlite";
import { redactInboxText } from "../inbox/store.ts";

export type FeedbackRating = "up" | "down";

export const MAX_FEEDBACK_NOTE_CHARS = 500;
export const MAX_FEEDBACK_EXCERPT_CHARS = 240;
const MAX_LIST_LIMIT = 50;
const URGENCIES = new Set(["low", "normal", "high"]);

export interface ProactiveFeedbackRecord {
  readonly messageId: string;
  readonly sessionId: string;
  readonly rating: FeedbackRating;
  readonly note: string | null;
  readonly origin: string | null;
  readonly source: string | null;
  readonly inboxClient: string | null;
  readonly inboxEventId: string | null;
  readonly messageExcerpt: string | null;
  readonly updatedBy: string | null;
  readonly updatedAt: number;
}

export interface SetFeedbackInput {
  readonly messageId: string;
  readonly sessionId: string;
  readonly rating: FeedbackRating | null;
  readonly note?: string;
  readonly origin?: string;
  readonly source?: string;
  readonly messageExcerpt?: string;
  readonly updatedBy?: string;
}

interface RawFeedbackRow {
  message_id: string;
  session_id: string;
  rating: string;
  note: string | null;
  origin: string | null;
  source: string | null;
  inbox_client: string | null;
  inbox_event_id: string | null;
  message_excerpt: string | null;
  updated_by: string | null;
  updated_at: number;
}

function mapRow(row: RawFeedbackRow): ProactiveFeedbackRecord {
  return {
    messageId: row.message_id,
    sessionId: row.session_id,
    rating: row.rating === "up" ? "up" : "down",
    note: row.note,
    origin: row.origin,
    source: row.source,
    inboxClient: row.inbox_client,
    inboxEventId: row.inbox_event_id,
    messageExcerpt: row.message_excerpt,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

function boundedRedacted(value: string | undefined, maxChars: number): string | null {
  const redacted = redactInboxText(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  if (!redacted) return null;
  return redacted.length <= maxChars ? redacted : `${redacted.slice(0, maxChars - 1)}…`;
}

/** Inbox client names as they appear in alert sources and request ids (`[A-Za-z0-9_-]`, 48 chars). */
function sanitizeClientSegment(raw: string): string {
  return raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 48) || "source";
}

export interface InboxCorrelation {
  readonly inboxClient: string;
  readonly inboxEventId?: string;
}

/**
 * Derives the originating inbox client (and event id when recoverable) from a proactive
 * message id and source: triage `notify_now` alerts, fail-open alerts, escalated main-session
 * replies (`inbox:<client>:<urgency>:<eventId>`), and batch replies (client only).
 */
export function extractInboxCorrelation(
  messageId: string,
  source?: string | null,
): InboxCorrelation | null {
  const src = source ?? "";
  const triage = /^inbox:triage:([^:]+)$/.exec(src);
  if (triage?.[1]) {
    const evt = /^msg_inbox_triage_(.+)$/.exec(messageId)?.[1];
    return { inboxClient: triage[1], ...(evt ? { inboxEventId: evt } : {}) };
  }
  const failOpen = /^inbox:failopen:([^:]+)$/.exec(src);
  if (failOpen?.[1]) {
    const evt = /^msg_inbox_(?!triage_)(.+)$/.exec(messageId)?.[1];
    return { inboxClient: failOpen[1], ...(evt ? { inboxEventId: evt } : {}) };
  }
  const batch = /^inbox:batch:([^:]+):[^:]+$/.exec(src);
  if (batch?.[1]) return { inboxClient: batch[1] };
  const escalated = /^inbox:([^:]+):([^:]+):([^:]+)$/.exec(src);
  if (escalated?.[1] && escalated[2] && escalated[3] && URGENCIES.has(escalated[2])) {
    return { inboxClient: escalated[1], inboxEventId: escalated[3] };
  }
  return null;
}

/**
 * Durable user ratings (and optional notes) on proactive assistant messages, stored in
 * app.sqlite. Clearing a rating deletes the row. Text is secret-redacted and bounded.
 */
export class ProactiveFeedbackStore {
  private readonly db: Database;
  private readonly now: () => number;

  constructor(db: Database, options: { now?: () => number } = {}) {
    this.db = db;
    this.now = options.now ?? (() => Date.now());
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS proactive_message_feedback (
        message_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        rating TEXT NOT NULL,
        note TEXT,
        origin TEXT,
        source TEXT,
        inbox_client TEXT,
        inbox_event_id TEXT,
        message_excerpt TEXT,
        updated_by TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_proactive_feedback_client_ts
        ON proactive_message_feedback(inbox_client, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_proactive_feedback_rating_ts
        ON proactive_message_feedback(rating, updated_at DESC);
    `);
  }

  /** Upserts a rating, or deletes the row when `rating` is null. Returns the stored record. */
  setFeedback(input: SetFeedbackInput): ProactiveFeedbackRecord | null {
    if (input.rating === null) {
      this.db
        .query("DELETE FROM proactive_message_feedback WHERE message_id = ?")
        .run(input.messageId);
      return null;
    }
    const correlation = extractInboxCorrelation(input.messageId, input.source);
    this.db
      .query(
        `INSERT INTO proactive_message_feedback
           (message_id, session_id, rating, note, origin, source, inbox_client, inbox_event_id,
            message_excerpt, updated_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(message_id) DO UPDATE SET
           session_id = excluded.session_id,
           rating = excluded.rating,
           note = excluded.note,
           origin = excluded.origin,
           source = excluded.source,
           inbox_client = excluded.inbox_client,
           inbox_event_id = excluded.inbox_event_id,
           message_excerpt = excluded.message_excerpt,
           updated_by = excluded.updated_by,
           updated_at = excluded.updated_at`,
      )
      .run(
        input.messageId,
        input.sessionId,
        input.rating,
        boundedRedacted(input.note, MAX_FEEDBACK_NOTE_CHARS),
        input.origin ?? null,
        input.source ?? null,
        correlation?.inboxClient ?? null,
        correlation?.inboxEventId ?? null,
        boundedRedacted(input.messageExcerpt, MAX_FEEDBACK_EXCERPT_CHARS),
        input.updatedBy ?? null,
        this.now(),
      );
    return this.get(input.messageId);
  }

  get(messageId: string): ProactiveFeedbackRecord | null {
    const row = this.db
      .query<RawFeedbackRow, [string]>(
        "SELECT * FROM proactive_message_feedback WHERE message_id = ? LIMIT 1",
      )
      .get(messageId);
    return row ? mapRow(row) : null;
  }

  listRecentForClient(client: string, limit: number): ProactiveFeedbackRecord[] {
    if (limit <= 0) return [];
    return this.db
      .query<RawFeedbackRow, [string, number]>(
        `SELECT * FROM proactive_message_feedback
         WHERE inbox_client = ?
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(sanitizeClientSegment(client), Math.min(limit, MAX_LIST_LIMIT))
      .map(mapRow);
  }

  listRecentNegative(limit: number, sinceMs?: number): ProactiveFeedbackRecord[] {
    if (limit <= 0) return [];
    return this.db
      .query<RawFeedbackRow, [number, number]>(
        `SELECT * FROM proactive_message_feedback
         WHERE rating = 'down' AND updated_at >= ?
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(sinceMs ?? 0, Math.min(limit, MAX_LIST_LIMIT))
      .map(mapRow);
  }
}
