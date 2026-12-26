import type { Database, Statement } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  DEFAULT_SESSION_ID,
  type DurableEventPayload,
  type DurableSessionEvent,
  type HistoryPage,
  type LiveEventPayload,
  type LiveSessionEvent,
  type ReplayCursor,
  type ReplayResult,
  type SessionEvent,
  type SessionEventListener,
  type SessionEventMeta,
  type SessionSnapshot,
  type SessionSnapshotState,
  type SnapshotFallbackReason,
} from "./types.ts";

export const DEFAULT_MAX_EVENTS_PER_SESSION = 2_000;
export const DEFAULT_MAX_EVENT_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
export const DEFAULT_REPLAY_LIMIT = 500;
export const DEFAULT_SNAPSHOT_LIMIT = 50;
const NEAREST_ENTRY_FALLBACK_WINDOW = 50;

export interface ResolvedEntryMessage {
  readonly messageId: string;
  readonly seq: number;
  readonly exact: boolean;
}

export interface SessionEventRetentionOptions {
  /** Maximum durable events retained per session (default: 2000). */
  maxEventsPerSession?: number;
  /** Maximum age in ms for retained durable events (default: 7 days; 0 disables age pruning). */
  maxAgeMs?: number;
  /** Run automatic retention cleanup every N durable appends per session. */
  pruneInterval?: number;
}

export interface SessionEventBusOptions extends SessionEventRetentionOptions {
  now?: () => number;
  getSnapshotState?: (sessionId: string) => SessionSnapshotState;
}

interface MetaRow {
  session_id: string;
  epoch: string;
  last_seq: number;
  pruned_through_seq: number;
  updated_at: number;
}

interface EventRow {
  seq: number;
  type: string;
  ts: number;
  payload_json: string;
}

function rowToMeta(row: MetaRow): SessionEventMeta {
  return {
    sessionId: row.session_id,
    epoch: row.epoch,
    lastSeq: row.last_seq,
    prunedThroughSeq: row.pruned_through_seq,
    updatedAt: row.updated_at,
  };
}

function rowToDurableEvent(sessionId: string, epoch: string, row: EventRow): DurableSessionEvent {
  const data = JSON.parse(row.payload_json) as DurableEventPayload;
  return {
    kind: "durable",
    sessionId,
    epoch,
    seq: row.seq,
    ts: row.ts,
    type: data.type,
    data,
  } as DurableSessionEvent;
}

function clampLimit(raw: number | undefined, fallback: number, max = 2_000): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.max(1, Math.min(max, Math.floor(raw)));
}

/**
 * Channel-neutral Live Event Bus + durable SQLite `session_events` replay log.
 *
 * - Durable events are atomically appended to `app.sqlite` with strictly monotonic
 *   per-session `seq` IDs and indexed replay (`seq > lastSeq`).
 * - Live/ephemeral events (`text.delta`, `thinking.delta`, `tool.progress`) bypass
 *   SQLite and never allocate a `seq`.
 * - Bounded retention prunes old rows by count and age while recording
 *   `pruned_through_seq` so truncated cursors fall back cleanly to `SessionSnapshot`.
 */
export class SessionEventBus {
  private readonly db: Database;
  private readonly now: () => number;
  private readonly maxEventsPerSession: number;
  private readonly maxAgeMs: number;
  private readonly pruneInterval: number;
  private getSnapshotState?: (sessionId: string) => SessionSnapshotState;

  private readonly globalListeners = new Set<SessionEventListener>();
  private readonly sessionListeners = new Map<string, Set<SessionEventListener>>();
  private readonly appendsSincePrune = new Map<string, number>();

  private stmtUpsertMessageSeq!: Statement;
  private stmtUpsertMessageEntry!: Statement;
  private stmtDeleteMessageSeq!: Statement;
  private stmtDeleteMessageEntriesByMsg!: Statement;
  private stmtLookupMessageSeq!: Statement;
  private stmtResolveEntryExact!: Statement;
  private stmtResolveEntryNext!: Statement;
  private stmtResolveEntryPrev!: Statement;

