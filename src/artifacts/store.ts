import type { Database } from "bun:sqlite";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, unlink } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import { splitTelegramMessages } from "../channels/telegram-format.ts";
import { type ArtifactDraft, type ArtifactKind, DEFAULT_SESSION_ID } from "../events/types.ts";
import {
  type ConfidentialityLabel,
  type IntegrityLabel,
  isConfidentialityLabel,
  isIntegrityLabel,
} from "../policy/labels.ts";

export const MAX_INLINE_PREVIEW_BYTES = 4_096;
export const DEFAULT_MAX_ARTIFACT_BYTES = 10 * 1024 * 1024; // 10 MiB
export const DEFAULT_ARTIFACT_TTL_MS = 7 * 24 * 60 * 60 * 1_000; // 7 days
export const DEFAULT_MAX_ARTIFACTS_PER_SESSION = 200;
export const DEFAULT_MAX_TOTAL_ARTIFACT_BYTES = 256 * 1024 * 1024; // 256 MiB

const SAFE_ARTIFACT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface ArtifactRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  readonly etag: string;
  readonly inlinePreview: string | null;
  readonly integrity: IntegrityLabel;
  readonly confidentiality: ConfidentialityLabel;
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface PutArtifactInput {
  readonly sessionId?: string;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly mimeType: string;
  readonly data: Uint8Array | string;
  readonly inlinePreview?: string | null;
  readonly integrity?: IntegrityLabel;
  readonly confidentiality?: ConfidentialityLabel;
  readonly ttlMs?: number;
}

export interface ArtifactStoreOptions {
  /** Maximum byte size for a single artifact blob (default: 10 MiB). */
  readonly maxBytes?: number;
  /** Default TTL in ms before an artifact expires (default: 7 days). */
  readonly defaultTtlMs?: number;
  /** Maximum retained artifacts per session (default: 200). */
  readonly maxArtifactsPerSession?: number;
  /** Maximum total retained bytes across all sessions (default: 256 MiB; 0 disables). */
  readonly maxTotalBytes?: number;
  /** Run automatic retention cleanup every N puts (default: 1). */
  readonly pruneInterval?: number;
  readonly now?: () => number;
}

export type ArtifactReadResult =
  | {
      readonly notModified: true;
      readonly record: ArtifactRecord;
      readonly etag: string;
    }
  | {
      readonly notModified: false;
      readonly record: ArtifactRecord;
      readonly etag: string;
      readonly data: Uint8Array;
    };

export interface ArtifactPruneResult {
  readonly deletedCount: number;
  readonly deletedIds: readonly string[];
}

interface ArtifactRow {
  id: string;
  session_id: string;
  kind: ArtifactKind;
  title: string;
  mime_type: string;
  size_bytes: number;
  etag: string;
  inline_preview: string | null;
  integrity?: string | null;
  confidentiality?: string | null;
  created_at: number;
  expires_at: number;
}

function rowToRecord(row: ArtifactRow): ArtifactRecord {
  return {
    id: row.id,
    sessionId: row.session_id,
    kind: row.kind,
    title: row.title,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    etag: row.etag,
    inlinePreview: row.inline_preview,
    integrity: isIntegrityLabel(row.integrity) ? row.integrity : "trusted",
    confidentiality: isConfidentialityLabel(row.confidentiality) ? row.confidentiality : "private",
    createdAt: row.created_at,
    expiresAt: row.expires_at,
  };
}

/**
 * Truncates a string to at most `maxBytes` UTF-8 bytes without splitting
 * multi-byte characters or surrogate pairs.
 */
export function truncateUtf8Bytes(text: string, maxBytes = MAX_INLINE_PREVIEW_BYTES): string {
  const limit = Math.max(0, Math.floor(maxBytes));
  if (limit === 0) return "";
  if (Buffer.byteLength(text, "utf8") <= limit) return text;

  const ellipsis = "…";
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  const target = limit >= ellipsisBytes ? limit - ellipsisBytes : limit;

  let out = "";
  let used = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > target) break;
    out += ch;
    used += chBytes;
  }
  return limit >= ellipsisBytes ? `${out}${ellipsis}` : out;
}

/** Computes the lowercase hex SHA-256 digest used as an artifact ETag. */
export function computeSha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Formats a raw SHA-256 hex digest as a strong HTTP ETag header value. */
export function formatHttpEtag(etag: string): string {
  return `"${etag}"`;
}

