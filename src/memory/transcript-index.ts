import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { ConversationId, EntryId, EntryRecord, Tx } from "@earendil-works/pi-durable";

export const RECALL_ENTRY_KINDS = new Set([
  "pi.user",
  "pi.assistant",
  "pi.tool-result",
  "agent.deep_result",
  "agent.proactive_alert",
  "agent.schedule_result",
]);

export const SELF_HISTORY_TOOLS = new Set(["history_recall", "history_read"]);

const ISO_DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const EXCERPT_MAX_CHARS = 512;
const EXCERPT_LEAD_CHARS = 80;
const SYNC_BATCH_SIZE = 200;

export type HistoryRole =
  | "user"
  | "assistant"
  | "tool-result"
  | "deep-result"
  | "proactive-alert"
  | "compaction"
  | "reset"
  | "other";

export type TranscriptMatchMode = "all" | "any" | "substring" | "recent";
export type TranscriptSortMode = "relevance" | "recent";

export interface TranscriptMatch {
  entryId: number;
  reference: string;
  role: HistoryRole;
  toolName?: string;
  timestamp: string | null;
  excerpt: string;
}

export interface TranscriptSearchOptions {
  query?: string;
  sinceMs?: number;
  untilMs?: number;
  beforeEntryId?: number;
  excludeFromEntryId?: number;
  limit: number;
  sort?: TranscriptSortMode;
  page?: number;
}

export interface TranscriptSearchResult {
  matches: TranscriptMatch[];
  next: number | null;
  scanned: number;
  matchMode: TranscriptMatchMode;
  page: number;
  hasMore: boolean;
  nextPage: number | null;
}

export function entryRole(entry: EntryRecord): HistoryRole {
  switch (entry.kind) {
    case "pi.user":
      return "user";
    case "pi.assistant":
      return "assistant";
    case "pi.tool-result":
      return "tool-result";
    case "agent.deep_result":
      return "deep-result";
    case "agent.proactive_alert":
    case "agent.schedule_result":
      return "proactive-alert";
    case "pi.compaction":
      return "compaction";
    case "pi.reset":
      return "reset";
    default:
      return "other";
  }
}

export function entryToolName(entry: EntryRecord): string | undefined {
  if (entry.kind !== "pi.tool-result") return undefined;
  for (const message of entry.model ?? []) {
    if (message.role === "toolResult") return message.toolName;
  }
  return undefined;
}

export function isSelfHistoryEntry(entry: EntryRecord): boolean {
  const toolName = entryToolName(entry);
  return toolName !== undefined && SELF_HISTORY_TOOLS.has(toolName);
}

export function extractEntryText(entry: EntryRecord): string {
  return (entry.model ?? [])
    .flatMap((message) =>
      typeof message.content === "string"
        ? [message.content]
        : message.content.filter((block) => block.type === "text").map((block) => block.text),
    )
    .join("\n");
}

export function extractEntryTimestampMs(entry: EntryRecord): number | null {
  for (const message of entry.model ?? []) {
    const ts = "timestamp" in message ? message.timestamp : undefined;
    if (typeof ts === "number" && Number.isFinite(ts) && ts > 0) {
      return ts;
    }
  }
  return null;
}

