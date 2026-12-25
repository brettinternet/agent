import { Database } from "bun:sqlite";
import { chmodSync, closeSync, existsSync, openSync } from "node:fs";
import { sanitizeFtsTokens } from "../memory/transcript-index.ts";

/** Owner-only Apple Notes FTS5 mirror file inside the state directory. */
export const NOTES_INDEX_FILE = "notes-index.sqlite";
/** `notes_search` re-syncs the index when the last successful sync is older than this. */
export const NOTES_SYNC_MAX_AGE_MS = 60_000;
const SNIPPET_MAX_CHARS = 300;

/** Apple Notes folders match case-insensitively after trimming, by the folder's own name. */
export function isNotesFolderListed(name: string, folders: readonly string[]): boolean {
  const needle = name.trim().toLowerCase();
  return needle.length > 0 && folders.some((entry) => entry.trim().toLowerCase() === needle);
}

export interface NotesListing {
  id: string;
  folder: string;
  title: string;
  modified: string | null;
}

export interface IndexedNote extends NotesListing {
  text: string;
}

/** Live Apple Notes access used by sync: metadata listing and batched plaintext fetch. */
export interface NotesSource {
  list(folders: readonly string[]): Promise<NotesListing[]>;
  fetch(
    ids: readonly string[],
    folders: readonly string[],
  ): Promise<Array<{ id: string; text: string }>>;
}

export interface NotesSearchHit {
  id: string;
  folder: string;
  title: string;
  modified: string | null;
  snippet: string;
}

interface NoteRow {
  id: string;
  folder: string;
  title: string;
  modified: string | null;
}

const folderListKey = (folders: readonly string[]) =>
  JSON.stringify([...new Set(folders.map((f) => f.trim().toLowerCase()))].sort());

const clip = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, SNIPPET_MAX_CHARS);

/**
 * Local SQLite FTS5 mirror of the readable Apple Notes folders. Sync lists metadata
 * only and re-reads plaintext for new or modified notes, keeping Apple Events off the
 * query path. Holds private note text: the file is created owner-only (0600).
 */
export class NotesIndex {
  private dbHandle: Database | null = null;
  private inflight: Promise<void> | null = null;

  constructor(
    private readonly path = ":memory:",
    private readonly now: () => number = Date.now,
  ) {}

