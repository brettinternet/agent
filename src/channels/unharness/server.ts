import type { Database } from "bun:sqlite";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { UserInput } from "@earendil-works/pi-durable";
import type { LiveVoiceProvider } from "@unharness/live-voice";
import {
  type ApprovalRequest,
  type ApprovalResolutionItem,
  type ApprovalResolutionResult,
  type ArchiveSessionResponse,
  attachmentMimeToArtifactKind,
  type BusyMode,
  CARD_MAX_SNOOZE_SECONDS,
  type CommandInfo,
  CreateSessionRequestSchema,
  type CreateSessionResponse,
  DevicePresenceRequestSchema,
  type DevicePresenceResponse,
  type ErrorCode,
  type HistoryQuery,
  type InfoResponse,
  MessageFeedbackRequestSchema,
  type MessageFeedbackResponse,
  type MessagePart,
  MessageResolutionRequestSchema,
  type MessageResolutionResponse,
  MessageSpeechRequestSchema,
  PushSubscriptionRequestSchema,
  type PushSubscriptionResponse,
  type QuestionRequest,
  ReadCursorRequestSchema,
  ResolveApprovalsRequestSchema,
  RetryWaitRequestSchema,
  type RetryWaitResponse,
  type Scope,
  ScopeSchema,
  SendMessageRequestSchema,
  type SendMessageResponse,
  type SessionOption,
  type SessionOptionsResponse,
  SetSessionOptionRequestSchema,
  StopRequestSchema,
  type StopResponse,
  UpdateSessionRequestSchema,
  type UpdateSessionResponse,
  USAGE_SUMMARY_DAYS_DEFAULT,
  USAGE_SUMMARY_DAYS_MAX,
  USP_BASE_PATH,
  USP_PROTOCOL_VERSION,
  type VoiceTtsCapability,
} from "@unharness/protocol";
import {
  type AttentionWebhookAuth,
  type AttentionWebhookConfig,
  attentionWebhookToDoorbellInput,
  buildClearCookieHeader,
  buildRefreshCookieHeader,
  buildSessionCookieHeader,
  type ContentFreeAttentionPayload,
  constantTimeEqual,
  createStaticBundleHandler,
  DevicePresenceRegistry,
  type DeviceRecord,
  DeviceRegistry,
  type DeviceStore,
  formatPairingUrl,
  IdempotencyStore,
  jsonResponse,
  type LiveAudioTicketManager,
  type LiveCallRegistry,
  type MintedPairingCode,
  type MintPairingCodeOptions,
  type PairingCodeRecord,
  type PairingCodeStore,
  PushDispatcher,
  type PushSubscriptionRecord,
  PushSubscriptionRegistry,
  type PushSubscriptionStore,
  type PushTransport,
  postAttentionWebhook,
  problemResponse,
  randomBase64Url,
  type StaticBundleHandler,
  UspSessionHub,
  validateAttentionWebhookUrl,
  validateCookieOrigin,
  validateVapidSubject,
  verifyAttentionWebhookRequest,
} from "@unharness/protocol/server";
import type {
  UnharnessAttentionRelayConfig,
  UnharnessAttentionWebhookConfig,
  UnharnessLiveVoiceConfig,
  UnharnessTtsConfig,
} from "../../config.ts";
import { parseClientContext } from "../../context.ts";
import { type MessagePart as BusMessagePart, DEFAULT_SESSION_ID } from "../../events/types.ts";
import { ProactiveResolutionStore } from "../../feedback/resolutions.ts";
import { ProactiveFeedbackStore } from "../../feedback/store.ts";
import { formatHandoffReplyText } from "../../handoff.ts";
import type { InboxStore } from "../../inbox/store.ts";
import {
  formatModelChoiceLabel,
  formatModelRef,
  parseModelRef,
  THINKING_LEVELS,
} from "../../models.ts";
import type { ApprovalRecord } from "../../policy/gate.ts";
import { outageSessionError } from "../../provider-health.ts";
import { formatQuestionAnswer } from "../../questions/store.ts";
import type { AgentService } from "../../service.ts";
import type { AgentSessionRecord } from "../../sessions.ts";
import { handleSlashCommand } from "../commands.ts";
import {
  ACCEPTED_ATTACHMENT_TYPES,
  AttachmentError,
  composeAttachmentUserInput,
  type MediaProcessorDeps,
  type PreparedAttachment,
  prepareAttachment,
} from "../media.ts";
import {
  resolveAvailableTtsCatalog,
  SpeechSynthesisError,
  type SpeechSynthesizerDeps,
  type SynthesizedSpeech,
  type SynthesizeSpeechInput,
  synthesizeSpeech,
} from "../tts.ts";
import type {
  AudioBufferInput,
  VoiceConfig,
  VoiceSttCapability,
  VoiceTranscriberDeps,
} from "../voice.ts";

/** `InfoResponse` allowing the structured `capabilities.voice_stt` form (models + default_model). */
type AgentInfoResponse = Omit<InfoResponse, "capabilities"> & {
  capabilities: Omit<InfoResponse["capabilities"], "voice_stt"> & {
    voice_stt?: boolean | VoiceSttCapability;
  };
};

import { createWebPushTransport, loadOrCreateVapidKeys } from "../web-push.ts";
import { handleArtifactRequest } from "./artifacts.ts";
import {
  buildUnharnessCommands,
  MODEL_OPTION_ID,
  parseSlashCommandText,
  THINKING_LEVEL_LABELS,
  THINKING_OPTION_ID,
  UNHARNESS_COMMANDS,
} from "./commands.ts";
import {
  type DevicePairMetadata,
  type DeviceSeenMetadata,
  MAX_DEVICE_IP_LENGTH,
  MAX_DEVICE_ORIGIN_LENGTH,
  MAX_DEVICE_UA_LENGTH,
  type StoredDeviceDetails,
  sanitizeCountryCode,
  sanitizeDeviceLabel,
  sanitizeMetadataValue,
  sha256Hex,
  summarizeUserAgent,
} from "./devices.ts";
import { type LiveAudioSocketData, UnharnessLiveVoiceManager } from "./live-voice.ts";
import {
  appendSavedEventsOnce,
  extractMessagePreviewText,
  handleHistoryRequest,
  stripMarkdownForPreview,
  UnharnessStreamBridge,
  type UspSessionRuntime,
} from "./streams.ts";
import { handleRunTraceRequest } from "./traces.ts";

export { stripMarkdownForPreview, UNHARNESS_COMMANDS };

class UspProblemError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    readonly detail: string,
  ) {
    super(detail);
  }
}

const MAX_JSON_OVERHEAD_BYTES = 128 * 1024;
const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const DEFAULT_PAIR_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_PAIR_RATE_LIMIT_PER_IP = 10;
const DEFAULT_PAIR_RATE_LIMIT_GLOBAL = 300;
const MAX_TRACKED_RATE_LIMIT_IPS = 1_000;

interface DeviceRow {
  device_id: string;
  device_name: string;
  label: string | null;
  token_hash: string;
  scopes_json: string;
  credential: "cookie" | "bearer";
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
  paired_ip: string | null;
  last_seen_ip: string | null;
  paired_country: string | null;
  last_seen_country: string | null;
  paired_ua: string | null;
  last_seen_ua: string | null;
  paired_origin: string | null;
}

interface PairingCodeRow {
  code_hash: string;
  scopes_json: string;
  expires_at_ms: number;
  label: string | null;
}

export type ResolveDeviceResult =
  | { ok: true; device: StoredDeviceDetails }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "ambiguous"; matches: StoredDeviceDetails[] };

function ensureTableColumns(
  db: Database,
  tableName: "usp_devices" | "usp_pairing_codes",
  columns: ReadonlyArray<readonly [string, string]>,
): void {
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{ name: string }>).map(
      (col) => col.name,
    ),
  );
  for (const [name, definition] of columns) {
    if (!existing.has(name)) {
      db.exec(`ALTER TABLE ${tableName} ADD COLUMN ${name} ${definition}`);
    }
  }
}

function parseScopesJson(raw: string): Scope[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const scopes: Scope[] = [];
    for (const item of parsed) {
      const checked = ScopeSchema.safeParse(item);
      if (checked.success && !scopes.includes(checked.data)) {
        scopes.push(checked.data);
      }
    }
    return scopes;
  } catch {
    return [];
  }
}

/**
 * Durable SQLite `DeviceStore` backed by `app.sqlite`.
 * Stores only `SHA-256(token)` hashes, never plaintext device credentials.
 */
export class SqliteDeviceStore implements DeviceStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usp_devices (
        device_id TEXT PRIMARY KEY,
        device_name TEXT NOT NULL,
        label TEXT,
        token_hash TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        credential TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        revoked_at TEXT,
        paired_ip TEXT,
        last_seen_ip TEXT,
        paired_country TEXT,
        last_seen_country TEXT,
        paired_ua TEXT,
        last_seen_ua TEXT,
        paired_origin TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_usp_devices_active
        ON usp_devices (revoked_at);
    `);
    ensureTableColumns(this.db, "usp_devices", [
      ["label", "TEXT"],
      ["paired_ip", "TEXT"],
      ["last_seen_ip", "TEXT"],
      ["paired_country", "TEXT"],
      ["last_seen_country", "TEXT"],
      ["paired_ua", "TEXT"],
      ["last_seen_ua", "TEXT"],
      ["paired_origin", "TEXT"],
    ]);
  }

  private rowToRecord(row: DeviceRow): DeviceRecord {
    const record: DeviceRecord = {
      device_id: row.device_id,
      device_name: row.device_name,
      token_hash: row.token_hash,
      scopes: parseScopesJson(row.scopes_json),
      credential: row.credential,
      created_at: row.created_at,
      revoked_at: row.revoked_at,
    };
    if (row.last_seen_at !== null) {
      record.last_seen_at = row.last_seen_at;
    }
    return record;
  }

  private rowToDetails(row: DeviceRow): StoredDeviceDetails {
    return {
      device_id: row.device_id,
      device_name: row.device_name,
      label: row.label ?? null,
      scopes: parseScopesJson(row.scopes_json),
      credential: row.credential,
      created_at: row.created_at,
      last_seen_at: row.last_seen_at ?? null,
      revoked_at: row.revoked_at ?? null,
      paired_ip: row.paired_ip ?? null,
      last_seen_ip: row.last_seen_ip ?? null,
      paired_country: row.paired_country ?? null,
      last_seen_country: row.last_seen_country ?? null,
      paired_ua: row.paired_ua ?? null,
      last_seen_ua: row.last_seen_ua ?? null,
      paired_origin: row.paired_origin ?? null,
    };
  }

  save(record: DeviceRecord): void {
    this.db
      .prepare(
        `INSERT INTO usp_devices (
           device_id, device_name, token_hash, scopes_json,
           credential, created_at, last_seen_at, revoked_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(device_id) DO UPDATE SET
           device_name = excluded.device_name,
           token_hash = excluded.token_hash,
           scopes_json = excluded.scopes_json,
           credential = excluded.credential,
           created_at = excluded.created_at,
           last_seen_at = excluded.last_seen_at,
           revoked_at = excluded.revoked_at`,
      )
      .run(
        record.device_id,
        record.device_name,
        record.token_hash,
        JSON.stringify([...record.scopes]),
        record.credential,
        record.created_at,
        record.last_seen_at ?? null,
        record.revoked_at,
      );
  }

  recordPairMetadata(deviceId: string, meta: DevicePairMetadata): void {
    const label = meta.label ? sanitizeDeviceLabel(meta.label) : null;
    const ip = sanitizeMetadataValue(meta.ip, MAX_DEVICE_IP_LENGTH);
    const country = sanitizeCountryCode(meta.country);
    const ua = sanitizeMetadataValue(meta.userAgent, MAX_DEVICE_UA_LENGTH);
    const origin = sanitizeMetadataValue(meta.origin, MAX_DEVICE_ORIGIN_LENGTH);
    this.db
      .prepare(
        `UPDATE usp_devices
         SET label = COALESCE(?, label),
             paired_ip = ?,
             last_seen_ip = ?,
             paired_country = ?,
             last_seen_country = ?,
             paired_ua = ?,
             last_seen_ua = ?,
             paired_origin = ?
         WHERE device_id = ?`,
      )
      .run(label, ip, ip, country, country, ua, ua, origin, deviceId);
  }

  touchSeenMetadata(deviceId: string, meta: DeviceSeenMetadata): void {
    const ip = sanitizeMetadataValue(meta.ip, MAX_DEVICE_IP_LENGTH);
    const country = sanitizeCountryCode(meta.country);
    const ua = sanitizeMetadataValue(meta.userAgent, MAX_DEVICE_UA_LENGTH);
    this.db
      .prepare(
        `UPDATE usp_devices
         SET last_seen_ip = COALESCE(?, last_seen_ip),
             last_seen_country = COALESCE(?, last_seen_country),
             last_seen_ua = COALESCE(?, last_seen_ua)
         WHERE device_id = ?
           AND revoked_at IS NULL
           AND (
             (? IS NOT NULL AND last_seen_ip IS NOT ?) OR
             (? IS NOT NULL AND last_seen_country IS NOT ?) OR
             (? IS NOT NULL AND last_seen_ua IS NOT ?)
           )`,
      )
      .run(ip, country, ua, deviceId, ip, ip, country, country, ua, ua);
  }

  setLabel(deviceId: string, label: string | null): boolean {
    const normalized = label === null ? null : sanitizeDeviceLabel(label);
    const res = this.db
      .prepare("UPDATE usp_devices SET label = ? WHERE device_id = ?")
      .run(normalized, deviceId);
    return res.changes === 1;
  }

  get(deviceId: string): DeviceRecord | null {
    const row = this.db
      .prepare("SELECT * FROM usp_devices WHERE device_id = ?")
      .get(deviceId) as DeviceRow | null;
    return row ? this.rowToRecord(row) : null;
  }

  getDetailed(deviceId: string): StoredDeviceDetails | null {
    const row = this.db
      .prepare("SELECT * FROM usp_devices WHERE device_id = ?")
      .get(deviceId) as DeviceRow | null;
    return row ? this.rowToDetails(row) : null;
  }

  list(includeRevoked = false): DeviceRecord[] {
    const rows = (
      includeRevoked
        ? this.db.prepare("SELECT * FROM usp_devices ORDER BY created_at ASC").all()
        : this.db
            .prepare("SELECT * FROM usp_devices WHERE revoked_at IS NULL ORDER BY created_at ASC")
            .all()
    ) as DeviceRow[];
    return rows.map((row) => this.rowToRecord(row));
  }

  listDetailed(includeRevoked = false): StoredDeviceDetails[] {
    const rows = (
      includeRevoked
        ? this.db.prepare("SELECT * FROM usp_devices ORDER BY created_at ASC").all()
        : this.db
            .prepare("SELECT * FROM usp_devices WHERE revoked_at IS NULL ORDER BY created_at ASC")
            .all()
    ) as DeviceRow[];
    return rows.map((row) => this.rowToDetails(row));
  }

  /** Resolves an exact `device_id` or a unique prefix (for CLI convenience). */
  resolveDevice(idOrPrefix: string, includeRevoked = true): ResolveDeviceResult {
    const needle = idOrPrefix.trim();
    if (!needle) return { ok: false, reason: "not_found" };
    const candidates = this.listDetailed(includeRevoked);
    const exact = candidates.find((device) => device.device_id === needle);
    if (exact) return { ok: true, device: exact };
    const prefixMatches = candidates.filter((device) => device.device_id.startsWith(needle));
    if (prefixMatches.length === 1 && prefixMatches[0]) {
      return { ok: true, device: prefixMatches[0] };
    }
    if (prefixMatches.length > 1) {
      return { ok: false, reason: "ambiguous", matches: prefixMatches };
    }
    return { ok: false, reason: "not_found" };
  }

  revoke(deviceId: string, revokedAt: string): boolean {
    const res = this.db
      .prepare("UPDATE usp_devices SET revoked_at = ? WHERE device_id = ? AND revoked_at IS NULL")
      .run(revokedAt, deviceId);
    return res.changes === 1;
  }

  touchLastSeen(deviceId: string, lastSeenAt: string): void {
    this.db
      .prepare("UPDATE usp_devices SET last_seen_at = ? WHERE device_id = ? AND revoked_at IS NULL")
      .run(lastSeenAt, deviceId);
  }
}

/**
 * Durable SQLite `PairingCodeStore` (`@unharness/protocol/server`) so out-of-band
 * CLI tools (`scripts/pair.ts`) and `DeviceRegistry` share single-use expiring
 * 256-bit pairing codes through `app.sqlite`.
 */
export class SqlitePairingCodeStore implements PairingCodeStore {
  private readonly db: Database;
  private readonly consumedLabels = new Map<string, string>();

  constructor(db: Database) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usp_pairing_codes (
        code_hash TEXT PRIMARY KEY,
        scopes_json TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL,
        label TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_usp_pairing_codes_expires
        ON usp_pairing_codes (expires_at_ms);
    `);
    ensureTableColumns(this.db, "usp_pairing_codes", [["label", "TEXT"]]);
  }

  save(record: PairingCodeRecord): void {
    this.db
      .prepare(
        `INSERT INTO usp_pairing_codes (code_hash, scopes_json, expires_at_ms, created_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(code_hash) DO UPDATE SET
           scopes_json = excluded.scopes_json,
           expires_at_ms = excluded.expires_at_ms`,
      )
      .run(record.code_hash, JSON.stringify([...record.scopes]), record.expires_at_ms, Date.now());
  }

  /** Associates an operator-chosen label with a freshly minted single-use pairing code. */
  setLabelForCode(code: string, label: string): boolean {
    const normalized = sanitizeDeviceLabel(label);
    const codeHash = sha256Hex(code);
    const res = this.db
      .prepare("UPDATE usp_pairing_codes SET label = ? WHERE code_hash = ?")
      .run(normalized, codeHash);
    return res.changes === 1;
  }

  /** Retrieves and clears the operator label captured when `code` was atomically consumed. */
  takeConsumedLabelForCode(code: string): string | null {
    if (!code) return null;
    const codeHash = sha256Hex(code);
    const label = this.consumedLabels.get(codeHash) ?? null;
    this.consumedLabels.delete(codeHash);
    return label;
  }

  /** Atomically locates and consumes a matching pairing code hash in constant time. */
  consume(codeHash: string): PairingCodeRecord | null {
    if (!codeHash) return null;

    const tx = this.db.transaction((): PairingCodeRecord | null => {
      const rows = this.db
        .prepare("SELECT code_hash, scopes_json, expires_at_ms, label FROM usp_pairing_codes")
        .all() as PairingCodeRow[];

      let matched: PairingCodeRow | null = null;
      for (const row of rows) {
        if (constantTimeEqual(row.code_hash, codeHash)) {
          matched = row;
        }
      }
      if (!matched) {
        return null;
      }

      const deleted = this.db
        .prepare("DELETE FROM usp_pairing_codes WHERE code_hash = ?")
        .run(matched.code_hash);
      if (deleted.changes !== 1) {
        return null;
      }
      const scopes = parseScopesJson(matched.scopes_json);
      if (scopes.length === 0) return null;
      if (matched.label) {
        if (this.consumedLabels.size >= 256) {
          const oldest = this.consumedLabels.keys().next().value;
          if (oldest !== undefined) this.consumedLabels.delete(oldest);
        }
        this.consumedLabels.set(matched.code_hash, matched.label);
      }
      return {
        code_hash: matched.code_hash,
        scopes,
        expires_at_ms: matched.expires_at_ms,
      };
    });

    return tx();
  }

  pruneExpired(nowMs = Date.now()): number {
    const res = this.db
      .prepare("DELETE FROM usp_pairing_codes WHERE expires_at_ms <= ?")
      .run(nowMs);
    return res.changes;
  }
}

