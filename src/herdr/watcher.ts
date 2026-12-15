import type { Database } from "bun:sqlite";
import net from "node:net";
import {
  assertValidAgentName,
  type HerdrAgentInfo,
  type HerdrClient,
  type HerdrWatchState,
} from "./client.ts";

export const DEFAULT_WATCH_STATES: readonly HerdrWatchState[] = [
  "blocked",
  "done",
  "idle",
  "unknown",
  "absent",
];

export interface WatchEntry {
  machine: string;
  name: string;
  until: HerdrWatchState[];
  createdAt: number;
  lastNotifiedSeq: number | null;
}

export interface WatchAlertEvent {
  machine: string;
  name: string;
  status: HerdrWatchState;
  paneId?: string;
  workspaceId?: string;
  tail?: string;
}

export type WatchAlertHandler = (event: WatchAlertEvent) => Promise<void> | void;

export interface HerdrAlertHandlerOptions {
  deliverToTelegram?: (text: string) => Promise<boolean>;
  scheduleEscalation?: (alert: {
    priority: "high" | "emergency";
    title: string;
    body: string;
    source: string;
  }) => Promise<void>;
  notifyTell?: (payload: {
    title: string;
    body: string;
    level: "low" | "normal" | "high" | "critical";
  }) => Promise<unknown>;
}

/**
 * Routes Herdr watch alerts through Telegram first (with `[machine]` identity when remote)
 * and uses Phase 1 durable escalation for `blocked` alerts instead of unconditional duplicate
 * Telegram + Tell notifications on routine transitions.
 */
export function createHerdrAlertHandler(options: HerdrAlertHandlerOptions): WatchAlertHandler {
  return async (event) => {
    const machinePrefix = event.machine ? `[${event.machine}] ` : "";
    const headline = `${machinePrefix}Herdr agent "${event.name}" is ${event.status}`;
    const telegramBody = event.tail ? `${headline}\n\n${event.tail.slice(-800)}` : headline;
    const tellBody = event.tail ? event.tail.slice(-400) : headline;
    const source = event.machine ? `herdr:${event.machine}` : "herdr:local";

    let telegramDelivered = false;
    if (options.deliverToTelegram) {
      try {
        telegramDelivered = await options.deliverToTelegram(telegramBody);
      } catch {
        telegramDelivered = false;
      }
    }

    if (telegramDelivered) {
      if (event.status === "blocked") {
        if (options.scheduleEscalation) {
          await options.scheduleEscalation({
            priority: "high",
            title: headline,
            body: tellBody,
            source,
          });
        } else if (options.notifyTell) {
          await options.notifyTell({
            title: headline,
            body: tellBody,
            level: "high",
          });
        }
      }
      return;
    }

    if (options.notifyTell) {
      await options.notifyTell({
        title: headline,
        body: tellBody,
        level: event.status === "blocked" ? "high" : "normal",
      });
    }
  };
}

interface WatchRow {
  machine: string;
  name: string;
  until_json: string;
  created_at: number;
  last_notified_seq: number | null;
}

interface RemotePollState {
  timer: ReturnType<typeof setTimeout> | null;
  consecutiveFailures: number;
  inFlight: boolean;
}

const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 15_000] as const;
const DEFAULT_REMOTE_POLL_INTERVAL_MS = 10_000;
const DEFAULT_REMOTE_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;

export interface HerdrWatcherOptions {
  ignoreFocused?: boolean;
  onAlert?: WatchAlertHandler;
  socketPath?: string;
  remotePollIntervalMs?: number;
  remoteBackoffMs?: readonly number[];
}

/**
 * Durable event-driven Herdr agent supervisor over Herdr's local Unix domain socket
 * (`events.subscribe`) plus bounded SSH polling with exponential offline backoff for
 * allowlisted remote machines. Persists `(machine, name)` watch targets in SQLite.
 */
export class HerdrWatcher {
  private readonly db: Database;
  private readonly client: HerdrClient;
  private readonly ignoreFocused: boolean;
  private readonly remotePollIntervalMs: number;
  private readonly remoteBackoffMs: readonly number[];
  private onAlert?: WatchAlertHandler;
  private readonly alertListeners = new Set<WatchAlertHandler>();
  private socketOverride?: string;
  private socket: net.Socket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly remotePolls = new Map<string, RemotePollState>();
  private stopped = true;
  private reconnectAttempt = 0;

