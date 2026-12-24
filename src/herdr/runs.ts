import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { type McpToolResultEvent, stripMcpProvenance } from "../mcp/bridge.ts";
import type { Fleet, FleetHostNode, FleetNode } from "./fleet.ts";
import { terminalId } from "./fleet.ts";

/** `supervision.keepalive` maximums bounding any run's keepalive budget. */
export interface KeepaliveLimits {
  readonly maxActions: number;
  readonly maxHours: number;
}

/** `supervision.run_templates.<name>`: the operator's fixed wording for one kind of dispatch. */
export interface RunTemplate {
  readonly host: string;
  readonly kind?: "pi" | "claude" | "codex";
  readonly role: "supervisor" | "worker" | "verifier" | "reviewer";
  readonly prompt: string;
  readonly use_primary_checkout?: boolean;
}

export interface RunBudget {
  readonly maxActions: number;
  readonly actionsUsed: number;
  readonly expiresAt: number;
}

export interface RunRecord {
  readonly id: string;
  readonly host: string;
  /** Root terminal ID (without machine prefix), e.g. `t7`. */
  readonly root: string;
  readonly rootName: string | null;
  readonly kind: string | null;
  readonly role: string | null;
  readonly cwd: string | null;
  /** `herdr_agent_start` arguments including the prompt; null for adopted runs. */
  readonly launchArgs: Readonly<Record<string, unknown>> | null;
  readonly startedAt: number;
  readonly budget: RunBudget | null;
  readonly closedAt: number | null;
  readonly closeReason: "gone" | "operator" | null;
}

interface RunRow {
  id: string;
  host: string;
  root: string;
  root_name: string | null;
  kind: string | null;
  role: string | null;
  cwd: string | null;
  launch_args: string | null;
  started_at: number;
  max_actions: number | null;
  actions_used: number;
  expires_at: number | null;
  members: string;
  closed_at: number | null;
  close_reason: "gone" | "operator" | null;
}

export const START_TOOL = "herdr_agent_start";

