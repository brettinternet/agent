#!/usr/bin/env bun
/**
 * Selective state-migration CLI helper for moving curated memory and MCP OAuth
 * credentials between deployments (for example, macOS -> Linux container)
 * without touching `usp_devices`, `usp-vapid.json`, or `session.sqlite`.
 *
 * Usage:
 *   agent migrate-state export --output <file|-> [--state-dir <dir>] [--no-memory-files] [--no-mcp-auth]
 *   agent migrate-state import --input <file|-> [--state-dir <dir>] [--on-conflict skip|overwrite] [--dry-run] [--no-memory] [--no-memory-files] [--no-mcp-auth]
 */
import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import {
  type FileHandle,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { type McpAuthFile, McpAuthFileSchema } from "../src/mcp/auth.ts";
import {
  defaultConfidenceForProvenance,
  defaultLabelsForProvenance,
  MEMORY_KINDS,
  MEMORY_PROVENANCES,
  type MemoryKind,
  type MemoryProvenance,
  MemoryStore,
} from "../src/memory/store.ts";
import { isConfidentialityLabel, isIntegrityLabel } from "../src/policy/labels.ts";

const MAX_BUNDLE_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_AUTH_FILE_BYTES = 256 * 1024;
const MAX_CORE_FILE_BYTES = 32 * 1024;
const MAX_DAILY_FILE_BYTES = 256 * 1024;

const SAFE_MEMORY_ID = /^[a-zA-Z0-9_-]{3,64}$/;
const SAFE_TENANT = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const SAFE_CORE_FILE = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\.md$/;
const SAFE_DAILY_FILE = /^\d{4}-\d{2}-\d{2}\.md$/;

const ExportedMemoryLabelSchema = z.object({
  integrity: z.enum(["trusted", "untrusted"]),
  confidentiality: z.enum(["public", "private", "restricted"]),
});

const ExportedMemoryItemSchema = z.object({
  id: z.string().regex(SAFE_MEMORY_ID),
  kind: z.enum(MEMORY_KINDS),
  provenance: z.enum(MEMORY_PROVENANCES),
  tenant: z.string().regex(SAFE_TENANT).nullable(),
  title: z.string().min(1).max(200),
  body: z.string().min(1).max(8_000),
  tags: z.array(z.string().min(1).max(40)).max(16),
  sourceRef: z.string().max(500).nullable(),
  validFrom: z.number().int().nullable().optional(),
  validUntil: z.number().int().nullable().optional(),
  supersededBy: z.string().regex(SAFE_MEMORY_ID).nullable().optional(),
  confidence: z.number().min(0).max(1).optional(),
  labels: ExportedMemoryLabelSchema.optional(),
  provenanceEntryId: z.number().int().positive().nullable().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

const SafeCoreFileNameSchema = z
  .string()
  .regex(SAFE_CORE_FILE)
  .refine((name) => !name.includes(".."), "Unsafe core memory filename");

const SafeDailyFileNameSchema = z.string().regex(SAFE_DAILY_FILE);

export const StateMigrationBundleSchema = z.object({
  version: z.literal(1),
  exportedAt: z.string().min(1),
  memoryItems: z.array(ExportedMemoryItemSchema),
  memoryFiles: z
    .object({
      core: z.record(SafeCoreFileNameSchema, z.string().max(MAX_CORE_FILE_BYTES)),
      daily: z.record(SafeDailyFileNameSchema, z.string().max(MAX_DAILY_FILE_BYTES)),
    })
    .optional(),
  mcpAuth: McpAuthFileSchema.nullable(),
});

export type ExportedMemoryItem = z.infer<typeof ExportedMemoryItemSchema>;
export type StateMigrationBundle = z.infer<typeof StateMigrationBundleSchema>;

export type ConflictPolicy = "skip" | "overwrite";

export interface ExportOptions {
  includeMemoryFiles?: boolean;
  includeMcpAuth?: boolean;
}

export interface ImportOptions {
  onConflict?: ConflictPolicy;
  dryRun?: boolean;
  includeMemory?: boolean;
  includeMemoryFiles?: boolean;
  includeMcpAuth?: boolean;
}

export interface ImportSummary {
  dryRun: boolean;
  onConflict: ConflictPolicy;
  memoryItems: {
    inserted: number;
    updated: number;
    skipped: number;
  };
  memoryFiles: {
    written: number;
    overwritten: number;
    skipped: number;
  };
  mcpAuth: {
    added: number;
    updated: number;
    skipped: number;
    preservedTargetOnly: number;
  };
}

interface RawMemoryRow {
  id: string;
  kind: string;
  provenance: string;
  tenant: string | null;
  title: string;
  body: string;
  tags: string;
  source_ref: string | null;
  valid_from: number | null;
  valid_until: number | null;
  superseded_by: string | null;
  confidence: number | null;
  labels: string | null;
  provenance_entry_id: number | null;
  created_at: number;
  updated_at: number;
}

function isValidMemoryKind(value: string): value is MemoryKind {
  return (MEMORY_KINDS as readonly string[]).includes(value);
}

function isValidMemoryProvenance(value: string): value is MemoryProvenance {
  return (MEMORY_PROVENANCES as readonly string[]).includes(value);
}

async function assertPrivateStateDir(directory: string, createIfMissing: boolean): Promise<string> {
  process.umask(0o077);
  const resolved = resolve(directory);
  if (createIfMissing) {
    await mkdir(resolved, { recursive: true, mode: 0o700 });
  }
  const info = await lstat(resolved);
  const uid = process.getuid?.();
  const canonicalParent = await realpath(dirname(resolved));
  const canonicalSelf = await realpath(resolved);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (uid !== undefined && info.uid !== uid) ||
    (info.mode & 0o077) !== 0 ||
    canonicalSelf !== join(canonicalParent, basename(resolved))
  ) {
    throw new Error("State directory must be canonical, owner-only (0700), and not a symlink");
  }
  return canonicalSelf;
}

async function readPrivateTextFile(
  path: string,
  maxBytes: number,
  requireOwnerOnlyMode: boolean,
): Promise<string | null> {
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
  try {
    const info = await file.stat();
    const uid = process.getuid?.();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (uid !== undefined && info.uid !== uid) ||
      (requireOwnerOnlyMode && (info.mode & 0o077) !== 0) ||
      info.size > maxBytes
    ) {
      throw new Error(`Unsafe or oversized file: ${basename(path)}`);
    }
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export async function writePrivateFileAtomic(path: string, content: string): Promise<void> {
  process.umask(0o077);
  const resolved = resolve(path);
  const temp = `${resolved}.${randomUUID()}.tmp`;
  let file: FileHandle | undefined;
  try {
    file = await open(temp, "wx", 0o600);
    await file.writeFile(content, "utf8");
    await file.sync();
    await file.close();
    file = undefined;
    await rename(temp, resolved);
  } catch (error) {
    if (file) {
      await file.close().catch(() => {});
    }
    await unlink(temp).catch(() => {});
    throw error;
  }
}

async function readMemoryFilesFromDir(
  stateDir: string,
): Promise<{ core: Record<string, string>; daily: Record<string, string> }> {
  const core: Record<string, string> = {};
  const daily: Record<string, string> = {};
  const memoryDir = join(stateDir, "memory");

  if (!existsSync(memoryDir)) {
    return { core, daily };
  }

  const memStat = await lstat(memoryDir);
  if (!memStat.isDirectory() || memStat.isSymbolicLink()) {
    throw new Error("State memory directory must be a regular directory, not a symlink");
  }

  for (const name of (await readdir(memoryDir)).sort()) {
    if (name === "daily") continue;
    if (!SAFE_CORE_FILE.test(name) || name.includes("..")) continue;
    const content = await readPrivateTextFile(join(memoryDir, name), MAX_CORE_FILE_BYTES, true);
    if (content !== null) {
      core[name] = content;
    }
  }

  const dailyDir = join(memoryDir, "daily");
  if (existsSync(dailyDir)) {
    const dailyStat = await lstat(dailyDir);
    if (!dailyStat.isDirectory() || dailyStat.isSymbolicLink()) {
      throw new Error("State memory/daily directory must be a regular directory, not a symlink");
    }
    for (const name of (await readdir(dailyDir)).sort()) {
      if (!SAFE_DAILY_FILE.test(name)) continue;
      const content = await readPrivateTextFile(join(dailyDir, name), MAX_DAILY_FILE_BYTES, true);
      if (content !== null) {
        daily[name] = content;
      }
    }
  }

  return { core, daily };
}

function readMemoryItemsFromAppDb(appDbPath: string): ExportedMemoryItem[] {
  if (!existsSync(appDbPath)) {
    return [];
  }
  const db = new Database(appDbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_items'")
      .get() as { name: string } | null;
    if (!table) {
      return [];
    }

    const colNames = new Set(
      (db.prepare("PRAGMA table_info(memory_items)").all() as Array<{ name: string }>).map(
        (c) => c.name,
      ),
    );
    const colExpr = (name: string) => (colNames.has(name) ? name : `NULL AS ${name}`);
    const sql = `SELECT id, kind, provenance, ${colExpr("tenant")}, title, body, tags, source_ref,
                        ${colExpr("valid_from")}, ${colExpr("valid_until")}, ${colExpr("superseded_by")},
                        ${colExpr("confidence")}, ${colExpr("labels")}, ${colExpr("provenance_entry_id")},
                        created_at, updated_at
                 FROM memory_items
                 ORDER BY created_at ASC, id ASC`;

    const rows = db.prepare(sql).all() as RawMemoryRow[];
    const items: ExportedMemoryItem[] = [];
    for (const row of rows) {
      if (!isValidMemoryKind(row.kind) || !isValidMemoryProvenance(row.provenance)) {
        throw new Error(`Invalid memory_items row "${row.id}"`);
      }
      let tags: string[] = [];
      try {
        const parsed = JSON.parse(row.tags);
        if (Array.isArray(parsed)) {
          tags = parsed
            .filter((t): t is string => typeof t === "string")
            .map((t) => t.trim())
            .filter((t) => t.length > 0 && t.length <= 40)
            .slice(0, 16);
        }
      } catch {
        tags = [];
      }
      let labels = defaultLabelsForProvenance(row.provenance);
      if (row.labels) {
        try {
          const parsed = JSON.parse(row.labels) as Record<string, unknown>;
          if (
            parsed &&
            isIntegrityLabel(parsed.integrity) &&
            isConfidentialityLabel(parsed.confidentiality)
          ) {
            labels = { integrity: parsed.integrity, confidentiality: parsed.confidentiality };
          }
        } catch {
          // Keep provenance default.
        }
      }
      items.push(
        ExportedMemoryItemSchema.parse({
          id: row.id,
          kind: row.kind,
          provenance: row.provenance,
          tenant: row.tenant ?? null,
          title: row.title,
          body: row.body,
          tags,
          sourceRef: row.source_ref ?? null,
          validFrom: row.valid_from ?? null,
          validUntil: row.valid_until ?? null,
          supersededBy: row.superseded_by ?? null,
          confidence:
            typeof row.confidence === "number" && Number.isFinite(row.confidence)
              ? row.confidence
              : defaultConfidenceForProvenance(row.provenance),
          labels,
          provenanceEntryId: row.provenance_entry_id ?? null,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        }),
      );
    }
    return items;
  } finally {
    db.close();
  }
}

async function readMcpAuthFromDir(stateDir: string): Promise<McpAuthFile | null> {
  const raw = await readPrivateTextFile(join(stateDir, "mcp-auth.json"), MAX_AUTH_FILE_BYTES, true);
  if (raw === null) {
    return null;
  }
  return McpAuthFileSchema.parse(JSON.parse(raw) as unknown);
}

/**
 * Exports curated `memory_items`, optional curated Markdown memory files, and
 * `mcp-auth.json` from `stateDir`. Never reads `usp_devices`, `usp-vapid.json`,
 * or `session.sqlite`.
 */
export async function exportSelectiveState(
  stateDir: string,
  options: ExportOptions = {},
): Promise<StateMigrationBundle> {
  const includeMemoryFiles = options.includeMemoryFiles ?? true;
  const includeMcpAuth = options.includeMcpAuth ?? true;

  const canonicalDir = await assertPrivateStateDir(stateDir, false);
  const memoryItems = readMemoryItemsFromAppDb(join(canonicalDir, "app.sqlite"));
  const memoryFiles = includeMemoryFiles ? await readMemoryFilesFromDir(canonicalDir) : undefined;
  const mcpAuth = includeMcpAuth ? await readMcpAuthFromDir(canonicalDir) : null;

  return StateMigrationBundleSchema.parse({
    version: 1,
    exportedAt: new Date().toISOString(),
    memoryItems,
    ...(memoryFiles ? { memoryFiles } : {}),
    mcpAuth,
  });
}

/**
 * Imports curated `memory_items`, optional Markdown memory files, and
 * `mcp-auth.json` into `stateDir` without touching `usp_devices`,
 * `usp-vapid.json`, `session.sqlite`, or any other container-local state.
 */
export async function importSelectiveState(
  stateDir: string,
  rawBundle: unknown,
  options: ImportOptions = {},
): Promise<ImportSummary> {
  const bundle = StateMigrationBundleSchema.parse(rawBundle);
  const onConflict: ConflictPolicy = options.onConflict ?? "skip";
  const dryRun = options.dryRun ?? false;
  const includeMemory = options.includeMemory ?? true;
  const includeMemoryFiles = options.includeMemoryFiles ?? true;
  const includeMcpAuth = options.includeMcpAuth ?? true;

  const canonicalDir = await assertPrivateStateDir(stateDir, !dryRun);

  const summary: ImportSummary = {
    dryRun,
    onConflict,
    memoryItems: { inserted: 0, updated: 0, skipped: 0 },
    memoryFiles: { written: 0, overwritten: 0, skipped: 0 },
    mcpAuth: { added: 0, updated: 0, skipped: 0, preservedTargetOnly: 0 },
  };

  // 1. Import `memory_items` into `app.sqlite` (leaving `usp_devices` and all other tables untouched).
  if (includeMemory && bundle.memoryItems.length > 0) {
    const appDbPath = join(canonicalDir, "app.sqlite");
    const memoryDir = join(canonicalDir, "memory");

    if (dryRun) {
      const existingIds = new Set<string>();
      if (existsSync(appDbPath)) {
        const db = new Database(appDbPath, { readonly: true });
        try {
          db.exec("PRAGMA busy_timeout = 5000;");
          const table = db
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_items'",
            )
            .get() as { name: string } | null;
          if (table) {
            const rows = db.prepare("SELECT id FROM memory_items").all() as Array<{ id: string }>;
            for (const row of rows) existingIds.add(row.id);
          }
        } finally {
          db.close();
        }
      }
      for (const item of bundle.memoryItems) {
        if (existingIds.has(item.id)) {
          if (onConflict === "overwrite") summary.memoryItems.updated += 1;
          else summary.memoryItems.skipped += 1;
        } else {
          summary.memoryItems.inserted += 1;
        }
      }
    } else {
      process.umask(0o077);
      const db = new Database(appDbPath, { create: true });
      try {
        db.exec(
          "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;",
        );
        // Ensure `memory_items`, `memory_fts`, and FTS5 sync triggers exist.
        new MemoryStore(db, memoryDir, { coreFiles: [], maxCoreChars: 4000 });

        const checkStmt = db.prepare("SELECT 1 AS found FROM memory_items WHERE id = ?");
        const insertStmt = db.prepare(
          `INSERT INTO memory_items
             (id, kind, provenance, tenant, title, body, tags, source_ref,
              valid_from, valid_until, superseded_by, confidence, labels, provenance_entry_id, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        const updateStmt = db.prepare(
          `UPDATE memory_items
           SET kind = ?, provenance = ?, tenant = ?, title = ?, body = ?, tags = ?, source_ref = ?,
               valid_from = ?, valid_until = ?, superseded_by = ?, confidence = ?, labels = ?, provenance_entry_id = ?,
               created_at = ?, updated_at = ?
           WHERE id = ?`,
        );

        db.exec("BEGIN IMMEDIATE");
        try {
          for (const item of bundle.memoryItems) {
            const validFrom = item.validFrom ?? null;
            const validUntil = item.validUntil ?? null;
            const supersededBy = item.supersededBy ?? null;
            const confidence = item.confidence ?? defaultConfidenceForProvenance(item.provenance);
            const labelsJson = JSON.stringify(
              item.labels ?? defaultLabelsForProvenance(item.provenance),
            );
            const provenanceEntryId = item.provenanceEntryId ?? null;
            const existing = checkStmt.get(item.id) as { found: number } | null;
            if (existing) {
              if (onConflict === "overwrite") {
                updateStmt.run(
                  item.kind,
                  item.provenance,
                  item.tenant,
                  item.title,
                  item.body,
                  JSON.stringify(item.tags),
                  item.sourceRef,
                  validFrom,
                  validUntil,
                  supersededBy,
                  confidence,
                  labelsJson,
                  provenanceEntryId,
                  item.createdAt,
                  item.updatedAt,
                  item.id,
                );
                summary.memoryItems.updated += 1;
              } else {
                summary.memoryItems.skipped += 1;
              }
            } else {
              insertStmt.run(
                item.id,
                item.kind,
                item.provenance,
                item.tenant,
                item.title,
                item.body,
                JSON.stringify(item.tags),
                item.sourceRef,
                validFrom,
                validUntil,
                supersededBy,
                confidence,
                labelsJson,
                provenanceEntryId,
                item.createdAt,
                item.updatedAt,
              );
              summary.memoryItems.inserted += 1;
            }
          }
          db.exec("COMMIT");
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      } finally {
        try {
          db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        } catch {
          // Ignore checkpoint failure if another process holds a read mark.
        }
        db.close();
      }
    }
  }

  // 2. Import curated Markdown files (`memory/*.md` and `memory/daily/YYYY-MM-DD.md`).
  if (includeMemoryFiles && bundle.memoryFiles) {
    const memoryDir = join(canonicalDir, "memory");
    const dailyDir = join(memoryDir, "daily");
    const coreEntries = Object.entries(bundle.memoryFiles.core);
    const dailyEntries = Object.entries(bundle.memoryFiles.daily);

    if (!dryRun && (coreEntries.length > 0 || dailyEntries.length > 0)) {
      await mkdir(memoryDir, { recursive: true, mode: 0o700 });
      if (dailyEntries.length > 0) {
        await mkdir(dailyDir, { recursive: true, mode: 0o700 });
      }
    }

    for (const [name, content] of coreEntries) {
      const target = join(memoryDir, name);
      const exists = existsSync(target);
      if (exists) {
        if (onConflict === "overwrite") {
          if (!dryRun) await writePrivateFileAtomic(target, content);
          summary.memoryFiles.overwritten += 1;
        } else {
          summary.memoryFiles.skipped += 1;
        }
      } else {
        if (!dryRun) await writePrivateFileAtomic(target, content);
        summary.memoryFiles.written += 1;
      }
    }

    for (const [name, content] of dailyEntries) {
      const target = join(dailyDir, name);
      const exists = existsSync(target);
      if (exists) {
        if (onConflict === "overwrite") {
          if (!dryRun) await writePrivateFileAtomic(target, content);
          summary.memoryFiles.overwritten += 1;
        } else {
          summary.memoryFiles.skipped += 1;
        }
      } else {
        if (!dryRun) await writePrivateFileAtomic(target, content);
        summary.memoryFiles.written += 1;
      }
    }
  }

  // 3. Merge `mcp-auth.json` per server without deleting target-only entries.
  if (includeMcpAuth && bundle.mcpAuth) {
    const existing = (await readMcpAuthFromDir(canonicalDir)) ?? {
      version: 1 as const,
      servers: {},
    };
    const mergedServers: McpAuthFile["servers"] = { ...existing.servers };
    const importedServerNames = new Set(Object.keys(bundle.mcpAuth.servers));

    for (const existingName of Object.keys(existing.servers)) {
      if (!importedServerNames.has(existingName)) {
        summary.mcpAuth.preservedTargetOnly += 1;
      }
    }

    for (const [serverName, record] of Object.entries(bundle.mcpAuth.servers)) {
      if (Object.hasOwn(existing.servers, serverName)) {
        if (onConflict === "overwrite") {
          mergedServers[serverName] = record;
          summary.mcpAuth.updated += 1;
        } else {
          summary.mcpAuth.skipped += 1;
        }
      } else {
        mergedServers[serverName] = record;
        summary.mcpAuth.added += 1;
      }
    }

    if (!dryRun && (summary.mcpAuth.added > 0 || summary.mcpAuth.updated > 0)) {
      const merged: McpAuthFile = McpAuthFileSchema.parse({
        version: 1,
        servers: mergedServers,
      });
      const encoded = `${JSON.stringify(merged, null, 2)}\n`;
      if (Buffer.byteLength(encoded, "utf8") > MAX_AUTH_FILE_BYTES) {
        throw new Error("Merged mcp-auth.json exceeds maximum size");
      }
      await writePrivateFileAtomic(join(canonicalDir, "mcp-auth.json"), encoded);
    }
  }

  return summary;
}

export interface MigrateCliArgs {
  command: "export" | "import" | "help";
  stateDir: string;
  file?: string;
  onConflict: ConflictPolicy;
  dryRun: boolean;
  includeMemory: boolean;
  includeMemoryFiles: boolean;
  includeMcpAuth: boolean;
}

export function parseMigrateCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): MigrateCliArgs {
  const first = argv[0];
  if (!first || first === "-h" || first === "--help" || first === "help") {
    return {
      command: "help",
      stateDir: env.AGENT_STATE_DIR || ".state",
      onConflict: "skip",
      dryRun: false,
      includeMemory: true,
      includeMemoryFiles: true,
      includeMcpAuth: true,
    };
  }
  if (first !== "export" && first !== "import") {
    throw new Error(`Unknown subcommand "${first}". Expected "export" or "import".`);
  }

  let stateDir = env.AGENT_STATE_DIR || ".state";
  let file: string | undefined;
  let onConflict: ConflictPolicy = "skip";
  let dryRun = false;
  let includeMemory = true;
  let includeMemoryFiles = true;
  let includeMcpAuth = true;

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      return {
        command: "help",
        stateDir,
        onConflict,
        dryRun,
        includeMemory,
        includeMemoryFiles,
        includeMcpAuth,
      };
    }
    if (arg === "--state-dir" && argv[i + 1]) {
      stateDir = argv[++i] ?? stateDir;
    } else if ((arg === "--output" || arg === "-o") && first === "export" && argv[i + 1]) {
      file = argv[++i];
    } else if ((arg === "--input" || arg === "-i") && first === "import" && argv[i + 1]) {
      file = argv[++i];
    } else if (arg === "--on-conflict" && first === "import" && argv[i + 1]) {
      const value = argv[++i];
      if (value !== "skip" && value !== "overwrite") {
        throw new Error(`Invalid --on-conflict "${value}". Expected "skip" or "overwrite".`);
      }
      onConflict = value;
    } else if (arg === "--dry-run" && first === "import") {
      dryRun = true;
    } else if (arg === "--no-memory" && first === "import") {
      includeMemory = false;
    } else if (arg === "--no-memory-files") {
      includeMemoryFiles = false;
    } else if (arg === "--no-mcp-auth") {
      includeMcpAuth = false;
    } else {
      throw new Error(`Unknown or invalid argument: ${arg}`);
    }
  }

  if (!file) {
    throw new Error(
      first === "export"
        ? "Missing required --output <file|-> flag"
        : "Missing required --input <file|-> flag",
    );
  }

  return {
    command: first,
    stateDir,
    file,
    onConflict,
    dryRun,
    includeMemory,
    includeMemoryFiles,
    includeMcpAuth,
  };
}

function printUsage(): void {
  process.stdout.write(
    [
      "Usage:",
      "  agent migrate-state export --output <file|-> [options]",
      "  agent migrate-state import --input <file|-> [options]",
      "",
      "Selectively exports/imports `memory_items`, curated `memory/*.md` files, and",
      "`mcp-auth.json` without touching `usp_devices`, `usp-vapid.json`, or `session.sqlite`.",
      "",
      "Common options:",
      "  --state-dir <path>           State directory (default: AGENT_STATE_DIR or .state)",
      "  --no-memory-files            Exclude curated memory/*.md and memory/daily/*.md files",
      "  --no-mcp-auth                Exclude mcp-auth.json credentials",
      "  -h, --help                   Show this help message",
      "",
      "Export options:",
      "  -o, --output <file|->        Output bundle path (written 0600) or '-' for stdout",
      "",
      "Import options:",
      "  -i, --input <file|->         Input bundle path or '-' for stdin",
      "  --on-conflict skip|overwrite Conflict strategy for existing IDs/files/servers (default: skip)",
      "  --dry-run                    Report planned changes without modifying target state",
      "  --no-memory                  Skip importing memory_items rows",
      "",
    ].join("\n"),
  );
}

async function readStdinUtf8(maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error(`Input bundle exceeds maximum size (${maxBytes} bytes)`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<void> {
  const args = parseMigrateCliArgs(process.argv.slice(2), process.env);
  if (args.command === "help") {
    printUsage();
    return;
  }

  if (args.command === "export") {
    const bundle = await exportSelectiveState(args.stateDir, {
      includeMemoryFiles: args.includeMemoryFiles,
      includeMcpAuth: args.includeMcpAuth,
    });
    const encoded = `${JSON.stringify(bundle, null, 2)}\n`;
    if (args.file === "-") {
      process.stdout.write(encoded);
    } else if (args.file) {
      await writePrivateFileAtomic(args.file, encoded);
    }
    const coreCount = Object.keys(bundle.memoryFiles?.core ?? {}).length;
    const dailyCount = Object.keys(bundle.memoryFiles?.daily ?? {}).length;
    const mcpServers = Object.keys(bundle.mcpAuth?.servers ?? {});
    process.stderr.write(
      `Exported ${bundle.memoryItems.length} memory_items, ${coreCount} core memory files, ${dailyCount} daily notes, and ${mcpServers.length} MCP auth server(s)` +
        (mcpServers.length > 0 ? ` (${mcpServers.join(", ")})` : "") +
        ".\n",
    );
    return;
  }

  const rawText =
    args.file === "-"
      ? await readStdinUtf8(MAX_BUNDLE_BYTES)
      : await readPrivateTextFile(args.file ?? "", MAX_BUNDLE_BYTES, false);
  if (rawText === null) {
    throw new Error(`Input bundle not found: ${args.file}`);
  }
  const parsed = JSON.parse(rawText) as unknown;
  const summary = await importSelectiveState(args.stateDir, parsed, {
    onConflict: args.onConflict,
    dryRun: args.dryRun,
    includeMemory: args.includeMemory,
    includeMemoryFiles: args.includeMemoryFiles,
    includeMcpAuth: args.includeMcpAuth,
  });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

if (import.meta.main) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`migrate-state failed: ${message}\n`);
    process.exitCode = 1;
  });
}
