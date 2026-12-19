import type { Database } from "bun:sqlite";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { UserInput } from "@earendil-works/pi-durable";
import {
  buildResumeInstructions,
  LiveAudioRelay,
  type LiveAudioSink,
  type LiveCallBackendBridge,
  LiveCallController,
  type LiveCallMemorySnapshot,
  type LiveCallTraceSink,
  type LiveProviderSession,
  type LiveVoiceProvider,
} from "@unharness/live-voice";
import {
  type ApprovalOption,
  type ApprovalRequest,
  type ApprovalResolutionItem,
  type ApprovalResolutionResult,
  type ArchiveSessionResponse,
  attachmentMimeToArtifactKind,
  type BusyMode,
  type CommandArgChoice,
  type CommandArgOption,
  type CommandInfo,
  CreateLiveCallRequestSchema,
  type CreateLiveCallResponse,
  CreateSessionRequestSchema,
  type CreateSessionResponse,
  DevicePresenceRequestSchema,
  type DevicePresenceResponse,
  type ErrorCode,
  HistoryQuerySchema,
  type InfoResponse,
  type KnownDurableEventEnvelope,
  LIVE_VOICE_CHANNEL,
  type LiveVoiceAudioEncoding,
  type LiveVoiceCapability,
  type LiveVoiceTransport,
  MessageFeedbackRequestSchema,
  type MessageFeedbackResponse,
  type MessagePart,
  PushSubscriptionRequestSchema,
  type PushSubscriptionResponse,
  type QuestionRequest,
  ReadCursorRequestSchema,
  ResolveApprovalsRequestSchema,
  RetryWaitRequestSchema,
  type RetryWaitResponse,
  type RunWait,
  type Scope,
  ScopeSchema,
  SendMessageRequestSchema,
  type SendMessageResponse,
  type SessionOption,
  type SessionOptionsResponse,
  SetSessionOptionRequestSchema,
  StageLiveCallContextRequestSchema,
  type StageLiveCallContextResponse,
  StopRequestSchema,
  type StopResponse,
  UpdateSessionRequestSchema,
  type UpdateSessionResponse,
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
  LiveAudioTicketManager,
  LiveCallRegistry,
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
  validateWebSocketOrigin,
} from "@unharness/protocol/server";
import { formatHttpEtag } from "../artifacts/store.ts";
import type { UnharnessLiveVoiceConfig } from "../config.ts";
import { type NormalizedClientContext, parseClientContext } from "../context.ts";
import {
  type MessagePart as BusMessagePart,
  DEFAULT_SESSION_ID,
  type RunWaitState,
  type SessionEvent,
} from "../events/types.ts";
import { ProactiveFeedbackStore } from "../feedback/store.ts";
import { formatHandoffReplyText } from "../handoff.ts";
import type { ApprovalRecord } from "../policy/gate.ts";
import type { QuestionRecord } from "../questions/store.ts";
import { formatScheduleSpec } from "../schedules/cron.ts";
import type { AgentService } from "../service.ts";
import type { AgentSessionRecord } from "../sessions.ts";
import {
  AGENT_ATTRS,
  GEN_AI_ATTRS,
  OTEL_GENAI_CONVENTION_VERSION,
  sanitizeSpanAttributes,
} from "../telemetry/conventions.ts";
import { handleSlashCommand } from "./commands.ts";
import {
  type AgentLiveContextPolicy,
  buildLiveVoiceInstructions,
  createAgentLiveContextPolicy,
  createLiveVoiceProvider,
  resolveLiveVoiceCredentials,
} from "./live-voice.ts";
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

function runWaitStateToUsp(wait: RunWaitState): RunWait {
  return {
    kind: wait.kind,
    ...(wait.provider ? { provider: wait.provider } : {}),
    ...(wait.pool ? { pool: wait.pool } : {}),
    reason: wait.reason,
    ...(wait.resetAt ? { reset_at: wait.resetAt } : {}),
    ...(wait.attempt !== undefined ? { attempt: wait.attempt } : {}),
    ...(wait.maxAttempts !== undefined ? { max_attempts: wait.maxAttempts } : {}),
    ...(wait.retryNow !== undefined ? { retry_now: wait.retryNow } : {}),
  };
}

/**
 * Host slash commands exposed in `GET /usp/v1/info`.
 *
 * Intentionally excludes `/approve`, `/deny`, and `/approvals`: per USP §4–5,
 * approvals MUST only resolve through `POST /usp/v1/approvals/resolve` with an
 * echoed `action_hash`.
 */
const THINKING_OPTION_ID = "thinking";

const THINKING_LEVEL_LABELS: Record<ModelThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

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
    args: (Object.keys(THINKING_LEVEL_LABELS) as ModelThinkingLevel[]).map((level) => ({
      value: level,
      label: THINKING_LEVEL_LABELS[level],
    })),
  },
  {
    name: "new",
    description: "Start a fresh conversation thread",
    args_hint: "[handoff note]",
  },
  {
    name: "handoff",
    description: "Create a portable handoff artifact from this thread",
    args_hint: "[focus or instructions]",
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
    args: [
      { value: "all", description: "Include paused and completed schedules" },
      { value: "pause", description: "Pause an active schedule", args_hint: "<id>" },
      { value: "resume", description: "Resume a paused schedule", args_hint: "<id>" },
      { value: "run", description: "Run a schedule immediately", args_hint: "<id>" },
      { value: "delete", description: "Delete a schedule", args_hint: "<id>" },
    ],
  },
  {
    name: "ack",
    description: "Acknowledge active escalation alerts",
    args_hint: "[id|all]",
    args: [{ value: "all", description: "Acknowledge all active escalations" }],
  },
  {
    name: "stop",
    description: "Abort active run",
    args_hint: "[all]",
    args: [{ value: "all", description: "Stop active and background runs" }],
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
  clientContext?: NormalizedClientContext;
}

interface UspSessionRuntime {
  readonly log: SessionEventLog;
  readonly queuedMessages: QueuedFollowUp[];
  pendingRunStart: boolean;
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
  /** Optional Live Voice (`usp/1 live_voice`) configuration. Off by default. */
  liveVoiceConfig?: UnharnessLiveVoiceConfig;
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
    session_id: record.sessionId || DEFAULT_SESSION_ID,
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

interface ActiveLiveCallState {
  readonly callId: string;
  readonly sessionId: string;
  readonly deviceId: string;
  readonly transport: LiveVoiceTransport;
  readonly providerId: string;
  readonly controller: LiveCallController;
  readonly contextPolicy: AgentLiveContextPolicy;
  readonly providerSession: LiveProviderSession;
  readonly relays: Set<LiveAudioRelay>;
  readonly audioSink?: LiveAudioSink;
  readonly audioStream?: AsyncIterable<Uint8Array>;
  readonly providerSampleRate?: number;
  readonly clientSampleRate?: number;
  readonly encoding?: LiveVoiceAudioEncoding;
}

interface LiveAudioSocketData {
  readonly sessionId: string;
  readonly callId: string;
  relay: LiveAudioRelay | null;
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

  private readonly liveVoiceConfig: UnharnessLiveVoiceConfig | null;
  private readonly liveVoiceProvider: LiveVoiceProvider | null;
  private readonly liveVoiceTransports: readonly LiveVoiceTransport[];
  private readonly liveMeteringIntervalMs?: number | null;
  readonly liveAudioTickets: LiveAudioTicketManager;
  readonly liveCallRegistry: LiveCallRegistry;
  private readonly activeLiveCalls = new Map<string, ActiveLiveCallState>();
  private readonly activeLiveCallBySession = new Map<string, ActiveLiveCallState>();
  private readonly pendingLiveCallEnds = new Set<Promise<void>>();
  private liveDelegationCounter = 0;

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
  private readonly sessionRuntimes = new Map<string, UspSessionRuntime>();
  private readonly staticBundleHandler: StaticBundleHandler | null;

