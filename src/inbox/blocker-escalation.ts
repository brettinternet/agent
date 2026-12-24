import { createHash } from "node:crypto";
import type { EscalationRecord, ScheduleEscalationInput } from "../channels/escalation.ts";
import type { InboxQuietHoursConfig, TellEscalationConfig } from "../config.ts";
import type { SupervisionMode } from "./presence.ts";
import { isInQuietHours, quietHoursEndAt } from "./router.ts";
import { expandHerdrGroupKeyAliases, redactInboxText } from "./store.ts";

/** `source` prefix on every escalation this module schedules; the suffix is the Herdr group key. */
export const BLOCKER_ESCALATION_SOURCE_PREFIX = "inbox:blocker:";

const MAX_TIMEOUT_MS = 2_147_483_647;

/** A Herdr blocker relayed to the operator, or a brokered question/approval for one. */
export interface UnansweredBlocker {
  /** Inbox source whose `escalate_unanswered_seconds` and `quiet_hours` apply. */
  readonly client: string;
  readonly groupKey: string;
  readonly label: string;
  readonly focusUrl?: string | null;
  readonly auth?: boolean;
}

export interface BlockerEscalationSourceConfig {
  readonly escalate_unanswered_seconds?: number;
  readonly quiet_hours?: InboxQuietHoursConfig;
}

export interface BlockerEscalatorOptions {
  readonly escalation: Pick<TellEscalationConfig, "enabled">;
  readonly sources: Readonly<Record<string, BlockerEscalationSourceConfig>>;
  readonly mode: () => SupervisionMode;
  /** Open (surfaced, unexpired) brokered questions and approvals that carry a Herdr group key. */
  readonly listOpenRequests: () => readonly UnansweredBlocker[];
  readonly schedule: (input: ScheduleEscalationInput) => Promise<unknown>;
  readonly listActive: () => Promise<readonly Pick<EscalationRecord, "pushoverTag" | "source">[]>;
  /** Acknowledges (cancels) every active escalation with this Pushover tag. */
  readonly acknowledge: (pushoverTag: string) => Promise<unknown>;
  readonly now?: () => number;
  readonly autoScheduleTimers?: boolean;
  readonly onError?: (error: unknown) => void;
}

interface Entry {
  blocker: UnansweredBlocker;
  /** Relayed by the router: open until Herdr `resolved`, not tied to a broker request. */
  relayed: boolean;
  readonly since: number;
  dueAt: number;
  /** An escalation was scheduled (or is being scheduled) for this entry. */
  escalated: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

/** Canonical form of a Herdr group key so `t7` and `<machine>/t7` aliases share one entry. */
function canonicalGroupKey(groupKey: string): string {
  const aliases = expandHerdrGroupKeyAliases(groupKey);
  return aliases.reduce((a, b) => (b.length < a.length ? b : a), aliases[0] ?? groupKey);
}

/** Deterministic Pushover tag per Herdr target, so cancellation works across restarts. */
export function blockerEscalationTag(groupKey: string): string {
  const digest = createHash("sha256").update(canonicalGroupKey(groupKey)).digest("hex");
  return `herdr-blocker-${digest.slice(0, 32)}`;
}

/**
 * Escalates Herdr blockers left unanswered away from the desk through the durable Tell
 * escalation ladder (opt-in per source with `escalate_unanswered_seconds`). At most one
 * escalation is open per Herdr group key, and it is cancelled once the blocker is answered,
 * withdrawn, expired, or resolved, or the operator returns to the desk.
 */
export class BlockerEscalator {
  private readonly options: BlockerEscalatorOptions;
  private readonly now: () => number;
  private readonly autoScheduleTimers: boolean;
  /** Tell escalation is on and at least one source opts in. */
  private readonly enabled: boolean;
  private readonly entries = new Map<string, Entry>();
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(options: BlockerEscalatorOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.autoScheduleTimers = options.autoScheduleTimers ?? true;
    this.enabled =
      options.escalation.enabled &&
      Object.values(options.sources).some((s) => s.escalate_unanswered_seconds !== undefined);
  }

  /** Records a Herdr blocker that the router relayed to the operator. */
  track(blocker: UnansweredBlocker): void {
    this.add(blocker, true);
  }

  /** Herdr `resolved`: the blocker is gone, whatever request it carried. */
  resolve(groupKey: string): void {
    this.close(canonicalGroupKey(groupKey));
  }

  /** Reacts to an effective supervision mode change. */
  handleModeChange(mode: SupervisionMode): void {
    if (mode !== "desk") {
      this.syncRequests();
      return;
    }
    for (const entry of this.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
    }
    this.entries.clear();
    if (!this.enabled) return;
    this.guard(async () => {
      const active = await this.options.listActive();
      const tags = new Set(
        active
          .filter((item) => item.source.startsWith(BLOCKER_ESCALATION_SOURCE_PREFIX))
          .map((item) => item.pushoverTag),
      );
      for (const tag of tags) await this.options.acknowledge(tag);
    });
  }

