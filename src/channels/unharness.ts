import type { Database } from "bun:sqlite";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { UserInput } from "@earendil-works/pi-durable";
import {
  type ApprovalOption,
  type ApprovalRequest,
  type ApprovalResolutionItem,
  type ApprovalResolutionResult,
  type BusyMode,
  type CommandInfo,
  HistoryQuerySchema,
  type InfoResponse,
  type MessagePart,
  PairRequestSchema,
  type PairResponse,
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
  ALL_SCOPES,
  buildClearCookieHeader,
  buildSessionCookieHeader,
  constantTimeEqual,
  createStaticBundleHandler,
  DEFAULT_PAIRING_CODE_TTL_MS,
  type DeviceRecord,
  DeviceRegistry,
  type DeviceStore,
  formatPairingUrl,
  IdempotencyStore,
  jsonResponse,
  type MintedPairingCode,
  type MintPairingCodeOptions,
  problemResponse,
  randomBase64Url,
  type SessionEventLog,
  type StaticBundleHandler,
  sha256Hex,
  UspSessionHub,
} from "@unharness/protocol/server";
import { DEFAULT_SESSION_ID, type SessionEvent } from "../events/types.ts";
import type { ApprovalRecord } from "../policy/gate.ts";
import type { AgentService } from "../service.ts";
import { handleSlashCommand } from "./commands.ts";
import { buildUserInput, prepareImageAttachment } from "./media.ts";

/**
 * Host slash commands exposed in `GET /usp/v0/info`.
 *
 * Intentionally excludes `/approve`, `/deny`, and `/approvals`: per USP §4–5,
 * approvals MUST only resolve through `POST /usp/v0/approvals/resolve` with an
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
const MAX_TRANSCRIBE_BYTES = 25 * 1024 * 1024;
const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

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
 * Durable SQLite pairing-code store so out-of-band CLI tools (`scripts/pair.ts`)
 * can mint single-use expiring 256-bit pairing codes accepted by a running daemon.
 */
export class SqlitePairingCodeStore {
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

  async mint(options: MintPairingCodeOptions = {}): Promise<MintedPairingCode> {
    const rawScopes = options.scopes ?? ALL_SCOPES;
    if (rawScopes.length === 0) {
      throw new TypeError("Pairing code must carry at least one scope");
    }
    const scopes: Scope[] = [];
    for (const scope of rawScopes) {
      const parsed = ScopeSchema.safeParse(scope);
      if (!parsed.success) {
        throw new TypeError(`Invalid USP scope: ${String(scope)}`);
      }
      if (!scopes.includes(parsed.data)) {
        scopes.push(parsed.data);
      }
    }

    const ttlMs = options.ttlMs ?? DEFAULT_PAIRING_CODE_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
      throw new RangeError(`ttlMs must be > 0, got ${String(ttlMs)}`);
    }

    const nowMs = options.now ?? Date.now();
    this.pruneExpired(nowMs);

    const code = randomBase64Url(32);
    const codeHash = await sha256Hex(code);
    const expiresAtMs = nowMs + ttlMs;

    this.db
      .prepare(
        `INSERT INTO usp_pairing_codes (code_hash, scopes_json, expires_at_ms, created_at_ms)
         VALUES (?, ?, ?, ?)`,
      )
      .run(codeHash, JSON.stringify(scopes), expiresAtMs, nowMs);