interface PushSubscriptionRow {
  subscription_id: string;
  device_id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  expiration_time: number | null;
  preview_key: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * Durable SQLite `PushSubscriptionStore` backed by `app.sqlite`.
 * Enforces `(device_id, endpoint)` idempotency and cascading `preview_key`
 * deletion on update (`null`/omitted), unsubscribe, and device revocation.
 */
export class SqlitePushSubscriptionStore implements PushSubscriptionStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usp_push_subscriptions (
        subscription_id TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        expiration_time INTEGER,
        preview_key TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (device_id, endpoint)
      );
      CREATE INDEX IF NOT EXISTS idx_usp_push_subscriptions_device
        ON usp_push_subscriptions (device_id);
    `);
  }

  private rowToRecord(row: PushSubscriptionRow): PushSubscriptionRecord {
    return {
      subscription_id: row.subscription_id,
      device_id: row.device_id,
      endpoint: row.endpoint,
      keys: {
        p256dh: row.p256dh,
        auth: row.auth,
      },
      expirationTime: row.expiration_time,
      preview_key: row.preview_key,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  save(record: PushSubscriptionRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO usp_push_subscriptions (
           subscription_id, device_id, endpoint, p256dh, auth,
           expiration_time, preview_key, created_at, updated_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.subscription_id,
        record.device_id,
        record.endpoint,
        record.keys.p256dh,
        record.keys.auth,
        record.expirationTime ?? null,
        record.preview_key ?? null,
        record.created_at,
        record.updated_at,
      );
  }

  get(subscriptionId: string): PushSubscriptionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM usp_push_subscriptions WHERE subscription_id = ?")
      .get(subscriptionId) as PushSubscriptionRow | null;
    return row ? this.rowToRecord(row) : null;
  }

  getByDeviceAndEndpoint(deviceId: string, endpoint: string): PushSubscriptionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM usp_push_subscriptions WHERE device_id = ? AND endpoint = ?")
      .get(deviceId, endpoint) as PushSubscriptionRow | null;
    return row ? this.rowToRecord(row) : null;
  }

  list(deviceId?: string): PushSubscriptionRecord[] {
    const rows = (
      deviceId !== undefined
        ? this.db
            .prepare(
              "SELECT * FROM usp_push_subscriptions WHERE device_id = ? ORDER BY created_at ASC",
            )
            .all(deviceId)
        : this.db.prepare("SELECT * FROM usp_push_subscriptions ORDER BY created_at ASC").all()
    ) as PushSubscriptionRow[];
    return rows.map((row) => this.rowToRecord(row));
  }

  delete(subscriptionId: string): boolean {
    const res = this.db
      .prepare("DELETE FROM usp_push_subscriptions WHERE subscription_id = ?")
      .run(subscriptionId);
    return res.changes === 1;
  }

  deleteByDevice(deviceId: string): number {
    const res = this.db
      .prepare("DELETE FROM usp_push_subscriptions WHERE device_id = ?")
      .run(deviceId);
    return res.changes;
  }
}

export interface PairRateLimitOptions {
  readonly windowMs?: number;
  readonly maxPerIp?: number;
  readonly maxGlobal?: number;
}

export class SlidingWindowPairRateLimiter {
  private readonly windowMs: number;
  private readonly maxPerIp: number;
  private readonly maxGlobal: number;
  private globalTimestamps: number[] = [];
  private readonly perIp = new Map<string, number[]>();

  constructor(options: PairRateLimitOptions = {}) {
    this.windowMs = Math.max(
      1_000,
      Math.floor(options.windowMs ?? DEFAULT_PAIR_RATE_LIMIT_WINDOW_MS),
    );
    this.maxPerIp = Math.max(1, Math.floor(options.maxPerIp ?? DEFAULT_PAIR_RATE_LIMIT_PER_IP));
    this.maxGlobal = Math.max(1, Math.floor(options.maxGlobal ?? DEFAULT_PAIR_RATE_LIMIT_GLOBAL));
  }

  check(
    clientIp: string,
    nowMs: number,
  ): { allowed: true } | { allowed: false; retryAfterSeconds: number; scope: "ip" | "global" } {
    const cutoff = nowMs - this.windowMs;
    this.globalTimestamps = this.globalTimestamps.filter((ts) => ts > cutoff);

    if (this.perIp.size > MAX_TRACKED_RATE_LIMIT_IPS) {
      for (const [key, list] of this.perIp.entries()) {
        const fresh = list.filter((ts) => ts > cutoff);
        if (fresh.length === 0) {
          this.perIp.delete(key);
        } else {
          this.perIp.set(key, fresh);
        }
      }
    }

    const existingIp = (this.perIp.get(clientIp) ?? []).filter((ts) => ts > cutoff);
    if (existingIp.length === 0) {
      this.perIp.delete(clientIp);
    } else {
      this.perIp.set(clientIp, existingIp);
    }

    if (this.globalTimestamps.length >= this.maxGlobal) {
      const oldest = this.globalTimestamps[0] ?? nowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
      return { allowed: false, retryAfterSeconds, scope: "global" };
    }

    if (existingIp.length >= this.maxPerIp) {
      const oldest = existingIp[0] ?? nowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
      return { allowed: false, retryAfterSeconds, scope: "ip" };
    }

    this.globalTimestamps.push(nowMs);
    existingIp.push(nowMs);
    this.perIp.set(clientIp, existingIp);
    return { allowed: true };
  }
}

const MAX_FEEDBACK_BODY_BYTES = 4 * 1024;

export interface UnharnessChannelOptions {
  service: AgentService;
  bind?: string;
  port?: number;
  backendId?: string;
  displayName?: string;
  /** Optional opaque backend version string advertised in `GET /info`. */
  version?: string;
  defaultBusyMode?: BusyMode;
  maxAttachmentBytes?: number;
  /** Public reverse-proxy URL/origin (e.g. `https://agent.example.com`). */
  publicUrl?: string;
  /** Alias for `publicUrl`. */
  publicOrigin?: string;
  allowedOrigins?: readonly string[];
  /** Trust `X-Forwarded-For` from private/loopback reverse proxies (defaults to true when `publicUrl`/`publicOrigin` is set). */
  trustProxy?: boolean;
  /** Opt in to trusting `CF-Connecting-IP` when deployed strictly behind Cloudflare Tunnel (default: false). */
  trustCloudflareHeaders?: boolean;
  pairRateLimit?: PairRateLimitOptions;
  staticDir?: string | null;
  keepaliveIntervalMs?: number;
  /** Voice STT configuration backed by `transcribeAudioBuffer`. */
  voiceConfig?: VoiceConfig;
  /** Optional dependency overrides for `transcribeAudioBuffer` (tests). */
  voiceDeps?: VoiceTranscriberDeps;
  /** Optional direct buffer transcriber override (tests). */
  transcribeBuffer?: (input: AudioBufferInput, options?: { model?: string }) => Promise<string>;
  /** Optional dependency overrides for shared attachment processing (tests). */
  mediaDeps?: MediaProcessorDeps;
  /** Explicit VAPID subject (`https://` origin or `mailto:`); defaults to `publicUrl` when HTTPS. */
  vapidSubject?: string;
  /** Explicit VAPID P-256 keypair (otherwise loaded from env or persisted in `.state/usp-vapid.json`). */
  vapidKeys?: { publicKey: string; privateKey: string };
  /** Pluggable Web Push transport (defaults to pure-WebCrypto RFC 8291/8292 transport). */
  pushTransport?: PushTransport;
  /** Advertise and accept `PUT .../feedback` thumbs up/down on assistant messages (default: true). */
  messageFeedback?: boolean;
  /** Advertise and accept `PUT .../resolution` Done/open on assistant messages (default: true). */
  messageResolution?: boolean;
  /** Optional Live Voice (`usp/1 live_voice`) configuration. Off by default. */
  liveVoiceConfig?: UnharnessLiveVoiceConfig;
  /** Optional Read Aloud TTS (`usp/1 voice_tts`) configuration. */
  ttsConfig?: UnharnessTtsConfig;
  /** Optional dependency overrides for Read Aloud TTS synthesis (tests). */
  ttsDeps?: SpeechSynthesizerDeps;
  /** Optional direct speech synthesizer override (tests). */
  synthesizeSpeech?: (input: SynthesizeSpeechInput) => Promise<SynthesizedSpeech>;
  /** Optional custom/fake `LiveVoiceProvider` override (primarily for tests). */
  liveVoiceProvider?: LiveVoiceProvider;
  /** Optional environment override for Live Voice credential resolution (defaults to `process.env`). */
  liveVoiceEnv?: NodeJS.ProcessEnv;
  /** Optional single-use `audio_ticket` TTL override in ms (capped at 30_000 ms). */
  liveAudioTicketTtlMs?: number;
  /** Optional metering interval override in ms for Live Voice calls (defaults to 15_000 ms). */
  liveMeteringIntervalMs?: number | null;
  /** Durable feedback store (defaults to one backed by the service `appDb`). */
  feedbackStore?: ProactiveFeedbackStore;
  /** Durable resolution & alert-correlation store (defaults to one backed by `appDb`). */
  resolutionStore?: ProactiveResolutionStore;
  /** Optional InboxStore so marking a proactive card Done acknowledges correlated inbox events. */
  inboxStore?: InboxStore;
  /** Optional broker hook: if `ownsQuestion` returns true, the answer is delivered to the broker without starting a main LLM turn. */
  ownsBrokerQuestion?: (questionId: string) => boolean;
  onQuestionAnswered?: (
    questionId: string,
    answer: { optionIds?: readonly string[]; text?: string | null; resolvedBy?: string | null },
  ) => Promise<boolean> | boolean;
  /** Optional broker hook invoked when a user dismisses an open question locally in Unharness. */
  onQuestionDismissed?: (questionId: string) => void;
  /** Optional broker hook for externally brokered approvals (e.g. ClaudeApprovalBroker). Return true if handled externally to skip host tool execution. */
  onApprovalResolved?: (
    approval: ApprovalRecord,
    decision: "approved" | "denied" | "expired",
  ) => boolean | undefined;
  /** Explicitly enable or disable Web Push (auto-enabled when a valid VAPID subject is available). */
  pushEnabled?: boolean;
  /** Optional inbound content-free attention_webhook relay (`POST /usp/v1/attention-relay`). */
  attentionRelay?: {
    auth: AttentionWebhookAuth;
    backendNames?: Readonly<Record<string, string>>;
  };
  /** Optional outbound content-free attention_webhooks posted on doorbell-worthy events. */
  attentionWebhooks?: readonly AttentionWebhookConfig[];
  /** Optional fetch implementation override for outbound attention_webhooks (tests). */
  attentionWebhookFetch?: NonNullable<Parameters<typeof postAttentionWebhook>[2]>;
  now?: () => number;
}

const MIN_ATTENTION_WEBHOOK_SECRET_CHARS = 16;

export type AttentionRelayResolution =
  | { readonly enabled: false }
  | { readonly enabled: true; readonly ok: false; readonly reason: string }
  | {
      readonly enabled: true;
      readonly ok: true;
      readonly auth: AttentionWebhookAuth;
      readonly backendNames: Readonly<Record<string, string>>;
    };

export function resolveAttentionRelayConfig(
  cfg: UnharnessAttentionRelayConfig,
  env: NodeJS.ProcessEnv = process.env,
): AttentionRelayResolution {
  if (!cfg.enabled) {
    return { enabled: false };
  }
  const secret = env[cfg.secret_env]?.trim() ?? "";
  if (secret.length < MIN_ATTENTION_WEBHOOK_SECRET_CHARS) {
    return {
      enabled: true,
      ok: false,
      reason: `${cfg.secret_env} must be set and at least ${MIN_ATTENTION_WEBHOOK_SECRET_CHARS} characters`,
    };
  }
  const auth: AttentionWebhookAuth =
    cfg.auth_type === "bearer" ? { type: "bearer", token: secret } : { type: "hmac", secret };
  return {
    enabled: true,
    ok: true,
    auth,
    backendNames: { ...cfg.backend_names },
  };
}

export interface AttentionWebhooksResolution {
  readonly webhooks: readonly AttentionWebhookConfig[];
  readonly errors: readonly string[];
}