  private server: ReturnType<typeof Bun.serve<LiveAudioSocketData>> | null = null;
  private unsubscribeEvents: (() => void) | null = null;
  private unsubscribeSessionChanges: (() => void) | null = null;
  private readonly emittedUspRequestIds = new Set<string>();
  private readonly locallyResolvedApprovals = new Set<string>();
  private readonly knownApprovalIds = new Set<string>();
  private readonly knownQuestionIds = new Set<string>();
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
    this.liveAudioTickets = new LiveAudioTicketManager({
      now: this.now,
      ...(options.liveAudioTicketTtlMs !== undefined
        ? { defaultTtlMs: options.liveAudioTicketTtlMs }
        : {}),
    });
    this.liveCallRegistry = new LiveCallRegistry({ now: this.now });
    this.liveMeteringIntervalMs = options.liveMeteringIntervalMs;

    if (options.liveVoiceConfig?.enabled) {
      this.liveVoiceConfig = options.liveVoiceConfig;
      if (options.liveVoiceProvider) {
        const permitted: LiveVoiceTransport[] = [];
        for (const t of options.liveVoiceConfig.transports) {
          if (t === "webrtc" && !options.liveVoiceConfig.allow_webrtc) continue;
          if (options.liveVoiceProvider.transports.includes(t)) {
            permitted.push(t);
          }
        }
        this.liveVoiceTransports = permitted;
        this.liveVoiceProvider = permitted.length > 0 ? options.liveVoiceProvider : null;
      } else {
        const resolved = resolveLiveVoiceCredentials(
          options.liveVoiceConfig,
          options.liveVoiceEnv ?? process.env,
        );
        if (resolved.ok) {
          this.liveVoiceProvider = createLiveVoiceProvider(options.liveVoiceConfig, resolved);
          this.liveVoiceTransports = [...resolved.transports];
        } else {
          this.liveVoiceProvider = null;
          this.liveVoiceTransports = [];
        }
      }
    } else {
      this.liveVoiceConfig = null;
      this.liveVoiceProvider = null;
      this.liveVoiceTransports = [];
    }

    this.staticBundleHandler = options.staticDir?.trim()
      ? createStaticBundleHandler({ rootDir: options.staticDir.trim() })
      : null;

