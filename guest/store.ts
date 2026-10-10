import { lstat, mkdir, readdir, realpath } from "node:fs/promises";
import { resolve, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { credentialsForOwnedStore } from "./credentials.ts";

export async function openStore(directory: string) {
  process.umask(0o077);
  const path = resolve(directory);
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid!() ||
    (info.mode & 0o077) !== 0 ||
    (await realpath(path)) !== path
  ) {
    throw new Error(
      "State directory must be canonical, owner-only, and not a symlink",
    );
  }
  for (const name of await readdir(path)) {
    const file = await lstat(join(path, name));
    if (
      !file.isFile() ||
      file.uid !== process.getuid!() ||
      file.nlink !== 1 ||
      (file.mode & 0o077) !== 0
    ) {
      throw new Error(
        "State files must be private regular files with one link",
      );
    }
  }
  // A separate SQLite EXCLUSIVE transaction is the process lock. The OS releases
  // it on SIGKILL; never unlink it or use heartbeat/PID-based stale-lock stealing.
  const lock = new DatabaseSync(join(path, "owner.sqlite"), { timeout: 0 });
  try {
    lock.exec("PRAGMA journal_mode = DELETE; BEGIN EXCLUSIVE");
  } catch {
    lock.close();
    throw new Error("State store already owned or unavailable");
  }
  try {
    const database = await openNodeSqliteDatabase(join(path, "session.sqlite"));
    try {
      // Keep upstream NORMAL explicitly: only process-crash durability is claimed.
      const policy = await database.get<{ synchronous: number }>(
        "PRAGMA synchronous",
      );
      if (policy?.synchronous !== 1)
        throw new Error("Unexpected SQLite flush policy");
      const auth = credentialsForOwnedStore(path);
      return {
        storage: await SqliteStorage.open(database),
        credentials: auth.credentials,
        async release() {
          await auth.close();
          lock.close();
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