export function resolveAttentionWebhooksConfig(
  entries: readonly UnharnessAttentionWebhookConfig[],
  env: NodeJS.ProcessEnv = process.env,
): AttentionWebhooksResolution {
  const webhooks: AttentionWebhookConfig[] = [];
  const errors: string[] = [];
  entries.forEach((entry, index) => {
    try {
      validateAttentionWebhookUrl(entry.url);
    } catch (err) {
      errors.push(
        `attention_webhooks[${index}]: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    const secret = env[entry.secret_env]?.trim() ?? "";
    if (secret.length < MIN_ATTENTION_WEBHOOK_SECRET_CHARS) {
      errors.push(
        `attention_webhooks[${index}]: ${entry.secret_env} must be set and at least ${MIN_ATTENTION_WEBHOOK_SECRET_CHARS} characters`,
      );
      return;
    }
    const auth: AttentionWebhookAuth =
      entry.auth_type === "bearer" ? { type: "bearer", token: secret } : { type: "hmac", secret };
    webhooks.push({
      url: entry.url,
      auth,
      timeout_ms: entry.timeout_ms,
    });
  });
  return { webhooks, errors };
}

export function isPrivateOrLoopbackIp(raw: string): boolean {
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith("::ffff:")) {
    ip = ip.slice(7);
  }
  if (ip === "::1" || ip === "localhost") return true;
  if (
    ip.startsWith("fc") ||
    ip.startsWith("fd") ||
    ip.startsWith("fe8") ||
    ip.startsWith("fe9") ||
    ip.startsWith("fea") ||
    ip.startsWith("feb")
  ) {
    return true;
  }
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!v4) return false;
  const a = Number(v4[1]);
  const b = Number(v4[2]);
  const c = Number(v4[3]);
  const d = Number(v4[4]);
  if (a > 255 || b > 255 || c > 255 || d > 255) return false;
  if (a === 127 || a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

export function normalizeExactOrigin(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed === "*" || trimmed.toLowerCase() === "null") return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/**
 * First-class Unharness Session Protocol (`usp/1`) channel wired to the personal
 * durable agent alongside Telegram via `SessionEventBus` and `PolicyGate`.
 */
export class UnharnessChannel {
  private readonly service: AgentService;
  private readonly bind: string;
  private readonly requestedPort: number;
  private readonly backendId: string;
  private readonly displayName: string;
  private readonly version: string | null;
  private readonly defaultBusyMode: BusyMode;
  private readonly maxAttachmentBytes: number;
  private readonly publicOrigin: string | null;
  private readonly configuredAllowedOrigins: readonly string[];
  private readonly trustProxy: boolean;
  private readonly trustCloudflareHeaders: boolean;
  private readonly keepaliveIntervalMs?: number;
  private readonly mediaDeps?: MediaProcessorDeps;
  private readonly now: () => number;
  private readonly messageFeedbackEnabled: boolean;
  private readonly feedbackStore: ProactiveFeedbackStore;
  private readonly messageResolutionEnabled: boolean;
  private readonly resolutionStore: ProactiveResolutionStore;
  private readonly inboxStore?: InboxStore;

  private readonly streams: UnharnessStreamBridge;
  private readonly liveVoice: UnharnessLiveVoiceManager;
  private readonly ttsConfig?: UnharnessTtsConfig;
  private readonly ttsDeps?: SpeechSynthesizerDeps;
  private readonly synthesizeSpeechOverride?: (
    input: SynthesizeSpeechInput,
  ) => Promise<SynthesizedSpeech>;
  readonly liveAudioTickets: LiveAudioTicketManager;
  readonly liveCallRegistry: LiveCallRegistry;

  private readonly deviceStore: SqliteDeviceStore;
  private readonly pairingStore: SqlitePairingCodeStore;
  readonly devices: DeviceRegistry;
  private readonly pushStore: SqlitePushSubscriptionStore;
  readonly pushRegistry: PushSubscriptionRegistry;
  readonly presenceRegistry: DevicePresenceRegistry;
  private readonly pushDispatcher: PushDispatcher | null;
  private readonly vapidPublicKey: string | null;
  private readonly attentionRelayAuth: AttentionWebhookAuth | null;
  private readonly attentionRelayBackendNames: Readonly<Record<string, string>>;
  private readonly attentionWebhooks: readonly AttentionWebhookConfig[];
  private readonly attentionWebhookFetch?: NonNullable<Parameters<typeof postAttentionWebhook>[2]>;
  private readonly pairRateLimiter: SlidingWindowPairRateLimiter;
  private readonly idempotency: IdempotencyStore;
  readonly hub: UspSessionHub;
  private readonly staticBundleHandler: StaticBundleHandler | null;

  private server: ReturnType<typeof Bun.serve<LiveAudioSocketData>> | null = null;
  private unsubscribeEvents: (() => void) | null = null;
  private unsubscribeSessionChanges: (() => void) | null = null;
  private unsubscribeProviderHealth: (() => void) | null = null;
  private readonly ownsBrokerQuestion?: UnharnessChannelOptions["ownsBrokerQuestion"];
  private readonly onQuestionAnswered?: UnharnessChannelOptions["onQuestionAnswered"];
  private readonly onQuestionDismissed?: UnharnessChannelOptions["onQuestionDismissed"];
  private readonly onApprovalResolved?: UnharnessChannelOptions["onApprovalResolved"];
  private hydrated = false;

  constructor(options: UnharnessChannelOptions) {
    this.service = options.service;
    this.bind = options.bind ?? "127.0.0.1";
    this.requestedPort = options.port ?? 4174;
    this.backendId = options.backendId ?? "personal-agent";
    this.displayName = options.displayName ?? "Personal Assistant";
    this.version = options.version?.trim() || null;
    this.defaultBusyMode = options.defaultBusyMode ?? "steer";
    this.maxAttachmentBytes = options.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;

    const rawPublic = options.publicUrl ?? options.publicOrigin;
    this.publicOrigin = rawPublic?.trim() ? normalizeExactOrigin(rawPublic) : null;
    if (rawPublic?.trim() && !this.publicOrigin) {
      throw new TypeError(`Invalid Unharness publicUrl/publicOrigin: "${rawPublic}"`);
    }

    const allowed: string[] = [];
    for (const rawOrigin of options.allowedOrigins ?? []) {
      const normalized = normalizeExactOrigin(rawOrigin);
      if (normalized && !allowed.includes(normalized)) {
        allowed.push(normalized);
      }
    }
    this.configuredAllowedOrigins = allowed;
    this.trustProxy = options.trustProxy ?? Boolean(this.publicOrigin);
    this.trustCloudflareHeaders = options.trustCloudflareHeaders ?? false;
    this.keepaliveIntervalMs = options.keepaliveIntervalMs;
    this.mediaDeps = options.mediaDeps;
    this.now = options.now ?? Date.now;
    this.messageFeedbackEnabled = options.messageFeedback ?? true;
    this.messageResolutionEnabled = options.messageResolution ?? true;

    const db = this.service.store.appDb;
    this.feedbackStore = options.feedbackStore ?? new ProactiveFeedbackStore(db, { now: this.now });
    this.resolutionStore =
      options.resolutionStore ?? new ProactiveResolutionStore(db, { now: this.now });
    this.inboxStore = options.inboxStore;
    this.ownsBrokerQuestion = options.ownsBrokerQuestion;
    this.onQuestionAnswered = options.onQuestionAnswered;
    this.onQuestionDismissed = options.onQuestionDismissed;
    this.onApprovalResolved = options.onApprovalResolved;
    this.initSessionStateSchema(db);
    this.deviceStore = new SqliteDeviceStore(db);
    this.pairingStore = new SqlitePairingCodeStore(db);
    this.pushStore = new SqlitePushSubscriptionStore(db);
    this.pushRegistry = new PushSubscriptionRegistry({ store: this.pushStore, now: this.now });
    this.presenceRegistry = new DevicePresenceRegistry({ now: this.now });
    this.pairRateLimiter = new SlidingWindowPairRateLimiter(options.pairRateLimit);

    const secureCookie = this.publicOrigin ? this.publicOrigin.startsWith("https://") : false;
    this.devices = new DeviceRegistry({
      store: this.deviceStore,
      pairingStore: this.pairingStore,
      cookie: { secure: secureCookie },
      now: this.now,
    });

    const resolvedVapidSubject = this.resolveVapidSubject(options.vapidSubject);
    if (options.pushEnabled !== false && resolvedVapidSubject !== null) {
      const vapidKeys = loadOrCreateVapidKeys({
        stateDir: this.service.store.path,
        vapidKeys: options.vapidKeys,
      });
      this.vapidPublicKey = vapidKeys.publicKey;
      const transport = options.pushTransport ?? createWebPushTransport({ vapidKeys });
      const homeOrigin =
        this.publicOrigin ??
        (resolvedVapidSubject.startsWith("https://") ? resolvedVapidSubject : this.url);
      this.pushDispatcher = new PushDispatcher({
        registry: this.pushRegistry,
        presence: this.presenceRegistry,
        transport,
        backendId: this.backendId,
        displayName: this.displayName,
        homeOrigin,
        vapidPublicKey: vapidKeys.publicKey,
        vapidSubject: resolvedVapidSubject,
        sealedPreviews: true,
      });
    } else {
      this.vapidPublicKey = null;
      this.pushDispatcher = null;
    }

    this.attentionRelayAuth = options.attentionRelay?.auth ?? null;
    this.attentionRelayBackendNames = options.attentionRelay?.backendNames
      ? { ...options.attentionRelay.backendNames }
      : {};
    this.attentionWebhooks = options.attentionWebhooks ? [...options.attentionWebhooks] : [];
    for (const webhook of this.attentionWebhooks) {
      validateAttentionWebhookUrl(webhook.url);
    }
    this.attentionWebhookFetch = options.attentionWebhookFetch;

    this.idempotency = new IdempotencyStore({ now: this.now });
    this.hub = new UspSessionHub({ now: this.now });

    this.streams = new UnharnessStreamBridge({
      sessionHub: this.hub,
      displayName: this.displayName,
      listSessions: (opts) => this.service.listSessions(opts),
      getSession: (sessionId) => this.service.getSession(sessionId),
      getSessionBusMeta: (sessionId) => this.service.events.getMeta(sessionId),
      replaySessionEvents: (sessionId, afterSeq, limit) =>
        this.service.events.replay(sessionId, afterSeq, limit),
      emitDurableEvent: (event, sessionId) => this.service.events.emitDurable(event, sessionId),
      listPendingApprovals: (nowMs) => this.service.policy.listPending(nowMs),
      getApproval: (approvalId) => this.service.policy.get(approvalId),
      listOpenQuestions: (sessionId, nowMs) => this.service.questions.listOpen(sessionId, nowMs),
      expireQuestions: (nowMs) => this.service.expireQuestions(nowMs),
      getActiveWaitEntries: () => this.service.getActiveWaitEntries(),
      buildSessionOptions: (sessionId) => this.buildSessionOptions(sessionId),
      loadPersistedReadSeq: (sessionId, epoch) => this.loadPersistedReadSeq(sessionId, epoch),
      deletePersistedReadSeq: (sessionId) => {
        this.service.store.appDb
          .prepare("DELETE FROM usp_session_state WHERE session_id = ?")
          .run(sessionId);
      },
      previewText: (parts) => this.previewText(parts),
      dispatchApprovalPush: (req) => this.dispatchApprovalPush(req),
      dispatchQuestionPush: (req) => this.dispatchQuestionPush(req),
      dispatchAttentionSupersedePush: (input) => this.dispatchAttentionSupersedePush(input),
      dispatchMessagePush: (sessionId, messageId, origin, parts, opts) =>
        this.dispatchMessagePush(sessionId, messageId, origin, parts, opts),
      submitQueuedFollowUp: async (sessionId, next) => {
        const submission = await this.service
          .submit(next.requestId, next.content, "followUp", {
            sessionId,
            conversational: true,
            ...(next.clientContext ? { clientContext: next.clientContext } : {}),
          })
          .catch((error: unknown) => {
            this.appendNotice(sessionId);
            throw error;
          });
        await this.service.waitForReply(submission);
      },
      onMessageSourceCheck: (sessionId, messageId, source, runId) => {
        this.liveVoice.markRestrictedMessageSource(sessionId, messageId, source, runId);
      },
      onDurableEventAppended: (sessionId, envelope) => {
        this.liveVoice.forwardDurableEvent(sessionId, envelope);
      },
      now: this.now,
    });

    this.ttsConfig = options.ttsConfig;
    this.ttsDeps = options.ttsDeps;
    this.synthesizeSpeechOverride = options.synthesizeSpeech;

    this.liveVoice = new UnharnessLiveVoiceManager({
      liveVoiceConfig: options.liveVoiceConfig,
      liveVoiceProvider: options.liveVoiceProvider,
      liveVoiceEnv: options.liveVoiceEnv,
      liveAudioTicketTtlMs: options.liveAudioTicketTtlMs,
      liveMeteringIntervalMs: options.liveMeteringIntervalMs,
      voiceConfig: options.voiceConfig,
      voiceDeps: {
        ...options.voiceDeps,
        onUsage: (usage) => {
          this.service.telemetry.recordExternalUsage({
            caller: "stt",
            operation: "stt",
            provider: usage.provider,
            model: usage.model,
            requests: 1,
            ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
            ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
            durationSeconds: usage.durationSeconds,
            costUsd: usage.costUsd,
            costSource: usage.costSource,
            nowMs: this.now(),
          });
          options.voiceDeps?.onUsage?.(usage);
        },
      },
      transcribeBuffer: options.transcribeBuffer,
      mediaDeps: options.mediaDeps,
      maxAttachmentBytes: this.maxAttachmentBytes,
      defaultBusyMode: this.defaultBusyMode,
      soulPrompt: this.service.soulPrompt,
      restrictedHosts: this.service.restrictedHosts,
      idempotency: this.idempotency,
      getAllowedOrigins: () => this.getAllowedOrigins(),
      readJsonBody: (request, maxBytes) => this.readJsonBody(request, maxBytes),
      getSessionRuntime: (sessionId) => this.getSessionRuntime(sessionId),
      isSessionBusy: (runtime) => this.isSessionBusy(runtime),
      releaseRunStart: (sessionId, runtime, requestId) =>
        this.streams.releaseRunStart(sessionId, runtime, requestId),
      markEmittedRequestId: (requestId) => {
        this.streams.emittedUspRequestIds.add(requestId);
      },
      emitDurableEvent: (event, sessionId) => this.service.events.emitDurable(event, sessionId),
      putArtifact: (input) => this.service.artifacts.put(input),
      acknowledgeEscalations: (target, reason, sessionId) =>
        this.service.acknowledgeEscalations(target, reason, sessionId),
      checkLiveVoiceDailyBudget: (nowMs, channelCapMinutes) =>
        this.service.spendGuard.checkLiveVoiceDailyMinutes(
          this.service.liveVoiceUsage.getDailySeconds(nowMs),
          nowMs,
          channelCapMinutes,
        ),
      recordLiveVoiceCallStart: (provider, transport, nowMs) =>
        this.service.liveVoiceUsage.recordCallStart(provider, transport, nowMs),
      recordLiveVoiceSeconds: (provider, transport, deltaSeconds, nowMs, costUsd) =>
        this.service.liveVoiceUsage.recordSeconds(
          provider,
          transport,
          deltaSeconds,
          nowMs,
          costUsd,
        ),
      openCallSpan: (attributes) =>
        this.service.telemetry.openSpan({
          name: "agent.live_voice",
          attributes,
        }),
      openDelegateSpan: (attributes) =>
        this.service.telemetry.openSpan({
          name: "agent.live_voice.delegate",
          attributes,
        }),
      registerPendingSpanParent: (sessionId, parent) =>
        this.service.registerPendingSpanParent(sessionId, parent),
      submitAndWait: async ({ requestId, content, whenBusy, sessionId, beforeSubmit }) => {
        const submission = await this.service.submit(requestId, content, whenBusy, {
          sessionId,
          conversational: true,
          ...(beforeSubmit ? { beforeSubmit } : {}),
        });
        return { wait: () => this.service.waitForReply(submission) };
      },
      stopSession: (background, sessionId) => this.service.stop(background, sessionId),
      answerQuestion: (questionId, input) => this.service.questions.answer(questionId, input),
      countPendingApprovals: (nowMs, sessionId) =>
        this.service.policy.listPending(nowMs, sessionId).length,
      now: this.now,
    });
    this.liveAudioTickets = this.liveVoice.liveAudioTickets;
    this.liveCallRegistry = this.liveVoice.liveCallRegistry;

    this.staticBundleHandler = options.staticDir?.trim()
      ? createStaticBundleHandler({ rootDir: options.staticDir.trim() })
      : null;

    this.streams.hydrateFromBusAndPolicy();
    this.hydrated = true;
    this.unsubscribeEvents = this.service.events.subscribe((event) => {
      this.streams.handleBusEvent(event);
      if (event.type === "session.options.updated") this.syncSessionError(event.sessionId);
    });
    this.unsubscribeProviderHealth = this.service.providerHealth.onChange(() => {
      this.syncSessionErrors();
    });
    this.syncSessionErrors();
    this.unsubscribeSessionChanges = this.service.onSessionChange((change) => {
      if (change.type === "deleted") {
        this.streams.cleanupDeletedSessionRuntime(change.sessionId);
        return;
      }
      if (change.type === "created") {
        this.ensureSessionRuntime(change.session);
        this.syncSessionError(change.session.id);
      } else {
        const runtime = this.ensureSessionRuntime(change.session);
        const current = runtime.log.getSummary();
        const desiredTitle =
          change.session.isDefault && change.session.titleSource === "default"
            ? this.displayName
            : change.session.title;
        const desiredCustomTitle = change.session.titleSource === "user";
        const desiredArchived = change.session.archived;
        const desiredArchivedAt =
          desiredArchived && change.session.archivedAt !== null
            ? new Date(change.session.archivedAt).toISOString()
            : null;
        if (
          current.title !== desiredTitle ||
          Boolean(current.custom_title) !== desiredCustomTitle ||
          Boolean(current.archived) !== desiredArchived ||
          (current.archived_at ?? null) !== desiredArchivedAt
        ) {
          runtime.log.updateMetadata({
            title: desiredTitle,
            customTitle: desiredCustomTitle,
            archived: desiredArchived,
            archivedAt: desiredArchivedAt,
          });
        }
      }
    });
  }

  private resolveVapidSubject(explicitSubject?: string): string | null {
    if (explicitSubject?.trim()) {
      return validateVapidSubject(explicitSubject.trim());
    }
    if (this.publicOrigin?.startsWith("https://")) {
      try {
        return validateVapidSubject(this.publicOrigin);
      } catch {
        return null;
      }
    }
    return null;
  }

  private buildModelOption(currentModel: {
    provider: string;
    modelId: string;
  }): SessionOption | null {
    const selectable = this.service.getSelectableModels();
    if (selectable.length <= 1) return null;
    return {
      id: MODEL_OPTION_ID,
      label: "Model",
      type: "select",
      category: "model",
      value: formatModelRef(currentModel),
      choices: selectable.map((ref) => ({
        value: formatModelRef(ref),
        label: formatModelChoiceLabel(ref, this.service.models.getModel(ref.provider, ref.modelId)),
        description: formatModelRef(ref),
      })),
      mutable_during_run: false,
    };
  }

  private buildSessionOptions(sessionId?: string): SessionOption[] {
    const options: SessionOption[] = [];
    const currentModel = sessionId ? this.service.getModel(sessionId) : this.service.model;
    const modelOption = this.buildModelOption(currentModel);
    if (modelOption) {
      options.push(modelOption);
    }
    const supported = this.service.getSupportedThinkingLevels(sessionId);
    const currentThinking = sessionId
      ? this.service.getThinkingLevel(sessionId)
      : this.service.thinkingLevel;
    options.push({
      id: THINKING_OPTION_ID,
      label: "Thinking",
      type: "select",
      category: "effort",
      value: currentThinking,
      choices: supported.map((level) => ({
        value: level,
        label: THINKING_LEVEL_LABELS[level],
      })),
      mutable_during_run: true,
    });
    return options;
  }

  private buildCreateSessionOptions(): SessionOption[] {
    const options: SessionOption[] = [];
    const modelOption = this.buildModelOption(this.service.model);
    if (modelOption) {
      options.push(modelOption);
    }
    const selectable = this.service.getSelectableModels();
    const unionSet = new Set<ModelThinkingLevel>();
    for (const ref of selectable) {
      for (const level of this.service.getSupportedThinkingLevelsForModel(ref)) {
        unionSet.add(level);
      }
    }
    const supported =
      unionSet.size > 0
        ? THINKING_LEVELS.filter((level) => unionSet.has(level))
        : [...this.service.getSupportedThinkingLevels()];
    const primarySupported = this.service.getSupportedThinkingLevelsForModel(this.service.model);
    const defaultThinking = primarySupported.includes(this.service.thinkingLevel)
      ? this.service.thinkingLevel
      : (primarySupported[0] ?? supported[0] ?? "off");
    options.push({
      id: THINKING_OPTION_ID,
      label: "Thinking",
      type: "select",
      category: "effort",
      value: defaultThinking,
      choices: supported.map((level) => ({
        value: level,
        label: THINKING_LEVEL_LABELS[level],
      })),
      mutable_during_run: true,
    });
    return options;
  }

  private ensureSessionRuntime(
    record: AgentSessionRecord,
    options: { hydrate?: boolean } = {},
  ): UspSessionRuntime {
    return this.streams.ensureSessionRuntime(record, options);
  }

  private getSessionRuntime(sessionId: string): UspSessionRuntime | null {
    return this.streams.getSessionRuntime(sessionId);
  }

  private getAttentionBadgeCount(): number {
    let total = 0;
    for (const runtime of this.streams.sessionRuntimes.values()) {
      if (runtime.log.isArchived()) continue;
      total += runtime.log.getPendingApprovals().length + runtime.log.getOpenQuestions().length;
    }
    return total;
  }

  private dispatchAttentionWebhooks(payload: ContentFreeAttentionPayload): void {
    if (!this.hydrated || this.attentionWebhooks.length === 0) return;
    const suppression = this.presenceRegistry.evaluatePushSuppression(payload.session_id);
    if (suppression.suppressAll) return;
    for (const webhook of this.attentionWebhooks) {
      void postAttentionWebhook(webhook, payload, this.attentionWebhookFetch).catch((error) => {
        console.error("[unharness] attention webhook dispatch failed:", error);
      });
    }
  }

  private dispatchApprovalPush(request: ApprovalRequest): void {
    if (!this.hydrated || (!this.pushDispatcher && this.attentionWebhooks.length === 0)) return;
    const runtime = this.getSessionRuntime(request.session_id);
    if (runtime?.log.isArchived()) return;
    const badge = this.getAttentionBadgeCount();
    const hostSuffix = request.host_badge ? ` (${request.host_badge})` : "";
    if (this.pushDispatcher) {
      void this.pushDispatcher
        .sendDoorbell({
          kind: "approval",
          session_id: request.session_id,
          target_id: request.approval_id,
          tag: `approval:${request.approval_id}`,
          urgency: "high",
          expires_at: request.expires_at,
          badge,
          preview: {
            title: request.title,
            body: `${request.tool_name}${hostSuffix} — review approval`,
          },
        })
        .catch((error) => {
          console.error("[unharness] approval push dispatch failed:", error);
        });
    }
    this.dispatchAttentionWebhooks({
      kind: "approval.requested",
      backend_id: this.backendId,
      session_id: request.session_id,
      target_id: request.approval_id,
      urgency: "high",
      expires_at: request.expires_at,
      badge,
    });
  }

  private dispatchQuestionPush(request: QuestionRequest): void {
    if (!this.hydrated || (!this.pushDispatcher && this.attentionWebhooks.length === 0)) return;
    const runtime = this.getSessionRuntime(request.session_id);
    if (runtime?.log.isArchived()) return;
    const badge = this.getAttentionBadgeCount();
    if (this.pushDispatcher) {
      void this.pushDispatcher
        .sendDoorbell({
          kind: "question",
          session_id: request.session_id,
          target_id: request.question_id,
          tag: `question:${request.question_id}`,
          urgency: "high",
          ...(request.expires_at !== undefined ? { expires_at: request.expires_at } : {}),
          badge,
          preview: {
            title: `Question · ${this.displayName}`,
            body: request.prompt,
          },
        })
        .catch((error) => {
          console.error("[unharness] question push dispatch failed:", error);
        });
    }
    this.dispatchAttentionWebhooks({
      kind: "question.requested",
      backend_id: this.backendId,
      session_id: request.session_id,
      target_id: request.question_id,
      urgency: "high",
      ...(request.expires_at !== undefined ? { expires_at: request.expires_at } : {}),
      badge,
    });
  }

  private dispatchAttentionSupersedePush(input: {
    readonly sessionId: string;
    readonly kind: "approval" | "question";
    readonly targetId: string;
    readonly tag: string;
    readonly status: "withdrawn" | "expired" | "resolved";
  }): void {
    if (!this.hydrated || !this.pushDispatcher) return;
    const badge = this.getAttentionBadgeCount();
    const label = input.kind === "approval" ? "Approval" : "Question";
    void this.pushDispatcher
      .sendDoorbell({
        kind: "message",
        session_id: input.sessionId,
        target_id: input.targetId,
        tag: input.tag,
        urgency: "low",
        badge,
        preview: {
          title: `${label} resolved · ${this.displayName}`,
          body: `${label} ${input.status} — no action needed`,
        },
      })
      .catch((error) => {
        console.error("[unharness] attention supersede push dispatch failed:", error);
      });
  }

  /** Supersedes an earlier push notification by tag with a low-urgency resolved update and fresh badge count. */
  supersedePushTag(tag: string, previewBody = "Resolved — no action needed"): void {
    if (!this.hydrated || !this.pushDispatcher) return;
    const rawTag = tag.trim();
    if (!rawTag || rawTag.length > 128 || !/^[A-Za-z0-9._:/-]+$/.test(rawTag)) return;
    const badge = this.getAttentionBadgeCount();
    void this.pushDispatcher
      .sendDoorbell({
        kind: "message",
        session_id: DEFAULT_SESSION_ID,
        target_id: rawTag,
        tag: rawTag,
        urgency: "low",
        badge,
        preview: {
          title: `Resolved · ${this.displayName}`,
          body: previewBody.slice(0, 200),
        },
      })
      .catch((error) => {
        console.error("[unharness] push tag supersede failed:", error);
      });
  }

  private previewText(parts: readonly MessagePart[]): string {
    return extractMessagePreviewText(parts, (artifactId) => {
      const rec = this.service.artifacts.get(artifactId);
      if (!rec) return null;
      if (rec.kind === "card" && rec.inlinePreview) {
        try {
          const parsed = JSON.parse(rec.inlinePreview) as {
            title?: unknown;
            subtitle?: unknown;
          };
          const title = typeof parsed.title === "string" ? parsed.title.trim() : "";
          const subtitle = typeof parsed.subtitle === "string" ? parsed.subtitle.trim() : "";
          if (title && subtitle) return `${title} · ${subtitle}`;
          if (title) return title;
        } catch {
          // Fall through to artifact record title.
        }
      }
      return rec.title.trim() || null;
    });
  }

  private dispatchMessagePush(
    sessionId: string,
    messageId: string,
    origin: "proactive" | "schedule",
    parts: readonly MessagePart[],
    options?: { urgency?: "low" | "normal" | "high"; tag?: string },
  ): void {
    if (!this.hydrated || (!this.pushDispatcher && this.attentionWebhooks.length === 0)) return;
    const runtime = this.getSessionRuntime(sessionId);
    if (runtime?.log.isArchived()) return;
    const sessionTitle = runtime?.log.getSummary().title || this.displayName;
    const badge = this.getAttentionBadgeCount();
    const previewBody = this.previewText(parts) || "New message";
    const urgency = options?.urgency ?? (origin === "proactive" ? "high" : "normal");
    const rawTag = options?.tag?.trim();
    const tag =
      rawTag && rawTag.length <= 128 && /^[A-Za-z0-9._:/-]+$/.test(rawTag) ? rawTag : undefined;
    if (this.pushDispatcher) {
      void this.pushDispatcher
        .sendDoorbell({
          kind: "message",
          session_id: sessionId,
          target_id: messageId,
          urgency,
          ...(tag ? { tag } : {}),
          badge,
          preview: {
            title: origin === "schedule" ? `Scheduled · ${sessionTitle}` : sessionTitle,
            body: previewBody,
          },
        })
        .catch((error) => {
          console.error("[unharness] message push dispatch failed:", error);
        });
    }
    if (urgency !== "low") {
      this.dispatchAttentionWebhooks({
        kind: "run.finished",
        backend_id: this.backendId,
        session_id: sessionId,
        target_id: messageId,
        urgency,
        badge,
      });
    }
  }

  /** Revokes a device credential and cascades deletion of its push subscriptions & preview keys. */
  revokeDevice(deviceId: string): boolean {
    const revoked = this.devices.revokeDevice(deviceId);
    this.pushRegistry.deleteForDevice(deviceId);
    this.presenceRegistry.delete(deviceId);
    return revoked;
  }

  private initSessionStateSchema(db: Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS usp_session_state (
        session_id TEXT PRIMARY KEY,
        epoch TEXT NOT NULL,
        read_seq INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL
      );
    `);
  }

  private loadPersistedReadSeq(sessionId: string, epoch: string): number {
    const row = this.service.store.appDb
      .prepare("SELECT epoch, read_seq FROM usp_session_state WHERE session_id = ?")
      .get(sessionId) as { epoch: string; read_seq: number } | null;
    if (!row || row.epoch !== epoch) return 0;
    return Math.max(0, row.read_seq);
  }

  private persistReadSeq(sessionId: string, epoch: string, readSeq: number): void {
    this.service.store.appDb
      .prepare(
        `INSERT OR REPLACE INTO usp_session_state (session_id, epoch, read_seq, updated_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(sessionId, epoch, readSeq, this.now());
  }

  syncPendingApprovals(): void {
    this.streams.syncPendingApprovals();
  }

  syncOpenQuestions(): void {
    this.streams.syncOpenQuestions();
  }

  private syncExpiredQuestions(): void {
    this.streams.syncExpiredQuestions();
  }

  private syncExpiredApprovals(): void {
    this.streams.syncExpiredApprovals();
  }

  private syncSessionErrors(): void {
    for (const sessionId of this.streams.sessionRuntimes.keys()) this.syncSessionError(sessionId);
  }

  /** Shows an outage of the session's own provider, archived or not; others are unaffected. */
  private syncSessionError(sessionId: string): void {
    const runtime = this.streams.sessionRuntimes.get(sessionId);
    if (!runtime) return;
    const health = this.service.providerHealth;
    const { provider } = this.service.getModel(sessionId);
    const outage = health.get(provider);
    const next = outage ? outageSessionError(outage, health.backupFor(provider)) : null;
    const shown = runtime.log.getSummary().error;
    if (shown?.message === next?.message && shown?.hint === next?.hint) return;
    runtime.log.setSessionError(next);
  }

  private isSessionBusy(runtime: UspSessionRuntime): boolean {
    return this.streams.isSessionBusy(runtime);
  }

  /** Says in the thread what the response cannot: by default, that a saved message gets no reply. */
  private appendNotice(
    sessionId: string,
    text = "Your message was saved, but no reply is coming. To get one, send it again as a new message.",
  ): void {
    appendSavedEventsOnce(
      (event) => this.service.events.emitDurable(event, sessionId),
      [
        {
          type: "message.created",
          messageId: `msg_sys_${randomBase64Url(8)}`,
          role: "system",
          origin: "user",
          parts: [{ type: "text", text }],
        },
      ],
      `session=${sessionId}`,
    )();
  }

  private async stopActiveRun(sessionId: string, runtime: UspSessionRuntime): Promise<void> {
    runtime.pendingRunStarts.clear();
    await this.service.stop(false, sessionId);
  }

  getAllowedOrigins(): string[] {
    const origins = new Set<string>(this.configuredAllowedOrigins);
    if (this.publicOrigin) {
      origins.add(this.publicOrigin);
    }
    if (this.server && origins.size === 0) {
      origins.add(`http://${this.bind}:${this.server.port}`);
      if (this.bind === "127.0.0.1") {
        origins.add(`http://localhost:${this.server.port}`);
      }
    }
    return [...origins];
  }

  private isSecureRequest(request: Request): boolean {
    if (this.publicOrigin?.startsWith("https://")) return true;
    if (request.url.startsWith("https://")) return true;
    const xfp = request.headers.get("x-forwarded-proto");
    if (xfp) {
      const firstProto = (xfp.split(",", 1)[0] ?? "").trim().toLowerCase();
      if (firstProto === "https") return true;
    }
    return false;
  }

  private extractClientIp(request: Request): string {
    const peerIp = this.server?.requestIP(request)?.address ?? "direct";
    const peerIsTrustedProxy = peerIp === "direct" || isPrivateOrLoopbackIp(peerIp);

    if (this.trustProxy && peerIsTrustedProxy) {
      if (this.trustCloudflareHeaders) {
        const cfIp = request.headers.get("cf-connecting-ip")?.trim();
        if (cfIp) return cfIp;
      }
      const xff = request.headers.get("x-forwarded-for");
      if (xff) {
        const hops = xff
          .split(",")
          .map((part) => part.trim())
          .filter((part) => part.length > 0);
        if (hops.length > 0) {
          // Walk right-to-left skipping private/loopback proxy hops so client-forged
          // leftmost X-Forwarded-For entries cannot bypass per-IP rate limiting.
          for (let i = hops.length - 1; i >= 0; i -= 1) {
            const hop = hops[i];
            if (hop && !isPrivateOrLoopbackIp(hop)) {
              return hop;
            }
          }
          // All entries are private (e.g. direct LAN client behind reverse proxy): use rightmost.
          const rightmost = hops[hops.length - 1];
          if (rightmost) return rightmost;
        }
      }
    }
    return peerIp;
  }

  private extractDeviceRequestMetadata(request: Request): {
    ip: string;
    country: string | null;
    userAgent: string | null;
    origin: string | null;
  } {
    const peerIp = this.server?.requestIP(request)?.address ?? "direct";
    const peerIsTrustedProxy = peerIp === "direct" || isPrivateOrLoopbackIp(peerIp);
    const ip = this.extractClientIp(request);
    const country =
      this.trustProxy && this.trustCloudflareHeaders && peerIsTrustedProxy
        ? sanitizeCountryCode(request.headers.get("cf-ipcountry"))
        : null;
    const userAgent = sanitizeMetadataValue(
      request.headers.get("user-agent"),
      MAX_DEVICE_UA_LENGTH,
    );
    const origin = sanitizeMetadataValue(request.headers.get("origin"), MAX_DEVICE_ORIGIN_LENGTH);
    return { ip, country, userAgent, origin };
  }

  private async authenticate(
    request: Request,
    options?: Parameters<DeviceRegistry["authenticateRequest"]>[1],
  ) {
    const auth = await this.devices.authenticateRequest(request, options);
    if (auth.ok) {
      const meta = this.extractDeviceRequestMetadata(request);
      this.deviceStore.touchSeenMetadata(auth.device.device_id, {
        ip: meta.ip === "direct" ? null : meta.ip,
        country: meta.country,
        userAgent: meta.userAgent,
      });
    }
    return auth;
  }

  get url(): string {
    const port = this.server?.port ?? this.requestedPort;
    return `http://${this.bind}:${port}`;
  }

  get port(): number {
    return this.server?.port ?? this.requestedPort;
  }

  /** Mint a single-use expiring 256-bit pairing code (stored hashed in SQLite via `DeviceRegistry`). */
  async mintPairingCode(
    options: MintPairingCodeOptions & { name?: string } = {},
  ): Promise<MintedPairingCode> {
    const label = options.name !== undefined ? sanitizeDeviceLabel(options.name) : null;
    const minted = await this.devices.mintPairingCode({
      ...options,
      now: options.now ?? this.now(),
    });
    if (label) {
      this.pairingStore.setLabelForCode(minted.code, label);
    }
    return minted;
  }

  /** Mint a full `#pair=<code>` pairing URL using `publicOrigin` or the local server URL. */
  async mintPairingUrl(options: MintPairingCodeOptions & { name?: string } = {}): Promise<{
    url: string;
    minted: MintedPairingCode;
  }> {
    const minted = await this.mintPairingCode(options);
    const base = this.publicOrigin ?? this.url;
    return { url: formatPairingUrl(base, minted.code), minted };
  }

  start(): void {
    if (this.server) return;
    this.server = Bun.serve<LiveAudioSocketData>({
      hostname: this.bind,
      port: this.requestedPort,
      idleTimeout: 120,
      fetch: (request, server) => this.handleFetch(request, server),
      websocket: this.liveVoice.createWebSocketHandlers(),
    });
  }

  /** Filter OpenRouter Realtime (alpha) Live Voice models; never throws or blocks boot. */
  refreshLiveVoiceModels(): Promise<void> {
    return this.liveVoice.refreshOpenRouterRealtimeModels();
  }

  async stop(): Promise<void> {
    await this.liveVoice.stopAll();

    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = null;
    }
    this.unsubscribeProviderHealth?.();
    if (this.unsubscribeSessionChanges) {
      this.unsubscribeSessionChanges();
      this.unsubscribeSessionChanges = null;
    }
    this.hub.closeAllStreams();
    if (this.server) {
      await this.server.stop(true);
      this.server = null;
    }
  }

  private async handleFetch(
    request: Request,
    server: ReturnType<typeof Bun.serve<LiveAudioSocketData>>,
  ): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;
    if (pathname.startsWith(`${USP_BASE_PATH}/`)) {
      const subPath = pathname.slice(USP_BASE_PATH.length);
      const audioWsMatch = /^\/sessions\/([^/]+)\/live\/calls\/([^/]+)\/audio$/.exec(subPath);
      if (audioWsMatch?.[1] && audioWsMatch[2]) {
        return this.handleLiveAudioUpgrade(
          request,
          server,
          decodeURIComponent(audioWsMatch[1]),
          decodeURIComponent(audioWsMatch[2]),
        );
      }
    }
    return this.handleRequest(request);
  }

  private async readJsonBody(
    request: Request,
    maxBytes: number,
  ): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader) {
      const len = Number(contentLengthHeader);
      if (Number.isFinite(len) && len > maxBytes) {
        return {
          ok: false,
          response: problemResponse(413, "payload_too_large", {
            detail: `Request body exceeds maximum size of ${maxBytes} bytes`,
          }),
        };
      }
    }

    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      return {
        ok: false,
        response: problemResponse(413, "payload_too_large", {
          detail: `Request body exceeds maximum size of ${maxBytes} bytes`,
        }),
      };
    }

    try {
      const text = new TextDecoder().decode(buf);
      return { ok: true, data: JSON.parse(text) as unknown };
    } catch {
      return {
        ok: false,
        response: problemResponse(400, "invalid_request", {
          detail: "Request body must be valid JSON",
        }),
      };
    }
  }

  async handleRequest(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (request.method === "GET" && pathname === "/healthz") {
      return jsonResponse({ ok: true });
    }

    if (!pathname.startsWith(`${USP_BASE_PATH}/`) && pathname !== USP_BASE_PATH) {
      if (this.staticBundleHandler) {
        const staticRes = await this.staticBundleHandler(request);
        if (staticRes !== null) return staticRes;
      }
      return new Response("Not Found", { status: 404 });
    }

    const subPath = pathname.slice(USP_BASE_PATH.length) || "/";
    const method = request.method.toUpperCase();

    // Only POST /pair is unauthenticated (gated by its single-use pairing code).
    if (method === "POST" && subPath === "/pair") {
      return this.handlePair(request);
    }

    // Server-to-server content-free attention webhook relay (authenticated via shared HMAC or bearer secret).
    if (method === "POST" && subPath === "/attention-relay") {
      return this.handleAttentionRelay(request);
    }

    const allowedOrigins = this.getAllowedOrigins();

    if (method === "GET" && subPath === "/info") {
      const auth = await this.authenticate(request, { allowedOrigins });
      if (!auth.ok) return auth.response();
      const refreshCookie =
        auth.authMode === "cookie"
          ? buildRefreshCookieHeader(request, { secure: this.isSecureRequest(request) })
          : null;
      return this.handleInfo(auth.device.scopes, refreshCookie);
    }

    if (method === "DELETE" && subPath === "/devices/current") {
      const auth = await this.authenticate(request, { allowedOrigins });
      if (!auth.ok) return auth.response();
      this.revokeDevice(auth.device.device_id);
      const headers: Record<string, string> = {};
      if (auth.authMode === "cookie") {
        headers["set-cookie"] = buildClearCookieHeader({ secure: this.isSecureRequest(request) });
      }
      return new Response(null, { status: 204, headers });
    }

    if (method === "GET" && subPath === "/sessions") {
      const auth = await this.authenticate(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      this.syncPendingApprovals();
      this.syncExpiredApprovals();
      this.syncOpenQuestions();
      this.syncExpiredQuestions();
      return jsonResponse({ sessions: this.hub.listSessions() });
    }

    if (method === "POST" && subPath === "/sessions") {
      const auth = await this.authenticate(request, {
        requiredScope: "send",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleCreateSession(request, auth.device.device_id);
    }

    const sessionRenameMatch = /^\/sessions\/([^/]+)$/.exec(subPath);
    if (method === "PATCH" && sessionRenameMatch?.[1]) {
      const auth = await this.authenticate(request, {
        requiredScope: "send",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleRenameSession(request, decodeURIComponent(sessionRenameMatch[1]));
    }
    if (method === "DELETE" && sessionRenameMatch?.[1]) {
      const auth = await this.authenticate(request, {
        requiredScopes: ["read", "send"],
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleDeleteSession(decodeURIComponent(sessionRenameMatch[1]));
    }

    const sessionLifecycleMatch = /^\/sessions\/([^/]+)\/(archive|restore)$/.exec(subPath);
    if (method === "POST" && sessionLifecycleMatch?.[1] && sessionLifecycleMatch[2]) {
      const auth = await this.authenticate(request, {
        requiredScope: "send",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      const sessionId = decodeURIComponent(sessionLifecycleMatch[1]);
      return sessionLifecycleMatch[2] === "archive"
        ? this.handleArchiveSession(sessionId)
        : this.handleRestoreSession(sessionId);
    }

    if (method === "GET" && subPath === "/attention") {
      const auth = await this.authenticate(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      this.syncPendingApprovals();
      this.syncExpiredApprovals();
      this.syncOpenQuestions();
      this.syncExpiredQuestions();
      return jsonResponse(this.hub.getAttention());
    }

    if (method === "GET" && subPath === "/events") {
      const auth = await this.authenticate(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      this.syncPendingApprovals();
      this.syncExpiredApprovals();
      this.syncOpenQuestions();
      this.syncExpiredQuestions();
      return this.hub.openBackendStream({
        keepaliveIntervalMs: this.keepaliveIntervalMs,
        signal: request.signal,
      });
    }

    const messageFeedbackMatch = /^\/sessions\/([^/]+)\/messages\/([^/]+)\/feedback$/.exec(subPath);
    if (method === "PUT" && messageFeedbackMatch?.[1] && messageFeedbackMatch[2]) {
      const auth = await this.authenticate(request, {
        requiredScopes: ["read", "send"],
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleMessageFeedback(
        request,
        auth.device.device_id,
        decodeURIComponent(messageFeedbackMatch[1]),
        decodeURIComponent(messageFeedbackMatch[2]),
      );
    }

    const messageResolutionMatch = /^\/sessions\/([^/]+)\/messages\/([^/]+)\/resolution$/.exec(
      subPath,
    );
    if (method === "PUT" && messageResolutionMatch?.[1] && messageResolutionMatch[2]) {
      const auth = await this.authenticate(request, {
        requiredScopes: ["read", "send"],
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleMessageResolution(
        request,
        auth.device.device_id,
        decodeURIComponent(messageResolutionMatch[1]),
        decodeURIComponent(messageResolutionMatch[2]),
      );
    }

    const messageSpeechMatch = /^\/sessions\/([^/]+)\/messages\/([^/]+)\/speech$/.exec(subPath);
    if (method === "POST" && messageSpeechMatch?.[1] && messageSpeechMatch[2]) {
      const auth = await this.authenticate(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleMessageSpeech(
        request,
        decodeURIComponent(messageSpeechMatch[1]),
        decodeURIComponent(messageSpeechMatch[2]),
      );
    }

    const messageDeleteMatch = /^\/sessions\/([^/]+)\/messages\/([^/]+)$/.exec(subPath);
    if (method === "DELETE" && messageDeleteMatch?.[1] && messageDeleteMatch[2]) {
      const auth = await this.authenticate(request, {
        requiredScopes: ["read", "send"],
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();

      const sessionId = decodeURIComponent(messageDeleteMatch[1]);
      if (!this.getSessionRuntime(sessionId)) {
        return problemResponse(404, "not_found", {
          detail: `Session "${sessionId}" not found`,
        });
      }

      return this.handleDeleteMessage(sessionId, decodeURIComponent(messageDeleteMatch[2]));
    }

    const questionDismissMatch = /^\/sessions\/([^/]+)\/questions\/([^/]+)$/.exec(subPath);
    if (method === "DELETE" && questionDismissMatch?.[1] && questionDismissMatch[2]) {
      const auth = await this.authenticate(request, {
        requiredScopes: ["read", "send"],
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();

      const sessionId = decodeURIComponent(questionDismissMatch[1]);
      if (!this.getSessionRuntime(sessionId)) {
        return problemResponse(404, "not_found", {
          detail: `Session "${sessionId}" not found`,
        });
      }

      return this.handleDismissQuestion(
        sessionId,
        decodeURIComponent(questionDismissMatch[2]),
        auth.device.device_id,
      );
    }

    const liveCallsMatch = /^\/sessions\/([^/]+)\/live\/calls$/.exec(subPath);
    if (method === "POST" && liveCallsMatch?.[1]) {
      const auth = await this.authenticate(request, {
        requiredScopes: ["read", "send"],
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleCreateLiveCall(
        decodeURIComponent(liveCallsMatch[1]),
        request,
        auth.device.device_id,
      );
    }

    const liveCallContextMatch = /^\/sessions\/([^/]+)\/live\/calls\/([^/]+)\/context$/.exec(
      subPath,
    );
    if (method === "POST" && liveCallContextMatch?.[1] && liveCallContextMatch[2]) {
      const auth = await this.authenticate(request, {
        requiredScopes: ["read", "send"],
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleStageLiveCallContext(
        decodeURIComponent(liveCallContextMatch[1]),
        decodeURIComponent(liveCallContextMatch[2]),
        request,
        auth.device.device_id,
      );
    }

    const liveCallContextItemMatch =
      /^\/sessions\/([^/]+)\/live\/calls\/([^/]+)\/context\/([^/]+)$/.exec(subPath);
    if (
      method === "DELETE" &&
      liveCallContextItemMatch?.[1] &&
      liveCallContextItemMatch[2] &&
      liveCallContextItemMatch[3]
    ) {
      const auth = await this.authenticate(request, {
        requiredScopes: ["read", "send"],
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleUnstageLiveCallContext(
        decodeURIComponent(liveCallContextItemMatch[1]),
        decodeURIComponent(liveCallContextItemMatch[2]),
        decodeURIComponent(liveCallContextItemMatch[3]),
      );
    }

    const liveCallComposerMatch = /^\/sessions\/([^/]+)\/live\/calls\/([^/]+)\/composer$/.exec(
      subPath,
    );
    if (method === "PUT" && liveCallComposerMatch?.[1] && liveCallComposerMatch[2]) {
      const auth = await this.authenticate(request, {
        requiredScopes: ["read", "send"],
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleUpdateLiveCallComposerPresence(
        decodeURIComponent(liveCallComposerMatch[1]),
        decodeURIComponent(liveCallComposerMatch[2]),
        request,
      );
    }

    const liveCallEndMatch = /^\/sessions\/([^/]+)\/live\/calls\/([^/]+)$/.exec(subPath);
    if (method === "DELETE" && liveCallEndMatch?.[1] && liveCallEndMatch[2]) {
      const auth = await this.authenticate(request, {
        requiredScopes: ["read", "send"],
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleEndLiveCall(
        decodeURIComponent(liveCallEndMatch[1]),
        decodeURIComponent(liveCallEndMatch[2]),
      );
    }

    const sessionOptionsMatch = /^\/sessions\/([^/]+)\/options(?:\/([^/]+))?$/.exec(subPath);
    if (sessionOptionsMatch?.[1]) {
      const optionId = sessionOptionsMatch[2];
      if (method === "GET" && !optionId) {
        const auth = await this.authenticate(request, {
          requiredScope: "read",
          allowedOrigins,
        });
        if (!auth.ok) return auth.response();
        return this.handleGetSessionOptions(decodeURIComponent(sessionOptionsMatch[1]));
      }
      if (method === "PUT" && optionId) {
        const auth = await this.authenticate(request, {
          requiredScope: "send",
          allowedOrigins,
        });
        if (!auth.ok) return auth.response();
        return this.handleSetSessionOption(
          request,
          decodeURIComponent(sessionOptionsMatch[1]),
          decodeURIComponent(optionId),
        );
      }
    }

    const sessionMatch = /^\/sessions\/([^/]+)\/(events|history|messages|read|stop|retry)$/.exec(
      subPath,
    );
    if (sessionMatch?.[1] && sessionMatch[2]) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const action = sessionMatch[2];

      const requiredScope: Scope =
        action === "events" || action === "history" || action === "read" ? "read" : "send";
      const auth = await this.authenticate(request, {
        requiredScope,
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();

      const runtime = this.getSessionRuntime(sessionId);
      if (!runtime) {
        return problemResponse(404, "not_found", {
          detail: `Session "${sessionId}" not found`,
        });
      }

      if (method === "GET" && action === "events") {
        this.syncPendingApprovals();
        this.syncExpiredApprovals();
        this.syncOpenQuestions();
        this.syncExpiredQuestions();
        const streamRes = this.hub.openSessionStream(sessionId, request, {
          keepaliveIntervalMs: this.keepaliveIntervalMs,
        });
        return (
          streamRes ??
          problemResponse(404, "not_found", { detail: `Session "${sessionId}" not found` })
        );
      }

      if (method === "GET" && action === "history") {
        return this.handleHistory(runtime, url);
      }

      if (method === "POST" && action === "messages") {
        return this.handleSendMessage(sessionId, runtime, request, auth.device.device_id);
      }

      if (method === "POST" && action === "read") {
        return this.handleReadCursor(sessionId, runtime, request);
      }

      if (method === "POST" && action === "stop") {
        return this.handleStop(sessionId, runtime, request, auth.device.device_id);
      }

      if (method === "POST" && action === "retry") {
        return this.handleRetry(sessionId, request, auth.device.device_id);
      }
    }

    const runTraceMatch = /^\/sessions\/([^/]+)\/runs\/([^/]+)\/trace$/.exec(subPath);
    if (method === "GET" && runTraceMatch?.[1] && runTraceMatch[2]) {
      const auth = await this.authenticate(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleRunTrace(
        decodeURIComponent(runTraceMatch[1]),
        decodeURIComponent(runTraceMatch[2]),
      );
    }

    if (method === "GET" && subPath === "/usage") {
      const auth = await this.authenticate(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleUsageSummary(url);
    }

    if (method === "POST" && subPath === "/approvals/resolve") {
      const auth = await this.authenticate(request, {
        requiredScope: "approve",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleResolveApprovals(request, auth.device.device_id);
    }

    const artifactMatch = /^\/artifacts\/([^/]+)$/.exec(subPath);
    if (method === "GET" && artifactMatch?.[1]) {
      const auth = await this.authenticate(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleArtifact(request, decodeURIComponent(artifactMatch[1]));
    }

    if (method === "POST" && subPath === "/transcribe") {
      const auth = await this.authenticate(request, {
        requiredScope: "send",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleTranscribe(request);
    }

    if (method === "POST" && subPath === "/presence") {
      const auth = await this.authenticate(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handlePresence(request, auth.device.device_id);
    }

    if (method === "POST" && subPath === "/push/subscriptions") {
      const auth = await this.authenticate(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handlePushRegister(request, auth.device.device_id);
    }

    const pushDeleteMatch = /^\/push\/subscriptions\/([^/]+)$/.exec(subPath);
    if (method === "DELETE" && pushDeleteMatch?.[1]) {
      const auth = await this.authenticate(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handlePushUnregister(
        auth.device.device_id,
        decodeURIComponent(pushDeleteMatch[1]),
      );
    }

    // Fail closed with 401 on any unknown /usp/v1/* route before returning 404.
    const auth = await this.authenticate(request, { allowedOrigins });
    if (!auth.ok) return auth.response();
    return problemResponse(404, "not_found", { detail: `Unknown USP route: ${method} ${subPath}` });
  }

  private async handleAttentionRelay(request: Request): Promise<Response> {
    if (!this.attentionRelayAuth) {
      return problemResponse(404, "not_found", {
        detail: "Attention relay is not enabled on this backend",
      });
    }
    const verified = await verifyAttentionWebhookRequest(request, this.attentionRelayAuth);
    if (!verified.ok) {
      const code: ErrorCode =
        verified.status === 413
          ? "payload_too_large"
          : verified.status === 401
            ? "unauthorized"
            : "invalid_request";
      return problemResponse(verified.status, code, { detail: verified.error });
    }
    if (!this.pushDispatcher) {
      return jsonResponse({ ok: true, relayed: false }, 202);
    }
    const displayName = this.attentionRelayBackendNames[verified.payload.backend_id];
    const doorbellInput = attentionWebhookToDoorbellInput(verified.payload, {
      ...(displayName !== undefined ? { displayName } : {}),
    });
    const delivery = await this.pushDispatcher.sendDoorbell(doorbellInput);
    return jsonResponse({ ok: true, relayed: true, delivery }, 202);
  }

  private async handlePair(request: Request): Promise<Response> {
    const nowMs = this.now();
    const clientIp = this.extractClientIp(request);
    const rateCheck = this.pairRateLimiter.check(clientIp, nowMs);
    if (!rateCheck.allowed) {
      console.warn(
        `[unharness] pairing rate_limited scope=${rateCheck.scope} ip=${clientIp} retry_after=${rateCheck.retryAfterSeconds}s`,
      );
      return problemResponse(
        429,
        "rate_limited",
        {
          title: "Too Many Pairing Attempts",
          detail:
            rateCheck.scope === "global"
              ? "Global pairing rate limit exceeded; retry shortly"
              : "Too many pairing attempts from this address; retry shortly",
        },
        { "retry-after": String(rateCheck.retryAfterSeconds) },
      );
    }

    const bodyResult = await this.readJsonBody(request, 16 * 1024);
    if (!bodyResult.ok) return bodyResult.response;

    const rawBody = bodyResult.data;
    const wantsCookie =
      typeof rawBody === "object" &&
      rawBody !== null &&
      "credential" in rawBody &&
      (rawBody as { credential?: unknown }).credential === "cookie";

    if (wantsCookie) {
      const originCheck = validateCookieOrigin(request, this.getAllowedOrigins());
      if (!originCheck.ok) {
        console.warn(`[unharness] pairing forbidden reason=${originCheck.reason} ip=${clientIp}`);
        return problemResponse(403, "forbidden", {
          title: originCheck.problem.title,
          detail: originCheck.problem.detail,
        });
      }
      const contentType = request.headers.get("content-type")?.trim().toLowerCase() ?? "";
      if (!contentType.startsWith("application/json")) {
        console.warn(
          `[unharness] pairing rejected status=400 code=invalid_content_type ip=${clientIp}`,
        );
        return problemResponse(400, "invalid_request", {
          title: "Invalid Content-Type",
          detail: "Cookie pairing requires Content-Type: application/json",
        });
      }
    }

    const rawCode =
      typeof rawBody === "object" &&
      rawBody !== null &&
      "code" in rawBody &&
      typeof (rawBody as { code?: unknown }).code === "string"
        ? (rawBody as { code: string }).code
        : "";

    let regResult: Awaited<ReturnType<DeviceRegistry["exchangePairingCode"]>>;
    let operatorLabel: string | null = null;
    try {
      regResult = await this.devices.exchangePairingCode(rawBody, { now: nowMs });
    } finally {
      operatorLabel = rawCode ? this.pairingStore.takeConsumedLabelForCode(rawCode) : null;
    }
    if (!regResult.ok) {
      console.warn(
        `[unharness] pairing rejected status=${regResult.status} code=${regResult.problem.code} ip=${clientIp}`,
      );
      return problemResponse(regResult.status, regResult.problem.code, {
        title: regResult.problem.title,
        detail: regResult.problem.detail,
      });
    }

    const reqMeta = this.extractDeviceRequestMetadata(request);
    this.deviceStore.recordPairMetadata(regResult.device.device_id, {
      label: operatorLabel,
      ip: reqMeta.ip === "direct" ? null : reqMeta.ip,
      country: reqMeta.country,
      userAgent: reqMeta.userAgent,
      origin: reqMeta.origin,
    });
    console.info(
      JSON.stringify({
        event: "unharness.device.paired",
        device_id: regResult.device.device_id,
        label: operatorLabel,
        device_name: regResult.device.device_name,
        credential: regResult.device.credential,
        scopes: [...regResult.device.scopes],
        ip: reqMeta.ip === "direct" ? null : reqMeta.ip,
        country: reqMeta.country,
        ua: summarizeUserAgent(reqMeta.userAgent),
        origin: reqMeta.origin,
      }),
    );

    if (regResult.device.credential === "cookie") {
      const secure = this.isSecureRequest(request);
      return jsonResponse(regResult.response, 200, {
        "set-cookie": buildSessionCookieHeader(regResult.token, { secure }),
      });
    }

    return jsonResponse(regResult.response, 200);
  }

  private async buildCommands(): Promise<CommandInfo[]> {
    return buildUnharnessCommands({
      getSupportedThinkingLevels: () => this.service.getSupportedThinkingLevels(),
      listSchedules: (includeInactive) => this.service.listSchedules(includeInactive),
      listEscalations: (includeInactive) => this.service.listEscalations(includeInactive),
      listSkillScripts: () => this.service.listSkillScripts(),
    });
  }

  private async handleInfo(
    scopes: readonly Scope[],
    refreshCookie: string | null = null,
  ): Promise<Response> {
    const info: AgentInfoResponse = {
      protocol: USP_PROTOCOL_VERSION,
      backend_id: this.backendId,
      display_name: this.displayName,
      ...(this.version ? { version: this.version } : {}),
      default_busy_mode: this.defaultBusyMode,
      max_attachment_bytes: this.maxAttachmentBytes,
      accepted_attachment_types: [...ACCEPTED_ATTACHMENT_TYPES],
      scopes: [...scopes],
      commands: await this.buildCommands(),
      capabilities: {
        create_session: {
          allow_title: true,
          allow_initial_message: false,
          handoff: true,
          options: this.buildCreateSessionOptions(),
        },
        rename_session: true,
        archive_session: true,
        delete_session: true,
        session_options: true,
        delete_message: true,
        steer: true,
        follow_up: true,
        stop: true,
        wait_status: true,
        approvals: true,
        batch_approvals: true,
        questions: true,
        dismiss_question: true,
        message_feedback: this.messageFeedbackEnabled,
        message_resolution: this.messageResolutionEnabled,
        artifacts: true,
        run_traces: true,
        usage_summary: true,
        voice_stt: this.liveVoice.getVoiceSttCapability(),
        voice_tts: this.getVoiceTtsCapability() ?? false,
        live_voice: this.getLiveVoiceCapability() ?? false,
        push:
          this.pushDispatcher && this.vapidPublicKey
            ? {
                vapid_public_key: this.vapidPublicKey,
                sealed_previews: true,
              }
            : false,
      },
    };
    return jsonResponse(info, 200, refreshCookie ? { "set-cookie": refreshCookie } : undefined);
  }

  private handleRunTrace(sessionId: string, runId: string): Response {
    return handleRunTraceRequest(
      {
        hasSession: (sid) => this.getSessionRuntime(sid) !== null,
        getRunTrace: (sid, rid) => this.service.getRunTrace(sid, rid),
      },
      sessionId,
      runId,
    );
  }

  private handleUsageSummary(url: URL): Response {
    const values = url.searchParams.getAll("days");
    let days = USAGE_SUMMARY_DAYS_DEFAULT;
    if (values.length > 0) {
      const raw = values[0] ?? "";
      days = /^\d{1,3}$/.test(raw) ? Number(raw) : Number.NaN;
      if (values.length > 1 || !(days >= 1 && days <= USAGE_SUMMARY_DAYS_MAX)) {
        return problemResponse(400, "invalid_request", {
          detail: `days must be one integer from 1 to ${USAGE_SUMMARY_DAYS_MAX}`,
        });
      }
    }
    return jsonResponse(this.service.getUsageSummary(days), 200);
  }

  private async handleArtifact(request: Request, artifactId: string): Promise<Response> {
    return handleArtifactRequest(
      {
        readArtifact: (id, opts) => this.service.artifacts.read(id, opts),
      },
      request,
      artifactId,
    );
  }

  private async handlePushRegister(request: Request, deviceId: string): Promise<Response> {
    if (!this.pushDispatcher) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Web Push is not enabled on this backend",
      });
    }

    const bodyResult = await this.readJsonBody(request, 16 * 1024);
    if (!bodyResult.ok) return bodyResult.response;

    const parsed = PushSubscriptionRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        title: "Invalid Push Subscription",
        detail: parsed.error.message,
      });
    }

    const record = this.pushRegistry.register(deviceId, parsed.data);
    const body: PushSubscriptionResponse = { subscription_id: record.subscription_id };
    return jsonResponse(body, 200);
  }

  private handlePushUnregister(deviceId: string, subscriptionId: string): Response {
    if (!this.pushDispatcher) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Web Push is not enabled on this backend",
      });
    }

    const removed = this.pushRegistry.unregister(deviceId, subscriptionId);
    if (!removed) {
      return problemResponse(404, "not_found", {
        detail: `Push subscription "${subscriptionId}" not found`,
      });
    }
    return new Response(null, { status: 204 });
  }

  private async handlePresence(request: Request, deviceId: string): Promise<Response> {
    const bodyResult = await this.readJsonBody(request, 4 * 1024);
    if (!bodyResult.ok) return bodyResult.response;

    const parsed = DevicePresenceRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        title: "Invalid Device Presence",
        detail: parsed.error.message,
      });
    }

    const record = this.presenceRegistry.update(deviceId, parsed.data);
    const body: DevicePresenceResponse = {
      state: record.state,
      session_id: record.session_id,
      expires_at: new Date(record.expires_at).toISOString(),
    };
    return jsonResponse(body, 200);
  }

  private async handleCreateSession(request: Request, deviceId: string): Promise<Response> {
    const bodyResult = await this.readJsonBody(request, 64 * 1024);
    if (!bodyResult.ok) return bodyResult.response;

    const parsed = CreateSessionRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: parsed.error.message,
      });
    }

    const req = parsed.data;
    if (req.agent_id !== undefined) {
      return problemResponse(400, "invalid_request", {
        detail: `Unknown agent_id "${req.agent_id}"`,
      });
    }
    if (req.context_id !== undefined) {
      return problemResponse(400, "invalid_request", {
        detail: `Unknown context_id "${req.context_id}"`,
      });
    }
    if (req.initial_message !== undefined) {
      return problemResponse(400, "invalid_request", {
        detail: "This backend does not accept initial_message on session creation",
      });
    }
    let requestedModel: { provider: string; modelId: string } | undefined;
    let requestedThinking: ModelThinkingLevel | undefined;
    if (req.options !== undefined && Object.keys(req.options).length > 0) {
      const createOptions = this.buildCreateSessionOptions();
      for (const [optId, rawValue] of Object.entries(req.options)) {
        const spec = createOptions.find((opt) => opt.id === optId);
        if (!spec) {
          return problemResponse(400, "invalid_request", {
            detail: `Unknown session option "${optId}"`,
          });
        }
        if (spec.type === "select") {
          if (
            typeof rawValue !== "string" ||
            !spec.choices.some((choice) => choice.value === rawValue)
          ) {
            return problemResponse(400, "invalid_request", {
              detail: `Option "${optId}" does not allow value ${JSON.stringify(rawValue)}`,
            });
          }
          if (optId === MODEL_OPTION_ID) {
            const parsedRef = parseModelRef(rawValue);
            if (!parsedRef) {
              return problemResponse(400, "invalid_request", {
                detail: `Option "${optId}" does not allow value ${JSON.stringify(rawValue)}`,
              });
            }
            requestedModel = parsedRef;
          } else if (optId === THINKING_OPTION_ID) {
            requestedThinking = rawValue as ModelThinkingLevel;
          }
        }
      }
    }
    const trimmedTitle = req.title?.trim();
    if (trimmedTitle !== undefined && trimmedTitle.length > 200) {
      return problemResponse(400, "invalid_request", {
        detail: "Session title must be at most 200 characters",
      });
    }

    const execution = await this.idempotency.execute<CreateSessionResponse>(
      {
        deviceId,
        route: "POST /sessions",
        idempotencyKey: req.idempotency_key,
      },
      req,
      async () => {
        const created = await this.service.createSession({
          ...(trimmedTitle ? { title: trimmedTitle } : {}),
          ...(req.handoff !== undefined ? { handoff: req.handoff } : {}),
          ...(requestedModel ? { model: requestedModel } : {}),
          ...(requestedThinking !== undefined
            ? { thinkingLevel: requestedThinking, clampThinking: true }
            : {}),
        });
        const runtime = this.ensureSessionRuntime(created);
        return { session: runtime.log.getSummary() };
      },
    );

    if (execution.status === "conflict") {
      return problemResponse(409, "invalid_request", {
        title: execution.problem.title,
        detail: execution.problem.detail,
      });
    }
    return jsonResponse(execution.value, 201);
  }

  private async handleRenameSession(request: Request, sessionId: string): Promise<Response> {
    const runtime = this.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }

    const bodyResult = await this.readJsonBody(request, 16 * 1024);
    if (!bodyResult.ok) return bodyResult.response;

    const parsed = UpdateSessionRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: parsed.error.message,
      });
    }

    if (parsed.data.title === null) {
      this.service.resetSessionTitle(sessionId);
      const response: UpdateSessionResponse = { session: runtime.log.getSummary() };
      return jsonResponse(response, 200);
    }

    const trimmed = parsed.data.title.trim();
    if (trimmed.length < 1 || trimmed.length > 200) {
      return problemResponse(400, "invalid_request", {
        detail: "Session title must be between 1 and 200 non-whitespace characters",
      });
    }

    this.service.renameSession(sessionId, trimmed);
    const response: UpdateSessionResponse = { session: runtime.log.getSummary() };
    return jsonResponse(response, 200);
  }

  private async handleArchiveSession(sessionId: string): Promise<Response> {
    const runtime = this.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }
    if (runtime.log.isDurableSession()) {
      return problemResponse(409, "invalid_request", {
        detail: `Durable session "${sessionId}" cannot be archived`,
      });
    }
    if (runtime.log.isArchived()) {
      const response: ArchiveSessionResponse = { session: runtime.log.getSummary() };
      return jsonResponse(response, 200);
    }

    runtime.pendingRunStarts.clear();
    while (runtime.queuedMessages.length > 0) {
      const queued = runtime.queuedMessages.shift();
      if (!queued) break;
      this.service.events.emitDurable(
        {
          type: "message.updated",
          messageId: queued.messageId,
          status: "canceled",
        },
        sessionId,
      );
    }

    await this.service.archiveSession(sessionId);

    const nowIso = new Date(this.now()).toISOString();
    for (const question of runtime.log.getOpenQuestions()) {
      runtime.log.appendDurable("question.resolved", {
        session_id: sessionId,
        question_id: question.question_id,
        status: "withdrawn",
        resolved_at: nowIso,
      });
    }

    const response: ArchiveSessionResponse = { session: runtime.log.getSummary() };
    return jsonResponse(response, 200);
  }

  private handleRestoreSession(sessionId: string): Response {
    const runtime = this.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }
    if (!runtime.log.isArchived()) {
      const response: ArchiveSessionResponse = { session: runtime.log.getSummary() };
      return jsonResponse(response, 200);
    }

    this.service.restoreSession(sessionId);
    const response: ArchiveSessionResponse = { session: runtime.log.getSummary() };
    return jsonResponse(response, 200);
  }

  private async handleDeleteSession(sessionId: string): Promise<Response> {
    const runtime = this.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }
    if (runtime.log.isDurableSession()) {
      return problemResponse(409, "invalid_request", {
        detail: `Durable session "${sessionId}" cannot be deleted`,
      });
    }

    runtime.pendingRunStarts.clear();
    runtime.queuedMessages.length = 0;

    await this.service.deleteSession(sessionId);
    this.streams.cleanupDeletedSessionRuntime(sessionId);

    return new Response(null, { status: 204 });
  }

  private handleGetSessionOptions(sessionId: string): Response {
    const runtime = this.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }
    const response: SessionOptionsResponse = {
      options: this.buildSessionOptions(sessionId),
    };
    return jsonResponse(response, 200);
  }

  private async handleSetSessionOption(
    request: Request,
    sessionId: string,
    optionId: string,
  ): Promise<Response> {
    const runtime = this.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }
    if (runtime.log.isArchived()) {
      return problemResponse(409, "invalid_request", {
        detail: `Session "${sessionId}" is archived; restore it before changing options`,
      });
    }

    const bodyResult = await this.readJsonBody(request, 16 * 1024);
    if (!bodyResult.ok) return bodyResult.response;

    const parsed = SetSessionOptionRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        title: "Invalid Option Request",
        detail: parsed.error.issues[0]?.message ?? "Request body failed schema validation",
      });
    }

    const currentOptions = this.buildSessionOptions(sessionId);
    const target = currentOptions.find((opt) => opt.id === optionId);
    if (!target) {
      return problemResponse(404, "not_found", {
        title: "Option Not Found",
        detail: `Unknown session option "${optionId}"`,
      });
    }

    if (
      target.mutable_during_run === false &&
      (runtime.pendingRunStarts.size > 0 || runtime.log.getActiveRuns().length > 0)
    ) {
      return problemResponse(409, "run_active", {
        title: "Run Active",
        detail: `Option "${optionId}" cannot be changed while a run is active`,
      });
    }

    const value = parsed.data.value;
    if (target.type === "select") {
      if (typeof value !== "string" || !target.choices.some((choice) => choice.value === value)) {
        return problemResponse(400, "invalid_request", {
          title: "Invalid Option Value",
          detail: `Option "${optionId}" does not allow value ${JSON.stringify(value)}`,
        });
      }
      if (target.id === MODEL_OPTION_ID) {
        const parsedRef = parseModelRef(value);
        if (!parsedRef) {
          return problemResponse(400, "invalid_request", {
            title: "Invalid Option Value",
            detail: `Option "${optionId}" does not allow value ${JSON.stringify(value)}`,
          });
        }
        await this.service.setModel(parsedRef, sessionId, {
          changedBy: "user",
        });
      } else if (target.id === THINKING_OPTION_ID) {
        await this.service.setThinkingLevel(value as ModelThinkingLevel, sessionId, {
          changedBy: "user",
        });
      }
    }

    const response: SessionOptionsResponse = {
      options: this.buildSessionOptions(sessionId),
    };
    return jsonResponse(response, 200);
  }

  private handleHistory(runtime: UspSessionRuntime, url: URL): Response {
    return handleHistoryRequest(runtime, url);
  }

  private async handleSendMessage(
    sessionId: string,
    runtime: UspSessionRuntime,
    request: Request,
    deviceId: string,
  ): Promise<Response> {
    if (runtime.log.isArchived()) {
      return problemResponse(409, "invalid_request", {
        detail: `Session "${sessionId}" is archived; restore it before sending messages`,
      });
    }

    // Allow base64 overhead (~4/3) plus JSON envelope overhead.
    const maxBodyBytes = Math.ceil((this.maxAttachmentBytes * 4) / 3) + MAX_JSON_OVERHEAD_BYTES;
    const bodyResult = await this.readJsonBody(request, maxBodyBytes);
    if (!bodyResult.ok) return bodyResult.response;

    const parsed = SendMessageRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: parsed.error.message,
      });
    }

    const req = parsed.data;
    if (req.option_ids !== undefined && req.reply_to === undefined) {
      return problemResponse(400, "invalid_request", {
        detail: "reply_to is required when option_ids is provided",
      });
    }

    const isQuestionAnswer = req.reply_to !== undefined;
    const rawText = req.text ?? "";
    const clientContext = parseClientContext(req.client_context);
    const slash = !isQuestionAnswer && rawText ? parseSlashCommandText(rawText) : null;

    interface DecodedAttachment {
      readonly name: string;
      readonly mimeType: string;
      readonly bytes: Uint8Array;
      readonly prepared: PreparedAttachment;
    }

    const decodedAttachments: DecodedAttachment[] = [];
    if (req.attachments && req.attachments.length > 0) {
      for (const attachment of req.attachments) {
        const decoded = new Uint8Array(Buffer.from(attachment.data, "base64"));
        try {
          const prepared = await prepareAttachment(
            decoded,
            {
              filename: attachment.name,
              mimeType: attachment.mime_type,
              maxBytes: this.maxAttachmentBytes,
              acceptedTypes: ACCEPTED_ATTACHMENT_TYPES,
            },
            this.mediaDeps,
          );
          decodedAttachments.push({
            name: attachment.name,
            mimeType: attachment.mime_type,
            bytes: decoded,
            prepared,
          });
        } catch (error) {
          if (error instanceof AttachmentError) {
            if (error.code === "too_large") {
              return problemResponse(413, "payload_too_large", { detail: error.message });
            }
            if (error.code === "unsupported_media_type") {
              return problemResponse(415, "unsupported_media_type", { detail: error.message });
            }
            return problemResponse(400, "invalid_request", { detail: error.message });
          }
          return problemResponse(400, "invalid_request", {
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }

    let preparedContent: UserInput | null = null;
    if (!isQuestionAnswer && !slash) {
      try {
        preparedContent = composeAttachmentUserInput(
          rawText,
          decodedAttachments.map((item) => item.prepared),
        );
      } catch (error) {
        if (error instanceof AttachmentError && error.code === "too_large") {
          return problemResponse(413, "payload_too_large", { detail: error.message });
        }
        return problemResponse(400, "invalid_request", {
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }

    const storeAttachmentArtifacts = async (
      messageId: string,
    ): Promise<Array<{ type: "artifact"; artifactId: string }>> => {
      const parts: Array<{ type: "artifact"; artifactId: string }> = [];
      for (const item of decodedAttachments) {
        const kind = attachmentMimeToArtifactKind(item.mimeType);
        const inlinePreview =
          item.prepared.kind === "text" && item.prepared.extracted.format !== "pdf"
            ? item.prepared.extracted.text
            : null;
        const record = await this.service.artifacts.put({
          sessionId,
          kind,
          title: item.name,
          mimeType: item.mimeType,
          data: item.bytes,
          inlinePreview,
        });
        this.service.events.emitDurable(
          {
            type: "artifact.created",
            artifactId: record.id,
            messageId,
            kind: record.kind,
            title: record.title,
            mimeType: record.mimeType,
            byteSize: record.sizeBytes,
            etag: record.etag,
            ...(record.inlinePreview !== null ? { inlinePreview: record.inlinePreview } : {}),
          },
          sessionId,
        );
        parts.push({ type: "artifact", artifactId: record.id });
      }
      return parts;
    };

    let execution: Awaited<ReturnType<IdempotencyStore["execute"]>>;
    try {
      execution = await this.idempotency.execute<SendMessageResponse>(
        {
          deviceId,
          route: `POST /sessions/${sessionId}/messages`,
          idempotencyKey: req.idempotency_key,
        },
        req,
        async () => {
          if (req.reply_to !== undefined) {
            const questionId = req.reply_to;
            const messageId = `msg_u_${randomBase64Url(8)}`;
            const answerResult = this.service.questions.answer(questionId, {
              sessionId,
              optionIds: req.option_ids,
              text: req.text,
              answers: req.answers,
              hasAttachments: decodedAttachments.length > 0,
              answerMessageId: messageId,
              resolvedBy: deviceId,
              now: this.now(),
            });

            if (!answerResult.ok) {
              switch (answerResult.error) {
                case "not_found":
                  throw new UspProblemError(
                    404,
                    "not_found",
                    `Question "${questionId}" was not found in session "${sessionId}"`,
                  );
                case "already_closed":
                  throw new UspProblemError(
                    409,
                    "question_closed",
                    `Question "${questionId}" is already ${answerResult.state}`,
                  );
                case "expired":
                  this.service.events.emitDurable(
                    {
                      type: "question.resolved",
                      sessionId: answerResult.question.sessionId,
                      questionId,
                      status: "expired",
                    },
                    answerResult.question.sessionId,
                  );
                  throw new UspProblemError(
                    409,
                    "question_closed",
                    `Question "${questionId}" has expired`,
                  );
                case "invalid_option":
                  throw new UspProblemError(
                    400,
                    "invalid_request",
                    `Invalid option_ids for question "${questionId}"`,
                  );
                case "option_required":
                  throw new UspProblemError(
                    400,
                    "invalid_request",
                    `Question "${questionId}" requires selecting a valid option`,
                  );
                case "invalid_answers":
                  throw new UspProblemError(400, "invalid_request", answerResult.detail);
                case "empty_answer":
                  throw new UspProblemError(
                    400,
                    "invalid_request",
                    "Question answer must include text, valid option_ids, or an attachment",
                  );
              }
            }

            const answerText = answerResult.answerText;
            const matchedOptions = answerResult.matchedOptions;
            const optionIds = matchedOptions.map((opt) => opt.id);
            const answers = answerResult.answers;
            const attachmentParts = await storeAttachmentArtifacts(messageId).catch(() => null);
            const busUserParts: BusMessagePart[] = [
              ...(answerText ? [{ type: "text" as const, text: answerText }] : []),
              ...(attachmentParts ?? []),
            ];
            if (busUserParts.length === 0) {
              busUserParts.push({ type: "text", text: "[Attachment]" });
            }
            const requestId = `usp:${messageId}`;
            const appendAnswer = (disposition: "started" | "queued") =>
              appendSavedEventsOnce(
                (event) => this.service.events.emitDurable(event, sessionId),
                [
                  {
                    type: "message.created",
                    messageId,
                    role: "user",
                    origin: "user",
                    idempotencyKey: req.idempotency_key,
                    disposition,
                    replyTo: questionId,
                    ...(optionIds.length > 0 ? { optionIds } : {}),
                    ...(answers ? { answers: [...answers] } : {}),
                    parts: busUserParts,
                  },
                  {
                    type: "question.resolved",
                    sessionId,
                    questionId,
                    status: "answered",
                    answerMessageId: messageId,
                    resolvedBy: deviceId,
                  },
                ],
                `question=${questionId}`,
              );

            const isBrokerOwned = this.ownsBrokerQuestion?.(questionId) === true;
            if (isBrokerOwned) {
              appendAnswer("started")();
              if (!attachmentParts) {
                this.appendNotice(
                  sessionId,
                  "Your answer was sent, but its attachment was not saved.",
                );
              }
              await this.onQuestionAnswered?.(questionId, {
                optionIds,
                text: answerResult.note || null,
                ...(answers ? { answers } : {}),
                resolvedBy: deviceId,
              });
              return { message_id: messageId, disposition: "started" };
            }

            const busy = this.isSessionBusy(runtime);
            let disposition: "started" | "queued" = busy ? "queued" : "started";
            const showAnswer = appendAnswer(disposition);
            if (!busy) {
              runtime.pendingRunStarts.add(requestId);
            }
            this.streams.emittedUspRequestIds.add(requestId);

            try {
              if (!attachmentParts) throw new Error("Attachment not saved");
              const content = composeAttachmentUserInput(
                formatQuestionAnswer(questionId, matchedOptions, answerText || "[Attachment]"),
                decodedAttachments.map((item) => item.prepared),
              );
              if (busy) {
                runtime.queuedMessages.push({
                  messageId,
                  requestId,
                  content,
                  ...(clientContext ? { clientContext } : {}),
                });
                showAnswer();
              } else {
                const submission = await this.service.submit(requestId, content, "followUp", {
                  sessionId,
                  conversational: true,
                  ...(clientContext ? { clientContext } : {}),
                  beforeSubmit: showAnswer,
                });
                void this.service.waitForReply(submission).catch(() => {
                  this.streams.releaseRunStart(sessionId, runtime, requestId);
                });
              }
            } catch {
              // The answer is stored: an error would invite a second one, which is refused.
              console.warn(
                `[unharness] answer recorded but its turn did not start question=${questionId}`,
              );
              // Nothing was queued, so it must not be shown as waiting in the queue.
              if (busy) {
                disposition = "started";
                appendAnswer(disposition)();
              } else {
                showAnswer();
              }
              this.appendNotice(sessionId);
              this.streams.releaseRunStart(sessionId, runtime, requestId);
            }

            return { message_id: messageId, disposition };
          }

          const messageId = `msg_u_${randomBase64Url(8)}`;
          const attachmentParts = await storeAttachmentArtifacts(messageId);
          const busUserParts: BusMessagePart[] = [
            ...(rawText ? [{ type: "text" as const, text: rawText }] : []),
            ...attachmentParts,
          ];
          if (busUserParts.length === 0) {
            busUserParts.push({ type: "text", text: "[Attachment]" });
          }

          // Host slash commands (excluding /approve, /deny, /approvals) run without a model turn.
          if (slash) {
            this.service.events.emitDurable(
              {
                type: "message.created",
                messageId,
                role: "user",
                origin: "user",
                idempotencyKey: req.idempotency_key,
                disposition: "handled",
                parts: busUserParts,
              },
              sessionId,
            );
            if (slash.name === "handoff") {
              const replyMessageId = `msg_ho_${randomBase64Url(8)}`;
              const result = await this.service.createHandoff({
                sessionId,
                instructions: slash.args.trim() || undefined,
                messageId: replyMessageId,
              });
              this.service.events.emitDurable(
                {
                  type: "message.created",
                  messageId: replyMessageId,
                  role: "assistant",
                  origin: "user",
                  parts: [
                    {
                      type: "text",
                      text: formatHandoffReplyText(result.handoff, result.artifact.id),
                    },
                    { type: "artifact", artifactId: result.artifact.id },
                  ],
                },
                sessionId,
              );
              return { message_id: messageId, disposition: "handled" };
            }
            const reply = await handleSlashCommand(this.service, slash.name, slash.args, sessionId);
            this.service.events.emitDurable(
              {
                type: "message.created",
                messageId: `msg_sys_${randomBase64Url(8)}`,
                role: "system",
                origin: "user",
                parts: [{ type: "text", text: reply ?? "Done." }],
              },
              sessionId,
            );
            return { message_id: messageId, disposition: "handled" };
          }

          const requestId = `usp:${messageId}`;
          const content = preparedContent ?? rawText;

          const busy = this.isSessionBusy(runtime);
          const mode: BusyMode = req.mode ?? this.defaultBusyMode;

          if (busy && mode === "follow_up") {
            runtime.queuedMessages.push({
              messageId,
              requestId,
              content,
              ...(clientContext ? { clientContext } : {}),
            });
            this.service.events.emitDurable(
              {
                type: "message.created",
                messageId,
                role: "user",
                origin: "user",
                idempotencyKey: req.idempotency_key,
                disposition: "queued",
                parts: busUserParts,
              },
              sessionId,
            );
            return { message_id: messageId, disposition: "queued" };
          }

          const disposition = busy ? "steered" : "started";
          runtime.pendingRunStarts.add(requestId);
          this.streams.emittedUspRequestIds.add(requestId);
          let shown = false;

          // Intentionally do NOT acknowledge Tell/Pushover escalations from POST /messages:
          // a send-only automation token must never silence escalations.
          const submission = await this.service
            .submit(requestId, content, mode === "steer" ? "steer" : "followUp", {
              sessionId,
              conversational: true,
              ...(clientContext ? { clientContext } : {}),
              beforeSubmit: () => {
                this.service.events.emitDurable(
                  {
                    type: "message.created",
                    messageId,
                    role: "user",
                    origin: "user",
                    idempotencyKey: req.idempotency_key,
                    disposition,
                    parts: busUserParts,
                  },
                  sessionId,
                );
                shown = true;
              },
            })
            .catch(() => {
              this.streams.releaseRunStart(sessionId, runtime, requestId);
              console.warn(`[unharness] message turn did not start session=${sessionId}`);
              // Nothing is visible yet, so a 5xx makes the app retry, without backend error text.
              if (!shown) {
                throw new UspProblemError(
                  500,
                  "invalid_request",
                  "The message could not be started",
                );
              }
              // A retry would show the message twice, so accept it and say no reply is coming.
              this.appendNotice(sessionId);
              return null;
            });
          if (submission) {
            void this.service.waitForReply(submission).catch(() => {
              this.streams.releaseRunStart(sessionId, runtime, requestId);
            });
          }

          return { message_id: messageId, disposition };
        },
      );
    } catch (error) {
      if (error instanceof UspProblemError) {
        return problemResponse(error.status, error.code, { detail: error.detail });
      }
      throw error;
    }

    if (execution.status === "conflict") {
      return problemResponse(409, "invalid_request", {
        title: execution.problem.title,
        detail: execution.problem.detail,
      });
    }
    return jsonResponse(execution.value, 202);
  }

  private async handleMessageFeedback(
    request: Request,
    deviceId: string,
    sessionId: string,
    messageId: string,
  ): Promise<Response> {
    if (!this.messageFeedbackEnabled) {
      return problemResponse(501, "capability_unsupported", {
        detail: "This backend does not accept message feedback",
      });
    }
    const runtime = this.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", { detail: `Session "${sessionId}" not found` });
    }
    const bodyResult = await this.readJsonBody(request, MAX_FEEDBACK_BODY_BYTES);
    if (!bodyResult.ok) return bodyResult.response;
    const parsed = MessageFeedbackRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", { detail: parsed.error.message });
    }

    if (runtime.log.isMessageDeleted(messageId) || !runtime.log.hasMessage(messageId)) {
      return problemResponse(404, "not_found", { detail: `Message "${messageId}" not found` });
    }
    if (runtime.log.getMessageRole(messageId) !== "assistant") {
      return problemResponse(409, "invalid_request", {
        detail: "Feedback is only accepted on assistant messages",
      });
    }

    const { rating } = parsed.data;
    const note = rating === null ? "" : (parsed.data.note?.trim() ?? "");
    const meta = this.streams.assistantMessageMeta.get(messageId);
    const stored = this.feedbackStore.setFeedback({
      messageId,
      sessionId,
      rating,
      note,
      ...(meta ? { origin: meta.origin, source: meta.source, messageExcerpt: meta.excerpt } : {}),
      updatedBy: deviceId,
    });
    const updatedAt = stored?.updatedAt ?? this.now();
    this.service.events.emitDurable(
      {
        type: "message.feedback",
        messageId,
        rating,
        ...(rating !== null && note ? { note } : {}),
        updatedBy: deviceId,
      },
      sessionId,
    );
    const response: MessageFeedbackResponse = {
      message_id: messageId,
      rating,
      ...(rating !== null && note ? { note } : {}),
      updated_at: new Date(updatedAt).toISOString(),
    };
    return jsonResponse(response, 200);
  }

  private async handleMessageResolution(
    request: Request,
    deviceId: string,
    sessionId: string,
    messageId: string,
  ): Promise<Response> {
    if (!this.messageResolutionEnabled) {
      return problemResponse(501, "capability_unsupported", {
        detail: "This backend does not accept message resolution",
      });
    }
    const runtime = this.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", { detail: `Session "${sessionId}" not found` });
    }
    const bodyResult = await this.readJsonBody(request, MAX_FEEDBACK_BODY_BYTES);
    if (!bodyResult.ok) return bodyResult.response;
    const parsed = MessageResolutionRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", { detail: parsed.error.message });
    }

    if (runtime.log.isMessageDeleted(messageId) || !runtime.log.hasMessage(messageId)) {
      return problemResponse(404, "not_found", { detail: `Message "${messageId}" not found` });
    }
    if (runtime.log.getMessageRole(messageId) !== "assistant") {
      return problemResponse(409, "invalid_request", {
        detail: "Resolution state is only accepted on assistant messages",
      });
    }

    const { state, snooze_until } = parsed.data;
    const now = this.now();
    const meta = this.streams.assistantMessageMeta.get(messageId);
    const existing = this.resolutionStore.get(messageId);
    const source = existing?.source ?? meta?.source ?? null;
    const origin = existing?.origin ?? meta?.origin ?? null;

    if (state === "snoozed") {
      const untilMs = snooze_until ? Date.parse(snooze_until) : Number.NaN;
      if (
        !snooze_until ||
        !Number.isFinite(untilMs) ||
        untilMs <= now ||
        untilMs > now + CARD_MAX_SNOOZE_SECONDS * 1_000
      ) {
        return problemResponse(400, "invalid_request", {
          detail: `snooze_until must be a valid future ISO-8601 timestamp within ${CARD_MAX_SNOOZE_SECONDS} seconds`,
        });
      }
      const preStored = this.resolutionStore.setResolution({
        messageId,
        sessionId,
        state: "snoozed",
        snoozeUntil: snooze_until,
        origin,
        source,
        updatedBy: deviceId,
      });
      const snoozed = this.service.followups.snoozeByCorrelation(
        {
          followupId: preStored.followupId,
          host: preStored.inboxClient,
          anchorKey: preStored.anchorKey,
          url: preStored.url,
        },
        untilMs,
        now,
      );
      const affectedIds = [
        ...new Set([...(existing?.dismissedFollowupIds ?? []), ...snoozed.map((item) => item.id)]),
      ];
      const stored = this.resolutionStore.setResolution({
        messageId,
        sessionId,
        state: "snoozed",
        snoozeUntil: snooze_until,
        origin,
        source,
        dismissedFollowupIds: affectedIds,
        updatedBy: deviceId,
      });
      this.service.events.emitDurable(
        {
          type: "message.resolution",
          messageId,
          state: "snoozed",
          snoozeUntil: snooze_until,
          updatedBy: deviceId,
        },
        sessionId,
      );
      void this.service
        .recordProactiveAlert({
          messageId: `${messageId}:snoozed:${stored.updatedAt}`,
          source: source ?? "proactive",
          title: `Snoozed (${messageId})`,
          body: `User snoozed proactive alert ${messageId} until ${snooze_until}.`,
          timestamp: stored.updatedAt,
        })
        .catch(() => {});

      const response: MessageResolutionResponse = {
        message_id: messageId,
        state: "snoozed",
        snooze_until,
        updated_at: new Date(stored.updatedAt).toISOString(),
      };
      return jsonResponse(response, 200);
    }

    let dismissedFollowupIds: string[] = [];
    if (state === "done") {
      const preStored = this.resolutionStore.setResolution({
        messageId,
        sessionId,
        state: "done",
        origin,
        source,
        updatedBy: deviceId,
      });
      const dismissed = this.service.followups.dismissByCorrelation(
        {
          followupId: preStored.followupId,
          host: preStored.inboxClient,
          anchorKey: preStored.anchorKey,
          url: preStored.url,
        },
        now,
      );
      dismissedFollowupIds = [
        ...new Set([
          ...(existing?.dismissedFollowupIds ?? []),
          ...dismissed.map((item) => item.id),
        ]),
      ];
      if (preStored.inboxEventId && this.inboxStore) {
        this.inboxStore.acknowledge(preStored.inboxEventId);
      }
      const stored = this.resolutionStore.setResolution({
        messageId,
        sessionId,
        state: "done",
        origin,
        source,
        dismissedFollowupIds,
        updatedBy: deviceId,
      });
      this.service.events.emitDurable(
        {
          type: "message.resolution",
          messageId,
          state: "done",
          updatedBy: deviceId,
        },
        sessionId,
      );
      void this.service
        .recordProactiveAlert({
          messageId: `${messageId}:done:${stored.updatedAt}`,
          source: source ?? "proactive",
          title: `Marked done (${messageId})`,
          body: `User marked proactive alert ${messageId} done. Do not follow up on it unless new activity occurs.`,
          timestamp: stored.updatedAt,
        })
        .catch(() => {});

      const response: MessageResolutionResponse = {
        message_id: messageId,
        state: "done",
        updated_at: new Date(stored.updatedAt).toISOString(),
      };
      return jsonResponse(response, 200);
    }

    // Undo (state: null): re-open only follow-ups dismissed by this user Done action.
    if (existing) {
      this.service.followups.reopenByCorrelation(
        {
          dismissedIds:
            existing.dismissedFollowupIds.length > 0 ? existing.dismissedFollowupIds : undefined,
          followupId: existing.followupId,
          host: existing.inboxClient,
          anchorKey: existing.anchorKey,
          url: existing.url,
        },
        now,
      );
      if (existing.inboxEventId && this.inboxStore) {
        this.inboxStore.unacknowledge(existing.inboxEventId);
      }
    }
    const stored = this.resolutionStore.setResolution({
      messageId,
      sessionId,
      state: null,
      origin,
      source,
      dismissedFollowupIds: [],
      updatedBy: deviceId,
    });
    this.service.events.emitDurable(
      {
        type: "message.resolution",
        messageId,
        state: null,
        updatedBy: deviceId,
      },
      sessionId,
    );
    const response: MessageResolutionResponse = {
      message_id: messageId,
      state: null,
      updated_at: new Date(stored.updatedAt).toISOString(),
    };
    return jsonResponse(response, 200);
  }

  private handleDeleteMessage(sessionId: string, messageId: string): Response {
    const runtime = this.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }
    if (runtime.log.isMessageDeleted(messageId)) {
      return new Response(null, { status: 204 });
    }
    if (!runtime.log.hasMessage(messageId)) {
      return problemResponse(404, "not_found", {
        detail: `Message "${messageId}" not found`,
      });
    }
    if (
      runtime.log.isMessageActivelyQueued(messageId) ||
      runtime.queuedMessages.some((item) => item.messageId === messageId)
    ) {
      return problemResponse(409, "run_active", {
        detail: `Queued message "${messageId}" must be canceled before removing`,
      });
    }

    this.service.events.emitDurable(
      {
        type: "message.deleted",
        messageId,
      },
      sessionId,
    );
    return new Response(null, { status: 204 });
  }

  private handleDismissQuestion(sessionId: string, questionId: string, deviceId: string): Response {
    const result = this.service.questions.dismiss(questionId, {
      sessionId,
      resolvedBy: deviceId,
      now: this.now(),
    });
    if (!result.ok) {
      switch (result.error) {
        case "not_found":
          return problemResponse(404, "not_found", {
            detail: `Question "${questionId}" was not found in session "${sessionId}"`,
          });
        case "already_closed":
          return problemResponse(409, "question_closed", {
            detail: `Question "${questionId}" is already ${result.state}`,
          });
        case "expired":
          this.service.events.emitDurable(
            {
              type: "question.resolved",
              sessionId: result.question.sessionId,
              questionId,
              status: "expired",
            },
            result.question.sessionId,
          );
          return problemResponse(409, "question_closed", {
            detail: `Question "${questionId}" has expired`,
          });
      }
    }

    if (!result.alreadyWithdrawn) {
      this.onQuestionDismissed?.(questionId);
      this.service.events.emitDurable(
        {
          type: "question.resolved",
          sessionId,
          questionId,
          status: "withdrawn",
          resolvedBy: deviceId,
        },
        sessionId,
      );
      if (result.question.herdrGroupKey) {
        this.supersedePushTag(
          `herdr:blocked:${result.question.herdrGroupKey}`,
          "Dismissed — handling elsewhere",
        );
      }
    }

    return new Response(null, { status: 204 });
  }

  private async handleReadCursor(
    sessionId: string,
    runtime: UspSessionRuntime,
    request: Request,
  ): Promise<Response> {
    const bodyResult = await this.readJsonBody(request, 16 * 1024);
    if (!bodyResult.ok) return bodyResult.response;

    const parsed = ReadCursorRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: parsed.error.message,
      });
    }

    const prevReadSeq = runtime.log.getReadSeq();
    const readSeq = runtime.log.advanceReadCursor(parsed.data.seq);
    if (readSeq > prevReadSeq) {
      this.persistReadSeq(sessionId, runtime.log.getEpoch(), readSeq);
    }
    if (parsed.data.seq > 0 && (readSeq > prevReadSeq || readSeq > 0)) {
      await this.service.acknowledgeEscalations("all", "read_cursor", sessionId).catch(() => {});
    }

    return jsonResponse({ read_seq: readSeq });
  }

  private async handleStop(
    sessionId: string,
    runtime: UspSessionRuntime,
    request: Request,
    deviceId: string,
  ): Promise<Response> {
    const bodyResult = await this.readJsonBody(request, 16 * 1024);
    if (!bodyResult.ok) return bodyResult.response;

    const parsed = StopRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: parsed.error.message,
      });
    }

    const req = parsed.data;
    const execution = await this.idempotency.execute<StopResponse>(
      {
        deviceId,
        route: `POST /sessions/${sessionId}/stop`,
        idempotencyKey: req.idempotency_key,
      },
      req,
      async () => {
        if (req.target_id !== undefined) {
          const queuedIdx = runtime.queuedMessages.findIndex(
            (item) => item.messageId === req.target_id,
          );
          if (queuedIdx !== -1) {
            runtime.queuedMessages.splice(queuedIdx, 1);
            this.service.events.emitDurable(
              {
                type: "message.updated",
                messageId: req.target_id,
                status: "canceled",
              },
              sessionId,
            );
            return { stopped: true, target_id: req.target_id };
          }
          const matchingRun = runtime.log
            .getActiveRuns()
            .find((run) => run.run_id === req.target_id);
          if (matchingRun) {
            await this.stopActiveRun(sessionId, runtime);
            return { stopped: true, target_id: req.target_id };
          }
          return { stopped: false, target_id: req.target_id };
        }

        if (!this.isSessionBusy(runtime)) {
          return { stopped: false };
        }
        await this.stopActiveRun(sessionId, runtime);
        return { stopped: true };
      },
    );

    if (execution.status === "conflict") {
      return problemResponse(409, "invalid_request", {
        title: execution.problem.title,
        detail: execution.problem.detail,
      });
    }
    return jsonResponse(execution.value, 200);
  }

  private async handleRetry(
    sessionId: string,
    request: Request,
    deviceId: string,
  ): Promise<Response> {
    const bodyResult = await this.readJsonBody(request, 16 * 1024);
    if (!bodyResult.ok) return bodyResult.response;

    const parsed = RetryWaitRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: parsed.error.message,
      });
    }

    const req = parsed.data;
    const execution = await this.idempotency.execute<RetryWaitResponse>(
      {
        deviceId,
        route: `POST /sessions/${sessionId}/retry`,
        idempotencyKey: req.idempotency_key,
      },
      req,
      async () => {
        const retried = this.service.retryWaitNow(req.run_id, sessionId);
        return { retried };
      },
    );

    if (execution.status === "conflict") {
      return problemResponse(409, "invalid_request", {
        title: execution.problem.title,
        detail: execution.problem.detail,
      });
    }
    return jsonResponse(execution.value, 200);
  }

  private resolveOnePolicyApproval(
    item: ApprovalResolutionItem,
    deviceId: string,
    nowMs: number,
  ): {
    result: ApprovalResolutionResult;
    approvedRecord?: ApprovalRecord;
    resolvedRecord?: ApprovalRecord;
    resolvedDecision?: "approved" | "denied";
    resolvedSessionId?: string;
  } {
    const optionDecision =
      item.option_id === "approve" ? "approved" : item.option_id === "deny" ? "denied" : null;

    if (optionDecision === null) {
      const existing = this.service.policy.get(item.approval_id);
      if (!existing) {
        return { result: { approval_id: item.approval_id, status: "not_found" } };
      }
      if (existing.status === "expired" || existing.expiresAt <= nowMs) {
        return { result: { approval_id: item.approval_id, status: "expired" } };
      }
      if (existing.status !== "pending") {
        return { result: { approval_id: item.approval_id, status: "already_resolved" } };
      }
      return { result: { approval_id: item.approval_id, status: "invalid_option" } };
    }

    const res = this.service.policy.resolveWithResult(item.approval_id, optionDecision, {
      expectedHash: item.action_hash,
      now: nowMs,
    });

    if (!res.ok) {
      if (res.error === "expired") {
        const existing = this.service.policy.get(item.approval_id);
        if (existing) {
          this.onApprovalResolved?.(existing, "expired");
        }
        const targetSessionId = existing?.sessionId || DEFAULT_SESSION_ID;
        const runtime = this.getSessionRuntime(targetSessionId);
        const stillPending = runtime?.log
          .getPendingApprovals()
          .some((a) => a.approval_id === item.approval_id);
        if (runtime && stillPending) {
          runtime.log.appendDurable("approval.resolved", {
            session_id: targetSessionId,
            approval_id: item.approval_id,
            status: "expired",
            resolved_at: new Date(nowMs).toISOString(),
          });
        }
      }
      return { result: { approval_id: item.approval_id, status: res.error } };
    }

    const targetSessionId = res.approval.sessionId || DEFAULT_SESSION_ID;
    const runtime = this.getSessionRuntime(targetSessionId);
    const resolvedAt = res.approval.resolvedAt ?? nowMs;
    this.streams.locallyResolvedApprovals.add(res.approval.id);
    this.service.events.emitDurable(
      {
        type: "approval.resolved",
        sessionId: targetSessionId,
        approvalId: res.approval.id,
        decision: optionDecision,
        resolvedAt,
      },
      targetSessionId,
    );
    runtime?.log.appendDurable("approval.resolved", {
      session_id: targetSessionId,
      approval_id: res.approval.id,
      option_id: item.option_id,
      status: "resolved",
      resolved_by: deviceId,
      resolved_at: new Date(resolvedAt).toISOString(),
    });

    return {
      result: { approval_id: item.approval_id, status: "resolved" },
      resolvedSessionId: targetSessionId,
      resolvedRecord: res.approval,
      resolvedDecision: optionDecision,
      ...(optionDecision === "approved" ? { approvedRecord: res.approval } : {}),
    };
  }

  private async handleResolveApprovals(request: Request, deviceId: string): Promise<Response> {
    const bodyResult = await this.readJsonBody(request, 256 * 1024);
    if (!bodyResult.ok) return bodyResult.response;

    const parsed = ResolveApprovalsRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: parsed.error.message,
      });
    }

    const req = parsed.data;
    const execution = await this.idempotency.execute<{ results: ApprovalResolutionResult[] }>(
      {
        deviceId,
        route: "POST /approvals/resolve",
        idempotencyKey: req.idempotency_key,
      },
      req,
      async () => {
        const nowMs = this.now();
        const results: ApprovalResolutionResult[] = [];
        const toExecute: ApprovalRecord[] = [];
        const resolvedSessions = new Set<string>();

        // Resolve all items synchronously before any async side effects so concurrent
        // resolves across devices race atomically in SQLite.
        for (const item of req.resolutions) {
          const outcome = this.resolveOnePolicyApproval(item, deviceId, nowMs);
          results.push(outcome.result);
          if (outcome.result.status === "resolved" && outcome.resolvedSessionId) {
            resolvedSessions.add(outcome.resolvedSessionId);
          }
          const handledExternally =
            outcome.resolvedRecord && outcome.resolvedDecision
              ? this.onApprovalResolved?.(outcome.resolvedRecord, outcome.resolvedDecision) === true
              : false;
          if (!handledExternally && outcome.approvedRecord) {
            toExecute.push(outcome.approvedRecord);
          }
        }

        for (const sid of resolvedSessions) {
          await this.service.acknowledgeEscalations("all", "approval", sid).catch(() => {});
        }

        // Execute approved tools asynchronously so POST /approvals/resolve returns 200 promptly.
        for (const record of toExecute) {
          void this.service.executeApproved(record).catch(() => {});
        }

        return { results };
      },
    );

    if (execution.status === "conflict") {
      return problemResponse(409, "invalid_request", {
        title: execution.problem.title,
        detail: execution.problem.detail,
      });
    }
    return jsonResponse(execution.value, 200);
  }

  private async handleTranscribe(request: Request): Promise<Response> {
    return this.liveVoice.handleTranscribe(request);
  }

  private getVoiceTtsCapability(): VoiceTtsCapability | boolean | null {
    if (this.ttsConfig) {
      const catalog = resolveAvailableTtsCatalog(this.ttsConfig, this.ttsDeps?.env);
      if (catalog) return catalog.capability;
    }
    if (this.synthesizeSpeechOverride) {
      return true;
    }
    return null;
  }

  private extractSessionMessageText(runtime: UspSessionRuntime, messageId: string): string {
    let beforeSeq: number | undefined;
    while (true) {
      const query: HistoryQuery =
        beforeSeq !== undefined ? { before_seq: beforeSeq, limit: 200 } : { limit: 200 };
      const history = runtime.log.getHistory(query);
      for (let i = history.events.length - 1; i >= 0; i -= 1) {
        const ev = history.events[i];
        if (
          ev &&
          (ev.event === "message.created" || ev.event === "message.updated") &&
          ev.data.message_id === messageId &&
          Array.isArray(ev.data.parts)
        ) {
          const parts: unknown[] = ev.data.parts;
          const text = parts
            .filter(
              (p): p is { type: "text"; text: string } =>
                typeof p === "object" &&
                p !== null &&
                (p as { type?: unknown }).type === "text" &&
                typeof (p as { text?: unknown }).text === "string",
            )
            .map((p) => p.text)
            .join("\n")
            .trim();
          if (text.length > 0) return text;
        }
      }
      if (!history.has_more || history.events.length === 0) break;
      const firstSeq =
        typeof history.events[0]?.data.seq === "number" ? history.events[0].data.seq : undefined;
      if (firstSeq === undefined || (beforeSeq !== undefined && firstSeq >= beforeSeq)) break;
      beforeSeq = firstSeq;
    }
    return "";
  }

  private async handleMessageSpeech(
    request: Request,
    sessionId: string,
    messageId: string,
  ): Promise<Response> {
    if (!this.getVoiceTtsCapability()) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Read Aloud TTS is not enabled on this backend",
      });
    }
    const runtime = this.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", { detail: `Session "${sessionId}" not found` });
    }
    if (runtime.log.isMessageDeleted(messageId) || !runtime.log.hasMessage(messageId)) {
      return problemResponse(404, "not_found", { detail: `Message "${messageId}" not found` });
    }
    if (runtime.log.getMessageRole(messageId) !== "assistant") {
      return problemResponse(409, "invalid_request", {
        title: "Not An Assistant Message",
        detail: `Message "${messageId}" is not an assistant message`,
      });
    }

    let requestedModel: string | undefined;
    let requestedVoice: string | undefined;
    const rawBody = await request.text();
    if (rawBody.trim().length > 0) {
      if (Buffer.byteLength(rawBody, "utf8") > MAX_FEEDBACK_BODY_BYTES) {
        return problemResponse(413, "payload_too_large", {
          detail: "Speech request body exceeds maximum size",
        });
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return problemResponse(400, "invalid_request", { detail: "Malformed JSON body" });
      }
      const parsed = MessageSpeechRequestSchema.safeParse(parsedJson);
      if (!parsed.success) {
        return problemResponse(400, "invalid_request", { detail: parsed.error.message });
      }
      requestedModel = parsed.data.model;
      requestedVoice = parsed.data.voice;
    }

    const text = this.extractSessionMessageText(runtime, messageId);
    if (!text) {
      return problemResponse(409, "invalid_request", {
        title: "No Speakable Text",
        detail: `Message "${messageId}" has no speakable text`,
      });
    }

    try {
      const synthInput: SynthesizeSpeechInput = {
        text,
        ...(requestedModel ? { model: requestedModel } : {}),
        ...(requestedVoice ? { voice: requestedVoice } : {}),
        signal: request.signal,
      };
      const result = this.synthesizeSpeechOverride
        ? await this.synthesizeSpeechOverride(synthInput)
        : await synthesizeSpeech(synthInput, this.ttsConfig as UnharnessTtsConfig, this.ttsDeps);
      if (result.usage) {
        this.service.telemetry.recordExternalUsage({
          caller: "tts",
          operation: "tts",
          sessionId,
          provider: result.usage.provider,
          model: result.usage.model,
          requests: 1,
          costUsd: result.usage.costUsd,
          costSource: result.usage.costSource,
          nowMs: this.now(),
        });
      }
      return new Response(new Uint8Array(result.bytes), {
        status: 200,
        headers: {
          "Content-Type": result.contentType,
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      });
    } catch (error) {
      if (error instanceof SpeechSynthesisError) {
        switch (error.code) {
          case "provider_unavailable":
            return problemResponse(501, "capability_unsupported", { detail: error.message });
          case "invalid_request":
            return problemResponse(400, "invalid_request", { detail: error.message });
          case "no_speakable_text":
            return problemResponse(409, "invalid_request", {
              title: "No Speakable Text",
              detail: error.message,
            });
          case "synthesis_failed":
            return problemResponse(502, "invalid_request", {
              title: "Speech Synthesis Failed",
              detail: error.message,
            });
        }
      }
      return problemResponse(500, "invalid_request", {
        title: "Speech Synthesis Failed",
        detail: error instanceof Error ? error.message : "Speech synthesis failed",
      });
    }
  }

  private getLiveVoiceCapability() {
    return this.liveVoice.getLiveVoiceCapability();
  }

  private handleLiveAudioUpgrade(
    request: Request,
    server: ReturnType<typeof Bun.serve<LiveAudioSocketData>>,
    sessionId: string,
    callId: string,
  ): Response {
    return this.liveVoice.handleAudioUpgrade(request, server, sessionId, callId);
  }

  private async handleCreateLiveCall(
    sessionId: string,
    request: Request,
    deviceId: string,
  ): Promise<Response> {
    return this.liveVoice.handleCreateCall(sessionId, request, deviceId);
  }

  private async handleStageLiveCallContext(
    sessionId: string,
    callId: string,
    request: Request,
    deviceId: string,
  ): Promise<Response> {
    return this.liveVoice.handleStageContext(sessionId, callId, request, deviceId);
  }

  private async handleUnstageLiveCallContext(
    sessionId: string,
    callId: string,
    stagedId: string,
  ): Promise<Response> {
    return this.liveVoice.handleUnstageContext(sessionId, callId, stagedId);
  }

  private async handleUpdateLiveCallComposerPresence(
    sessionId: string,
    callId: string,
    request: Request,
  ): Promise<Response> {
    return this.liveVoice.handleUpdateComposerPresence(sessionId, callId, request);
  }

  private async handleEndLiveCall(sessionId: string, callId: string): Promise<Response> {
    return this.liveVoice.handleEndCall(sessionId, callId);
  }
}