  /** Coalesces broker request changes into one deferred `syncRequests()` after the change commits. */
  requestSync(): void {
    if (!this.autoScheduleTimers) {
      this.syncRequests();
      return;
    }
    if (this.syncTimer || this.stopped) return;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      this.syncRequests();
    }, 0);
    this.syncTimer.unref?.();
  }

  /** Starts tracking newly open broker requests and cancels those that were answered or ended. */
  syncRequests(): void {
    if (!this.enabled) return;
    const open = this.openRequestKeys();
    for (const [key, blocker] of open) {
      if (!this.entries.has(key)) this.add(blocker, false);
    }
    for (const [key, entry] of [...this.entries]) {
      if (!entry.relayed && !open.has(key)) this.close(key);
    }
  }

  /** Processes every entry whose wait elapsed; returns how many escalations were scheduled. */
  async runDue(): Promise<number> {
    const nowMs = this.now();
    let scheduled = 0;
    for (const [key, entry] of [...this.entries]) {
      if (entry.escalated || entry.dueAt > nowMs) continue;
      if (await this.fire(key, entry)) scheduled++;
    }
    return scheduled;
  }

  stop(): void {
    this.stopped = true;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    this.syncTimer = null;
    for (const entry of this.entries.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.timer = null;
    }
  }

  private openRequestKeys(): Map<string, UnansweredBlocker> {
    const open = new Map<string, UnansweredBlocker>();
    for (const request of this.options.listOpenRequests()) {
      const key = canonicalGroupKey(request.groupKey);
      if (!open.has(key)) open.set(key, request);
    }
    return open;
  }

  private add(blocker: UnansweredBlocker, relayed: boolean): void {
    if (!this.enabled || this.stopped) return;
    const seconds = this.options.sources[blocker.client]?.escalate_unanswered_seconds;
    if (seconds === undefined || this.options.mode() === "desk") return;
    const key = canonicalGroupKey(blocker.groupKey);
    const existing = this.entries.get(key);
    if (existing) {
      existing.relayed ||= relayed;
      return;
    }
    const nowMs = this.now();
    const entry: Entry = {
      blocker,
      relayed,
      since: nowMs,
      dueAt: nowMs + seconds * 1000,
      escalated: false,
      timer: null,
    };
    this.entries.set(key, entry);
    this.arm(entry);
  }

  private arm(entry: Entry): void {
    if (entry.timer) clearTimeout(entry.timer);
    entry.timer = null;
    if (!this.autoScheduleTimers || this.stopped) return;
    const delayMs = Math.max(0, Math.min(entry.dueAt - this.now(), MAX_TIMEOUT_MS));
    entry.timer = setTimeout(() => {
      entry.timer = null;
      this.guard(() => this.runDue());
    }, delayMs);
    entry.timer.unref?.();
  }

  private close(key: string): void {
    const entry = this.entries.get(key);
    if (entry?.timer) clearTimeout(entry.timer);
    this.entries.delete(key);
    // Unknown keys may still own an escalation scheduled before a restart.
    if (!this.enabled || (entry && !entry.escalated)) return;
    this.guard(() => this.options.acknowledge(blockerEscalationTag(key)));
  }

  private async fire(key: string, entry: Entry): Promise<boolean> {
    const stillOpen = entry.relayed || this.openRequestKeys().has(key);
    if (!stillOpen || this.options.mode() === "desk") {
      this.close(key);
      return false;
    }
    const nowMs = this.now();
    const quietHours = this.options.sources[entry.blocker.client]?.quiet_hours;
    if (quietHours && isInQuietHours(nowMs, quietHours)) {
      entry.dueAt = quietHoursEndAt(nowMs, quietHours);
      this.arm(entry);
      return false;
    }

    entry.escalated = true;
    const tag = blockerEscalationTag(key);
    try {
      const active = await this.options.listActive();
      if (active.some((item) => item.pushoverTag === tag)) return false;
      await this.options.schedule({
        priority: "high",
        ...formatEscalation(entry.blocker, nowMs - entry.since),
        source: `${BLOCKER_ESCALATION_SOURCE_PREFIX}${key}`,
        pushoverTag: tag,
      });
    } catch (error) {
      this.entries.delete(key);
      this.options.onError?.(error);
      return false;
    }
    // Resolved while scheduling: cancel what was just opened.
    if (this.entries.get(key) !== entry) {
      this.guard(() => this.options.acknowledge(tag));
      return false;
    }
    return true;
  }

  private guard(task: () => Promise<unknown>): void {
    void task().catch((error) => this.options.onError?.(error));
  }
}

function formatEscalation(
  blocker: UnansweredBlocker,
  waitedMs: number,
): { title: string; body: string } {
  const label = redactInboxText(blocker.label).slice(0, 80) || "Agent";
  const minutes = Math.max(1, Math.round(waitedMs / 60_000));
  const ask = blocker.auth
    ? "Authenticate in the terminal; never send passwords, codes, or secrets in chat."
    : "Answer it or open the terminal.";
  return {
    title: blocker.auth ? `Auth still needed: ${label}` : `Blocker unanswered: ${label}`,
    body: [
      `${label} has waited ${minutes} min. ${ask}`,
      ...(blocker.focusUrl ? [blocker.focusUrl] : []),
    ].join("\n"),
  };
}
