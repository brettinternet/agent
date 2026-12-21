import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
});