export function parseTimeBound(raw: string, bound: "since" | "until"): number {
  const trimmed = raw.trim();
  const normalized =
    bound === "until" && ISO_DATE_ONLY_RE.test(trimmed) ? `${trimmed}T23:59:59.999Z` : trimmed;
  const parsed = Date.parse(normalized);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid ISO-8601 timestamp for ${bound}`);
  }
  return parsed;
}

export function buildExcerpt(
  text: string,
  fullQueryLower: string | null,
  terms: readonly string[],
): string {
  if (text.length <= EXCERPT_MAX_CHARS) return text;
  let matchIndex = 0;
  if (fullQueryLower !== null) {
    const lower = text.toLowerCase();
    const exact = lower.indexOf(fullQueryLower);
    if (exact !== -1) {
      matchIndex = exact;
    } else {
      let earliest = Number.POSITIVE_INFINITY;
      for (const term of terms) {
        const idx = lower.indexOf(term);
        if (idx !== -1 && idx < earliest) earliest = idx;
      }
      if (Number.isFinite(earliest)) matchIndex = earliest;
    }
  }
  const start = Math.max(0, matchIndex - EXCERPT_LEAD_CHARS);
  const end = Math.min(text.length, start + EXCERPT_MAX_CHARS);
  const body = text.slice(start, end);
  return `${start > 0 ? "…" : ""}${body}${end < text.length ? "…" : ""}`;
}

function asEntryId(id: number): EntryId {
  return id as EntryId;
}

/** Extracts safe FTS5 word tokens from a raw query string. */
export function sanitizeFtsTokens(raw: string): string[] {
  const matches = raw.match(/[\p{L}\p{N}]+/gu);
  if (!matches) return [];
  return [...new Set(matches.map((t) => t.toLowerCase()).filter(Boolean))];
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, "\\$&");
}

interface TranscriptRow {
  entry_id: number;
  role: HistoryRole;
  tool_name: string | null;
  timestamp_ms: number | null;
  text: string;
}

/**
 * Conversation-scoped SQLite FTS5 index over persisted Pi Durable entries.
 * Lazily and incrementally syncs append-only entries per conversation on demand,
 * eliminating linear scan ceilings while strictly isolating conversations.
 */
export class TranscriptIndex {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS transcript_entries (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        conversation_id TEXT NOT NULL,
        entry_id INTEGER NOT NULL,
        role TEXT NOT NULL,
        tool_name TEXT,
        timestamp_ms INTEGER,
        text TEXT NOT NULL,
        UNIQUE(conversation_id, entry_id)
      );

      CREATE INDEX IF NOT EXISTS transcript_entries_conv_entry_idx
        ON transcript_entries (conversation_id, entry_id DESC);

      CREATE INDEX IF NOT EXISTS transcript_entries_conv_ts_idx
        ON transcript_entries (conversation_id, timestamp_ms);

      CREATE TABLE IF NOT EXISTS transcript_sync_cursor (
        conversation_id TEXT PRIMARY KEY,
        last_entry_id INTEGER NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS transcript_fts USING fts5(
        text,
        tool_name,
        content='transcript_entries',
        content_rowid='rowid',
        tokenize='porter unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS transcript_entries_ai AFTER INSERT ON transcript_entries BEGIN
        INSERT INTO transcript_fts(rowid, text, tool_name)
        VALUES (new.rowid, new.text, COALESCE(new.tool_name, ''));
      END;

      CREATE TRIGGER IF NOT EXISTS transcript_entries_ad AFTER DELETE ON transcript_entries BEGIN
        INSERT INTO transcript_fts(transcript_fts, rowid, text, tool_name)
        VALUES ('delete', old.rowid, old.text, COALESCE(old.tool_name, ''));
      END;

      CREATE TRIGGER IF NOT EXISTS transcript_entries_au AFTER UPDATE ON transcript_entries BEGIN
        INSERT INTO transcript_fts(transcript_fts, rowid, text, tool_name)
        VALUES ('delete', old.rowid, old.text, COALESCE(old.tool_name, ''));
        INSERT INTO transcript_fts(rowid, text, tool_name)
        VALUES (new.rowid, new.text, COALESCE(new.tool_name, ''));
      END;
    `);
  }

  /**
   * Incrementally indexes all entries appended to `conversationId` after the
   * last synced entry ID. Returns the number of newly indexed rows.
   */
  async syncConversation(tx: Tx, conversationId: ConversationId): Promise<number> {
    const latestPage = await tx.scanEntries({ conversationId }, 1);
    const latestId = latestPage.items[0]?.id;
    if (latestId === undefined) return 0;

    const convKey = String(conversationId);
    const cursorRow = this.db
      .prepare("SELECT last_entry_id FROM transcript_sync_cursor WHERE conversation_id = ?")
      .get(convKey) as { last_entry_id: number } | null;
    const lastSynced = cursorRow?.last_entry_id ?? 0;
    if (latestId <= lastSynced) return 0;

    const insertEntry = this.db.prepare(
      `INSERT OR IGNORE INTO transcript_entries
        (conversation_id, entry_id, role, tool_name, timestamp_ms, text)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    const upsertCursor = this.db.prepare(
      `INSERT INTO transcript_sync_cursor (conversation_id, last_entry_id)
       VALUES (?, ?)
       ON CONFLICT(conversation_id) DO UPDATE SET last_entry_id = excluded.last_entry_id`,
    );

    const writeBatch = this.db.transaction(
      (
        rows: Array<[string, number, HistoryRole, string | null, number | null, string]>,
        hi: number,
      ) => {
        for (const row of rows) {
          insertEntry.run(...row);
        }
        upsertCursor.run(convKey, hi);
      },
    );

    let indexed = 0;
    let lo = lastSynced + 1;
    while (lo <= latestId) {
      const hi = Math.min(latestId, lo + SYNC_BATCH_SIZE - 1);
      const page = await tx.scanEntries(
        { conversationId, minEntryId: asEntryId(lo), maxEntryId: asEntryId(hi) },
        hi - lo + 1,
      );
      const rows: Array<[string, number, HistoryRole, string | null, number | null, string]> = [];
      // Insert in ascending entry_id order for tidy rowid progression.
      for (let i = page.items.length - 1; i >= 0; i--) {
        const entry = page.items[i];
        if (!entry) continue;
        if (!RECALL_ENTRY_KINDS.has(entry.kind)) continue;
        if (isSelfHistoryEntry(entry)) continue;
        const text = extractEntryText(entry);
        if (text.trim().length === 0) continue;
        rows.push([
          convKey,
          entry.id,
          entryRole(entry),
          entryToolName(entry) ?? null,
          extractEntryTimestampMs(entry),
          text,
        ]);
      }
      writeBatch(rows, hi);
      indexed += rows.length;
      lo = hi + 1;
    }

    return indexed;
  }

  /** Total indexed entries for a single conversation. */
  countConversation(conversationId: ConversationId): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS count FROM transcript_entries WHERE conversation_id = ?")
      .get(String(conversationId)) as { count: number } | null;
    return row?.count ?? 0;
  }

  /**
   * Searches indexed transcript entries for a single conversation with FTS5
   * Porter stemming, BM25 ranking, AND→OR→substring fallback, date bounds, and
   * cursor or page pagination.
   */
  search(conversationId: ConversationId, options: TranscriptSearchOptions): TranscriptSearchResult {
    const trimmedQuery = options.query?.trim() || "";
    const limit = options.limit;
    const page = options.page ?? 1;
    const useRelevance =
      trimmedQuery.length > 0 &&
      options.beforeEntryId === undefined &&
      options.sort === "relevance";

    const filters: string[] = ["e.conversation_id = ?"];
    const filterParams: SQLQueryBindings[] = [String(conversationId)];

    if (options.beforeEntryId !== undefined) {
      filters.push("e.entry_id < ?");
      filterParams.push(options.beforeEntryId);
    }
    if (options.excludeFromEntryId !== undefined) {
      filters.push("e.entry_id < ?");
      filterParams.push(options.excludeFromEntryId);
    }
    if (options.sinceMs !== undefined) {
      filters.push("e.timestamp_ms IS NOT NULL AND e.timestamp_ms >= ?");
      filterParams.push(options.sinceMs);
    }
    if (options.untilMs !== undefined) {
      filters.push("e.timestamp_ms IS NOT NULL AND e.timestamp_ms <= ?");
      filterParams.push(options.untilMs);
    }

    const whereBase = filters.join(" AND ");
    const scanned = this.countConversation(conversationId);
    const offset = useRelevance ? (page - 1) * limit : 0;

    if (!trimmedQuery) {
      const rows = this.db
        .prepare(
          `SELECT e.entry_id, e.role, e.tool_name, e.timestamp_ms, e.text
           FROM transcript_entries e
           WHERE ${whereBase}
           ORDER BY e.entry_id DESC
           LIMIT ?`,
        )
        .all(...filterParams, limit + 1) as TranscriptRow[];
      return this.formatResult(
        conversationId,
        rows,
        null,
        [],
        limit,
        page,
        false,
        "recent",
        scanned,
      );
    }

    const fullQueryLower = trimmedQuery.toLowerCase();
    const rawTerms = fullQueryLower.split(/\s+/).filter(Boolean);
    const ftsTokens = sanitizeFtsTokens(trimmedQuery);

    const runFts = (expr: string): TranscriptRow[] => {
      const orderBy = useRelevance ? "bm25(transcript_fts), e.entry_id DESC" : "e.entry_id DESC";
      return this.db
        .prepare(
          `SELECT e.entry_id, e.role, e.tool_name, e.timestamp_ms, e.text
           FROM transcript_fts f
           JOIN transcript_entries e ON e.rowid = f.rowid
           WHERE transcript_fts MATCH ? AND ${whereBase}
           ORDER BY ${orderBy}
           LIMIT ? OFFSET ?`,
        )
        .all(expr, ...filterParams, limit + 1, offset) as TranscriptRow[];
    };

    const hasFtsMatch = (expr: string): boolean => {
      const row = this.db
        .prepare(
          `SELECT 1 AS hit
           FROM transcript_fts f
           JOIN transcript_entries e ON e.rowid = f.rowid
           WHERE transcript_fts MATCH ? AND ${whereBase}
           LIMIT 1`,
        )
        .get(expr, ...filterParams) as { hit: number } | null;
      return row !== null;
    };

    if (ftsTokens.length > 0) {
      const andExpr = ftsTokens.map((t) => `"${t}"`).join(" ");
      const andRows = runFts(andExpr);
      if (andRows.length > 0 || (offset > 0 && hasFtsMatch(andExpr))) {
        return this.formatResult(
          conversationId,
          andRows,
          fullQueryLower,
          rawTerms,
          limit,
          page,
          useRelevance,
          "all",
          scanned,
        );
      }

      if (ftsTokens.length >= 2) {
        const orExpr = ftsTokens.map((t) => `"${t}"`).join(" OR ");
        const orRows = runFts(orExpr);
        if (orRows.length > 0 || (offset > 0 && hasFtsMatch(orExpr))) {
          return this.formatResult(
            conversationId,
            orRows,
            fullQueryLower,
            rawTerms,
            limit,
            page,
            useRelevance,
            "any",
            scanned,
          );
        }
      }
    }

    // Substring fallback for punctuation/code/partial-token queries that FTS5 word tokenization skips.
    const runSubstring = (combinator: "AND" | "OR"): TranscriptRow[] => {
      const likeClauses = rawTerms.map(() => "LOWER(e.text) LIKE ? ESCAPE '\\'");
      const likeParams = rawTerms.map((t) => `%${escapeLikePattern(t)}%`);
      return this.db
        .prepare(
          `SELECT e.entry_id, e.role, e.tool_name, e.timestamp_ms, e.text
           FROM transcript_entries e
           WHERE ${whereBase} AND (${likeClauses.join(` ${combinator} `)})
           ORDER BY e.entry_id DESC
           LIMIT ? OFFSET ?`,
        )
        .all(...filterParams, ...likeParams, limit + 1, offset) as TranscriptRow[];
    };

    let subRows = runSubstring("AND");
    if (subRows.length === 0 && rawTerms.length >= 2) {
      subRows = runSubstring("OR");
    }

    return this.formatResult(
      conversationId,
      subRows,
      fullQueryLower,
      rawTerms,
      limit,
      page,
      useRelevance,
      "substring",
      scanned,
    );
  }

  private formatResult(
    conversationId: ConversationId,
    rows: TranscriptRow[],
    fullQueryLower: string | null,
    terms: readonly string[],
    limit: number,
    page: number,
    useRelevance: boolean,
    matchMode: TranscriptMatchMode,
    scanned: number,
  ): TranscriptSearchResult {
    const hasMore = rows.length > limit;
    const sliced = hasMore ? rows.slice(0, limit) : rows;
    const matches: TranscriptMatch[] = sliced.map((row) => ({
      entryId: row.entry_id,
      reference: `${conversationId}:${row.entry_id}`,
      role: row.role,
      ...(row.tool_name ? { toolName: row.tool_name } : {}),
      timestamp: row.timestamp_ms === null ? null : new Date(row.timestamp_ms).toISOString(),
      excerpt: buildExcerpt(row.text, fullQueryLower, terms),
    }));
    const last = matches.at(-1);
    const next = !useRelevance && hasMore && last ? last.entryId : null;
    const nextPage = useRelevance && hasMore ? page + 1 : null;
    return {
      matches,
      next,
      scanned,
      matchMode,
      page,
      hasMore,
      nextPage,
    };
  }
}
