import type { Database } from "bun:sqlite";
import { z } from "zod";
import type { SessionEventBus } from "../events/bus.ts";

export const PresenceStateSchema = z.enum(["active", "away"]);
export type PresenceState = z.infer<typeof PresenceStateSchema>;

export const DEFAULT_PRESENCE_TTL_SECONDS = 180;

export const PresenceReportSchema = z
  .object({
    state: PresenceStateSchema,
    idle_seconds: z.number().int().min(0).max(604_800).optional(),
    locked: z.boolean().optional(),
    ttl_seconds: z.number().int().min(10).max(3_600).default(DEFAULT_PRESENCE_TTL_SECONDS),
  })
  .strict();

export type PresenceReportInput = z.input<typeof PresenceReportSchema>;
export type PresenceReport = z.infer<typeof PresenceReportSchema>;

export interface PresenceReporterEntry {
  readonly client: string;
  readonly state: PresenceState;
  readonly idleSeconds?: number;
  readonly locked?: boolean;
  readonly updatedAt: number;
  readonly expiresAt: number;
}

export interface PresenceSnapshot {
  readonly state: PresenceState;
  readonly reporters: readonly PresenceReporterEntry[];
}

export interface PresenceReportResult {
  readonly previousState: PresenceState;
  readonly state: PresenceState;
  readonly expiresAt: number;
}

export interface DeskPresenceTrackerOptions {
  readonly now?: () => number;
  readonly onTransition?: (from: PresenceState, to: PresenceState) => void;
  readonly autoScheduleTimers?: boolean;
}

const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * In-memory TTL tracker for user desk presence (`active` vs `away`).
 * Fails open to `away` when no fresh `active` heartbeat is present so mobile
 * alerts remain prompt whenever the desk host is asleep, locked, or offline.
 */
export class DeskPresenceTracker {
  private readonly now: () => number;
  private readonly autoScheduleTimers: boolean;
  private onTransition?: (from: PresenceState, to: PresenceState) => void;
  private readonly entries = new Map<string, PresenceReporterEntry>();
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private lastEffectiveState: PresenceState = "away";

  constructor(options: DeskPresenceTrackerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.onTransition = options.onTransition;
    this.autoScheduleTimers = options.autoScheduleTimers ?? true;
  }

  setTransitionHandler(
    handler: ((from: PresenceState, to: PresenceState) => void) | undefined,
  ): void {
    this.onTransition = handler;
  }

  private pruneExpired(nowMs: number): void {
    for (const [client, entry] of this.entries) {
      if (entry.expiresAt <= nowMs) {
        this.entries.delete(client);
      }
    }
  }

  private computeState(nowMs: number): PresenceState {
    this.pruneExpired(nowMs);
    for (const entry of this.entries.values()) {
      if (entry.state === "active") return "active";
    }
    return "away";
  }

  private notifyIfChanged(previous: PresenceState, current: PresenceState): void {
    this.lastEffectiveState = current;
    if (previous !== current && this.onTransition) {
      try {
        this.onTransition(previous, current);
      } catch {
        // Presence listener errors must not break heartbeat ingestion.
      }
    }
  }

  private rearmExpiryTimer(nowMs: number): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    if (!this.autoScheduleTimers) return;

    let latestActiveExpiry = 0;
    for (const entry of this.entries.values()) {
      if (entry.state === "active" && entry.expiresAt > latestActiveExpiry) {
        latestActiveExpiry = entry.expiresAt;
      }
    }
    if (latestActiveExpiry <= 0) return;

