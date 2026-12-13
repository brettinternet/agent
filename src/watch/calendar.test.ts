import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunner } from "../macos/runner.ts";
import {
  createCalendarAgendaTool,
  expandDateRange,
  findUnifiedCalendarFreeSlots,
  parseCalendarDate,
  queryUnifiedCalendarAgenda,
} from "./calendar.ts";

describe("unified calendar_agenda across Apple Calendar and Watch Outlook sources", () => {
  it("validates dates and expands bounded multi-day ranges", () => {
    expect(expandDateRange("2026-12-14", 3)).toEqual(["2026-12-14", "2026-12-15", "2026-12-16"]);
    expect(() => parseCalendarDate("2026-02-31")).toThrow(/Invalid/);
    expect(() => parseCalendarDate("tomorrow")).toThrow(/Invalid/);
    expect(() => expandDateRange("2026-12-14", 0)).toThrow(/between 1 and 7/);
    expect(() => expandDateRange("2026-12-14", 8)).toThrow(/between 1 and 7/);
  });

  it("merges Apple Calendar and Watch Outlook sources chronologically with per-source fault isolation", async () => {
    const calls: { argv: string[]; cwd?: string }[] = [];
    const mockRunner: CommandRunner = {
      async exec(argv, opts) {
        calls.push({ argv: [...argv], cwd: opts?.cwd });
        if (argv[0] === "/usr/bin/osascript") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                calendar: "Personal",
                summary: "Dentist",
                start: "2026-12-14T18:00:00.000Z",
                end: "2026-12-14T19:00:00.000Z",
                location: "Downtown",
                all_day: false,
              },
              {
                calendar: "Holidays",
                summary: "PTO",
                start: "2026-12-14T07:00:00.000Z",
                end: "2026-12-15T07:00:00.000Z",
                location: "",
                all_day: true,
              },
            ]),
            stderr: "",
          };
        }
        if (argv[0] === "ssh" && argv[6] === "work-a") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                title: "Standup",
                start: "2026-12-14T16:00:00.000Z",
                end: "2026-12-14T16:30:00.000Z",
                calendar: "me@work.example",
                response: "Yes",
                url: "https://outlook.office365.com/owa/?itemid=1",
                joinUrl: "https://zoom.us/j/123",
                source: "acme",
              },
            ]),
            stderr: "",
          };
        }
        if (argv[0] === "ssh" && argv[6] === "work-b") {
          return {
            exitCode: 255,
            stdout: "",
            stderr: "ssh: connect to host work-b: Operation timed out",
          };
        }
        if (argv[0] === "./scripts/agenda") {
          // Exit 78 (Noon noop) with empty JSON array is a valid zero-meeting result.
          return { exitCode: 78, stdout: "[]", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    };

    const localWatch = await mkdtemp(join(tmpdir(), "agent-watch-cal-"));
    try {
      await mkdir(join(localWatch, "scripts"), { recursive: true });
      await writeFile(join(localWatch, "scripts", "agenda"), "#!/bin/sh\n");
      await writeFile(
        join(localWatch, "triage.local.yaml"),
        "sources:\n  slack:\n    localws: {}\n",
      );

      const result = await queryUnifiedCalendarAgenda(
        {
          macosCalendarEnabled: true,
          localWatchPath: localWatch,
          pullSources: [
            { host: "work-a", ssh: "work-a", path: "~/dev/watch" },
            { host: "work-b", ssh: "work-b", path: "~/dev/watch" },
          ],
          runner: mockRunner,
        },
        { date: "2026-12-14" },
      );

      expect(result.from_date).toBe("2026-12-14");
      expect(result.to_date).toBe("2026-12-14");
      expect(result.sources_queried).toEqual(["apple", "local", "work-a", "work-b"]);
      expect(result.sources).toEqual([
        { source: "apple", kind: "macos_calendar", ok: true, count: 2 },
        { source: "local", kind: "watch_outlook", ok: true, count: 0 },
        { source: "work-a", kind: "watch_outlook", ok: true, count: 1 },
        {
          source: "work-b",
          kind: "watch_outlook",
          ok: false,
          count: 0,
          error:
            "ssh work-b agenda failed (exit 255): ssh: connect to host work-b: Operation timed out",
        },
      ]);

      // All-day first, then chronological by start time across Apple + Outlook.
      expect(result.events.map((e) => `${e.source}:${e.title}`)).toEqual([
        "apple:PTO",
        "work-a:Standup",
        "apple:Dentist",
      ]);
      expect(result.events[1]).toMatchObject({
        source: "work-a",
        source_kind: "watch_outlook",
        workspace: "acme",
        calendar: "me@work.example",
        response: "Yes",
        join_url: "https://zoom.us/j/123",
      });

      // Local watch call passed direct argv with cwd, never a shell.
      const localCall = calls.find((c) => c.argv[0] === "./scripts/agenda");
      expect(localCall?.cwd).toBe(localWatch);
      expect(localCall?.argv).toEqual([
        "./scripts/agenda",
        "--dry-run",
        "--json",
        "--date",
        "2026-12-14",
      ]);
    } finally {
      await rm(localWatch, { recursive: true, force: true });
    }
  });

  it("supports selective source/workspace queries and blocks unknown sources or unsafe inputs", async () => {
    const sshCalls: string[][] = [];
    const mockRunner: CommandRunner = {
      async exec(argv) {
        sshCalls.push([...argv]);
        return { exitCode: 0, stdout: "[]", stderr: "" };
      },
    };

    const opts = {
      macosCalendarEnabled: true,
      localWatchPath: null,
      pullSources: [{ host: "work-a", ssh: "work-a", path: "~/dev/watch" }],
      runner: mockRunner,
    };

    const selected = await queryUnifiedCalendarAgenda(opts, {
      date: "2026-12-14",
      days: 2,
      sources: ["work-a:acme"],
    });
    expect(selected.sources_queried).toEqual(["work-a:acme"]);
    expect(sshCalls.length).toBe(2);
    expect(sshCalls[0]?.[7]).toContain("--date 2026-12-14 --source acme");
    expect(sshCalls[1]?.[7]).toContain("--date 2026-12-15 --source acme");

    // Reject unknown host, workspace shell injection, and unsafe remote paths/targets.
    await expect(
      queryUnifiedCalendarAgenda(opts, { date: "2026-12-14", sources: ["evil"] }),
    ).rejects.toThrow(/Unknown calendar source/);
    await expect(
      queryUnifiedCalendarAgenda(opts, { date: "2026-12-14", sources: ["work-a:acme;id"] }),
    ).rejects.toThrow(/Invalid Slack workspace/);
    await expect(
      queryUnifiedCalendarAgenda(opts, { date: "2026-12-14", sources: ["apple:work"] }),
    ).rejects.toThrow(/Apple Calendar/);

    const unsafePathRes = await queryUnifiedCalendarAgenda(
      {
        macosCalendarEnabled: false,
        pullSources: [{ host: "bad", ssh: "bad", path: "~/dev/../etc" }],
        runner: mockRunner,
      },
      { date: "2026-12-14", sources: ["bad"] },
    );
    expect(unsafePathRes.sources[0]?.ok).toBe(false);
    expect(unsafePathRes.sources[0]?.error).toContain("Unsafe remote watch path");

    // Tool registration omits tool when zero calendar sources are configured.
    expect(createCalendarAgendaTool({ macosCalendarEnabled: false, pullSources: [] })).toHaveLength(
      0,
    );
    const tools = createCalendarAgendaTool(opts);
    expect(tools.map((t) => t.name)).toEqual(["calendar_agenda", "calendar_free_slots"]);
    expect(tools[0]?.description).toContain("apple, work-a");
  });

  it("computes merged calendar_free_slots across Apple and Outlook with buffers while ignoring declined/free and all-day events", async () => {
    const localIso = (hour: number, minute = 0) =>
      new Date(2026, 11, 14, hour, minute, 0, 0).toISOString();

    const mockRunner: CommandRunner = {
      async exec(argv) {
        if (argv[0] === "/usr/bin/osascript") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                id: "evt-busy",
                calendar: "Personal",
                summary: "Dentist",
                start: localIso(10, 0),
                end: localIso(11, 0),
                location: "",
                all_day: false,
                availability: "busy",
              },
              {
                id: "evt-free",
                calendar: "Personal",
                summary: "Reminder block (free)",
                start: localIso(12, 0),
                end: localIso(13, 0),
                location: "",
                all_day: false,
                availability: "free",
              },
              {
                id: "evt-allday",
                calendar: "Holidays",
                summary: "Company Holiday Note",
                start: localIso(0, 0),
                end: new Date(2026, 11, 15, 0, 0, 0, 0).toISOString(),
                location: "",
                all_day: true,
              },
            ]),
            stderr: "",
          };
        }
        if (argv[0] === "ssh" && argv[6] === "work-a") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                title: "Standup",
                start: localIso(10, 45),
                end: localIso(11, 30),
                calendar: "me@work.example",
                response: "Yes",
              },
              {
                title: "Optional Declined",
                start: localIso(14, 0),
                end: localIso(15, 0),
                calendar: "me@work.example",
                response: "Declined",
              },
            ]),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "[]", stderr: "" };
      },
    };

    const opts = {
      macosCalendarEnabled: true,
      pullSources: [{ host: "work-a", ssh: "work-a", path: "~/dev/watch" }],
      runner: mockRunner,
    };

    // Busy merged: [10:00..11:30], with 15m buffer -> [09:45..11:45].
    // Working window 09:00..17:00 leaves [09:00..09:45] (45m) and [11:45..17:00] (315m).
    const res = await findUnifiedCalendarFreeSlots(opts, {
      date: "2026-12-14",
      durationMinutes: 45,
      workStart: "09:00",
      workEnd: "17:00",
      bufferMinutes: 15,
    });
    expect(res.total_slots).toBe(2);
    expect(res.slots).toEqual([
      {
        date: "2026-12-14",
        start: localIso(9, 0),
        end: localIso(9, 45),
        duration_minutes: 45,
      },
      {
        date: "2026-12-14",
        start: localIso(11, 45),
        end: localIso(17, 0),
        duration_minutes: 315,
      },
    ]);
    expect(res.all_day_events).toEqual([
      {
        date: "2026-12-14",
        title: "Company Holiday Note",
        source: "apple",
        calendar: "Holidays",
      },
    ]);

    // Rejects invalid work hours.
    await expect(
      findUnifiedCalendarFreeSlots(opts, {
        date: "2026-12-14",
        workStart: "17:00",
        workEnd: "09:00",
      }),
    ).rejects.toThrow(/work_end must be later/);
  });
});