    return {
      code,
      scopes,
      expires_at: new Date(expiresAtMs).toISOString(),
      expires_at_ms: expiresAtMs,
      pair_fragment: `#pair=${code}`,
    };
  }

  /** Atomically consumes a matching, unexpired pairing code in constant time. */
  async consume(code: string, nowMs = Date.now()): Promise<{ scopes: Scope[] } | null> {
    if (!code) return null;
    const candidateHash = await sha256Hex(code);

    const tx = this.db.transaction((): { scopes: Scope[] } | null => {
      const rows = this.db
        .prepare("SELECT code_hash, scopes_json, expires_at_ms FROM usp_pairing_codes")
        .all() as PairingCodeRow[];

      let matched: PairingCodeRow | null = null;
      for (const row of rows) {
        if (constantTimeEqual(row.code_hash, candidateHash)) {
          matched = row;
        }
      }
      if (!matched) {
        return null;
      }

      const deleted = this.db
        .prepare("DELETE FROM usp_pairing_codes WHERE code_hash = ?")
        .run(matched.code_hash);
      if (deleted.changes !== 1 || nowMs >= matched.expires_at_ms) {
        return null;
      }
      const scopes = parseScopesJson(matched.scopes_json);
      return scopes.length > 0 ? { scopes } : null;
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

interface QueuedFollowUp {
  messageId: string;
  requestId: string;
  content: UserInput;
}

export interface UnharnessChannelOptions {
  service: AgentService;
  bind?: string;
  port?: number;
  backendId?: string;
  displayName?: string;
  defaultBusyMode?: BusyMode;
  maxAttachmentBytes?: number;
  publicOrigin?: string;
  allowedOrigins?: readonly string[];
  staticDir?: string | null;
  keepaliveIntervalMs?: number;
  transcribeAudio?: (audioPath: string) => Promise<string>;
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

function audioExtensionForContentType(contentType: string): string {
  const lower = contentType.toLowerCase();
  if (lower.includes("mp4") || lower.includes("m4a")) return ".m4a";
  if (lower.includes("ogg")) return ".ogg";
  if (lower.includes("wav")) return ".wav";
  if (lower.includes("mpeg") || lower.includes("mp3")) return ".mp3";
  return ".webm";
}

/**
 * First-class Unharness Session Protocol (`usp/0`) channel wired to the personal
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
  private readonly keepaliveIntervalMs?: number;
  private readonly transcribeAudio?: (audioPath: string) => Promise<string>;
  private readonly now: () => number;

  private readonly deviceStore: SqliteDeviceStore;
  private readonly pairingStore: SqlitePairingCodeStore;
  readonly devices: DeviceRegistry;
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
  private pendingRunStart = false;

  constructor(options: UnharnessChannelOptions) {
    this.service = options.service;
    this.bind = options.bind ?? "127.0.0.1";
    this.requestedPort = options.port ?? 4174;
    this.backendId = options.backendId ?? "personal-agent";
    this.displayName = options.displayName ?? "Personal Assistant";
    this.defaultBusyMode = options.defaultBusyMode ?? "steer";
    this.maxAttachmentBytes = options.maxAttachmentBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    this.publicOrigin = options.publicOrigin?.trim() ? options.publicOrigin.trim() : null;
    this.configuredAllowedOrigins = (options.allowedOrigins ?? [])
      .map((origin) => origin.trim())
      .filter(Boolean);
    this.keepaliveIntervalMs = options.keepaliveIntervalMs;
    this.transcribeAudio = options.transcribeAudio;
    this.now = options.now ?? Date.now;

    const db = this.service.store.appDb;
    this.initSessionStateSchema(db);
    this.deviceStore = new SqliteDeviceStore(db);
    this.pairingStore = new SqlitePairingCodeStore(db);

    const secureCookie = this.publicOrigin ? this.publicOrigin.startsWith("https://") : false;
    this.devices = new DeviceRegistry({
      store: this.deviceStore,
      cookie: { secure: secureCookie },
      now: this.now,
    });
    this.idempotency = new IdempotencyStore({ now: this.now });
    this.hub = new UspSessionHub({ now: this.now });

    const busMeta = this.service.events.getMeta(DEFAULT_SESSION_ID);
    this.mainSession = this.hub.createSession({
      id: DEFAULT_SESSION_ID,
      title: this.displayName,
      default: true,
      epoch: busMeta.epoch,
    });

    this.staticBundleHandler = options.staticDir?.trim()
      ? createStaticBundleHandler({ rootDir: options.staticDir.trim() })
      : null;

    this.hydrateFromBusAndPolicy();
    this.unsubscribeEvents = this.service.events.subscribeSession(DEFAULT_SESSION_ID, (event) => {
      this.handleBusEvent(event);
    });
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
    }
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
          { ts },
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
          { ts },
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
            parts,
          },
          { ts },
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
          { ts },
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
          { ts },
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
          { ts },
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
          { ts },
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
          { ts },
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
        this.mainSession.appendDurable("approval.requested", request, { ts });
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
          { ts },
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
          { ts },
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
    this.emittedUspRequestIds.add(next.requestId);
    this.mainSession.appendDurable("message.updated", {
      message_id: next.messageId,
      status: "started",
    });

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

  get url(): string {
    const port = this.server?.port ?? this.requestedPort;
    return `http://${this.bind}:${port}`;
  }

  get port(): number {
    return this.server?.port ?? this.requestedPort;
  }

  /** Mint a single-use expiring 256-bit pairing code (stored hashed in SQLite). */
  async mintPairingCode(options: MintPairingCodeOptions = {}): Promise<MintedPairingCode> {
    return this.pairingStore.mint({ ...options, now: options.now ?? this.now() });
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
      return this.handleInfo(auth.device.scopes);
    }

    if (method === "DELETE" && subPath === "/devices/current") {
      const auth = await this.devices.authenticateRequest(request, { allowedOrigins });
      if (!auth.ok) return auth.response();
      this.devices.revokeDevice(auth.device.device_id);
      const headers: Record<string, string> = {};
      if (auth.authMode === "cookie") {
        const secure = this.publicOrigin ? this.publicOrigin.startsWith("https://") : false;
        headers["set-cookie"] = buildClearCookieHeader({ secure });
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
      return this.hub.openBackendStream({
        keepaliveIntervalMs: this.keepaliveIntervalMs,
        signal: request.signal,
      });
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

    if (method === "GET" && subPath.startsWith("/artifacts/")) {
      const auth = await this.devices.authenticateRequest(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return problemResponse(501, "capability_unsupported", {
        detail: "Artifacts are not enabled on this backend",
      });
    }

    if (method === "POST" && subPath === "/transcribe") {
      const auth = await this.devices.authenticateRequest(request, {
        requiredScope: "send",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return this.handleTranscribe(request);
    }

    if (
      (method === "POST" && subPath === "/push/subscriptions") ||
      (method === "DELETE" && subPath.startsWith("/push/subscriptions/"))
    ) {
      const auth = await this.devices.authenticateRequest(request, {
        requiredScope: "read",
        allowedOrigins,
      });
      if (!auth.ok) return auth.response();
      return problemResponse(501, "capability_unsupported", {
        detail: "Web Push is not enabled on this backend",
      });
    }

    // Fail closed with 401 on any unknown /usp/v0/* route before returning 404.
    const auth = await this.devices.authenticateRequest(request, { allowedOrigins });
    if (!auth.ok) return auth.response();
    return problemResponse(404, "not_found", { detail: `Unknown USP route: ${method} ${subPath}` });
  }

  private async handlePair(request: Request): Promise<Response> {
    const bodyResult = await this.readJsonBody(request, 16 * 1024);
    if (!bodyResult.ok) return bodyResult.response;

    const parsed = PairRequestSchema.safeParse(bodyResult.data);
    if (!parsed.success) {
      return problemResponse(400, "invalid_request", {
        title: "Invalid Pairing Request",
        detail: "Request must include code, device_name, and credential ('cookie' or 'bearer')",
      });
    }

    const req = parsed.data;
    const nowMs = this.now();

    // Support both DeviceRegistry in-memory codes and durable SQLite pairing codes (for CLI).
    const regResult = await this.devices.exchangePairingCode(req, { now: nowMs });
    if (regResult.ok) {
      const headers = regResult.setCookieHeader
        ? { "set-cookie": regResult.setCookieHeader }
        : undefined;
      return jsonResponse(regResult.response, 200, headers);
    }

    const consumed = await this.pairingStore.consume(req.code, nowMs);
    if (!consumed) {
      return problemResponse(401, "pairing_invalid", {
        title: "Invalid or Expired Pairing Code",
        detail: "The pairing code is unknown, expired, or has already been used",
      });
    }

    const token = randomBase64Url(32);
    const tokenHash = await sha256Hex(token);
    const deviceId = `dev_${randomBase64Url(12)}`;
    const record: DeviceRecord = {
      device_id: deviceId,
      device_name: req.device_name,
      token_hash: tokenHash,
      scopes: consumed.scopes,
      credential: req.credential,
      created_at: new Date(nowMs).toISOString(),
      revoked_at: null,
    };
    this.deviceStore.save(record);

    if (req.credential === "cookie") {
      const secure = this.publicOrigin ? this.publicOrigin.startsWith("https://") : false;
      const body: PairResponse = {
        device_id: deviceId,
        scopes: [...consumed.scopes],
      };
      return jsonResponse(body, 200, {
        "set-cookie": buildSessionCookieHeader(token, { secure }),
      });
    }

    const body: PairResponse = {
      device_id: deviceId,
      token,
      scopes: [...consumed.scopes],
    };
    return jsonResponse(body, 200);
  }

  private handleInfo(scopes: readonly Scope[]): Response {
    const info: InfoResponse = {
      protocol: USP_PROTOCOL_VERSION,
      backend_id: this.backendId,
      display_name: this.displayName,
      default_busy_mode: this.defaultBusyMode,
      max_attachment_bytes: this.maxAttachmentBytes,
      scopes: [...scopes],
      commands: UNHARNESS_COMMANDS.map((cmd) => ({ ...cmd })),
      capabilities: {
        create_session: false,
        steer: true,
        follow_up: true,
        stop: true,
        approvals: true,
        batch_approvals: true,
        questions: false,
        artifacts: false,
        voice_stt: Boolean(this.transcribeAudio),
        push: false,
      },
    };
    return jsonResponse(info);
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
    const images: ImageContent[] = [];
    if (req.attachments && req.attachments.length > 0) {
      for (const attachment of req.attachments) {
        const decoded = Buffer.from(attachment.data, "base64");
        if (decoded.byteLength > this.maxAttachmentBytes) {
          return problemResponse(413, "payload_too_large", {
            detail: `Attachment "${attachment.name}" exceeds ${this.maxAttachmentBytes} bytes`,
          });
        }
        if (attachment.mime_type.toLowerCase().startsWith("image/")) {
          const prepared = await prepareImageAttachment(decoded, {
            filename: attachment.name,
            mimeType: attachment.mime_type,
          });
          if (prepared) images.push(prepared);
        }
      }
    }

    const execution = await this.idempotency.execute<SendMessageResponse>(
      {
        deviceId,
        route: `POST /sessions/${DEFAULT_SESSION_ID}/messages`,
        idempotencyKey: req.idempotency_key,
      },
      req,
      async () => {
        const rawText = req.text ?? "";
        const messageId = `msg_u_${randomBase64Url(8)}`;
        const userParts: MessagePart[] = rawText
          ? [{ type: "text", text: rawText }]
          : [{ type: "text", text: "[Attachment]" }];

        // Host slash commands (excluding /approve, /deny, /approvals) run without a model turn.
        const slash = rawText ? parseSlashCommandText(rawText) : null;
        if (slash) {
          this.mainSession.appendDurable("message.created", {
            message_id: messageId,
            role: "user",
            origin: "user",
            idempotency_key: req.idempotency_key,
            disposition: "handled",
            parts: userParts,
          });
          const reply = await handleSlashCommand(this.service, slash.name, slash.args);
          this.mainSession.appendDurable("message.created", {
            message_id: `msg_sys_${randomBase64Url(8)}`,
            role: "system",
            origin: "user",
            parts: [{ type: "text", text: reply ?? "Done." }],
          });
          return { message_id: messageId, disposition: "handled" };
        }

        const requestId = `usp:${messageId}`;
        const content = buildUserInput(
          rawText || (images.length > 0 ? "[Image]" : "[Attachment]"),
          images.length > 0 ? images : undefined,
        );

        const busy = this.isSessionBusy();
        const mode: BusyMode = req.mode ?? this.defaultBusyMode;

        if (busy && mode === "follow_up") {
          this.queuedMessages.push({ messageId, requestId, content });
          this.mainSession.appendDurable("message.created", {
            message_id: messageId,
            role: "user",
            origin: "user",
            idempotency_key: req.idempotency_key,
            disposition: "queued",
            parts: userParts,
          });
          return { message_id: messageId, disposition: "queued" };
        }

        const disposition = busy ? "steered" : "started";
        if (!busy) {
          this.pendingRunStart = true;
        }
        this.emittedUspRequestIds.add(requestId);
        this.mainSession.appendDurable("message.created", {
          message_id: messageId,
          role: "user",
          origin: "user",
          idempotency_key: req.idempotency_key,
          disposition,
          parts: userParts,
        });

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

    if (execution.status === "conflict") {
      return problemResponse(409, "invalid_request", {
        title: execution.problem.title,
        detail: execution.problem.detail,
      });
    }
    return jsonResponse(execution.value, 202);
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
            this.mainSession.appendDurable("message.updated", {
              message_id: req.target_id,
              status: "canceled",
            });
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
    if (!this.transcribeAudio) {
      return problemResponse(501, "capability_unsupported", {
        detail: "Voice transcription is not enabled on this backend",
      });
    }

    const buf = new Uint8Array(await request.arrayBuffer());
    if (buf.byteLength === 0) {
      return problemResponse(400, "invalid_request", { detail: "Empty audio payload" });
    }
    if (buf.byteLength > MAX_TRANSCRIBE_BYTES) {
      return problemResponse(413, "payload_too_large", {
        detail: `Audio payload exceeds ${MAX_TRANSCRIBE_BYTES} bytes`,
      });
    }

    const tempDir = await mkdtemp(join(tmpdir(), "agent-usp-stt-"));
    try {
      const ext = audioExtensionForContentType(request.headers.get("content-type") ?? "");
      const audioPath = join(tempDir, `recording${ext}`);
      await writeFile(audioPath, buf);
      const text = await this.transcribeAudio(audioPath);
      return jsonResponse({ text });
    } finally {
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
