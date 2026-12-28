import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunner } from "../macos/runner.ts";
import { McpServerConfigSchema } from "../mcp/config.ts";
import { PolicyGate } from "../policy/gate.ts";
import { buildPolicyLabelOverrides } from "../policy/labels.ts";
import {
  computeCalendarResultLabelDetails,
  createCalendarAgendaTool,
  expandDateRange,
  findUnifiedCalendarFreeSlots,
  parseCalendarDate,
  queryUnifiedCalendarAgenda,
  resolveBridgedAppleCalendarSource,
  resolveBridgedWatchCalendarSources,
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

  it("merges bridged macOS MCP calendar_events with Watch Outlook on Linux for calendar_agenda and calendar_free_slots", async () => {
    const localIso = (hour: number, minute = 0) =>
      new Date(2026, 11, 14, hour, minute, 0, 0).toISOString();

    const bridgeCalls: Array<{
      from_iso: string;
      to_iso: string;
      calendar?: string;
      limit: number;
    }> = [];
    const runnerCalls: string[][] = [];

    const mockRunner: CommandRunner = {
      async exec(argv) {
        runnerCalls.push([...argv]);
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
                source: "acme",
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
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      },
    };

    const opts = {
      macosCalendarEnabled: false,
      bridgedAppleCalendar: {
        serverName: "mac_host",
        async queryEvents(args: {
          from_iso: string;
          to_iso: string;
          calendar?: string;
          limit: number;
        }) {
          bridgeCalls.push(args);
          return JSON.stringify([
            {
              id: "evt-bridged-busy",
              calendar: "Personal",
              summary: "Dentist",
              start: localIso(10, 0),
              end: localIso(11, 0),
              location: "Downtown",
              all_day: false,
              availability: "busy",
            },
            {
              id: "evt-bridged-free",
              calendar: "Personal",
              summary: "Reminder block",
              start: localIso(12, 0),
              end: localIso(13, 0),
              location: "",
              all_day: false,
              availability: "free",
            },
            {
              id: "evt-bridged-allday",
              calendar: "Holidays",
              summary: "PTO",
              start: localIso(0, 0),
              end: new Date(2026, 11, 15, 0, 0, 0, 0).toISOString(),
              location: "",
              all_day: true,
            },
          ]);
        },
      },
      pullSources: [{ host: "work-a", ssh: "work-a", path: "~/dev/watch" }],
      runner: mockRunner,
    };

    // Registers both tools on Linux with bridged Apple Calendar even when pullSources is empty.
    expect(
      createCalendarAgendaTool({
        macosCalendarEnabled: false,
        bridgedAppleCalendar: opts.bridgedAppleCalendar,
        pullSources: [],
      }).map((t) => t.name),
    ).toEqual(["calendar_agenda", "calendar_free_slots"]);

    const tools = createCalendarAgendaTool(opts);
    expect(tools[0]?.description).toContain("apple, work-a");

    // Unified agenda merges bridged Apple events with Watch Outlook without invoking osascript.
    const agenda = await queryUnifiedCalendarAgenda(opts, {
      date: "2026-12-14",
      calendar: "Personal",
    });
    expect(runnerCalls.some((argv) => argv[0] === "/usr/bin/osascript")).toBe(false);
    expect(bridgeCalls).toHaveLength(1);
    expect(bridgeCalls[0]?.calendar).toBe("Personal");
    expect(bridgeCalls[0]?.limit).toBe(50);
    expect(agenda.sources).toEqual([
      { source: "apple", kind: "macos_calendar", ok: true, count: 3 },
      { source: "work-a", kind: "watch_outlook", ok: true, count: 0 },
    ]);
    expect(agenda.events.map((e) => `${e.source}:${e.title}`)).toEqual([
      "apple:PTO",
      "apple:Dentist",
      "apple:Reminder block",
    ]);

    // Unified free slots merges bridged Apple + Watch Outlook busy intervals with buffer padding.
    const slots = await findUnifiedCalendarFreeSlots(opts, {
      date: "2026-12-14",
      durationMinutes: 45,
      workStart: "09:00",
      workEnd: "17:00",
      bufferMinutes: 15,
    });
    expect(slots.sources_queried).toEqual(["apple", "work-a"]);
    expect(slots.total_slots).toBe(2);
    expect(slots.slots).toEqual([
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
    expect(slots.all_day_events).toEqual([
      {
        date: "2026-12-14",
        title: "PTO",
        source: "apple",
        calendar: "Holidays",
      },
    ]);

    // Bridge failures are isolated per source so remote Watch Outlook still succeeds.
    const faultIsolated = await queryUnifiedCalendarAgenda(
      {
        macosCalendarEnabled: false,
        bridgedAppleCalendar: {
          serverName: "mac_host",
          async queryEvents() {
            throw new Error("SSH bridge timed out");
          },
        },
        pullSources: [{ host: "work-a", ssh: "work-a", path: "~/dev/watch" }],
        runner: mockRunner,
      },
      { date: "2026-12-14" },
    );
    expect(faultIsolated.sources).toEqual([
      {
        source: "apple",
        kind: "macos_calendar",
        ok: false,
        count: 0,
        error: "SSH bridge timed out",
      },
      { source: "work-a", kind: "watch_outlook", ok: true, count: 2 },
    ]);
    expect(faultIsolated.events.map((e) => e.title)).toEqual(["Standup", "Optional Declined"]);
  });

  it("resolveBridgedAppleCalendarSource selects only explicitly configured macos_bridge servers with read-allowed calendar_events", async () => {
    const called: Array<{ server: string; tool: string; args: Record<string, unknown> }> = [];
    const mockBridge = {
      hasTool: (server: string, tool: string) =>
        tool === "calendar_events" && (server === "other_mcp" || server === "mac_host"),
      callTool: async (server: string, tool: string, args: Record<string, unknown> = {}) => {
        called.push({ server, tool, args });
        return "[]";
      },
    };

    const nonBridgeOnly = {
      other_mcp: McpServerConfigSchema.parse({
        enabled: true,
        command: ["echo"],
        allow_tools: ["calendar_events"],
      }),
    };
    expect(resolveBridgedAppleCalendarSource(nonBridgeOnly, [], new Map(), mockBridge)).toBeNull();

    const approvedCalendarEvents = {
      mac_host: McpServerConfigSchema.parse({
        enabled: true,
        host: "mac-host",
        macos_bridge: true,
        command: ["echo"],
        allow_tools: ["calendar_events"],
        approve_tools: ["calendar_events"],
      }),
    };
    expect(
      resolveBridgedAppleCalendarSource(approvedCalendarEvents, [], new Map(), mockBridge),
    ).toBeNull();

    const validBridge = {
      other_mcp: nonBridgeOnly.other_mcp,
      mac_host: McpServerConfigSchema.parse({
        enabled: true,
        host: "mac-host",
        macos_bridge: true,
        command: ["echo"],
        allow_tools: ["calendar_events", "calendar_create"],
      }),
    };
    // Respects policy.deny on the normalized MCP tool name.
    expect(
      resolveBridgedAppleCalendarSource(
        validBridge,
        ["mcp_mac_host_calendar_events"],
        new Map(),
        mockBridge,
      ),
    ).toBeNull();

    const resolved = resolveBridgedAppleCalendarSource(validBridge, [], new Map(), mockBridge);
    expect(resolved?.serverName).toBe("mac_host");
    await resolved?.queryEvents({
      from_iso: "2026-12-14T00:00:00.000Z",
      to_iso: "2026-12-14T23:59:59.999Z",
      limit: 50,
    });
    expect(called).toEqual([
      {
        server: "mac_host",
        tool: "calendar_events",
        args: {
          from_iso: "2026-12-14T00:00:00.000Z",
          to_iso: "2026-12-14T23:59:59.999Z",
          limit: 50,
        },
      },
    ]);
  });

  it("isolates restricted-host calendar details by default in calendar_agenda and calendar_free_slots and exposes full details only on explicit opt-in", async () => {
    const localIso = (hour: number, minute = 0) =>
      new Date(2026, 11, 14, hour, minute, 0, 0).toISOString();

    const mockRunner: CommandRunner = {
      async exec(argv) {
        if (argv[0] === "/usr/bin/osascript") {
          return {
            exitCode: 0,
            stdout: JSON.stringify([
              {
                id: "evt-personal",
                calendar: "Personal",
                summary: "Dentist",
                start: localIso(10, 0),
                end: localIso(11, 0),
                location: "Downtown",
                all_day: false,
                availability: "busy",
              },
              {
                id: "evt-personal-allday",
                calendar: "Holidays",
                summary: "Family Day",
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
                title: "Confidential Patient Review",
                start: localIso(13, 0),
                end: localIso(14, 0),
                calendar: "clinician@work.example",
                response: "Yes",
                url: "https://outlook.office365.com/owa/?itemid=secret-1",
                joinUrl: "https://teams.microsoft.com/l/meetup-join/secret",
                source: "work-ws",
              },
              {
                title: "Restricted All-Day On-Call",
                calendar: "clinician@work.example",
                source: "work-ws",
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
      restrictedHosts: new Set(["work-a"]),
      runner: mockRunner,
    };

    const [agendaTool, freeSlotsTool] = createCalendarAgendaTool(opts);
    if (!agendaTool || !freeSlotsTool) throw new Error("Expected calendar tools");

    const readText = (res: { content?: ReadonlyArray<{ type: string; text?: string }> }) =>
      res.content?.[0]?.type === "text" ? (res.content[0].text ?? "") : "";

    // 1. Default calendar_agenda: scrubs restricted events and stays confidentiality: private.
    const defaultAgendaExec = await agendaTool.execute(
      { date: "2026-12-14" } as never,
      undefined as never,
      undefined as never,
    );
    const defaultAgendaText = readText(defaultAgendaExec);
    expect(defaultAgendaText).not.toContain("Confidential Patient Review");
    expect(defaultAgendaText).not.toContain("Restricted All-Day On-Call");
    expect(defaultAgendaText).not.toContain("clinician@work.example");
    expect(defaultAgendaText).not.toContain("teams.microsoft.com");
    expect(defaultAgendaText).not.toContain("outlook.office365.com");
    expect(defaultAgendaText).not.toContain("work-ws");
    const defaultAgenda = JSON.parse(defaultAgendaText) as {
      events: Array<{
        source: string;
        title: string;
        start: string | null;
        end: string | null;
        location?: string;
        calendar?: string;
        url?: string;
        join_url?: string;
      }>;
    };
    expect(
      defaultAgenda.events.find((e) => e.source === "apple" && e.title === "Dentist"),
    ).toBeDefined();
    const scrubbedWork = defaultAgenda.events.filter((e) => e.source === "work-a");
    expect(scrubbedWork).toHaveLength(2);
    for (const ev of scrubbedWork) {
      expect(ev.title).toBe("Busy (restricted)");
      expect(ev.calendar).toBeUndefined();
      expect(ev.location).toBeUndefined();
      expect(ev.url).toBeUndefined();
      expect(ev.join_url).toBeUndefined();
    }
    expect(defaultAgendaExec.details).toMatchObject({
      contentLabel: { integrity: "untrusted", confidentiality: "private" },
    });
    expect(
      (defaultAgendaExec.details as { confidentialitySource?: string }).confidentialitySource,
    ).toBeUndefined();

    // 2. Default calendar_free_slots: factors in restricted busy intervals, omits restricted all-day titles, stays private.
    const defaultSlotsExec = await freeSlotsTool.execute(
      { date: "2026-12-14", work_start: "09:00", work_end: "17:00", duration_minutes: 30 } as never,
      undefined as never,
      undefined as never,
    );
    const defaultSlotsText = readText(defaultSlotsExec);
    expect(defaultSlotsText).not.toContain("Confidential Patient Review");
    expect(defaultSlotsText).not.toContain("Restricted All-Day On-Call");
    const defaultSlots = JSON.parse(defaultSlotsText) as {
      slots: Array<{ date: string; start: string; end: string; duration_minutes: number }>;
      all_day_events: Array<{ date: string; title: string; source: string; calendar?: string }>;
    };
    // Busy: 10:00-11:00 (apple) and 13:00-14:00 (work-a) -> slots 09:00-10:00, 11:00-13:00, 14:00-17:00
    expect(defaultSlots.slots).toEqual([
      { date: "2026-12-14", start: localIso(9, 0), end: localIso(10, 0), duration_minutes: 60 },
      { date: "2026-12-14", start: localIso(11, 0), end: localIso(13, 0), duration_minutes: 120 },
      { date: "2026-12-14", start: localIso(14, 0), end: localIso(17, 0), duration_minutes: 180 },
    ]);
    expect(defaultSlots.all_day_events).toEqual([
      { date: "2026-12-14", title: "Family Day", source: "apple", calendar: "Holidays" },
    ]);
    expect(defaultSlotsExec.details).toMatchObject({
      contentLabel: { integrity: "untrusted", confidentiality: "private" },
    });

    // 3. Explicit include_restricted: true returns full details and elevates to confidentiality: restricted.
    const optedInExec = await agendaTool.execute(
      { date: "2026-12-14", include_restricted: true } as never,
      undefined as never,
      undefined as never,
    );
    const optedInText = readText(optedInExec);
    expect(optedInText).toContain("Confidential Patient Review");
    expect(optedInText).toContain("teams.microsoft.com");
    expect(optedInExec.details).toMatchObject({
      contentLabel: { integrity: "untrusted", confidentiality: "restricted" },
      confidentialitySource: "watch:work-a",
    });

    // 4. Explicit restricted source ("watch:work-a") returns full details and elevates to confidentiality: restricted.
    const explicitSourceExec = await agendaTool.execute(
      { date: "2026-12-14", sources: ["watch:work-a"] } as never,
      undefined as never,
      undefined as never,
    );
    const explicitSourceText = readText(explicitSourceExec);
    expect(explicitSourceText).toContain("Confidential Patient Review");
    expect(explicitSourceExec.details).toMatchObject({
      contentLabel: { integrity: "untrusted", confidentiality: "restricted" },
      confidentialitySource: "watch:work-a",
    });

    // 5. Explicit include_restricted: true on calendar_free_slots includes restricted all-day titles and elevates confidentiality.
    const optedInSlotsExec = await freeSlotsTool.execute(
      {
        date: "2026-12-14",
        work_start: "09:00",
        work_end: "17:00",
        include_restricted: true,
      } as never,
      undefined as never,
      undefined as never,
    );
    const optedInSlotsText = readText(optedInSlotsExec);
    expect(optedInSlotsText).toContain("Restricted All-Day On-Call");
    expect(optedInSlotsExec.details).toMatchObject({
      contentLabel: { integrity: "untrusted", confidentiality: "restricted" },
      confidentialitySource: "watch:work-a",
    });
  });

  it("BL-99: computes per-source calendar integrity and confidentiality overrides and joins cleanly across axes", async () => {
    const bridged = {
      serverName: "mac_host",
      host: "mac-host",
      trustProfile: "standard" as const,
      queryEvents: async () =>
        JSON.stringify({
          events: [
            {
              title: "Dentist",
              calendar: "Personal",
              start_iso: "2026-12-14T10:00:00Z",
              end_iso: "2026-12-14T10:30:00Z",
            },
          ],
        }),
    };
    const pullSources = [{ host: "work-a", ssh: "work-a", path: "~/dev/watch" }];
    const restrictedHosts = new Set(["work-a"]);

    // 1. Default fail-closed: restricted host calendar is untrusted + restricted.
    const defaultDetails = computeCalendarResultLabelDetails(
      {
        macosCalendarEnabled: false,
        bridgedAppleCalendar: bridged,
        pullSources,
        restrictedHosts,
      },
      ["apple", "work-a:acme"],
    );
    expect(defaultDetails.contentLabel).toEqual({
      integrity: "untrusted",
      confidentiality: "restricted",
    });
    expect(defaultDetails.untrustedSources).toEqual([
      "mcp:mac-host:calendar_events",
      "watch:work-a",
    ]);
    expect(defaultDetails.restrictedSources).toEqual(["watch:work-a"]);

    // 2. Restricted host marks calendar capability as private while bridged personal calendar is trusted.
    const privateCalOverrides = buildPolicyLabelOverrides({
      hosts: {
        "work-a": {
          trust_profile: "restricted",
          capabilities: { calendar: { confidentiality: "private" } },
        },
      },
      labels: {
        sources: {
          "mcp:mac-host:calendar_events": {
            integrity: "trusted",
            confidentiality: "private",
          },
        },
      },
    });
    const mixedDetails = computeCalendarResultLabelDetails(
      {
        macosCalendarEnabled: false,
        bridgedAppleCalendar: bridged,
        pullSources,
        restrictedHosts,
        labelOverrides: privateCalOverrides,
      },
      ["apple", "work-a:acme"],
    );
    expect(mixedDetails.contentLabel).toEqual({
      integrity: "untrusted",
      confidentiality: "private",
    });
    expect(mixedDetails.untrustedSources).toEqual(["watch:work-a"]);
    expect(mixedDetails.restrictedSources).toBeUndefined();

    // When a restricted host marks calendar as private, BL-98 does not scrub titles to Busy (restricted).
    const unmaskedAgenda = await queryUnifiedCalendarAgenda(
      {
        macosCalendarEnabled: false,
        bridgedAppleCalendar: bridged,
        pullSources,
        restrictedHosts,
        labelOverrides: privateCalOverrides,
        runner: {
          exec: async () => ({
            stdout: JSON.stringify([{ title: "Team Sync", start: "2026-12-14T14:00:00Z" }]),
            stderr: "",
            exitCode: 0,
          }),
        },
      },
      { date: "2026-12-14" },
    );
    expect(unmaskedAgenda.events.map((e) => e.title)).toContain("Team Sync");
    expect(unmaskedAgenda.events.map((e) => e.title)).not.toContain("Busy (restricted)");

    // 3. Trusted + restricted calendar propagates trusted+restricted through PolicyGate afterTool
    //    without being clobbered by calendar_agenda's static untrusted default.
    const trustedRestrictedOverrides = buildPolicyLabelOverrides({
      hosts: {
        "work-a": {
          trust_profile: "restricted",
          capabilities: { calendar: { integrity: "trusted" } },
        },
      },
      labels: {
        sources: {
          "mcp:mac-host:calendar_events": { integrity: "trusted", confidentiality: "private" },
        },
      },
    });
    const [agendaTool] = createCalendarAgendaTool({
      macosCalendarEnabled: false,
      bridgedAppleCalendar: bridged,
      pullSources,
      restrictedHosts,
      labelOverrides: trustedRestrictedOverrides,
      runner: {
        exec: async () => ({
          stdout: JSON.stringify([{ title: "Clinic huddle", start: "2026-12-14T14:00:00Z" }]),
          stderr: "",
          exitCode: 0,
        }),
      },
    });
    if (!agendaTool) throw new Error("Expected calendar_agenda tool");

    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(db, {
        deny: [],
        approve: ["imessage_send"],
        labels: {
          mode: "enforce",
          sources: {
            "mcp:mac-host:calendar_events": { integrity: "trusted", confidentiality: "private" },
          },
        },
        hosts: {
          "work-a": {
            trust_profile: "restricted",
            capabilities: { calendar: { integrity: "trusted" } },
          },
        },
      });
      const hookHandlers = gate.createHook().handlers as unknown as {
        afterTool: (
          call: {
            type: "toolCall";
            id: string;
            name: string;
            arguments: Record<string, unknown>;
          },
          result: unknown,
          runtime: { conversationId: number },
        ) => Promise<unknown>;
      };
      const result = await agendaTool.execute(
        { date: "2026-12-14", include_restricted: true } as never,
        undefined as never,
        undefined as never,
      );
      await hookHandlers.afterTool(
        {
          type: "toolCall",
          id: "tc_cal_bl99",
          name: "calendar_agenda",
          arguments: { date: "2026-12-14" },
        },
        result,
        { conversationId: 909 },
      );
      const convLabels = gate.getConversationLabels(909);
      expect(convLabels).toEqual({
        integrity: "trusted",
        confidentiality: "restricted",
        untrustedSources: [],
        restrictedSources: ["watch:work-a"],
      });
    } finally {
      db.close();
    }
  });

  it("resolveBridgedWatchCalendarSources discovers only enabled non-macos_bridge MCP servers with read-allowed calendar_agenda", () => {
    const servers = {
      mac_host: McpServerConfigSchema.parse({
        enabled: true,
        host: "mac-host",
        macos_bridge: true,
        command: ["ssh", "mac-bridge"],
        allow_tools: ["calendar_events", "calendar_agenda"],
      }),
      work_a: McpServerConfigSchema.parse({
        enabled: true,
        host: "work-a",
        command: ["ssh", "work-a-mcp"],
        allow_tools: ["calendar_agenda"],
      }),
      work_b: McpServerConfigSchema.parse({
        enabled: true,
        host: "work-b",
        trust_profile: "restricted",
        command: ["ssh", "work-b-mcp"],
        allow_tools: ["calendar_agenda"],
      }),
      denied: McpServerConfigSchema.parse({
        enabled: true,
        host: "work-denied",
        command: ["ssh", "work-denied-mcp"],
        allow_tools: ["calendar_agenda"],
      }),
      approval: McpServerConfigSchema.parse({
        enabled: true,
        host: "work-approval",
        command: ["ssh", "work-approval-mcp"],
        allow_tools: ["calendar_agenda"],
        approve_tools: ["calendar_agenda"],
      }),
      missing: McpServerConfigSchema.parse({
        enabled: true,
        host: "work-missing",
        command: ["ssh", "work-missing-mcp"],
        allow_tools: ["calendar_agenda"],
      }),
      disabled: McpServerConfigSchema.parse({
        enabled: false,
        host: "work-off",
        command: ["ssh", "work-off-mcp"],
        allow_tools: ["calendar_agenda"],
      }),
    };
    const mockBridge = {
      hasTool: (serverName: string, toolName: string) =>
        toolName === "calendar_agenda" && serverName !== "missing",
      callTool: async () => "[]",
    };

    const resolved = resolveBridgedWatchCalendarSources(
      servers,
      ["mcp_denied_calendar_agenda"],
      new Map([["work-b", "restricted"]]),
      mockBridge,
    );
    expect(
      resolved.map((s) => ({
        serverName: s.serverName,
        host: s.host,
        trustProfile: s.trustProfile,
      })),
    ).toEqual([
      { serverName: "work_a", host: "work-a", trustProfile: undefined },
      { serverName: "work_b", host: "work-b", trustProfile: "restricted" },
    ]);
  });

  it("federates bridged Watch MCP calendar_agenda sources alongside bridged Apple Calendar with restricted-host isolation", async () => {
    const mcpCalls: Array<{ server: string; args: Record<string, unknown> }> = [];
    const bridgedWatchCalendars = [
      {
        serverName: "work_a",
        host: "work-a",
        trustProfile: "standard" as const,
        queryAgenda: async (args: { date: string; source?: string }) => {
          mcpCalls.push({ server: "work_a", args });
          return `[host=work-a server=work_a]\n${JSON.stringify({
            date: args.date,
            sources: ["acme"],
            count: 1,
            meetings: [
              {
                title: "Engineering Sync",
                start: `${args.date}T15:00:00Z`,
                end: `${args.date}T15:30:00Z`,
                calendar: "Work",
                source: "acme",
                joinUrl: "https://meet.example.com/eng",
              },
            ],
          })}`;
        },
      },
      {
        serverName: "work_b",
        host: "work-b",
        trustProfile: "restricted" as const,
        queryAgenda: async (args: { date: string; source?: string }) => {
          mcpCalls.push({ server: "work_b", args });
          return `[host=work-b server=work_b]\n${JSON.stringify({
            date: args.date,
            sources: ["beta"],
            count: 1,
            meetings: [
              {
                title: "Confidential Review",
                start: `${args.date}T17:00:00Z`,
                end: `${args.date}T17:30:00Z`,
                calendar: "Work-B",
                source: "beta",
              },
            ],
          })}`;
        },
      },
    ];

    const opts = {
      macosCalendarEnabled: false,
      bridgedAppleCalendar: {
        serverName: "mac_host",
        host: "mac-host",
        trustProfile: "standard" as const,
        queryEvents: async () =>
          JSON.stringify([
            {
              id: "apple-1",
              calendar: "Personal",
              summary: "Dentist",
              start: "2026-12-14T16:00:00Z",
              end: "2026-12-14T16:30:00Z",
              all_day: false,
            },
          ]),
      },
      bridgedWatchCalendars,
      pullSources: [],
      restrictedHosts: new Set(["work-b"]),
    };

    const [agendaTool] = createCalendarAgendaTool(opts);
    if (!agendaTool) throw new Error("Expected calendar_agenda tool");

    // 1. Default query queries apple + work-a + work-b, scrubbing restricted work-b and keeping private confidentiality.
    const defaultRes = await agendaTool.execute(
      { date: "2026-12-14" } as never,
      undefined as never,
      undefined as never,
    );
    const defaultBody = JSON.parse(
      (defaultRes.content?.[0] as { type: "text"; text: string } | undefined)?.text ?? "{}",
    );
    expect(defaultBody.sources_queried).toEqual(["apple", "work-a", "work-b"]);
    expect(
      defaultBody.events.map((e: { source: string; title: string }) => [e.source, e.title]),
    ).toEqual([
      ["work-a", "Engineering Sync"],
      ["apple", "Dentist"],
      ["work-b", "Busy (restricted)"],
    ]);
    expect(
      (defaultRes.details as { contentLabel: { confidentiality: string } }).contentLabel
        .confidentiality,
    ).toBe("private");

    // 2. Explicit sources with workspace filter and restricted host exposes full details and taints restricted.
    mcpCalls.length = 0;
    const explicitRes = await agendaTool.execute(
      { date: "2026-12-14", days: 2, sources: ["work-a:acme", "watch:work-b"] } as never,
      undefined as never,
      undefined as never,
    );
    const explicitBody = JSON.parse(
      (explicitRes.content?.[0] as { type: "text"; text: string } | undefined)?.text ?? "{}",
    );
    expect(explicitBody.sources_queried).toEqual(["work-a:acme", "work-b"]);
    expect(
      explicitBody.events.some((e: { title: string }) => e.title === "Confidential Review"),
    ).toBe(true);
    expect(mcpCalls.filter((c) => c.server === "work_a")).toEqual([
      { server: "work_a", args: { date: "2026-12-14", source: "acme" } },
      { server: "work_a", args: { date: "2026-12-15", source: "acme" } },
    ]);
    expect(mcpCalls.filter((c) => c.server === "work_b")).toEqual([
      { server: "work_b", args: { date: "2026-12-14" } },
      { server: "work_b", args: { date: "2026-12-15" } },
    ]);
    expect(
      explicitRes.details as {
        contentLabel: { confidentiality: string };
        restrictedSources?: string[];
      },
    ).toMatchObject({
      contentLabel: { confidentiality: "restricted" },
      restrictedSources: ["mcp:work-b:calendar_agenda"],
    });
  });
});
