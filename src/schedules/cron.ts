import { defaultHostTimezone, isValidTimezone } from "../config-primitives.ts";

export { defaultHostTimezone, isValidTimezone };

export type ScheduleSpec =
  | {
      kind: "cron";
      expr: string;
      timezone: string;
    }
  | {
      kind: "interval";
      everyMinutes: number;
    };

export const DEFAULT_MIN_INTERVAL_MINUTES = 15;
export const MAX_INTERVAL_MINUTES = 43_200; // 30 days

const MINUTE_MS = 60_000;
const MAX_SEARCH_YEARS = 8;
const MAX_CRON_ITERATIONS = 50_000;

const MONTH_NAMES: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const WEEKDAY_NAMES: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const WEEKDAY_SHORT_TO_NUM: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

export interface ParsedCron {
  readonly expr: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domRestricted: boolean;
  readonly dowRestricted: boolean;
}

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
      hourCycle: "h23",
    });
    if (formatterCache.size >= 64) {
      const oldest = formatterCache.keys().next().value;
      if (oldest !== undefined) formatterCache.delete(oldest);
    }
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

function getZonedParts(epochMs: number, timeZone: string): ZonedParts {
  const parts = getFormatter(timeZone).formatToParts(new Date(epochMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let weekday = 0;
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "hour":
        hour = Number(part.value);
        if (hour === 24) hour = 0;
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "weekday":
        weekday = WEEKDAY_SHORT_TO_NUM[part.value] ?? 0;
        break;
    }
  }
  return { year, month, day, hour, minute, weekday };
}

function zonedWallClockAsUtcMs(epochMs: number, timeZone: string): number {
  const p = getZonedParts(epochMs, timeZone);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
}

/**
 * Converts a target local wall-clock time in `timeZone` to the earliest UTC epoch ms >= `minMs`
 * matching that wall clock (or the next valid instant after a spring-forward gap).
 */
function localWallTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
  minMs: number,
): number {
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  const offset1 = zonedWallClockAsUtcMs(utcGuess, timeZone) - utcGuess;
  const candidate1 = utcGuess - offset1;
  const offset2 = zonedWallClockAsUtcMs(candidate1, timeZone) - candidate1;
  let best = utcGuess - offset2;

  // During DST fall-back, prefer the earlier matching occurrence if it is >= minMs.
  for (const shiftMs of [3_600_000, 1_800_000]) {
    const earlier = best - shiftMs;
    if (earlier < minMs) continue;
    const p = getZonedParts(earlier, timeZone);
    if (
      p.year === year &&
      p.month === month &&
      p.day === day &&
      p.hour === hour &&
      p.minute === minute
    ) {
      best = earlier;
    }
  }
  return best;
}

function parseAtom(
  raw: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  allowSevenAsZero = false,
): number {
  const token = raw.trim().toLowerCase();
  if (!token) throw new Error("Empty cron value");
  if (names && token in names) {
    return names[token] as number;
  }
  if (!/^\d+$/.test(token)) {
    throw new Error(`Invalid cron token: "${raw}"`);
  }
  let n = Number(token);
  if (allowSevenAsZero && n === 7) n = 0;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`Cron value out of range (${min}-${max}): "${raw}"`);
  }
  return n;
}

