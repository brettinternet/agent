import { describe, expect, it } from "bun:test";
import {
  computeNextRun,
  computeNextRunAfterExecution,
  formatScheduleSpec,
  parseCronExpression,
  parseScheduleInput,
  validateScheduleSpec,
} from "./cron.ts";

describe("cron and interval schedule engine", () => {
  it("parses standard 5-field cron expressions including names, steps, and Sunday as 0 or 7", () => {
    const parsed = parseCronExpression("0 8 * * mon-fri");
    expect([...parsed.minutes]).toEqual([0]);
    expect([...parsed.hours]).toEqual([8]);
    expect([...parsed.daysOfWeek].sort()).toEqual([1, 2, 3, 4, 5]);

    const weekend = parseCronExpression("30 9 1 jan,jul 5-7");
    expect([...weekend.months].sort((a, b) => a - b)).toEqual([1, 7]);
    expect([...weekend.daysOfWeek].sort()).toEqual([0, 5, 6]);
    expect(weekend.domRestricted).toBe(true);
    expect(weekend.dowRestricted).toBe(true);
  });

  it("evaluates weekday, DOM+DOW OR semantics, and leap-day cron schedules accurately", () => {
    // 2026-05-01 is Friday. Next weekday at 08:00 UTC after Fri 08:00 is Mon 2026-05-04 08:00 UTC.
    const nextWeekday = computeNextRun(
      { kind: "cron", expr: "0 8 * * 1-5", timezone: "UTC" },
      Date.parse("2026-05-01T08:00:00Z"),
    );
    expect(new Date(nextWeekday).toISOString()).toBe("2026-05-04T08:00:00.000Z");

    // DOM=15 OR DOW=Mon: from 2026-05-01 (Fri), Mon May 4 comes before May 15.
    const domOrDow = computeNextRun(
      { kind: "cron", expr: "0 9 15 * 1", timezone: "UTC" },
      Date.parse("2026-05-01T09:00:00Z"),
    );
    expect(new Date(domOrDow).toISOString()).toBe("2026-05-04T09:00:00.000Z");

    // Leap day Feb 29 jumps from 2026 to 2028.
    const leap = computeNextRun(
      { kind: "cron", expr: "0 12 29 2 *", timezone: "UTC" },
      Date.parse("2026-01-01T00:00:00Z"),
    );
    expect(new Date(leap).toISOString()).toBe("2028-02-29T12:00:00.000Z");
  });

  it("handles DST spring-forward cleanly in IANA timezones", () => {
    // America/Los_Angeles springs forward on 2026-03-08 (02:00 PST -> 03:00 PDT).
    const tz = "America/Los_Angeles";

    // 08:00 daily: Sat Mar 7 is 08:00 PST (16:00Z); Sun Mar 8 is 08:00 PDT (15:00Z).
    const sat = computeNextRun(
      { kind: "cron", expr: "0 8 * * *", timezone: tz },
      Date.parse("2026-03-07T00:00:00Z"),
    );
    expect(new Date(sat).toISOString()).toBe("2026-03-07T16:00:00.000Z");
    const sun = computeNextRun({ kind: "cron", expr: "0 8 * * *", timezone: tz }, sat);
    expect(new Date(sun).toISOString()).toBe("2026-03-08T15:00:00.000Z");

    // 02:30 does not exist on 2026-03-08; skips cleanly to Mon 2026-03-09 02:30 PDT (09:30Z).
    const nonexistent = computeNextRun(
      { kind: "cron", expr: "30 2 * * *", timezone: tz },
      Date.parse("2026-03-08T09:00:00Z"), // 01:00 PST
    );
    expect(new Date(nonexistent).toISOString()).toBe("2026-03-09T09:30:00.000Z");
  });

  it("handles DST fall-back without double-firing daily wall-clock jobs while keeping sub-hourly cadence", () => {
    // America/Los_Angeles falls back on 2026-11-01 (02:00 PDT -> 01:00 PST).
    const tz = "America/Los_Angeles";

    // 01:30 daily fires at 01:30 PDT (08:30Z), then skips 01:30 PST (09:30Z) to Nov 2 01:30 PST (09:30Z).
    const spec = { kind: "cron" as const, expr: "30 1 * * *", timezone: tz };
    const first = computeNextRun(spec, Date.parse("2026-11-01T07:00:00Z")); // 00:00 PDT
    expect(new Date(first).toISOString()).toBe("2026-11-01T08:30:00.000Z");
    const afterFirst = computeNextRunAfterExecution(spec, first, first + 5_000);
    expect(new Date(afterFirst).toISOString()).toBe("2026-11-02T09:30:00.000Z");

    // Every 30 minutes still hits 01:30 PDT (08:30Z) -> 01:00 PST (09:00Z) -> 01:30 PST (09:30Z).
    const halfHourly = { kind: "cron" as const, expr: "*/30 * * * *", timezone: tz };
    const t1 = computeNextRun(halfHourly, Date.parse("2026-11-01T08:00:00Z"));
    expect(new Date(t1).toISOString()).toBe("2026-11-01T08:30:00.000Z");
    const t2 = computeNextRunAfterExecution(halfHourly, t1, t1);
    expect(new Date(t2).toISOString()).toBe("2026-11-01T09:00:00.000Z");
    const t3 = computeNextRunAfterExecution(halfHourly, t2, t2);
    expect(new Date(t3).toISOString()).toBe("2026-11-01T09:30:00.000Z");

    // 08:00 daily stays 08:00 PST (16:00Z) on Nov 1.
    const morning = computeNextRun(
      { kind: "cron", expr: "0 8 * * *", timezone: tz },
      Date.parse("2026-11-01T08:00:00Z"),
    );
    expect(new Date(morning).toISOString()).toBe("2026-11-01T16:00:00.000Z");
  });

  it("enforces minimum interval floor and rejects invalid cron expressions, timezones, and ambiguous inputs", () => {
    expect(() =>
      validateScheduleSpec({ kind: "cron", expr: "* * * * *", timezone: "UTC" }),
    ).toThrow(/minimum interval/);
    expect(() =>
      validateScheduleSpec({ kind: "cron", expr: "*/5 * * * *", timezone: "UTC" }),
    ).toThrow(/minimum interval/);
    expect(() => validateScheduleSpec({ kind: "interval", everyMinutes: 5 })).toThrow(
      /between 15 and/,
    );
    expect(() =>
      validateScheduleSpec({ kind: "cron", expr: "0 8 * * *", timezone: "Mars/Olympus" }),
    ).toThrow(/Invalid IANA timezone/);
    expect(() => parseCronExpression("0 8 * *")).toThrow(/5 fields/);
    expect(() => parseScheduleInput({ cron: "0 8 * * *", every_minutes: 60 })).toThrow(/not both/);
    expect(() => parseScheduleInput({})).toThrow(/Specify either/);

    const okCron = validateScheduleSpec({ kind: "cron", expr: "*/15 * * * *", timezone: "UTC" });
    expect(okCron).toEqual({ kind: "cron", expr: "*/15 * * * *", timezone: "UTC" });
    expect(formatScheduleSpec({ kind: "interval", everyMinutes: 120 })).toBe("every 2h");
    expect(formatScheduleSpec({ kind: "interval", everyMinutes: 1440 })).toBe("every 1 day");
  });

  it("coalesces multiple missed interval slots into a single future next-run slot", () => {
    const spec = { kind: "interval" as const, everyMinutes: 60 };
    const scheduledFor = Date.parse("2026-05-01T08:00:00Z");
    // Host wakes 3h 20m late (missed 08:00, 09:00, 10:00, 11:00). Next run should be 12:00, not 09:00.
    const now = Date.parse("2026-05-01T11:20:00Z");
    const next = computeNextRunAfterExecution(spec, scheduledFor, now);
    expect(new Date(next).toISOString()).toBe("2026-05-01T12:00:00.000Z");
  });
});