function rowToRecord(row: RunRow): RunRecord {
  return {
    id: row.id,
    host: row.host,
    root: row.root,
    rootName: row.root_name,
    kind: row.kind,
    role: row.role,
    cwd: row.cwd,
    launchArgs: row.launch_args ? (JSON.parse(row.launch_args) as Record<string, unknown>) : null,
    startedAt: row.started_at,
    budget:
      row.max_actions !== null && row.expires_at !== null
        ? { maxActions: row.max_actions, actionsUsed: row.actions_used, expiresAt: row.expires_at }
        : null,
    closedAt: row.closed_at,
    closeReason: row.close_reason,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function generateRunId(): string {
  return `run-${randomBytes(4).toString("hex")}`;
}

/** Refusal reason for a `keepalive` argument, or null when absent or within limits. */
export function checkKeepalive(
  args: Record<string, unknown>,
  limits: KeepaliveLimits,
): string | null {
  const keepalive = args.keepalive;
  if (keepalive === undefined) return null;
  if (!isRecord(keepalive)) return "keepalive must be an object with max_actions and hours.";
  const { max_actions: maxActions, hours } = keepalive;
  if (typeof maxActions !== "number" || !Number.isInteger(maxActions) || maxActions < 1) {
    return "keepalive.max_actions must be a positive integer.";
  }
  if (typeof hours !== "number" || !Number.isFinite(hours) || hours <= 0) {
    return "keepalive.hours must be a positive number.";
  }
  if (maxActions > limits.maxActions || hours > limits.maxHours) {
    return `keepalive budget ${maxActions} actions/${hours}h exceeds supervision.keepalive maximums (${limits.maxActions} actions/${limits.maxHours}h).`;
  }
  const labels = isRecord(args.labels) ? args.labels : {};
  if (typeof labels.run !== "string" || !labels.run) {
    return "keepalive requires labels.run.";
  }
  return null;
}

/** Approval text for a `keepalive` argument, e.g. `keepalive 10 actions/2h`. */
export function formatKeepalive(value: unknown): string | null {
  if (!isRecord(value)) return null;
  return `keepalive ${String(value.max_actions ?? "?")} actions/${String(value.hours ?? "?")}h`;
}

export interface RecordStartInput {
  readonly host: string;
  readonly restricted: boolean;
  readonly args: Readonly<Record<string, unknown>>;
  readonly result: {
    readonly name?: string;
    readonly kind?: string;
    readonly paneId?: string;
    readonly worktreePath?: string;
  };
}

/** Durable run records in `app.sqlite`. */
export class RunStore {
  private readonly db: Database;
  private readonly now: () => number;

  constructor(db: Database, options: { readonly now?: () => number } = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS herdr_runs (
        id TEXT PRIMARY KEY,
        host TEXT NOT NULL,
        root TEXT NOT NULL,
        root_name TEXT,
        kind TEXT,
        role TEXT,
        cwd TEXT,
        launch_args TEXT,
        started_at INTEGER NOT NULL,
        max_actions INTEGER,
        actions_used INTEGER NOT NULL DEFAULT 0,
        expires_at INTEGER,
        members TEXT NOT NULL DEFAULT '[]',
        closed_at INTEGER,
        close_reason TEXT
      )
    `);
  }

  /**
   * Stores the run for an approved `herdr_agent_start` carrying `labels.run`. A start whose
   * run ID is already recorded (a worker joining its supervisor's run) adds nothing.
   */
  recordStart(input: RecordStartInput): RunRecord | null {
    const labels = isRecord(input.args.labels) ? input.args.labels : {};
    const runId = typeof labels.run === "string" ? labels.run : "";
    if (!runId) return null;
    const keepalive = isRecord(input.args.keepalive) ? input.args.keepalive : null;
    const startedAt = this.now();
    const budget =
      keepalive && !input.restricted
        ? {
            maxActions: Number(keepalive.max_actions),
            expiresAt: startedAt + Math.round(Number(keepalive.hours) * 3_600_000),
          }
        : null;
    const rootName =
      input.result.name ?? (typeof input.args.name === "string" ? input.args.name : null);
    const root = input.result.paneId ? terminalId(input.result.paneId) : (rootName ?? "");
    if (!root) return null;
    const changes = this.db
      .prepare(
        `INSERT OR IGNORE INTO herdr_runs
           (id, host, root, root_name, kind, role, cwd, launch_args, started_at, max_actions, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        runId,
        input.host,
        root,
        rootName,
        input.result.kind ?? (typeof input.args.kind === "string" ? input.args.kind : null),
        typeof labels.role === "string" ? labels.role : null,
        input.result.worktreePath ?? (typeof input.args.cwd === "string" ? input.args.cwd : null),
        JSON.stringify(input.args),
        startedAt,
        budget?.maxActions ?? null,
        budget?.expiresAt ?? null,
      ).changes;
    return changes === 1 ? this.get(runId) : null;
  }

  /** Records a bridged `herdr_agent_start` (host = MCP server) from its untrusted result text. */
  recordToolResult(event: McpToolResultEvent): RunRecord | null {
    if (event.rawToolName !== START_TOOL) return null;
    const { text } = event;
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(stripMcpProvenance(text));
    } catch {
      parsed = null;
    }
    const result = isRecord(parsed) ? parsed : {};
    const str = (value: unknown, max: number) =>
      typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
    return this.recordStart({
      host: event.serverName,
      restricted: event.restricted,
      args: event.args,
      result: {
        name: str(result.name, 32),
        kind: str(result.kind, 16),
        paneId: str(result.paneId, 96),
        worktreePath: str(result.worktreePath, 512),
      },
    });
  }

  adopt(input: {
    readonly id: string;
    readonly host: string;
    readonly root: string;
    readonly rootName: string | null;
    readonly kind: string | null;
    readonly role: string | null;
    readonly budget: { readonly maxActions: number; readonly durationMs: number } | null;
  }): RunRecord {
    const startedAt = this.now();
    this.db
      .prepare(
        `INSERT INTO herdr_runs
           (id, host, root, root_name, kind, role, started_at, max_actions, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.host,
        input.root,
        input.rootName,
        input.kind,
        input.role,
        startedAt,
        input.budget?.maxActions ?? null,
        input.budget ? startedAt + input.budget.durationMs : null,
      );
    return this.get(input.id) as RunRecord;
  }

  get(id: string): RunRecord | null {
    const row = this.db.prepare("SELECT * FROM herdr_runs WHERE id = ?").get(id) as RunRow | null;
    return row ? rowToRecord(row) : null;
  }

  listOpen(): RunRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM herdr_runs WHERE closed_at IS NULL ORDER BY started_at ASC")
        .all() as RunRow[]
    ).map(rowToRecord);
  }

  findOpenByRoot(host: string, root: string): RunRecord | null {
    const row = this.db
      .prepare(
        "SELECT * FROM herdr_runs WHERE closed_at IS NULL AND lower(host) = lower(?) AND root = ?",
      )
      .get(host, root) as RunRow | null;
    return row ? rowToRecord(row) : null;
  }

  members(id: string): string[] {
    const row = this.db.prepare("SELECT members FROM herdr_runs WHERE id = ?").get(id) as {
      members: string;
    } | null;
    return row ? (JSON.parse(row.members) as string[]) : [];
  }

  setMembers(id: string, members: readonly string[]): void {
    this.db
      .prepare("UPDATE herdr_runs SET members = ? WHERE id = ?")
      .run(JSON.stringify([...members].sort()), id);
  }

  close(id: string, reason: "gone" | "operator"): RunRecord | null {
    this.db
      .prepare(
        "UPDATE herdr_runs SET closed_at = ?, close_reason = ? WHERE id = ? AND closed_at IS NULL",
      )
      .run(this.now(), reason, id);
    return this.get(id);
  }
}

export interface RunView {
  readonly run: RunRecord;
  /** Root agent status, `gone` when absent, or `unknown` when its host is unreachable or absent. */
  readonly rootState: string;
  readonly descendants: Readonly<Record<string, number>>;
  readonly bl: readonly string[];
}

function flattenNodes(nodes: readonly FleetNode[]): FleetNode[] {
  return nodes.flatMap((n) => [n, ...flattenNodes(n.children)]);
}

function nodeTerminal(node: FleetNode): string {
  return node.id.slice(node.id.indexOf("/") + 1);
}

/** Matches by terminal ID, or by agent name for a bridged start whose result had no pane ID. */
function findRoot(nodes: readonly FleetNode[], run: RunRecord): FleetNode | undefined {
  return run.root === run.rootName
    ? nodes.find((n) => n.name === run.rootName)
    : nodes.find((n) => nodeTerminal(n) === run.root);
}

/**
 * Joins one open run with its host's fleet tree: the root node, and descendants as the
 * root's subtree, agents labelled with the run ID, and members seen before.
 */
function viewRun(
  run: RunRecord,
  host: FleetHostNode | undefined,
  knownMembers: readonly string[],
): { view: RunView; members: string[] | null; gone: boolean } {
  if (!host || host.unreachable) {
    return {
      view: { run, rootState: "unknown", descendants: {}, bl: [] },
      members: null,
      gone: false,
    };
  }
  const all = flattenNodes(host.agents);
  const root = findRoot(all, run);
  const byTerminal = new Map(all.map((n) => [nodeTerminal(n), n]));
  const descendants = new Map<string, FleetNode>();
  if (root) for (const n of flattenNodes(root.children)) descendants.set(nodeTerminal(n), n);
  for (const n of all) if (n.run === run.id && n !== root) descendants.set(nodeTerminal(n), n);
  for (const member of knownMembers) {
    const n = byTerminal.get(member);
    if (n && n !== root) descendants.set(member, n);
  }
  const counts: Record<string, number> = {};
  for (const n of descendants.values()) counts[n.status] = (counts[n.status] ?? 0) + 1;
  const bl = [
    ...new Set([root, ...descendants.values()].flatMap((n) => (n?.bl ? [n.bl] : []))),
  ].sort();
  const members = [...new Set([...knownMembers, ...descendants.keys()])];
  return {
    view: { run, rootState: root ? root.status : "gone", descendants: counts, bl },
    members,
    gone: !root && descendants.size === 0,
  };
}

export interface Runs {
  readonly store: RunStore;
  /** Proposes `herdr_agent_start` from a template; returns the approval reply text. */
  dispatch(template: string, cwd: string, args: string, sessionId?: string): Promise<string>;
  /** Records a run for a live agent the operator launched directly. */
  adopt(target: string, durationMs: number | null): Promise<RunRecord>;
  /** Open runs joined with the fleet; closes runs whose root and descendants are gone. */
  list(): Promise<RunView[]>;
  close(id: string): RunRecord;
}

export interface RunsOptions {
  readonly store: RunStore;
  readonly fleet: Fleet | null;
  readonly templates: Readonly<Record<string, RunTemplate>>;
  readonly limits: KeepaliveLimits;
  /** Resolves the `herdr_agent_start` tool for a fleet host, or null when none exists. */
  readonly startToolFor: (host: string) => { toolName: string; machine?: string } | null;
  /** Requests Tier-2 approval for a call; returns the reply text naming the approval or refusal. */
  readonly propose: (
    toolName: string,
    args: Record<string, unknown>,
    sessionId?: string,
  ) => Promise<string>;
  readonly generateId?: () => string;
}

export function createRuns(options: RunsOptions): Runs {
  const { store, fleet } = options;
  const generateId = options.generateId ?? generateRunId;
  return {
    store,
    async dispatch(templateName, cwd, rawArgs, sessionId) {
      const template = options.templates[templateName];
      if (!template) {
        const known = Object.keys(options.templates);
        throw new Error(
          `Unknown run template "${templateName}"${known.length > 0 ? ` (available: ${known.join(", ")})` : " (none configured in supervision.run_templates)"}.`,
        );
      }
      const tool = options.startToolFor(template.host);
      if (!tool) {
        throw new Error(
          `Run template "${templateName}" names host "${template.host}", which has no herdr_agent_start.`,
        );
      }
      const prompt = template.prompt.replaceAll("{args}", rawArgs.trim());
      if (prompt.length > 8000) throw new Error("Dispatch prompt exceeds 8000 characters.");
      const runId = generateId();
      const args: Record<string, unknown> = {
        name: `${templateName}-${runId.slice(runId.lastIndexOf("-") + 1)}`,
        ...(template.kind ? { kind: template.kind } : {}),
        cwd,
        prompt,
        ...(template.use_primary_checkout ? { use_primary_checkout: true } : {}),
        labels: { role: template.role, run: runId },
        ...(tool.machine ? { machine: tool.machine } : {}),
      };
      return options.propose(tool.toolName, args, sessionId);
    },
    async adopt(target, durationMs) {
      if (!fleet)
        throw new Error("No fleet hosts: enable Herdr or bridge a host exposing herdr_snapshot.");
      const raw = target.trim();
      const slash = raw.indexOf("/");
      const hostName = slash === -1 ? "local" : raw.slice(0, slash);
      const terminal = slash === -1 ? raw : raw.slice(slash + 1);
      if (!terminal) throw new Error("Usage: `/run adopt <host/terminal> [duration]`.");
      const status = await fleet.query({ host: hostName });
      const host = status.hosts[0];
      if (!host || host.unreachable) {
        throw new Error(
          `Host "${hostName}" is unreachable${host?.error ? `: ${host.error}` : ""}.`,
        );
      }
      const node = flattenNodes(host.agents).find(
        (n) => nodeTerminal(n).toLowerCase() === terminal.toLowerCase() || n.name === terminal,
      );
      if (!node) throw new Error(`\`${host.host}/${terminal}\` is not a live agent.`);
      const root = nodeTerminal(node);
      const existing = store.findOpenByRoot(host.host, root);
      if (existing) throw new Error(`\`${host.host}/${root}\` is already run \`${existing.id}\`.`);
      const maxMs = options.limits.maxHours * 3_600_000;
      if (durationMs !== null && durationMs > maxMs) {
        throw new Error(
          `Adopt duration exceeds supervision.keepalive.max_hours (${options.limits.maxHours}h).`,
        );
      }
      const id = node.run && !store.get(node.run) ? node.run : generateId();
      return store.adopt({
        id,
        host: host.host,
        root,
        rootName: node.name,
        kind: node.kind,
        role: node.role ?? null,
        budget:
          durationMs !== null && !host.restricted
            ? { maxActions: options.limits.maxActions, durationMs }
            : null,
      });
    },
    async list() {
      const open = store.listOpen();
      if (open.length === 0) return [];
      const status = fleet ? await fleet.query() : { hosts: [] };
      const views: RunView[] = [];
      for (const run of open) {
        const host = status.hosts.find((h) => h.host.toLowerCase() === run.host.toLowerCase());
        const known = store.members(run.id);
        const { view, members, gone } = viewRun(run, host, known);
        if (gone) {
          store.close(run.id, "gone");
          continue;
        }
        if (members && members.length !== known.length) store.setMembers(run.id, members);
        views.push(view);
      }
      return views;
    },
    close(id) {
      const run = store.get(id);
      if (!run) throw new Error(`Unknown run \`${id}\`.`);
      if (run.closedAt !== null) throw new Error(`Run \`${id}\` is already closed.`);
      return store.close(id, "operator") as RunRecord;
    },
  };
}

