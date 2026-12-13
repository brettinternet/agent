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
        notes_vault_dir: "",
      },
      allowReminderLists: ["Inbox", "Agent"],
      runner: mockRunner,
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
        notes_vault_dir: "",
      },
      allowCalendars: ["Personal"],
      runner: mockRunner,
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
});
