import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ConversationId, EntryId, EntryRecord, Tx } from "@earendil-works/pi-durable";
import { MemoryStore } from "./store.ts";
import { createMemoryTools } from "./tools.ts";
import { TranscriptIndex } from "./transcript-index.ts";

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

function makeMockTx(entriesByConv: Record<string, EntryRecord[]>): Tx {
  return {
    async scanEntries(
      query: { conversationId: ConversationId; minEntryId?: number; maxEntryId?: number },
      limit: number,
    ) {
      const list = entriesByConv[String(query.conversationId)] ?? [];
      const min = query.minEntryId ?? 1;
      const max = query.maxEntryId ?? Number.MAX_SAFE_INTEGER;
      const filtered = list
        .filter((e) => e.id >= min && e.id <= max)
        .sort((a, b) => b.id - a.id)
        .slice(0, limit);
      return { items: filtered, next: undefined };
    },
  } as unknown as Tx;
}

function makeUserEntry(id: number, text: string, timestamp: number): EntryRecord {
  return {
    id: id as EntryId,
    kind: "pi.user",
    model: [{ role: "user", content: text, timestamp }],
  } as unknown as EntryRecord;
}

function makeToolEntry(id: number, toolName: string, text: string, timestamp: number): EntryRecord {
  return {
    id: id as EntryId,
    kind: "pi.tool-result",
    model: [
      {
        role: "toolResult",
        toolCallId: `call-${id}`,
        toolName,
        content: [{ type: "text", text }],
        isError: false,
        timestamp,
      },
    ],
  } as unknown as EntryRecord;
}

describe("TranscriptIndex FTS5 recall", () => {
  it("syncs incrementally, isolates conversations, stems via FTS5, falls back AND->OR->substring, and paginates without switching modes", async () => {
    const db = new Database(":memory:");
    try {
      const index = new TranscriptIndex(db);
      const rootId = "conv-main" as unknown as ConversationId;
      const otherId = "conv-other" as unknown as ConversationId;

      const t1 = Date.parse("2026-04-01T10:00:00Z");
      const t2 = Date.parse("2026-04-02T10:00:00Z");
      const t3 = Date.parse("2026-04-03T10:00:00Z");

      const rootEntries: EntryRecord[] = [
        makeUserEntry(1, "Booked an Austin flight for Thursday morning.", t1),
        makeToolEntry(2, "history_recall", "Noise self-recall result mentioning Austin flight", t1),
        makeUserEntry(3, "Release tag is v1.2-rc/beta7 on staging.", t2),
        makeUserEntry(4, "Remember to pack adapter for Austin trip.", t3),
      ];
      const otherEntries: EntryRecord[] = [
        makeUserEntry(1, "Private foreign chat about Austin flight and cobalt zebra.", t1),
      ];

      const tx = makeMockTx({
        "conv-main": rootEntries,
        "conv-other": otherEntries,
      });

      expect(await index.syncConversation(tx, rootId)).toBe(3); // skips history_recall
      expect(await index.syncConversation(tx, otherId)).toBe(1);
      // Second sync with no new entries is a no-op.
      expect(await index.syncConversation(tx, rootId)).toBe(0);

      // Porter stemming ("flights" matches "flight") + conversation isolation (no foreign chat).
      const stemmed = index.search(rootId, {
        query: "austin flights",
        limit: 10,
        sort: "relevance",
      });
      expect(stemmed.matchMode).toBe("all");
      expect(stemmed.matches.map((m) => m.entryId)).toEqual([1]);

      // Foreign-only term must never leak into conv-main.
      const isolated = index.search(rootId, {
        query: "cobalt zebra",
        limit: 10,
        sort: "relevance",
      });
      expect(isolated.matches).toEqual([]);

      // Automatic AND -> OR fallback when one term does not exist.
      const orFallback = index.search(rootId, {
        query: "austin nonexistentword",
        limit: 10,
        sort: "relevance",
      });
      expect(orFallback.matchMode).toBe("any");
      expect(orFallback.matches.map((m) => m.entryId).sort()).toEqual([1, 4]);

      // Substring fallback for punctuation/code fragments.
      const sub = index.search(rootId, { query: "v1.2-rc/beta7", limit: 10, sort: "relevance" });
      expect(sub.matches.map((m) => m.entryId)).toEqual([3]);

      // Page 2 past the end of an AND match must stay in "all" mode (never switch to "any").
      const pastEnd = index.search(rootId, {
        query: "austin flights",
        limit: 10,
        sort: "relevance",
        page: 2,
      });
      expect(pastEnd.matchMode).toBe("all");
      expect(pastEnd.matches).toEqual([]);

      // Active-turn boundary excludes entryId >= excludeFromEntryId.
      const bounded = index.search(rootId, {
        query: "austin",
        limit: 10,
        sort: "recent",
        excludeFromEntryId: 4,
      });
      expect(bounded.matches.map((m) => m.entryId)).toEqual([1]);

      // Incremental sync picks up newly appended entries only.
      rootEntries.push(makeUserEntry(5, "Austin dinner confirmed at 7pm.", t3 + 1000));
      expect(await index.syncConversation(tx, rootId)).toBe(1);
      const afterAppend = index.search(rootId, {
        query: "dinner confirmed",
        limit: 10,
        sort: "recent",
      });
      expect(afterAppend.matches.map((m) => m.entryId)).toEqual([5]);
    } finally {
      db.close();
    }
  });
});