/** Compact Markdown list for `/runs`. */
export function formatRunsList(views: readonly RunView[], now = Date.now()): string {
  if (views.length === 0) return "**Runs**\n\nNo open runs.";
  const lines = ["**Runs**", ""];
  for (const { run, rootState, descendants, bl } of views) {
    const counts = Object.entries(descendants)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([status, n]) => `${n} ${status}`);
    const total = Object.values(descendants).reduce((sum, n) => sum + n, 0);
    const budget = run.budget
      ? run.budget.expiresAt <= now
        ? "budget expired"
        : `budget ${Math.max(0, run.budget.maxActions - run.budget.actionsUsed)}/${run.budget.maxActions} actions, ${formatRemaining(run.budget.expiresAt - now)} left`
      : "no budget";
    const parts = [
      `\`${run.id}\``,
      `\`${run.host}/${run.root}\`${run.role && run.role !== "agent" ? ` ${run.role}` : ""} ${rootState}`,
      total > 0 ? `${total} descendant${total === 1 ? "" : "s"} (${counts.join(", ")})` : null,
      bl.length > 0 ? bl.join(", ") : null,
      budget,
      run.launchArgs ? null : "adopted",
    ];
    lines.push(`- ${parts.filter((p): p is string => Boolean(p)).join(" · ")}`);
  }
  return lines.join("\n");
}

function formatRemaining(ms: number): string {
  const minutes = Math.ceil(ms / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
}
