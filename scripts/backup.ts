#!/usr/bin/env bun
/**
 * Consistent state snapshot and restore drill using standard SQLite online
 * backup (`VACUUM INTO`) and a plain SHA-256 JSON manifest.
 *
 * Encryption and retention belong to standard backup tools (restic, kopia, or
 * age with post-quantum recipients) — no custom archive format or encryption
 * is implemented here.
 *
 * Usage:
 *   agent backup snapshot [--state-dir <dir>] [--output-dir <dir>]
 *     [--include-device-keys] [--no-artifacts] [--max-artifact-bytes <n>] [--json]
 *   agent backup restore-drill [--snapshot <dir>] [--json]
 */
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  unlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { buildAgentModels } from "../src/models.ts";
import { openService } from "../src/service.ts";

export const MANIFEST_FILENAME = "manifest.json";
export const MANIFEST_VERSION = 1;
export const DEFAULT_BACKUP_ROOT = ".backups";
export const DEFAULT_MAX_ARTIFACT_BYTES = 10 * 1024 * 1024; // 10 MiB per artifact
export const DEFAULT_MAX_TOTAL_ARTIFACT_BYTES = 50 * 1024 * 1024; // 50 MiB total

const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const MAX_TREE_DEPTH = 3;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const SQLITE_DATABASES = ["app.sqlite", "session.sqlite"] as const;
const OPTIONAL_PRIVATE_FILES = ["auth.json", "mcp-auth.json"] as const;
const VAPID_KEY_FILE = "usp-vapid.json";

export const DEVICE_SECRET_TABLES = [
  "usp_devices",
  "usp_pairing_codes",
  "usp_push_subscriptions",
] as const;

export interface SnapshotManifestEntry {
  readonly path: string;
  readonly sha256: string;
  readonly size: number;
}

export interface SnapshotManifest {
  readonly version: 1;
  readonly createdAt: string;
  readonly includeDeviceKeys: boolean;
  readonly includeArtifacts: boolean;
  readonly files: readonly SnapshotManifestEntry[];
}

export interface CreateSnapshotOptions {
  stateDir: string;
  outputDir?: string;
  backupRoot?: string;
  includeDeviceKeys?: boolean;
  includeArtifacts?: boolean;
  maxArtifactBytes?: number;
  maxTotalArtifactBytes?: number;
  now?: () => number;
}

export interface SnapshotSummary {
  readonly snapshotDir: string;
  readonly stateDir: string;
  readonly manifest: SnapshotManifest;
  readonly excludedDeviceKeys: boolean;
  readonly skippedArtifacts: number;
}

export interface RestoreDrillOptions {
  snapshotDir?: string;
  backupRoot?: string;
}

export interface RestoreDrillSummary {
  readonly snapshotDir: string;
  readonly filesRestored: number;
  readonly databasesChecked: readonly string[];
  readonly sqliteIntegrityOk: boolean;
  readonly permissionsVerified: boolean;
  readonly agentBooted: boolean;
  readonly deviceKeysExcluded: boolean;
  readonly memoryItemsCount: number;
  readonly memoryCoreFiles: number;
  readonly sessionEntriesCount: number;
  readonly temporaryDirRemoved: boolean;
}

function formatTimestampSlug(nowMs: number): string {
  const iso = new Date(nowMs).toISOString();
  // YYYYMMDDTHHMMSSZ-mmm
  const compact = iso.replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const ms = String(nowMs % 1000).padStart(3, "0");
  return `${compact}-${ms}`;
}

function isPathInsideOrEqual(candidate: string, parent: string): boolean {
  const rel = relative(parent, candidate);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith(sep) && rel !== "..");
}

function validateRelativeManifestPath(relPath: string): void {
  if (
    !relPath ||
    relPath.startsWith("/") ||
    relPath.includes("\\") ||
    relPath.includes("\0") ||
    relPath === MANIFEST_FILENAME
  ) {
    throw new Error(`Unsafe manifest path: ${relPath}`);
  }
  const parts = relPath.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") {
      throw new Error(`Unsafe manifest path segment in: ${relPath}`);
    }
  }
}

