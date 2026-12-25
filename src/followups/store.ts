import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { TrustProfile } from "../config-primitives.ts";
import {
  InboxEventTagSchema,
  InboxNodeIdSchema,
  normalizeEventTags,
  RelaySignalUrgencyHintSchema,
  redactInboxText,
} from "../inbox/store.ts";

export const FollowupStatusSchema = z.enum(["open", "snoozed", "dismissed", "resolved"]);
export type FollowupStatus = z.infer<typeof FollowupStatusSchema>;

export const FollowupUrgencySchema = z.enum(["low", "normal", "high"]);
export type FollowupUrgency = z.infer<typeof FollowupUrgencySchema>;

export const USER_DONE_RESOLVED_REASON = "marked done by user" as const;

/**
 * Normalizes an `http:` or `https:` URL for cross-source correlation (lowercased protocol/host,
 * stripped default port, fragment, and trailing slash except root `/`).
 */
export function normalizeFollowupUrl(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname || parsed.username !== "" || parsed.password !== "") return null;
  parsed.hash = "";
  if (
    (parsed.protocol === "http:" && parsed.port === "80") ||
    (parsed.protocol === "https:" && parsed.port === "443")
  ) {
    parsed.port = "";
  }
  if (parsed.pathname.length > 1 && parsed.pathname.endsWith("/")) {
    parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  }
  return parsed.href;
}

export interface FollowupCorrelationMatch {
  readonly followupId?: string | null;
  readonly host?: string | null;
  readonly anchorKey?: string | null;
  readonly url?: string | null;
  readonly dismissedIds?: readonly string[];
}

const IDEMPOTENCY_KEY_RE = /^[a-zA-Z0-9._:/-]+$/;

/**
 * Strict wire schema for `kind: "followup_candidate"` pushed by `../watch` edge collectors.
 * Rejects sender-supplied trust/taint claims fail-closed.
 */
export const RelayFollowupCandidateEventInputSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("followup_candidate"),
    node_id: InboxNodeIdSchema,
    idempotency_key: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(IDEMPOTENCY_KEY_RE, "idempotency_key contains unsupported characters"),
    anchor_key: z.string().trim().min(1).max(256),
    source_kind: z.string().trim().min(1).max(64),
    source: z.string().trim().min(1).max(120),
    channel: z.string().trim().min(1).max(200),
    author: z.string().trim().max(120).optional(),
    summary: z.string().trim().min(1).max(300),
    details: z.string().trim().max(4096).optional(),
    url: z.string().trim().max(2048).optional(),
    first_seen_at: z.string().trim().min(1).max(64),
    last_activity_at: z.string().trim().min(1).max(64),
    urgency_hint: RelaySignalUrgencyHintSchema.default("normal"),
    tags: z.array(InboxEventTagSchema).max(32).default([]),
  })
  .strict();

export type RelayFollowupCandidateEventInput = z.infer<
  typeof RelayFollowupCandidateEventInputSchema
>;

export const RelayFollowupResolvedAnchorSchema = z
  .object({
    anchor_key: z.string().trim().min(1).max(256),
    reason: z.string().trim().min(1).max(160),
  })
  .strict();

/**
 * Strict wire schema for `kind: "followup_sync"` pushed by `../watch` edge collectors.
 * Carries deterministic local resolution evidence for zero-LLM auto-closing.
 */
export const RelayFollowupSyncEventInputSchema = z
  .object({
    version: z.literal(1),
    kind: z.literal("followup_sync"),
    node_id: InboxNodeIdSchema,
    idempotency_key: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .regex(IDEMPOTENCY_KEY_RE, "idempotency_key contains unsupported characters"),
    source_kind: z.string().trim().min(1).max(64),
    source: z.string().trim().min(1).max(120),
    active_anchors: z.array(z.string().trim().min(1).max(256)).max(500),
    resolved_anchors: z.array(RelayFollowupResolvedAnchorSchema).max(500).optional(),
    synced_at: z.string().trim().min(1).max(64),
    complete: z.boolean(),
  })
  .strict();