/** Checks whether an `If-None-Match` header value matches the given artifact ETag. */
export function matchesEtag(ifNoneMatch: string | null | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (!trimmed) return false;
  if (trimmed === "*") return true;

  const expected = Buffer.from(etag, "utf8");
  for (const rawToken of trimmed.split(",")) {
    let token = rawToken.trim();
    if (token.startsWith("W/")) token = token.slice(2).trim();
    if (token.startsWith('"') && token.endsWith('"') && token.length >= 2) {
      token = token.slice(1, -1);
    }
    const candidate = Buffer.from(token, "utf8");
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      return true;
    }
  }
  return false;
}

export interface CopyDraft {
  readonly title: string;
  readonly text: string;
  readonly draft?: ArtifactDraft;
}

const MAX_DRAFT_TITLE_CHARS = 60;
const MAX_DRAFT_EMAIL_CHARS = 254;
const MAX_DRAFT_PHONE_CHARS = 32;
const MAX_DRAFT_SUBJECT_CHARS = 200;

const SAFE_EMAIL_RE =
  /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const SAFE_PHONE_RE = /^\+?[0-9][0-9().-]*$/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates optional `<copy>` hand-off metadata (`channel`, `to`, `subject`) for `artifact.created.draft`.
 * Any invalid channel, recipient, or subject falls back cleanly to `{ channel: "other" }`.
 */
export function validateDraftMetadata(input: {
  readonly channel?: string;
  readonly to?: string;
  readonly subject?: string;
}): ArtifactDraft {
  const rawChannel = input.channel?.trim().toLowerCase();
  if (rawChannel !== "email" && rawChannel !== "sms") {
    return { channel: "other" };
  }

  const rawTo = input.to?.trim();
  if (rawChannel === "email") {
    let validTo: string | undefined;
    if (rawTo !== undefined && rawTo.length > 0) {
      if (
        rawTo.length > MAX_DRAFT_EMAIL_CHARS ||
        hasControlChars(rawTo) ||
        !SAFE_EMAIL_RE.test(rawTo)
      ) {
        return { channel: "other" };
      }
      validTo = rawTo;
    }

    const rawSubject = input.subject?.trim();
    let validSubject: string | undefined;
    if (rawSubject !== undefined && rawSubject.length > 0) {
      if (rawSubject.length > MAX_DRAFT_SUBJECT_CHARS || hasControlChars(rawSubject)) {
        return { channel: "other" };
      }
      validSubject = rawSubject;
    }

    return {
      channel: "email",
      ...(validTo ? { to: validTo } : {}),
      ...(validSubject ? { subject: validSubject } : {}),
    };
  }

  // channel === "sms"
  let validTo: string | undefined;
  if (rawTo !== undefined && rawTo.length > 0) {
    if (rawTo.length > MAX_DRAFT_PHONE_CHARS || hasControlChars(rawTo)) {
      return { channel: "other" };
    }
    const compactPhone = rawTo.replace(/\s+/g, "");
    const digits = compactPhone.replace(/\D/g, "");
    if (!SAFE_PHONE_RE.test(compactPhone) || digits.length < 3 || digits.length > 15) {
      return { channel: "other" };
    }
    validTo = compactPhone;
  }

  return {
    channel: "sms",
    ...(validTo ? { to: validTo } : {}),
  };
}

function sanitizeDraftTitle(raw: string): string | undefined {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (!collapsed) return undefined;
  if (collapsed.length <= MAX_DRAFT_TITLE_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_DRAFT_TITLE_CHARS - 1).trimEnd()}…`;
}

function isStandaloneFencedCodeBlock(text: string): boolean {
  const lines = text.trim().split("\n");
  if (lines.length < 2) return false;
  const openMatch = /^(`{3,}|~{3,})[a-zA-Z0-9_+-]*[ \t]*$/.exec(lines[0] ?? "");
  if (!openMatch?.[1]) return false;
  const fence = openMatch[1];
  const closeRe = new RegExp(`^${fence[0]}{${fence.length},}[ \\t]*$`);
  for (let i = 1; i < lines.length - 1; i += 1) {
    if (closeRe.test(lines[i] ?? "")) return false;
  }
  return closeRe.test(lines[lines.length - 1] ?? "");
}