async function assertCanonicalPrivateDir(dirPath: string, label: string): Promise<string> {
  const resolved = resolve(dirPath);
  if (!existsSync(resolved)) {
    throw new Error(`${label} does not exist: ${resolved}`);
  }
  const st = await lstat(resolved);
  const uid = process.getuid?.();
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${label} must be a real directory, not a symlink`);
  }
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`${label} must be owned by current user`);
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error(`${label} must have owner-only permissions (0700)`);
  }
  const canonical = await realpath(resolved);
  if (canonical !== resolved) {
    throw new Error(`${label} must be a canonical path without symlink components`);
  }
  return canonical;
}

async function assertPrivateRegularFile(
  filePath: string,
  requireOwnerOnlyMode = true,
): Promise<{ size: number }> {
  const st = await lstat(filePath);
  const uid = process.getuid?.();
  if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
    throw new Error(`Refusing non-regular or hardlinked file: ${filePath}`);
  }
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`File must be owned by current user: ${filePath}`);
  }
  if (requireOwnerOnlyMode && (st.mode & 0o077) !== 0) {
    throw new Error(`File must have owner-only permissions (0600): ${filePath}`);
  }
  return { size: st.size };
}

async function hashFileSha256(filePath: string): Promise<{ sha256: string; size: number }> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.nlink !== 1) {
      throw new Error(`Refusing non-regular file during hash: ${filePath}`);
    }
    const content = await handle.readFile();
    const sha256 = createHash("sha256").update(content).digest("hex");
    return { sha256, size: content.byteLength };
  } finally {
    await handle.close();
  }
}

async function copyPrivateFile(
  srcPath: string,
  destPath: string,
  requireOwnerOnlySource = true,
): Promise<void> {
  await assertPrivateRegularFile(srcPath, requireOwnerOnlySource);
  const srcHandle = await open(srcPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  let content: Buffer;
  try {
    content = await srcHandle.readFile();
  } finally {
    await srcHandle.close();
  }

  await ensurePrivateDir(dirname(destPath));
  const destHandle = await open(destPath, "wx", 0o600);
  try {
    await destHandle.writeFile(content);
    await destHandle.sync();
  } finally {
    await destHandle.close();
  }
  await chmod(destPath, 0o600);
}

async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  await chmod(dirPath, 0o700);
}

async function writePrivateFileAtomicInDir(
  dirPath: string,
  filename: string,
  content: string,
): Promise<void> {
  const target = join(dirPath, filename);
  const temp = join(dirPath, `.${filename}.${randomUUID()}.tmp`);
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(content, "utf8");
    await handle.sync();
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(temp).catch(() => {});
    throw error;
  }
  await handle.close();
  try {
    await chmod(temp, 0o600);
    await rename(temp, target);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

function listExistingTables(db: Database): Set<string> {
  const rows = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

function vacuumSqliteSnapshot(srcPath: string, destPath: string): void {
  const db = new Database(srcPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    db.query("VACUUM INTO ?").run(destPath);
  } finally {
    db.close();
  }
}

function scrubDeviceSecretsFromSnapshotDb(snapshotAppDbPath: string): void {
  const db = new Database(snapshotAppDbPath, { create: false });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const tables = listExistingTables(db);
    const present = DEVICE_SECRET_TABLES.filter((t) => tables.has(t));
    if (present.length === 0) return;

    const tx = db.transaction(() => {
      for (const table of present) {
        db.exec(`DELETE FROM "${table}"`);
      }
    });
    tx();
    // Physically scrub deleted secret rows from free SQLite pages.
    db.exec("VACUUM;");
  } finally {
    db.close();
  }
}

function selectActiveArtifactIds(snapshotAppDbPath: string, nowMs: number): Set<string> | null {
  if (!existsSync(snapshotAppDbPath)) return null;
  const db = new Database(snapshotAppDbPath, { readonly: true });
  try {
    const tables = listExistingTables(db);
    if (!tables.has("artifacts")) return null;
    const rows = db.query("SELECT id FROM artifacts WHERE expires_at > ?").all(nowMs) as Array<{
      id: string;
    }>;
    return new Set(rows.map((r) => r.id));
  } finally {
    db.close();
  }
}

async function copyPrivateTree(
  srcRoot: string,
  destRoot: string,
  relPrefix: string,
  writtenRelPaths: string[],
  depth = 0,
): Promise<void> {
  if (depth > MAX_TREE_DEPTH) {
    throw new Error(`State subdirectory nesting exceeded in ${relPrefix}`);
  }
  const srcStat = await lstat(srcRoot);
  if (srcStat.isSymbolicLink() || !srcStat.isDirectory()) {
    throw new Error(`Expected real directory at ${srcRoot}`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && srcStat.uid !== uid) {
    throw new Error(`Directory must be owned by current user: ${srcRoot}`);
  }
  if ((srcStat.mode & 0o077) !== 0) {
    throw new Error(`Directory must have owner-only permissions (0700): ${srcRoot}`);
  }

  const entries = (await readdir(srcRoot)).sort();
  if (entries.length === 0) return;

  await ensurePrivateDir(destRoot);
  for (const name of entries) {
    if (name.endsWith(".tmp")) continue;
    const srcFull = join(srcRoot, name);
    const destFull = join(destRoot, name);
    const relPath = `${relPrefix}/${name}`;
    const st = await lstat(srcFull);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlink in state directory: ${relPath}`);
    }
    if (st.isDirectory()) {
      await copyPrivateTree(srcFull, destFull, relPath, writtenRelPaths, depth + 1);
      continue;
    }
    await copyPrivateFile(srcFull, destFull, true);
    writtenRelPaths.push(relPath);
  }
}