export type RelayFollowupSyncEventInput = z.infer<typeof RelayFollowupSyncEventInputSchema>;

export interface FollowupRecord {
  readonly id: string;
  readonly host: string;
  readonly anchorKey: string;
  readonly sourceKind: string;
  readonly source: string;
  readonly channel: string;
  readonly author: string | null;
  readonly summary: string;
  readonly details: string | null;
  readonly url: string | null;
  readonly urgency: FollowupUrgency;
  readonly status: FollowupStatus;
  readonly tags: readonly string[];
  readonly triageReason: string | null;
  readonly firstSeenAt: number;
  readonly lastActivityAt: number;
  readonly snoozedUntil: number | null;
  readonly lastNotifiedAt: number | null;
  readonly notifyCount: number;
  readonly resolvedAt: number | null;
  readonly resolvedReason: string | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

interface FollowupRow {
  id: string;
  host: string;
  anchor_key: string;
  source_kind: string;
  source: string;
  channel: string;
  author: string | null;
  summary: string;
  details: string | null;
  url: string | null;
  urgency: string;
  status: string;
  tags_json: string | null;
  triage_reason: string | null;
  first_seen_at: number;
  last_activity_at: number;
  snoozed_until: number | null;
  last_notified_at: number | null;
  notify_count: number;
  resolved_at: number | null;
  resolved_reason: string | null;
  created_at: number;
  updated_at: number;
}

export function normalizeUrgencyHint(hint: string | undefined): FollowupUrgency {
  if (hint === "high" || hint === "emergency") return "high";
  if (hint === "low" || hint === "none") return "low";
  return "normal";
}

function parseIsoMs(raw: string, fallback: number): number {
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function rowToRecord(row: FollowupRow): FollowupRecord {
  let tags: string[] = [];
  if (row.tags_json) {
    try {
      const parsed = JSON.parse(row.tags_json);
      if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === "string");
    } catch {
      tags = [];
    }
  }
  const urgency: FollowupUrgency =
    row.urgency === "high" || row.urgency === "low" ? row.urgency : "normal";
  const status: FollowupStatus =
    row.status === "snoozed" || row.status === "dismissed" || row.status === "resolved"
      ? row.status
      : "open";
  return {
    id: row.id,
    host: row.host,
    anchorKey: row.anchor_key,
    sourceKind: row.source_kind,
    source: row.source,
    channel: row.channel,
    author: row.author,
    summary: row.summary,
    details: row.details,
    url: row.url,
    urgency,
    status,
    tags,
    triageReason: row.triage_reason,
    firstSeenAt: row.first_seen_at,
    lastActivityAt: row.last_activity_at,
    snoozedUntil: row.snoozed_until,
    lastNotifiedAt: row.last_notified_at,
    notifyCount: row.notify_count,
    resolvedAt: row.resolved_at,
    resolvedReason: row.resolved_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export type CandidateInspection =
  | { readonly action: "skip"; readonly reason: string; readonly existing: FollowupRecord }
  | { readonly action: "evaluate"; readonly existing: FollowupRecord | null };

export interface SyncApplyResult {
  readonly resolvedCount: number;
  readonly resolvedIds: readonly string[];
}

const URGENCY_SQL_ORDER = "CASE urgency WHEN 'high' THEN 3 WHEN 'normal' THEN 2 ELSE 1 END DESC";

/**
 * Durable SQLite follow-up ledger owned by `agent` (stored in `app.sqlite`).
 * Tracks open, snoozed, dismissed, and resolved follow-ups across all connected Watch relays
 * and manual conversational items.
 */
export class FollowupStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS followups (
        id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        anchor_key TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        source TEXT NOT NULL,
        channel TEXT NOT NULL,
        author TEXT,
        summary TEXT NOT NULL,
        details TEXT,
        url TEXT,
        urgency TEXT NOT NULL DEFAULT 'normal',
        status TEXT NOT NULL DEFAULT 'open',
        tags_json TEXT,
        triage_reason TEXT,
        first_seen_at INTEGER NOT NULL,
        last_activity_at INTEGER NOT NULL,
        snoozed_until INTEGER,
        last_notified_at INTEGER,
        notify_count INTEGER NOT NULL DEFAULT 0,
        resolved_at INTEGER,
        resolved_reason TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE(host, anchor_key)
      );
      CREATE INDEX IF NOT EXISTS idx_followups_status_activity
        ON followups (status, last_activity_at ASC);
      CREATE INDEX IF NOT EXISTS idx_followups_host_source
        ON followups (host, source_kind, source, status);
      CREATE TABLE IF NOT EXISTS followup_sync_keys (
        idempotency_key TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);
  }

  /** Returns true when `idempotencyKey` is new and records it; false on replay. */
  recordIdempotencyKey(host: string, idempotencyKey: string, now = Date.now()): boolean {
    const res = this.db
      .prepare(
        "INSERT OR IGNORE INTO followup_sync_keys (idempotency_key, host, created_at) VALUES (?, ?, ?)",
      )
      .run(idempotencyKey, host, now);
    return res.changes > 0;
  }

  getByAnchor(host: string, anchorKey: string): FollowupRecord | null {
    const row = this.db
      .prepare("SELECT * FROM followups WHERE host = ? AND anchor_key = ?")
      .get(host, anchorKey) as FollowupRow | null;
    return row ? rowToRecord(row) : null;
  }

  /** Resolves a follow-up by exact ID or unique ID prefix. */
  get(idOrPrefix: string): FollowupRecord | null {
    const trimmed = idOrPrefix.trim();
    if (!trimmed) return null;
    const exact = this.db
      .prepare("SELECT * FROM followups WHERE id = ?")
      .get(trimmed) as FollowupRow | null;
    if (exact) return rowToRecord(exact);
    const matches = this.db
      .prepare("SELECT * FROM followups WHERE id LIKE ? LIMIT 2")
      .all(`${trimmed}%`) as FollowupRow[];
    const firstMatch = matches[0];
    if (matches.length === 1 && firstMatch) return rowToRecord(firstMatch);
    return null;
  }

  /**
   * Deterministically decides whether an inbound `followup_candidate` needs LLM evaluation
   * or should be skipped (already open/dismissed for the same activity, or actively snoozed).
   */
  inspectCandidate(
    host: string,
    candidate: RelayFollowupCandidateEventInput,
    now = Date.now(),
  ): CandidateInspection {
    const existing = this.getByAnchor(host, candidate.anchor_key);
    if (!existing) {
      return { action: "evaluate", existing: null };
    }

    const incomingActivityMs = parseIsoMs(candidate.last_activity_at, now);
    const hasNewerActivity = incomingActivityMs > existing.lastActivityAt;

    if (existing.status === "dismissed" && !hasNewerActivity) {
      return { action: "skip", reason: "already_dismissed", existing };
    }

    if (
      existing.status === "snoozed" &&
      existing.snoozedUntil !== null &&
      existing.snoozedUntil > now
    ) {
      if (hasNewerActivity) {
        this.db
          .prepare("UPDATE followups SET last_activity_at = ?, updated_at = ? WHERE id = ?")
          .run(incomingActivityMs, now, existing.id);
      }
      return { action: "skip", reason: "snoozed", existing };
    }

    if (existing.status === "open" && !hasNewerActivity) {
      return { action: "skip", reason: "already_open", existing };
    }

    if (existing.status === "resolved" && !hasNewerActivity) {
      return { action: "skip", reason: "already_resolved", existing };
    }

    return { action: "evaluate", existing };
  }

  /**
   * Persists the outcome of evaluating a `followup_candidate`.
   * On `restricted` hosts, raw `details` are never retained.
   */
  recordCandidateDecision(opts: {
    host: string;
    candidate: RelayFollowupCandidateEventInput;
    decision: {
      readonly status: "open" | "dismissed";
      readonly urgency: FollowupUrgency;
      readonly summary: string;
      readonly triageReason: string;
      readonly resolvedReason?: string;
    };
    trustProfile?: TrustProfile;
    now?: number;
  }): FollowupRecord {
    const now = opts.now ?? Date.now();
    const { host, candidate, decision } = opts;
    const isRestricted = opts.trustProfile === "restricted";
    const firstSeenAt = parseIsoMs(candidate.first_seen_at, now);
    const lastActivityAt = parseIsoMs(candidate.last_activity_at, now);
    const safeSummary = redactInboxText(decision.summary).trim().slice(0, 300);
    const safeDetails =
      !isRestricted && candidate.details
        ? redactInboxText(candidate.details).trim().slice(0, 4096)
        : null;
    const safeAuthor = candidate.author
      ? redactInboxText(candidate.author).trim().slice(0, 120)
      : null;
    const safeChannel = redactInboxText(candidate.channel).trim().slice(0, 200);
    const safeReason = redactInboxText(decision.triageReason).trim().slice(0, 240);
    const resolvedAt = decision.status === "dismissed" ? now : null;
    const resolvedReason =
      decision.status === "dismissed"
        ? redactInboxText(decision.resolvedReason ?? decision.triageReason)
            .trim()
            .slice(0, 200)
        : null;
    const tagsJson = JSON.stringify(normalizeEventTags(candidate.tags));

    const existing = this.getByAnchor(host, candidate.anchor_key);
    if (existing) {
      const resetNotify = existing.status !== "open" && decision.status === "open";
      this.db
        .prepare(
          `UPDATE followups
           SET source_kind = ?, source = ?, channel = ?, author = ?, summary = ?, details = ?,
               url = ?, urgency = ?, status = ?, tags_json = ?, triage_reason = ?,
               first_seen_at = MIN(first_seen_at, ?), last_activity_at = ?,
               snoozed_until = NULL,
               notify_count = CASE WHEN ? THEN 0 ELSE notify_count END,
               last_notified_at = CASE WHEN ? THEN NULL ELSE last_notified_at END,
               resolved_at = ?, resolved_reason = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          candidate.source_kind,
          candidate.source,
          safeChannel,
          safeAuthor,
          safeSummary,
          safeDetails,
          candidate.url ?? null,
          decision.urgency,
          decision.status,
          tagsJson,
          safeReason,
          firstSeenAt,
          lastActivityAt,
          resetNotify ? 1 : 0,
          resetNotify ? 1 : 0,
          resolvedAt,
          resolvedReason,
          now,
          existing.id,
        );
      const updated = this.get(existing.id);
      if (!updated) throw new Error(`Failed to reload follow-up ${existing.id}`);
      return updated;
    }

    const id = `fup_${randomBytes(4).toString("hex")}`;
    this.db
      .prepare(
        `INSERT INTO followups (
           id, host, anchor_key, source_kind, source, channel, author, summary, details, url,
           urgency, status, tags_json, triage_reason, first_seen_at, last_activity_at,
           snoozed_until, last_notified_at, notify_count, resolved_at, resolved_reason,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, 0, ?, ?, ?, ?)`,
      )
      .run(
        id,
        host,
        candidate.anchor_key,
        candidate.source_kind,
        candidate.source,
        safeChannel,
        safeAuthor,
        safeSummary,
        safeDetails,
        candidate.url ?? null,
        decision.urgency,
        decision.status,
        tagsJson,
        safeReason,
        firstSeenAt,
        lastActivityAt,
        resolvedAt,
        resolvedReason,
        now,
        now,
      );
    const created = this.get(id);
    if (!created) throw new Error(`Failed to reload follow-up ${id}`);
    return created;
  }

  /**
   * Applies deterministic local resolution evidence from a Watch relay sweep.
   * Explicitly closes `resolved_anchors`, and when `complete: true`, closes any remaining
   * `open`/`snoozed` follow-up for `(host, source_kind, source)` absent from `active_anchors`.
   */
  applySync(host: string, sync: RelayFollowupSyncEventInput, now = Date.now()): SyncApplyResult {
    const resolvedIds: string[] = [];
    const activeSet = new Set(sync.active_anchors);
    const explicitReason = new Map<string, string>();
    for (const r of sync.resolved_anchors ?? []) {
      explicitReason.set(r.anchor_key, redactInboxText(r.reason).trim().slice(0, 160));
    }

    const openRows = this.db
      .prepare(
        `SELECT * FROM followups
         WHERE host = ? AND source_kind = ? AND source = ? AND status IN ('open', 'snoozed')`,
      )
      .all(host, sync.source_kind, sync.source) as FollowupRow[];

    const updateStmt = this.db.prepare(
      `UPDATE followups
       SET status = 'resolved', snoozed_until = NULL, resolved_at = ?, resolved_reason = ?, updated_at = ?
       WHERE id = ?`,
    );

    const tx = this.db.transaction(() => {
      for (const row of openRows) {
        const explicit = explicitReason.get(row.anchor_key);
        if (explicit !== undefined) {
          updateStmt.run(now, explicit, now, row.id);
          resolvedIds.push(row.id);
          continue;
        }
        if (sync.complete && !activeSet.has(row.anchor_key)) {
          updateStmt.run(now, "handled at source", now, row.id);
          resolvedIds.push(row.id);
        }
      }
    });
    tx();

    return { resolvedCount: resolvedIds.length, resolvedIds };
  }

  /** Creates a manual/conversational follow-up tracked directly by the assistant. */
  createManual(opts: {
    summary: string;
    details?: string;
    sourceKind?: string;
    channel?: string;
    author?: string;
    urgency?: FollowupUrgency;
    snoozeUntilMs?: number | null;
    now?: number;
  }): FollowupRecord {
    const now = opts.now ?? Date.now();
    const id = `fup_${randomBytes(4).toString("hex")}`;
    const anchorKey = `manual:${id}`;
    const status: FollowupStatus =
      opts.snoozeUntilMs !== undefined && opts.snoozeUntilMs !== null && opts.snoozeUntilMs > now
        ? "snoozed"
        : "open";
    this.db
      .prepare(
        `INSERT INTO followups (
           id, host, anchor_key, source_kind, source, channel, author, summary, details, url,
           urgency, status, tags_json, triage_reason, first_seen_at, last_activity_at,
           snoozed_until, last_notified_at, notify_count, resolved_at, resolved_reason,
           created_at, updated_at
         ) VALUES (?, 'local', ?, ?, 'manual', ?, ?, ?, ?, NULL, ?, ?, '["manual"]', 'tracked manually', ?, ?, ?, NULL, 0, NULL, NULL, ?, ?)`,
      )
      .run(
        id,
        anchorKey,
        (opts.sourceKind?.trim() || "manual").slice(0, 64),
        redactInboxText(opts.channel?.trim() || "assistant").slice(0, 200),
        opts.author ? redactInboxText(opts.author.trim()).slice(0, 120) : null,
        redactInboxText(opts.summary.trim()).slice(0, 300),
        opts.details ? redactInboxText(opts.details.trim()).slice(0, 4096) : null,
        opts.urgency ?? "normal",
        status,
        now,
        now,
        status === "snoozed" ? (opts.snoozeUntilMs ?? null) : null,
        now,
        now,
      );
    const created = this.get(id);
    if (!created) throw new Error(`Failed to reload follow-up ${id}`);
    return created;
  }

  list(opts?: {
    status?: FollowupStatus | "all";
    sourceKind?: string;
    host?: string;
    limit?: number;
  }): FollowupRecord[] {
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (opts?.status && opts.status !== "all") {
      where.push("status = ?");
      params.push(opts.status);
    } else if (!opts?.status) {
      where.push("status IN ('open', 'snoozed')");
    }
    if (opts?.sourceKind) {
      where.push("source_kind = ?");
      params.push(opts.sourceKind);
    }
    if (opts?.host) {
      where.push("host = ?");
      params.push(opts.host);
    }
    const limit = Math.min(Math.max(opts?.limit ?? 30, 1), 100);
    const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
    const rows = this.db
      .prepare(
        `SELECT * FROM followups ${clause} ORDER BY ${URGENCY_SQL_ORDER}, last_activity_at ASC LIMIT ?`,
      )
      .all(...params, limit) as FollowupRow[];
    return rows.map(rowToRecord);
  }

  snooze(idOrPrefix: string, untilMs: number, now = Date.now()): FollowupRecord | null {
    const existing = this.get(idOrPrefix);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE followups
         SET status = 'snoozed', snoozed_until = ?, last_notified_at = NULL, notify_count = 0,
             resolved_at = NULL, resolved_reason = NULL, updated_at = ?
         WHERE id = ?`,
      )
      .run(untilMs, now, existing.id);
    return this.get(existing.id);
  }

  dismiss(idOrPrefix: string, reason?: string, now = Date.now()): FollowupRecord | null {
    const existing = this.get(idOrPrefix);
    if (!existing) return null;
    const safeReason = redactInboxText(reason?.trim() || "dismissed by user").slice(0, 200);
    this.db
      .prepare(
        `UPDATE followups
         SET status = 'dismissed', snoozed_until = NULL, resolved_at = ?, resolved_reason = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, safeReason, now, existing.id);
    return this.get(existing.id);
  }

  private findOpenOrSnoozedCorrelatedIds(match: FollowupCorrelationMatch): Set<string> {
    const matchedIds = new Set<string>();
    const followupId = match.followupId?.trim();
    if (followupId) {
      const row = this.db
        .prepare("SELECT id FROM followups WHERE id = ? AND status IN ('open', 'snoozed') LIMIT 1")
        .get(followupId) as { id: string } | null;
      if (row) matchedIds.add(row.id);
    }

    const anchorKey = match.anchorKey?.trim();
    const host = match.host?.trim();
    if (anchorKey) {
      const rows = (
        host
          ? this.db
              .prepare(
                "SELECT id FROM followups WHERE host = ? AND anchor_key = ? AND status IN ('open', 'snoozed')",
              )
              .all(host, anchorKey)
          : this.db
              .prepare(
                "SELECT id FROM followups WHERE anchor_key = ? AND status IN ('open', 'snoozed')",
              )
              .all(anchorKey)
      ) as Array<{ id: string }>;
      for (const row of rows) matchedIds.add(row.id);
    }

    const normUrl = normalizeFollowupUrl(match.url);
    if (normUrl) {
      const urlRows = this.db
        .prepare(
          "SELECT id, url FROM followups WHERE url IS NOT NULL AND status IN ('open', 'snoozed')",
        )
        .all() as Array<{ id: string; url: string | null }>;
      for (const row of urlRows) {
        if (normalizeFollowupUrl(row.url) === normUrl) {
          matchedIds.add(row.id);
        }
      }
    }
    return matchedIds;
  }

  /**
   * Dismisses matching `open` or `snoozed` follow-ups correlated to a proactive card
   * (by `followupId`, `(host, anchorKey)` / `anchorKey`, or normalized `url`) with
   * `resolved_reason = "marked done by user"`. Zero LLM calls.
   */
  dismissByCorrelation(match: FollowupCorrelationMatch, now = Date.now()): FollowupRecord[] {
    const matchedIds = this.findOpenOrSnoozedCorrelatedIds(match);
    if (matchedIds.size === 0) return [];
    const updateStmt = this.db.prepare(
      `UPDATE followups
       SET status = 'dismissed', snoozed_until = NULL, resolved_at = ?, resolved_reason = ?, updated_at = ?
       WHERE id = ? AND status IN ('open', 'snoozed')`,
    );
    const updated: FollowupRecord[] = [];
    const tx = this.db.transaction(() => {
      for (const id of matchedIds) {
        const res = updateStmt.run(now, USER_DONE_RESOLVED_REASON, now, id);
        if (res.changes > 0) {
          const rec = this.get(id);
          if (rec) updated.push(rec);
        }
      }
    });
    tx();
    return updated;
  }

  /**
   * Snoozes matching `open` or `snoozed` follow-ups correlated to a proactive card until
   * `untilMs`, clearing `last_notified_at`/`notify_count` so they reliably resurface once due.
   * Zero LLM calls.
   */
  snoozeByCorrelation(
    match: FollowupCorrelationMatch,
    untilMs: number,
    now = Date.now(),
  ): FollowupRecord[] {
    const matchedIds = this.findOpenOrSnoozedCorrelatedIds(match);
    if (matchedIds.size === 0) return [];
    const updateStmt = this.db.prepare(
      `UPDATE followups
       SET status = 'snoozed', snoozed_until = ?, last_notified_at = NULL, notify_count = 0,
           resolved_at = NULL, resolved_reason = NULL, updated_at = ?
       WHERE id = ? AND status IN ('open', 'snoozed')`,
    );
    const updated: FollowupRecord[] = [];
    const tx = this.db.transaction(() => {
      for (const id of matchedIds) {
        const res = updateStmt.run(untilMs, now, id);
        if (res.changes > 0) {
          const rec = this.get(id);
          if (rec) updated.push(rec);
        }
      }
    });
    tx();
    return updated;
  }

  /**
   * Re-opens follow-ups ONLY if they were dismissed by the user Done action
   * (`status = 'dismissed' AND resolved_reason = 'marked done by user'`) or snoozed
   * (`status = 'snoozed'`), never overriding deterministic `followup_sync` resolutions.
   */
  reopenByCorrelation(match: FollowupCorrelationMatch, now = Date.now()): FollowupRecord[] {
    const candidateIds = new Set<string>();
    if (match.dismissedIds && match.dismissedIds.length > 0) {
      for (const id of match.dismissedIds) {
        const trimmed = id.trim();
        if (trimmed) candidateIds.add(trimmed);
      }
    } else {
      const followupId = match.followupId?.trim();
      if (followupId) {
        candidateIds.add(followupId);
      }
      const anchorKey = match.anchorKey?.trim();
      const host = match.host?.trim();
      if (anchorKey) {
        const rows = (
          host
            ? this.db
                .prepare(
                  `SELECT id FROM followups
                   WHERE host = ? AND anchor_key = ?
                     AND ((status = 'dismissed' AND resolved_reason = ?) OR status = 'snoozed')`,
                )
                .all(host, anchorKey, USER_DONE_RESOLVED_REASON)
            : this.db
                .prepare(
                  `SELECT id FROM followups
                   WHERE anchor_key = ?
                     AND ((status = 'dismissed' AND resolved_reason = ?) OR status = 'snoozed')`,
                )
                .all(anchorKey, USER_DONE_RESOLVED_REASON)
        ) as Array<{ id: string }>;
        for (const row of rows) candidateIds.add(row.id);
      }
      const normUrl = normalizeFollowupUrl(match.url);
      if (normUrl) {
        const urlRows = this.db
          .prepare(
            `SELECT id, url FROM followups
             WHERE url IS NOT NULL
               AND ((status = 'dismissed' AND resolved_reason = ?) OR status = 'snoozed')`,
          )
          .all(USER_DONE_RESOLVED_REASON) as Array<{ id: string; url: string | null }>;
        for (const row of urlRows) {
          if (normalizeFollowupUrl(row.url) === normUrl) {
            candidateIds.add(row.id);
          }
        }
      }
    }

    if (candidateIds.size === 0) return [];
    const reopenStmt = this.db.prepare(
      `UPDATE followups
       SET status = 'open', snoozed_until = NULL, resolved_at = NULL, resolved_reason = NULL, updated_at = ?
       WHERE id = ? AND ((status = 'dismissed' AND resolved_reason = ?) OR status = 'snoozed')`,
    );
    const reopened: FollowupRecord[] = [];
    const tx = this.db.transaction(() => {
      for (const id of candidateIds) {
        const res = reopenStmt.run(now, id, USER_DONE_RESOLVED_REASON);
        if (res.changes > 0) {
          const rec = this.get(id);
          if (rec) reopened.push(rec);
        }
      }
    });
    tx();
    return reopened;
  }

  resolve(idOrPrefix: string, reason?: string, now = Date.now()): FollowupRecord | null {
    const existing = this.get(idOrPrefix);
    if (!existing) return null;
    const safeReason = redactInboxText(reason?.trim() || "resolved by user").slice(0, 200);
    this.db
      .prepare(
        `UPDATE followups
         SET status = 'resolved', snoozed_until = NULL, resolved_at = ?, resolved_reason = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(now, safeReason, now, existing.id);
    return this.get(existing.id);
  }

  /**
   * Promotes expired snoozes back to `open` and returns open items due for digest notification.
   */
  listDueForDigest(opts: {
    now?: number;
    minRenotifyMs: number;
    maxNotificationsPerItem: number;
    maxItems: number;
  }): FollowupRecord[] {
    const now = opts.now ?? Date.now();
    this.db
      .prepare(
        `UPDATE followups
         SET status = 'open', snoozed_until = NULL, updated_at = ?
         WHERE status = 'snoozed' AND snoozed_until IS NOT NULL AND snoozed_until <= ?`,
      )
      .run(now, now);

    const minCutoff = now - Math.max(0, opts.minRenotifyMs);
    const rows = this.db
      .prepare(
        `SELECT * FROM followups
         WHERE status = 'open'
           AND notify_count < ?
           AND (last_notified_at IS NULL OR last_notified_at <= ?)
         ORDER BY ${URGENCY_SQL_ORDER}, last_activity_at ASC
         LIMIT ?`,
      )
      .all(opts.maxNotificationsPerItem, minCutoff, Math.max(1, opts.maxItems)) as FollowupRow[];
    return rows.map(rowToRecord);
  }

  markNotified(ids: readonly string[], now = Date.now()): void {
    if (ids.length === 0) return;
    const stmt = this.db.prepare(
      `UPDATE followups
       SET last_notified_at = ?, notify_count = notify_count + 1, updated_at = ?
       WHERE id = ?`,
    );
    const tx = this.db.transaction(() => {
      for (const id of ids) stmt.run(now, now, id);
    });
    tx();
  }

  prune(opts: {
    retentionDays: number;
    restrictedRetentionDays: number;
    restrictedHosts?: ReadonlySet<string>;
    now?: number;
  }): number {
    const now = opts.now ?? Date.now();
    const dayMs = 24 * 3_600_000;
    const standardCutoff = now - Math.max(1, opts.retentionDays) * dayMs;
    const restrictedCutoff = now - Math.max(1, opts.restrictedRetentionDays) * dayMs;

    let deleted = 0;
    const resClosed = this.db
      .prepare("DELETE FROM followups WHERE status IN ('resolved', 'dismissed') AND updated_at < ?")
      .run(standardCutoff);
    deleted += resClosed.changes;

    if (opts.restrictedHosts && opts.restrictedHosts.size > 0) {
      const hosts = [...opts.restrictedHosts];
      const placeholders = hosts.map(() => "?").join(",");
      const resRestricted = this.db
        .prepare(`DELETE FROM followups WHERE host IN (${placeholders}) AND updated_at < ?`)
        .run(...hosts, restrictedCutoff);
      deleted += resRestricted.changes;
    }

    this.db.prepare("DELETE FROM followup_sync_keys WHERE created_at < ?").run(standardCutoff);
    return deleted;
  }
}
