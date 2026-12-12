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
  name: string;
  until: HerdrWatchState[];
  createdAt: number;
  lastNotifiedSeq: number | null;
}

export interface WatchAlertEvent {
  name: string;
  status: HerdrWatchState;
  paneId?: string;
  workspaceId?: string;
  tail?: string;
}

export type WatchAlertHandler = (event: WatchAlertEvent) => Promise<void> | void;

interface WatchRow {
  name: string;
  until_json: string;
  created_at: number;
  last_notified_seq: number | null;
}

const RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 15_000] as const;

/**
 * Durable event-driven Herdr agent supervisor over Herdr's Unix domain socket (`events.subscribe`).
 * Persists watch targets in SQLite and wakes on `blocked` / `done` / `idle` / `absent` transitions,
 * skipping focused panes when `ignoreFocused` is enabled.
 */
export class HerdrWatcher {
  private readonly db: Database;
  private readonly client: HerdrClient;
  private readonly ignoreFocused: boolean;
  private onAlert?: WatchAlertHandler;
  private socketOverride?: string;
  private socket: net.Socket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private reconnectAttempt = 0;

  constructor(
    db: Database,
    client: HerdrClient,
    options: { ignoreFocused?: boolean; onAlert?: WatchAlertHandler; socketPath?: string } = {},
  ) {
    this.db = db;
    this.client = client;
    this.ignoreFocused = options.ignoreFocused ?? true;
    this.onAlert = options.onAlert;
    this.socketOverride = options.socketPath;
    this.initSchema();
  }

  setAlertHandler(handler: WatchAlertHandler | undefined): void {
    this.onAlert = handler;
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS herdr_watches (
        name TEXT PRIMARY KEY,
        until_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_notified_seq INTEGER
      );
    `);
  }

  watch(
    names: readonly string[],
    until: readonly HerdrWatchState[] = DEFAULT_WATCH_STATES,
  ): WatchEntry[] {
    const uniqueStates = [...new Set([...until, "absent" as const])];
    const now = Date.now();
    const stmt = this.db.prepare(
      `INSERT INTO herdr_watches (name, until_json, created_at, last_notified_seq)
       VALUES (?, ?, ?, NULL)
       ON CONFLICT(name) DO UPDATE SET
         until_json = excluded.until_json,
         created_at = excluded.created_at,
         last_notified_seq = NULL`,
    );
    for (const raw of names) {
      const name = assertValidAgentName(raw);
      stmt.run(name, JSON.stringify(uniqueStates), now);
    }
    if (!this.stopped) {
      this.resubscribe();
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

  unwatch(names?: readonly string[]): number {
    if (!names || names.length === 0) {
      const res = this.db.prepare("DELETE FROM herdr_watches").run();
      return res.changes;
    }
    let removed = 0;
    const stmt = this.db.prepare("DELETE FROM herdr_watches WHERE name = ?");
    for (const raw of names) {
      removed += stmt.run(assertValidAgentName(raw)).changes;
    }
    return removed;
  }

  list(): WatchEntry[] {
    const rows = this.db
      .prepare(
        "SELECT name, until_json, created_at, last_notified_seq FROM herdr_watches ORDER BY created_at ASC",
      )
      .all() as WatchRow[];
    return rows.map((r) => ({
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
  }

  /** Evaluates current live agents against persisted watches and emits alerts cleanly. */
  async reconcile(agentsOverride?: readonly HerdrAgentInfo[]): Promise<WatchAlertEvent[]> {
    const watches = this.list();
    if (watches.length === 0) return [];

    let agents: readonly HerdrAgentInfo[];
    try {
      agents = agentsOverride ?? (await this.client.listAgents());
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
        this.unwatch([entry.name]);
        const event: WatchAlertEvent = { name: entry.name, status: "absent" };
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
        const read = await this.client.readTarget(live.pane_id, { lines: 40 });
        tail = read.text.slice(-2000).trim();
      } catch {
        tail = "";
      }

      // One-shot clear on done/idle; keep watching on blocked with deduped seq so subsequent done still fires.
      if (live.agent_status === "done" || live.agent_status === "idle") {
        this.unwatch([entry.name]);
      } else {
        this.db
          .prepare("UPDATE herdr_watches SET last_notified_seq = ? WHERE name = ?")
          .run(seq, entry.name);
      }

      const event: WatchAlertEvent = {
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

  private async deliver(event: WatchAlertEvent): Promise<void> {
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
    const watchedNames = new Set(this.list().map((w) => w.name));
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
      void this.reconcile();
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
          if (msg.event === "pane.agent_detected" && this.list().length > 0) {
            this.resubscribe();
            return;
          }
          if (msg.event) {
            void this.reconcile();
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