    const delayMs = Math.max(1, Math.min(latestActiveExpiry - nowMs + 5, MAX_TIMEOUT_MS));
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      const checkNow = this.now();
      const prev = this.lastEffectiveState;
      const next = this.computeState(checkNow);
      this.rearmExpiryTimer(checkNow);
      this.notifyIfChanged(prev, next);
    }, delayMs);
    this.expiryTimer.unref?.();
  }

  report(client: string, report: PresenceReport): PresenceReportResult {
    const nowMs = this.now();
    const previousState = this.computeState(nowMs);
    const expiresAt = nowMs + report.ttl_seconds * 1000;
    this.entries.set(client, {
      client,
      state: report.state,
      ...(report.idle_seconds !== undefined ? { idleSeconds: report.idle_seconds } : {}),
      ...(report.locked !== undefined ? { locked: report.locked } : {}),
      updatedAt: nowMs,
      expiresAt,
    });
    const currentState = this.computeState(nowMs);
    this.rearmExpiryTimer(nowMs);
    this.notifyIfChanged(previousState, currentState);
    return {
      previousState,
      state: currentState,
      expiresAt,
    };
  }

  getState(): PresenceState {
    const nowMs = this.now();
    const prev = this.lastEffectiveState;
    const current = this.computeState(nowMs);
    if (prev !== current) {
      this.rearmExpiryTimer(nowMs);
      this.notifyIfChanged(prev, current);
    }
    return current;
  }

  getSnapshot(): PresenceSnapshot {
    const state = this.getState();
    return {
      state,
      reporters: [...this.entries.values()],
    };
  }

  stop(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
  }
}

export const SupervisionModeSchema = z.enum(["desk", "away", "autopilot"]);
export type SupervisionMode = z.infer<typeof SupervisionModeSchema>;
export type SupervisionOverrideMode = Exclude<SupervisionMode, "desk">;
export type SupervisionSource = "presence" | "override";

export const DEFAULT_AUTOPILOT_MAX_HOURS = 12;

export interface SupervisionStatus {
  readonly mode: SupervisionMode;
  readonly source: SupervisionSource;
  /** Epoch ms when the override ends; `null` for presence or an open-ended `/away`. */
  readonly expiresAt: number | null;
}

export interface SupervisionControllerOptions {
  readonly db: Database;
  readonly presence: DeskPresenceTracker;
  readonly events?: Pick<SessionEventBus, "emitDurable">;
  readonly autopilotMaxHours?: number;
  readonly now?: () => number;
  readonly autoScheduleTimers?: boolean;
}

interface RawOverrideRow {
  mode: string;
  expires_at: number | null;
}

/**
 * Parses a strict operator duration such as `30m`, `2h`, or `1h30m` into milliseconds.
 * Returns `null` for anything else so commands can refuse with a usage message.
 */
export function parseSupervisionDuration(raw: string): number | null {
  const match = /^(?:(\d{1,4})h)?(?:(\d{1,5})m)?$/i.exec(raw.trim());
  if (!match || (match[1] === undefined && match[2] === undefined)) return null;
  const ms = Number(match[1] ?? 0) * 3_600_000 + Number(match[2] ?? 0) * 60_000;
  return ms > 0 ? ms : null;
}

/**
 * Single source of the effective supervision mode: the unexpired SQLite-persisted
 * operator override, otherwise desk presence (`active` → `desk`, `away` → `away`).
 * `getState()` maps the mode back onto `PresenceState` so existing presence consumers
 * treat `desk` as `active` and both `away` and `autopilot` as `away`.
 */
export class SupervisionController {
  readonly presence: DeskPresenceTracker;
  readonly autopilotMaxMs: number;
  private readonly db: Database;
  private readonly events?: Pick<SessionEventBus, "emitDurable">;
  private readonly now: () => number;
  private readonly autoScheduleTimers: boolean;
  private leaveDeskHandler?: () => void;
  private expiryTimer: ReturnType<typeof setTimeout> | null = null;
  private override: { mode: SupervisionOverrideMode; expiresAt: number | null } | null = null;
  private last: SupervisionStatus;
  private computing = false;

