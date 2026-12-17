import { z } from "zod";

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