function inferDraftTitle(body: string, explicitTitle?: string): string | undefined {
  const explicit = explicitTitle ? sanitizeDraftTitle(explicitTitle) : undefined;
  if (explicit) return explicit;

  const lines = body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const firstLine = lines[0];
  if (!firstLine) return undefined;

  for (const line of lines.slice(0, 4)) {
    const subjectMatch = /^subject:\s*(.+)$/i.exec(line);
    if (subjectMatch?.[1]) {
      const subjectTitle = sanitizeDraftTitle(subjectMatch[1]);
      if (subjectTitle) return subjectTitle;
    }
    if (!/^(?:to|cc|bcc|from|reply-to):/i.test(line)) break;
  }

  const headingMatch = /^#{1,6}\s+(.+?)\s*#*$/.exec(firstLine);
  if (headingMatch?.[1]) {
    return sanitizeDraftTitle(headingMatch[1]);
  }

  return undefined;
}

/**
 * Extracts `<copy>...</copy>` draft artifacts from an assistant reply using the
 * same fenced-code-aware parser as Telegram delivery. Standalone fenced code or
 * Mermaid blocks are skipped because rich clients already render them inline
 * with copy controls.
 */
export function extractCopyDrafts(text: string): CopyDraft[] {
  const candidates = splitTelegramMessages(text).filter(
    (segment) => segment.kind === "copy" && !isStandaloneFencedCodeBlock(segment.text),
  );
  return candidates.map((segment, idx) => {
    const validated = validateDraftMetadata({
      channel: segment.channel,
      to: segment.to,
      subject: segment.subject,
    });
    const titleHint =
      segment.title ?? (validated.channel === "email" ? validated.subject : undefined);
    return {
      title:
        inferDraftTitle(segment.text, titleHint) ??
        (candidates.length === 1 ? "Draft" : `Draft ${idx + 1}`),
      text: segment.text,
      ...(validated.channel !== "other" ? { draft: validated } : {}),
    };
  });
}

/**
 * Bounded, owner-only Artifact Store.
 *
 * - Stores immutable blobs under `.state/artifacts/` (`0700` directory, `0600` files).
 * - Stores metadata in the `artifacts` table of `app.sqlite`.
 * - Enforces canonical path containment, `O_NOFOLLOW`, single-link ownership checks,
 *   byte-size caps, SHA-256 ETags, and automatic TTL + count retention pruning.
 */
export class ArtifactStore {
  private readonly db: Database;
  private readonly artifactsDir: string;
  private readonly maxBytes: number;
  private readonly defaultTtlMs: number;
  private readonly maxArtifactsPerSession: number;
  private readonly maxTotalBytes: number;
  private readonly pruneInterval: number;
  private readonly now: () => number;
  private putsSincePrune = 0;

