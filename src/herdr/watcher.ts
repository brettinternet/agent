import type { Database } from "bun:sqlite";
import net from "node:net";
import type { SessionEventBus } from "../events/bus.ts";
import { formatHerdrBlockedNotificationTag, type InboxRouter } from "../inbox/router.ts";
import {
  type InboxEventInput,
  type InboxHerdrContext,
  InboxHerdrContextSchema,
  type InboxStore,
} from "../inbox/store.ts";
import type { PolicyGate } from "../policy/gate.ts";
import type { QuestionStore } from "../questions/store.ts";
import {
  assertValidWatchName,
  type HerdrAgentInfo,
  type HerdrBlockedKind,
  type HerdrClient,
  type HerdrSubscriptionHandle,
  type HerdrWatchState,
} from "./client.ts";

export const DEFAULT_WATCH_STATES: readonly HerdrWatchState[] = [
  "blocked",
  "done",
  "idle",
  "error",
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

export type WatchAlertStatus = HerdrWatchState | "resolved";

export interface WatchAlertEvent {
  machine: string;
  name: string;
  status: WatchAlertStatus;
  statusKind?: HerdrBlockedKind;
  statusMs?: number;
  turn?: number;
  labels?: Record<string, string>;
  parent?: string;
  paneId?: string;
  workspaceId?: string;
  cwd?: string;
  workingDurationSeconds?: number;
  tail?: string;
}

export type WatchAlertHandler = (event: WatchAlertEvent) => Promise<void> | void;

export interface MappedHerdrInboxEvent {
  readonly client: string;
  readonly input: InboxEventInput;
}

export interface HerdrInboxRouterHandlerOptions {
  readonly store: InboxStore;
  readonly router: Pick<InboxRouter, "handleEvent">;
  readonly now?: () => number;
  readonly onError?: (message: string) => void;
}

function sanitizeIdempotencySegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._:/-]+/g, "_").slice(0, 48) || "unknown";
}

function buildHerdrContext(event: WatchAlertEvent): InboxHerdrContext | undefined {
  const machine = event.machine.trim() || "local";
  const agent = event.name.trim();
  const paneId = event.paneId?.trim();
  const workspaceId = event.workspaceId?.trim();
  const parent = event.parent?.trim();

  const fullCandidate: Record<string, unknown> = {};
  if (machine) fullCandidate.machine = machine;
  if (agent) fullCandidate.agent = agent;
  if (paneId) fullCandidate.pane_id = paneId;
  if (workspaceId) fullCandidate.workspace_id = workspaceId;
  if (event.statusKind) fullCandidate.status_kind = event.statusKind;
  if (event.statusMs !== undefined && Number.isFinite(event.statusMs) && event.statusMs >= 0) {
    fullCandidate.status_ms = Math.floor(event.statusMs);
  }
  if (event.turn !== undefined && Number.isFinite(event.turn) && event.turn >= 0) {
    fullCandidate.turn = Math.floor(event.turn);
  }
  if (parent) fullCandidate.parent = parent;
  if (event.labels && Object.keys(event.labels).length > 0) {
    fullCandidate.labels = event.labels;
  }

  const full = InboxHerdrContextSchema.safeParse(fullCandidate);
  if (full.success) return full.data;

  // Fall back to validated core fields if a non-standard pane/workspace/parent ID was reported.
  const minimalCandidate: Record<string, unknown> = {};
  if (machine) minimalCandidate.machine = machine;
  if (agent) minimalCandidate.agent = agent;
  if (event.statusKind) minimalCandidate.status_kind = event.statusKind;
  if (event.statusMs !== undefined && Number.isFinite(event.statusMs) && event.statusMs >= 0) {
    minimalCandidate.status_ms = Math.floor(event.statusMs);
  }
  if (event.turn !== undefined && Number.isFinite(event.turn) && event.turn >= 0) {
    minimalCandidate.turn = Math.floor(event.turn);
  }
  const minimal = InboxHerdrContextSchema.safeParse(minimalCandidate);
  return minimal.success ? minimal.data : undefined;
}

