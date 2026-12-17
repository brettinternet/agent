import type { Database } from "bun:sqlite";
import type { UserInput } from "@earendil-works/pi-durable";
import {
  type ApprovalOption,
  type ApprovalRequest,
  type ApprovalResolutionItem,
  type ApprovalResolutionResult,
  attachmentMimeToArtifactKind,
  type BusyMode,
  type CommandInfo,
  DevicePresenceRequestSchema,
  type DevicePresenceResponse,
  type ErrorCode,
  HistoryQuerySchema,
  type InfoResponse,
  MessageFeedbackRequestSchema,
  type MessageFeedbackResponse,
  type MessagePart,
  PushSubscriptionRequestSchema,
  type PushSubscriptionResponse,
  type QuestionRequest,
  ReadCursorRequestSchema,
  ResolveApprovalsRequestSchema,
  type Scope,
  ScopeSchema,
  SendMessageRequestSchema,
  type SendMessageResponse,
  StopRequestSchema,
  type StopResponse,
  USP_BASE_PATH,
  USP_PROTOCOL_VERSION,
} from "@unharness/protocol";
import {
  buildClearCookieHeader,
  buildRefreshCookieHeader,
  buildSessionCookieHeader,
  constantTimeEqual,
  createStaticBundleHandler,
  DevicePresenceRegistry,
  type DeviceRecord,
  DeviceRegistry,
  type DeviceStore,
  formatPairingUrl,
  IdempotencyStore,
  jsonResponse,
  type MintedPairingCode,
  type MintPairingCodeOptions,
  type PairingCodeRecord,
  type PairingCodeStore,
  PushDispatcher,
  type PushSubscriptionRecord,
  PushSubscriptionRegistry,
  type PushSubscriptionStore,
  type PushTransport,
  problemResponse,
  randomBase64Url,
  type SessionEventLog,
  type StaticBundleHandler,
  UspSessionHub,
  validateCookieOrigin,
  validateVapidSubject,
} from "@unharness/protocol/server";
import { formatHttpEtag } from "../artifacts/store.ts";
import {
  type MessagePart as BusMessagePart,
  DEFAULT_SESSION_ID,
  type SessionEvent,
} from "../events/types.ts";
import { ProactiveFeedbackStore } from "../feedback/store.ts";
import type { ApprovalRecord } from "../policy/gate.ts";
import type { QuestionRecord } from "../questions/store.ts";
import type { AgentService } from "../service.ts";
import { handleSlashCommand } from "./commands.ts";
import {
  ACCEPTED_ATTACHMENT_TYPES,
  AttachmentError,
  composeAttachmentUserInput,
  type MediaProcessorDeps,
  type PreparedAttachment,
  prepareAttachment,
} from "./media.ts";
import {
  type AudioBufferInput,
  DEFAULT_MAX_AUDIO_BYTES,
  normalizeAudioMimeType,
  transcribeAudioBuffer,
  type VoiceConfig,
  type VoiceTranscriberDeps,
  VoiceTranscriptionError,
} from "./voice.ts";
import { createWebPushTransport, loadOrCreateVapidKeys } from "./web-push.ts";

class UspProblemError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    readonly detail: string,
  ) {
    super(detail);
  }
}

function questionRecordToUspRequest(record: QuestionRecord): QuestionRequest {
  return {
    session_id: record.sessionId,
    question_id: record.id,
    prompt: record.prompt,
    options: record.options.map((opt) => ({ id: opt.id, label: opt.label })),
    allow_text: record.allowText,
    ...(record.expiresAt !== null ? { expires_at: new Date(record.expiresAt).toISOString() } : {}),
    ...(record.runId ? { run_id: record.runId } : {}),
  };
}

/**
 * Host slash commands exposed in `GET /usp/v1/info`.
 *
 * Intentionally excludes `/approve`, `/deny`, and `/approvals`: per USP §4–5,
 * approvals MUST only resolve through `POST /usp/v1/approvals/resolve` with an
 * echoed `action_hash`.
 */
export const UNHARNESS_COMMANDS: readonly CommandInfo[] = [
  {
    name: "status",
    description: "Show model, deep worker, context, Watch hosts, Herdr, and approvals",
  },
  {
    name: "deep",
    description: "Run a task directly on the deep-reasoning background worker",
    args_hint: "<request>",
  },
  {
    name: "think",
    description: "Show or change root thinking effort",
    args_hint: "[off|minimal|low|medium|high|xhigh|max]",
  },
  {
    name: "new",
    description: "Start a fresh conversation thread",
    args_hint: "[handoff note]",
  },
  {
    name: "compact",
    description: "Summarize older turns to shrink active context",
    args_hint: "[instructions]",
  },
  {
    name: "usage",
    description: "Show token usage and estimated spend",
  },
  {
    name: "schedules",
    description: "List or manage recurring schedules",
    args_hint: "[all | pause|resume|run|delete <id>]",
  },
  {
    name: "ack",
    description: "Acknowledge active escalation alerts",
    args_hint: "[id|all]",
  },
  {
    name: "stop",
    description: "Abort active run",
    args_hint: "[all]",
  },
];

const UNHARNESS_COMMAND_NAMES = new Set(UNHARNESS_COMMANDS.map((cmd) => cmd.name));

const APPROVAL_OPTIONS: readonly ApprovalOption[] = [
  { id: "approve", label: "Approve", kind: "allow_once" },
  { id: "deny", label: "Deny", kind: "reject_once" },
];

const MAX_JSON_OVERHEAD_BYTES = 128 * 1024;
const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
const DEFAULT_PAIR_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_PAIR_RATE_LIMIT_PER_IP = 10;
const DEFAULT_PAIR_RATE_LIMIT_GLOBAL = 300;
const MAX_TRACKED_RATE_LIMIT_IPS = 1_000;
const ARTIFACT_CACHE_CONTROL = "private, max-age=3600, must-revalidate";

interface DeviceRow {
  device_id: string;
  device_name: string;
  token_hash: string;
  scopes_json: string;
  credential: "cookie" | "bearer";
  created_at: string;
  last_seen_at: string | null;
  revoked_at: string | null;
}