function parseField(
  field: string,
  min: number,
  max: number,
  names?: Record<string, number>,
  allowSevenAsZero = false,
): { values: Set<number>; restricted: boolean } {
  const trimmed = field.trim();
  if (!trimmed) throw new Error("Empty cron field");
  const restricted = trimmed !== "*";
  const values = new Set<number>();

  for (const part of trimmed.split(",")) {
    const piece = part.trim();
    if (!piece) throw new Error(`Invalid cron list in "${field}"`);
    const slashParts = piece.split("/");
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron step syntax: "${piece}"`);
    }
    const rangeStr = slashParts[0] ?? "";
    let step = 1;
    if (slashParts.length === 2) {
      const stepStr = slashParts[1] ?? "";
      if (!/^\d+$/.test(stepStr)) {
        throw new Error(`Invalid cron step: "${stepStr}"`);
      }
      step = Number(stepStr);
      if (!Number.isSafeInteger(step) || step < 1 || step > max - min + 1) {
        throw new Error(`Cron step out of range: "${stepStr}"`);
      }
    }

    if (rangeStr === "*") {
      for (let v = min; v <= max; v += step) values.add(v);
      continue;
    }

    const dashParts = rangeStr.split("-");
    if (dashParts.length > 2) {
      throw new Error(`Invalid cron range: "${rangeStr}"`);
    }
    if (dashParts.length === 1) {
      const start = parseAtom(rangeStr, min, max, names, allowSevenAsZero);
      if (slashParts.length === 2) {
        for (let v = start; v <= max; v += step) values.add(v);
      } else {
        values.add(start);
      }
      continue;
    }

    const startRaw = dashParts[0] ?? "";
    const endRaw = dashParts[1] ?? "";
    const start = parseAtom(startRaw, min, max, names, allowSevenAsZero);
    const endToken = endRaw.trim().toLowerCase();
    // Preserve 7 as Sunday end-of-week in ranges like "5-7" (Fri-Sun).
    const endIsSeven = allowSevenAsZero && endToken === "7";
    const end = endIsSeven ? 7 : parseAtom(endRaw, min, max, names, allowSevenAsZero);
    if (start > end) {
      throw new Error(`Cron range start > end: "${rangeStr}"`);
    }
    for (let v = start; v <= end; v += step) {
      values.add(allowSevenAsZero && v === 7 ? 0 : v);
    }
  }

  if (values.size === 0) {
    throw new Error(`Cron field matched no values: "${field}"`);
  }
  return { values, restricted };
}

export function parseCronExpression(expr: string): ParsedCron {
  const normalized = expr.trim().replace(/\s+/g, " ");
  const fields = normalized.split(" ");
  if (fields.length !== 5) {
    throw new Error(
      `Cron expression must have 5 fields (minute hour day-of-month month day-of-week), got: "${expr}"`,
    );
  }
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];
  const minutes = parseField(minF, 0, 59);
  const hours = parseField(hourF, 0, 23);
  const dom = parseField(domF, 1, 31);
  const months = parseField(monF, 1, 12, MONTH_NAMES);
  const dow = parseField(dowF, 0, 6, WEEKDAY_NAMES, true);

  return {
    expr: normalized,
    minutes: minutes.values,
    hours: hours.values,
    daysOfMonth: dom.values,
    months: months.values,
    daysOfWeek: dow.values,
    domRestricted: dom.restricted,
    dowRestricted: dow.restricted,
  };
}

function matchesDay(parsed: ParsedCron, day: number, weekday: number): boolean {
  if (parsed.domRestricted && parsed.dowRestricted) {
    return parsed.daysOfMonth.has(day) || parsed.daysOfWeek.has(weekday);
  }
  if (parsed.domRestricted) return parsed.daysOfMonth.has(day);
  if (parsed.dowRestricted) return parsed.daysOfWeek.has(weekday);
  return true;
}

function findNextInSet(set: ReadonlySet<number>, current: number): number | null {
  let best: number | null = null;
  for (const v of set) {
    if (v > current && (best === null || v < best)) {
      best = v;
    }
  }
  return best;
}

function minInSet(set: ReadonlySet<number>): number {
  let best = Number.POSITIVE_INFINITY;
  for (const v of set) {
    if (v < best) best = v;
  }
  return best;
}

function computeNextCronRun(parsed: ParsedCron, timeZone: string, afterMs: number): number {
  const startMs = Math.floor(afterMs / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
  const startYear = getZonedParts(startMs, timeZone).year;
  const maxYear = startYear + MAX_SEARCH_YEARS;
  const firstHour = minInSet(parsed.hours);
  const firstMinute = minInSet(parsed.minutes);

  let currentMs = startMs;
  for (let i = 0; i < MAX_CRON_ITERATIONS; i += 1) {
    const p = getZonedParts(currentMs, timeZone);
    if (p.year > maxYear) {
      throw new Error(
        `Cron expression "${parsed.expr}" has no occurrence within ${MAX_SEARCH_YEARS} years`,
      );
    }

    if (!parsed.months.has(p.month)) {
      const nextMonth = findNextInSet(parsed.months, p.month);
      const targetYear = nextMonth !== null ? p.year : p.year + 1;
      const targetMonth = nextMonth ?? minInSet(parsed.months);
      const jumped = localWallTimeToUtcMs(
        targetYear,
        targetMonth,
        1,
        firstHour,
        firstMinute,
        timeZone,
        currentMs,
      );
      currentMs = Math.max(jumped, currentMs + MINUTE_MS);
      continue;
    }

    if (!matchesDay(parsed, p.day, p.weekday)) {
      // Advance to the next calendar day in the target timezone.
      const nextDayDate = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
      const jumped = localWallTimeToUtcMs(
        nextDayDate.getUTCFullYear(),
        nextDayDate.getUTCMonth() + 1,
        nextDayDate.getUTCDate(),
        firstHour,
        firstMinute,
        timeZone,
        currentMs,
      );
      currentMs = Math.max(jumped, currentMs + MINUTE_MS);
      continue;
    }

    if (!parsed.hours.has(p.hour)) {
      const nextHour = findNextInSet(parsed.hours, p.hour);
      if (nextHour !== null) {
        const jumped = localWallTimeToUtcMs(
          p.year,
          p.month,
          p.day,
          nextHour,
          firstMinute,
          timeZone,
          currentMs,
        );
        currentMs = Math.max(jumped, currentMs + MINUTE_MS);
      } else {
        const nextDayDate = new Date(Date.UTC(p.year, p.month - 1, p.day + 1));
        const jumped = localWallTimeToUtcMs(
          nextDayDate.getUTCFullYear(),
          nextDayDate.getUTCMonth() + 1,
          nextDayDate.getUTCDate(),
          firstHour,
          firstMinute,
          timeZone,
          currentMs,
        );
        currentMs = Math.max(jumped, currentMs + MINUTE_MS);
      }
      continue;
    }

    if (!parsed.minutes.has(p.minute)) {
      const nextMinute = findNextInSet(parsed.minutes, p.minute);
      if (nextMinute !== null) {
        const jumped = localWallTimeToUtcMs(
          p.year,
          p.month,
          p.day,
          p.hour,
          nextMinute,
          timeZone,
          currentMs,
        );
        currentMs = Math.max(jumped, currentMs + MINUTE_MS);
      } else {
        // Advance to the start of the next elapsed hour (preserves the second 01:xx hour on DST fall-back).
        currentMs += (60 - p.minute) * MINUTE_MS;
      }
      continue;
    }

    return currentMs;
  }

  throw new Error(`Failed to resolve next run for cron expression "${parsed.expr}"`);
}

export function computeNextRun(spec: ScheduleSpec, afterMs: number): number {
  if (spec.kind === "interval") {
    return afterMs + spec.everyMinutes * MINUTE_MS;
  }
  const parsed = parseCronExpression(spec.expr);
  return computeNextCronRun(parsed, spec.timezone, afterMs);
}

/**
 * Computes the next future run strictly after `nowMs`, advancing cleanly past any missed slots
 * (so wake/catch-up never fires a backlog storm) and preventing double-fire on DST fall-back.
 */
export function computeNextRunAfterExecution(
  spec: ScheduleSpec,
  scheduledForMs: number,
  nowMs: number,
): number {
  if (spec.kind === "interval") {
    const stepMs = spec.everyMinutes * MINUTE_MS;
    if (scheduledForMs <= nowMs) {
      const elapsedSteps = Math.floor((nowMs - scheduledForMs) / stepMs) + 1;
      return scheduledForMs + elapsedSteps * stepMs;
    }
    return nowMs + stepMs;
  }

  const parsed = parseCronExpression(spec.expr);
  const anchor = Math.max(scheduledForMs, nowMs);
  let next = computeNextCronRun(parsed, spec.timezone, anchor);

  // During DST fall-back, avoid firing the exact same local wall-clock minute twice in a row.
  const prevParts = getZonedParts(scheduledForMs, spec.timezone);
  const nextParts = getZonedParts(next, spec.timezone);
  if (
    prevParts.year === nextParts.year &&
    prevParts.month === nextParts.month &&
    prevParts.day === nextParts.day &&
    prevParts.hour === nextParts.hour &&
    prevParts.minute === nextParts.minute
  ) {
    next = computeNextCronRun(parsed, spec.timezone, next);
  }
  return next;
}

export function validateScheduleSpec(
  spec: ScheduleSpec,
  options: { minIntervalMinutes?: number; now?: number } = {},
): ScheduleSpec {
  const minMinutes = options.minIntervalMinutes ?? DEFAULT_MIN_INTERVAL_MINUTES;

  if (spec.kind === "interval") {
    if (
      !Number.isSafeInteger(spec.everyMinutes) ||
      spec.everyMinutes < minMinutes ||
      spec.everyMinutes > MAX_INTERVAL_MINUTES
    ) {
      throw new Error(
        `Interval must be an integer between ${minMinutes} and ${MAX_INTERVAL_MINUTES} minutes (got ${spec.everyMinutes}).`,
      );
    }
    return { kind: "interval", everyMinutes: spec.everyMinutes };
  }

  const tz = spec.timezone.trim() || defaultHostTimezone();
  if (!isValidTimezone(tz)) {
    throw new Error(`Invalid IANA timezone: "${spec.timezone}"`);
  }
  const parsed = parseCronExpression(spec.expr);

  // Verify the cron produces valid occurrences and respects the minimum interval floor.
  const normalizedSpec: ScheduleSpec = { kind: "cron", expr: parsed.expr, timezone: tz };
  const baseMs = options.now ?? Date.now();
  const minGapMs = minMinutes * MINUTE_MS;
  let prev = computeNextCronRun(parsed, tz, baseMs);
  for (let i = 0; i < 4; i += 1) {
    const next = computeNextRunAfterExecution(normalizedSpec, prev, prev);
    if (next - prev < minGapMs) {
      throw new Error(
        `Cron expression "${parsed.expr}" fires more often than the ${minMinutes}-minute minimum interval.`,
      );
    }
    prev = next;
  }

  return normalizedSpec;
}

export function parseScheduleInput(input: {
  cron?: string;
  timezone?: string;
  every_minutes?: number;
}): ScheduleSpec {
  const hasCron = typeof input.cron === "string" && input.cron.trim().length > 0;
  const hasInterval = typeof input.every_minutes === "number";
  if (hasCron && hasInterval) {
    throw new Error("Specify either `cron` or `every_minutes`, not both.");
  }
  if (!hasCron && !hasInterval) {
    throw new Error("Specify either `cron` (5-field expression) or `every_minutes`.");
  }
  if (hasInterval) {
    return { kind: "interval", everyMinutes: input.every_minutes as number };
  }
  return {
    kind: "cron",
    expr: (input.cron as string).trim(),
    timezone: input.timezone?.trim() || defaultHostTimezone(),
  };
}

export function parseInboxDigestSchedule(schedule: string, timezone?: string): ScheduleSpec {
  const trimmed = schedule.trim();
  const everyMatch = /^every\s+(\d+)\s*(m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i.exec(
    trimmed,
  );
  if (everyMatch) {
    const amount = Number(everyMatch[1]);
    const unit = everyMatch[2]?.toLowerCase() ?? "m";
    const everyMinutes = unit.startsWith("h") ? amount * 60 : amount;
    return parseScheduleInput({ every_minutes: everyMinutes });
  }
  return parseScheduleInput({ cron: trimmed, timezone });
}

export function formatScheduleSpec(spec: ScheduleSpec): string {
  if (spec.kind === "interval") {
    if (spec.everyMinutes % 1440 === 0) {
      const days = spec.everyMinutes / 1440;
      return days === 1 ? "every 1 day" : `every ${days} days`;
    }
    if (spec.everyMinutes % 60 === 0) {
      const hours = spec.everyMinutes / 60;
      return hours === 1 ? "every 1h" : `every ${hours}h`;
    }
    return `every ${spec.everyMinutes}m`;
  }
  return `cron \`${spec.expr}\` (${spec.timezone})`;
}