function extractAgentAlertMetadata(
  live: HerdrAgentInfo,
): Pick<WatchAlertEvent, "statusKind" | "statusMs" | "turn" | "labels" | "parent"> {
  return {
    ...(live.status_kind ? { statusKind: live.status_kind } : {}),
    ...(typeof live.status_ms === "number" && Number.isFinite(live.status_ms) && live.status_ms >= 0
      ? { statusMs: Math.floor(live.status_ms) }
      : {}),
    ...(typeof live.turn === "number" && Number.isFinite(live.turn) && live.turn >= 0
      ? { turn: Math.floor(live.turn) }
      : {}),
    ...(live.labels && Object.keys(live.labels).length > 0 ? { labels: { ...live.labels } } : {}),
    ...(live.parent?.trim() ? { parent: live.parent.trim() } : {}),
  };
}

function hasWorkingLiveParent(
  agent: HerdrAgentInfo,
  liveByPane: ReadonlyMap<string, HerdrAgentInfo>,
): boolean {
  const parentAddr = agent.parent?.trim();
  if (!parentAddr) return false;
  const parent = liveByPane.get(parentAddr);
  return parent?.agent_status === "working";
}

/**
 * Canonical mapping from a `HerdrWatcher` transition to an authenticated Agent Inbox event.
 * Shared by in-process `HerdrWatcher` supervision and `host-mcp-bridge` forwarding.
 */
export function mapHerdrWatchAlertToInboxEvent(
  event: WatchAlertEvent,
  nowMs: number = Date.now(),
): MappedHerdrInboxEvent {
  const machineLabel = event.machine.trim();
  const client = (machineLabel ? `herdr:${machineLabel}` : "herdr:local").slice(0, 64);
  const kind =
    event.status === "resolved"
      ? "resolved"
      : event.status === "blocked"
        ? "blocked"
        : event.status === "done"
          ? "completed"
          : event.status === "absent" || event.status === "error"
            ? "alert"
            : "update";
  const urgency =
    event.status === "blocked" || event.status === "error"
      ? "high"
      : event.status === "resolved"
        ? "low"
        : "normal";
  const machinePrefix = machineLabel ? `[${machineLabel}] ` : "";
  const summary =
    event.status === "resolved"
      ? `${machinePrefix}Herdr agent "${event.name}" resumed or focused`.slice(0, 300)
      : `${machinePrefix}Herdr agent "${event.name}" is ${event.status}`.slice(0, 300);
  const project = client.slice(0, 120);

  const metaLines = [`machine: ${machineLabel || "local"}`, `status: ${event.status}`];
  if (event.statusKind) metaLines.push(`status_kind: ${event.statusKind}`);
  if (event.statusMs !== undefined) metaLines.push(`status_ms: ${Math.floor(event.statusMs)}`);
  if (event.turn !== undefined) metaLines.push(`turn: ${Math.floor(event.turn)}`);
  if (event.parent?.trim()) metaLines.push(`parent: ${event.parent.trim()}`);
  if (event.workspaceId) metaLines.push(`workspace_id: ${event.workspaceId}`);
  if (event.paneId) metaLines.push(`pane_id: ${event.paneId}`);
  if (event.cwd?.trim()) metaLines.push(`cwd: ${event.cwd.trim()}`);
  if (event.workingDurationSeconds !== undefined) {
    metaLines.push(`working_seconds: ${Math.max(0, Math.round(event.workingDurationSeconds))}`);
  }
  const tail = event.tail?.trim();
  const detailsRaw = tail ? `${metaLines.join("\n")}\n\n${tail}` : metaLines.join("\n");
  const details = detailsRaw.slice(0, 4096);

  const secondBucket = Math.floor(nowMs / 1000);
  const idempotencyKey = [
    "herdr",
    sanitizeIdempotencySegment(machineLabel || "local"),
    sanitizeIdempotencySegment(event.name),
    sanitizeIdempotencySegment(event.status),
    String(secondBucket),
  ]
    .join(":")
    .slice(0, 128);

  const herdr = buildHerdrContext(event);

  return {
    client,
    input: {
      kind,
      summary,
      details,
      urgency,
      project,
      ...(herdr ? { herdr } : {}),
      idempotency_key: idempotencyKey,
    },
  };
}