interface PairingCodeRow {
  code_hash: string;
  scopes_json: string;
  expires_at_ms: number;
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
        token_hash TEXT NOT NULL,
        scopes_json TEXT NOT NULL,
        credential TEXT NOT NULL,
        created_at TEXT NOT NULL,
        last_seen_at TEXT,
        revoked_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_usp_devices_active
        ON usp_devices (revoked_at);
    `);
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

  save(record: DeviceRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO usp_devices (
           device_id, device_name, token_hash, scopes_json,
           credential, created_at, last_seen_at, revoked_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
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

  get(deviceId: string): DeviceRecord | null {
    const row = this.db
      .prepare("SELECT * FROM usp_devices WHERE device_id = ?")
      .get(deviceId) as DeviceRow | null;
    return row ? this.rowToRecord(row) : null;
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

  constructor(db: Database) {
    this.db = db;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usp_pairing_codes (
        code_hash TEXT PRIMARY KEY,
        scopes_json TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        created_at_ms INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_usp_pairing_codes_expires
        ON usp_pairing_codes (expires_at_ms);
    `);
  }

  save(record: PairingCodeRecord): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO usp_pairing_codes (code_hash, scopes_json, expires_at_ms, created_at_ms)
         VALUES (?, ?, ?, ?)`,
      )
      .run(record.code_hash, JSON.stringify([...record.scopes]), record.expires_at_ms, Date.now());
  }

  /** Atomically locates and consumes a matching pairing code hash in constant time. */
  consume(codeHash: string): PairingCodeRecord | null {
    if (!codeHash) return null;

    const tx = this.db.transaction((): PairingCodeRecord | null => {
      const rows = this.db
        .prepare("SELECT code_hash, scopes_json, expires_at_ms FROM usp_pairing_codes")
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

class SlidingWindowPairRateLimiter {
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

interface QueuedFollowUp {
  messageId: string;
  requestId: string;
  content: UserInput;
}

const MAX_TRACKED_MESSAGE_META = 2_000;
const MAX_FEEDBACK_BODY_BYTES = 4 * 1024;

interface AssistantMessageMeta {
  readonly origin: string;
  readonly source?: string;
  readonly excerpt: string;
}

export interface UnharnessChannelOptions {
  service: AgentService;
  bind?: string;
  port?: number;
  backendId?: string;
  displayName?: string;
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
  transcribeBuffer?: (input: AudioBufferInput) => Promise<string>;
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
  /** Durable feedback store (defaults to one backed by the service `appDb`). */
  feedbackStore?: ProactiveFeedbackStore;
  /** Explicitly enable or disable Web Push (auto-enabled when a valid VAPID subject is available). */
  pushEnabled?: boolean;
  now?: () => number;
}

function parseSlashCommandText(text: string): { name: string; args: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const match = /^\/([a-zA-Z0-9_-]+)(?:\s+([\s\S]*))?$/.exec(trimmed);
  if (!match?.[1]) return null;
  const name = match[1].toLowerCase();
  if (!UNHARNESS_COMMAND_NAMES.has(name)) return null;
  return { name, args: (match[2] ?? "").trim() };
}

function parseArgsObject(argsJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(argsJson) as unknown;
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to empty object if malformed.
  }
  return {};
}

function approvalRecordToUspRequest(record: ApprovalRecord, runId?: string): ApprovalRequest {
  const request: ApprovalRequest = {
    session_id: DEFAULT_SESSION_ID,
    approval_id: record.id,
    tool_name: record.toolName,
    args: parseArgsObject(record.argsJson),
    action_hash: record.actionHash,
    title: record.title || record.summary,
    risk:
      record.warnings.length > 0 || record.summary.startsWith("CROSS-HOST WARNING")
        ? "high"
        : "normal",
    warnings: [...record.warnings],
    expires_at: new Date(record.expiresAt).toISOString(),
    options: APPROVAL_OPTIONS.map((opt) => ({ ...opt })),
  };
  if (record.hostBadge) {
    request.host_badge = record.hostBadge;
  }
  if (runId) {
    request.run_id = runId;
  }
  return request;
}

function isPrivateOrLoopbackIp(raw: string): boolean {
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

function normalizeExactOrigin(raw: string): string | null {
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

export function stripMarkdownForPreview(input: string): string {
  let out = input.replace(/\r\n?/g, "\n");
  // Collapse <details><summary>Title</summary>...</details> to just its summary label.
  out = out.replace(
    /<details(?:\s[^>]*)?>\s*(?:<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary\s*>)?[\s\S]*?<\/details\s*>/gi,
    (_m, summary: string | undefined) => (summary?.trim() ? ` ${summary.trim()} ` : " "),
  );
  // Unwrap <copy ...>...</copy> tags while preserving inner text.
  out = out.replace(/<\/?copy(?:\s[^>]*)?>/gi, " ");
  // Strip fenced code markers while keeping any brief body text.
  out = out.replace(/```[a-zA-Z0-9_+-]*\n?/g, " ");
  // Replace Markdown links `[label](url)` with `label`.
  out = out.replace(/!?\[([^\]\n]+)\]\([^)\s]+\)/g, "$1");
  // Strip ATX heading markers, blockquote markers, and bullet markers.
  out = out.replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]?|[-*+][ \t]+)/gm, "");
  // Strip inline code backticks, bold/italic asterisks/underscores, and strikethrough.
  out = out
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\*\*\*([^*\n]+)\*\*\*/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/(^|[\s(])\*([^*\n]+)\*(?=$|[\s).,!?:;])/g, "$1$2")
    .replace(/___([^_\n]+)___/g, "$1")
    .replace(/__([^_\n]+)__/g, "$1")
    .replace(/~~([^~\n]+)~~/g, "$1");
  return out.replace(/\s+/g, " ").trim();
}

