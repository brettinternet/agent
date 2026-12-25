import type { Database } from "bun:sqlite";
import { extractInboxCorrelation } from "./store.ts";

export type MessageResolutionStateValue = "done" | "snoozed";

export interface ProactiveResolutionRecord {
  readonly messageId: string;
  readonly sessionId: string;
  readonly state: MessageResolutionStateValue | null;
  readonly snoozeUntil: string | null;
  readonly origin: string | null;
  readonly source: string | null;
  readonly inboxClient: string | null;
  readonly inboxEventId: string | null;
  readonly followupId: string | null;
  readonly anchorKey: string | null;
  readonly url: string | null;
  readonly dismissedFollowupIds: readonly string[];
  readonly updatedBy: string | null;
  readonly updatedAt: number;
}

export interface RecordAlertCorrelationInput {
  readonly messageId: string;
  readonly sessionId: string;
  readonly origin?: string | null;
  readonly source?: string | null;
  readonly inboxClient?: string | null;
  readonly inboxEventId?: string | null;
  readonly followupId?: string | null;
  readonly anchorKey?: string | null;
  readonly url?: string | null;
}

export interface SetResolutionInput {
  readonly messageId: string;
  readonly sessionId: string;
  readonly state: MessageResolutionStateValue | null;
  readonly snoozeUntil?: string | null;
  readonly origin?: string | null;
  readonly source?: string | null;
  readonly inboxClient?: string | null;
  readonly inboxEventId?: string | null;
  readonly followupId?: string | null;
  readonly anchorKey?: string | null;
  readonly url?: string | null;
  readonly dismissedFollowupIds?: readonly string[];
  readonly updatedBy?: string | null;
}

interface RawResolutionRow {
  message_id: string;
  session_id: string;
  state: string | null;
  snooze_until: string | null;
  origin: string | null;
  source: string | null;
  inbox_client: string | null;
  inbox_event_id: string | null;
  followup_id: string | null;
  anchor_key: string | null;
  url: string | null;
  dismissed_followup_ids_json: string | null;
  updated_by: string | null;
  updated_at: number;
}

function parseStringArray(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
    }
  } catch {
    // Ignore malformed JSON.
  }
  return [];
}

function mapRow(row: RawResolutionRow): ProactiveResolutionRecord {
  const state: MessageResolutionStateValue | null =
    row.state === "done" || row.state === "snoozed" ? row.state : null;
  return {
    messageId: row.message_id,
    sessionId: row.session_id,
    state,
    snoozeUntil: state === "snoozed" ? row.snooze_until : null,
    origin: row.origin,
    source: row.source,
    inboxClient: row.inbox_client,
    inboxEventId: row.inbox_event_id,
    followupId: row.followup_id,
    anchorKey: row.anchor_key,
    url: row.url,
    dismissedFollowupIds: parseStringArray(row.dismissed_followup_ids_json),
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  };
}

function cleanStr(value: string | null | undefined, maxLen = 512): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen);
}

/**
 * Durable proactive message resolution and alert-correlation store in `app.sqlite`.
 *
 * Correlation metadata (`inbox_client`, `inbox_event_id`, `followup_id`, `anchor_key`, `url`)
 * is persisted at alert-emission time so daemon restarts never lose the link between a card
 * message and its originating inbox event or follow-up.
 */
export class ProactiveResolutionStore {
  private readonly db: Database;
  private readonly now: () => number;