  constructor(options: SupervisionControllerOptions) {
    this.db = options.db;
    this.presence = options.presence;
    this.events = options.events;
    this.now = options.now ?? (() => Date.now());
    this.autoScheduleTimers = options.autoScheduleTimers ?? true;
    this.autopilotMaxMs = (options.autopilotMaxHours ?? DEFAULT_AUTOPILOT_MAX_HOURS) * 3_600_000;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS supervision_override (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        mode TEXT NOT NULL,
        expires_at INTEGER,
        set_at INTEGER NOT NULL
      );
    `);
    const row = this.db
      .prepare("SELECT mode, expires_at FROM supervision_override WHERE id = 1")
      .get() as RawOverrideRow | null;
    const mode = SupervisionModeSchema.safeParse(row?.mode);
    if (row && mode.success && mode.data !== "desk") {
      this.override = { mode: mode.data, expiresAt: row.expires_at };
    }
    this.last = this.compute(this.now());
    this.rearmExpiryTimer();
    this.presence.setTransitionHandler(() => {
      // Presence lazily notifies from inside `compute()`; the outer evaluation reports that change.
      if (!this.computing) this.evaluate();
    });
  }

  /** Called once whenever the effective mode leaves `desk` (to `away` or `autopilot`). */
  setLeaveDeskHandler(handler: (() => void) | undefined): void {
    this.leaveDeskHandler = handler;
  }

  getState(): PresenceState {
    return this.getStatus().mode === "desk" ? "active" : "away";
  }

  getStatus(): SupervisionStatus {
    return this.evaluate();
  }

  /**
   * Sets a timed override. `away` may be open-ended (`durationMs` `null`);
   * `autopilot` requires a duration no longer than `autopilotMaxMs`.
   */
  setOverride(mode: SupervisionOverrideMode, durationMs: number | null): SupervisionStatus {
    if (durationMs !== null && !(durationMs > 0)) {
      throw new RangeError("Override duration must be positive.");
    }
    if (mode === "autopilot" && (durationMs === null || durationMs > this.autopilotMaxMs)) {
      throw new RangeError("Autopilot requires a duration within the configured maximum.");
    }
    const nowMs = this.now();
    const expiresAt = durationMs === null ? null : nowMs + durationMs;
    this.db
      .prepare(
        `INSERT INTO supervision_override (id, mode, expires_at, set_at) VALUES (1, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET mode = excluded.mode, expires_at = excluded.expires_at, set_at = excluded.set_at`,
      )
      .run(mode, expiresAt, nowMs);
    this.override = { mode, expiresAt };
    this.rearmExpiryTimer();
    return this.evaluate();
  }

  clearOverride(): SupervisionStatus {
    this.deleteOverride();
    return this.evaluate();
  }

  stop(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    this.presence.stop();
  }

  private deleteOverride(): void {
    this.db.prepare("DELETE FROM supervision_override WHERE id = 1").run();
    this.override = null;
    this.rearmExpiryTimer();
  }

  private compute(nowMs: number): SupervisionStatus {
    if (this.override && this.override.expiresAt !== null && this.override.expiresAt <= nowMs) {
      this.deleteOverride();
    }
    if (this.override) {
      return { mode: this.override.mode, source: "override", expiresAt: this.override.expiresAt };
    }
    return {
      mode: this.presence.getState() === "active" ? "desk" : "away",
      source: "presence",
      expiresAt: null,
    };
  }

  private evaluate(): SupervisionStatus {
    const previous = this.last;
    this.computing = true;
    let current: SupervisionStatus;
    try {
      current = this.compute(this.now());
    } finally {
      this.computing = false;
    }
    this.last = current;
    if (
      previous.mode !== current.mode ||
      previous.source !== current.source ||
      previous.expiresAt !== current.expiresAt
    ) {
      this.events?.emitDurable({
        type: "supervision.mode_changed",
        from: previous.mode,
        to: current.mode,
        source: current.source,
        expires_at: current.expiresAt,
      });
      if (previous.mode === "desk" && current.mode !== "desk") {
        try {
          this.leaveDeskHandler?.();
        } catch {
          // Promotion listener errors must not break mode changes.
        }
      }
    }
    return current;
  }

  private rearmExpiryTimer(): void {
    if (this.expiryTimer) {
      clearTimeout(this.expiryTimer);
      this.expiryTimer = null;
    }
    const expiresAt = this.override?.expiresAt;
    if (!this.autoScheduleTimers || expiresAt === null || expiresAt === undefined) return;
    const delayMs = Math.max(1, Math.min(expiresAt - this.now() + 5, MAX_TIMEOUT_MS));
    this.expiryTimer = setTimeout(() => {
      this.expiryTimer = null;
      this.evaluate();
      if (this.override && !this.expiryTimer) this.rearmExpiryTimer();
    }, delayMs);
    this.expiryTimer.unref?.();
  }
}