function extractMessagePreviewText(
  parts: readonly MessagePart[],
  resolveArtifactPreview?: (artifactId: string) => string | null,
): string {
  const chunks: string[] = [];
  for (const part of parts) {
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
      const cleaned = stripMarkdownForPreview(part.text);
      if (cleaned) {
        chunks.push(cleaned);
      }
    }
  }
  if (chunks.length > 0) return chunks.join(" ").trim();
  if (resolveArtifactPreview) {
    for (const part of parts) {
      if (part.type === "artifact" && typeof part.artifact_id === "string") {
        const preview = resolveArtifactPreview(part.artifact_id);
        if (preview) chunks.push(preview);
      }
    }
  }
  return chunks.join(" ").trim();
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
  private readonly defaultBusyMode: BusyMode;
  private readonly maxAttachmentBytes: number;
  private readonly publicOrigin: string | null;
  private readonly configuredAllowedOrigins: readonly string[];
  private readonly trustProxy: boolean;
  private readonly trustCloudflareHeaders: boolean;
  private readonly keepaliveIntervalMs?: number;
  private readonly voiceConfig?: VoiceConfig;
  private readonly voiceDeps?: VoiceTranscriberDeps;
  private readonly transcribeBuffer?: (input: AudioBufferInput) => Promise<string>;
  private readonly mediaDeps?: MediaProcessorDeps;
  private readonly now: () => number;
  private readonly messageFeedbackEnabled: boolean;
  private readonly feedbackStore: ProactiveFeedbackStore;
  private readonly assistantMessageMeta = new Map<string, AssistantMessageMeta>();

  private readonly deviceStore: SqliteDeviceStore;
  private readonly pairingStore: SqlitePairingCodeStore;
  readonly devices: DeviceRegistry;
  private readonly pushStore: SqlitePushSubscriptionStore;
  readonly pushRegistry: PushSubscriptionRegistry;
  readonly presenceRegistry: DevicePresenceRegistry;
  private readonly pushDispatcher: PushDispatcher | null;
  private readonly vapidPublicKey: string | null;
  private readonly pairRateLimiter: SlidingWindowPairRateLimiter;
  private readonly idempotency: IdempotencyStore;
  readonly hub: UspSessionHub;
  private readonly mainSession: SessionEventLog;
  private readonly staticBundleHandler: StaticBundleHandler | null;

  private server: ReturnType<typeof Bun.serve> | null = null;
  private unsubscribeEvents: (() => void) | null = null;
  private readonly queuedMessages: QueuedFollowUp[] = [];
  private readonly emittedUspRequestIds = new Set<string>();
  private readonly locallyResolvedApprovals = new Set<string>();
  private readonly knownApprovalIds = new Set<string>();
  private readonly knownQuestionIds = new Set<string>();
  private pendingRunStart = false;
  private hydrated = false;

  constructor(options: UnharnessChannelOptions) {
    this.service = options.service;
    this.bind = options.bind ?? "127.0.0.1";
    this.requestedPort = options.port ?? 4174;
    this.backendId = options.backendId ?? "personal-agent";
    this.displayName = options.displayName ?? "Personal Assistant";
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
    this.voiceConfig = options.voiceConfig;
    this.voiceDeps = options.voiceDeps;
    this.transcribeBuffer = options.transcribeBuffer;
    this.mediaDeps = options.mediaDeps;
    this.now = options.now ?? Date.now;
    this.messageFeedbackEnabled = options.messageFeedback ?? true;

    const db = this.service.store.appDb;
    this.feedbackStore = options.feedbackStore ?? new ProactiveFeedbackStore(db, { now: this.now });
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

    this.idempotency = new IdempotencyStore({ now: this.now });
    this.hub = new UspSessionHub({ now: this.now });

    const busMeta = this.service.events.getMeta(DEFAULT_SESSION_ID);
    this.mainSession = this.hub.createSession({
      id: DEFAULT_SESSION_ID,
      title: this.displayName,
      default: true,
      epoch: busMeta.epoch,
      ...(busMeta.prunedThroughSeq > 0 ? { initialLastSeq: busMeta.prunedThroughSeq } : {}),
    });

    this.staticBundleHandler = options.staticDir?.trim()
      ? createStaticBundleHandler({ rootDir: options.staticDir.trim() })
      : null;

    this.hydrateFromBusAndPolicy();
    this.hydrated = true;
    this.unsubscribeEvents = this.service.events.subscribeSession(DEFAULT_SESSION_ID, (event) => {
      this.handleBusEvent(event);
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

  private isVoiceSttEnabled(): boolean {
    return Boolean(this.transcribeBuffer || this.voiceConfig?.enabled);
  }

  private getAttentionBadgeCount(): number {
    return (
      this.mainSession.getPendingApprovals().length + this.mainSession.getOpenQuestions().length
    );
  }

  private dispatchApprovalPush(request: ApprovalRequest): void {
    if (!this.hydrated || !this.pushDispatcher) return;
    const badge = this.getAttentionBadgeCount();
    const hostSuffix = request.host_badge ? ` (${request.host_badge})` : "";
    void this.pushDispatcher
      .sendDoorbell({
        kind: "approval",
        session_id: DEFAULT_SESSION_ID,
        target_id: request.approval_id,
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

  private dispatchQuestionPush(request: QuestionRequest): void {
    if (!this.hydrated || !this.pushDispatcher) return;
    const badge = this.getAttentionBadgeCount();
    void this.pushDispatcher
      .sendDoorbell({
        kind: "question",
        session_id: DEFAULT_SESSION_ID,
        target_id: request.question_id,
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

  private trackAssistantMessage(
    messageId: string,
    origin: string,
    source: string | undefined,
    parts: readonly MessagePart[],
  ): void {
    if (this.assistantMessageMeta.size >= MAX_TRACKED_MESSAGE_META) {
      const oldest = this.assistantMessageMeta.keys().next().value;
      if (oldest !== undefined) this.assistantMessageMeta.delete(oldest);
    }
    this.assistantMessageMeta.set(messageId, {
      origin,
      ...(source ? { source } : {}),
      excerpt: this.previewText(parts),
    });
  }

  private dispatchMessagePush(
    messageId: string,
    origin: "proactive" | "schedule",
    parts: readonly MessagePart[],
    options?: { urgency?: "low" | "normal" | "high"; tag?: string },
  ): void {
    if (!this.hydrated || !this.pushDispatcher) return;
    const badge = this.getAttentionBadgeCount();
    const previewBody = this.previewText(parts) || "New message";
    const urgency = options?.urgency ?? (origin === "proactive" ? "high" : "normal");
    const rawTag = options?.tag?.trim();
    const tag =
      rawTag && rawTag.length <= 128 && /^[A-Za-z0-9._:/-]+$/.test(rawTag) ? rawTag : undefined;
    void this.pushDispatcher
      .sendDoorbell({
        kind: "message",
        session_id: DEFAULT_SESSION_ID,
        target_id: messageId,
        urgency,
        ...(tag ? { tag } : {}),
        badge,
        preview: {
          title: origin === "schedule" ? `Scheduled · ${this.displayName}` : this.displayName,
          body: previewBody,
        },
      })
      .catch((error) => {
        console.error("[unharness] message push dispatch failed:", error);
      });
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

  private loadPersistedReadSeq(epoch: string): number {
    const row = this.service.store.appDb
      .prepare("SELECT epoch, read_seq FROM usp_session_state WHERE session_id = ?")
      .get(DEFAULT_SESSION_ID) as { epoch: string; read_seq: number } | null;
    if (!row || row.epoch !== epoch) return 0;
    return Math.max(0, row.read_seq);
  }

  private persistReadSeq(readSeq: number): void {
    this.service.store.appDb
      .prepare(
        `INSERT OR REPLACE INTO usp_session_state (session_id, epoch, read_seq, updated_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(DEFAULT_SESSION_ID, this.mainSession.getEpoch(), readSeq, this.now());
  }

  private hydrateFromBusAndPolicy(): void {
    const replayed = this.service.events.replay(DEFAULT_SESSION_ID, 0, 2000);
    for (const ev of replayed.events) {
      this.handleBusEvent(ev);
    }
    this.syncPendingApprovals();
    this.syncOpenQuestions();
    const persistedReadSeq = this.loadPersistedReadSeq(this.mainSession.getEpoch());
    if (persistedReadSeq > 0) {
      this.mainSession.advanceReadCursor(persistedReadSeq);
    }
  }

  /**
   * Ensures any pending `PolicyGate` approvals (including those persisted before
   * startup or created directly via `policy.requestApproval`) are present in the
   * USP session log and `GET /attention`.
   */
  syncPendingApprovals(): void {
    const pending = this.service.policy.listPending(this.now());
    for (const record of pending) {
      if (this.knownApprovalIds.has(record.id)) continue;
      this.knownApprovalIds.add(record.id);
      const req = approvalRecordToUspRequest(record);
      this.mainSession.appendDurable("approval.requested", req, {
        ts: new Date(record.createdAt).toISOString(),
      });
      this.dispatchApprovalPush(req);
    }
  }

  /**
   * Ensures any open `QuestionStore` questions (including those persisted before
   * startup or created directly via `service.questions.create`) are present in the
   * USP session log and `GET /attention`.
   */
  syncOpenQuestions(): void {
    const open = this.service.questions.listOpen(DEFAULT_SESSION_ID, this.now());
    for (const record of open) {
      if (this.knownQuestionIds.has(record.id)) continue;
      this.knownQuestionIds.add(record.id);
      const req = questionRecordToUspRequest(record);
      this.mainSession.appendDurable("question.requested", req, {
        ts: new Date(record.createdAt).toISOString(),
      });
      this.dispatchQuestionPush(req);
    }
  }

  private syncExpiredQuestions(): void {
    this.service.expireQuestions(this.now());
  }

  private syncExpiredApprovals(): void {
    const nowMs = this.now();
    for (const pending of this.mainSession.getPendingApprovals()) {
      const expiresAtMs = Date.parse(pending.expires_at);
      if (Number.isFinite(expiresAtMs) && nowMs >= expiresAtMs) {
        this.mainSession.appendDurable("approval.resolved", {
          session_id: pending.session_id,
          approval_id: pending.approval_id,
          status: "expired",
          resolved_at: new Date(nowMs).toISOString(),
        });
      }
    }
  }

  private isSessionBusy(): boolean {
    return this.pendingRunStart || this.mainSession.getActiveRuns().length > 0;
  }

  private handleBusEvent(event: SessionEvent): void {
    if (event.kind === "live") {
      switch (event.data.type) {
        case "text.delta":
          this.mainSession.emitTextDelta({
            run_id: event.data.runId,
            message_id: event.data.messageId,
            delta: event.data.delta,
          });
          break;
        case "thinking.delta":
          this.mainSession.emitThinkingDelta({
            run_id: event.data.runId,
            message_id: event.data.messageId,
            delta: event.data.delta,
          });
          break;
        case "tool.progress":
          this.mainSession.emitToolProgress({
            tool_call_id: event.data.toolCallId,
            text: event.data.text,
            ...(event.data.runId ? { run_id: event.data.runId } : {}),
          });
          break;
      }
      return;
    }

    const ts = new Date(event.ts).toISOString();
    const durableOpts = event.seq > this.mainSession.getLastSeq() ? { ts, seq: event.seq } : { ts };
    switch (event.data.type) {
      case "run.started": {
        this.pendingRunStart = false;
        this.mainSession.appendDurable(
          "run.started",
          {
            run_id: event.data.runId,
            trigger: event.data.trigger,
            ...(event.data.model ? { model: event.data.model } : {}),
          },
          durableOpts,
        );
        break;
      }
      case "run.finished": {
        this.pendingRunStart = false;
        this.mainSession.appendDurable(
          "run.finished",
          {
            run_id: event.data.runId,
            status: event.data.status,
            ...(event.data.error ? { error: event.data.error } : {}),
          },
          durableOpts,
        );
        if (event.data.status !== "stopped") {
          this.drainNextQueuedMessage();
        }
        break;
      }
      case "message.created": {
        if (
          event.data.role === "user" &&
          event.data.requestId &&
          this.emittedUspRequestIds.has(event.data.requestId)
        ) {
          this.emittedUspRequestIds.delete(event.data.requestId);
          break;
        }
        const parts: MessagePart[] = event.data.parts.map((part) =>
          part.type === "artifact"
            ? { type: "artifact", artifact_id: part.artifactId }
            : { type: part.type, text: part.text },
        );
        this.mainSession.appendDurable(
          "message.created",
          {
            message_id: event.data.messageId,
            role: event.data.role,
            origin: event.data.origin,
            ...(event.data.channel ? { channel: event.data.channel } : {}),
            ...(event.data.idempotencyKey ? { idempotency_key: event.data.idempotencyKey } : {}),
            ...(event.data.disposition ? { disposition: event.data.disposition } : {}),
            ...(event.data.replyTo ? { reply_to: event.data.replyTo } : {}),
            ...(event.data.optionId ? { option_id: event.data.optionId } : {}),
            parts,
          },
          durableOpts,
        );
        if (event.data.role === "assistant") {
          this.trackAssistantMessage(
            event.data.messageId,
            event.data.origin,
            event.data.source,
            parts,
          );
        }
        if (
          (event.data.role === "assistant" || event.data.role === "system") &&
          (event.data.origin === "proactive" || event.data.origin === "schedule")
        ) {
          this.dispatchMessagePush(event.data.messageId, event.data.origin, parts, {
            urgency: event.data.pushUrgency,
            tag: event.data.notificationTag,
          });
        }
        break;
      }
      case "message.updated": {
        this.mainSession.appendDurable(
          "message.updated",
          {
            message_id: event.data.messageId,
            status: event.data.status,
          },
          durableOpts,
        );
        break;
      }
      case "message.feedback": {
        this.mainSession.appendDurable(
          "message.feedback",
          {
            message_id: event.data.messageId,
            rating: event.data.rating,
            ...(event.data.note ? { note: event.data.note } : {}),
            ...(event.data.updatedBy ? { updated_by: event.data.updatedBy } : {}),
          },
          durableOpts,
        );
        break;
      }
      case "message.deleted": {
        this.mainSession.appendDurable(
          "message.deleted",
          {
            message_id: event.data.messageId,
          },
          durableOpts,
        );
        break;
      }
      case "tool.started": {
        this.mainSession.appendDurable(
          "tool.started",
          {
            tool_call_id: event.data.toolCallId,
            name: event.data.name,
            label: event.data.label,
            args_preview: event.data.argsPreview,
            ...(event.data.runId ? { run_id: event.data.runId } : {}),
            ...(event.data.approvalId ? { approval_id: event.data.approvalId } : {}),
            ...(event.data.subagentId ? { subagent_id: event.data.subagentId } : {}),
          },
          durableOpts,
        );
        break;
      }
      case "tool.completed": {
        this.mainSession.appendDurable(
          "tool.completed",
          {
            tool_call_id: event.data.toolCallId,
            status: event.data.status,
            summary: event.data.summary,
            ...(event.data.runId ? { run_id: event.data.runId } : {}),
            ...(event.data.approvalId ? { approval_id: event.data.approvalId } : {}),
            ...(event.data.subagentId ? { subagent_id: event.data.subagentId } : {}),
            ...(event.data.artifactId ? { artifact_id: event.data.artifactId } : {}),
          },
          durableOpts,
        );
        break;
      }
      case "subagent.started": {
        this.mainSession.appendDurable(
          "subagent.started",
          {
            run_id: event.data.runId ?? "background",
            subagent_id: event.data.subagentId,
            label: event.data.label,
            tier: event.data.tier,
            ...(event.data.model ? { model: event.data.model } : {}),
          },
          durableOpts,
        );
        break;
      }
      case "subagent.completed": {
        this.mainSession.appendDurable(
          "subagent.completed",
          {
            run_id: event.data.runId ?? "background",
            subagent_id: event.data.subagentId,
            status: event.data.status,
            summary: event.data.summary,
            ...(event.data.artifactId ? { artifact_id: event.data.artifactId } : {}),
          },
          durableOpts,
        );
        break;
      }
      case "artifact.created": {
        this.mainSession.appendDurable(
          "artifact.created",
          {
            artifact_id: event.data.artifactId,
            ...(event.data.messageId ? { message_id: event.data.messageId } : {}),
            ...(event.data.runId ? { run_id: event.data.runId } : {}),
            kind: event.data.kind,
            title: event.data.title,
            mime_type: event.data.mimeType,
            byte_size: event.data.byteSize,
            ...(event.data.inlinePreview !== undefined
              ? { inline_preview: event.data.inlinePreview }
              : {}),
            ...(event.data.draft ? { draft: event.data.draft } : {}),
          },
          durableOpts,
        );
        break;
      }
      case "approval.requested": {
        if (this.knownApprovalIds.has(event.data.approvalId)) break;
        this.knownApprovalIds.add(event.data.approvalId);
        const policyRecord = this.service.policy.get(event.data.approvalId);
        const request: ApprovalRequest = policyRecord
          ? approvalRecordToUspRequest(policyRecord, event.data.runId)
          : {
              session_id: event.data.sessionId,
              approval_id: event.data.approvalId,
              tool_name: event.data.toolName,
              args: parseArgsObject(event.data.argsJson),
              action_hash: event.data.actionHash,
              title: event.data.title,
              risk: event.data.risk,
              ...(event.data.hostBadge ? { host_badge: event.data.hostBadge } : {}),
              warnings: [...(event.data.warnings ?? [])],
              expires_at: new Date(event.data.expiresAt).toISOString(),
              options: APPROVAL_OPTIONS.map((opt) => ({ ...opt })),
              ...(event.data.runId ? { run_id: event.data.runId } : {}),
            };
        this.mainSession.appendDurable("approval.requested", request, durableOpts);
        this.dispatchApprovalPush(request);
        break;
      }
      case "approval.resolved": {
        if (this.locallyResolvedApprovals.has(event.data.approvalId)) {
          this.locallyResolvedApprovals.delete(event.data.approvalId);
          break;
        }
        const status = event.data.decision === "expired" ? "expired" : "resolved";
        this.mainSession.appendDurable(
          "approval.resolved",
          {
            session_id: event.data.sessionId,
            approval_id: event.data.approvalId,
            status,
            ...(status === "resolved"
              ? { option_id: event.data.decision === "approved" ? "approve" : "deny" }
              : {}),
            resolved_at: new Date(event.data.resolvedAt).toISOString(),
          },
          durableOpts,
        );
        break;
      }
      case "question.requested": {
        if (this.knownQuestionIds.has(event.data.questionId)) break;
        this.knownQuestionIds.add(event.data.questionId);
        const request: QuestionRequest = {
          session_id: event.data.sessionId,
          question_id: event.data.questionId,
          prompt: event.data.prompt,
          options: event.data.options.map((opt) => ({ id: opt.id, label: opt.label })),
          allow_text: event.data.allowText,
          ...(event.data.expiresAt !== undefined
            ? { expires_at: new Date(event.data.expiresAt).toISOString() }
            : {}),
          ...(event.data.runId ? { run_id: event.data.runId } : {}),
        };
        this.mainSession.appendDurable("question.requested", request, durableOpts);
        this.dispatchQuestionPush(request);
        break;
      }
      case "question.resolved": {
        this.mainSession.appendDurable(
          "question.resolved",
          {
            session_id: event.data.sessionId,
            question_id: event.data.questionId,
            status: event.data.status,
            ...(event.data.answerMessageId
              ? { answer_message_id: event.data.answerMessageId }
              : {}),
            ...(event.data.resolvedBy ? { resolved_by: event.data.resolvedBy } : {}),
          },
          durableOpts,
        );
        break;
      }
      case "marker.created": {
        this.mainSession.appendDurable(
          "marker.created",
          {
            marker_id: event.data.markerId,
            kind: event.data.kind,
            ...(event.data.label ? { label: event.data.label } : {}),
          },
          durableOpts,
        );
        break;
      }
    }
  }

  private drainNextQueuedMessage(): void {
    if (this.isSessionBusy()) return;
    const next = this.queuedMessages.shift();
    if (!next) return;

    this.pendingRunStart = true;
    this.service.events.emitDurable(
      {
        type: "message.updated",
        messageId: next.messageId,
        status: "started",
      },
      DEFAULT_SESSION_ID,
    );

    void this.service
      .submit(next.requestId, next.content, "followUp", { conversational: true })
      .then((submission) => this.service.waitForReply(submission))
      .catch(() => {
        this.pendingRunStart = false;
      });
  }

  private async stopActiveRun(): Promise<void> {
    this.pendingRunStart = false;
    await this.service.stop(false);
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

  get url(): string {
    const port = this.server?.port ?? this.requestedPort;
    return `http://${this.bind}:${port}`;
  }

  get port(): number {
    return this.server?.port ?? this.requestedPort;
  }

  /** Mint a single-use expiring 256-bit pairing code (stored hashed in SQLite via `DeviceRegistry`). */
  async mintPairingCode(options: MintPairingCodeOptions = {}): Promise<MintedPairingCode> {
    return this.devices.mintPairingCode({ ...options, now: options.now ?? this.now() });
  }

  /** Mint a full `#pair=<code>` pairing URL using `publicOrigin` or the local server URL. */
  async mintPairingUrl(options: MintPairingCodeOptions = {}): Promise<{
    url: string;
    minted: MintedPairingCode;
  }> {
    const minted = await this.mintPairingCode(options);
    const base = this.publicOrigin ?? this.url;
    return { url: formatPairingUrl(base, minted.code), minted };
  }

  start(): void {
    if (this.server) return;
    this.server = Bun.serve({
      hostname: this.bind,
      port: this.requestedPort,
      idleTimeout: 120,
      fetch: (request) => this.handleRequest(request),
    });
  }

  async stop(): Promise<void> {
    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = null;
    }
    this.hub.closeAllStreams();
    if (this.server) {
      await this.server.stop(true);
      this.server = null;
    }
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

    const allowedOrigins = this.getAllowedOrigins();

    if (method === "GET" && subPath === "/info") {
      const auth = await this.devices.authenticateRequest(request, { allowedOrigins });
      if (!auth.ok) return auth.response();
      const refreshCookie =
        auth.authMode === "cookie"
          ? buildRefreshCookieHeader(request, { secure: this.isSecureRequest(request) })
          : null;
      return this.handleInfo(auth.device.scopes, refreshCookie);
    }

    if (method === "DELETE" && subPath === "/devices/current") {
      const auth = await this.devices.authenticateRequest(request, { allowedOrigins });
      if (!auth.ok) return auth.response();
      this.revokeDevice(auth.device.device_id);
      const headers: Record<string, string> = {};
      if (auth.authMode === "cookie") {
        headers["set-cookie"] = buildClearCookieHeader({ secure: this.isSecureRequest(request) });
      }
      return new Response(null, { status: 204, headers });
    }

    if (method === "GET" && subPath === "/sessions") {
      const auth = await this.devices.authenticateRequest(request, {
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
      const auth = await this.devices.authenticateRequest(request, {
        requiredScope: "send",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return problemResponse(501, "capability_unsupported", {
        detail: "This backend does not support creating additional sessions",
      });
    }

    if (method === "GET" && subPath === "/attention") {
      const auth = await this.devices.authenticateRequest(request, {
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
      const auth = await this.devices.authenticateRequest(request, {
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
      const auth = await this.devices.authenticateRequest(request, {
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

    const messageDeleteMatch = /^\/sessions\/([^/]+)\/messages\/([^/]+)$/.exec(subPath);
    if (method === "DELETE" && messageDeleteMatch?.[1] && messageDeleteMatch[2]) {
      const auth = await this.devices.authenticateRequest(request, {
        requiredScopes: ["read", "send"],
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();

      const sessionId = decodeURIComponent(messageDeleteMatch[1]);
      if (sessionId !== DEFAULT_SESSION_ID) {
        return problemResponse(404, "not_found", {
          detail: `Session "${sessionId}" not found`,
        });
      }

      return this.handleDeleteMessage(decodeURIComponent(messageDeleteMatch[2]));
    }

    const sessionOptionsMatch = /^\/sessions\/([^/]+)\/options(?:\/([^/]+))?$/.exec(subPath);
    if (sessionOptionsMatch?.[1]) {
      const hasOptionId = Boolean(sessionOptionsMatch[2]);
      if ((method === "GET" && !hasOptionId) || (method === "PUT" && hasOptionId)) {
        const auth = await this.devices.authenticateRequest(request, {
          requiredScope: method === "GET" ? "read" : "send",
          allowedOrigins,
        });
        if (!auth.ok) return auth.response();
        return problemResponse(501, "capability_unsupported", {
          detail: "This backend does not support session options",
        });
      }
    }

    const sessionMatch = /^\/sessions\/([^/]+)\/(events|history|messages|read|stop)$/.exec(subPath);
    if (sessionMatch?.[1] && sessionMatch[2]) {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const action = sessionMatch[2];

      const requiredScope: Scope =
        action === "events" || action === "history" || action === "read" ? "read" : "send";
      const auth = await this.devices.authenticateRequest(request, {
        requiredScope,
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();

      if (sessionId !== DEFAULT_SESSION_ID) {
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
        return this.handleHistory(url);
      }

      if (method === "POST" && action === "messages") {
        return this.handleSendMessage(request, auth.device.device_id);
      }

      if (method === "POST" && action === "read") {
        return this.handleReadCursor(request);
      }

      if (method === "POST" && action === "stop") {
        return this.handleStop(request, auth.device.device_id);
      }
    }

    if (method === "POST" && subPath === "/approvals/resolve") {
      const auth = await this.devices.authenticateRequest(request, {
        requiredScope: "approve",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleResolveApprovals(request, auth.device.device_id);
    }

    const artifactMatch = /^\/artifacts\/([^/]+)$/.exec(subPath);
    if (method === "GET" && artifactMatch?.[1]) {
      const auth = await this.devices.authenticateRequest(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleArtifact(request, decodeURIComponent(artifactMatch[1]));
    }

    if (method === "POST" && subPath === "/transcribe") {
      const auth = await this.devices.authenticateRequest(request, {
        requiredScope: "send",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleTranscribe(request);
    }

    if (method === "POST" && subPath === "/presence") {
      const auth = await this.devices.authenticateRequest(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handlePresence(request, auth.device.device_id);
    }

    if (method === "POST" && subPath === "/push/subscriptions") {
      const auth = await this.devices.authenticateRequest(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handlePushRegister(request, auth.device.device_id);
    }

    const pushDeleteMatch = /^\/push\/subscriptions\/([^/]+)$/.exec(subPath);
    if (method === "DELETE" && pushDeleteMatch?.[1]) {
      const auth = await this.devices.authenticateRequest(request, {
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
    const auth = await this.devices.authenticateRequest(request, { allowedOrigins });
    if (!auth.ok) return auth.response();
    return problemResponse(404, "not_found", { detail: `Unknown USP route: ${method} ${subPath}` });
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

    const regResult = await this.devices.exchangePairingCode(rawBody, { now: nowMs });
    if (!regResult.ok) {
      console.warn(
        `[unharness] pairing rejected status=${regResult.status} code=${regResult.problem.code} ip=${clientIp}`,
      );
      return problemResponse(regResult.status, regResult.problem.code, {
        title: regResult.problem.title,
        detail: regResult.problem.detail,
      });
    }

    if (regResult.device.credential === "cookie") {
      const secure = this.isSecureRequest(request);
      return jsonResponse(regResult.response, 200, {
        "set-cookie": buildSessionCookieHeader(regResult.token, { secure }),
      });
    }

    return jsonResponse(regResult.response, 200);
  }

  private handleInfo(scopes: readonly Scope[], refreshCookie: string | null = null): Response {
    const info: InfoResponse = {
      protocol: USP_PROTOCOL_VERSION,
      backend_id: this.backendId,
      display_name: this.displayName,
      default_busy_mode: this.defaultBusyMode,
      max_attachment_bytes: this.maxAttachmentBytes,
      accepted_attachment_types: [...ACCEPTED_ATTACHMENT_TYPES],
      scopes: [...scopes],
      commands: UNHARNESS_COMMANDS.map((cmd) => ({ ...cmd })),
      capabilities: {
        create_session: false,
        delete_message: true,
        steer: true,
        follow_up: true,
        stop: true,
        approvals: true,
        batch_approvals: true,
        questions: true,
        message_feedback: this.messageFeedbackEnabled,
        artifacts: true,
        voice_stt: this.isVoiceSttEnabled(),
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

  private async handleArtifact(request: Request, artifactId: string): Promise<Response> {
    let result: Awaited<ReturnType<AgentService["artifacts"]["read"]>>;
    try {
      result = await this.service.artifacts.read(artifactId, {
        ifNoneMatch: request.headers.get("if-none-match"),
      });
    } catch {
      return problemResponse(404, "not_found", {
        detail: `Artifact "${artifactId}" not found`,
      });
    }

    if (!result) {
      return problemResponse(404, "not_found", {
        detail: `Artifact "${artifactId}" not found or expired`,
      });
    }

    const baseHeaders = {
      etag: formatHttpEtag(result.etag),
      "cache-control": ARTIFACT_CACHE_CONTROL,
      "x-content-type-options": "nosniff",
    };

    if (result.notModified) {
      return new Response(null, { status: 304, headers: baseHeaders });
    }

    return new Response(new Uint8Array(result.data), {
      status: 200,
      headers: {
        ...baseHeaders,
        "content-type": result.record.mimeType,
        "content-length": String(result.data.byteLength),
      },
    });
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

  private handleHistory(url: URL): Response {
    const rawBefore = url.searchParams.get("before_seq");
    const rawLimit = url.searchParams.get("limit");
    const candidate: Record<string, unknown> = {};
    if (rawBefore !== null) candidate.before_seq = Number(rawBefore);
    if (rawLimit !== null) candidate.limit = Number(rawLimit);

    const parsed = HistoryQuerySchema.safeParse(candidate);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: "Invalid history query parameters",
      });
    }
    return jsonResponse(this.mainSession.getHistory(parsed.data));
  }

  private async handleSendMessage(request: Request, deviceId: string): Promise<Response> {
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
    if (req.option_id !== undefined && req.reply_to === undefined) {
      return problemResponse(400, "invalid_request", {
        detail: "reply_to is required when option_id is provided",
      });
    }

    const isQuestionAnswer = req.reply_to !== undefined;
    const rawText = req.text ?? "";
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
          sessionId: DEFAULT_SESSION_ID,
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
          DEFAULT_SESSION_ID,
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
          route: `POST /sessions/${DEFAULT_SESSION_ID}/messages`,
          idempotencyKey: req.idempotency_key,
        },
        req,
        async () => {
          if (req.reply_to !== undefined) {
            const questionId = req.reply_to;
            const messageId = `msg_u_${randomBase64Url(8)}`;
            const answerResult = this.service.questions.answer(questionId, {
              sessionId: DEFAULT_SESSION_ID,
              optionId: req.option_id,
              text: req.text,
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
                    `Question "${questionId}" was not found in session "${DEFAULT_SESSION_ID}"`,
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
                    `Option "${req.option_id ?? ""}" is not valid for question "${questionId}"`,
                  );
                case "option_required":
                  throw new UspProblemError(
                    400,
                    "invalid_request",
                    `Question "${questionId}" requires selecting a valid option_id`,
                  );
                case "empty_answer":
                  throw new UspProblemError(
                    400,
                    "invalid_request",
                    "Question answer must include text, a valid option_id, or an attachment",
                  );
              }
            }

            const answerText = answerResult.answerText;
            const matchedOption = answerResult.matchedOption;
            const attachmentParts = await storeAttachmentArtifacts(messageId);
            const busUserParts: Array<
              { type: "text"; text: string } | { type: "artifact"; artifactId: string }
            > = [
              ...(answerText ? [{ type: "text" as const, text: answerText }] : []),
              ...attachmentParts,
            ];
            if (busUserParts.length === 0) {
              busUserParts.push({ type: "text", text: "[Attachment]" });
            }
            const requestId = `usp:${messageId}`;
            const llmText = `[Answer to question ${questionId}${matchedOption ? ` (option: ${matchedOption.id})` : ""}]: ${answerText || "[Attachment]"}`;
            const content = composeAttachmentUserInput(
              llmText,
              decodedAttachments.map((item) => item.prepared),
            );
            const busy = this.isSessionBusy();
            const disposition = busy ? "queued" : "started";

            if (busy) {
              this.queuedMessages.push({ messageId, requestId, content });
            } else {
              this.pendingRunStart = true;
            }

            this.service.events.emitDurable(
              {
                type: "message.created",
                messageId,
                role: "user",
                origin: "user",
                idempotencyKey: req.idempotency_key,
                disposition,
                replyTo: questionId,
                ...(matchedOption ? { optionId: matchedOption.id } : {}),
                parts: busUserParts,
              },
              DEFAULT_SESSION_ID,
            );

            this.service.events.emitDurable(
              {
                type: "question.resolved",
                sessionId: DEFAULT_SESSION_ID,
                questionId,
                status: "answered",
                answerMessageId: messageId,
                resolvedBy: deviceId,
              },
              DEFAULT_SESSION_ID,
            );

            if (!busy) {
              const submission = await this.service.submit(requestId, content, "followUp", {
                conversational: true,
              });
              void this.service.waitForReply(submission).catch(() => {
                this.pendingRunStart = false;
              });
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
              DEFAULT_SESSION_ID,
            );
            const reply = await handleSlashCommand(this.service, slash.name, slash.args);
            this.service.events.emitDurable(
              {
                type: "message.created",
                messageId: `msg_sys_${randomBase64Url(8)}`,
                role: "system",
                origin: "user",
                parts: [{ type: "text", text: reply ?? "Done." }],
              },
              DEFAULT_SESSION_ID,
            );
            return { message_id: messageId, disposition: "handled" };
          }

          const requestId = `usp:${messageId}`;
          const content = preparedContent ?? rawText;

          const busy = this.isSessionBusy();
          const mode: BusyMode = req.mode ?? this.defaultBusyMode;

          if (busy && mode === "follow_up") {
            this.queuedMessages.push({ messageId, requestId, content });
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
              DEFAULT_SESSION_ID,
            );
            return { message_id: messageId, disposition: "queued" };
          }

          const disposition = busy ? "steered" : "started";
          if (!busy) {
            this.pendingRunStart = true;
          }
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
            DEFAULT_SESSION_ID,
          );

          // Intentionally do NOT acknowledge Tell/Pushover escalations from POST /messages:
          // a send-only automation token must never silence escalations.
          const submission = await this.service.submit(
            requestId,
            content,
            mode === "steer" ? "steer" : "followUp",
            { conversational: true },
          );
          void this.service.waitForReply(submission).catch(() => {
            this.pendingRunStart = false;
          });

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
    if (sessionId !== DEFAULT_SESSION_ID) {
      return problemResponse(404, "not_found", { detail: `Session "${sessionId}" not found` });
    }
    const bodyResult = await this.readJsonBody(request, MAX_FEEDBACK_BODY_BYTES);
    if (!bodyResult.ok) return bodyResult.response;
    const parsed = MessageFeedbackRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", { detail: parsed.error.message });
    }

    if (this.mainSession.isMessageDeleted(messageId) || !this.mainSession.hasMessage(messageId)) {
      return problemResponse(404, "not_found", { detail: `Message "${messageId}" not found` });
    }
    if (this.mainSession.getMessageRole(messageId) !== "assistant") {
      return problemResponse(409, "invalid_request", {
        detail: "Feedback is only accepted on assistant messages",
      });
    }

    const { rating } = parsed.data;
    const note = rating === null ? "" : (parsed.data.note?.trim() ?? "");
    const meta = this.assistantMessageMeta.get(messageId);
    const stored = this.feedbackStore.setFeedback({
      messageId,
      sessionId: DEFAULT_SESSION_ID,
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
      DEFAULT_SESSION_ID,
    );
    const response: MessageFeedbackResponse = {
      message_id: messageId,
      rating,
      ...(rating !== null && note ? { note } : {}),
      updated_at: new Date(updatedAt).toISOString(),
    };
    return jsonResponse(response, 200);
  }

  private handleDeleteMessage(messageId: string): Response {
    if (this.mainSession.isMessageDeleted(messageId)) {
      return new Response(null, { status: 204 });
    }
    if (!this.mainSession.hasMessage(messageId)) {
      return problemResponse(404, "not_found", {
        detail: `Message "${messageId}" not found`,
      });
    }
    if (
      this.mainSession.isMessageActivelyQueued(messageId) ||
      this.queuedMessages.some((item) => item.messageId === messageId)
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
      DEFAULT_SESSION_ID,
    );
    return new Response(null, { status: 204 });
  }

  private async handleReadCursor(request: Request): Promise<Response> {
    const bodyResult = await this.readJsonBody(request, 16 * 1024);
    if (!bodyResult.ok) return bodyResult.response;

    const parsed = ReadCursorRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: parsed.error.message,
      });
    }

    const prevReadSeq = this.mainSession.getReadSeq();
    const readSeq = this.mainSession.advanceReadCursor(parsed.data.seq);
    if (readSeq > prevReadSeq) {
      this.persistReadSeq(readSeq);
    }
    if (parsed.data.seq > 0 && (readSeq > prevReadSeq || readSeq > 0)) {
      await this.service.acknowledgeEscalations("all", "read_cursor").catch(() => {});
    }

    return jsonResponse({ read_seq: readSeq });
  }

  private async handleStop(request: Request, deviceId: string): Promise<Response> {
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
        route: `POST /sessions/${DEFAULT_SESSION_ID}/stop`,
        idempotencyKey: req.idempotency_key,
      },
      req,
      async () => {
        if (req.target_id !== undefined) {
          const queuedIdx = this.queuedMessages.findIndex(
            (item) => item.messageId === req.target_id,
          );
          if (queuedIdx !== -1) {
            this.queuedMessages.splice(queuedIdx, 1);
            this.service.events.emitDurable(
              {
                type: "message.updated",
                messageId: req.target_id,
                status: "canceled",
              },
              DEFAULT_SESSION_ID,
            );
            return { stopped: true, target_id: req.target_id };
          }
          const matchingRun = this.mainSession
            .getActiveRuns()
            .find((run) => run.run_id === req.target_id);
          if (matchingRun) {
            await this.stopActiveRun();
            return { stopped: true, target_id: req.target_id };
          }
          return { stopped: false, target_id: req.target_id };
        }

        if (!this.isSessionBusy()) {
          return { stopped: false };
        }
        await this.stopActiveRun();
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

  private resolveOnePolicyApproval(
    item: ApprovalResolutionItem,
    deviceId: string,
    nowMs: number,
  ): { result: ApprovalResolutionResult; approvedRecord?: ApprovalRecord } {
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
        const stillPending = this.mainSession
          .getPendingApprovals()
          .some((a) => a.approval_id === item.approval_id);
        if (stillPending) {
          this.mainSession.appendDurable("approval.resolved", {
            session_id: DEFAULT_SESSION_ID,
            approval_id: item.approval_id,
            status: "expired",
            resolved_at: new Date(nowMs).toISOString(),
          });
        }
      }
      return { result: { approval_id: item.approval_id, status: res.error } };
    }

    const resolvedAt = res.approval.resolvedAt ?? nowMs;
    this.locallyResolvedApprovals.add(res.approval.id);
    this.service.events.emitDurable(
      {
        type: "approval.resolved",
        sessionId: DEFAULT_SESSION_ID,
        approvalId: res.approval.id,
        decision: optionDecision,
        resolvedAt,
      },
      DEFAULT_SESSION_ID,
    );
    this.mainSession.appendDurable("approval.resolved", {
      session_id: DEFAULT_SESSION_ID,
      approval_id: res.approval.id,
      option_id: item.option_id,
      status: "resolved",
      resolved_by: deviceId,
      resolved_at: new Date(resolvedAt).toISOString(),
    });

    return {
      result: { approval_id: item.approval_id, status: "resolved" },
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
        let anyResolved = false;

        // Resolve all items synchronously before any async side effects so concurrent
        // resolves across devices race atomically in SQLite.
        for (const item of req.resolutions) {
          const outcome = this.resolveOnePolicyApproval(item, deviceId, nowMs);
          results.push(outcome.result);
          if (outcome.result.status === "resolved") {
            anyResolved = true;
          }
          if (outcome.approvedRecord) {
            toExecute.push(outcome.approvedRecord);
          }
        }

        if (anyResolved) {
          await this.service.acknowledgeEscalations("all", "approval").catch(() => {});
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
    if (!this.isVoiceSttEnabled()) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Voice transcription is not enabled on this backend",
      });
    }

    const contentLengthHeader = request.headers.get("content-length");
    if (contentLengthHeader) {
      const len = Number(contentLengthHeader);
      if (Number.isFinite(len) && len > DEFAULT_MAX_AUDIO_BYTES) {
        return problemResponse(413, "payload_too_large", {
          detail: `Audio payload exceeds maximum size of ${DEFAULT_MAX_AUDIO_BYTES} bytes`,
        });
      }
    }

    const contentType = request.headers.get("content-type") ?? "";
    try {
      normalizeAudioMimeType(contentType);
    } catch (error) {
      const detail =
        error instanceof Error ? error.message : "Unsupported audio Content-Type header";
      return problemResponse(415, "invalid_request", {
        title: "Unsupported Media Type",
        detail,
      });
    }

    const bytes = new Uint8Array(await request.arrayBuffer());
    if (bytes.byteLength === 0) {
      return problemResponse(400, "invalid_request", { detail: "Empty audio payload" });
    }
    if (bytes.byteLength > DEFAULT_MAX_AUDIO_BYTES) {
      return problemResponse(413, "payload_too_large", {
        detail: `Audio payload exceeds maximum size of ${DEFAULT_MAX_AUDIO_BYTES} bytes`,
      });
    }

    try {
      const text = this.transcribeBuffer
        ? await this.transcribeBuffer({ bytes, contentType })
        : await transcribeAudioBuffer(
            { bytes, contentType },
            this.voiceConfig as VoiceConfig,
            this.voiceDeps,
          );
      return jsonResponse({ text });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      console.error(
        `[unharness] /transcribe failed (${contentType}, ${bytes.byteLength} bytes): ${detail}`,
      );
      if (error instanceof VoiceTranscriptionError) {
        switch (error.code) {
          case "unsupported_media_type":
            return problemResponse(415, "invalid_request", {
              title: "Unsupported Media Type",
              detail: error.message,
            });
          case "empty_audio":
            return problemResponse(400, "invalid_request", { detail: error.message });
          case "payload_too_large":
          case "duration_exceeded":
            return problemResponse(413, "payload_too_large", { detail: error.message });
          case "provider_unavailable":
            return problemResponse(501, "capability_unsupported", { detail: error.message });
          case "transcription_failed":
            return problemResponse(502, "invalid_request", {
              title: "Transcription Failed",
              detail: error.message,
            });
        }
      }
      return problemResponse(500, "invalid_request", {
        title: "Transcription Failed",
        detail: error instanceof Error ? error.message : "Audio transcription failed",
      });
    }
  }
}
