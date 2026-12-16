#!/usr/bin/env bun
/**
 * Permanently clears conversation history (`session.sqlite` and Unharness
 * replay/scrollback tables in `app.sqlite`) while preserving paired Unharness
 * devices, push subscriptions, VAPID keys, curated memory, MCP OAuth, and
 * Watch state.
 *
 * Requires the agent daemon to be stopped (enforced via `owner.sqlite`).
 *
 * Usage:
 *   agent reset-history --confirm [--include-artifacts] [--state-dir <dir>]
 *   agent reset-history --dry-run [--include-artifacts] [--state-dir <dir>]
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";

const SESSION_DB_FILES = ["session.sqlite", "session.sqlite-wal", "session.sqlite-shm"] as const;

const HISTORY_TABLES = [
  "session_events",
  "session_event_meta",
  "usp_session_state",
  "approvals",
] as const;

export interface ResetHistoryOptions {
  dryRun?: boolean;
  includeArtifacts?: boolean;
}

export interface ResetHistorySummary {
  dryRun: boolean;
  stateDir: string;
  sessionFilesRemoved: string[];
  clearedRows: {
    session_events: number;
    session_event_meta: number;
    usp_session_state: number;
    approvals: number;
    artifacts: number;
  };
  artifactFilesRemoved: number;
}

function listExistingTables(db: Database): Set<string> {
  const rows = db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
    name: string;
  }>;
  return new Set(rows.map((r) => r.name));
}

function countTableRows(db: Database, tables: Set<string>, name: string): number {
  if (!tables.has(name)) return 0;
  const row = db.query(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number } | null;
  return row?.n ?? 0;
}

async function listRegularArtifactFiles(artifactsDir: string): Promise<string[]> {
  if (!existsSync(artifactsDir)) return [];
  const dirStat = await lstat(artifactsDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error("State artifacts path must be a real directory, not a symlink");
  }
  const files: string[] = [];
  for (const name of await readdir(artifactsDir)) {
    const full = join(artifactsDir, name);
    const st = await lstat(full);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing to remove non-regular artifact entry: ${name}`);
    }
    files.push(full);
  }
  return files;
}

async function listExistingSessionFiles(stateDir: string): Promise<string[]> {
  const found: string[] = [];
  for (const name of SESSION_DB_FILES) {
    const full = join(stateDir, name);
    if (!existsSync(full)) continue;
    const st = await lstat(full);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`Refusing to remove non-regular session file: ${name}`);
    }
    found.push(name);
  }
  return found;
}

/**
 * Permanently clears conversation history from `stateDir`.
 * Refuses to run while an agent daemon holds `owner.sqlite`.
 */