  constructor(db: Database, options: SessionEventBusOptions = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
    this.maxEventsPerSession = Math.max(
      1,
      Math.floor(options.maxEventsPerSession ?? DEFAULT_MAX_EVENTS_PER_SESSION),
    );
    this.maxAgeMs = Math.max(0, Math.floor(options.maxAgeMs ?? DEFAULT_MAX_EVENT_AGE_MS));
    this.pruneInterval = Math.max(
      1,
      Math.floor(
        options.pruneInterval ??
          Math.max(1, Math.min(50, Math.floor(this.maxEventsPerSession / 4))),
      ),
    );
    this.getSnapshotState = options.getSnapshotState;
    this.initSchema();
    this.initStatements();
    this.backfillMessageEntryIndex();
  }

  setSnapshotStateProvider(
    provider: ((sessionId: string) => SessionSnapshotState) | undefined,
  ): void {
    this.getSnapshotState = provider;
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS session_event_meta (
        session_id TEXT PRIMARY KEY,
        epoch TEXT NOT NULL,
        last_seq INTEGER NOT NULL DEFAULT 0,
        pruned_through_seq INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS session_events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        type TEXT NOT NULL,
        ts INTEGER NOT NULL,
        payload_json TEXT NOT NULL,
        PRIMARY KEY (session_id, seq)
      );

      CREATE INDEX IF NOT EXISTS idx_session_events_session_ts
        ON session_events (session_id, ts);

      CREATE TABLE IF NOT EXISTS session_message_seqs (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (session_id, message_id)
      );

      CREATE INDEX IF NOT EXISTS idx_session_message_seqs_seq
        ON session_message_seqs (session_id, seq);

      CREATE TABLE IF NOT EXISTS session_message_entries (
        session_id TEXT NOT NULL,
        entry_id INTEGER NOT NULL,
        message_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        PRIMARY KEY (session_id, entry_id)
      );

      CREATE INDEX IF NOT EXISTS idx_session_message_entries_seq
        ON session_message_entries (session_id, seq);

      CREATE INDEX IF NOT EXISTS idx_session_message_entries_msg
        ON session_message_entries (session_id, message_id);
    `);
  }

  private initStatements(): void {
    this.stmtUpsertMessageSeq = this.db.prepare(
      `INSERT OR REPLACE INTO session_message_seqs (session_id, message_id, seq)
       VALUES (?, ?, ?)`,
    );
    this.stmtUpsertMessageEntry = this.db.prepare(
      `INSERT OR REPLACE INTO session_message_entries (session_id, entry_id, message_id, seq)
       VALUES (?, ?, ?, ?)`,
    );
    this.stmtDeleteMessageSeq = this.db.prepare(
      "DELETE FROM session_message_seqs WHERE session_id = ? AND message_id = ?",
    );
    this.stmtDeleteMessageEntriesByMsg = this.db.prepare(
      "DELETE FROM session_message_entries WHERE session_id = ? AND message_id = ?",
    );
    this.stmtLookupMessageSeq = this.db.prepare(
      "SELECT seq FROM session_message_seqs WHERE session_id = ? AND message_id = ?",
    );
    this.stmtResolveEntryExact = this.db.prepare(
      `SELECT message_id, seq FROM session_message_entries
       WHERE session_id = ? AND entry_id = ?`,
    );
    this.stmtResolveEntryNext = this.db.prepare(
      `SELECT message_id, seq FROM session_message_entries
       WHERE session_id = ? AND entry_id > ? AND entry_id <= ?
       ORDER BY entry_id ASC
       LIMIT 1`,
    );
    this.stmtResolveEntryPrev = this.db.prepare(
      `SELECT message_id, seq FROM session_message_entries
       WHERE session_id = ? AND entry_id < ? AND entry_id >= ?
       ORDER BY entry_id DESC
       LIMIT 1`,
    );
  }

  /**
   * One-time upgrade backfill: populates `session_message_seqs` and
   * `session_message_entries` from retained `session_events` when upgrading
   * an existing database.
   */
  private backfillMessageEntryIndex(): void {
    const hasIndex = this.db.prepare("SELECT 1 FROM session_message_seqs LIMIT 1").get();
    if (hasIndex) return;
    const hasEvents = this.db
      .prepare("SELECT 1 FROM session_events WHERE type = 'message.created' LIMIT 1")
      .get();
    if (!hasEvents) return;

    const tx = this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT session_id, seq, type, payload_json
           FROM session_events
           WHERE type IN ('message.created', 'message.deleted')
           ORDER BY session_id ASC, seq ASC`,
        )
        .all() as Array<{
        session_id: string;
        seq: number;
        type: string;
        payload_json: string;
      }>;
      for (const row of rows) {
        try {
          const data = JSON.parse(row.payload_json) as DurableEventPayload;
          this.indexMessageEventInTx(row.session_id, row.seq, data);
        } catch {
          // Ignore malformed legacy rows during best-effort index backfill.
        }
      }
    });
    tx();
  }

  private indexMessageEventInTx(
    sessionId: string,
    seq: number,
    payload: DurableEventPayload,
  ): void {
    if (payload.type === "message.created") {
      this.stmtUpsertMessageSeq.run(sessionId, payload.messageId, seq);
      if (
        typeof payload.entryId === "number" &&
        Number.isSafeInteger(payload.entryId) &&
        payload.entryId > 0
      ) {
        this.stmtUpsertMessageEntry.run(sessionId, payload.entryId, payload.messageId, seq);
      }
    } else if (payload.type === "message.deleted") {
      this.stmtDeleteMessageEntriesByMsg.run(sessionId, payload.messageId);
      this.stmtDeleteMessageSeq.run(sessionId, payload.messageId);
    }
  }

  /**
   * Binds a Pi Durable `entryId` to an already-emitted `message.created` event
   * (used for USP user messages emitted before Pi Durable assigns an entry ID).
   * Runs in O(log N) via primary-key lookup on `session_message_seqs`.
   */
  bindEntryToMessage(sessionId: string, entryId: number, messageId: string): boolean {
    if (!Number.isSafeInteger(entryId) || entryId <= 0 || !messageId) return false;
    const row = this.stmtLookupMessageSeq.get(sessionId, messageId) as { seq: number } | null;
    if (!row) return false;
    this.stmtUpsertMessageEntry.run(sessionId, entryId, messageId, row.seq);
    return true;
  }

  /**
   * Resolves a Pi Durable `entryId` to its visible durable message `(messageId, seq)`
   * in O(log N) via indexed primary-key seeks on `session_message_entries`.
   *
   * When `entryId` refers to a non-bubble entry (e.g. `tool-result`), falls back to
   * the nearest visible bubble within `±50` entries (preferring the enclosing turn's
   * following assistant bubble). Returns `null` if pruned or unmapped.
   */
  resolveMessageByEntry(sessionId: string, entryId: number): ResolvedEntryMessage | null {
    if (!Number.isSafeInteger(entryId) || entryId <= 0) return null;
    const exact = this.stmtResolveEntryExact.get(sessionId, entryId) as {
      message_id: string;
      seq: number;
    } | null;
    if (exact) {
      return { messageId: exact.message_id, seq: exact.seq, exact: true };
    }
    const next = this.stmtResolveEntryNext.get(
      sessionId,
      entryId,
      entryId + NEAREST_ENTRY_FALLBACK_WINDOW,
    ) as { message_id: string; seq: number } | null;
    if (next) {
      return { messageId: next.message_id, seq: next.seq, exact: false };
    }
    const prev = this.stmtResolveEntryPrev.get(
      sessionId,
      entryId,
      Math.max(1, entryId - NEAREST_ENTRY_FALLBACK_WINDOW),
    ) as { message_id: string; seq: number } | null;
    if (prev) {
      return { messageId: prev.message_id, seq: prev.seq, exact: false };
    }
    return null;
  }

  private ensureMetaInTx(sessionId: string, nowMs: number): SessionEventMeta {
    const existing = this.db
      .prepare("SELECT * FROM session_event_meta WHERE session_id = ?")
      .get(sessionId) as MetaRow | null;
    if (existing) return rowToMeta(existing);

    const epoch = randomBytes(6).toString("hex");
    this.db
      .prepare(
        `INSERT INTO session_event_meta (session_id, epoch, last_seq, pruned_through_seq, updated_at)
         VALUES (?, ?, 0, 0, ?)`,
      )
      .run(sessionId, epoch, nowMs);
    return {
      sessionId,
      epoch,
      lastSeq: 0,
      prunedThroughSeq: 0,
      updatedAt: nowMs,
    };
  }

  getMeta(sessionId = DEFAULT_SESSION_ID): SessionEventMeta {
    const existing = this.db
      .prepare("SELECT * FROM session_event_meta WHERE session_id = ?")
      .get(sessionId) as MetaRow | null;
    if (existing) return rowToMeta(existing);

    const create = this.db.transaction((sid: string, ts: number) => this.ensureMetaInTx(sid, ts));
    return create(sessionId, this.now());
  }

  /**
   * Atomically persists a durable event with the next monotonic per-session `seq`
   * and broadcasts it to all live subscribers.
   */
  emitDurable<T extends DurableEventPayload>(
    payload: T,
    sessionId = DEFAULT_SESSION_ID,
  ): DurableSessionEvent<T> {
    const ts = this.now();
    const payloadJson = JSON.stringify(payload);
    const shouldPrune = (this.appendsSincePrune.get(sessionId) ?? 0) + 1 >= this.pruneInterval;

    const appendTx = this.db.transaction(() => {
      const meta = this.ensureMetaInTx(sessionId, ts);
      const nextSeq = meta.lastSeq + 1;
      this.db
        .prepare(
          `UPDATE session_event_meta
           SET last_seq = ?, updated_at = ?
           WHERE session_id = ?`,
        )
        .run(nextSeq, ts, sessionId);
      this.db
        .prepare(
          `INSERT INTO session_events (session_id, seq, type, ts, payload_json)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(sessionId, nextSeq, payload.type, ts, payloadJson);

      this.indexMessageEventInTx(sessionId, nextSeq, payload);

      if (shouldPrune) {
        this.pruneSessionInTx(sessionId, ts);
      }

      return { epoch: meta.epoch, seq: nextSeq };
    });

    const { epoch, seq } = appendTx();
    this.appendsSincePrune.set(
      sessionId,
      shouldPrune ? 0 : (this.appendsSincePrune.get(sessionId) ?? 0) + 1,
    );

    const event = {
      kind: "durable",
      sessionId,
      epoch,
      seq,
      ts,
      type: payload.type,
      data: payload,
    } as DurableSessionEvent<T>;
    this.dispatch(event);
    return event;
  }

  /**
   * Broadcasts an ephemeral live event (`text.delta`, `thinking.delta`, `tool.progress`)
   * without persisting to SQLite or allocating a `seq`.
   */
  emitLive<T extends LiveEventPayload>(
    payload: T,
    sessionId = DEFAULT_SESSION_ID,
  ): LiveSessionEvent<T> {
    const event = {
      kind: "live",
      sessionId,
      ts: this.now(),
      type: payload.type,
      data: payload,
    } as LiveSessionEvent<T>;
    this.dispatch(event);
    return event;
  }

  private dispatch(event: SessionEvent): void {
    for (const listener of this.globalListeners) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors so one channel cannot disrupt others or the runtime.
      }
    }
    const scoped = this.sessionListeners.get(event.sessionId);
    if (!scoped) return;
    for (const listener of scoped) {
      try {
        listener(event);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  /** Subscribes to all sessions' durable and live events. */
  subscribe(listener: SessionEventListener): () => void {
    this.globalListeners.add(listener);
    return () => {
      this.globalListeners.delete(listener);
    };
  }

  /** Subscribes to a single session's durable and live events. */
  subscribeSession(sessionId: string, listener: SessionEventListener): () => void {
    let set = this.sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      const current = this.sessionListeners.get(sessionId);
      if (!current) return;
      current.delete(listener);
      if (current.size === 0) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }

  private pruneSessionInTx(sessionId: string, nowMs: number): number {
    const countCutoffRow = this.db
      .prepare(
        `SELECT seq FROM session_events
         WHERE session_id = ?
         ORDER BY seq DESC
         LIMIT 1 OFFSET ?`,
      )
      .get(sessionId, this.maxEventsPerSession) as { seq: number } | null;

    let ageCutoffSeq = 0;
    if (this.maxAgeMs > 0) {
      const cutoffTs = nowMs - this.maxAgeMs;
      const ageRow = this.db
        .prepare(
          `SELECT MAX(seq) AS max_seq FROM session_events
           WHERE session_id = ? AND ts < ?`,
        )
        .get(sessionId, cutoffTs) as { max_seq: number | null } | null;
      ageCutoffSeq = ageRow?.max_seq ?? 0;
    }

    const deleteThrough = Math.max(countCutoffRow?.seq ?? 0, ageCutoffSeq);
    if (deleteThrough <= 0) return 0;

    const deleted = this.db
      .prepare("DELETE FROM session_events WHERE session_id = ? AND seq <= ?")
      .run(sessionId, deleteThrough);

    this.db
      .prepare("DELETE FROM session_message_entries WHERE session_id = ? AND seq <= ?")
      .run(sessionId, deleteThrough);
    this.db
      .prepare("DELETE FROM session_message_seqs WHERE session_id = ? AND seq <= ?")
      .run(sessionId, deleteThrough);

    if (deleted.changes > 0) {
      this.db
        .prepare(
          `UPDATE session_event_meta
           SET pruned_through_seq = MAX(pruned_through_seq, ?), updated_at = ?
           WHERE session_id = ?`,
        )
        .run(deleteThrough, nowMs, sessionId);
    }
    return deleted.changes;
  }

  /** Runs bounded retention cleanup for one session or all sessions. */
  prune(sessionId?: string, nowMs = this.now()): number {
    const tx = this.db.transaction(() => {
      if (sessionId !== undefined) {
        return this.pruneSessionInTx(sessionId, nowMs);
      }
      const sessions = this.db.prepare("SELECT session_id FROM session_event_meta").all() as Array<{
        session_id: string;
      }>;
      let total = 0;
      for (const row of sessions) {
        total += this.pruneSessionInTx(row.session_id, nowMs);
      }
      return total;
    });
    return tx();
  }

  /** Indexed replay query (`seq > afterSeq`) in ascending `seq` order. */
  replay(
    sessionId = DEFAULT_SESSION_ID,
    afterSeq = 0,
    limit = DEFAULT_REPLAY_LIMIT,
  ): {
    readonly epoch: string;
    readonly lastSeq: number;
    readonly events: readonly DurableSessionEvent[];
    readonly hasMore: boolean;
  } {
    const meta = this.getMeta(sessionId);
    const bounded = clampLimit(limit, DEFAULT_REPLAY_LIMIT);
    const rows = this.db
      .prepare(
        `SELECT seq, type, ts, payload_json
         FROM session_events
         WHERE session_id = ? AND seq > ?
         ORDER BY seq ASC
         LIMIT ?`,
      )
      .all(sessionId, afterSeq, bounded + 1) as EventRow[];

    const hasMore = rows.length > bounded;
    const slice = hasMore ? rows.slice(0, bounded) : rows;
    return {
      epoch: meta.epoch,
      lastSeq: meta.lastSeq,
      events: slice.map((row) => rowToDurableEvent(sessionId, meta.epoch, row)),
      hasMore,
    };
  }

  /** Builds a point-in-time snapshot for cold start or truncated-cursor fallback. */
  snapshot(sessionId = DEFAULT_SESSION_ID, options: { limit?: number } = {}): SessionSnapshot {
    const meta = this.getMeta(sessionId);
    const bounded = clampLimit(options.limit, DEFAULT_SNAPSHOT_LIMIT);

    const minRow = this.db
      .prepare("SELECT MIN(seq) AS min_seq FROM session_events WHERE session_id = ?")
      .get(sessionId) as { min_seq: number | null } | null;

    const rows = this.db
      .prepare(
        `SELECT seq, type, ts, payload_json
         FROM session_events
         WHERE session_id = ?
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(sessionId, bounded) as EventRow[];
    rows.reverse();

    const state = this.getSnapshotState?.(sessionId);
    return {
      sessionId,
      epoch: meta.epoch,
      lastSeq: meta.lastSeq,
      minRetainedSeq: minRow?.min_seq ?? null,
      events: rows.map((row) => rowToDurableEvent(sessionId, meta.epoch, row)),
      pendingApprovals: state?.pendingApprovals ?? [],
      openQuestions: state?.openQuestions ?? [],
      activeRuns: state?.activeRuns ?? [],
      activeSubagents: state?.activeSubagents ?? [],
    };
  }

  /**
   * Resumes a client from `(epoch, lastSeq)` using indexed replay when possible,
   * or falls back to a synthesized `SessionSnapshot` when the cursor is absent,
   * from another epoch, ahead of the log, or older than retention (`truncated`).
   */
  replayOrSnapshot(
    sessionId = DEFAULT_SESSION_ID,
    cursor?: ReplayCursor | null,
    options: { replayLimit?: number; snapshotLimit?: number } = {},
  ): ReplayResult {
    const meta = this.getMeta(sessionId);

    const fallback = (reason: SnapshotFallbackReason): ReplayResult => ({
      kind: "snapshot",
      reason,
      snapshot: this.snapshot(sessionId, { limit: options.snapshotLimit }),
    });

    if (!cursor) {
      return fallback("cold_start");
    }
    if (cursor.epoch !== meta.epoch) {
      return fallback("epoch_mismatch");
    }
    if (
      !Number.isSafeInteger(cursor.lastSeq) ||
      cursor.lastSeq < 0 ||
      cursor.lastSeq > meta.lastSeq
    ) {
      return fallback("cursor_ahead");
    }
    if (cursor.lastSeq < meta.prunedThroughSeq) {
      return fallback("truncated");
    }

    const replayed = this.replay(sessionId, cursor.lastSeq, options.replayLimit);
    return {
      kind: "replay",
      sessionId,
      epoch: replayed.epoch,
      lastSeq: replayed.lastSeq,
      events: replayed.events,
      hasMore: replayed.hasMore,
    };
  }

  /** Pages older durable events strictly before `beforeSeq`, returned in ascending `seq` order. */
  history(
    sessionId = DEFAULT_SESSION_ID,
    options: { beforeSeq?: number; limit?: number } = {},
  ): HistoryPage {
    const meta = this.getMeta(sessionId);
    const bounded = clampLimit(options.limit, DEFAULT_SNAPSHOT_LIMIT);
    const beforeSeq = options.beforeSeq ?? meta.lastSeq + 1;

    const rows = this.db
      .prepare(
        `SELECT seq, type, ts, payload_json
         FROM session_events
         WHERE session_id = ? AND seq < ?
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(sessionId, beforeSeq, bounded + 1) as EventRow[];

    const hasMore = rows.length > bounded;
    const slice = hasMore ? rows.slice(0, bounded) : rows;
    slice.reverse();

    return {
      sessionId,
      epoch: meta.epoch,
      events: slice.map((row) => rowToDurableEvent(sessionId, meta.epoch, row)),
      hasMore,
    };
  }

  /** Permanently deletes all durable events and sequence metadata for a session. */
  deleteSession(sessionId: string): void {
    const tx = this.db.transaction(() => {
      this.db.prepare("DELETE FROM session_events WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM session_message_entries WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM session_message_seqs WHERE session_id = ?").run(sessionId);
      this.db.prepare("DELETE FROM session_event_meta WHERE session_id = ?").run(sessionId);
    });
    tx();
    this.appendsSincePrune.delete(sessionId);
    this.sessionListeners.delete(sessionId);
  }
}