/**
 * Routes `HerdrWatcher` transitions through the unified `InboxStore` + `InboxRouter` pipeline
 * so watched agents receive Layer-0 routing, Layer-1 triage, wake budgets, Unharness/Telegram
 * delivery, and main-session assistant supervision.
 */
export function createHerdrInboxRouterHandler(
  options: HerdrInboxRouterHandlerOptions,
): WatchAlertHandler {
  const now = options.now ?? Date.now;
  const onError =
    options.onError ?? ((msg: string) => process.stderr.write(`[herdr-watcher] ${msg}\n`));

  return async (event) => {
    try {
      const { client, input } = mapHerdrWatchAlertToInboxEvent(event, now());
      const { event: stored, deduplicated } = options.store.record(client, input);
      if (deduplicated) return;
      await options.router.handleEvent(stored);
    } catch (error) {
      onError(
        `Failed to route Herdr alert through InboxRouter: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
}

export interface WithdrawCorrelatedHerdrAttentionOptions {
  readonly groupKey: string;
  readonly questions: Pick<QuestionStore, "withdrawByHerdrGroupKey">;
  readonly policy: Pick<PolicyGate, "withdrawPendingByHerdrGroupKey">;
  readonly events: Pick<SessionEventBus, "emitDurable">;
  readonly supersedePushTag?: (tag: string, previewBody?: string) => void;
  readonly summary?: string;
  readonly now?: () => number;
}

export interface WithdrawCorrelatedHerdrAttentionResult {
  readonly withdrawnQuestions: number;
  readonly withdrawnApprovals: number;
  readonly pushTagSuperseded: string;
}

/**
 * Atomically withdraws any open Unharness questions and pending PolicyGate approvals
 * correlated to a resolved Herdr target, emits durable `withdrawn` resolution events,
 * and supersedes the blocked-agent push notification tag.
 */
export function withdrawCorrelatedHerdrAttention(
  options: WithdrawCorrelatedHerdrAttentionOptions,
): WithdrawCorrelatedHerdrAttentionResult {
  const nowMs = (options.now ?? Date.now)();
  const withdrawnQuestions = options.questions.withdrawByHerdrGroupKey(options.groupKey, nowMs);
  for (const question of withdrawnQuestions) {
    options.events.emitDurable(
      {
        type: "question.resolved",
        sessionId: question.sessionId,
        questionId: question.id,
        status: "withdrawn",
        resolvedBy: "herdr:resolved",
      },
      question.sessionId,
    );
  }

  const withdrawnApprovals = options.policy.withdrawPendingByHerdrGroupKey(options.groupKey, nowMs);
  for (const approval of withdrawnApprovals) {
    options.events.emitDurable(
      {
        type: "approval.resolved",
        sessionId: approval.sessionId,
        approvalId: approval.id,
        decision: "withdrawn",
        resolvedAt: approval.resolvedAt ?? nowMs,
      },
      approval.sessionId,
    );
  }

  const tag = formatHerdrBlockedNotificationTag(options.groupKey);
  options.supersedePushTag?.(tag, options.summary ?? "Blocked Herdr agent resolved at desk");

  return {
    withdrawnQuestions: withdrawnQuestions.length,
    withdrawnApprovals: withdrawnApprovals.length,
    pushTagSuperseded: tag,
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

const DEFAULT_AUTO_WATCH_DWELL_MS = 60_000;
const DEFAULT_AUTO_WATCH_DONE_MIN_WORKING_MS = 300_000;

export interface HerdrWatcherOptions {
  ignoreFocused?: boolean;
  autoWatchBlocked?: boolean;
  autoWatchDone?: boolean;
  autoWatchDwellMs?: number;
  autoWatchDoneMinWorkingMs?: number;
  now?: () => number;
  onAlert?: WatchAlertHandler;
  socketPath?: string;
  coreSocketPath?: string;
  remotePollIntervalMs?: number;
  remoteBackoffMs?: readonly number[];
}

interface PendingAutoDwell {
  timer: ReturnType<typeof setTimeout>;
  agent: HerdrAgentInfo;
  seq: number;
}

interface PendingAutoDoneDwell extends PendingAutoDwell {
  workingDurationSeconds: number;
}

interface EmittedAutoState {
  agent: HerdrAgentInfo;
  seq: number;
}

function resolveAgentCwd(agent: HerdrAgentInfo): string | undefined {
  const cwd = agent.foreground_cwd?.trim() || agent.cwd?.trim();
  return cwd || undefined;
}

function resolveAutoWatchName(agent: HerdrAgentInfo): string {
  const named = agent.name?.trim();
  if (named) return named;
  return agent.runtime === "herdr-core" ? agent.pane_id.trim() : "";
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
  private readonly autoWatchBlocked: boolean;
  private readonly autoWatchDone: boolean;
  private readonly autoWatchDwellMs: number;
  private readonly autoWatchDoneMinWorkingMs: number;
  private readonly now: () => number;
  private readonly remotePollIntervalMs: number;
  private readonly remoteBackoffMs: readonly number[];
  private onAlert?: WatchAlertHandler;
  private readonly alertListeners = new Set<WatchAlertHandler>();
  private socketOverride?: string;
  private socket: net.Socket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private coreSub: HerdrSubscriptionHandle | null = null;
  private coreReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private coreReconnectAttempt = 0;
  private readonly remotePolls = new Map<string, RemotePollState>();
  private readonly pendingAutoDwell = new Map<string, PendingAutoDwell>();
  private readonly emittedAutoBlocked = new Map<string, EmittedAutoState>();
  private readonly workingSinceByPane = new Map<string, number>();
  private readonly pendingAutoDoneDwell = new Map<string, PendingAutoDoneDwell>();
  private readonly emittedAutoDone = new Map<string, EmittedAutoState>();
  private readonly emittedExplicitBlocked = new Map<string, HerdrAgentInfo>();
  private stopped = true;
  private reconnectAttempt = 0;

  constructor(db: Database, client: HerdrClient, options: HerdrWatcherOptions = {}) {
    this.db = db;
    this.client = client;
    this.ignoreFocused = options.ignoreFocused ?? true;
    this.autoWatchBlocked = options.autoWatchBlocked ?? false;
    this.autoWatchDone = options.autoWatchDone ?? false;
    this.autoWatchDwellMs = Math.max(0, options.autoWatchDwellMs ?? DEFAULT_AUTO_WATCH_DWELL_MS);
    this.autoWatchDoneMinWorkingMs = Math.max(
      0,
      options.autoWatchDoneMinWorkingMs ?? DEFAULT_AUTO_WATCH_DONE_MIN_WORKING_MS,
    );
    this.now = options.now ?? Date.now;
    this.remotePollIntervalMs = options.remotePollIntervalMs ?? DEFAULT_REMOTE_POLL_INTERVAL_MS;
    this.remoteBackoffMs =
      options.remoteBackoffMs && options.remoteBackoffMs.length > 0
        ? options.remoteBackoffMs
        : DEFAULT_REMOTE_BACKOFF_MS;
    this.onAlert = options.onAlert;
    this.socketOverride = options.socketPath;
    this.initSchema();
  }

  private get autoWatchEnabled(): boolean {
    return this.autoWatchBlocked || this.autoWatchDone;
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
      const name = assertValidWatchName(raw);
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
    if (this.client.hasLegacyRuntime()) {
      void this.connect();
    }
    if (this.client.hasCoreRuntime() && !this.coreSub) {
      void this.connectCore();
    }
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
          removed += stmt.run(normalizedMachine, assertValidWatchName(raw)).changes;
        }
      }
    } else if (!names || names.length === 0) {
      removed = this.db.prepare("DELETE FROM herdr_watches").run().changes;
    } else {
      const stmt = this.db.prepare("DELETE FROM herdr_watches WHERE machine = '' AND name = ?");
      for (const raw of names) {
        removed += stmt.run(assertValidWatchName(raw)).changes;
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
    const connects: Promise<void>[] = [];
    if (this.client.hasLegacyRuntime()) {
      connects.push(this.connect());
    }
    if (this.client.hasCoreRuntime()) {
      connects.push(this.connectCore());
    }
    await Promise.all(connects);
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
    if (this.coreReconnectTimer) {
      clearTimeout(this.coreReconnectTimer);
      this.coreReconnectTimer = null;
    }
    if (this.coreSub) {
      this.coreSub.close();
      this.coreSub = null;
    }
    for (const state of this.remotePolls.values()) {
      if (state.timer) clearTimeout(state.timer);
    }
    this.remotePolls.clear();
    for (const pending of this.pendingAutoDwell.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingAutoDwell.clear();
    this.emittedAutoBlocked.clear();
    for (const pending of this.pendingAutoDoneDwell.values()) {
      clearTimeout(pending.timer);
    }
    this.pendingAutoDoneDwell.clear();
    this.emittedAutoDone.clear();
    this.emittedExplicitBlocked.clear();
    this.workingSinceByPane.clear();
  }

  private async emitAutoBlocked(paneId: string, seq: number): Promise<WatchAlertEvent | null> {
    const pending = this.pendingAutoDwell.get(paneId);
    if (!pending || pending.seq !== seq) return null;
    this.pendingAutoDwell.delete(paneId);
    if (this.stopped) return null;

    const live = pending.agent;
    const name = resolveAutoWatchName(live);
    if (!name) return null;

    let tail = "";
    try {
      const read = await this.client.readTarget(live.pane_id, { lines: 40 });
      tail = read.text.slice(-2000).trim();
    } catch {
      tail = "";
    }

    if (this.stopped) return null;
    this.emittedAutoBlocked.set(paneId, { agent: live, seq });
    const cwd = resolveAgentCwd(live);
    const event: WatchAlertEvent = {
      machine: "",
      name,
      status: "blocked",
      ...extractAgentAlertMetadata(live),
      paneId: live.pane_id,
      workspaceId: live.workspace_id,
      ...(cwd ? { cwd } : {}),
      tail,
    };
    await this.deliver(event);
    return event;
  }

  private async emitAutoDone(paneId: string, seq: number): Promise<WatchAlertEvent | null> {
    const pending = this.pendingAutoDoneDwell.get(paneId);
    if (!pending || pending.seq !== seq) return null;
    this.pendingAutoDoneDwell.delete(paneId);
    if (this.stopped) return null;

    const live = pending.agent;
    const name = resolveAutoWatchName(live);
    if (!name) return null;

    let tail = "";
    try {
      const read = await this.client.readTarget(live.pane_id, { lines: 40 });
      tail = read.text.slice(-2000).trim();
    } catch {
      tail = "";
    }

    if (this.stopped) return null;
    this.emittedAutoDone.set(paneId, { agent: live, seq });
    const cwd = resolveAgentCwd(live);
    const event: WatchAlertEvent = {
      machine: "",
      name,
      status: "done",
      ...extractAgentAlertMetadata(live),
      paneId: live.pane_id,
      workspaceId: live.workspace_id,
      ...(cwd ? { cwd } : {}),
      workingDurationSeconds: pending.workingDurationSeconds,
      tail,
    };
    await this.deliver(event);
    return event;
  }

  private async reconcileAutoBlocked(
    agents: readonly HerdrAgentInfo[],
    explicitNames: ReadonlySet<string>,
    emitted: WatchAlertEvent[],
  ): Promise<void> {
    const liveByPane = new Map<string, HerdrAgentInfo>();
    for (const agent of agents) {
      if (agent.pane_id) liveByPane.set(agent.pane_id, agent);
    }

    // Cancel or resolve auto-watched panes that disappeared (closed/exited).
    for (const [paneId, pending] of this.pendingAutoDwell) {
      if (!liveByPane.has(paneId)) {
        clearTimeout(pending.timer);
        this.pendingAutoDwell.delete(paneId);
      }
    }
    for (const [paneId, prev] of this.emittedAutoBlocked) {
      if (!liveByPane.has(paneId)) {
        this.emittedAutoBlocked.delete(paneId);
        const name = resolveAutoWatchName(prev.agent);
        if (name) {
          const event: WatchAlertEvent = {
            machine: "",
            name,
            status: "resolved",
            paneId: prev.agent.pane_id,
            workspaceId: prev.agent.workspace_id,
          };
          emitted.push(event);
          await this.deliver(event);
        }
      }
    }

    for (const live of agents) {
      const name = resolveAutoWatchName(live);
      const paneId = live.pane_id;
      if (!name || !paneId) continue;
      if (explicitNames.has(name) || explicitNames.has(paneId)) continue;

      const isBlockedUnfocused =
        live.agent_status === "blocked" &&
        (!this.ignoreFocused || !live.focused) &&
        !hasWorkingLiveParent(live, liveByPane);
      const seq = live.state_change_seq ?? 0;

      if (isBlockedUnfocused) {
        const alreadyEmitted = this.emittedAutoBlocked.get(paneId);
        if (alreadyEmitted && alreadyEmitted.seq === seq) continue;

        const existingPending = this.pendingAutoDwell.get(paneId);
        if (existingPending && existingPending.seq === seq) {
          existingPending.agent = live;
          continue;
        }
        if (existingPending) {
          clearTimeout(existingPending.timer);
          this.pendingAutoDwell.delete(paneId);
        }

        if (this.autoWatchDwellMs === 0) {
          this.pendingAutoDwell.set(paneId, {
            timer: setTimeout(() => {}, 0),
            agent: live,
            seq,
          });
          const pending = this.pendingAutoDwell.get(paneId);
          if (pending) clearTimeout(pending.timer);
          const fired = await this.emitAutoBlocked(paneId, seq);
          if (fired) emitted.push(fired);
          continue;
        }

        const timer = setTimeout(() => {
          void this.emitAutoBlocked(paneId, seq);
        }, this.autoWatchDwellMs);
        timer.unref?.();
        this.pendingAutoDwell.set(paneId, { timer, agent: live, seq });
      } else {
        const pending = this.pendingAutoDwell.get(paneId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingAutoDwell.delete(paneId);
        }
        const prev = this.emittedAutoBlocked.get(paneId);
        if (prev) {
          this.emittedAutoBlocked.delete(paneId);
          const event: WatchAlertEvent = {
            machine: "",
            name,
            status: "resolved",
            paneId: live.pane_id,
            workspaceId: live.workspace_id,
          };
          emitted.push(event);
          await this.deliver(event);
        }
      }
    }
  }

  private async reconcileAutoDone(
    agents: readonly HerdrAgentInfo[],
    explicitNames: ReadonlySet<string>,
    emitted: WatchAlertEvent[],
  ): Promise<void> {
    const liveByPane = new Map<string, HerdrAgentInfo>();
    for (const agent of agents) {
      if (agent.pane_id) liveByPane.set(agent.pane_id, agent);
    }

    for (const paneId of this.workingSinceByPane.keys()) {
      if (!liveByPane.has(paneId)) {
        this.workingSinceByPane.delete(paneId);
      }
    }
    for (const [paneId, pending] of this.pendingAutoDoneDwell) {
      if (!liveByPane.has(paneId)) {
        clearTimeout(pending.timer);
        this.pendingAutoDoneDwell.delete(paneId);
      }
    }
    for (const paneId of this.emittedAutoDone.keys()) {
      if (!liveByPane.has(paneId)) {
        this.emittedAutoDone.delete(paneId);
      }
    }

    const nowMs = this.now();
    for (const live of agents) {
      const name = resolveAutoWatchName(live);
      const paneId = live.pane_id;
      if (!name || !paneId) continue;

      if (explicitNames.has(name) || explicitNames.has(paneId)) {
        this.workingSinceByPane.delete(paneId);
        const pending = this.pendingAutoDoneDwell.get(paneId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingAutoDoneDwell.delete(paneId);
        }
        this.emittedAutoDone.delete(paneId);
        continue;
      }

      if (live.agent_status === "working") {
        if (!this.workingSinceByPane.has(paneId)) {
          this.workingSinceByPane.set(paneId, nowMs);
        }
        const pending = this.pendingAutoDoneDwell.get(paneId);
        if (pending) {
          clearTimeout(pending.timer);
          this.pendingAutoDoneDwell.delete(paneId);
        }
        this.emittedAutoDone.delete(paneId);
        continue;
      }

      if (live.agent_status === "done") {
        const isDoneUnfocused = !this.ignoreFocused || !live.focused;
        const seq = live.state_change_seq ?? 0;

        if (!isDoneUnfocused) {
          this.workingSinceByPane.delete(paneId);
          const pending = this.pendingAutoDoneDwell.get(paneId);
          if (pending) {
            clearTimeout(pending.timer);
            this.pendingAutoDoneDwell.delete(paneId);
          }
          continue;
        }

        const alreadyEmitted = this.emittedAutoDone.get(paneId);
        if (alreadyEmitted && alreadyEmitted.seq === seq) {
          this.workingSinceByPane.delete(paneId);
          continue;
        }

        const existingPending = this.pendingAutoDoneDwell.get(paneId);
        if (existingPending && existingPending.seq === seq) {
          existingPending.agent = live;
          this.workingSinceByPane.delete(paneId);
          continue;
        }

        const workingSince = this.workingSinceByPane.get(paneId);
        this.workingSinceByPane.delete(paneId);
        if (workingSince === undefined) {
          if (existingPending) {
            clearTimeout(existingPending.timer);
            this.pendingAutoDoneDwell.delete(paneId);
          }
          continue;
        }

        const workingMs = Math.max(0, nowMs - workingSince);
        if (workingMs < this.autoWatchDoneMinWorkingMs) {
          if (existingPending) {
            clearTimeout(existingPending.timer);
            this.pendingAutoDoneDwell.delete(paneId);
          }
          continue;
        }

        if (existingPending) {
          clearTimeout(existingPending.timer);
          this.pendingAutoDoneDwell.delete(paneId);
        }

        const workingDurationSeconds = Math.floor(workingMs / 1000);
        if (this.autoWatchDwellMs === 0) {
          this.pendingAutoDoneDwell.set(paneId, {
            timer: setTimeout(() => {}, 0),
            agent: live,
            seq,
            workingDurationSeconds,
          });
          const pending = this.pendingAutoDoneDwell.get(paneId);
          if (pending) clearTimeout(pending.timer);
          const fired = await this.emitAutoDone(paneId, seq);
          if (fired) emitted.push(fired);
          continue;
        }

        const timer = setTimeout(() => {
          void this.emitAutoDone(paneId, seq);
        }, this.autoWatchDwellMs);
        timer.unref?.();
        this.pendingAutoDoneDwell.set(paneId, {
          timer,
          agent: live,
          seq,
          workingDurationSeconds,
        });
        continue;
      }

      // Any non-working, non-done state breaks continuous working duration.
      this.workingSinceByPane.delete(paneId);
      const pending = this.pendingAutoDoneDwell.get(paneId);
      if (pending) {
        clearTimeout(pending.timer);
        this.pendingAutoDoneDwell.delete(paneId);
      }
      this.emittedAutoDone.delete(paneId);
    }
  }

  /** Evaluates current live agents against persisted watches for one machine and emits alerts cleanly. */
  async reconcile(
    agentsOverride?: readonly HerdrAgentInfo[],
    machine = "",
  ): Promise<WatchAlertEvent[]> {
    const normalizedMachine = this.client.assertAllowedMachine(machine);
    const watches = this.list(normalizedMachine);
    const runAuto = this.autoWatchEnabled && normalizedMachine === "";
    if (watches.length === 0 && !runAuto) return [];

    let agents: readonly HerdrAgentInfo[];
    try {
      agents = agentsOverride ?? (await this.client.listAgents(normalizedMachine || undefined));
    } catch {
      return [];
    }

    const byKey = new Map<string, HerdrAgentInfo>();
    for (const a of agents) {
      if (a.name) byKey.set(a.name, a);
      if (a.pane_id) byKey.set(a.pane_id, a);
    }

    const emitted: WatchAlertEvent[] = [];
    for (const entry of watches) {
      const explicitKey = `${normalizedMachine}:${entry.name}`;
      const live =
        byKey.get(entry.name) ??
        (normalizedMachine ? byKey.get(`${normalizedMachine}/${entry.name}`) : undefined);
      if (!live) {
        const prevBlocked = this.emittedExplicitBlocked.get(explicitKey);
        if (prevBlocked) {
          this.emittedExplicitBlocked.delete(explicitKey);
          const resolvedEvent: WatchAlertEvent = {
            machine: normalizedMachine,
            name: entry.name,
            status: "resolved",
            paneId: prevBlocked.pane_id,
            workspaceId: prevBlocked.workspace_id,
          };
          emitted.push(resolvedEvent);
          await this.deliver(resolvedEvent);
        }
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

      const isExplicitBlockedUnfocused =
        live.agent_status === "blocked" && (!this.ignoreFocused || !live.focused);
      if (!isExplicitBlockedUnfocused) {
        const prevBlocked = this.emittedExplicitBlocked.get(explicitKey);
        if (prevBlocked) {
          this.emittedExplicitBlocked.delete(explicitKey);
          const resolvedEvent: WatchAlertEvent = {
            machine: normalizedMachine,
            name: entry.name,
            status: "resolved",
            paneId: live.pane_id,
            workspaceId: live.workspace_id,
          };
          emitted.push(resolvedEvent);
          await this.deliver(resolvedEvent);
        }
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
        if (live.agent_status === "blocked") {
          this.emittedExplicitBlocked.set(explicitKey, live);
        }
      }

      const cwd = resolveAgentCwd(live);
      const event: WatchAlertEvent = {
        machine: normalizedMachine,
        name: entry.name,
        status: live.agent_status,
        ...extractAgentAlertMetadata(live),
        paneId: live.pane_id,
        workspaceId: live.workspace_id,
        ...(cwd ? { cwd } : {}),
        tail,
      };
      emitted.push(event);
      await this.deliver(event);
    }

    if (runAuto) {
      const explicitNames = new Set(watches.map((w) => w.name));
      if (this.autoWatchBlocked) {
        await this.reconcileAutoBlocked(agents, explicitNames, emitted);
      }
      if (this.autoWatchDone) {
        await this.reconcileAutoDone(agents, explicitNames, emitted);
      }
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
    const status = await this.client.serverStatus("herdr");
    return status.running && status.socket ? status.socket : null;
  }

  private scheduleCoreReconnect(): void {
    if (this.stopped || this.coreReconnectTimer || !this.client.hasCoreRuntime()) return;
    const delay =
      RECONNECT_DELAYS_MS[Math.min(this.coreReconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ??
      5_000;
    this.coreReconnectAttempt++;
    this.coreReconnectTimer = setTimeout(() => {
      this.coreReconnectTimer = null;
      void this.connectCore();
    }, delay);
    this.coreReconnectTimer.unref?.();
  }

  private async connectCore(): Promise<void> {
    if (this.stopped || this.coreSub || !this.client.hasCoreRuntime()) return;
    try {
      const sub = await this.client.subscribeCore({
        onEvent: (event) => {
          if (this.stopped) return;
          if (event.type === "missed") {
            void this.reconcile(undefined, "");
            for (const remoteMachine of this.activeRemoteMachines()) {
              void this.reconcile(undefined, remoteMachine);
            }
            return;
          }
          if (!event.machine) {
            void this.reconcile(undefined, "");
          } else if (this.hasWatchesForMachine(event.machine)) {
            void this.reconcile(undefined, event.machine);
          }
        },
        onClose: () => {
          if (this.coreSub === sub) {
            this.coreSub = null;
          }
          this.scheduleCoreReconnect();
        },
      });
      if (this.stopped) {
        sub.close();
        return;
      }
      this.coreSub = sub;
      this.coreReconnectAttempt = 0;
      void this.reconcile(undefined, "");
    } catch {
      this.scheduleCoreReconnect();
    }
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
    if (watchedNames.size > 0 || this.autoWatchEnabled) {
      try {
        const live = await this.client.listAgents(undefined, "herdr");
        paneIds = this.autoWatchEnabled
          ? live.filter((a) => Boolean(a.pane_id)).map((a) => a.pane_id)
          : live.filter((a) => a.name && watchedNames.has(a.name)).map((a) => a.pane_id);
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
        ...(this.autoWatchEnabled
          ? [{ type: "pane.focused" }, { type: "tab.focused" }, { type: "workspace.focused" }]
          : []),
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
          if (
            msg.event === "pane.agent_detected" &&
            (this.list("").length > 0 || this.autoWatchEnabled)
          ) {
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