  constructor(db: Database, artifactsDir: string, options: ArtifactStoreOptions = {}) {
    this.db = db;
    this.artifactsDir = resolve(artifactsDir);
    this.maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_MAX_ARTIFACT_BYTES));
    this.defaultTtlMs = Math.max(1, Math.floor(options.defaultTtlMs ?? DEFAULT_ARTIFACT_TTL_MS));
    this.maxArtifactsPerSession = Math.max(
      1,
      Math.floor(options.maxArtifactsPerSession ?? DEFAULT_MAX_ARTIFACTS_PER_SESSION),
    );
    this.maxTotalBytes = Math.max(
      0,
      Math.floor(options.maxTotalBytes ?? DEFAULT_MAX_TOTAL_ARTIFACT_BYTES),
    );
    this.pruneInterval = Math.max(1, Math.floor(options.pruneInterval ?? 1));
    this.now = options.now ?? Date.now;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS artifacts (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        etag TEXT NOT NULL,
        inline_preview TEXT,
        integrity TEXT NOT NULL DEFAULT 'trusted',
        confidentiality TEXT NOT NULL DEFAULT 'private',
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_artifacts_session_created
        ON artifacts (session_id, created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_artifacts_expires
        ON artifacts (expires_at);
    `);

    const columns = new Set(
      (
        this.db.prepare("PRAGMA table_info(artifacts)").all() as Array<{
          name: string;
        }>
      ).map((col) => col.name),
    );
    if (!columns.has("integrity")) {
      this.db.exec("ALTER TABLE artifacts ADD COLUMN integrity TEXT NOT NULL DEFAULT 'trusted'");
    }
    if (!columns.has("confidentiality")) {
      this.db.exec(
        "ALTER TABLE artifacts ADD COLUMN confidentiality TEXT NOT NULL DEFAULT 'private'",
      );
    }
  }

  private assertSafeId(id: string): string {
    if (!SAFE_ARTIFACT_ID_RE.test(id)) {
      throw new Error("Invalid artifact ID: path traversal rejected");
    }
    return id;
  }

  private async ensureArtifactsDir(): Promise<string> {
    await mkdir(this.artifactsDir, { recursive: true, mode: 0o700 });
    const info = await lstat(this.artifactsDir);
    const uid = process.getuid?.();
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error("Artifacts directory must be a private directory, not a symlink");
    }
    if (uid !== undefined && info.uid !== uid) {
      throw new Error("Artifacts directory must be owned by current user");
    }
    if ((info.mode & 0o077) !== 0) {
      throw new Error("Artifacts directory must have owner-only permissions (0700)");
    }
    return realpath(this.artifactsDir);
  }

  private async resolveBlobPath(id: string): Promise<string> {
    this.assertSafeId(id);
    const canonicalDir = await this.ensureArtifactsDir();
    const candidate = resolve(canonicalDir, id);
    if (dirname(candidate) !== canonicalDir || !candidate.startsWith(`${canonicalDir}${sep}`)) {
      throw new Error("Artifact path escapes store root");
    }
    return candidate;
  }

  /** Persists a new artifact blob and its SQLite metadata record. */
  async put(input: PutArtifactInput): Promise<ArtifactRecord> {
    const bytes = typeof input.data === "string" ? Buffer.from(input.data, "utf8") : input.data;
    if (bytes.byteLength > this.maxBytes) {
      throw new Error(
        `Artifact exceeds maximum size (${bytes.byteLength} > ${this.maxBytes} bytes)`,
      );
    }

    const sessionId = input.sessionId?.trim() || DEFAULT_SESSION_ID;
    const title = input.title.trim() || "Artifact";
    const mimeType = input.mimeType.trim() || "application/octet-stream";
    const etag = computeSha256Hex(bytes);
    const inlinePreview =
      input.inlinePreview != null
        ? truncateUtf8Bytes(input.inlinePreview, MAX_INLINE_PREVIEW_BYTES)
        : null;
    const integrity: IntegrityLabel = input.integrity ?? "trusted";
    const confidentiality: ConfidentialityLabel = input.confidentiality ?? "private";
    const createdAt = this.now();
    const ttlMs = Math.max(1, Math.floor(input.ttlMs ?? this.defaultTtlMs));
    const expiresAt = createdAt + ttlMs;
    const id = `art_${randomBytes(12).toString("hex")}`;

    const blobPath = await this.resolveBlobPath(id);
    const handle = await open(
      blobPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
      0o600,
    );
    try {
      await handle.writeFile(bytes);
      await handle.chmod(0o600);
    } catch (error) {
      await handle.close().catch(() => {});
      await unlink(blobPath).catch(() => {});
      throw error;
    }
    await handle.close();

    try {
      this.db
        .prepare(
          `INSERT INTO artifacts (
             id, session_id, kind, title, mime_type, size_bytes, etag, inline_preview,
             integrity, confidentiality, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          sessionId,
          input.kind,
          title,
          mimeType,
          bytes.byteLength,
          etag,
          inlinePreview,
          integrity,
          confidentiality,
          createdAt,
          expiresAt,
        );
    } catch (error) {
      await unlink(blobPath).catch(() => {});
      throw error;
    }

    this.putsSincePrune += 1;
    if (this.putsSincePrune >= this.pruneInterval) {
      this.putsSincePrune = 0;
      await this.prune(createdAt);
    }

    return {
      id,
      sessionId,
      kind: input.kind,
      title,
      mimeType,
      sizeBytes: bytes.byteLength,
      etag,
      inlinePreview,
      integrity,
      confidentiality,
      createdAt,
      expiresAt,
    };
  }

  /** Fetches artifact metadata by ID, returning `null` if missing or expired. */
  get(id: string, options: { includeExpired?: boolean } = {}): ArtifactRecord | null {
    this.assertSafeId(id);
    const row = this.db
      .prepare("SELECT * FROM artifacts WHERE id = ?")
      .get(id) as ArtifactRow | null;
    if (!row) return null;
    if (!options.includeExpired && row.expires_at <= this.now()) {
      return null;
    }
    return rowToRecord(row);
  }

  /** Lists non-expired artifacts for a session (newest first). */
  list(sessionId = DEFAULT_SESSION_ID, limit = 50): ArtifactRecord[] {
    const bounded = Math.max(1, Math.min(500, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT * FROM artifacts
         WHERE session_id = ? AND expires_at > ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(sessionId, this.now(), bounded) as ArtifactRow[];
    return rows.map(rowToRecord);
  }

  /**
   * Reads an artifact's metadata and blob bytes with `O_NOFOLLOW`, owner-only
   * permission verification, size verification, and optional ETag conditional check.
   */
  async read(
    id: string,
    options: { ifNoneMatch?: string | null } = {},
  ): Promise<ArtifactReadResult | null> {
    this.assertSafeId(id);
    const record = this.get(id);
    if (!record) return null;

    const blobPath = await this.resolveBlobPath(id);
    let handle: Awaited<ReturnType<typeof open>>;
    try {
      handle = await open(blobPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ELOOP") {
        throw new Error(`Refusing to follow symlink for artifact ${id}`);
      }
      if (code === "ENOENT") return null;
      throw error;
    }

    try {
      const st = await handle.stat();
      const uid = process.getuid?.();
      if (!st.isFile() || st.nlink !== 1) {
        throw new Error("Artifact blob must be a regular file with a single link");
      }
      if (uid !== undefined && st.uid !== uid) {
        throw new Error("Artifact blob must be owned by current user");
      }
      if ((st.mode & 0o077) !== 0) {
        throw new Error("Artifact blob must have owner-only permissions (0600)");
      }
      if (st.size > this.maxBytes) {
        throw new Error(`Artifact blob exceeds maximum size (${st.size} > ${this.maxBytes} bytes)`);
      }

      if (matchesEtag(options.ifNoneMatch, record.etag)) {
        return { notModified: true, record, etag: record.etag };
      }

      const buf = await handle.readFile();
      return {
        notModified: false,
        record,
        etag: record.etag,
        data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      };
    } finally {
      await handle.close();
    }
  }

  /** Deletes one artifact's SQLite metadata row and blob file. */
  async delete(id: string): Promise<boolean> {
    this.assertSafeId(id);
    const res = this.db.prepare("DELETE FROM artifacts WHERE id = ?").run(id);
    await this.unlinkSafe(id);
    return res.changes > 0;
  }

  private async unlinkSafe(id: string): Promise<void> {
    try {
      const blobPath = await this.resolveBlobPath(id);
      await unlink(blobPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
    }
  }

  /**
   * Prunes expired artifacts and artifacts exceeding per-session count or total
   * byte limits, deleting both SQLite rows and on-disk blob files.
   */
  async prune(nowMs = this.now()): Promise<ArtifactPruneResult> {
    const deleteIds = this.db.transaction(() => {
      const toDelete = new Set<string>();

      // 1. Expired rows.
      const expired = this.db
        .prepare("SELECT id FROM artifacts WHERE expires_at <= ?")
        .all(nowMs) as Array<{ id: string }>;
      for (const row of expired) {
        toDelete.add(row.id);
      }

      // 2. Per-session count cap.
      const sessions = this.db
        .prepare("SELECT DISTINCT session_id FROM artifacts WHERE expires_at > ?")
        .all(nowMs) as Array<{ session_id: string }>;
      for (const { session_id } of sessions) {
        const excess = this.db
          .prepare(
            `SELECT id FROM artifacts
             WHERE session_id = ? AND expires_at > ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT -1 OFFSET ?`,
          )
          .all(session_id, nowMs, this.maxArtifactsPerSession) as Array<{ id: string }>;
        for (const row of excess) {
          toDelete.add(row.id);
        }
      }

      // 3. Global total-bytes cap (oldest pruned first).
      if (this.maxTotalBytes > 0) {
        const remaining = this.db
          .prepare(
            `SELECT id, size_bytes FROM artifacts
             WHERE expires_at > ?
             ORDER BY created_at DESC, rowid DESC`,
          )
          .all(nowMs) as Array<{ id: string; size_bytes: number }>;
        let total = 0;
        for (const row of remaining) {
          if (toDelete.has(row.id)) continue;
          if (total + row.size_bytes > this.maxTotalBytes) {
            toDelete.add(row.id);
          } else {
            total += row.size_bytes;
          }
        }
      }

      const ids = [...toDelete];
      if (ids.length > 0) {
        const delStmt = this.db.prepare("DELETE FROM artifacts WHERE id = ?");
        for (const id of ids) {
          delStmt.run(id);
        }
      }
      return ids;
    })();

    for (const id of deleteIds) {
      await this.unlinkSafe(id);
    }

    return {
      deletedCount: deleteIds.length,
      deletedIds: deleteIds,
    };
  }
}