async function copySelectedArtifacts(
  srcArtifactsDir: string,
  destArtifactsDir: string,
  activeIds: Set<string> | null,
  maxArtifactBytes: number,
  maxTotalArtifactBytes: number,
  writtenRelPaths: string[],
): Promise<number> {
  if (!existsSync(srcArtifactsDir)) return 0;
  const dirStat = await lstat(srcArtifactsDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Expected real artifacts directory at ${srcArtifactsDir}`);
  }
  if ((dirStat.mode & 0o077) !== 0) {
    throw new Error("Artifacts directory must have owner-only permissions (0700)");
  }

  const entries = (await readdir(srcArtifactsDir)).sort();
  let totalBytes = 0;
  let skipped = 0;

  for (const name of entries) {
    if (name.endsWith(".tmp")) continue;
    const srcFull = join(srcArtifactsDir, name);
    const st = await lstat(srcFull);
    if (st.isSymbolicLink() || !st.isFile() || st.nlink !== 1) {
      throw new Error(`Refusing non-regular artifact entry: ${name}`);
    }
    if ((st.mode & 0o077) !== 0) {
      throw new Error(`Artifact file must have owner-only permissions (0600): ${name}`);
    }
    if (activeIds !== null && !activeIds.has(name)) {
      skipped++;
      continue;
    }
    if (st.size > maxArtifactBytes || totalBytes + st.size > maxTotalArtifactBytes) {
      skipped++;
      continue;
    }
    await copyPrivateFile(srcFull, join(destArtifactsDir, name), true);
    writtenRelPaths.push(`artifacts/${name}`);
    totalBytes += st.size;
  }

  return skipped;
}

/**
 * Creates a crash-consistent snapshot of `.state/` into a private `0700`
 * directory with a SHA-256 `manifest.json`. Safe to run while the daemon holds
 * `owner.sqlite` and actively writes to WAL-mode databases.
 *
 * All files and temporary staging stay strictly inside the target snapshot
 * directory; no plaintext snapshot files are ever written outside it.
 */
export async function createStateSnapshot(
  options: CreateSnapshotOptions,
): Promise<SnapshotSummary> {
  process.umask(0o077);
  const nowFn = options.now ?? Date.now;
  const nowMs = nowFn();
  const includeDeviceKeys = options.includeDeviceKeys ?? false;
  const includeArtifacts = options.includeArtifacts ?? true;
  const maxArtifactBytes = options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
  const maxTotalArtifactBytes = options.maxTotalArtifactBytes ?? DEFAULT_MAX_TOTAL_ARTIFACT_BYTES;

  const stateDir = await assertCanonicalPrivateDir(options.stateDir, "State directory");
  const snapshotDir = options.outputDir
    ? resolve(options.outputDir)
    : resolve(options.backupRoot ?? DEFAULT_BACKUP_ROOT, formatTimestampSlug(nowMs));

  if (isPathInsideOrEqual(snapshotDir, stateDir) || isPathInsideOrEqual(stateDir, snapshotDir)) {
    throw new Error("Snapshot directory must not overlap with state directory");
  }

  let createdSnapshotDir = false;
  if (existsSync(snapshotDir)) {
    const existingStat = await lstat(snapshotDir);
    if (existingStat.isSymbolicLink() || !existingStat.isDirectory()) {
      throw new Error("Snapshot output path must be an empty directory, not a file or symlink");
    }
    const existingEntries = await readdir(snapshotDir);
    if (existingEntries.length > 0) {
      throw new Error(`Snapshot output directory is not empty: ${snapshotDir}`);
    }
    await chmod(snapshotDir, 0o700);
  } else {
    const parentDir = dirname(snapshotDir);
    if (!existsSync(parentDir)) {
      await mkdir(parentDir, { recursive: true, mode: 0o700 });
    }
    await mkdir(snapshotDir, { mode: 0o700 });
    await chmod(snapshotDir, 0o700);
    createdSnapshotDir = true;
  }

  const canonicalSnapshotDir = await realpath(snapshotDir);
  const writtenRelPaths: string[] = [];
  let skippedArtifacts = 0;

  try {
    // 1. Crash-consistent SQLite snapshots via VACUUM INTO (works concurrently with WAL writers).
    let sqliteCount = 0;
    for (const dbName of SQLITE_DATABASES) {
      const srcDb = join(stateDir, dbName);
      if (!existsSync(srcDb)) continue;
      await assertPrivateRegularFile(srcDb, true);
      const destDb = join(canonicalSnapshotDir, dbName);
      vacuumSqliteSnapshot(srcDb, destDb);
      writtenRelPaths.push(dbName);
      await chmod(destDb, 0o600);
      if (dbName === "app.sqlite" && !includeDeviceKeys) {
        scrubDeviceSecretsFromSnapshotDb(destDb);
        await chmod(destDb, 0o600);
      }
      sqliteCount++;
    }

    if (sqliteCount === 0) {
      throw new Error(`No SQLite state databases found in ${stateDir}`);
    }

    // 2. Private JSON credential files (excluding VAPID keys unless --include-device-keys).
    const fileCandidates: string[] = [...OPTIONAL_PRIVATE_FILES];
    if (includeDeviceKeys) {
      fileCandidates.push(VAPID_KEY_FILE);
    }
    for (const name of fileCandidates) {
      const src = join(stateDir, name);
      if (!existsSync(src)) continue;
      await copyPrivateFile(src, join(canonicalSnapshotDir, name), true);
      writtenRelPaths.push(name);
    }

    // 3. Curated memory/ and skills/ state trees.
    for (const dirName of ["memory", "skills"] as const) {
      const srcSubdir = join(stateDir, dirName);
      if (!existsSync(srcSubdir)) continue;
      await copyPrivateTree(
        srcSubdir,
        join(canonicalSnapshotDir, dirName),
        dirName,
        writtenRelPaths,
      );
    }

    // 4. Selected artifacts/ (non-expired and within byte caps).
    if (includeArtifacts) {
      const activeIds = selectActiveArtifactIds(join(canonicalSnapshotDir, "app.sqlite"), nowMs);
      skippedArtifacts = await copySelectedArtifacts(
        join(stateDir, "artifacts"),
        join(canonicalSnapshotDir, "artifacts"),
        activeIds,
        maxArtifactBytes,
        maxTotalArtifactBytes,
        writtenRelPaths,
      );
    }

    // 5. Build deterministic SHA-256 manifest.
    const sortedPaths = [...new Set(writtenRelPaths)].sort();
    const manifestFiles: SnapshotManifestEntry[] = [];
    for (const relPath of sortedPaths) {
      validateRelativeManifestPath(relPath);
      const { sha256, size } = await hashFileSha256(join(canonicalSnapshotDir, relPath));
      manifestFiles.push({ path: relPath, sha256, size });
    }

    const manifest: SnapshotManifest = {
      version: MANIFEST_VERSION,
      createdAt: new Date(nowMs).toISOString(),
      includeDeviceKeys,
      includeArtifacts,
      files: manifestFiles,
    };

    await writePrivateFileAtomicInDir(
      canonicalSnapshotDir,
      MANIFEST_FILENAME,
      `${JSON.stringify(manifest, null, 2)}\n`,
    );

    return {
      snapshotDir: canonicalSnapshotDir,
      stateDir,
      manifest,
      excludedDeviceKeys: !includeDeviceKeys,
      skippedArtifacts,
    };
  } catch (error) {
    // Clean up any partial plaintext snapshot on failure.
    if (createdSnapshotDir) {
      await rm(canonicalSnapshotDir, { recursive: true, force: true }).catch(() => {});
    } else {
      for (const relPath of writtenRelPaths) {
        await unlink(join(canonicalSnapshotDir, relPath)).catch(() => {});
      }
      await unlink(join(canonicalSnapshotDir, MANIFEST_FILENAME)).catch(() => {});
    }
    throw error;
  }
}

async function collectAllRelativeFiles(
  rootDir: string,
  currentDir: string,
  found: string[],
  depth = 0,
): Promise<void> {
  if (depth > MAX_TREE_DEPTH + 1) {
    throw new Error("Snapshot directory nesting exceeded");
  }
  for (const name of await readdir(currentDir)) {
    const full = join(currentDir, name);
    const st = await lstat(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Snapshot contains forbidden symlink: ${relative(rootDir, full)}`);
    }
    if (st.isDirectory()) {
      await collectAllRelativeFiles(rootDir, full, found, depth + 1);
      continue;
    }
    if (!st.isFile() || st.nlink !== 1) {
      throw new Error(`Snapshot contains non-regular file: ${relative(rootDir, full)}`);
    }
    const rel = relative(rootDir, full).split(sep).join("/");
    found.push(rel);
  }
}