    this.hydrateFromBusAndPolicy();
    this.hydrated = true;
    this.unsubscribeEvents = this.service.events.subscribe((event) => {
      this.handleBusEvent(event);
    });
    this.unsubscribeSessionChanges = this.service.onSessionChange((change) => {
      if (change.type === "deleted") {
        this.cleanupDeletedSessionRuntime(change.sessionId);
        return;
      }
      if (change.type === "created") {
        this.ensureSessionRuntime(change.session);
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

  private isVoiceSttEnabled(): boolean {
    return Boolean(this.transcribeBuffer || this.voiceConfig?.enabled);
  }

  private buildSessionOptions(sessionId?: string): SessionOption[] {
    const supported = this.service.getSupportedThinkingLevels();
    const current = sessionId
      ? this.service.getThinkingLevel(sessionId)
      : this.service.thinkingLevel;
    return [
      {
        id: THINKING_OPTION_ID,
        label: "Thinking",
        type: "select",
        category: "effort",
        value: current,
        choices: supported.map((level) => ({
          value: level,
          label: THINKING_LEVEL_LABELS[level],
        })),
        mutable_during_run: true,
      },
    ];
  }

  private ensureSessionRuntime(
    record: AgentSessionRecord,
    options: { hydrate?: boolean } = {},
  ): UspSessionRuntime {
    const existing = this.sessionRuntimes.get(record.id);
    if (existing) return existing;

    const busMeta = this.service.events.getMeta(record.id);
    const title =
      record.isDefault && record.titleSource === "default" ? this.displayName : record.title;
    const log = this.hub.createSession({
      id: record.id,
      title,
      customTitle: record.titleSource === "user",
      default: record.isDefault,
      archived: record.archived,
      ...(record.archived && record.archivedAt !== null
        ? { archivedAt: new Date(record.archivedAt).toISOString() }
        : {}),
      sessionOptions: this.buildSessionOptions(record.id),
      epoch: busMeta.epoch,
      ...(busMeta.prunedThroughSeq > 0 ? { initialLastSeq: busMeta.prunedThroughSeq } : {}),
    });
    const runtime: UspSessionRuntime = {
      log,
      queuedMessages: [],
      pendingRunStart: false,
    };
    this.sessionRuntimes.set(record.id, runtime);

    if (options.hydrate) {
      const replayed = this.service.events.replay(record.id, 0, 2000);
      for (const ev of replayed.events) {
        this.handleBusEvent(ev);
      }
      const persistedReadSeq = this.loadPersistedReadSeq(record.id, log.getEpoch());
      if (persistedReadSeq > 0) {
        log.advanceReadCursor(persistedReadSeq);
      }
    }
    return runtime;
  }

  private getSessionRuntime(sessionId: string): UspSessionRuntime | null {
    const existing = this.sessionRuntimes.get(sessionId);
    if (existing) return existing;
    const rec = this.service.getSession(sessionId);
    if (!rec) return null;
    return this.ensureSessionRuntime(rec);
  }

  private getAttentionBadgeCount(): number {
    let total = 0;
    for (const runtime of this.sessionRuntimes.values()) {
      if (runtime.log.isArchived()) continue;
      total += runtime.log.getPendingApprovals().length + runtime.log.getOpenQuestions().length;
    }
    return total;
  }

  private dispatchApprovalPush(request: ApprovalRequest): void {
    if (!this.hydrated || !this.pushDispatcher) return;
    const runtime = this.getSessionRuntime(request.session_id);
    if (runtime?.log.isArchived()) return;
    const badge = this.getAttentionBadgeCount();
    const hostSuffix = request.host_badge ? ` (${request.host_badge})` : "";
    void this.pushDispatcher
      .sendDoorbell({
        kind: "approval",
        session_id: request.session_id,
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
    sessionId: string,
    messageId: string,
    origin: "proactive" | "schedule",
    parts: readonly MessagePart[],
    options?: { urgency?: "low" | "normal" | "high"; tag?: string },
  ): void {
    if (!this.hydrated || !this.pushDispatcher) return;
    const runtime = this.getSessionRuntime(sessionId);
    if (runtime?.log.isArchived()) return;
    const sessionTitle = runtime?.log.getSummary().title || this.displayName;
    const badge = this.getAttentionBadgeCount();
    const previewBody = this.previewText(parts) || "New message";
    const urgency = options?.urgency ?? (origin === "proactive" ? "high" : "normal");
    const rawTag = options?.tag?.trim();
    const tag =
      rawTag && rawTag.length <= 128 && /^[A-Za-z0-9._:/-]+$/.test(rawTag) ? rawTag : undefined;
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

  private cleanupDeletedSessionRuntime(sessionId: string): void {
    this.service.store.appDb
      .prepare("DELETE FROM usp_session_state WHERE session_id = ?")
      .run(sessionId);
    const runtime = this.sessionRuntimes.get(sessionId);
    if (runtime) {
      runtime.pendingRunStart = false;
      runtime.queuedMessages.length = 0;
      this.sessionRuntimes.delete(sessionId);
    }
    if (this.hub.getSession(sessionId)) {
      this.hub.deleteSession(sessionId);
    }
  }

  private persistReadSeq(sessionId: string, epoch: string, readSeq: number): void {
    this.service.store.appDb
      .prepare(
        `INSERT OR REPLACE INTO usp_session_state (session_id, epoch, read_seq, updated_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(sessionId, epoch, readSeq, this.now());
  }

  private hydrateFromBusAndPolicy(): void {
    const allSessions = this.service.listSessions({ includeArchived: true });
    for (const rec of allSessions) {
      this.ensureSessionRuntime(rec, { hydrate: true });
    }
    this.syncPendingApprovals();
    this.syncOpenQuestions();
    for (const entry of this.service.getActiveWaitEntries()) {
      if (!entry.runId) continue;
      const runtime = this.getSessionRuntime(entry.sessionId);
      if (runtime && !runtime.log.isArchived()) {
        runtime.log.setRunWait(entry.runId, runWaitStateToUsp(entry.wait));
      }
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
      const runtime = this.getSessionRuntime(record.sessionId || DEFAULT_SESSION_ID);
      if (!runtime || runtime.log.isArchived()) continue;
      this.knownApprovalIds.add(record.id);
      const req = approvalRecordToUspRequest(record);
      runtime.log.appendDurable("approval.requested", req, {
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
    const nowMs = this.now();
    for (const [sessionId, runtime] of this.sessionRuntimes) {
      if (runtime.log.isArchived()) continue;
      const open = this.service.questions.listOpen(sessionId, nowMs);
      for (const record of open) {
        if (this.knownQuestionIds.has(record.id)) continue;
        this.knownQuestionIds.add(record.id);
        const req = questionRecordToUspRequest(record);
        runtime.log.appendDurable("question.requested", req, {
          ts: new Date(record.createdAt).toISOString(),
        });
        this.dispatchQuestionPush(req);
      }
    }
  }

  private syncExpiredQuestions(): void {
    this.service.expireQuestions(this.now());
  }

  private syncExpiredApprovals(): void {
    const nowMs = this.now();
    for (const runtime of this.sessionRuntimes.values()) {
      for (const pending of runtime.log.getPendingApprovals()) {
        const expiresAtMs = Date.parse(pending.expires_at);
        if (Number.isFinite(expiresAtMs) && nowMs >= expiresAtMs) {
          runtime.log.appendDurable("approval.resolved", {
            session_id: pending.session_id,
            approval_id: pending.approval_id,
            status: "expired",
            resolved_at: new Date(nowMs).toISOString(),
          });
        }
      }
    }
  }

  private isSessionBusy(runtime: UspSessionRuntime): boolean {
    return runtime.pendingRunStart || runtime.log.getActiveRuns().length > 0;
  }

  private handleBusEvent(event: SessionEvent): void {
    const runtime = this.getSessionRuntime(event.sessionId);
    if (!runtime) return;
    const sessionLog = runtime.log;

    if (event.kind === "live") {
      switch (event.data.type) {
        case "text.delta":
          sessionLog.emitTextDelta({
            run_id: event.data.runId,
            message_id: event.data.messageId,
            delta: event.data.delta,
          });
          break;
        case "thinking.delta":
          sessionLog.emitThinkingDelta({
            run_id: event.data.runId,
            message_id: event.data.messageId,
            delta: event.data.delta,
          });
          break;
        case "tool.progress":
          sessionLog.emitToolProgress({
            tool_call_id: event.data.toolCallId,
            text: event.data.text,
            ...(event.data.runId ? { run_id: event.data.runId } : {}),
          });
          break;
        case "run.wait.updated":
          sessionLog.setRunWait(
            event.data.runId,
            event.data.wait ? runWaitStateToUsp(event.data.wait) : null,
          );
          break;
        case "session.options.updated":
          sessionLog.setSessionOptions(this.buildSessionOptions(event.sessionId), {
            ...(event.data.changedBy ? { changed_by: event.data.changedBy } : {}),
            ...(event.data.reason ? { reason: event.data.reason } : {}),
          });
          break;
      }
      return;
    }

    const ts = new Date(event.ts).toISOString();
    const durableOpts = event.seq > sessionLog.getLastSeq() ? { ts, seq: event.seq } : { ts };
    let appendedForLive: KnownDurableEventEnvelope | null = null;
    switch (event.data.type) {
      case "run.started": {
        runtime.pendingRunStart = false;
        appendedForLive = sessionLog.appendDurable(
          "run.started",
          {
            run_id: event.data.runId,
            trigger: event.data.trigger,
            ...(event.data.model ? { model: event.data.model } : {}),
          },
          durableOpts,
        ) as KnownDurableEventEnvelope;
        break;
      }
      case "run.finished": {
        runtime.pendingRunStart = false;
        const uspStatus = event.data.status === "budget_exceeded" ? "failed" : event.data.status;
        const uspError =
          event.data.error ??
          (event.data.status === "budget_exceeded" ? "budget_exceeded" : undefined);
        appendedForLive = sessionLog.appendDurable(
          "run.finished",
          {
            run_id: event.data.runId,
            status: uspStatus,
            ...(event.data.usage ? { usage: event.data.usage } : {}),
            ...(uspError ? { error: uspError } : {}),
          },
          durableOpts,
        ) as KnownDurableEventEnvelope;
        if (event.data.status !== "stopped") {
          this.drainNextQueuedMessage(event.sessionId, runtime);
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
        const activeCallForSource = this.activeLiveCallBySession.get(event.sessionId);
        if (
          activeCallForSource &&
          event.data.source &&
          activeCallForSource.contextPolicy.referencesRestrictedHost(event.data.source)
        ) {
          activeCallForSource.contextPolicy.markTaintedMessage(event.data.messageId);
          if (event.data.runId) {
            activeCallForSource.contextPolicy.markTaintedRun(event.data.runId);
          }
        }
        const parts: MessagePart[] = event.data.parts.map((part) =>
          part.type === "artifact"
            ? { type: "artifact", artifact_id: part.artifactId }
            : { type: part.type, text: part.text },
        );
        appendedForLive = sessionLog.appendDurable(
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
        ) as KnownDurableEventEnvelope;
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
          this.dispatchMessagePush(
            event.sessionId,
            event.data.messageId,
            event.data.origin,
            parts,
            {
              urgency: event.data.pushUrgency,
              tag: event.data.notificationTag,
            },
          );
        }
        break;
      }
      case "message.updated": {
        sessionLog.appendDurable(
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
        sessionLog.appendDurable(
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
        sessionLog.appendDurable(
          "message.deleted",
          {
            message_id: event.data.messageId,
          },
          durableOpts,
        );
        break;
      }
      case "tool.started": {
        appendedForLive = sessionLog.appendDurable(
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
        ) as KnownDurableEventEnvelope;
        break;
      }
      case "tool.completed": {
        appendedForLive = sessionLog.appendDurable(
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
        ) as KnownDurableEventEnvelope;
        break;
      }
      case "subagent.started": {
        appendedForLive = sessionLog.appendDurable(
          "subagent.started",
          {
            run_id: event.data.runId ?? "background",
            subagent_id: event.data.subagentId,
            label: event.data.label,
            tier: event.data.tier,
            ...(event.data.model ? { model: event.data.model } : {}),
          },
          durableOpts,
        ) as KnownDurableEventEnvelope;
        break;
      }
      case "subagent.completed": {
        appendedForLive = sessionLog.appendDurable(
          "subagent.completed",
          {
            run_id: event.data.runId ?? "background",
            subagent_id: event.data.subagentId,
            status: event.data.status,
            summary: event.data.summary,
            ...(event.data.artifactId ? { artifact_id: event.data.artifactId } : {}),
          },
          durableOpts,
        ) as KnownDurableEventEnvelope;
        break;
      }
      case "artifact.created": {
        appendedForLive = sessionLog.appendDurable(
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
        ) as KnownDurableEventEnvelope;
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
        appendedForLive = sessionLog.appendDurable(
          "approval.requested",
          request,
          durableOpts,
        ) as KnownDurableEventEnvelope;
        this.dispatchApprovalPush(request);
        break;
      }
      case "approval.resolved": {
        if (this.locallyResolvedApprovals.has(event.data.approvalId)) {
          this.locallyResolvedApprovals.delete(event.data.approvalId);
          break;
        }
        const status =
          event.data.decision === "expired"
            ? "expired"
            : event.data.decision === "withdrawn"
              ? "withdrawn"
              : "resolved";
        appendedForLive = sessionLog.appendDurable(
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
        ) as KnownDurableEventEnvelope;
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
        appendedForLive = sessionLog.appendDurable(
          "question.requested",
          request,
          durableOpts,
        ) as KnownDurableEventEnvelope;
        this.dispatchQuestionPush(request);
        break;
      }
      case "question.resolved": {
        sessionLog.appendDurable(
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
        sessionLog.appendDurable(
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

    if (appendedForLive !== null) {
      this.forwardDurableEventToLiveCall(event.sessionId, appendedForLive);
    }
  }

  private drainNextQueuedMessage(sessionId: string, runtime: UspSessionRuntime): void {
    if (runtime.log.isArchived() || this.isSessionBusy(runtime)) return;
    const next = runtime.queuedMessages.shift();
    if (!next) return;

    runtime.pendingRunStart = true;
    this.service.events.emitDurable(
      {
        type: "message.updated",
        messageId: next.messageId,
        status: "started",
      },
      sessionId,
    );

    void this.service
      .submit(next.requestId, next.content, "followUp", {
        sessionId,
        conversational: true,
        ...(next.clientContext ? { clientContext: next.clientContext } : {}),
      })
      .then((submission) => this.service.waitForReply(submission))
      .catch(() => {
        runtime.pendingRunStart = false;
      });
  }

  private async stopActiveRun(sessionId: string, runtime: UspSessionRuntime): Promise<void> {
    runtime.pendingRunStart = false;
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
    this.server = Bun.serve<LiveAudioSocketData>({
      hostname: this.bind,
      port: this.requestedPort,
      idleTimeout: 120,
      fetch: (request, server) => this.handleFetch(request, server),
      websocket: {
        open: (ws) => {
          const call = this.activeLiveCalls.get(ws.data.callId);
          if (
            !call ||
            call.sessionId !== ws.data.sessionId ||
            call.transport !== "websocket" ||
            !call.audioSink ||
            !call.audioStream
          ) {
            ws.close(1008, "call_not_found");
            return;
          }
          const relay = new LiveAudioRelay({
            socket: {
              sendText: (data) => {
                ws.sendText(data);
              },
              sendBinary: (data) => {
                ws.sendBinary(data);
              },
              close: (code, reason) => {
                ws.close(code, reason);
              },
            },
            ticketManager: this.liveAudioTickets,
            sessionId: call.sessionId,
            callId: call.callId,
            clientSampleRate: call.clientSampleRate ?? 24_000,
            providerSampleRate: call.providerSampleRate ?? 24_000,
            encoding: call.encoding ?? "pcm16",
            providerSession: call.providerSession,
            audioSink: call.audioSink,
            audioStream: call.audioStream,
            onMuteChange: (muted) => {
              void call.controller.setMuted(muted).catch(() => {});
            },
            onClose: () => {
              call.relays.delete(relay);
            },
          });
          ws.data.relay = relay;
          call.relays.add(relay);
          relay.start();
        },
        message: (ws, message) => {
          const relay = ws.data.relay;
          if (!relay) return;
          if (typeof message === "string") {
            void relay.handleMessage(message).catch(() => {});
          } else {
            const bytes =
              message instanceof Uint8Array
                ? new Uint8Array(message.buffer, message.byteOffset, message.byteLength)
                : new Uint8Array(message);
            void relay.handleMessage(bytes).catch(() => {});
          }
        },
        close: (ws, code, reason) => {
          ws.data.relay?.handleSocketClosed(code, reason);
          ws.data.relay = null;
        },
      },
    });
  }

  async stop(): Promise<void> {
    // End all active Live Voice calls cleanly so provider sessions close before SIGTERM exit.
    const callsToEnd = [...this.activeLiveCalls.values()];
    for (const call of callsToEnd) {
      this.closeLiveCallRelays(call, 1001, "server_shutdown");
      this.liveAudioTickets.revokeForCall(call.callId);
      this.liveCallRegistry.end(call.callId);
    }
    await Promise.allSettled([
      ...this.pendingLiveCallEnds,
      ...callsToEnd.map((call) => call.controller.end("ended")),
    ]);
    this.activeLiveCalls.clear();
    this.activeLiveCallBySession.clear();

    if (this.unsubscribeEvents) {
      this.unsubscribeEvents();
      this.unsubscribeEvents = null;
    }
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
      return this.handleCreateSession(request, auth.device.device_id);
    }

    const sessionRenameMatch = /^\/sessions\/([^/]+)$/.exec(subPath);
    if (method === "PATCH" && sessionRenameMatch?.[1]) {
      const auth = await this.devices.authenticateRequest(request, {
        requiredScope: "send",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleRenameSession(request, decodeURIComponent(sessionRenameMatch[1]));
    }
    if (method === "DELETE" && sessionRenameMatch?.[1]) {
      const auth = await this.devices.authenticateRequest(request, {
        requiredScopes: ["read", "send"],
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleDeleteSession(decodeURIComponent(sessionRenameMatch[1]));
    }

    const sessionLifecycleMatch = /^\/sessions\/([^/]+)\/(archive|restore)$/.exec(subPath);
    if (method === "POST" && sessionLifecycleMatch?.[1] && sessionLifecycleMatch[2]) {
      const auth = await this.devices.authenticateRequest(request, {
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
      if (!this.getSessionRuntime(sessionId)) {
        return problemResponse(404, "not_found", {
          detail: `Session "${sessionId}" not found`,
        });
      }

      return this.handleDeleteMessage(sessionId, decodeURIComponent(messageDeleteMatch[2]));
    }

    const liveCallsMatch = /^\/sessions\/([^/]+)\/live\/calls$/.exec(subPath);
    if (method === "POST" && liveCallsMatch?.[1]) {
      const auth = await this.devices.authenticateRequest(request, {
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
      const auth = await this.devices.authenticateRequest(request, {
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

    const liveCallEndMatch = /^\/sessions\/([^/]+)\/live\/calls\/([^/]+)$/.exec(subPath);
    if (method === "DELETE" && liveCallEndMatch?.[1] && liveCallEndMatch[2]) {
      const auth = await this.devices.authenticateRequest(request, {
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
        const auth = await this.devices.authenticateRequest(request, {
          requiredScope: "read",
          allowedOrigins,
        });
        if (!auth.ok) return auth.response();
        return this.handleGetSessionOptions(decodeURIComponent(sessionOptionsMatch[1]));
      }
      if (method === "PUT" && optionId) {
        const auth = await this.devices.authenticateRequest(request, {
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
      const auth = await this.devices.authenticateRequest(request, {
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
      const auth = await this.devices.authenticateRequest(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleRunTrace(
        decodeURIComponent(runTraceMatch[1]),
        decodeURIComponent(runTraceMatch[2]),
      );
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

  private async buildCommands(): Promise<CommandInfo[]> {
    const supportedLevels = this.service.getSupportedThinkingLevels();
    const [schedules, escalations] = await Promise.all([
      this.service.listSchedules(false).catch(() => []),
      this.service.listEscalations(false).catch(() => []),
    ]);

    const toScheduleChoice = (s: (typeof schedules)[number]): CommandArgChoice => ({
      value: s.id,
      label: s.label,
      description:
        s.status === "paused"
          ? `Paused · ${formatScheduleSpec(s.schedule)}`
          : formatScheduleSpec(s.schedule),
    });

    const activeSchedules = schedules.filter((s) => s.status === "active").map(toScheduleChoice);
    const pausedSchedules = schedules.filter((s) => s.status === "paused").map(toScheduleChoice);
    const manageableSchedules = schedules.map(toScheduleChoice);

    const escalationArgs: CommandArgOption[] = [
      { value: "all", description: "Acknowledge all active escalations" },
      ...escalations.map((e) => ({
        value: e.id,
        label: e.title,
        description: `${e.priority} · ${e.status}`,
      })),
    ];

    return UNHARNESS_COMMANDS.map((cmd): CommandInfo => {
      if (cmd.name === "think" && supportedLevels.length > 0) {
        return {
          ...cmd,
          args_hint: `[${supportedLevels.join("|")}]`,
          args: supportedLevels.map((level) => ({
            value: level,
            label: THINKING_LEVEL_LABELS[level],
          })),
        };
      }
      if (cmd.name === "schedules") {
        return {
          ...cmd,
          args: [
            { value: "all", description: "Include paused and completed schedules" },
            {
              value: "pause",
              description: "Pause an active schedule",
              args_hint: "<id>",
              ...(activeSchedules.length > 0 ? { args: activeSchedules } : {}),
            },
            {
              value: "resume",
              description: "Resume a paused schedule",
              args_hint: "<id>",
              ...(pausedSchedules.length > 0 ? { args: pausedSchedules } : {}),
            },
            {
              value: "run",
              description: "Run a schedule immediately",
              args_hint: "<id>",
              ...(manageableSchedules.length > 0 ? { args: manageableSchedules } : {}),
            },
            {
              value: "delete",
              description: "Delete a schedule",
              args_hint: "<id>",
              ...(manageableSchedules.length > 0 ? { args: manageableSchedules } : {}),
            },
          ],
        };
      }
      if (cmd.name === "ack") {
        return { ...cmd, args: escalationArgs };
      }
      return {
        ...cmd,
        ...(cmd.args ? { args: cmd.args.map((a) => ({ ...a })) } : {}),
      };
    });
  }

  private async handleInfo(
    scopes: readonly Scope[],
    refreshCookie: string | null = null,
  ): Promise<Response> {
    const info: InfoResponse = {
      protocol: USP_PROTOCOL_VERSION,
      backend_id: this.backendId,
      display_name: this.displayName,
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
        message_feedback: this.messageFeedbackEnabled,
        artifacts: true,
        run_traces: true,
        voice_stt: this.isVoiceSttEnabled(),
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
    const runtime = this.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }
    const trace = this.service.getRunTrace(sessionId, runId);
    if (!trace) {
      return problemResponse(404, "not_found", {
        detail: `Run trace "${runId}" not found in session "${sessionId}"`,
      });
    }
    return jsonResponse(trace, 200);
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
    if (req.options !== undefined && Object.keys(req.options).length > 0) {
      const unknownOpt = Object.keys(req.options)[0];
      return problemResponse(400, "invalid_request", {
        detail: `Unknown session option "${unknownOpt}"`,
      });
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
    if (runtime.log.isDefaultSession()) {
      return problemResponse(409, "invalid_request", {
        detail: `Default session "${sessionId}" cannot be archived`,
      });
    }
    if (runtime.log.isArchived()) {
      const response: ArchiveSessionResponse = { session: runtime.log.getSummary() };
      return jsonResponse(response, 200);
    }

    runtime.pendingRunStart = false;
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
    if (runtime.log.isDefaultSession()) {
      return problemResponse(409, "invalid_request", {
        detail: `Default session "${sessionId}" cannot be deleted`,
      });
    }

    runtime.pendingRunStart = false;
    runtime.queuedMessages.length = 0;

    await this.service.deleteSession(sessionId);
    this.cleanupDeletedSessionRuntime(sessionId);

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

    const value = parsed.data.value;
    if (target.type === "select") {
      if (typeof value !== "string" || !target.choices.some((choice) => choice.value === value)) {
        return problemResponse(400, "invalid_request", {
          title: "Invalid Option Value",
          detail: `Option "${optionId}" does not allow value ${JSON.stringify(value)}`,
        });
      }
      if (target.id === THINKING_OPTION_ID) {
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
    return jsonResponse(runtime.log.getHistory(parsed.data));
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
    if (req.option_id !== undefined && req.reply_to === undefined) {
      return problemResponse(400, "invalid_request", {
        detail: "reply_to is required when option_id is provided",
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
            const busUserParts: BusMessagePart[] = [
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
            const busy = this.isSessionBusy(runtime);
            const disposition = busy ? "queued" : "started";

            if (busy) {
              runtime.queuedMessages.push({
                messageId,
                requestId,
                content,
                ...(clientContext ? { clientContext } : {}),
              });
            } else {
              runtime.pendingRunStart = true;
            }
            this.emittedUspRequestIds.add(requestId);

            const emitAnswerEvents = (): void => {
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
                sessionId,
              );

              this.service.events.emitDurable(
                {
                  type: "question.resolved",
                  sessionId,
                  questionId,
                  status: "answered",
                  answerMessageId: messageId,
                  resolvedBy: deviceId,
                },
                sessionId,
              );
            };

            if (busy) {
              emitAnswerEvents();
            } else {
              const submission = await this.service.submit(requestId, content, "followUp", {
                sessionId,
                conversational: true,
                ...(clientContext ? { clientContext } : {}),
                beforeSubmit: emitAnswerEvents,
              });
              void this.service.waitForReply(submission).catch(() => {
                runtime.pendingRunStart = false;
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
          if (!busy) {
            runtime.pendingRunStart = true;
          }
          this.emittedUspRequestIds.add(requestId);

          // Intentionally do NOT acknowledge Tell/Pushover escalations from POST /messages:
          // a send-only automation token must never silence escalations.
          const submission = await this.service.submit(
            requestId,
            content,
            mode === "steer" ? "steer" : "followUp",
            {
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
              },
            },
          );
          void this.service.waitForReply(submission).catch(() => {
            runtime.pendingRunStart = false;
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
    const meta = this.assistantMessageMeta.get(messageId);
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
    this.locallyResolvedApprovals.add(res.approval.id);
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
          if (outcome.approvedRecord) {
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

  private isLiveVoiceEnabled(): boolean {
    return (
      this.liveVoiceConfig !== null &&
      this.liveVoiceProvider !== null &&
      this.liveVoiceTransports.length > 0
    );
  }

  private getLiveVoiceCapability(): LiveVoiceCapability | null {
    if (!this.isLiveVoiceEnabled() || !this.liveVoiceConfig) {
      return null;
    }
    return {
      transports: [...this.liveVoiceTransports],
      ...(this.liveVoiceConfig.voices.length > 0
        ? {
            voices: this.liveVoiceConfig.voices.map((v) => ({ id: v.id, label: v.label })),
          }
        : {}),
      default_voice: this.liveVoiceConfig.voice,
      context_staging: this.liveVoiceConfig.context_staging,
    };
  }

  private forwardDurableEventToLiveCall(
    sessionId: string,
    envelope: KnownDurableEventEnvelope,
  ): void {
    const activeCall = this.activeLiveCallBySession.get(sessionId);
    if (!activeCall || activeCall.controller.isEnded()) {
      return;
    }
    void activeCall.controller.handleDurableEvent(envelope).catch(() => {});
  }

  private closeLiveCallRelays(call: ActiveLiveCallState, code: number, reason: string): void {
    for (const relay of [...call.relays]) {
      relay.close(code, reason);
    }
    call.relays.clear();
  }

  private trackLiveCallEnd(promise: Promise<void>): void {
    const tracked = promise
      .catch(() => {})
      .finally(() => {
        this.pendingLiveCallEnds.delete(tracked);
      });
    this.pendingLiveCallEnds.add(tracked);
  }

  private cleanupLiveCallState(callId: string, sessionId: string): void {
    const existing = this.activeLiveCalls.get(callId);
    if (existing) {
      this.closeLiveCallRelays(existing, 1000, "call_ended");
      this.activeLiveCalls.delete(callId);
    }
    const sessionCall = this.activeLiveCallBySession.get(sessionId);
    if (sessionCall?.callId === callId) {
      this.activeLiveCallBySession.delete(sessionId);
    }
    this.liveAudioTickets.revokeForCall(callId);
    this.liveCallRegistry.end(callId);
  }

  private handleLiveAudioUpgrade(
    request: Request,
    server: ReturnType<typeof Bun.serve<LiveAudioSocketData>>,
    sessionId: string,
    callId: string,
  ): Response {
    if (!this.isLiveVoiceEnabled() || !this.liveVoiceTransports.includes("websocket")) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Live Voice WebSocket transport is not enabled on this backend",
      });
    }

    const originCheck = validateWebSocketOrigin(request, this.getAllowedOrigins());
    if (!originCheck.ok) {
      return problemResponse(403, "forbidden", {
        title: originCheck.problem.title,
        detail: originCheck.problem.detail,
      });
    }

    const call = this.activeLiveCalls.get(callId);
    if (!call || call.sessionId !== sessionId || call.transport !== "websocket") {
      return problemResponse(404, "not_found", {
        detail: `Active WebSocket Live Voice call "${callId}" not found for session "${sessionId}"`,
      });
    }

    const upgraded = server.upgrade(request, {
      data: {
        sessionId,
        callId,
        relay: null,
      },
    });
    if (!upgraded) {
      return problemResponse(400, "invalid_request", {
        detail: "WebSocket upgrade required",
      });
    }
    return undefined as unknown as Response;
  }

  private async handleCreateLiveCall(
    sessionId: string,
    request: Request,
    deviceId: string,
  ): Promise<Response> {
    if (!this.isLiveVoiceEnabled() || !this.liveVoiceConfig || !this.liveVoiceProvider) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Live Voice is not enabled or provider credentials are unavailable",
      });
    }

    const runtime = this.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }
    if (runtime.log.isArchived()) {
      return problemResponse(409, "invalid_request", {
        detail: `Session "${sessionId}" is archived`,
      });
    }

    const body = await this.readJsonBody(request, 256 * 1024);
    if (!body.ok) return body.response;

    const parsed = CreateLiveCallRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: parsed.error.message,
      });
    }
    const req = parsed.data;

    if (!this.liveVoiceTransports.includes(req.transport)) {
      return problemResponse(501, "capability_unsupported", {
        detail: `Live Voice transport "${req.transport}" is not enabled on this backend`,
      });
    }

    const lvConfig = this.liveVoiceConfig;
    const provider = this.liveVoiceProvider;
    const configBudgetSeconds = lvConfig.daily_budget_minutes * 60;
    const guardBudgetSeconds = this.service.spendGuard.getBudgets().live_voice_daily_minutes * 60;
    const dailyBudgetSeconds =
      configBudgetSeconds > 0 && guardBudgetSeconds > 0
        ? Math.min(configBudgetSeconds, guardBudgetSeconds)
        : Math.max(configBudgetSeconds, guardBudgetSeconds);
    if (
      dailyBudgetSeconds > 0 &&
      this.service.liveVoiceUsage.getDailySeconds(this.now()) >= dailyBudgetSeconds
    ) {
      return problemResponse(429, "rate_limited", {
        detail: "Daily Live Voice budget reached",
      });
    }

    let execution: Awaited<ReturnType<IdempotencyStore["execute"]>>;
    try {
      execution = await this.idempotency.execute<CreateLiveCallResponse>(
        {
          deviceId,
          route: `POST /sessions/${sessionId}/live/calls`,
          idempotencyKey: req.idempotency_key,
        },
        req,
        async () => {
          // Single-call per session with clean transfer of bounded memory.
          let previousMemory: LiveCallMemorySnapshot | undefined;
          const existing = this.activeLiveCallBySession.get(sessionId);
          if (existing && !existing.controller.isEnded()) {
            previousMemory = existing.controller.exportMemory();
            this.closeLiveCallRelays(existing, 1000, "transferred");
            this.liveAudioTickets.revokeForCall(existing.callId);
            await existing.controller.end("transferred");
          }

          const callId = `call_${randomBase64Url(12)}`;
          const voice = req.voice ?? lvConfig.voice;
          const baseInstructions = buildLiveVoiceInstructions(this.service.soulPrompt, {
            allowSpokenQuestionAnswers: lvConfig.allow_spoken_question_answers,
          });
          const instructions = buildResumeInstructions(baseInstructions, previousMemory);

          let providerSession: LiveProviderSession;
          let responseBody: CreateLiveCallResponse;
          let audioSink: LiveAudioSink | undefined;
          let audioStream: AsyncIterable<Uint8Array> | undefined;
          let providerSampleRate: number | undefined;
          let clientSampleRate: number | undefined;
          let encoding: LiveVoiceAudioEncoding | undefined;

          if (req.transport === "webrtc") {
            if (!provider.startWebRtcCall) {
              throw new UspProblemError(
                501,
                "capability_unsupported",
                "Configured Live Voice provider does not support WebRTC",
              );
            }
            const started = await provider.startWebRtcCall({
              sdpOffer: req.sdp_offer,
              instructions,
              voice,
              sessionId,
            });
            providerSession = started.session;
            const expiresAt = new Date(
              this.now() + lvConfig.max_call_minutes * 60_000,
            ).toISOString();
            responseBody = {
              call_id: callId,
              transport: "webrtc",
              sdp_answer: started.sdpAnswer,
              expires_at: expiresAt,
            };
          } else {
            if (!provider.startWebSocketCall) {
              throw new UspProblemError(
                501,
                "capability_unsupported",
                "Configured Live Voice provider does not support WebSocket audio",
              );
            }
            const started = await provider.startWebSocketCall({
              instructions,
              voice,
              sessionId,
            });
            providerSession = started.session;
            audioSink = started.audioSink;
            audioStream = started.audioStream;
            providerSampleRate = started.sampleRate;
            clientSampleRate = lvConfig.sample_rate;
            encoding = started.encoding;

            const issued = await this.liveAudioTickets.issue({
              sessionId,
              callId,
              deviceId,
            });
            responseBody = {
              call_id: callId,
              transport: "websocket",
              audio_path: `${USP_BASE_PATH}/sessions/${encodeURIComponent(sessionId)}/live/calls/${encodeURIComponent(callId)}/audio`,
              audio_ticket: issued.ticket,
              sample_rate: clientSampleRate,
              encoding,
              expires_at: issued.expires_at,
            };
          }

          const contextPolicy = createAgentLiveContextPolicy({
            restrictedHosts: this.service.restrictedHosts,
            allowRestrictedContext:
              lvConfig.provider === "self_hosted" && lvConfig.allow_restricted_context,
          });

          const pendingTurnRequestIds = new Map<string, { messageId: string; requestId: string }>();

          const traceSink: LiveCallTraceSink = {
            appendDelegatedTurn: async (turn) => {
              this.liveDelegationCounter += 1;
              const messageId = `msg_lv_${randomBase64Url(8)}`;
              const requestId = `live:${callId}:${this.liveDelegationCounter}`;
              pendingTurnRequestIds.set(`${turn.turnId}:${turn.task}`, {
                messageId,
                requestId,
              });
              this.emittedUspRequestIds.add(requestId);
              const busy = this.isSessionBusy(runtime);
              const disposition = busy ? (turn.mode === "steer" ? "steered" : "queued") : "started";
              this.service.events.emitDurable(
                {
                  type: "message.created",
                  messageId,
                  role: "user",
                  origin: "user",
                  channel: LIVE_VOICE_CHANNEL,
                  disposition,
                  parts: [{ type: "text", text: turn.task }],
                },
                sessionId,
              );
            },
            appendCallSummary: async (summary) => {
              const markdownBytes = new TextEncoder().encode(summary.markdown);
              const artifact = await this.service.artifacts.put({
                sessionId,
                kind: "markdown",
                title: summary.title,
                mimeType: "text/markdown",
                data: markdownBytes,
                inlinePreview: summary.markdown.slice(0, 500),
              });
              const messageId = `msg_lv_end_${randomBase64Url(8)}`;
              this.service.events.emitDurable(
                {
                  type: "artifact.created",
                  artifactId: artifact.id,
                  messageId,
                  kind: "markdown",
                  title: summary.title,
                  mimeType: "text/markdown",
                  byteSize: markdownBytes.byteLength,
                  etag: artifact.etag,
                  inlinePreview: summary.markdown.slice(0, 500),
                },
                sessionId,
              );
              this.service.events.emitDurable(
                {
                  type: "message.created",
                  messageId,
                  role: "system",
                  origin: "user",
                  channel: LIVE_VOICE_CHANNEL,
                  parts: [{ type: "artifact", artifactId: artifact.id }],
                },
                sessionId,
              );
            },
          };

          const backend: LiveCallBackendBridge = {
            delegate: async (input) => {
              const turnKey = `${input.turnId}:${input.task}`;
              const tracked = pendingTurnRequestIds.get(turnKey);
              pendingTurnRequestIds.delete(turnKey);
              const messageId = tracked?.messageId ?? `msg_lv_${randomBase64Url(8)}`;
              const requestId =
                tracked?.requestId ?? `live:${callId}:${++this.liveDelegationCounter}`;
              if (!tracked) {
                this.emittedUspRequestIds.add(requestId);
              }

              // Voice turns count as an active user reply for escalation acknowledgement.
              await this.service
                .acknowledgeEscalations("all", LIVE_VOICE_CHANNEL, sessionId)
                .catch(() => {});

              // Include user's verbatim transcript so memory provenance (`user_stated`)
              // rests on what the user actually said, plus any staged notes/attachments.
              const textSections: string[] = [input.task];
              if (
                input.userTranscript.trim().length > 0 &&
                input.userTranscript.trim() !== input.task.trim()
              ) {
                textSections.push(
                  `[User verbatim transcript (provenance: user_stated)]\n${input.userTranscript.trim()}`,
                );
              }
              const preparedAttachments: PreparedAttachment[] = [];
              for (const staged of input.stagedContext) {
                if (staged.text?.trim()) {
                  textSections.push(`[Staged note]\n${staged.text.trim()}`);
                }
                if (staged.attachments && staged.attachments.length > 0) {
                  for (const att of staged.attachments) {
                    const bytes = new Uint8Array(Buffer.from(att.data, "base64"));
                    const prepared = await prepareAttachment(
                      bytes,
                      {
                        filename: att.name,
                        mimeType: att.mime_type,
                        maxBytes: this.maxAttachmentBytes,
                        acceptedTypes: ACCEPTED_ATTACHMENT_TYPES,
                      },
                      this.mediaDeps,
                    );
                    preparedAttachments.push(prepared);
                  }
                }
              }

              const composedText = textSections.join("\n\n");
              const content: UserInput =
                preparedAttachments.length > 0
                  ? composeAttachmentUserInput(composedText, preparedAttachments)
                  : composedText;

              const busy = this.isSessionBusy(runtime);
              const disposition = busy
                ? input.mode === "steer"
                  ? "steered"
                  : "queued"
                : "started";
              if (!busy) {
                runtime.pendingRunStart = true;
              }
              const delegateSpan = this.service.telemetry.openSpan({
                name: "agent.live_voice.delegate",
                attributes: sanitizeSpanAttributes({
                  [GEN_AI_ATTRS.CONVENTION_VERSION]: OTEL_GENAI_CONVENTION_VERSION,
                  [GEN_AI_ATTRS.OPERATION_NAME]: "invoke_agent",
                  [AGENT_ATTRS.CALLER]: "live_voice",
                  [AGENT_ATTRS.SESSION_ID]: sessionId,
                  [AGENT_ATTRS.LIVE_VOICE_CALL_ID]: callId,
                  [AGENT_ATTRS.LIVE_VOICE_PROVIDER]: provider.id,
                  [AGENT_ATTRS.LIVE_VOICE_TRANSPORT]: req.transport,
                }),
              });
              this.service.registerPendingSpanParent(sessionId, delegateSpan.asParentRef());
              const submission = await this.service.submit(
                requestId,
                content,
                input.mode === "steer" ? "steer" : "followUp",
                { sessionId, conversational: true },
              );
              void this.service
                .waitForReply(submission)
                .catch(() => {
                  runtime.pendingRunStart = false;
                })
                .finally(() => {
                  delegateSpan.end();
                });
              return { messageId, disposition };
            },
            cancelCurrent: async () => {
              await this.service.stop(false, sessionId);
            },
            cancelSubagent: async () => {
              await this.service.stop(true, sessionId);
            },
            ...(lvConfig.allow_spoken_question_answers
              ? {
                  answerQuestion: async (input) => {
                    const messageId = `msg_lv_q_${randomBase64Url(8)}`;
                    const answerResult = this.service.questions.answer(input.questionId, {
                      sessionId,
                      text: input.answer,
                      optionId: input.optionId,
                      answerMessageId: messageId,
                      resolvedBy: deviceId,
                      now: this.now(),
                    });
                    if (!answerResult.ok) return;
                    const requestId = `live:${callId}:q:${++this.liveDelegationCounter}`;
                    this.emittedUspRequestIds.add(requestId);
                    const llmText = `[Answer to question ${input.questionId}${answerResult.matchedOption ? ` (option: ${answerResult.matchedOption.id})` : ""}]: ${answerResult.answerText}`;
                    const submission = await this.service.submit(requestId, llmText, "followUp", {
                      sessionId,
                      conversational: true,
                      beforeSubmit: () => {
                        this.service.events.emitDurable(
                          {
                            type: "message.created",
                            messageId,
                            role: "user",
                            origin: "user",
                            channel: LIVE_VOICE_CHANNEL,
                            replyTo: input.questionId,
                            ...(answerResult.matchedOption
                              ? { optionId: answerResult.matchedOption.id }
                              : {}),
                            parts: [{ type: "text", text: answerResult.answerText }],
                          },
                          sessionId,
                        );
                        this.service.events.emitDurable(
                          {
                            type: "question.resolved",
                            sessionId,
                            questionId: input.questionId,
                            status: "answered",
                            answerMessageId: messageId,
                            resolvedBy: deviceId,
                          },
                          sessionId,
                        );
                      },
                    });
                    void this.service.waitForReply(submission).catch(() => {});
                  },
                }
              : {}),
            getStatus: () => ({
              activeRun: this.isSessionBusy(runtime),
              queuedCount: runtime.queuedMessages.length,
              activeSubagentCount: 0,
              pendingApprovals: this.service.policy.listPending(this.now(), sessionId).length,
            }),
          };

          const unsubProviderLog = providerSession.onEvent((ev) => {
            if (ev.type === "error") {
              console.error(
                `[unharness] live voice provider error call=${callId} provider=${provider.id} fatal=${String(ev.fatal)}${ev.code ? ` code=${ev.code}` : ""}: ${ev.message}`,
              );
            } else if (ev.type === "disconnected") {
              console.warn(
                `[unharness] live voice provider disconnected call=${callId} provider=${provider.id}${ev.reason ? ` reason=${ev.reason}` : ""}`,
              );
            }
          });

          const controller = new LiveCallController({
            callId,
            sessionId,
            deviceId,
            transport: req.transport,
            voice,
            providerSession,
            backend,
            contextPolicy,
            initialMemory: previousMemory,
            defaultBusyMode: this.defaultBusyMode,
            idleTimeoutMs: lvConfig.idle_timeout_seconds * 1000,
            maxDurationMs: lvConfig.max_call_minutes * 60_000,
            disconnectTimeoutMs: lvConfig.disconnect_timeout_seconds * 1000,
            ...(this.liveMeteringIntervalMs !== undefined
              ? { meteringIntervalMs: this.liveMeteringIntervalMs }
              : {}),
            now: this.now,
            events: {
              onStarted: (ev) => {
                runtime.log.emitLiveStarted(ev);
              },
              onStatus: (ev) => {
                this.liveCallRegistry.updateStatus(callId, ev);
                runtime.log.emitLiveStatus(ev);
              },
              onTranscript: (ev) => {
                runtime.log.emitLiveTranscript(ev);
              },
              onEnded: (ev) => {
                unsubProviderLog();
                if (ev.reason === "error" || ev.reason === "disconnected") {
                  console.warn(
                    `[unharness] live voice call ended call=${callId} provider=${provider.id} reason=${ev.reason} duration=${ev.duration_seconds}s${ev.detail ? ` detail=${ev.detail}` : ""}`,
                  );
                }
                runtime.log.emitLiveEnded(ev);
                this.cleanupLiveCallState(callId, sessionId);
              },
            },
            traceSink,
            onActionRejected: (record) => {
              console.warn(
                `[unharness] live voice action rejected call=${callId} kind=${record.action.kind} reason=${record.reason}`,
              );
            },
            onMeter: (sample) => {
              this.service.liveVoiceUsage.recordSeconds(
                provider.id,
                req.transport,
                sample.deltaSeconds,
                this.now(),
              );
              if (
                !sample.final &&
                dailyBudgetSeconds > 0 &&
                this.service.liveVoiceUsage.getDailySeconds(this.now()) >= dailyBudgetSeconds
              ) {
                this.trackLiveCallEnd(
                  controller.end("max_duration", "Daily Live Voice budget reached"),
                );
              }
            },
          });

          const activeState: ActiveLiveCallState = {
            callId,
            sessionId,
            deviceId,
            transport: req.transport,
            providerId: provider.id,
            controller,
            contextPolicy,
            providerSession,
            relays: new Set(),
            audioSink,
            audioStream,
            providerSampleRate,
            clientSampleRate,
            encoding,
          };

          this.liveCallRegistry.startOrTransfer({
            callId,
            sessionId,
            deviceId,
            transport: req.transport,
            voice,
          });
          this.activeLiveCalls.set(callId, activeState);
          this.activeLiveCallBySession.set(sessionId, activeState);
          this.service.liveVoiceUsage.recordCallStart(provider.id, req.transport, this.now());

          controller.start();
          return responseBody;
        },
      );
    } catch (error) {
      if (error instanceof UspProblemError) {
        return problemResponse(error.status, error.code, { detail: error.detail });
      }
      return problemResponse(502, "invalid_request", {
        title: "Live Voice Provider Error",
        detail: error instanceof Error ? error.message : "Failed to start Live Voice call",
      });
    }

    if (execution.status === "conflict") {
      return problemResponse(409, "invalid_request", {
        title: execution.problem.title,
        detail: execution.problem.detail,
      });
    }

    return jsonResponse(execution.value, 201);
  }

  private async handleStageLiveCallContext(
    sessionId: string,
    callId: string,
    request: Request,
    deviceId: string,
  ): Promise<Response> {
    if (!this.isLiveVoiceEnabled() || !this.liveVoiceConfig?.context_staging) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Live Voice context staging is not enabled on this backend",
      });
    }

    const runtime = this.getSessionRuntime(sessionId);
    if (!runtime) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }

    const maxBodyBytes = Math.max(256 * 1024, Math.ceil(this.maxAttachmentBytes * 1.5) + 65_536);
    const body = await this.readJsonBody(request, maxBodyBytes);
    if (!body.ok) return body.response;

    const parsed = StageLiveCallContextRequestSchema.safeParse(body.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        detail: parsed.error.message,
      });
    }
    const req = parsed.data;

    const activeCall = this.activeLiveCalls.get(callId);
    if (!activeCall || activeCall.sessionId !== sessionId || activeCall.controller.isEnded()) {
      return problemResponse(404, "not_found", {
        detail: `Active Live Voice call "${callId}" not found`,
      });
    }

    if (req.attachments && req.attachments.length > 0) {
      for (const att of req.attachments) {
        const bytes = new Uint8Array(Buffer.from(att.data, "base64"));
        try {
          await prepareAttachment(
            bytes,
            {
              filename: att.name,
              mimeType: att.mime_type,
              maxBytes: this.maxAttachmentBytes,
              acceptedTypes: ACCEPTED_ATTACHMENT_TYPES,
            },
            this.mediaDeps,
          );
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

    const execution = await this.idempotency.execute<StageLiveCallContextResponse>(
      {
        deviceId,
        route: `POST /sessions/${sessionId}/live/calls/${callId}/context`,
        idempotencyKey: req.idempotency_key,
      },
      req,
      async () => {
        const staged = await activeCall.controller.stageContext({
          text: req.text,
          attachments: req.attachments,
        });
        return {
          staged_id: staged.stagedId,
          call_id: callId,
        };
      },
    );

    if (execution.status === "conflict") {
      return problemResponse(409, "invalid_request", {
        title: execution.problem.title,
        detail: execution.problem.detail,
      });
    }

    return jsonResponse(execution.value, 202);
  }

  private async handleEndLiveCall(sessionId: string, callId: string): Promise<Response> {
    if (!this.isLiveVoiceEnabled()) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Live Voice is not enabled on this backend",
      });
    }

    if (!this.getSessionRuntime(sessionId)) {
      return problemResponse(404, "not_found", {
        detail: `Session "${sessionId}" not found`,
      });
    }

    const activeCall = this.activeLiveCalls.get(callId);
    if (!activeCall || activeCall.sessionId !== sessionId) {
      // Idempotent DELETE per USP §11.
      return new Response(null, { status: 204 });
    }

    this.closeLiveCallRelays(activeCall, 1000, "ended");
    this.liveAudioTickets.revokeForCall(callId);
    await activeCall.controller.end("ended");
    return new Response(null, { status: 204 });
  }
}