  constructor(db: Database, client: HerdrClient, options: HerdrWatcherOptions = {}) {
    this.db = db;
    this.client = client;
    this.ignoreFocused = options.ignoreFocused ?? true;
    this.remotePollIntervalMs = options.remotePollIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS;
    this.remoteBackoffMs =
      options.remoteBackoffMs && options.remoteBackoffMs.length > 0
        ? options.remoteBackoffMs
        : DEFAULT_REMOTE_BACKOFF_MS;
    this.onAlert = options.onAlert;
    this.socketOverride = options.socketPath;
    this.initSchema();
  }

  setAlertHandler(handler: WatchAlertHandler | undefined): void {
    this.onAlert = handler;
  }

  addAlertListener(listener: WatchAlertHandler): () => void {
    this.alertListeners.add(listener);
    return () => {
      this.alertListeners.delete(listener);
    };
  }

  private initSchema(): void {
    const columns = this.db.prepare("PRAGMA table_info(herdr_watches)").all() as Array<{
      name: string;
    }>;
    if (columns.length === 0) {
      this.db.exec(`
        CREATE TABLE herdr_watches (
          machine TEXT NOT NULL DEFAULT '',
          name TEXT NOT NULL,
          until_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_notified_seq INTEGER,
          PRIMARY KEY (machine, name)
        );
      `);
      return;
    }
    const hasMachine = columns.some((c) => c.name === "machine");
    if (!hasMachine) {
      this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE herdr_watches_v2 (
          machine TEXT NOT NULL DEFAULT '',
          name TEXT NOT NULL,
          until_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_notified_seq INTEGER,
          PRIMARY KEY (machine, name)
        );
        INSERT INTO herdr_watches_v2 (machine, name, until_json, created_at, last_notified_seq)
          SELECT '', name, until_json, created_at, last_notified_seq FROM herdr_watches;
        DROP TABLE herdr_watches;
        ALTER TABLE herdr_watches_v2 RENAME TO herdr_watches;
        COMMIT;
      `);
    }
  }

  watch(
    names: readonly string[],
    until: readonly HerdrWatchState[] = DEFAULT_WATCH_STATES,
    machine?: string,
  ): WatchEntry[] {
    const normalizedMachine = this.client.assertAllowedMachine(machine);
    const uniqueStates = [...new Set([...until, "absent" as const])];
    const now = Date.now();
    const stmt = this.db.prepare(
      `INSERT INTO herdr_watches (machine, name, until_json, created_at, last_notified_seq)
       VALUES (?, ?, ?, ?, NULL)
       ON CONFLICT(machine, name) DO UPDATE SET
         until_json = excluded.until_json,
         created_at = excluded.created_at,
         last_notified_seq = NULL`,
    );
    for (const raw of names) {
      const name = assertValidAgentName(raw);
      stmt.run(normalizedMachine, name, JSON.stringify(uniqueStates), now);
    }
    if (!this.stopped) {
      if (normalizedMachine === "") {
        this.resubscribe();
      } else {
        this.ensureRemotePoller(normalizedMachine);
      }
    }
    return this.list();
  }

  private resubscribe(): void {
    if (this.socket) {
      const prev = this.socket;
      this.socket = null;
      prev.removeAllListeners();
      prev.destroy();
    }
    void this.connect();
  }

  unwatch(names?: readonly string[], machine?: string): number {
    let removed = 0;
    if (machine !== undefined) {
      const normalizedMachine = this.client.assertAllowedMachine(machine);
      if (!names || names.length === 0) {
        removed = this.db
          .prepare("DELETE FROM herdr_watches WHERE machine = ?")
          .run(normalizedMachine).changes;
      } else {
        const stmt = this.db.prepare("DELETE FROM herdr_watches WHERE machine = ? AND name = ?");
        for (const raw of names) {
          removed += stmt.run(normalizedMachine, assertValidAgentName(raw)).changes;
        }
      }
    } else if (!names || names.length === 0) {
      removed = this.db.prepare("DELETE FROM herdr_watches").run().changes;
    } else {
      const stmt = this.db.prepare("DELETE FROM herdr_watches WHERE machine = '' AND name = ?");
      for (const raw of names) {
        removed += stmt.run(assertValidAgentName(raw)).changes;
      }
    }
    this.pruneRemotePollers();
    return removed;
  }

  list(machine?: string): WatchEntry[] {
    let rows: WatchRow[];
    if (machine !== undefined) {
      const normalizedMachine = this.client.assertAllowedMachine(machine);
      rows = this.db
        .prepare(
          "SELECT machine, name, until_json, created_at, last_notified_seq FROM herdr_watches WHERE machine = ? ORDER BY created_at ASC",
        )
        .all(normalizedMachine) as WatchRow[];
    } else {
      rows = this.db
        .prepare(
          "SELECT machine, name, until_json, created_at, last_notified_seq FROM herdr_watches ORDER BY created_at ASC",
        )
        .all() as WatchRow[];
    }
    return rows.map((r) => ({
      machine: r.machine,
      name: r.name,
      until: JSON.parse(r.until_json) as HerdrWatchState[],
      createdAt: r.created_at,
      lastNotifiedSeq: r.last_notified_seq,
    }));
  }

  async start(): Promise<void> {
    if (!this.stopped) return;
    this.stopped = false;
    await this.connect();
    for (const remoteMachine of this.activeRemoteMachines()) {
      try {
        this.client.assertAllowedMachine(remoteMachine);
        this.ensureRemotePoller(remoteMachine);
      } catch {
        // Skip persisted watches for machines removed from allowed_machines.
      }
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
    for (const state of this.remotePolls.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    this.remotePolls.clear();
  }

  /** Evaluates current live agents against persisted watches for one machine and emits alerts cleanly. */
  async reconcile(
    agentsOverride?: readonly HerdrAgentInfo[],
    machine = "",
  ): Promise<WatchAlertEvent[]> {
    const normalizedMachine = this.client.assertAllowedMachine(machine);
    const watches = this.list(normalizedMachine);
    if (watches.length === 0) return [];

    let agents: readonly HerdrAgentInfo[];
    try {
      agents = agentsOverride ?? (await this.client.listAgents(normalizedMachine || undefined));
    } catch {
      return [];
    }

    const byName = new Map<string, HerdrAgentInfo>();
    for (const a of agents) {
      if (a.name) byName.set(a.name, a);
    }

    const emitted: WatchAlertEvent[] = [];
    for (const entry of watches) {
      const live = byName.get(entry.name);
      if (!live) {
        if (!entry.until.includes("absent")) continue;
        // Remove absent watch so we alert once on disappearance.
        this.unwatch([entry.name], normalizedMachine);
        const event: WatchAlertEvent = {
          machine: normalizedMachine,
          name: entry.name,
          status: "absent",
        };
        emitted.push(event);
        await this.deliver(event);
        continue;
      }

      if (this.ignoreFocused && live.focused) continue;
      if (!entry.until.includes(live.agent_status)) continue;

      const seq = live.state_change_seq ?? 0;
      if (entry.lastNotifiedSeq !== null && entry.lastNotifiedSeq === seq) continue;

      let tail = "";
      try {
        const read = await this.client.readTarget(live.pane_id, {
          lines: 40,
          machine: normalizedMachine || undefined,
        });
        tail = read.text.slice(-2000).trim();
      } catch {
        tail = "";
      }

      // One-shot clear on done/idle; keep watching on blocked with deduped seq so subsequent done still fires.
      if (live.agent_status === "done" || live.agent_status === "idle") {
        this.unwatch([entry.name], normalizedMachine);
      } else {
        this.db
          .prepare("UPDATE herdr_watches SET last_notified_seq = ? WHERE machine = ? AND name = ?")
          .run(seq, normalizedMachine, entry.name);
      }

      const event: WatchAlertEvent = {
        machine: normalizedMachine,
        name: entry.name,
        status: live.agent_status,
        paneId: live.pane_id,
        workspaceId: live.workspace_id,
        tail,
      };
      emitted.push(event);
      await this.deliver(event);
    }

    return emitted;
  }

  private activeRemoteMachines(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT machine FROM herdr_watches WHERE machine != ''")
      .all() as Array<{ machine: string }>;
    return rows.map((r) => r.machine);
  }

  private hasWatchesForMachine(machine: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS ok FROM herdr_watches WHERE machine = ? LIMIT 1")
      .get(machine) as { ok: number } | null;
    return row !== null;
  }

  private pruneRemotePollers(): void {
    for (const [machine, state] of this.remotePolls) {
      if (!this.hasWatchesForMachine(machine)) {
        if (state.timer) clearTimeout(state.timer);
        this.remotePolls.delete(machine);
      }
    }
  }

  private ensureRemotePoller(machine: string): void {
    if (this.stopped || !machine) return;
    if (this.remotePolls.has(machine)) return;
    const state: RemotePollState = {
      timer: null,
      consecutiveFailures: 0,
      inFlight: false,
    };
    this.remotePolls.set(machine, state);
    void this.pollRemoteMachine(machine);
  }

  private scheduleRemotePoll(machine: string, delayMs: number): void {
    if (this.stopped) return;
    const state = this.remotePolls.get(machine);
    if (!state) return;
    if (!this.hasWatchesForMachine(machine)) {
      this.remotePolls.delete(machine);
      return;
    }
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.timer = null;
      void this.pollRemoteMachine(machine);
    }, delayMs);
    state.timer.unref?.();
  }

  private async pollRemoteMachine(machine: string): Promise<void> {
    if (this.stopped) return;
    const state = this.remotePolls.get(machine);
    if (!state || state.inFlight) return;
    if (!this.hasWatchesForMachine(machine)) {
      this.remotePolls.delete(machine);
      return;
    }

    state.inFlight = true;
    try {
      const agents = await this.client.listAgents(machine);
      state.consecutiveFailures = 0;
      if (!this.stopped) {
        await this.reconcile(agents, machine);
      }
      this.scheduleRemotePoll(machine, this.remotePollIntervalMs);
    } catch {
      // Remote host asleep or unreachable: back off exponentially without emitting spammy alerts.
      state.consecutiveFailures += 1;
      const delay =
        this.remoteBackoffMs[
          Math.min(state.consecutiveFailures - 1, this.remoteBackoffMs.length - 1)
        ] ?? DEFAULT_REMOTE_BACKOFF_MS[DEFAULT_REMOTE_BACKOFF_MS.length - 1];
      this.scheduleRemotePoll(machine, delay);
    } finally {
      state.inFlight = false;
    }
  }

  private async deliver(event: WatchAlertEvent): Promise<void> {
    for (const listener of this.alertListeners) {
      try {
        await listener(event);
      } catch {
        // Alert listener failure must never crash the socket loop.
      }
    }
    if (!this.onAlert) return;
    try {
      await this.onAlert(event);
    } catch {
      // Alert failure must never crash the socket loop.
    }
  }

  private async resolveSocketPath(): Promise<string | null> {
    if (this.socketOverride) return this.socketOverride;
    const status = await this.client.serverStatus();
    return status.running && status.socket ? status.socket : null;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay =
      RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ?? 5_000;
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private async connect(): Promise<void> {
    if (this.stopped || this.socket) return;
    const socketPath = await this.resolveSocketPath();
    if (!socketPath) {
      this.scheduleReconnect();
      return;
    }

    const id = `agent-herdr-sub:${Date.now()}`;
    const watchedNames = new Set(this.list("").map((w) => w.name));
    let paneIds: string[] = [];
    if (watchedNames.size > 0) {
      try {
        const live = await this.client.listAgents();
        paneIds = live.filter((a) => a.name && watchedNames.has(a.name)).map((a) => a.pane_id);
      } catch {
        paneIds = [];
      }
    }

    const socket = net.createConnection(socketPath);
    socket.unref?.();
    this.socket = socket;

    let buffer = "";
    socket.on("connect", () => {
      this.reconnectAttempt = 0;
      const subscriptions: Array<Record<string, string>> = [
        ...paneIds.map((pane_id) => ({ type: "pane.agent_status_changed", pane_id })),
        { type: "pane.agent_detected" },
        { type: "pane.closed" },
        { type: "pane.exited" },
      ];
      socket.write(
        `${JSON.stringify({
          id,
          method: "events.subscribe",
          params: { subscriptions },
        })}\n`,
      );
      void this.reconcile(undefined, "");
    });

    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line) as { event?: string };
          if (msg.event === "pane.agent_detected" && this.list("").length > 0) {
            this.resubscribe();
            return;
          }
          if (msg.event) {
            void this.reconcile(undefined, "");
          }
        } catch {
          // Ignore malformed socket frames.
        }
      }
    });

    const onDisconnect = () => {
      if (this.socket === socket) {
        this.socket = null;
      }
      socket.destroy();
      this.scheduleReconnect();
    };

    socket.on("error", onDisconnect);
    socket.on("close", onDisconnect);
  }
}
