import type { Database } from "bun:sqlite";
import type { FleetAttentionConfig } from "../config.ts";
import type { SupervisionMode } from "../inbox/presence.ts";
import { buildHerdrFocusUrl } from "../inbox/store.ts";
import type { HerdrAgentStatus } from "./client.ts";
import {
  type Fleet,
  type FleetNode,
  type FleetStatus,
  type FleetWaitingOn,
  formatAttentionLine,
} from "./fleet.ts";

/** Desktop notices per queue entry, including the first. */
export const MAX_ATTENTION_NOTICES = 3;

/** Agent states in which a supervisor terminal is considered live and able to handle children. */
export const LIVE_SUPERVISOR_STATES: ReadonlySet<string> = new Set([
  "working",
  "idle",
  "done",
  "blocked",
]);

export type FleetAttentionClass = "auth" | "error" | "orphaned" | "blocked" | "stalled" | "done";

const CLASS_RANK: Record<FleetAttentionClass, number> = {
  auth: 0,
  error: 0,
  orphaned: 1,
  blocked: 2,
  stalled: 3,
  done: 4,
};

export interface FleetAttentionEntry {
  readonly id: string;
  readonly host: string;
  readonly name: string | null;
  readonly title?: string | null;
  readonly cwd?: string | null;
  readonly class: FleetAttentionClass;
  readonly status: HerdrAgentStatus;
  /** Seconds the entry's condition has held (status age, or time since the last turn advance). */
  readonly age_seconds: number;
  readonly waiting_on: FleetWaitingOn | null;
  readonly bl: string | null;
  readonly branch: string | null;
}

interface TrackRow {
  id: string;
  host: string;
  status: string;
  since_ms: number;
  turn: number | null;
  turn_since_ms: number;
  worked_ms: number | null;
  reviewed: number;
  notices: number;
  last_notified_ms: number | null;
  outstanding: number;
}

/** A status whose derived start moved by more than this is a new episode of the same status. */
const EPISODE_TOLERANCE_MS = 5_000;

export function attentionNoticeTag(id: string): string {
  return `fleet:attention:${id.replace(/[^A-Za-z0-9._:/-]+/g, "_").slice(0, 96) || "unknown"}`;
}

function walk(nodes: readonly FleetNode[], visit: (node: FleetNode) => void): void {
  for (const node of nodes) {
    visit(node);
    walk(node.children, visit);
  }
}

/** Hosts whose nodes carry full detail (reachable and not restricted). */
function trackedHosts(status: FleetStatus): FleetStatus["hosts"] {
  return status.hosts.filter((h) => !h.unreachable && !h.restricted);
}

/**
 * Returns IDs of fleet nodes overseen by a live supervisor on the same host: either nested under a
 * live parent in the fleet tree, or (when not itself a supervisor) sharing a `run` label with a
 * live `role=supervisor` node on that host.
 */
export function supervisedNodeIds(status: FleetStatus): Set<string> {
  const supervised = new Set<string>();
  for (const host of trackedHosts(status)) {
    const liveSupervisorRuns = new Set<string>();
    walk(host.agents, (node) => {
      if (node.role === "supervisor" && node.run && LIVE_SUPERVISOR_STATES.has(node.status)) {
        liveSupervisorRuns.add(node.run);
      }
    });
    const visit = (nodes: readonly FleetNode[], parent: FleetNode | null): void => {
      for (const node of nodes) {
        const parentSupervising = parent !== null && LIVE_SUPERVISOR_STATES.has(parent.status);
        const runSupervising =
          node.role !== "supervisor" && Boolean(node.run && liveSupervisorRuns.has(node.run));
        if (parentSupervising || runSupervising) {
          supervised.add(node.id);
        }
        visit(node.children, node);
      }
    };
    visit(host.agents, null);
  }
  return supervised;
}

/**
 * Ranked attention queue over the fleet tree. Per-terminal status episodes, turn
 * advances, review state, and delivered notices persist in SQLite so stalls and
 * notice limits survive a restart.
 */
export class FleetAttention {
  readonly config: FleetAttentionConfig;
  private readonly db: Database;
  private readonly doneMinWorkingMs: number;
  private readonly now: () => number;