  private get db(): Database {
    if (this.dbHandle) return this.dbHandle;
    if (this.path !== ":memory:") {
      closeSync(openSync(this.path, "a", 0o600));
      chmodSync(this.path, 0o600);
    }
    const db = new Database(this.path, { create: true });
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS notes (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        folder TEXT NOT NULL,
        title TEXT NOT NULL,
        modified TEXT,
        text TEXT NOT NULL,
        synced_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        title,
        text,
        content='notes',
        content_rowid='rowid',
        tokenize='porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS notes_ai AFTER INSERT ON notes BEGIN
        INSERT INTO notes_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS notes_ad AFTER DELETE ON notes BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, title, text)
        VALUES ('delete', old.rowid, old.title, old.text);
      END;
      CREATE TRIGGER IF NOT EXISTS notes_au AFTER UPDATE ON notes BEGIN
        INSERT INTO notes_fts(notes_fts, rowid, title, text)
        VALUES ('delete', old.rowid, old.title, old.text);
        INSERT INTO notes_fts(rowid, title, text) VALUES (new.rowid, new.title, new.text);
      END;
    `);
    this.dbHandle = db;
    return db;
  }

  private getMeta(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as {
      value: string;
    } | null;
    return row?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.db
      .prepare(
        "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      )
      .run(key, value);
  }

  /** Epoch ms of the last successful sync, or null when the index was never synced. */
  lastSyncMs(): number | null {
    const raw = this.getMeta("last_sync_ms");
    return raw === null ? null : Number(raw);
  }

  /** Deletes rows whose folder is no longer readable. */
  private purgeUnlistedFolders(folders: readonly string[]): void {
    const stored = this.db.prepare("SELECT DISTINCT folder FROM notes").all() as Array<{
      folder: string;
    }>;
    const remove = this.db.prepare("DELETE FROM notes WHERE folder = ?");
    for (const { folder } of stored) {
      if (!isNotesFolderListed(folder, folders)) remove.run(folder);
    }
  }

  /**
   * Syncs when the index is older than {@link NOTES_SYNC_MAX_AGE_MS} or was built for a
   * different folder list. Concurrent callers share one in-flight sync.
   */
  refresh(folders: readonly string[], source: NotesSource): Promise<void> {
    const last = this.lastSyncMs();
    if (
      last !== null &&
      this.now() - last < NOTES_SYNC_MAX_AGE_MS &&
      this.getMeta("folders") === folderListKey(folders)
    ) {
      return Promise.resolve();
    }
    this.inflight ??= this.sync(folders, source).finally(() => {
      this.inflight = null;
    });
    return this.inflight;
  }

  private async sync(folders: readonly string[], source: NotesSource): Promise<void> {
    if (this.getMeta("folders") !== folderListKey(folders)) {
      this.db.transaction(() => this.purgeUnlistedFolders(folders))();
    }
    const listed = await source.list(folders);
    const existing = new Map(
      (this.db.prepare("SELECT id, folder, title, modified FROM notes").all() as NoteRow[]).map(
        (row) => [row.id, row],
      ),
    );
    const changed = listed.filter((note) => existing.get(note.id)?.modified !== note.modified);
    const fetched =
      changed.length > 0
        ? await source.fetch(
            changed.map((n) => n.id),
            folders,
          )
        : [];
    const texts = new Map(fetched.map((n) => [n.id, n.text]));
    const syncedAt = this.now();
    this.db.transaction(() => {
      const listedIds = new Set(listed.map((n) => n.id));
      const remove = this.db.prepare("DELETE FROM notes WHERE id = ?");
      for (const id of existing.keys()) if (!listedIds.has(id)) remove.run(id);
      const rename = this.db.prepare("UPDATE notes SET folder = ?, title = ? WHERE id = ?");
      for (const note of listed) {
        const text = texts.get(note.id);
        if (text !== undefined) {
          this.write({ ...note, text }, syncedAt);
          continue;
        }
        const row = existing.get(note.id);
        if (row && (row.folder !== note.folder || row.title !== note.title)) {
          rename.run(note.folder, note.title, note.id);
        }
      }
      this.purgeUnlistedFolders(folders);
      this.setMeta("folders", folderListKey(folders));
      this.setMeta("last_sync_ms", String(syncedAt));
    })();
  }

  private write(note: IndexedNote, syncedAt: number): void {
    this.db
      .prepare(
        `INSERT INTO notes (id, folder, title, modified, text, synced_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET folder = excluded.folder, title = excluded.title,
           modified = excluded.modified, text = excluded.text, synced_at = excluded.synced_at`,
      )
      .run(note.id, note.folder, note.title, note.modified, note.text, syncedAt);
  }

  /** Upserts one note (e.g. after `notes_write`) when its folder is readable. */
  upsert(note: IndexedNote, readFolders: readonly string[]): boolean {
    if (!isNotesFolderListed(note.folder, readFolders)) return false;
    this.write(note, this.now());
    return true;
  }

  /** Ranked (bm25) search over readable folders; an empty query returns the most recently modified notes. */
  search(query: string, folders: readonly string[], limit: number): NotesSearchHit[] {
    const stored = this.db.prepare("SELECT DISTINCT folder FROM notes").all() as Array<{
      folder: string;
    }>;
    const allowed = stored.map((r) => r.folder).filter((f) => isNotesFolderListed(f, folders));
    if (allowed.length === 0) return [];
    const inList = allowed.map(() => "?").join(", ");
    const tokens = sanitizeFtsTokens(query);
    if (tokens.length === 0) {
      const rows = this.db
        .prepare(
          `SELECT id, folder, title, modified, substr(text, 1, ${SNIPPET_MAX_CHARS * 2}) AS snippet
           FROM notes WHERE folder IN (${inList}) ORDER BY modified DESC LIMIT ?`,
        )
        .all(...allowed, limit) as NotesSearchHit[];
      return rows.map((r) => ({ ...r, snippet: clip(r.snippet) }));
    }
    const rows = this.db
      .prepare(
        `SELECT n.id, n.folder, n.title, n.modified,
           snippet(notes_fts, 1, '', '', '…', 48) AS snippet
         FROM notes_fts JOIN notes n ON n.rowid = notes_fts.rowid
         WHERE notes_fts MATCH ? AND n.folder IN (${inList})
         ORDER BY bm25(notes_fts, 5.0, 1.0), n.modified DESC
         LIMIT ?`,
      )
      .all(tokens.map((t) => `"${t}"`).join(" "), ...allowed, limit) as NotesSearchHit[];
    return rows.map((r) => ({ ...r, snippet: clip(r.snippet) }));
  }

  close(): void {
    this.dbHandle?.close();
    this.dbHandle = null;
  }
}

/** Read-only doctor summary: presence, row count, and last sync time (never titles or content). */
export function inspectNotesIndex(
  path: string,
): { present: false } | { present: true; rows: number; lastSyncMs: number | null } {
  if (!existsSync(path)) return { present: false };
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 2000");
    const hasNotes = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notes'")
      .get();
    if (!hasNotes) return { present: true, rows: 0, lastSyncMs: null };
    const { rows } = db.prepare("SELECT COUNT(*) AS rows FROM notes").get() as { rows: number };
    const meta = db.prepare("SELECT value FROM meta WHERE key = 'last_sync_ms'").get() as {
      value: string;
    } | null;
    return { present: true, rows, lastSyncMs: meta ? Number(meta.value) : null };
  } finally {
    db.close();
  }
}
