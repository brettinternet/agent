import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "./store.ts";
import { createMemoryTools } from "./tools.ts";

describe("MemoryStore", () => {
  it("indexes and searches durable memories with FTS5 and filters by provenance", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-memory-"));
    const db = new Database(":memory:");
    try {
      const store = new MemoryStore(db, dir, {
        coreFiles: ["profile.md", "preferences.md"],
        maxCoreChars: 2000,
      });

      const saved = await store.save({
        kind: "preference",
        provenance: "user_stated",
        title: "Coffee routine",
        body: "Prefers decaf espresso after 2pm and oat milk cortados.",
        tags: ["coffee", "routine"],
      });
      await store.save({
        kind: "note",
        provenance: "external_observed",
        title: "Email about espresso machine",
        body: "Vendor shipped espresso grinder replacement.",
        sourceRef: "mail:msg-1",
      });

      const allMatches = store.search("espresso");
      expect(allMatches.length).toBe(2);

      const userOnly = store.search("espresso", { provenance: "user_stated" });
      expect(userOnly.length).toBe(1);
      expect(userOnly[0]?.id).toBe(saved.id);

      // Update and verify FTS index updates cleanly.
      await store.save({
        id: saved.id,
        kind: "preference",
        provenance: "user_stated",
        title: "Tea routine",
        body: "Switched to matcha in the afternoon.",
        tags: ["tea"],
      });
      expect(store.search("matcha")[0]?.id).toBe(saved.id);
      expect(store.search("cortados")).toEqual([]);

      expect(store.forget(saved.id)).toBe(true);
      expect(store.get(saved.id)).toBeNull();
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("writes daily notes and rejects non-allowlisted or traversal core files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-memory-core-"));
    const db = new Database(":memory:");
    try {
      const store = new MemoryStore(db, dir, {
        coreFiles: ["profile.md"],
        maxCoreChars: 2000,
      });
      await store.writeCoreFile("profile.md", "Timezone: America/Denver");
      expect(await store.readCoreFile("profile.md")).toBe("Timezone: America/Denver");
      expect(store.renderCoreContext()).toContain("America/Denver");
      expect(store.renderCoreContext()).toContain("<curated_memory_data>");

      await expect(store.writeCoreFile("../escape.md", "bad")).rejects.toThrow(/allowlisted/);
      await expect(store.readCoreFile("other.md")).rejects.toThrow(/allowlisted/);

      await store.save({
        kind: "daily",
        provenance: "user_stated",
        title: "Shipped refactor",
        body: "Completed Bun storage migration.",
      });
      const today = new Date().toISOString().slice(0, 10);
      expect(existsSync(join(dir, "daily", `${today}.md`))).toBe(true);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports optional tenant provenance tagging and backward-compatible SQLite migration", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-memory-tenant-"));
    const db = new Database(":memory:");
    try {
      // Simulate a legacy pre-tenant memory_items schema with an existing row.
      db.exec(`
        CREATE TABLE memory_items (
          rowid INTEGER PRIMARY KEY AUTOINCREMENT,
          id TEXT NOT NULL UNIQUE,
          kind TEXT NOT NULL,
          provenance TEXT NOT NULL,
          title TEXT NOT NULL,
          body TEXT NOT NULL,
          tags TEXT NOT NULL DEFAULT '[]',
          source_ref TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO memory_items (id, kind, provenance, title, body, tags, source_ref, created_at, updated_at)
        VALUES ('mem_legacy_1', 'fact', 'user_stated', 'Legacy note', 'Pre-migration memory item.', '[]', NULL, 1000, 1000);
      `);

      const store = new MemoryStore(db, dir, {
        coreFiles: ["profile.md"],
        maxCoreChars: 2000,
      });

      // Legacy item remains readable with tenant === null.
      const legacy = store.get("mem_legacy_1");
      expect(legacy?.tenant).toBeNull();
      expect(legacy?.title).toBe("Legacy note");

      const workA = await store.save({
        kind: "project",
        provenance: "external_observed",
        tenant: "Work-A",
        title: "Quarterly launch",
        body: "Acme Alpha launch window is next Tuesday.",
        sourceRef: "watch:work-a:slack-1",
      });
      expect(workA.tenant).toBe("work-a");

      const workB = await store.save({
        kind: "project",
        provenance: "external_observed",
        tenant: "work-b",
        title: "Quarterly launch",
        body: "Beta Corp launch window is next Friday.",
        sourceRef: "watch:work-b:slack-2",
      });
      expect(workB.tenant).toBe("work-b");

      // Tenant filter isolates results cleanly across companies.
      const onlyA = store.search("launch", { tenant: "WORK-A" });
      expect(onlyA.map((m) => m.id)).toEqual([workA.id]);

      const onlyB = store.search("launch", { tenant: "work-b" });
      expect(onlyB.map((m) => m.id)).toEqual([workB.id]);

      // Rejects unsafe tenant names.
      await expect(
        store.save({
          kind: "fact",
          provenance: "user_stated",
          tenant: "../bad",
          title: "Bad tenant",
          body: "Should fail.",
        }),
      ).rejects.toThrow(/tenant/i);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("blocks external_observed memory_save for restricted hosts while allowing user_stated", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-memory-restricted-"));
    const db = new Database(":memory:");
    try {
      const store = new MemoryStore(db, dir, {
        coreFiles: ["profile.md"],
        maxCoreChars: 2000,
      });
      const tools = createMemoryTools(store, { restrictedHosts: ["work-phi"] });
      const memorySave = tools.find((t) => t.name === "memory_save");
      expect(memorySave).toBeDefined();
      if (!memorySave) return;

      const execSave = memorySave.execute as (args: Record<string, unknown>) => Promise<unknown>;

      await expect(
        execSave({
          kind: "fact",
          provenance: "external_observed",
          tenant: "work-phi",
          title: "Observed PHI note",
          body: "Must be blocked",
        }),
      ).rejects.toThrow(/restricted host "work-phi"/);

      const allowed = await execSave({
        kind: "fact",
        provenance: "user_stated",
        tenant: "work-phi",
        title: "Operator preference",
        body: "Explicitly stated by user",
      });
      expect(allowed).toBeDefined();
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