  constructor(
    db: Database,
    config: FleetAttentionConfig,
    options: { readonly doneMinWorkingSeconds: number; readonly now?: () => number },
  ) {
    this.db = db;
    this.config = config;
    this.doneMinWorkingMs = options.doneMinWorkingSeconds * 1000;
    this.now = options.now ?? Date.now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS fleet_attention (
        id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        status TEXT NOT NULL,
        since_ms INTEGER NOT NULL,
        turn INTEGER,
        turn_since_ms INTEGER NOT NULL,
        worked_ms INTEGER,
        reviewed INTEGER NOT NULL DEFAULT 0,
        notices INTEGER NOT NULL DEFAULT 0,
        last_notified_ms INTEGER,
        outstanding INTEGER NOT NULL DEFAULT 0
      );
    `);
  }

  private get(id: string): TrackRow | null {
    return this.db.prepare("SELECT * FROM fleet_attention WHERE id = ?").get(id) as TrackRow | null;
  }

  /** Records the nodes in `status` and returns their ranked attention entries. */
  observe(status: FleetStatus): FleetAttentionEntry[] {
    const nowMs = this.now();
    const entries: FleetAttentionEntry[] = [];
    const tx = this.db.transaction(() => {
      for (const host of trackedHosts(status)) {
        walk(host.agents, (node) => {
          const row = this.track(host.host, node, nowMs);
          const entry = this.classify(host.host, node, row, nowMs);
          if (entry) entries.push(entry);
        });
      }
    });
    tx();
    return entries.sort(
      (a, b) =>
        CLASS_RANK[a.class] - CLASS_RANK[b.class] ||
        b.age_seconds - a.age_seconds ||
        a.id.localeCompare(b.id),
    );
  }

  private track(host: string, node: FleetNode, nowMs: number): TrackRow {
    const since = node.status_seconds !== null ? nowMs - node.status_seconds * 1000 : nowMs;
    const turn = node.turn ?? null;
    const prev = this.get(node.id);
    let row: TrackRow;
    if (
      !prev ||
      prev.status !== node.status ||
      Math.abs(prev.since_ms - since) > EPISODE_TOLERANCE_MS
    ) {
      row = {
        id: node.id,
        host,
        status: node.status,
        since_ms: since,
        turn,
        turn_since_ms: since,
        // Work time is known only when this daemon saw the working episode that ended.
        worked_ms:
          node.status === "done" && prev?.status === "working"
            ? Math.max(0, since - prev.since_ms)
            : null,
        reviewed: 0,
        notices: prev?.notices ?? 0,
        last_notified_ms: prev?.last_notified_ms ?? null,
        outstanding: prev?.outstanding ?? 0,
      };
    } else {
      row = prev.turn === turn ? prev : { ...prev, turn, turn_since_ms: nowMs };
    }
    if (node.focused && node.status === "done") row = { ...row, reviewed: 1 };
    this.db
      .prepare(
        `INSERT INTO fleet_attention (id, host, status, since_ms, turn, turn_since_ms, worked_ms, reviewed, notices, last_notified_ms, outstanding)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET host = excluded.host, status = excluded.status, since_ms = excluded.since_ms,
           turn = excluded.turn, turn_since_ms = excluded.turn_since_ms, worked_ms = excluded.worked_ms, reviewed = excluded.reviewed`,
      )
      .run(
        row.id,
        row.host,
        row.status,
        row.since_ms,
        row.turn,
        row.turn_since_ms,
        row.worked_ms,
        row.reviewed,
        row.notices,
        row.last_notified_ms,
        row.outstanding,
      );
    return row;
  }

  private classify(
    host: string,
    node: FleetNode,
    row: TrackRow,
    nowMs: number,
  ): FleetAttentionEntry | null {
    if (node.focused) return null;
    const statusAge = Math.max(0, Math.floor((nowMs - row.since_ms) / 1000));
    const { config } = this;
    let cls: FleetAttentionClass | null = null;
    let age = statusAge;
    const blockedStale = node.status === "blocked" && statusAge >= config.blocked_stale_seconds;
    if (node.status === "error") cls = "error";
    else if (blockedStale && node.blocked_kind === "auth") cls = "auth";
    else if (node.orphaned) cls = "orphaned";
    else if (blockedStale) cls = "blocked";
    else if (node.status === "working") {
      age = Math.max(0, Math.floor((nowMs - Math.max(row.since_ms, row.turn_since_ms)) / 1000));
      if (age >= config.stalled_seconds) cls = "stalled";
    } else if (
      node.status === "done" &&
      !row.reviewed &&
      row.worked_ms !== null &&
      row.worked_ms >= this.doneMinWorkingMs &&
      statusAge >= config.done_unreviewed_seconds
    ) {
      cls = "done";
    }
    if (!cls) return null;
    return {
      id: node.id,
      host,
      name: node.name,
      ...(node.title ? { title: node.title } : {}),
      ...(node.cwd ? { cwd: node.cwd } : {}),
      class: cls,
      status: node.status,
      age_seconds: age,
      waiting_on: node.waiting_on ?? null,
      bl: node.bl ?? null,
      branch: node.branch ?? null,
    };
  }

  /**
   * Applies notices for a complete (unfiltered) fleet read: notifies the entries `notifiable`
   * selects within the renudge and count limits, withdraws notices for entries that resolved
   * or whose terminal is focused, and forgets terminals that closed.
   */
  reconcile(
    status: FleetStatus,
    entries: readonly FleetAttentionEntry[],
    notifiable: (entry: FleetAttentionEntry) => boolean,
    sink: {
      notify(entry: FleetAttentionEntry, tag: string): void;
      withdraw(tag: string): void;
    },
  ): void {
    const nowMs = this.now();
    const hosts = trackedHosts(status);
    const focused = new Set<string>();
    const present = new Set<string>();
    for (const host of hosts) {
      walk(host.agents, (node) => {
        present.add(node.id);
        if (node.focused) focused.add(node.id);
      });
    }
    const queued = new Set(entries.map((e) => e.id));
    const update = this.db.prepare(
      "UPDATE fleet_attention SET notices = ?, last_notified_ms = ?, outstanding = ? WHERE id = ?",
    );
    const toWithdraw: string[] = [];
    const toNotify: FleetAttentionEntry[] = [];
    const tx = this.db.transaction(() => {
      for (const entry of entries) {
        const row = this.get(entry.id);
        if (!row) continue;
        if (!notifiable(entry)) {
          if (row.outstanding) {
            toWithdraw.push(attentionNoticeTag(row.id));
            update.run(row.notices, row.last_notified_ms, 0, row.id);
          }
          continue;
        }
        if (row.notices >= MAX_ATTENTION_NOTICES) continue;
        const due =
          row.last_notified_ms === null ||
          nowMs - row.last_notified_ms >= this.config.renudge_seconds * 1000;
        if (!due) continue;
        update.run(row.notices + 1, nowMs, 1, row.id);
        toNotify.push(entry);
      }
      const reachable = new Set(hosts.map((h) => h.host));
      const rows = this.db.prepare("SELECT * FROM fleet_attention").all() as TrackRow[];
      for (const row of rows) {
        if (!reachable.has(row.host) || queued.has(row.id)) continue;
        if (row.outstanding) toWithdraw.push(attentionNoticeTag(row.id));
        if (!present.has(row.id)) {
          this.db.prepare("DELETE FROM fleet_attention WHERE id = ?").run(row.id);
        } else if (focused.has(row.id)) {
          // Focus withdraws the notice but keeps the limit, so leaving the pane does not re-nudge.
          update.run(row.notices, row.last_notified_ms, 0, row.id);
        } else {
          update.run(0, null, 0, row.id);
        }
      }
    });
    tx();
    for (const tag of toWithdraw) sink.withdraw(tag);
    for (const entry of toNotify) sink.notify(entry, attentionNoticeTag(entry.id));
  }

  /**
   * Records that the listed attention entries were already surfaced (for example in a Return
   * brief), so desk notices wait a full `renudge_seconds` before nudging again.
   */
  markNotified(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const nowMs = this.now();
    const update = this.db.prepare(
      "UPDATE fleet_attention SET notices = ?, last_notified_ms = ? WHERE id = ?",
    );
    const tx = this.db.transaction(() => {
      for (const id of ids) {
        const row = this.get(id);
        if (!row) continue;
        update.run(Math.min(row.notices + 1, MAX_ATTENTION_NOTICES), nowMs, id);
      }
    });
    tx();
  }
}

export interface FleetAttentionNotice {
  readonly entry: FleetAttentionEntry;
  readonly tag: string;
  readonly text: string;
  readonly focusUrl: string | null;
  /** `low` for a desk notice; `normal` for a stuck run member while away. */
  readonly urgency: "low" | "normal";
  /** The open run of a stuck member, for a notice sent while away. */
  readonly run: string | null;
}

export interface FleetAttentionMonitorOptions {
  readonly fleet: Fleet;
  readonly attention: FleetAttention;
  readonly mode: () => SupervisionMode;
  readonly notify: (notice: FleetAttentionNotice) => void | Promise<void>;
  readonly withdraw: (tag: string) => void;
  readonly herdrFocusBaseUrl?: string;
  /**
   * Away from the desk, the open run of a stuck member whose entry gets a notice, or null
   * (the run monitor). Desk notices cover every entry.
   */
  readonly stuckRun?: (
    entry: FleetAttentionEntry,
    status: FleetStatus,
    mode: SupervisionMode,
  ) => string | null;
  /** Receives each refresh's fleet snapshot (the run monitor). */
  readonly onStatus?: (status: FleetStatus) => void | Promise<void>;
  readonly onError?: (error: unknown) => void;
}

/**
 * Refreshes the attention queue on every Herdr Inbox event and every
 * `refresh_seconds`, which detects stalls and orphans that produce no event.
 */
export class FleetAttentionMonitor {
  private readonly options: FleetAttentionMonitorOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;
  private again = false;

  constructor(options: FleetAttentionMonitorOptions) {
    this.options = options;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(
      () => this.requestRefresh(),
      this.options.attention.config.refresh_seconds * 1000,
    );
    this.timer.unref?.();
    this.requestRefresh();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.again = false;
    await this.running;
  }

  /** Coalesces concurrent triggers into at most one follow-up refresh. */
  requestRefresh(): void {
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = (async () => {
      do {
        this.again = false;
        try {
          await this.refresh();
        } catch (error) {
          this.options.onError?.(error);
        }
      } while (this.again);
    })().finally(() => {
      this.running = null;
    });
  }

  async refresh(): Promise<void> {
    const { fleet, attention } = this.options;
    const status = await fleet.query();
    const mode = this.options.mode();
    const supervised = supervisedNodeIds(status);
    const runs = new Map<string, string>();
    const notifiable = (entry: FleetAttentionEntry): boolean => {
      if (mode === "desk") return entry.class === "auth" || !supervised.has(entry.id);
      const run = this.options.stuckRun?.(entry, status, mode) ?? null;
      if (run) runs.set(entry.id, run);
      return run !== null;
    };
    attention.reconcile(status, status.attention ?? [], notifiable, {
      notify: (entry, tag) => {
        const run = runs.get(entry.id) ?? null;
        const machine = fleet.machineFor(entry.host);
        const focusUrl = machine
          ? buildHerdrFocusUrl(
              { machine, pane_id: entry.id.slice(entry.host.length + 1) },
              this.options.herdrFocusBaseUrl,
            )
          : null;
        const text = [
          `${run ? `Run \`${run}\` · ` : ""}${formatAttentionLine(entry)}`,
          ...(focusUrl ? [`[Focus in Herdr](${focusUrl})`] : []),
        ].join("\n");
        const urgency = run ? "normal" : "low";
        void Promise.resolve(
          this.options.notify({ entry, tag, text, focusUrl, urgency, run }),
        ).catch((error) => this.options.onError?.(error));
      },
      withdraw: (tag) => this.options.withdraw(tag),
    });
    await this.options.onStatus?.(status);
  }
}
