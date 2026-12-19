import { Database } from "bun:sqlite";
import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { credentialsForOwnedStore } from "../credentials.ts";
import { type McpAuthStore, openMcpAuthStore } from "../mcp/auth.ts";
import { openBunSqliteDatabase } from "./bun-sqlite.ts";

async function assertPrivateTree(dir: string, depth = 0, rootSubdir?: string): Promise<void> {
  if (depth > 3) throw new Error("State directory nesting exceeded");
  const uid = process.getuid?.();
  for (const name of await readdir(dir)) {
    const full = join(dir, name);
    const stat = await lstat(full);
    if (stat.isSymbolicLink()) {
      throw new Error("State files must be private regular files with one link");
    }
    if (uid !== undefined && stat.uid !== uid) {
      throw new Error("State files must be owned by current user");
    }
    if ((stat.mode & 0o077) !== 0) {
      throw new Error("State files must be private regular files with one link");
    }
    if (stat.isDirectory()) {
      // Only allow the managed memory, artifacts, and skills subdirectories inside the state root.
      if (
        depth === 0 &&
        (name === "memory" || name === "daily" || name === "artifacts" || name === "skills")
      ) {
        await assertPrivateTree(full, depth + 1, name);
        continue;
      }
      if (depth === 1 && name === "daily") {
        await assertPrivateTree(full, depth + 1, rootSubdir);
        continue;
      }
      if (rootSubdir === "skills") {
        await assertPrivateTree(full, depth + 1, rootSubdir);
        continue;
      }
      throw new Error("Unexpected subdirectory in private state directory");
    }
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new Error("State files must be private regular files with one link");
    }
  }
}

export interface OwnedStore {
  readonly path: string;
  readonly memoryDir: string;
  readonly artifactsDir: string;
  readonly storage: SqliteStorage;
  readonly appDb: Database;
  readonly credentials: ReturnType<typeof credentialsForOwnedStore>["credentials"];
  readonly mcpAuth: McpAuthStore;
  release(): Promise<void>;
}

/**
 * Opens an owner-only state directory locked by an exclusive SQLite transaction.
 * The OS releases the lock on SIGKILL without stale-PID races.
 */
export async function openStore(directory: string): Promise<OwnedStore> {
  process.umask(0o077);
  const path = resolve(directory);
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  const uid = process.getuid?.();
  if (
    !info.isDirectory() ||
    (uid !== undefined && info.uid !== uid) ||
    (info.mode & 0o077) !== 0 ||
    (await realpath(path)) !== path
  ) {
    throw new Error("State directory must be canonical, owner-only, and not a symlink");
  }
  await assertPrivateTree(path);

  const memoryDir = join(path, "memory");
  await mkdir(memoryDir, { recursive: true, mode: 0o700 });
  await mkdir(join(memoryDir, "daily"), { recursive: true, mode: 0o700 });

  const artifactsDir = join(path, "artifacts");
  await mkdir(artifactsDir, { recursive: true, mode: 0o700 });

  // A separate SQLite EXCLUSIVE transaction is the process lock.
  // The OS releases it automatically on SIGKILL; never unlink it or steal stale locks.
  const lock = new Database(join(path, "owner.sqlite"), { create: true });
  try {
    lock.exec("PRAGMA busy_timeout = 0; PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE");
  } catch {
    lock.close();
    throw new Error("State store already owned or unavailable");
  }

  try {
    const database = await openBunSqliteDatabase(join(path, "session.sqlite"));
    try {
      const policy = await database.get<{ synchronous: number }>("PRAGMA synchronous");
      if (policy?.synchronous !== 1) {
        throw new Error("Unexpected SQLite flush policy");
      }
      const storage = await SqliteStorage.open(database);
      const appDb = new Database(join(path, "app.sqlite"), { create: true });
      appDb.exec(
        "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL",
      );
      const auth = credentialsForOwnedStore(path);
      const mcpAuth = openMcpAuthStore(path);
      return {
        path,
        memoryDir,
        artifactsDir,
        storage,
        appDb,
        credentials: auth.credentials,
        mcpAuth,
        async release() {
          try {
            await Promise.allSettled([auth.close(), mcpAuth.close()]);
          } finally {
            try {
              appDb.exec("PRAGMA wal_checkpoint(TRUNCATE)");
              appDb.close();
            } finally {
              lock.close();
            }
          }
        },
      };
    } catch (error) {
      await database.close();
      throw error;
    }
  } catch (error) {
    lock.close();
    throw error;
  }
}