/**
 * Verifies a snapshot directory's `manifest.json` against every file on disk:
 * - rejects missing, modified, resized, or unlisted files
 * - rejects symlinks, hardlinks, and path traversal
 */
export async function verifySnapshotManifest(snapshotDir: string): Promise<SnapshotManifest> {
  const resolved = resolve(snapshotDir);
  if (!existsSync(resolved)) {
    throw new Error(`Snapshot directory does not exist: ${resolved}`);
  }
  const dirStat = await lstat(resolved);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error("Snapshot path must be a real directory, not a symlink");
  }
  const canonical = await realpath(resolved);

  const manifestPath = join(canonical, MANIFEST_FILENAME);
  if (!existsSync(manifestPath)) {
    throw new Error(`Snapshot manifest not found: ${manifestPath}`);
  }
  const { size: manifestSize } = await assertPrivateRegularFile(manifestPath, false);
  if (manifestSize > MAX_MANIFEST_BYTES) {
    throw new Error("Snapshot manifest exceeds maximum allowed size");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(
      `Invalid snapshot manifest JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Invalid snapshot manifest: expected JSON object");
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== MANIFEST_VERSION) {
    throw new Error(`Unsupported snapshot manifest version: ${String(record.version)}`);
  }
  if (
    typeof record.createdAt !== "string" ||
    typeof record.includeDeviceKeys !== "boolean" ||
    typeof record.includeArtifacts !== "boolean" ||
    !Array.isArray(record.files)
  ) {
    throw new Error("Invalid snapshot manifest: missing required fields");
  }

  const seenPaths = new Set<string>();
  const entries: SnapshotManifestEntry[] = [];

  for (const rawEntry of record.files) {
    if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
      throw new Error("Invalid snapshot manifest file entry");
    }
    const e = rawEntry as Record<string, unknown>;
    if (
      typeof e.path !== "string" ||
      typeof e.sha256 !== "string" ||
      !SHA256_HEX_RE.test(e.sha256) ||
      typeof e.size !== "number" ||
      !Number.isSafeInteger(e.size) ||
      e.size < 0
    ) {
      throw new Error(`Invalid manifest entry for path: ${String(e.path)}`);
    }
    validateRelativeManifestPath(e.path);
    if (seenPaths.has(e.path)) {
      throw new Error(`Duplicate manifest entry: ${e.path}`);
    }
    seenPaths.add(e.path);
    entries.push({ path: e.path, sha256: e.sha256, size: e.size });
  }

  // Verify every listed file exists and matches its exact size + SHA-256.
  for (const entry of entries) {
    const filePath = join(canonical, ...entry.path.split("/"));
    if (!existsSync(filePath)) {
      throw new Error(`Manifest mismatch: missing file ${entry.path}`);
    }
    const actual = await hashFileSha256(filePath);
    if (actual.size !== entry.size || actual.sha256 !== entry.sha256) {
      throw new Error(
        `Manifest mismatch for ${entry.path}: expected sha256=${entry.sha256} (${entry.size} bytes), got sha256=${actual.sha256} (${actual.size} bytes)`,
      );
    }
  }

  // Ensure no unlisted extra files exist in the snapshot directory.
  const actualFiles: string[] = [];
  await collectAllRelativeFiles(canonical, canonical, actualFiles);
  for (const rel of actualFiles) {
    if (rel === MANIFEST_FILENAME) continue;
    if (!seenPaths.has(rel)) {
      throw new Error(`Manifest mismatch: unexpected unlisted file ${rel}`);
    }
  }

  return {
    version: MANIFEST_VERSION,
    createdAt: record.createdAt,
    includeDeviceKeys: record.includeDeviceKeys,
    includeArtifacts: record.includeArtifacts,
    files: entries,
  };
}

async function verifyRestoredPermissions(rootDir: string, depth = 0): Promise<void> {
  if (depth > MAX_TREE_DEPTH + 1) {
    throw new Error("Restored state directory nesting exceeded");
  }
  const rootStat = await lstat(rootDir);
  if ((rootStat.mode & 0o777) !== 0o700) {
    throw new Error(
      `Restored directory ${rootDir} has mode ${(rootStat.mode & 0o777).toString(8)}, expected 700`,
    );
  }
  for (const name of await readdir(rootDir)) {
    const full = join(rootDir, name);
    const st = await lstat(full);
    if (st.isSymbolicLink()) {
      throw new Error(`Restored state contains symlink: ${full}`);
    }
    if (st.isDirectory()) {
      await verifyRestoredPermissions(full, depth + 1);
    } else if (st.isFile()) {
      if ((st.mode & 0o777) !== 0o600) {
        throw new Error(
          `Restored file ${full} has mode ${(st.mode & 0o777).toString(8)}, expected 600`,
        );
      }
    } else {
      throw new Error(`Restored state contains non-regular entry: ${full}`);
    }
  }
}

function checkSqliteIntegrity(dbPath: string): void {
  const db = new Database(dbPath, { readonly: true });
  try {
    const integrity = db.query("PRAGMA integrity_check;").all() as Array<{
      integrity_check: string;
    }>;
    if (integrity.length !== 1 || integrity[0]?.integrity_check !== "ok") {
      throw new Error(`SQLite integrity_check failed for ${dbPath}: ${JSON.stringify(integrity)}`);
    }
    const fk = db.query("PRAGMA foreign_key_check;").all();
    if (fk.length > 0) {
      throw new Error(`SQLite foreign_key_check failed for ${dbPath}: ${fk.length} violation(s)`);
    }
  } finally {
    db.close();
  }
}

function verifyDeviceSecretsExcluded(restoreDir: string): void {
  if (existsSync(join(restoreDir, VAPID_KEY_FILE))) {
    throw new Error(`Device secret ${VAPID_KEY_FILE} unexpectedly present in restored state`);
  }
  const appDbPath = join(restoreDir, "app.sqlite");
  if (!existsSync(appDbPath)) return;
  const db = new Database(appDbPath, { readonly: true });
  try {
    const tables = listExistingTables(db);
    for (const table of DEVICE_SECRET_TABLES) {
      if (!tables.has(table)) continue;
      const row = db.query(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number } | null;
      if ((row?.n ?? 0) > 0) {
        throw new Error(`Device secret table ${table} unexpectedly has ${row?.n} row(s)`);
      }
    }
  } finally {
    db.close();
  }
}

async function resolveLatestSnapshotDir(backupRoot: string): Promise<string> {
  const resolvedRoot = resolve(backupRoot);
  if (!existsSync(resolvedRoot)) {
    throw new Error(
      `No snapshot specified and backup directory does not exist: ${resolvedRoot}. Pass --snapshot <dir>.`,
    );
  }
  const entries = (await readdir(resolvedRoot)).sort().reverse();
  for (const name of entries) {
    const candidate = join(resolvedRoot, name);
    const st = await lstat(candidate);
    if (
      !st.isSymbolicLink() &&
      st.isDirectory() &&
      existsSync(join(candidate, MANIFEST_FILENAME))
    ) {
      return candidate;
    }
  }
  throw new Error(`No snapshot with ${MANIFEST_FILENAME} found under ${resolvedRoot}`);
}

/**
 * Verifies a snapshot's SHA-256 manifest, restores it into a clean ephemeral
 * `0700`/`0600` state directory, runs SQLite integrity checks, boots the agent
 * against the restored directory, and removes the temporary directory before
 * returning (even on error).
 */
export async function runRestoreDrill(
  options: RestoreDrillOptions = {},
): Promise<RestoreDrillSummary> {
  process.umask(0o077);
  const snapshotDir = options.snapshotDir
    ? resolve(options.snapshotDir)
    : await resolveLatestSnapshotDir(options.backupRoot ?? DEFAULT_BACKUP_ROOT);

  // 1. Verify SHA-256 manifest before touching any temporary directory.
  const manifest = await verifySnapshotManifest(snapshotDir);

  // 2. Restore into a clean ephemeral 0700 directory; always remove in finally.
  const restoreDir = await realpath(await mkdtemp(join(tmpdir(), "agent-restore-drill-")));
  await chmod(restoreDir, 0o700);

  let databasesChecked: string[] = [];
  let memoryItemsCount = 0;
  let memoryCoreFiles = 0;
  let sessionEntriesCount = 0;

  try {
    for (const entry of manifest.files) {
      const srcPath = join(snapshotDir, ...entry.path.split("/"));
      const destPath = join(restoreDir, ...entry.path.split("/"));
      await copyPrivateFile(srcPath, destPath, false);
    }

    // Ensure managed subdirs exist with 0700 before checking modes.
    await ensurePrivateDir(join(restoreDir, "memory"));
    await ensurePrivateDir(join(restoreDir, "memory", "daily"));
    await ensurePrivateDir(join(restoreDir, "artifacts"));

    // 3. Verify 0700/0600 permissions across the entire restored state tree.
    await verifyRestoredPermissions(restoreDir);

    // 4. Verify SQLite integrity & foreign keys on restored databases.
    databasesChecked = [];
    for (const dbName of SQLITE_DATABASES) {
      const restoredDb = join(restoreDir, dbName);
      if (!existsSync(restoredDb)) continue;
      checkSqliteIntegrity(restoredDb);
      databasesChecked.push(dbName);
    }

    // 5. Confirm device secrets remain excluded when the snapshot omitted them.
    if (!manifest.includeDeviceKeys) {
      verifyDeviceSecretsExcluded(restoreDir);
    }

    // 6. Boot the agent against the restored directory (faux provider, no network).
    const service = await openService({
      directory: restoreDir,
      buildModels: (credentials) => buildAgentModels(credentials, "faux", {}, "faux-1"),
      model: { provider: "faux", modelId: "faux-1" },
    });
    try {
      const rootEntries = await service.root.entries({}, 50, undefined, BACKGROUND_CONTEXT);
      sessionEntriesCount = rootEntries.items.length;
      memoryCoreFiles = service.memory.listCoreFiles().length;
      const memCountRow = service.store.appDb
        .query("SELECT COUNT(*) AS n FROM memory_items")
        .get() as { n: number } | null;
      memoryItemsCount = memCountRow?.n ?? 0;
    } finally {
      await service.close();
    }
  } finally {
    await rm(restoreDir, { recursive: true, force: true });
  }

  return {
    snapshotDir: await realpath(snapshotDir),
    filesRestored: manifest.files.length,
    databasesChecked,
    sqliteIntegrityOk: true,
    permissionsVerified: true,
    agentBooted: true,
    deviceKeysExcluded: !manifest.includeDeviceKeys,
    memoryItemsCount,
    memoryCoreFiles,
    sessionEntriesCount,
    temporaryDirRemoved: !existsSync(restoreDir),
  };
}

export interface ParsedBackupArgs {
  command: "snapshot" | "restore-drill" | "help";
  stateDir: string;
  outputDir?: string;
  snapshotDir?: string;
  backupRoot: string;
  includeDeviceKeys: boolean;
  includeArtifacts: boolean;
  maxArtifactBytes: number;
  json: boolean;
}

export function parseBackupArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): ParsedBackupArgs {
  const defaultStateDir = env.AGENT_STATE_DIR?.trim() || ".state";
  const defaultBackupRoot = env.AGENT_BACKUP_DIR?.trim() || DEFAULT_BACKUP_ROOT;

  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    return {
      command: "help",
      stateDir: defaultStateDir,
      backupRoot: defaultBackupRoot,
      includeDeviceKeys: false,
      includeArtifacts: true,
      maxArtifactBytes: DEFAULT_MAX_ARTIFACT_BYTES,
      json: false,
    };
  }

  const sub = argv[0];
  if (sub !== "snapshot" && sub !== "restore-drill") {
    throw new Error(`Unknown backup subcommand: ${sub}`);
  }

  let stateDir = defaultStateDir;
  let outputDir: string | undefined;
  let snapshotDir: string | undefined;
  let includeDeviceKeys = false;
  let includeArtifacts = true;
  let maxArtifactBytes = DEFAULT_MAX_ARTIFACT_BYTES;
  let json = false;

  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      return {
        command: "help",
        stateDir,
        outputDir,
        snapshotDir,
        backupRoot: defaultBackupRoot,
        includeDeviceKeys,
        includeArtifacts,
        maxArtifactBytes,
        json,
      };
    }
    if (arg === "--state-dir") {
      const next = argv[++i];
      if (!next) throw new Error("--state-dir requires a path");
      stateDir = next;
    } else if (arg === "--output-dir" || arg === "--output") {
      const next = argv[++i];
      if (!next) throw new Error(`${arg} requires a path`);
      outputDir = next;
    } else if (arg === "--snapshot") {
      const next = argv[++i];
      if (!next) throw new Error("--snapshot requires a path");
      snapshotDir = next;
    } else if (arg === "--include-device-keys") {
      includeDeviceKeys = true;
    } else if (arg === "--no-artifacts") {
      includeArtifacts = false;
    } else if (arg === "--include-artifacts") {
      includeArtifacts = true;
    } else if (arg === "--max-artifact-bytes") {
      const next = argv[++i];
      const parsed = Number(next);
      if (!next || !Number.isSafeInteger(parsed) || parsed < 0) {
        throw new Error("--max-artifact-bytes requires a non-negative integer");
      }
      maxArtifactBytes = parsed;
    } else if (arg === "--json") {
      json = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    command: sub,
    stateDir,
    outputDir,
    snapshotDir,
    backupRoot: defaultBackupRoot,
    includeDeviceKeys,
    includeArtifacts,
    maxArtifactBytes,
    json,
  };
}

function usage(): string {
  return [
    "Usage:",
    "  agent backup snapshot [--state-dir <dir>] [--output-dir <dir>]",
    "    [--include-device-keys] [--no-artifacts] [--max-artifact-bytes <n>] [--json]",
    "  agent backup restore-drill [--snapshot <dir>] [--json]",
    "",
    "Creates crash-consistent SQLite snapshots (VACUUM INTO) plus memory/, skills/,",
    "and selected artifacts/ with a SHA-256 manifest.json. Device and VAPID secrets",
    "are excluded by default unless --include-device-keys is passed.",
    "",
    "Encryption and retention belong to your backup tool (restic, kopia, or age -pq).",
  ].join("\n");
}

async function main(): Promise<void> {
  process.umask(0o077);
  const args = parseBackupArgs(process.argv.slice(2));
  if (args.command === "help") {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  if (args.command === "snapshot") {
    const summary = await createStateSnapshot({
      stateDir: args.stateDir,
      outputDir: args.outputDir,
      backupRoot: args.backupRoot,
      includeDeviceKeys: args.includeDeviceKeys,
      includeArtifacts: args.includeArtifacts,
      maxArtifactBytes: args.maxArtifactBytes,
    });
    if (args.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      process.stdout.write(
        `Snapshot written to ${summary.snapshotDir} (${summary.manifest.files.length} files, device keys ${summary.excludedDeviceKeys ? "excluded" : "included"}).\n`,
      );
    }
    return;
  }

  const drill = await runRestoreDrill({
    snapshotDir: args.snapshotDir,
    backupRoot: args.backupRoot,
  });
  if (args.json) {
    process.stdout.write(`${JSON.stringify(drill, null, 2)}\n`);
  } else {
    process.stdout.write(
      `Restore drill passed for ${drill.snapshotDir} (${drill.filesRestored} files, SQLite integrity OK, 0700/0600 modes verified, agent booted, temp dir removed).\n`,
    );
  }
}

if (import.meta.main) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