export async function resetHistory(
  stateDir: string,
  options: ResetHistoryOptions = {},
): Promise<ResetHistorySummary> {
  const dryRun = options.dryRun ?? false;
  const includeArtifacts = options.includeArtifacts ?? false;

  const canonicalDir = resolve(stateDir);
  if (!existsSync(canonicalDir)) {
    throw new Error(`State directory does not exist: ${canonicalDir}`);
  }
  const dirStat = await lstat(canonicalDir);
  if (
    dirStat.isSymbolicLink() ||
    !dirStat.isDirectory() ||
    (await realpath(canonicalDir)) !== canonicalDir
  ) {
    throw new Error("State directory must be a canonical directory and not a symlink");
  }

  const ownerPath = join(canonicalDir, "owner.sqlite");
  let lock: Database | null = null;
  if (!dryRun || existsSync(ownerPath)) {
    lock = new Database(ownerPath, { create: !dryRun });
    try {
      lock.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE");
    } catch {
      lock.close();
      throw new Error(
        "State store is currently owned by a running daemon. Stop the agent daemon first, then re-run.",
      );
    }
  }

  try {
    const sessionFiles = await listExistingSessionFiles(canonicalDir);
    const artifactFiles = includeArtifacts
      ? await listRegularArtifactFiles(join(canonicalDir, "artifacts"))
      : [];

    const clearedRows = {
      session_events: 0,
      session_event_meta: 0,
      usp_session_state: 0,
      approvals: 0,
      artifacts: 0,
    };

    const appDbPath = join(canonicalDir, "app.sqlite");
    if (existsSync(appDbPath)) {
      const appStat = await lstat(appDbPath);
      if (appStat.isSymbolicLink() || !appStat.isFile()) {
        throw new Error("app.sqlite must be a regular file, not a symlink");
      }
      const appDb = new Database(appDbPath, { readonly: dryRun });
      try {
        if (!dryRun) {
          appDb.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL");
        }
        const tables = listExistingTables(appDb);
        for (const table of HISTORY_TABLES) {
          clearedRows[table] = countTableRows(appDb, tables, table);
        }
        if (includeArtifacts) {
          clearedRows.artifacts = countTableRows(appDb, tables, "artifacts");
        }

        if (!dryRun) {
          const wipeTx = appDb.transaction(() => {
            for (const table of HISTORY_TABLES) {
              if (tables.has(table)) {
                appDb.exec(`DELETE FROM "${table}"`);
              }
            }
            if (includeArtifacts && tables.has("artifacts")) {
              appDb.exec('DELETE FROM "artifacts"');
            }
          });
          wipeTx();
          appDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        }
      } finally {
        appDb.close();
      }
    }

    if (!dryRun) {
      for (const name of sessionFiles) {
        try {
          await unlink(join(canonicalDir, name));
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      }
      for (const full of artifactFiles) {
        try {
          await unlink(full);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      }
    }

    return {
      dryRun,
      stateDir: canonicalDir,
      sessionFilesRemoved: sessionFiles,
      clearedRows,
      artifactFilesRemoved: artifactFiles.length,
    };
  } finally {
    if (lock) {
      try {
        lock.exec("ROLLBACK");
      } catch {
        // Lock transaction may already be inactive
      }
      lock.close();
    }
  }
}

export interface ParsedResetHistoryArgs {
  confirm: boolean;
  dryRun: boolean;
  includeArtifacts: boolean;
  stateDir: string;
  help: boolean;
}

export function parseResetHistoryArgs(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): ParsedResetHistoryArgs {
  let confirm = false;
  let dryRun = false;
  let includeArtifacts = false;
  let stateDir = env.AGENT_STATE_DIR?.trim() || ".state";
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--confirm") {
      confirm = true;
    } else if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--include-artifacts") {
      includeArtifacts = true;
    } else if (arg === "--state-dir") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        throw new Error("--state-dir requires a directory path");
      }
      stateDir = next;
      i += 1;
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return { confirm, dryRun, includeArtifacts, stateDir, help };
}

function usage(): string {
  return [
    "Usage: agent reset-history --confirm [options]",
    "",
    "Permanently clears conversation history (`session.sqlite` and Unharness",
    "replay/scrollback logs in `app.sqlite`) while preserving paired Unharness",
    "devices, push subscriptions, VAPID keys, curated memory, MCP OAuth, and",
    "Watch state.",
    "",
    "The agent daemon must be stopped before running (enforced via `owner.sqlite`).",
    "",
    "Options:",
    "  --confirm              Required to permanently clear history",
    "  --dry-run              Preview what would be cleared without modifying state",
    "  --include-artifacts    Also clear generated artifacts (`artifacts` table + files)",
    "  --state-dir <dir>      State directory (default: $AGENT_STATE_DIR or ./.state)",
    "  -h, --help             Show this help message",
  ].join("\n");
}

async function main(): Promise<void> {
  let parsed: ParsedResetHistoryArgs;
  try {
    parsed = parseResetHistoryArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n\n${usage()}\n`);
    process.exit(2);
  }

  if (parsed.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }

  if (!parsed.confirm && !parsed.dryRun) {
    const preview = await resetHistory(parsed.stateDir, {
      dryRun: true,
      includeArtifacts: parsed.includeArtifacts,
    });
    process.stdout.write(`${JSON.stringify(preview, null, 2)}\n`);
    process.stderr.write(
      "Refusing to clear conversation history without --confirm (dry-run preview shown above).\n",
    );
    process.exit(2);
  }

  const summary = await resetHistory(parsed.stateDir, {
    dryRun: parsed.dryRun,
    includeArtifacts: parsed.includeArtifacts,
  });
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
}

if (import.meta.main) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
