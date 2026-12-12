import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "./store.ts";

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
});
