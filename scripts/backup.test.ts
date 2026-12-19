import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { openService } from "../src/service.ts";
import { fake } from "../src/tests/test-support.ts";
import {
  createStateSnapshot,
  MANIFEST_FILENAME,
  parseBackupArgs,
  runRestoreDrill,
  verifySnapshotManifest,
} from "./backup.ts";

const tempRoots: string[] = [];

async function makeTempRoot(prefix = "agent-backup-test-"): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await chmod(dir, 0o700);
  tempRoots.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

async function seedLiveAgentState(stateDir: string) {
  const f = fake([fauxAssistantMessage("Synthetic snapshot reply")]);
  const service = await openService({
    directory: stateDir,
    buildModels: () => f.models,
    model: f.model,
  });

  // Execute a real turn so session.sqlite has WAL frames and committed entries.
  const sub = await service.submit("snap-turn-1", "Remember the snapshot drill");
  const outcome = await sub.wait(BACKGROUND_CONTEXT);
  expect(outcome.status).toBe("done");

  // Save structured memory + curated memory files + daily note.
  await service.memory.save({
    kind: "fact",
    provenance: "user_stated",
    title: "Backup policy",
    body: "Verify backups with restore drills.",
    tags: ["ops"],
  });
  await service.memory.writeCoreFile("profile.md", "# Profile\nOperator uses restic and age.\n");
  await writeFile(
    join(stateDir, "memory", "daily", "2026-12-19.md"),
    "## 2026-12-19\nRan backup drill.\n",
    { mode: 0o600 },
  );

  // Add skills state under .state/skills/.
  const skillDir = join(stateDir, "skills", "ops-check");
  await mkdir(skillDir, { recursive: true, mode: 0o700 });
  await chmod(join(stateDir, "skills"), 0o700);
  await chmod(skillDir, 0o700);
  await writeFile(
    join(skillDir, "SKILL.md"),
    "---\nname: ops-check\ndescription: Synthetic ops skill\n---\nCheck status.\n",
    { mode: 0o600 },
  );

  // Add one active artifact and one expired artifact.
  const activeArtifact = await service.artifacts.put({
    sessionId: "default",
    kind: "draft",
    title: "Active draft",
    mimeType: "text/plain",
    data: "active artifact body",
    ttlMs: 3_600_000,
  });
  const expiredArtifact = await service.artifacts.put({
    sessionId: "default",
    kind: "draft",
    title: "Expired draft",
    mimeType: "text/plain",
    data: "expired artifact body",
    ttlMs: 1,
  });
  service.store.appDb
    .prepare("UPDATE artifacts SET expires_at = ? WHERE id = ?")
    .run(Date.now() - 10_000, expiredArtifact.id);

  // Seed device and VAPID secrets (must be excluded by default).
  service.store.appDb.exec(`
    CREATE TABLE IF NOT EXISTS usp_devices (
      device_id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      scopes_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      revoked_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS usp_pairing_codes (
      code_hash TEXT PRIMARY KEY,
      scopes_json TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      used_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS usp_push_subscriptions (
      device_id TEXT PRIMARY KEY,
      endpoint TEXT NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  service.store.appDb
    .prepare(
      `INSERT INTO usp_devices (device_id, token_hash, display_name, scopes_json, created_at, last_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run("dev-1", "synthetic-token-hash", "Phone", '["chat"]', 1000, 1000);
  service.store.appDb
    .prepare(
      `INSERT INTO usp_pairing_codes (code_hash, scopes_json, expires_at, created_at)
       VALUES (?, ?, ?, ?)`,
    )
    .run("synthetic-code-hash", '["chat"]', 9999999999, 1000);
  service.store.appDb
    .prepare(
      `INSERT INTO usp_push_subscriptions (device_id, endpoint, p256dh, auth, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run("dev-1", "https://push.example.com/sub/1", "p256dh-val", "auth-val", 1000, 1000);

  await writeFile(
    join(stateDir, "usp-vapid.json"),
    '{"publicKey":"synthetic-pub","privateKey":"synthetic-priv"}\n',
    { mode: 0o600 },
  );
  await writeFile(join(stateDir, "mcp-auth.json"), '{"version":1,"servers":{}}\n', {
    mode: 0o600,
  });

  return { service, activeArtifactId: activeArtifact.id, expiredArtifactId: expiredArtifact.id };
}

describe("backup snapshot and restore-drill", () => {
  test("snapshots live daemon state with SHA-256 manifest, excludes device/VAPID secrets by default, and passes restore drill", async () => {
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const snapDir = join(root, "snapshot");
    await mkdir(stateDir, { mode: 0o700 });

    const { service, activeArtifactId, expiredArtifactId } = await seedLiveAgentState(stateDir);
    const tmpBefore = new Set(
      (await readdir(tmpdir())).filter((name) => name.startsWith("agent-restore-drill-")),
    );

    try {
      // Take snapshot while daemon is STILL running and holding owner.sqlite.
      const summary = await createStateSnapshot({
        stateDir,
        outputDir: snapDir,
      });

      expect(summary.excludedDeviceKeys).toBe(true);
      expect(summary.skippedArtifacts).toBe(1);

      const paths = summary.manifest.files.map((f) => f.path);
      expect(paths).toContain("app.sqlite");
      expect(paths).toContain("session.sqlite");
      expect(paths).toContain("mcp-auth.json");
      expect(paths).toContain("memory/profile.md");
      expect(paths).toContain("memory/daily/2026-12-19.md");
      expect(paths).toContain("skills/ops-check/SKILL.md");
      expect(paths).toContain(`artifacts/${activeArtifactId}`);
      expect(paths).not.toContain(`artifacts/${expiredArtifactId}`);
      expect(paths).not.toContain("usp-vapid.json");
      expect(paths).not.toContain("owner.sqlite");

      // Snapshot directory and files are owner-only (0700/0600).
      expect((await stat(snapDir)).mode & 0o777).toBe(0o700);
      expect((await stat(join(snapDir, "app.sqlite"))).mode & 0o777).toBe(0o600);
      expect((await stat(join(snapDir, MANIFEST_FILENAME))).mode & 0o777).toBe(0o600);

      // Device secret tables are scrubbed in snapshot app.sqlite, but untouched in live daemon DB.
      const snapDb = new Database(join(snapDir, "app.sqlite"), { readonly: true });
      try {
        expect(
          (snapDb.query("SELECT COUNT(*) AS n FROM usp_devices").get() as { n: number }).n,
        ).toBe(0);
        expect(
          (snapDb.query("SELECT COUNT(*) AS n FROM usp_pairing_codes").get() as { n: number }).n,
        ).toBe(0);
        expect(
          (snapDb.query("SELECT COUNT(*) AS n FROM usp_push_subscriptions").get() as { n: number })
            .n,
        ).toBe(0);
      } finally {
        snapDb.close();
      }
      expect(
        (service.store.appDb.query("SELECT COUNT(*) AS n FROM usp_devices").get() as { n: number })
          .n,
      ).toBe(1);

      // Restore drill verifies manifest, rebuilds clean 0700/0600 state dir, boots agent, and cleans up.
      const drill = await runRestoreDrill({ snapshotDir: snapDir });
      expect(drill.sqliteIntegrityOk).toBe(true);
      expect(drill.permissionsVerified).toBe(true);
      expect(drill.agentBooted).toBe(true);
      expect(drill.deviceKeysExcluded).toBe(true);
      expect(drill.temporaryDirRemoved).toBe(true);
      expect(drill.databasesChecked).toEqual(["app.sqlite", "session.sqlite"]);
      expect(drill.memoryItemsCount).toBe(1);
      expect(drill.sessionEntriesCount).toBeGreaterThanOrEqual(2);
    } finally {
      await service.close();
    }

    // No plaintext snapshot or restore-drill temp directory remains outside snapDir.
    const tmpAfter = (await readdir(tmpdir())).filter(
      (name) => name.startsWith("agent-restore-drill-") && !tmpBefore.has(name),
    );
    expect(tmpAfter).toEqual([]);
    const rootEntries = (await readdir(root)).sort();
    expect(rootEntries).toEqual(["snapshot", "state"]);
  });

  test("includes device and VAPID secrets only when --include-device-keys is set", async () => {
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const snapDir = join(root, "snapshot-with-keys");
    await mkdir(stateDir, { mode: 0o700 });

    const { service } = await seedLiveAgentState(stateDir);
    try {
      const summary = await createStateSnapshot({
        stateDir,
        outputDir: snapDir,
        includeDeviceKeys: true,
      });

      expect(summary.excludedDeviceKeys).toBe(false);
      expect(summary.manifest.includeDeviceKeys).toBe(true);
      expect(summary.manifest.files.map((f) => f.path)).toContain("usp-vapid.json");
      expect(existsSync(join(snapDir, "usp-vapid.json"))).toBe(true);

      const snapDb = new Database(join(snapDir, "app.sqlite"), { readonly: true });
      try {
        expect(
          (snapDb.query("SELECT COUNT(*) AS n FROM usp_devices").get() as { n: number }).n,
        ).toBe(1);
      } finally {
        snapDb.close();
      }

      const drill = await runRestoreDrill({ snapshotDir: snapDir });
      expect(drill.agentBooted).toBe(true);
      expect(drill.deviceKeysExcluded).toBe(false);
    } finally {
      await service.close();
    }
  });

  test("restore-drill fails on manifest mismatch (tampered file, missing file, or unlisted file)", async () => {
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    const snapDir = join(root, "snapshot");
    await mkdir(stateDir, { mode: 0o700 });

    const { service } = await seedLiveAgentState(stateDir);
    try {
      await createStateSnapshot({ stateDir, outputDir: snapDir });
    } finally {
      await service.close();
    }

    // 1. Tamper with memory/profile.md content.
    const profilePath = join(snapDir, "memory", "profile.md");
    const originalProfile = await readFile(profilePath, "utf8");
    await writeFile(profilePath, `${originalProfile}TAMPERED\n`, { mode: 0o600 });
    await expect(runRestoreDrill({ snapshotDir: snapDir })).rejects.toThrow(/Manifest mismatch/);
    await writeFile(profilePath, originalProfile, { mode: 0o600 });

    // 2. Add an unlisted file to the snapshot directory.
    const strayPath = join(snapDir, "stray.txt");
    await writeFile(strayPath, "unexpected", { mode: 0o600 });
    await expect(verifySnapshotManifest(snapDir)).rejects.toThrow(/unexpected unlisted file/);
    await rm(strayPath);

    // 3. Remove a listed file from the snapshot directory.
    await rm(profilePath);
    await expect(runRestoreDrill({ snapshotDir: snapDir })).rejects.toThrow(/missing file/);
  });

  test("rejects snapshot directory overlapping state directory and parses CLI flags", async () => {
    const root = await makeTempRoot();
    const stateDir = join(root, "state");
    await mkdir(stateDir, { mode: 0o700 });

    await expect(
      createStateSnapshot({ stateDir, outputDir: join(stateDir, "nested-snap") }),
    ).rejects.toThrow(/must not overlap/);

    expect(
      parseBackupArgs([
        "snapshot",
        "--state-dir",
        "/tmp/state",
        "--output-dir",
        "/tmp/snap",
        "--include-device-keys",
        "--no-artifacts",
        "--json",
      ]),
    ).toMatchObject({
      command: "snapshot",
      stateDir: "/tmp/state",
      outputDir: "/tmp/snap",
      includeDeviceKeys: true,
      includeArtifacts: false,
      json: true,
    });

    expect(parseBackupArgs(["restore-drill", "--snapshot", "/tmp/snap"])).toMatchObject({
      command: "restore-drill",
      snapshotDir: "/tmp/snap",
      json: false,
    });
  });
});
