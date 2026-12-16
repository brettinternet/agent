import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionEventBus } from "../src/events/bus.ts";
import { openStore } from "../src/storage/store.ts";
import { resetHistory } from "./reset-history.ts";

const tempDirs: string[] = [];

async function makeTempStateDir(): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "agent-reset-history-test-")));
  await chmod(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

async function seedStateDir(dir: string): Promise<{ oldEpoch: string }> {
  const store = await openStore(dir);
  const bus = new SessionEventBus(store.appDb);
  const ev = bus.emitDurable(
    {
      type: "message.created",
      messageId: "m-1",
      role: "user",
      origin: "user",
      parts: [{ type: "text", text: "hello" }],
    },
    "session-1",
  );
  const oldEpoch = ev.epoch;

  store.appDb.exec(`
    CREATE TABLE IF NOT EXISTS usp_session_state (
      session_id TEXT PRIMARY KEY,
      epoch TEXT NOT NULL,
      read_seq INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS usp_devices (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS memory_items (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS watch_items (
      id TEXT PRIMARY KEY,
      host TEXT NOT NULL
    );
  `);
  store.appDb
    .prepare(
      "INSERT INTO usp_session_state (session_id, epoch, read_seq, updated_at) VALUES (?, ?, ?, ?)",
    )
    .run("session-1", oldEpoch, 1, Date.now());
  store.appDb.prepare("INSERT INTO approvals (id, status) VALUES (?, ?)").run("ap-1", "pending");
  store.appDb.prepare("INSERT INTO artifacts (id, title) VALUES (?, ?)").run("art-1", "Draft");
  store.appDb.prepare("INSERT INTO usp_devices (id, name) VALUES (?, ?)").run("dev-1", "iPhone");
  store.appDb
    .prepare("INSERT INTO memory_items (id, title) VALUES (?, ?)")
    .run("mem-1", "Preference");
  store.appDb.prepare("INSERT INTO watch_items (id, host) VALUES (?, ?)").run("w-1", "host-a");

  await writeFile(join(dir, "usp-vapid.json"), '{"publicKey":"x"}\n', { mode: 0o600 });
  await writeFile(join(dir, "mcp-auth.json"), '{"version":1,"servers":{}}\n', { mode: 0o600 });
  await writeFile(join(dir, "artifacts", "art-1"), "draft body", { mode: 0o600 });

  await store.release();
  return { oldEpoch };
}

describe("resetHistory", () => {
  test("refuses to run while a daemon holds owner.sqlite", async () => {
    const dir = await makeTempStateDir();
    const store = await openStore(dir);
    try {
      await expect(resetHistory(dir)).rejects.toThrow(/owned by a running daemon/i);
    } finally {
      await store.release();
    }
  });

  test("dry-run previews counts without modifying files or tables", async () => {
    const dir = await makeTempStateDir();
    await seedStateDir(dir);

    const preview = await resetHistory(dir, { dryRun: true, includeArtifacts: true });
    expect(preview.dryRun).toBe(true);
    expect(preview.sessionFilesRemoved).toContain("session.sqlite");
    expect(preview.clearedRows).toEqual({
      session_events: 1,
      session_event_meta: 1,
      usp_session_state: 1,
      approvals: 1,
      artifacts: 1,
    });
    expect(preview.artifactFilesRemoved).toBe(1);

    expect(existsSync(join(dir, "session.sqlite"))).toBe(true);
    expect(existsSync(join(dir, "artifacts", "art-1"))).toBe(true);
    const db = new Database(join(dir, "app.sqlite"), { readonly: true });
    try {
      expect((db.query("SELECT COUNT(*) AS n FROM session_events").get() as { n: number }).n).toBe(
        1,
      );
    } finally {
      db.close();
    }
  });

  test("wipes conversation history, mints a new epoch on reopen, and preserves devices, memory, auth, watch, and artifacts by default", async () => {
    const dir = await makeTempStateDir();
    const { oldEpoch } = await seedStateDir(dir);

    const result = await resetHistory(dir);
    expect(result.dryRun).toBe(false);
    expect(result.sessionFilesRemoved).toContain("session.sqlite");
    expect(result.clearedRows.session_events).toBe(1);
    expect(result.clearedRows.session_event_meta).toBe(1);
    expect(result.clearedRows.usp_session_state).toBe(1);
    expect(result.clearedRows.approvals).toBe(1);
    expect(result.clearedRows.artifacts).toBe(0);
    expect(result.artifactFilesRemoved).toBe(0);

    expect(existsSync(join(dir, "session.sqlite"))).toBe(false);
    expect(existsSync(join(dir, "usp-vapid.json"))).toBe(true);
    expect(existsSync(join(dir, "mcp-auth.json"))).toBe(true);
    expect(existsSync(join(dir, "artifacts", "art-1"))).toBe(true);

    // Reopening the store recreates session.sqlite cleanly and mints a fresh Unharness epoch.
    const reopened = await openStore(dir);
    try {
      const bus = new SessionEventBus(reopened.appDb);
      const next = bus.emitDurable(
        {
          type: "message.created",
          messageId: "m-2",
          role: "user",
          origin: "user",
          parts: [{ type: "text", text: "fresh start" }],
        },
        "session-1",
      );
      expect(next.epoch).not.toBe(oldEpoch);
      expect(next.seq).toBe(1);

      const count = (table: string) =>
        (reopened.appDb.query(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n;
      expect(count("usp_devices")).toBe(1);
      expect(count("memory_items")).toBe(1);
      expect(count("watch_items")).toBe(1);
      expect(count("artifacts")).toBe(1);
      expect(count("usp_session_state")).toBe(0);
      expect(count("approvals")).toBe(0);
    } finally {
      await reopened.release();
    }
  });

  test("clears artifacts table and files when includeArtifacts is true", async () => {
    const dir = await makeTempStateDir();
    await seedStateDir(dir);

    const result = await resetHistory(dir, { includeArtifacts: true });
    expect(result.clearedRows.artifacts).toBe(1);
    expect(result.artifactFilesRemoved).toBe(1);
    expect(existsSync(join(dir, "artifacts"))).toBe(true);
    expect(existsSync(join(dir, "artifacts", "art-1"))).toBe(false);
  });

  test("rejects symlinked artifact entries", async () => {
    const dir = await makeTempStateDir();
    await mkdir(join(dir, "artifacts"), { recursive: true, mode: 0o700 });
    await writeFile(join(dir, "target.txt"), "keep", { mode: 0o600 });
    await symlink(join(dir, "target.txt"), join(dir, "artifacts", "bad-link"));

    await expect(resetHistory(dir, { includeArtifacts: true })).rejects.toThrow(
      /non-regular artifact/i,
    );
    expect(existsSync(join(dir, "target.txt"))).toBe(true);
  });
});
