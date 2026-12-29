import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NotesIndex } from "./notes-index.ts";
import type { CommandRunner } from "./runner.ts";
import {
  createMacosTools,
  queryRecentIMessages,
  readVaultNote,
  searchVaultNotes,
} from "./tools.ts";

describe("macOS host tools safety and boundaries", () => {
  it("enables only configured tools and passes arguments as JSON argv (never shell interpolation)", async () => {
    const calls: string[][] = [];
    const mockRunner: CommandRunner = {
      async exec(argv) {
        calls.push([...argv]);
        return { exitCode: 0, stdout: JSON.stringify([{ title: "Mock" }]), stderr: "" };
      },
    };

    const minimal = createMacosTools({
      config: {
        app_name: "Personal Agent",
        calendar: false,
        reminders: true,
        contacts: false,
        notes: false,
        mail: false,
        imessage_read: false,
        imessage_send: false,
      },
      allowReminderLists: ["Inbox", "Agent"],
      runner: mockRunner,
      platform: "darwin",
    });
    expect(minimal.map((t) => t.name).sort()).toEqual([
      "host_time",
      "reminders_add",
      "reminders_complete",
      "reminders_list",
    ]);

    const addTool = minimal.find((t) => t.name === "reminders_add");
    expect(addTool).toBeDefined();
    if (!addTool) return;
    expect(addTool.description).toContain('default to "Inbox"');
    expect(addTool.description).toContain("Inbox, Agent");

    const payloadText = '"; do shell script "rm -rf /"; //';
    await addTool.execute({ list: "Agent", title: payloadText } as never, {} as never, {} as never);
    expect(calls.length).toBe(1);
    const argv = calls[0];
    expect(argv?.[0]).toBe("/usr/bin/osascript");
    // User payload lives strictly in the final JSON argv slot, never in the `-e` script body.
    expect(argv?.[4]).not.toContain("rm -rf");
    expect(JSON.parse(argv?.[6] ?? "{}")).toEqual({ list: "Agent", title: payloadText });
  });

  it("blocks path traversal and symlink escapes when reading vault notes", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-vault-"));
    const vault = join(root, "vault");
    const secret = join(root, "secret.md");
    try {
      await mkdir(join(vault, "projects"), { recursive: true });
      await writeFile(join(vault, "projects", "plan.md"), "# Plan\nShip agent cleanly.");
      await writeFile(secret, "TOP SECRET");
      await symlink(secret, join(vault, "escape.md"));

      expect(await readVaultNote(vault, "projects/plan.md")).toContain("Ship agent cleanly");
      await expect(readVaultNote(vault, "../secret.md")).rejects.toThrow(/escapes/);
      await expect(readVaultNote(vault, "/etc/passwd")).rejects.toThrow(/Invalid/);
      await expect(readVaultNote(vault, "escape.md")).rejects.toThrow(/escapes/);

      const found = await searchVaultNotes(vault, "Ship agent");
      expect(found.length).toBe(1);
      expect(found[0]?.path).toBe("projects/plan.md");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("reads synthetic chat.db strictly read-only with parameterized filters", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-chatdb-"));
    const dbPath = join(dir, "chat.db");
    try {
      const db = new Database(dbPath, { create: true });
      db.exec(`
        CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
        CREATE TABLE message (ROWID INTEGER PRIMARY KEY, handle_id INTEGER, is_from_me INTEGER, date INTEGER, text TEXT);
      `);
      db.prepare("INSERT INTO handle (ROWID, id) VALUES (1, '+15550101')").run();
      db.prepare("INSERT INTO handle (ROWID, id) VALUES (2, '+15550102')").run();
      const ns = (Date.UTC(2026, 4, 1, 12, 0, 0) - Date.UTC(2001, 0, 1)) * 1_000_000;
      db.prepare("INSERT INTO message VALUES (1, 1, 0, ?, 'Dinner at 7?')").run(ns);
      db.prepare("INSERT INTO message VALUES (2, 2, 1, ?, 'On my way')").run(ns + 1_000_000_000);
      db.close();

      const all = queryRecentIMessages(dbPath, { limit: 10 });
      expect(all.length).toBe(2);
      expect(all[0]?.text).toBe("On my way");

      const filtered = queryRecentIMessages(dbPath, { handle: "5550101", query: "dinner" });
      expect(filtered.length).toBe(1);
      expect(filtered[0]?.handle).toBe("+15550101");
      expect(filtered[0]?.date_iso).toBe("2026-05-01T12:00:00.000Z");

      // SQL injection attempt is safely parameterized and matches nothing.
      const injected = queryRecentIMessages(dbPath, { query: "' OR 1=1 --" });
      expect(injected).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports EventKit-backed single and batch calendar_create with deduplication and input validation", async () => {
    const calls: string[][] = [];
    const mockRunner: CommandRunner = {
      async exec(argv) {
        calls.push([...argv]);
        const payload = JSON.parse(argv[6] ?? "{}") as {
          events: Array<{ calendar?: string; title: string; startIso: string; endIso: string }>;
          deduplicate: boolean;
        };
        const first = payload.events[0];
        const second = payload.events[1];
        if (payload.events.length === 1 && first) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              backend: "eventkit",
              created_count: 1,
              skipped_count: 0,
              created: [
                {
                  calendar: first.calendar ?? "Personal",
                  title: first.title,
                  start: first.startIso,
                  end: first.endIso,
                },
              ],
              skipped: [],
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            backend: "eventkit",
            created_count: 1,
            skipped_count: 1,
            created: first
              ? [
                  {
                    calendar: first.calendar ?? "Personal",
                    title: first.title,
                    start: first.startIso,
                    end: first.endIso,
                  },
                ]
              : [],
            skipped: second
              ? [
                  {
                    calendar: second.calendar ?? "Personal",
                    title: second.title,
                    start: second.startIso,
                    end: second.endIso,
                    reason: "duplicate",
                  },
                ]
              : [],
          }),
          stderr: "",
        };
      },
    };

    const tools = createMacosTools({
      config: {
        app_name: "Personal Agent",
        calendar: true,
        reminders: false,
        contacts: false,
        notes: false,
        mail: false,
        imessage_read: false,
        imessage_send: false,
      },
      allowCalendars: ["Personal"],
      runner: mockRunner,
      platform: "darwin",
    });
    const createTool = tools.find((t) => t.name === "calendar_create");
    expect(createTool).toBeDefined();
    if (!createTool) return;
    expect(createTool.description).toContain("Allowlisted calendars");
    expect(createTool.description).toContain("Personal");

    // Single-event call returns backwards-compatible single-event shape and defaults deduplicate=true.
    const singleRes = await createTool.execute(
      {
        calendar: "Personal",
        title: "Dentist",
        start_iso: "2026-06-01T15:00:00Z",
        end_iso: "2026-06-01T16:00:00Z",
      } as never,
      {} as never,
      {} as never,
    );
    const singleFirst = singleRes.content?.[0];
    expect(JSON.parse(singleFirst?.type === "text" ? singleFirst.text : "{}")).toEqual({
      created: true,
      calendar: "Personal",
      title: "Dentist",
      start: "2026-06-01T15:00:00.000Z",
      end: "2026-06-01T16:00:00.000Z",
    });
    expect(calls[0]?.[4]).toContain("EKEventStore");
    expect(JSON.parse(calls[0]?.[6] ?? "{}")).toEqual({
      deduplicate: true,
      events: [
        {
          title: "Dentist",
          startIso: "2026-06-01T15:00:00.000Z",
          endIso: "2026-06-01T16:00:00.000Z",
          calendar: "Personal",
        },
      ],
    });

    // Batch call inherits top-level calendar, passes deduplicate=false when specified, and returns counts.
    const batchRes = await createTool.execute(
      {
        calendar: "Personal",
        deduplicate: false,
        events: [
          {
            title: "Standup",
            start_iso: "2026-06-02T15:00:00Z",
            end_iso: "2026-06-02T15:30:00Z",
          },
          {
            title: "Retro",
            start_iso: "2026-06-02T16:00:00Z",
            end_iso: "2026-06-02T17:00:00Z",
          },
        ],
      } as never,
      {} as never,
      {} as never,
    );
    expect(JSON.parse(calls[1]?.[6] ?? "{}")).toMatchObject({
      deduplicate: false,
      events: [
        { title: "Standup", calendar: "Personal" },
        { title: "Retro", calendar: "Personal" },
      ],
    });
    const batchFirst = batchRes.content?.[0];
    const batchOut = JSON.parse(batchFirst?.type === "text" ? batchFirst.text : "{}");
    expect(batchOut.created_count).toBe(1);
    expect(batchOut.skipped_count).toBe(1);

    // Rejects mixing single-event fields with events[] and rejects inverted timestamps.
    await expect(
      createTool.execute(
        {
          title: "Conflict",
          events: [
            {
              title: "A",
              start_iso: "2026-06-02T15:00:00Z",
              end_iso: "2026-06-02T15:30:00Z",
            },
          ],
        } as never,
        {} as never,
        {} as never,
      ),
    ).rejects.toThrow(/not both/);

    await expect(
      createTool.execute(
        {
          title: "Backwards",
          start_iso: "2026-06-02T16:00:00Z",
          end_iso: "2026-06-02T15:00:00Z",
        } as never,
        {} as never,
        {} as never,
      ),
    ).rejects.toThrow(/Invalid event start\/end/);
  });

  it("supports calendar_list, calendar_search, calendar_update, calendar_delete, and rich calendar_create fields with strict validation", async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = {
      async exec(argv) {
        calls.push([...argv]);
        const script = argv[4] ?? "";
        const payload = JSON.parse(argv[6] ?? "{}") as Record<string, unknown>;
        if (
          script.includes("defaultCalendarForNewEvents") &&
          !script.includes("saveEventSpanCommitError")
        ) {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                id: "cal-1",
                name: "Personal",
                account: "iCloud",
                type: "caldav",
                writable: true,
                is_default: true,
              },
            ]),
            stderr: "",
          };
        }
        if (script.includes("matchesQuery")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                id: "evt-42",
                calendar: "Personal",
                summary: "Dentist Checkup",
                start: "2026-07-01T15:00:00.000Z",
                end: "2026-07-01T16:00:00.000Z",
                location: "Downtown",
                all_day: false,
                alarms: [15],
              },
            ]),
            stderr: "",
          };
        }
        if (script.includes("removeEventSpanCommitError")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              deleted: true,
              backend: "eventkit",
              id: payload.id,
              calendar: payload.calendar ?? "Personal",
              title: "Dentist Checkup",
              start: "2026-07-01T15:00:00.000Z",
              end: "2026-07-01T16:00:00.000Z",
              span: payload.span ?? "this",
            }),
            stderr: "",
          };
        }
        if (script.includes("targetCalendar")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              updated: true,
              backend: "eventkit",
              id: payload.id,
              calendar: payload.targetCalendar ?? payload.calendar ?? "Personal",
              title: payload.title ?? "Dentist Checkup",
              start: payload.startIso ?? "2026-07-01T15:00:00.000Z",
              end: payload.endIso ?? "2026-07-01T16:00:00.000Z",
              all_day: false,
              span: payload.span ?? "this",
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            backend: "eventkit",
            created_count: 1,
            skipped_count: 0,
            created: [
              {
                id: "evt-new",
                calendar: "Personal",
                title: "Weekly Sync",
                start: "2026-07-01T15:00:00.000Z",
                end: "2026-07-01T15:30:00.000Z",
              },
            ],
            skipped: [],
          }),
          stderr: "",
        };
      },
    };

    const tools = createMacosTools({
      config: {
        app_name: "Personal Agent",
        calendar: true,
        reminders: false,
        contacts: false,
        notes: false,
        mail: false,
        imessage_read: false,
        imessage_send: false,
      },
      allowCalendars: ["Personal"],
      runner,
      platform: "darwin",
    });
    const getTool = (name: string) => {
      const found = tools.find((t) => t.name === name);
      if (!found) throw new Error(`Missing tool ${name}`);
      return found;
    };
    const parseJson = (res: { content?: ReadonlyArray<{ type: string; text?: string }> }) => {
      const first = res.content?.[0];
      return JSON.parse(first?.type === "text" && first.text ? first.text : "{}");
    };
    const listTool = getTool("calendar_list");
    const searchTool = getTool("calendar_search");
    const createTool = getTool("calendar_create");
    const updateTool = getTool("calendar_update");
    const deleteTool = getTool("calendar_delete");

    // calendar_list passes writableOnly cleanly.
    const listRes = await listTool.execute(
      { writable_only: true } as never,
      {} as never,
      {} as never,
    );
    expect(parseJson(listRes)).toEqual([
      {
        id: "cal-1",
        name: "Personal",
        account: "iCloud",
        type: "caldav",
        writable: true,
        is_default: true,
      },
    ]);
    expect(JSON.parse(calls[0]?.[6] ?? "{}")).toEqual({ writableOnly: true });

    // calendar_search validates date range <= 730 days and forwards query.
    const searchRes = await searchTool.execute(
      {
        query: "dentist",
        from_iso: "2026-01-01T00:00:00Z",
        to_iso: "2026-12-31T00:00:00Z",
        calendar: "Personal",
      } as never,
      {} as never,
      {} as never,
    );
    expect(parseJson(searchRes)[0].id).toBe("evt-42");
    await expect(
      searchTool.execute(
        {
          query: "dentist",
          from_iso: "2024-01-01T00:00:00Z",
          to_iso: "2027-01-01T00:00:00Z",
        } as never,
        {} as never,
        {} as never,
      ),
    ).rejects.toThrow(/730 days/);

    // calendar_create normalizes url, deduplicated/sorted alarms, and recurrence; rejects unsafe URLs & conflicting recurrence end.
    await createTool.execute(
      {
        calendar: "Personal",
        title: "Weekly Sync",
        start_iso: "2026-07-01T15:00:00Z",
        end_iso: "2026-07-01T15:30:00Z",
        url: "https://example.com/meet",
        alarms: [60, 15, 15],
        recurrence: { frequency: "weekly", interval: 2, count: 10 },
      } as never,
      {} as never,
      {} as never,
    );
    expect(JSON.parse(calls[2]?.[6] ?? "{}").events[0]).toMatchObject({
      url: "https://example.com/meet",
      alarms: [15, 60],
      recurrence: { frequency: "weekly", interval: 2, count: 10 },
    });

    await expect(
      createTool.execute(
        {
          title: "Bad URL",
          start_iso: "2026-07-01T15:00:00Z",
          end_iso: "2026-07-01T15:30:00Z",
          url: "javascript:alert(1)",
        } as never,
        {} as never,
        {} as never,
      ),
    ).rejects.toThrow(/http:\/\/ or https:\/\//);

    await expect(
      createTool.execute(
        {
          title: "Bad Recurrence",
          start_iso: "2026-07-01T15:00:00Z",
          end_iso: "2026-07-01T15:30:00Z",
          recurrence: { frequency: "daily", count: 5, until_iso: "2026-08-01T00:00:00Z" },
        } as never,
        {} as never,
        {} as never,
      ),
    ).rejects.toThrow(/both count and until_iso/);

    // calendar_update requires at least one mutable field, allows clearing url with "", and forwards span + occurrence_start_iso.
    await expect(
      updateTool.execute({ id: "evt-42", calendar: "Personal" } as never, {} as never, {} as never),
    ).rejects.toThrow(/at least one field/);

    const updateRes = await updateTool.execute(
      {
        id: "evt-42",
        calendar: "Personal",
        occurrence_start_iso: "2026-07-01T15:00:00Z",
        span: "future",
        title: "Dentist Follow-up",
        url: "",
        alarms: [30],
      } as never,
      {} as never,
      {} as never,
    );
    expect(parseJson(updateRes)).toMatchObject({
      updated: true,
      id: "evt-42",
      title: "Dentist Follow-up",
      span: "future",
    });
    expect(JSON.parse(calls[3]?.[6] ?? "{}")).toMatchObject({
      id: "evt-42",
      calendar: "Personal",
      occurrenceStartIso: "2026-07-01T15:00:00.000Z",
      span: "future",
      url: "",
      alarms: [30],
    });

    // calendar_delete forwards id, calendar, occurrenceStartIso, and span.
    const deleteRes = await deleteTool.execute(
      {
        id: "evt-42",
        calendar: "Personal",
        title: "Dentist Follow-up",
        occurrence_start_iso: "2026-07-01T15:00:00Z",
        span: "this",
      } as never,
      {} as never,
      {} as never,
    );
    expect(parseJson(deleteRes)).toMatchObject({
      deleted: true,
      id: "evt-42",
      calendar: "Personal",
      span: "this",
    });
  });

  it("registers zero Apple-native tools and never invokes osascript on non-Darwin platforms", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-non-darwin-vault-"));
    const vaultDir = join(dir, "vault");
    try {
      await mkdir(join(vaultDir, "projects"), { recursive: true });
      await mkdir(join(vaultDir, "secrets"), { recursive: true });
      await writeFile(join(vaultDir, "note.md"), "# Hello Linux\nContainer vault note.\n");
      await writeFile(join(vaultDir, "projects", "plan.md"), "# Linux Plan\nQuarterly roadmap.\n");
      await writeFile(join(vaultDir, "SOUL.local.md"), "# Linux Secret Persona\nPRIVATE_SOUL\n");
      await writeFile(join(vaultDir, ".env"), "API_KEY=TOP_SECRET\n");
      await writeFile(join(vaultDir, "agent.local.yaml"), "secret: true\n");
      await writeFile(join(vaultDir, "secrets", "key.pem"), "PRIVATE KEY\n");
      await writeFile(join(dir, "outside.md"), "# Outside Linux Secret\nOUTSIDE_SECRET\n");
      await symlink(join(dir, "outside.md"), join(vaultDir, "escape.md"));
      await symlink(join(vaultDir, "note.md"), join(vaultDir, "internal-link.md"));

      const calls: string[][] = [];
      const runner: CommandRunner = {
        async exec(argv) {
          calls.push([...argv]);
          return { exitCode: 1, stdout: "", stderr: "should never be invoked on Linux" };
        },
      };

      const tools = createMacosTools({
        config: {
          app_name: "Personal Agent",
          calendar: true,
          reminders: true,
          contacts: true,
          notes: true,
          mail: true,
          imessage_read: true,
          imessage_send: true,
        },
        platform: "linux",
        notesVaultDir: vaultDir,
        runner,
      });

      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual(["host_time", "notes_read_vault", "notes_search"]);

      // Searching notes on Linux queries only the Markdown vault, skips symlinks and sensitive files, and never calls osascript.
      const searchTool = tools.find((t) => t.name === "notes_search");
      const readTool = tools.find((t) => t.name === "notes_read_vault");
      expect(searchTool).toBeDefined();
      expect(readTool).toBeDefined();
      if (!searchTool || !readTool) throw new Error("vault tools missing");

      const searchRes = await searchTool.execute(
        { query: "Linux", source: "all" } as never,
        {} as never,
        {} as never,
      );
      const first = searchRes.content?.[0];
      expect(first?.type).toBe("text");
      const parsed = JSON.parse(first && first.type === "text" ? first.text : "{}") as {
        apple?: unknown[];
        vault?: Array<{ path: string }>;
      };
      expect(parsed.apple).toBeUndefined();
      expect(parsed.vault?.map((v) => v.path).sort()).toEqual(["note.md", "projects/plan.md"]);

      // Reading valid vault notes succeeds on Linux.
      const readRes = await readTool.execute(
        { path: "projects/plan.md" } as never,
        {} as never,
        {} as never,
      );
      const readText = readRes.content?.[0];
      expect(readText?.type).toBe("text");
      expect(readText && readText.type === "text" ? readText.text : "").toContain(
        "Quarterly roadmap.",
      );

      // Traversal, absolute paths, escaping & in-vault symlinks, and sensitive paths are rejected.
      for (const badPath of [
        "../outside.md",
        "/etc/passwd",
        "escape.md",
        "internal-link.md",
        ".env",
        "agent.local.yaml",
        "SOUL.local.md",
        "secrets/key.pem",
      ]) {
        await expect(
          readTool.execute({ path: badPath } as never, {} as never, {} as never),
        ).rejects.toThrow();
      }

      expect(calls).toHaveLength(0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("decodes attributedBody when message.text is NULL in chat.db", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-imsg-blob-"));
    const dbPath = join(dir, "chat.db");
    try {
      const db = new Database(dbPath, { create: true });
      db.exec(`
        CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
        CREATE TABLE message (
          ROWID INTEGER PRIMARY KEY,
          handle_id INTEGER,
          is_from_me INTEGER,
          date INTEGER,
          text TEXT,
          attributedBody BLOB
        );
      `);
      db.prepare("INSERT INTO handle (ROWID, id) VALUES (1, '+15550001111')").run();
      const text = "Modern macOS attributedBody message";
      const bytes = Buffer.from(text, "utf8");
      const blob = Buffer.concat([
        Buffer.from([0x04, 0x0b]),
        Buffer.from("streamtyped"),
        Buffer.from([0x81, 0xe8, 0x03]),
        Buffer.from("NSString"),
        Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b, bytes.length]),
        bytes,
        Buffer.from([0x86, 0x84]),
      ]);
      db.prepare(
        "INSERT INTO message (ROWID, handle_id, is_from_me, date, text, attributedBody) VALUES (1, 1, 0, 780000000000000000, NULL, ?)",
      ).run(blob);
      db.close();

      const msgs = queryRecentIMessages(dbPath, { query: "attributedBody" });
      expect(msgs).toHaveLength(1);
      expect(msgs[0]?.text).toBe(text);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("searches full attributedBody history past 400 rows, filters by chat/date, and attributes outgoing messages", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-imsg-search-"));
    const dbPath = join(dir, "chat.db");
    const makeBlob = (text: string): Buffer => {
      const bytes = Buffer.from(text, "utf8");
      return Buffer.concat([
        Buffer.from([0x04, 0x0b]),
        Buffer.from("streamtyped"),
        Buffer.from([0x00, 0x81, 0xe8, 0x03]),
        Buffer.from("NSAttributedString"),
        Buffer.from([0x00]),
        Buffer.from("NSString"),
        Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b, bytes.length]),
        bytes,
        Buffer.from([0x86, 0x84]),
      ]);
    };
    const appleEpochOffsetMs = Date.UTC(2001, 0, 1);
    const toAppleNs = (iso: string): number => (Date.parse(iso) - appleEpochOffsetMs) * 1_000_000;

    try {
      const db = new Database(dbPath, { create: true });
      db.exec(`
        CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
        CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, chat_identifier TEXT, display_name TEXT);
        CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
        CREATE TABLE message (
          ROWID INTEGER PRIMARY KEY,
          handle_id INTEGER,
          is_from_me INTEGER,
          date INTEGER,
          text TEXT,
          attributedBody BLOB
        );
      `);
      db.prepare("INSERT INTO handle (ROWID, id) VALUES (1, '+15550101')").run();
      db.prepare(
        "INSERT INTO chat (ROWID, chat_identifier, display_name) VALUES (1, '+15550101', ''), (2, 'chat12345', 'Weekend Trip')",
      ).run();

      // Old target message buried under 500 newer rows (with handle_id=0 outgoing reply in 1:1 chat)
      const oldDate = toAppleNs("2025-06-15T12:00:00Z");
      db.prepare(
        "INSERT INTO message (ROWID, handle_id, is_from_me, date, text, attributedBody) VALUES (1, 0, 1, ?, NULL, ?)",
      ).run(oldDate, makeBlob("Confirmation code is DELTA-9042"));
      db.prepare("INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, 1)").run();

      // Group chat message in 2025-09
      const groupDate = toAppleNs("2025-09-10T18:30:00Z");
      db.prepare(
        "INSERT INTO message (ROWID, handle_id, is_from_me, date, text, attributedBody) VALUES (2, 1, 0, ?, NULL, ?)",
      ).run(groupDate, makeBlob("Cabin address is 42 Pine Rd"));
      db.prepare("INSERT INTO chat_message_join (chat_id, message_id) VALUES (2, 2)").run();

      // Insert 500 newer noise rows in 2026
      db.exec("BEGIN");
      const insMsg = db.prepare(
        "INSERT INTO message (ROWID, handle_id, is_from_me, date, text, attributedBody) VALUES (?, 1, 0, ?, NULL, ?)",
      );
      const insJoin = db.prepare(
        "INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, ?)",
      );
      const baseNs = toAppleNs("2026-01-01T00:00:00Z");
      const noiseBlob = makeBlob("Daily check-in message");
      for (let i = 3; i <= 502; i++) {
        insMsg.run(i, baseNs + i * 60_000_000_000, noiseBlob);
        insJoin.run(i);
      }
      db.exec("COMMIT");
      db.close();

      // 1. Full-history search finds message #1 past 500 newer rows and resolves outgoing handle from chat
      const found = queryRecentIMessages(dbPath, { query: "delta-9042", handle: "5550101" });
      expect(found).toHaveLength(1);
      expect(found[0]?.id).toBe(1);
      expect(found[0]?.handle).toBe("+15550101");
      expect(found[0]?.is_from_me).toBe(true);
      expect(found[0]?.text).toBe("Confirmation code is DELTA-9042");

      // 2. Binary typedstream header strings must not produce false-positive matches
      const headerNoise = queryRecentIMessages(dbPath, { query: "NSAttributedString" });
      expect(headerNoise).toHaveLength(0);

      // 3. Group chat filter by display_name + date range bounds
      const groupMsgs = queryRecentIMessages(dbPath, {
        chat: "Weekend Trip",
        since: "2025-09-01T00:00:00Z",
        before: "2025-09-30T23:59:59Z",
      });
      expect(groupMsgs).toHaveLength(1);
      expect(groupMsgs[0]?.chat_name).toBe("Weekend Trip");
      expect(groupMsgs[0]?.text).toBe("Cabin address is 42 Pine Rd");

      // 4. Invalid date bounds fail closed
      expect(() => queryRecentIMessages(dbPath, { since: "not-a-date" })).toThrow(
        "Invalid ISO date",
      );
      expect(() =>
        queryRecentIMessages(dbPath, { since: "2026-02-01", before: "2026-01-01" }),
      ).toThrow("since must be on or before before");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves first-name contact lookup directly in imessage_recent across formatted phones and emails", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-imsg-contact-"));
    const dbPath = join(dir, "chat.db");
    try {
      const db = new Database(dbPath, { create: true });
      db.exec(`
        CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
        CREATE TABLE message (ROWID INTEGER PRIMARY KEY, handle_id INTEGER, is_from_me INTEGER, date INTEGER, text TEXT);
      `);
      db.prepare(
        "INSERT INTO handle (ROWID, id) VALUES (1, '+15552345678'), (2, 'alex.r@example.com'), (3, '+15559990000')",
      ).run();
      db.prepare(
        "INSERT INTO message (ROWID, handle_id, is_from_me, date, text) VALUES " +
          "(1, 1, 0, 780000000000000000, 'Flight lands at 6pm'), " +
          "(2, 2, 0, 780000060000000000, 'My flight is delayed'), " +
          "(3, 3, 0, 780000120000000000, 'Unrelated flight message')",
      ).run();
      db.close();

      const mockRunner: CommandRunner = {
        async exec(argv) {
          const payload = JSON.parse(argv[argv.length - 1] ?? "{}") as { query?: string };
          if (payload.query === "Alex") {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                { name: "Alex Smith", emails: [], phones: ["(555) 234-5678"] },
                { name: "Alex Rivera", emails: ["alex.r@example.com"], phones: [] },
              ]),
              stderr: "",
            };
          }
          return { exitCode: 0, stdout: "[]", stderr: "" };
        },
      };

      const tools = createMacosTools({
        config: {
          app_name: "Personal Agent",
          calendar: false,
          reminders: false,
          contacts: true,
          notes: false,
          mail: false,
          imessage_read: true,
          imessage_send: false,
        },
        platform: "darwin",
        chatDbPath: dbPath,
        runner: mockRunner,
      });
      const imsgTool = tools.find((t) => t.name === "imessage_recent");
      expect(imsgTool).toBeDefined();
      if (!imsgTool) return;

      const hitRes = await imsgTool.execute(
        { contact: "Alex", query: "flight" } as never,
        {} as never,
        {} as never,
      );
      const hitBlock = hitRes.content?.[0];
      const hitText = hitBlock?.type === "text" ? hitBlock.text : "[]";
      const hits = JSON.parse(hitText) as Array<{
        id: number;
        handle: string;
        contact_name?: string;
        text: string;
      }>;
      expect(hits).toHaveLength(2);
      expect(hits[0]).toMatchObject({
        id: 2,
        handle: "alex.r@example.com",
        contact_name: "Alex Rivera",
      });
      expect(hits[1]).toMatchObject({
        id: 1,
        handle: "+15552345678",
        contact_name: "Alex Smith",
      });

      const missRes = await imsgTool.execute(
        { contact: "Nobody", query: "flight" } as never,
        {} as never,
        {} as never,
      );
      const missBlock = missRes.content?.[0];
      const missText = missBlock?.type === "text" ? missBlock.text : "[]";
      expect(JSON.parse(missText)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves contact_name and unnamed group chat_name from AddressBook SQLite on general imessage_recent queries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-imsg-ab-"));
    const dbPath = join(dir, "chat.db");
    const abDir = join(dir, "AddressBook");
    const abSourceDir = join(abDir, "Sources", "SRC-1");
    try {
      await mkdir(abSourceDir, { recursive: true });

      const abDb = new Database(join(abSourceDir, "AddressBook-v22.abcddb"), { create: true });
      abDb.exec(`
        CREATE TABLE ZABCDRECORD (
          Z_PK INTEGER PRIMARY KEY,
          ZFIRSTNAME TEXT,
          ZLASTNAME TEXT,
          ZNICKNAME TEXT,
          ZORGANIZATION TEXT,
          ZDISPLAYFLAGS INTEGER
        );
        CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT);
        CREATE TABLE ZABCDEMAILADDRESS (
          Z_PK INTEGER PRIMARY KEY,
          ZOWNER INTEGER,
          ZADDRESS TEXT,
          ZADDRESSNORMALIZED TEXT
        );
      `);
      abDb
        .prepare(
          "INSERT INTO ZABCDRECORD (Z_PK, ZFIRSTNAME, ZLASTNAME, ZNICKNAME, ZORGANIZATION, ZDISPLAYFLAGS) VALUES " +
            "(1, 'Alex', 'Smith', NULL, NULL, 0), " +
            "(2, 'Sam', 'Lee', NULL, NULL, 0), " +
            "(3, 'Billing', NULL, NULL, 'Acme Clinic', 1)",
        )
        .run();
      abDb
        .prepare(
          "INSERT INTO ZABCDPHONENUMBER (Z_PK, ZOWNER, ZFULLNUMBER) VALUES (1, 1, '(555) 234-5678'), (2, 3, '+15559990001')",
        )
        .run();
      abDb
        .prepare(
          "INSERT INTO ZABCDEMAILADDRESS (Z_PK, ZOWNER, ZADDRESS, ZADDRESSNORMALIZED) VALUES (1, 2, 'Sam.Lee@example.com', 'sam.lee@example.com')",
        )
        .run();
      abDb.close();

      const db = new Database(dbPath, { create: true });
      db.exec(`
        CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT);
        CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, chat_identifier TEXT, display_name TEXT);
        CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER);
        CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
        CREATE TABLE message (ROWID INTEGER PRIMARY KEY, handle_id INTEGER, is_from_me INTEGER, date INTEGER, text TEXT);
      `);
      db.prepare(
        "INSERT INTO handle (ROWID, id) VALUES (1, '+15552345678'), (2, 'sam.lee@example.com'), (3, '+15559990001'), (4, '+15558887777')",
      ).run();
      db.prepare(
        "INSERT INTO chat (ROWID, chat_identifier, display_name) VALUES " +
          "(1, '+15552345678', NULL), " +
          "(2, 'chat987654321098765', ''), " +
          "(3, '+15559990001', NULL)",
      ).run();
      db.prepare(
        "INSERT INTO chat_handle_join (chat_id, handle_id) VALUES (1, 1), (2, 1), (2, 2), (2, 4), (3, 3)",
      ).run();
      db.prepare(
        "INSERT INTO message (ROWID, handle_id, is_from_me, date, text) VALUES " +
          "(1, 1, 0, 780000000000000000, 'Dinner at 7?'), " +
          "(2, 0, 1, 780000060000000000, 'On my way to dinner'), " +
          "(3, 3, 0, 780000120000000000, 'Appointment reminder')",
      ).run();
      db.prepare(
        "INSERT INTO chat_message_join (chat_id, message_id) VALUES (1, 1), (2, 2), (3, 3)",
      ).run();
      db.close();

      let jxaCalls = 0;
      const failIfJxaCalled: CommandRunner = {
        async exec() {
          jxaCalls++;
          return { exitCode: 1, stdout: "", stderr: "unexpected JXA call" };
        },
      };

      const tools = createMacosTools({
        config: {
          app_name: "Personal Agent",
          calendar: false,
          reminders: false,
          contacts: true,
          notes: false,
          mail: false,
          imessage_read: true,
          imessage_send: false,
        },
        platform: "darwin",
        chatDbPath: dbPath,
        addressBookDir: abDir,
        runner: failIfJxaCalled,
      });
      const imsgTool = tools.find((t) => t.name === "imessage_recent");
      expect(imsgTool).toBeDefined();
      if (!imsgTool) return;

      const res = await imsgTool.execute({ limit: 10 } as never, {} as never, {} as never);
      const block = res.content?.[0];
      const text = block?.type === "text" ? block.text : "[]";
      const msgs = JSON.parse(text) as Array<{
        id: number;
        handle: string;
        contact_name?: string;
        chat_name?: string;
      }>;

      expect(jxaCalls).toBe(0);
      expect(msgs).toHaveLength(3);
      expect(msgs[0]).toMatchObject({ id: 3, handle: "+15559990001", contact_name: "Acme Clinic" });
      expect(msgs[1]).toMatchObject({
        id: 2,
        handle: "chat987654321098765",
        chat_name: "Alex Smith, Sam Lee, +15558887777",
      });
      expect(msgs[1]?.contact_name).toBeUndefined();
      expect(msgs[2]).toMatchObject({ id: 1, handle: "+15552345678", contact_name: "Alex Smith" });
      expect(msgs[2]?.chat_name).toBeUndefined();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

interface FakeNote {
  id: string;
  name: string;
  html: string;
  text: string;
  folder: FakeFolder;
  modified?: string;
  locked?: boolean;
  shared?: boolean;
  attachments?: number;
}
interface FakeFolder {
  name: string;
  notes: FakeNote[];
}

/**
 * Runs the real Notes JXA scripts against an in-memory Notes object model so the
 * folder, password, shared, and attachment checks inside the scripts are exercised.
 */
function createFakeNotes(folders: FakeFolder[]) {
  let nextId = 100;
  let failing = false;
  const all = () => folders.flatMap((f) => f.notes);
  const modified = (n: FakeNote | undefined) => new Date(n?.modified ?? "2026-01-02T03:04:05Z");
  const wrapNote = (n: FakeNote | undefined) => ({
    exists: () => Boolean(n),
    id: () => n?.id,
    name: () => n?.name,
    container: () => (n ? { name: () => n.folder.name } : null),
    modificationDate: () => modified(n),
    passwordProtected: () => Boolean(n?.locked),
    shared: () => Boolean(n?.shared),
    attachments: () => new Array(n?.attachments ?? 0),
    plaintext: () => n?.text,
    get body() {
      return () => n?.html;
    },
    set body(html: unknown) {
      if (n) n.html = String(html);
    },
  });
  const collection = (folder: FakeFolder) => ({
    id: () => folder.notes.map((n) => n.id),
    name: () => folder.notes.map((n) => n.name),
    modificationDate: () => folder.notes.map(modified),
    passwordProtected: () => folder.notes.map((n) => Boolean(n.locked)),
    plaintext: () => folder.notes.map((n) => n.text),
    byId: (id: string) => wrapNote(folder.notes.find((n) => n.id === id)),
    push: (created: { props: { name: string; body: string } } & Record<string, unknown>) => {
      const note: FakeNote = {
        id: `note-${nextId++}`,
        name: created.props.name,
        html: created.props.body,
        text: created.props.body.replace(/<[^>]+>/g, " "),
        folder,
      };
      folder.notes.push(note);
      Object.assign(created, wrapNote(note));
    },
  });
  const app = {
    folders: () => folders.map((f) => ({ name: () => f.name, notes: collection(f) })),
    notes: { byId: (id: string) => wrapNote(all().find((n) => n.id === id)) },
    Note: (props: { name: string; body: string }) => ({ props }),
  };
  const calls: unknown[] = [];
  const runner: CommandRunner = {
    async exec(argv) {
      const payload = JSON.parse(argv[6] ?? "{}");
      calls.push(payload);
      if (failing) return { exitCode: 1, stdout: "", stderr: "Notes got an error: not allowed" };
      try {
        const run = new Function("Application", `${argv[4]}\nreturn run;`)(() => app) as (
          args: string[],
        ) => string;
        return { exitCode: 0, stdout: run([argv[6] ?? "{}"]), stderr: "" };
      } catch (err) {
        return { exitCode: 1, stdout: "", stderr: (err as Error).message };
      }
    },
  };
  return {
    runner,
    calls,
    setFailing: (value: boolean) => {
      failing = value;
    },
  };
}

describe("Apple Notes folder scoping", () => {
  const macosConfig = {
    app_name: "Personal Agent",
    calendar: false,
    reminders: false,
    contacts: false,
    notes: true,
    mail: false,
    imessage_read: false,
    imessage_send: false,
  };
  const text = (res: { content?: Array<{ type: string; text?: string }> }) =>
    JSON.parse(res.content?.[0]?.text ?? "null");

  it("registers no Apple Notes tools when both folder lists are empty", () => {
    const tools = createMacosTools({ config: macosConfig, platform: "darwin", domains: ["notes"] });
    expect(tools.map((t) => t.name)).toEqual([]);
  });

  it("scopes search, read, and write to configured folders inside host code and the JXA scripts", async () => {
    const agent: FakeFolder = { name: "Agent", notes: [] };
    const priv: FakeFolder = { name: "Private", notes: [] };
    const inboxA: FakeFolder = { name: "Inbox", notes: [] };
    const inboxB: FakeFolder = { name: "Inbox", notes: [] };
    agent.notes.push(
      {
        id: "n1",
        name: "Plan",
        html: "<div><h1>Plan</h1></div>",
        text: `Plan ${"x".repeat(20_000)}`,
        folder: agent,
      },
      { id: "n2", name: "Locked plan", html: "", text: "Plan secret", folder: agent, locked: true },
      {
        id: "n4",
        name: "Plan photo",
        html: "<div>img</div>",
        text: "Plan photo",
        folder: agent,
        attachments: 1,
      },
      {
        id: "n5",
        name: "Plan shared",
        html: "<div>s</div>",
        text: "Plan shared",
        folder: agent,
        shared: true,
      },
    );
    priv.notes.push({
      id: "n3",
      name: "Plan private",
      html: "",
      text: "Plan private",
      folder: priv,
    });
    const { runner, calls } = createFakeNotes([agent, priv, inboxA, inboxB]);
    const tools = createMacosTools({
      config: macosConfig,
      platform: "darwin",
      domains: ["notes"],
      runner,
      notesReadFolders: [" agent "],
      notesWriteFolders: ["Agent", "Inbox"],
      notesDefaultFolder: "Agent",
    });
    expect(tools.map((t) => t.name)).toEqual(["notes_search", "notes_read", "notes_write"]);
    const tool = (name: string) => {
      const found = tools.find((t) => t.name === name);
      if (!found) throw new Error(`missing ${name}`);
      return (args: Record<string, unknown>) =>
        found.execute(args as never, {} as never, {} as never);
    };
    const search = tool("notes_search");
    const read = tool("notes_read");
    const write = tool("notes_write");

    // Search: only readable folders, password-protected notes skipped, unlisted folder rejected before JXA.
    const found = text(await search({ query: "plan", source: "apple" }));
    expect(calls[0]).toEqual({ folders: [" agent "] });
    expect(found.apple.map((n: { id: string }) => n.id).sort()).toEqual(["n1", "n4", "n5"]);
    expect(found.apple.find((n: { id: string }) => n.id === "n1")).toMatchObject({
      folder: "Agent",
      title: "Plan",
      modified: "2026-01-02T03:04:05.000Z",
    });
    const callsBefore = calls.length;
    await expect(search({ query: "plan", folder: "Private" })).rejects.toThrow(/not readable/);
    expect(calls.length).toBe(callsBefore);

    // Read: bounded full text by id; notes outside read_folders and locked notes fail.
    const note = text(await read({ id: "n1" }));
    expect(note).toMatchObject({ id: "n1", folder: "Agent", title: "Plan", truncated: true });
    expect(note.text).toHaveLength(16_000);
    await expect(read({ id: "n3" })).rejects.toThrow(/not found in readable folders/);
    await expect(read({ id: "n2" })).rejects.toThrow(/password-protected/);

    // Write: unlisted folder rejected before JXA.
    const writeCallsBefore = calls.length;
    await expect(
      write({ mode: "create", folder: "Private", title: "X", text: "y" }),
    ).rejects.toThrow(/not writable/);
    await expect(
      write({ mode: "replace", folder: "Private", id: "n3", text: "y" }),
    ).rejects.toThrow(/not writable/);
    expect(calls.length).toBe(writeCallsBefore);

    // create defaults to default_folder and returns the new id; ambiguous folder names fail.
    const created = text(await write({ mode: "create", title: "Log <1>", text: "a & b" }));
    expect(created).toMatchObject({ folder: "Agent", title: "Log <1>", created: true });
    expect(agent.notes.at(-1)?.html).toBe("<div><h1>Log &lt;1&gt;</h1></div><div>a &amp; b</div>");
    await expect(write({ mode: "create", folder: "inbox", title: "X", text: "y" })).rejects.toThrow(
      /Ambiguous Notes folder/,
    );

    // append / replace by id, with container re-checked inside the script.
    await write({ mode: "append", id: "n1", text: "<b>next</b>\nline" });
    expect(agent.notes[0]?.html).toBe(
      "<div><h1>Plan</h1></div><br>&lt;b&gt;next&lt;/b&gt;<br>line",
    );
    const replaced = text(
      await write({ mode: "replace", folder: "Agent", id: "n1", text: "fresh" }),
    );
    expect(replaced).toEqual({ id: "n1", folder: "Agent", title: "Plan", updated: true });
    expect(agent.notes[0]?.html).toBe("<div><h1>Plan</h1></div><div>fresh</div>");
    await expect(write({ mode: "append", folder: "Inbox", id: "n1", text: "y" })).rejects.toThrow(
      /Note not found in folder/,
    );

    // Refuse password-protected, attachment-bearing, and shared notes.
    await expect(write({ mode: "append", id: "n2", text: "y" })).rejects.toThrow(
      /password-protected/,
    );
    await expect(write({ mode: "replace", id: "n4", text: "y" })).rejects.toThrow(/attachments/);
    await expect(write({ mode: "append", id: "n5", text: "y" })).rejects.toThrow(/shared note/);
    expect(agent.notes.find((n) => n.id === "n4")?.html).toBe("<div>img</div>");
  });

  it("serves search from the FTS5 index, re-fetching only changed notes and purging removed ones", async () => {
    const agent: FakeFolder = { name: "Agent", notes: [] };
    const other: FakeFolder = { name: "Other", notes: [] };
    agent.notes.push(
      { id: "a1", name: "Groceries", html: "", text: "apples and pears", folder: agent },
      { id: "a2", name: "Trip", html: "", text: "pack the tent", folder: agent },
    );
    other.notes.push({ id: "o1", name: "Recipe", html: "", text: "apples crumble", folder: other });
    const fake = createFakeNotes([agent, other]);
    let now = 1_000_000;
    const index = new NotesIndex(":memory:", () => now);
    const toolsFor = (readFolders: string[]) => {
      const tools = createMacosTools({
        config: macosConfig,
        platform: "darwin",
        domains: ["notes"],
        runner: fake.runner,
        notesReadFolders: readFolders,
        notesWriteFolders: ["Agent"],
        notesIndex: index,
      });
      return (name: string, args: Record<string, unknown>) => {
        const found = tools.find((t) => t.name === name);
        if (!found) throw new Error(`missing ${name}`);
        return found.execute(args as never, {} as never, {} as never).then(text);
      };
    };
    const fetchedIds = (from: number) =>
      fake.calls.slice(from).flatMap((c) => (c as { ids?: string[] }).ids ?? []);
    const ids = (res: { apple: Array<{ id: string }> }) => res.apple.map((n) => n.id).sort();
    let call = toolsFor(["Agent", "Other"]);

    // Cold: one metadata listing plus one plaintext fetch for every note; bm25-ranked hits with snippets.
    const cold = await call("notes_search", { query: "apples" });
    expect(fake.calls).toHaveLength(2);
    expect(fetchedIds(0).sort()).toEqual(["a1", "a2", "o1"]);
    expect(ids(cold)).toEqual(["a1", "o1"]);
    expect(cold.apple[0]).toEqual({
      id: expect.any(String),
      folder: expect.any(String),
      title: expect.any(String),
      modified: "2026-01-02T03:04:05.000Z",
      snippet: expect.stringContaining("apples"),
    });
    expect(ids(await call("notes_search", { query: "apples", folder: "other" }))).toEqual(["o1"]);

    // Warm: no Apple Events at all.
    expect(ids(await call("notes_search", { query: "tent" }))).toEqual(["a2"]);
    expect(fake.calls).toHaveLength(2);

    // Quote/operator input is escaped through the shared FTS helper instead of breaking MATCH.
    expect(ids(await call("notes_search", { query: '"apples* AND (pears^' }))).toEqual(["a1"]);
    expect(ids(await call("notes_search", { query: 'NEAR("' }))).toEqual([]);

    // After the sync window: only the modified note is re-fetched; deleted notes are purged.
    now += 61_000;
    const before = fake.calls.length;
    const a2 = agent.notes[1] as FakeNote;
    a2.text = "pack the stove";
    a2.modified = "2026-02-01T00:00:00Z";
    agent.notes.shift();
    expect(ids(await call("notes_search", { query: "stove" }))).toEqual(["a2"]);
    expect(fetchedIds(before)).toEqual(["a2"]);
    expect(ids(await call("notes_search", { query: "pears" }))).toEqual([]);
    expect(ids(await call("notes_search", { query: "tent" }))).toEqual([]);

    // notes_write upserts the written note without a resync.
    const created = await call("notes_write", {
      mode: "create",
      folder: "Agent",
      title: "Packing",
      text: "lantern",
    });
    expect(created).toEqual({
      id: expect.any(String),
      folder: "Agent",
      title: "Packing",
      created: true,
    });
    const afterWrite = fake.calls.length;
    expect(ids(await call("notes_search", { query: "lantern" }))).toEqual([created.id]);
    expect(fake.calls.length).toBe(afterWrite);

    // Removing a folder from read_folders purges its rows on the next sync, even inside the window.
    call = toolsFor(["Agent"]);
    expect(ids(await call("notes_search", { query: "" }))).toEqual(["a2", created.id].sort());
    expect(fake.calls.length).toBe(afterWrite + 1);
    // Re-adding the folder re-fetches its note, proving the rows were deleted rather than hidden.
    const readd = fake.calls.length;
    await toolsFor(["Agent", "Other"])("notes_search", { query: "" });
    expect(fetchedIds(readd)).toEqual(["o1"]);
    call = toolsFor(["Agent"]);
    await call("notes_search", { query: "" });

    // A failed refresh is reported: stale results with the last sync time, or an error before any sync.
    now += 61_000;
    fake.setFailing(true);
    const stale = await call("notes_search", { query: "stove" });
    expect(stale).toMatchObject({
      stale: true,
      last_sync: new Date(now - 61_000).toISOString(),
      sync_error: expect.stringContaining("not allowed"),
    });
    expect(ids(stale)).toEqual(["a2"]);
    const neverSynced = createMacosTools({
      config: macosConfig,
      platform: "darwin",
      domains: ["notes"],
      runner: fake.runner,
      notesReadFolders: ["Agent"],
    }).find((t) => t.name === "notes_search");
    await expect(
      neverSynced?.execute({ query: "stove" } as never, {} as never, {} as never),
    ).rejects.toThrow(/not allowed/);
  });
});
