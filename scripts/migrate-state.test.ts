import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteDeviceStore } from "../src/channels/unharness.ts";
import { openMcpAuthStore } from "../src/mcp/auth.ts";
import { MemoryStore } from "../src/memory/store.ts";
import {
  exportSelectiveState,
  importSelectiveState,
  parseMigrateCliArgs,
} from "./migrate-state.ts";

const tempDirs: string[] = [];

async function makeStateDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  await chmod(dir, 0o700);
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe("selective state migration", () => {
  test("exports and imports memory_items, curated memory files, and mcp-auth.json without touching usp_devices, usp-vapid.json, or session.sqlite", async () => {
    const sourceDir = await makeStateDir("agent-migrate-src-");
    const targetDir = await makeStateDir("agent-migrate-dst-");

    // Populate source state (simulating macOS deployment).
    const srcDb = new Database(join(sourceDir, "app.sqlite"), { create: true });
    const srcMemory = new MemoryStore(srcDb, join(sourceDir, "memory"), {
      coreFiles: ["profile.md", "preferences.md"],
      maxCoreChars: 4000,
    });
    const saved = await srcMemory.save({
      id: "mem_pref_coffee",
      kind: "preference",
      provenance: "user_stated",
      tenant: "home",
      title: "Morning coffee preference",
      body: "Prefers black pour-over coffee at 7am.",
      tags: ["coffee", "routine"],
      sourceRef: "telegram:101",
    });
    await srcMemory.writeCoreFile("profile.md", "# Profile\nSynthetic user profile.\n");
    await srcMemory.appendDailyNote(
      "Cutover prep",
      "Verified container build.",
      "user_stated",
      Date.UTC(2026, 3, 15, 12, 30),
    );
    // Source also has a paired device, VAPID key, and session.sqlite that MUST NOT be migrated.
    const srcDevices = new SqliteDeviceStore(srcDb);
    srcDevices.save({
      device_id: "dev_source_mac",
      device_name: "Source Mac",
      token_hash: "source-token-hash",
      scopes: ["read", "send", "approve"],
      credential: "cookie",
      created_at: "2026-04-01T00:00:00.000Z",
      last_seen_at: "2026-04-10T00:00:00.000Z",
      revoked_at: null,
    });
    srcDb.close();

    await writeFile(
      join(sourceDir, "usp-vapid.json"),
      '{"publicKey":"src-pub","privateKey":"src-priv"}\n',
      {
        mode: 0o600,
      },
    );
    await writeFile(join(sourceDir, "session.sqlite"), "SOURCE-SESSION-BYTES", { mode: 0o600 });

    const srcAuth = openMcpAuthStore(sourceDir);
    await srcAuth.set("home_calendar", {
      type: "oauth",
      accessToken: "synthetic-access-token-1",
      refreshToken: "synthetic-refresh-token-1",
      expiresAt: 1_900_000_000_000,
      clientId: "synthetic-client",
      tokenEndpoint: "https://oauth.example.com/token",
      updatedAt: 1_776_000_000_000,
    });
    await srcAuth.set("notes_api", {
      type: "bearer",
      token: "synthetic-bearer-token-1",
      updatedAt: 1_776_000_000_000,
    });
    await srcAuth.close();

    // Pre-populate target container state with paired Unharness device, VAPID key,
    // session.sqlite, and a container-only MCP server credential.
    const dstDb = new Database(join(targetDir, "app.sqlite"), { create: true });
    const dstDevices = new SqliteDeviceStore(dstDb);
    dstDevices.save({
      device_id: "dev_container_phone",
      device_name: "Container Phone",
      token_hash: "container-token-hash",
      scopes: ["read", "send", "approve"],
      credential: "cookie",
      created_at: "2026-04-15T00:00:00.000Z",
      last_seen_at: "2026-04-15T01:00:00.000Z",
      revoked_at: null,
    });
    dstDb.close();

    const targetVapidOriginal = '{"publicKey":"dst-pub","privateKey":"dst-priv"}\n';
    const targetSessionOriginal = "CONTAINER-LIVE-SESSION-BYTES";
    await writeFile(join(targetDir, "usp-vapid.json"), targetVapidOriginal, { mode: 0o600 });
    await writeFile(join(targetDir, "session.sqlite"), targetSessionOriginal, { mode: 0o600 });

    const dstAuthBefore = openMcpAuthStore(targetDir);
    await dstAuthBefore.set("homelab_only", {
      type: "bearer",
      token: "synthetic-homelab-token",
      updatedAt: 1_776_100_000_000,
    });
    await dstAuthBefore.close();

    // Export from source and import into target.
    const bundle = await exportSelectiveState(sourceDir);
    expect(bundle.version).toBe(1);
    expect(bundle.memoryItems).toHaveLength(1);
    expect(Object.keys(bundle.memoryFiles?.core ?? {})).toEqual(["profile.md"]);
    expect(Object.keys(bundle.memoryFiles?.daily ?? {})).toEqual(["2026-04-15.md"]);
    expect(Object.keys(bundle.mcpAuth?.servers ?? {}).sort()).toEqual([
      "home_calendar",
      "notes_api",
    ]);

    const summary = await importSelectiveState(targetDir, bundle);
    expect(summary).toEqual({
      dryRun: false,
      onConflict: "skip",
      memoryItems: { inserted: 1, updated: 0, skipped: 0 },
      memoryFiles: { written: 2, overwritten: 0, skipped: 0 },
      mcpAuth: { added: 2, updated: 0, skipped: 0, preservedTargetOnly: 1 },
    });

    // Verify imported memory_items + FTS5 search + curated files on target.
    const verifyDb = new Database(join(targetDir, "app.sqlite"), { readonly: true });
    const verifyMemory = new MemoryStore(verifyDb, join(targetDir, "memory"), {
      coreFiles: ["profile.md"],
      maxCoreChars: 4000,
    });
    const importedItem = verifyMemory.get("mem_pref_coffee");
    expect(importedItem).toEqual(saved);
    const ftsHits = verifyMemory.search("pour-over", { tenant: "home" });
    expect(ftsHits.map((i) => i.id)).toEqual(["mem_pref_coffee"]);
    expect(await verifyMemory.readCoreFile("profile.md")).toBe(
      "# Profile\nSynthetic user profile.\n",
    );
    expect(await readFile(join(targetDir, "memory", "daily", "2026-04-15.md"), "utf8")).toContain(
      "Verified container build.",
    );

    // Verify container usp_devices was untouched and source device was NOT imported.
    const verifyDevices = new SqliteDeviceStore(verifyDb);
    const devices = verifyDevices.list();
    expect(devices.map((d) => d.device_id)).toEqual(["dev_container_phone"]);
    expect(devices[0]?.token_hash).toBe("container-token-hash");
    verifyDb.close();

    // Verify usp-vapid.json and session.sqlite are byte-for-byte untouched.
    expect(await readFile(join(targetDir, "usp-vapid.json"), "utf8")).toBe(targetVapidOriginal);
    expect(await readFile(join(targetDir, "session.sqlite"), "utf8")).toBe(targetSessionOriginal);

    // Verify mcp-auth.json merged all 3 servers and kept 0600 permissions.
    const dstAuthAfter = openMcpAuthStore(targetDir);
    expect((await dstAuthAfter.list()).map((s) => s.serverName).sort()).toEqual([
      "home_calendar",
      "homelab_only",
      "notes_api",
    ]);
    expect((await dstAuthAfter.get("home_calendar"))?.type).toBe("oauth");
    expect((await dstAuthAfter.get("homelab_only"))?.type).toBe("bearer");
    await dstAuthAfter.close();

    const authStat = await stat(join(targetDir, "mcp-auth.json"));
    expect(authStat.mode & 0o777).toBe(0o600);
  });

  test("respects --dry-run and --on-conflict skip vs overwrite", async () => {
    const sourceDir = await makeStateDir("agent-migrate-conflict-src-");
    const targetDir = await makeStateDir("agent-migrate-conflict-dst-");

    const srcDb = new Database(join(sourceDir, "app.sqlite"), { create: true });
    const srcMemory = new MemoryStore(srcDb, join(sourceDir, "memory"), {
      coreFiles: ["profile.md"],
      maxCoreChars: 4000,
    });
    await srcMemory.save({
      id: "mem_shared_id",
      kind: "fact",
      provenance: "user_stated",
      title: "Source title",
      body: "Source body",
    });
    await srcMemory.writeCoreFile("profile.md", "Source profile\n");
    srcDb.close();

    const srcAuth = openMcpAuthStore(sourceDir);
    await srcAuth.set("shared_mcp", {
      type: "bearer",
      token: "source-token-value",
      updatedAt: 1_776_000_000_000,
    });
    await srcAuth.close();

    const dstDb = new Database(join(targetDir, "app.sqlite"), { create: true });
    const dstMemory = new MemoryStore(dstDb, join(targetDir, "memory"), {
      coreFiles: ["profile.md"],
      maxCoreChars: 4000,
    });
    await dstMemory.save({
      id: "mem_shared_id",
      kind: "fact",
      provenance: "user_stated",
      title: "Target title",
      body: "Target body",
    });
    await dstMemory.writeCoreFile("profile.md", "Target profile\n");
    dstDb.close();

    const dstAuth = openMcpAuthStore(targetDir);
    await dstAuth.set("shared_mcp", {
      type: "bearer",
      token: "target-token-value",
      updatedAt: 1_776_100_000_000,
    });
    await dstAuth.close();

    const bundle = await exportSelectiveState(sourceDir);

    // Dry-run with overwrite must report updates without mutating target.
    const drySummary = await importSelectiveState(targetDir, bundle, {
      dryRun: true,
      onConflict: "overwrite",
    });
    expect(drySummary.memoryItems).toEqual({ inserted: 0, updated: 1, skipped: 0 });
    expect(drySummary.memoryFiles).toEqual({ written: 0, overwritten: 1, skipped: 0 });
    expect(drySummary.mcpAuth).toEqual({
      added: 0,
      updated: 1,
      skipped: 0,
      preservedTargetOnly: 0,
    });

    const checkDb1 = new Database(join(targetDir, "app.sqlite"), { readonly: true });
    const checkMem1 = new MemoryStore(checkDb1, join(targetDir, "memory"), {
      coreFiles: ["profile.md"],
      maxCoreChars: 4000,
    });
    expect(checkMem1.get("mem_shared_id")?.body).toBe("Target body");
    checkDb1.close();

    // Default skip preserves target values.
    const skipSummary = await importSelectiveState(targetDir, bundle, { onConflict: "skip" });
    expect(skipSummary.memoryItems.skipped).toBe(1);
    expect(skipSummary.memoryFiles.skipped).toBe(1);
    expect(skipSummary.mcpAuth.skipped).toBe(1);

    // Explicit overwrite updates target values.
    const overwriteSummary = await importSelectiveState(targetDir, bundle, {
      onConflict: "overwrite",
    });
    expect(overwriteSummary.memoryItems.updated).toBe(1);
    expect(overwriteSummary.memoryFiles.overwritten).toBe(1);
    expect(overwriteSummary.mcpAuth.updated).toBe(1);

    const checkDb2 = new Database(join(targetDir, "app.sqlite"), { readonly: true });
    const checkMem2 = new MemoryStore(checkDb2, join(targetDir, "memory"), {
      coreFiles: ["profile.md"],
      maxCoreChars: 4000,
    });
    expect(checkMem2.get("mem_shared_id")?.body).toBe("Source body");
    expect(await checkMem2.readCoreFile("profile.md")).toBe("Source profile\n");
    checkDb2.close();

    const dstAuthAfter = openMcpAuthStore(targetDir);
    const rec = await dstAuthAfter.get("shared_mcp");
    expect(rec?.type === "bearer" ? rec.token : "").toBe("source-token-value");
    await dstAuthAfter.close();
  });

  test("rejects unsafe paths, non-private mcp-auth.json, and symlinked state directories", async () => {
    const dir = await makeStateDir("agent-migrate-sec-");

    // Non-owner-only mcp-auth.json fails closed on export.
    const authPath = join(dir, "mcp-auth.json");
    await writeFile(authPath, JSON.stringify({ version: 1, servers: {} }), { mode: 0o644 });
    await chmod(authPath, 0o644);
    await expect(exportSelectiveState(dir)).rejects.toThrow("Unsafe or oversized file");

    // Path traversal filename in bundle fails closed on import.
    const badBundle = {
      version: 1,
      exportedAt: "2026-04-15T00:00:00.000Z",
      memoryItems: [],
      memoryFiles: {
        core: { "../escape.md": "nope" },
        daily: {},
      },
      mcpAuth: null,
    };
    const targetDir = await makeStateDir("agent-migrate-sec-dst-");
    await expect(importSelectiveState(targetDir, badBundle)).rejects.toThrow();

    // Symlinked state directory fails closed.
    const linkParent = await makeStateDir("agent-migrate-link-");
    const linkPath = join(linkParent, "linked-state");
    await symlink(targetDir, linkPath);
    await expect(exportSelectiveState(linkPath)).rejects.toThrow(
      "State directory must be canonical, owner-only (0700), and not a symlink",
    );
  });

  test("parses CLI arguments for export and import", () => {
    expect(
      parseMigrateCliArgs([
        "export",
        "--output",
        "-",
        "--state-dir",
        "/tmp/state",
        "--no-mcp-auth",
      ]),
    ).toEqual({
      command: "export",
      stateDir: "/tmp/state",
      file: "-",
      onConflict: "skip",
      dryRun: false,
      includeMemory: true,
      includeMemoryFiles: true,
      includeMcpAuth: false,
    });

    expect(
      parseMigrateCliArgs([
        "import",
        "--input",
        "/tmp/bundle.json",
        "--on-conflict",
        "overwrite",
        "--dry-run",
      ]),
    ).toEqual({
      command: "import",
      stateDir: ".state",
      file: "/tmp/bundle.json",
      onConflict: "overwrite",
      dryRun: true,
      includeMemory: true,
      includeMemoryFiles: true,
      includeMcpAuth: true,
    });

    expect(() => parseMigrateCliArgs(["export"])).toThrow("Missing required --output");
    expect(() => parseMigrateCliArgs(["import", "--input", "-", "--on-conflict", "merge"])).toThrow(
      'Invalid --on-conflict "merge"',
    );
  });
});