  constructor(db: Database, options: { now?: () => number } = {}) {
    this.db = db;
    this.now = options.now ?? (() => Date.now());
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS proactive_message_resolutions (
        message_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        state TEXT,
        snooze_until TEXT,
        origin TEXT,
        source TEXT,
        inbox_client TEXT,
        inbox_event_id TEXT,
        followup_id TEXT,
        anchor_key TEXT,
        url TEXT,
        dismissed_followup_ids_json TEXT,
        updated_by TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_proactive_resolutions_session_state
        ON proactive_message_resolutions(session_id, state, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_proactive_resolutions_followup
        ON proactive_message_resolutions(followup_id)
        WHERE followup_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_proactive_resolutions_inbox_event
        ON proactive_message_resolutions(inbox_event_id)
        WHERE inbox_event_id IS NOT NULL;
    `);
    const cols = this.db
      .query<{ name: string }, []>("PRAGMA table_info(proactive_message_resolutions)")
      .all();
    if (!cols.some((c) => c.name === "snooze_until")) {
      this.db.exec("ALTER TABLE proactive_message_resolutions ADD COLUMN snooze_until TEXT");
    }
  }

  get(messageId: string): ProactiveResolutionRecord | null {
    const row = this.db
      .query<RawResolutionRow, [string]>(
        "SELECT * FROM proactive_message_resolutions WHERE message_id = ? LIMIT 1",
      )
      .get(messageId);
    return row ? mapRow(row) : null;
  }

  /**
   * Persists correlation metadata at alert-emission time without overwriting an existing resolution state.
   */
  recordCorrelation(input: RecordAlertCorrelationInput): ProactiveResolutionRecord {
    const ts = this.now();
    const existing = this.get(input.messageId);
    const derived = extractInboxCorrelation(input.messageId, input.source);
    const origin = cleanStr(input.origin, 32) ?? existing?.origin ?? "proactive";
    const source = cleanStr(input.source, 160) ?? existing?.source ?? null;
    const inboxClient =
      cleanStr(input.inboxClient, 64) ?? existing?.inboxClient ?? derived?.inboxClient ?? null;
    const inboxEventId =
      cleanStr(input.inboxEventId, 128) ?? existing?.inboxEventId ?? derived?.inboxEventId ?? null;
    const followupId = cleanStr(input.followupId, 128) ?? existing?.followupId ?? null;
    const anchorKey = cleanStr(input.anchorKey, 256) ?? existing?.anchorKey ?? null;
    const url = cleanStr(input.url, 2048) ?? existing?.url ?? null;

    this.db
      .query(
        `INSERT INTO proactive_message_resolutions (
          message_id, session_id, state, snooze_until, origin, source,
          inbox_client, inbox_event_id, followup_id, anchor_key, url,
          dismissed_followup_ids_json, updated_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET
          origin = COALESCE(excluded.origin, proactive_message_resolutions.origin),
          source = COALESCE(excluded.source, proactive_message_resolutions.source),
          inbox_client = COALESCE(excluded.inbox_client, proactive_message_resolutions.inbox_client),
          inbox_event_id = COALESCE(excluded.inbox_event_id, proactive_message_resolutions.inbox_event_id),
          followup_id = COALESCE(excluded.followup_id, proactive_message_resolutions.followup_id),
          anchor_key = COALESCE(excluded.anchor_key, proactive_message_resolutions.anchor_key),
          url = COALESCE(excluded.url, proactive_message_resolutions.url)`,
      )
      .run(
        input.messageId,
        input.sessionId,
        existing?.state ?? null,
        existing?.snoozeUntil ?? null,
        origin,
        source,
        inboxClient,
        inboxEventId,
        followupId,
        anchorKey,
        url,
        existing?.dismissedFollowupIds.length
          ? JSON.stringify(existing.dismissedFollowupIds)
          : null,
        existing?.updatedBy ?? null,
        existing?.updatedAt ?? ts,
      );

    return (
      this.get(input.messageId) ?? {
        messageId: input.messageId,
        sessionId: input.sessionId,
        state: existing?.state ?? null,
        snoozeUntil: existing?.snoozeUntil ?? null,
        origin,
        source,
        inboxClient,
        inboxEventId,
        followupId,
        anchorKey,
        url,
        dismissedFollowupIds: existing?.dismissedFollowupIds ?? [],
        updatedBy: existing?.updatedBy ?? null,
        updatedAt: existing?.updatedAt ?? ts,
      }
    );
  }

  /**
   * Sets or clears (`state: null`) the resolution state for a message while preserving correlation metadata.
   */
  setResolution(input: SetResolutionInput): ProactiveResolutionRecord {
    const ts = this.now();
    const existing = this.get(input.messageId);
    const derived = extractInboxCorrelation(input.messageId, input.source ?? existing?.source);
    const origin = cleanStr(input.origin, 32) ?? existing?.origin ?? null;
    const source = cleanStr(input.source, 160) ?? existing?.source ?? null;
    const inboxClient =
      cleanStr(input.inboxClient, 64) ?? existing?.inboxClient ?? derived?.inboxClient ?? null;
    const inboxEventId =
      cleanStr(input.inboxEventId, 128) ?? existing?.inboxEventId ?? derived?.inboxEventId ?? null;
    const followupId = cleanStr(input.followupId, 128) ?? existing?.followupId ?? null;
    const anchorKey = cleanStr(input.anchorKey, 256) ?? existing?.anchorKey ?? null;
    const url = cleanStr(input.url, 2048) ?? existing?.url ?? null;
    const dismissedIds =
      input.dismissedFollowupIds !== undefined
        ? [...new Set(input.dismissedFollowupIds.filter((id) => id.trim().length > 0))]
        : input.state === null
          ? []
          : [...(existing?.dismissedFollowupIds ?? [])];
    const snoozeUntil =
      input.state === "snoozed" ? cleanStr(input.snoozeUntil ?? existing?.snoozeUntil, 64) : null;
    const dismissedJson = dismissedIds.length > 0 ? JSON.stringify(dismissedIds) : null;
    const updatedBy = cleanStr(input.updatedBy, 128);

    this.db
      .query(
        `INSERT INTO proactive_message_resolutions (
          message_id, session_id, state, snooze_until, origin, source,
          inbox_client, inbox_event_id, followup_id, anchor_key, url,
          dismissed_followup_ids_json, updated_by, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET
          session_id = excluded.session_id,
          state = excluded.state,
          snooze_until = excluded.snooze_until,
          origin = COALESCE(excluded.origin, proactive_message_resolutions.origin),
          source = COALESCE(excluded.source, proactive_message_resolutions.source),
          inbox_client = COALESCE(excluded.inbox_client, proactive_message_resolutions.inbox_client),
          inbox_event_id = COALESCE(excluded.inbox_event_id, proactive_message_resolutions.inbox_event_id),
          followup_id = COALESCE(excluded.followup_id, proactive_message_resolutions.followup_id),
          anchor_key = COALESCE(excluded.anchor_key, proactive_message_resolutions.anchor_key),
          url = COALESCE(excluded.url, proactive_message_resolutions.url),
          dismissed_followup_ids_json = excluded.dismissed_followup_ids_json,
          updated_by = excluded.updated_by,
          updated_at = excluded.updated_at`,
      )
      .run(
        input.messageId,
        input.sessionId,
        input.state,
        snoozeUntil,
        origin,
        source,
        inboxClient,
        inboxEventId,
        followupId,
        anchorKey,
        url,
        dismissedJson,
        updatedBy,
        ts,
      );

    return {
      messageId: input.messageId,
      sessionId: input.sessionId,
      state: input.state,
      snoozeUntil,
      origin,
      source,
      inboxClient,
      inboxEventId,
      followupId,
      anchorKey,
      url,
      dismissedFollowupIds: dismissedIds,
      updatedBy,
      updatedAt: ts,
    };
  }
}
