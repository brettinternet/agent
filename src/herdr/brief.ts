import type { Database } from "bun:sqlite";
import type { SupervisionMode } from "../inbox/presence.ts";
import { buildHerdrFocusUrl, redactInboxText } from "../inbox/store.ts";
import { type FleetAttentionEntry, supervisedNodeIds } from "./attention.ts";
import {
  type Fleet,
  type FleetHostNode,
  type FleetNode,
  type FleetStatus,
  formatAgentIdentity,
  formatAttentionLine,
} from "./fleet.ts";
import type { RunPeriodReport, RunReporter } from "./run-report.ts";
import { flattenNodes, formatRunCwd, formatRunTarget } from "./runs.ts";

export const DEFAULT_BRIEF_MIN_AWAY_MINUTES = 15;

const LOG_RETENTION_MS = 30 * 24 * 3_600_000;
/** `/brief` with no earlier brief covers at most this long. */
const FIRST_BRIEF_WINDOW_MS = 24 * 3_600_000;
const MAX_RELAYED_LINES = 10;

export interface ReturnBriefResult {
  /** Markdown card for the operator channel. */
  readonly text: string;
  /** One-line desktop notice body. */
  readonly summary: string;
  readonly since: number;
  readonly until: number;
  /** False when the period held no decisions and no agent changed state. */
  readonly eventful: boolean;
}

export interface ReturnBriefOptions {
  readonly db: Database;
  readonly fleet?: (Pick<Fleet, "query"> & Partial<Pick<Fleet, "attention" | "machineFor">>) | null;
  /** Runs that started, stopped, or closed in the period. */
  readonly runs?: Pick<RunReporter, "periodReports"> | null;
  readonly herdrFocusBaseUrl?: string;
  readonly minAwayMinutes?: number;
  readonly now?: () => number;
}

interface AuditGroup {
  effect: string;
  /** `rule:<id>` or `grant:<id>`. */
  decidedBy: string | null;
  count: number;
  at: number;
  machine: string;
  agent: string | null;
  terminal: string | null;
  tool: string;
  preview: string;
}

interface RelayedItem {
  readonly at: number;
  readonly who: string;
  readonly what: string;
  readonly outcome: string;
}

interface KeepaliveGroup {
  action: string;
  ok: boolean;
  count: number;
  at: number;
  target: string;
}

const STATE_WORDS: Record<string, string> = { done: "finished" };

function hasTable(db: Database, name: string): boolean {
  return Boolean(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name),
  );
}

function formatSpan(ms: number): string {
  const minutes = Math.max(0, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${hours}h${rest}m` : `${hours}h`;
}

function code(text: string): string {
  return `\`${text.replaceAll("`", "'")}\``;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/**
 * Composes the return brief from stored records only (autopilot audit, broker rows, keepalive
 * audit, and a fleet snapshot); it never calls a model. Tracks supervision mode changes in
 * `supervision_mode_log` so it can tell how long the operator was away and which modes the
 * period covered.
 */
export class ReturnBrief {
  private readonly db: Database;
  private readonly fleet:
    | (Pick<Fleet, "query"> & Partial<Pick<Fleet, "attention" | "machineFor">>)
    | null;
  private readonly runs: Pick<RunReporter, "periodReports"> | null;
  private readonly herdrFocusBaseUrl?: string;
  private readonly minAwayMs: number;
  private readonly now: () => number;

  constructor(options: ReturnBriefOptions) {
    this.db = options.db;
    this.fleet = options.fleet ?? null;
    this.runs = options.runs ?? null;
    this.herdrFocusBaseUrl = options.herdrFocusBaseUrl;
    this.minAwayMs = (options.minAwayMinutes ?? DEFAULT_BRIEF_MIN_AWAY_MINUTES) * 60_000;
    this.now = options.now ?? Date.now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS supervision_mode_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        mode TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS return_brief_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        last_brief_at INTEGER NOT NULL
      );
    `);
  }

  /** Records the effective mode at startup when it differs from the last logged one. */
  observeMode(mode: SupervisionMode): void {
    const last = this.db
      .prepare("SELECT mode FROM supervision_mode_log ORDER BY id DESC LIMIT 1")
      .get() as { mode: string } | null;
    if (last?.mode !== mode) this.logMode(mode, this.now());
  }

  /**
   * Logs a mode change. On a return to `desk` after at least `brief_min_away_minutes` away,
   * returns the brief for the time away (from the later of the departure and the last brief),
   * or null when nothing happened.
   */
  async handleModeChange(
    from: SupervisionMode,
    to: SupervisionMode,
  ): Promise<ReturnBriefResult | null> {
    if (from === to) return null;
    const nowMs = this.now();
    const id = this.logMode(to, nowMs);
    if (to !== "desk" || from === "desk") return null;
    const prevDesk = this.db
      .prepare("SELECT MAX(id) AS id FROM supervision_mode_log WHERE mode = 'desk' AND id < ?")
      .get(id) as { id: number | null };
    const away = this.db
      .prepare("SELECT MIN(at) AS at FROM supervision_mode_log WHERE id > ? AND id < ?")
      .get(prevDesk.id ?? 0, id) as { at: number | null };
    if (away.at === null || nowMs - away.at < this.minAwayMs) return null;
    const since = Math.max(away.at, this.lastBriefAt() ?? 0);
    const { result: brief, attentionIds } = await this.composeWithAttention(since, nowMs);
    if (!brief.eventful) return null;
    this.fleet?.attention?.markNotified(attentionIds);
    this.markBriefed(nowMs);
    return brief;
  }

  /** `/brief`: the brief since the previous one (or the last 24 hours), always returned. */
  async onDemand(): Promise<ReturnBriefResult> {
    const nowMs = this.now();
    const { result: brief, attentionIds } = await this.composeWithAttention(
      this.lastBriefAt() ?? nowMs - FIRST_BRIEF_WINDOW_MS,
      nowMs,
    );
    this.fleet?.attention?.markNotified(attentionIds);
    this.markBriefed(nowMs);
    return brief;
  }

  private logMode(mode: SupervisionMode, at: number): number {
    this.db.prepare("DELETE FROM supervision_mode_log WHERE at < ?").run(at - LOG_RETENTION_MS);
    return Number(
      this.db.prepare("INSERT INTO supervision_mode_log (at, mode) VALUES (?, ?)").run(at, mode)
        .lastInsertRowid,
    );
  }

  private lastBriefAt(): number | null {
    const row = this.db
      .prepare("SELECT last_brief_at FROM return_brief_state WHERE id = 1")
      .get() as { last_brief_at: number } | null;
    return row?.last_brief_at ?? null;
  }

  private markBriefed(at: number): void {
    this.db
      .prepare(
        `INSERT INTO return_brief_state (id, last_brief_at) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET last_brief_at = excluded.last_brief_at`,
      )
      .run(at);
  }

  private modesCovered(since: number, until: number): string[] {
    const start = this.db
      .prepare("SELECT mode FROM supervision_mode_log WHERE at <= ? ORDER BY id DESC LIMIT 1")
      .get(since) as { mode: string } | null;
    const later = this.db
      .prepare("SELECT mode FROM supervision_mode_log WHERE at > ? AND at < ? ORDER BY id")
      .all(since, until) as Array<{ mode: string }>;
    return [...new Set([...(start ? [start.mode] : []), ...later.map((r) => r.mode)])];
  }

  private autoDecisions(since: number, until: number): AuditGroup[] {
    if (!hasTable(this.db, "autopilot_audit")) return [];
    const rows = this.db
      .prepare(
        `SELECT at, machine, agent, terminal, tool, input_preview, effect, rule_id, grant_id
           FROM autopilot_audit
          WHERE at >= ? AND at < ? AND effect IN ('allow', 'deny')
          ORDER BY id DESC`,
      )
      .all(since, until) as Array<{
      at: number;
      machine: string;
      agent: string | null;
      terminal: string | null;
      tool: string;
      input_preview: string;
      effect: string;
      rule_id: string | null;
      grant_id: string | null;
    }>;
    const groups = new Map<string, AuditGroup>();
    for (const row of rows) {
      const decidedBy = row.grant_id
        ? `grant:${row.grant_id}`
        : row.rule_id
          ? `rule:${row.rule_id}`
          : null;
      const key = `${row.effect}\0${decidedBy ?? ""}`;
      const group = groups.get(key);
      if (group) {
        group.count += 1;
        continue;
      }
      groups.set(key, {
        effect: row.effect,
        decidedBy,
        count: 1,
        at: row.at,
        machine: row.machine,
        agent: row.agent,
        terminal: row.terminal,
        tool: row.tool,
        preview: redactInboxText(row.input_preview),
      });
    }
    return [...groups.values()].sort((a, b) => b.count - a.count || b.at - a.at);
  }

  private relayed(since: number, until: number): RelayedItem[] {
    const items: RelayedItem[] = [];
    const who = (machine: string | null, agent: string | null, pane: string | null) =>
      [machine, agent ?? pane].filter(Boolean).join("/") || "agent";
    if (hasTable(this.db, "claude_approval_broker")) {
      const rows = this.db
        .prepare(
          `SELECT created_at, expires_at, machine, agent, pane_id, tool_name, status
             FROM claude_approval_broker
            WHERE created_at >= ? AND created_at < ? AND approval_id NOT LIKE 'rule:%' AND approval_id NOT LIKE 'grant:%'`,
        )
        .all(since, until) as Array<{
        created_at: number;
        expires_at: number;
        machine: string | null;
        agent: string | null;
        pane_id: string | null;
        tool_name: string;
        status: string;
      }>;
      for (const row of rows) {
        items.push({
          at: row.created_at,
          who: who(row.machine, row.agent, row.pane_id),
          what: row.tool_name,
          outcome: row.status === "pending" && row.expires_at <= until ? "expired" : row.status,
        });
      }
    }
    if (hasTable(this.db, "pi_question_broker")) {
      const rows = this.db
        .prepare(
          `SELECT created_at, expires_at, machine, agent, pane_id, questions_json, state, answers_json
             FROM pi_question_broker
            WHERE created_at >= ? AND created_at < ?`,
        )
        .all(since, until) as Array<{
        created_at: number;
        expires_at: number;
        machine: string | null;
        agent: string | null;
        pane_id: string | null;
        questions_json: string;
        state: string;
        answers_json: string;
      }>;
      for (const row of rows) {
        if (row.answers_json.includes('"resolvedBy":"rule:')) continue;
        let header = "question";
        try {
          const first = (JSON.parse(row.questions_json) as Array<{ header?: unknown }>)[0];
          if (typeof first?.header === "string" && first.header) header = first.header;
        } catch {
          // Keep the generic label.
        }
        const open = row.state === "open" || row.state === "deferred";
        items.push({
          at: row.created_at,
          who: who(row.machine, row.agent, row.pane_id),
          what: redactInboxText(header),
          outcome: open ? (row.expires_at <= until ? "expired" : "pending") : row.state,
        });
      }
    }
    return items.sort((a, b) => b.at - a.at);
  }

  private keepalive(since: number, until: number): KeepaliveGroup[] {
    if (!hasTable(this.db, "herdr_keepalive_actions")) return [];
    const rows = this.db
      .prepare(
        `SELECT action, target, at, ok FROM herdr_keepalive_actions
          WHERE at >= ? AND at < ? ORDER BY id DESC`,
      )
      .all(since, until) as Array<{ action: string; target: string; at: number; ok: number }>;
    const groups = new Map<string, KeepaliveGroup>();
    for (const row of rows) {
      const key = `${row.action}\0${row.ok}`;
      const group = groups.get(key);
      if (group) group.count += 1;
      else
        groups.set(key, {
          action: row.action,
          ok: row.ok === 1,
          count: 1,
          at: row.at,
          target: row.target,
        });
    }
    return [...groups.values()];
  }

  private async fleetStatus(): Promise<FleetStatus | null> {
    if (!this.fleet) return null;
    try {
      return await this.fleet.query();
    } catch {
      return null;
    }
  }

  private async periodRuns(
    fleet: FleetStatus | null,
    since: number,
    until: number,
  ): Promise<RunPeriodReport[]> {
    if (!this.runs) return [];
    try {
      return await this.runs.periodReports(fleet, since, until);
    } catch {
      return [];
    }
  }

  /** Composes the brief for `[since, until)`. */
  async compose(since: number, until: number): Promise<ReturnBriefResult> {
    return (await this.composeWithAttention(since, until)).result;
  }

  private focusUrlFor(entry: FleetAttentionEntry): string | null {
    if (!this.herdrFocusBaseUrl || !this.fleet?.machineFor) return null;
    const machine = this.fleet.machineFor(entry.host);
    if (!machine) return null;
    const prefix = `${entry.host}/`;
    const paneId = entry.id.startsWith(prefix) ? entry.id.slice(prefix.length) : entry.id;
    return buildHerdrFocusUrl({ machine, pane_id: paneId }, this.herdrFocusBaseUrl);
  }

  private async composeWithAttention(
    since: number,
    until: number,
  ): Promise<{ readonly result: ReturnBriefResult; readonly attentionIds: readonly string[] }> {
    const modes = this.modesCovered(since, until);
    const auto = this.autoDecisions(since, until);
    const relayed = this.relayed(since, until);
    const keepalive = this.keepalive(since, until);
    const fleet = await this.fleetStatus();
    const runs = await this.periodRuns(fleet, since, until);
    const span = until - since;
    const isChanged = (node: FleetNode): boolean =>
      node.status_seconds !== null && node.status_seconds * 1000 <= span;
    const hosts = fleet?.hosts ?? [];
    const changedCount = hosts
      .flatMap((host) => flattenNodes(host.agents))
      .filter(isChanged).length;
    const supervised = fleet ? supervisedNodeIds(fleet) : new Set<string>();
    const attention = (fleet?.attention ?? []).filter(
      (entry) => entry.class === "auth" || !supervised.has(entry.id),
    );
    const attentionIds = attention.map((entry) => entry.id);
    const attentionIdSet = new Set(attentionIds);
    const agentLines = formatChangedAgents(
      hosts,
      (node) => isChanged(node) && !attentionIdSet.has(node.id),
    );
    const autoCount = auto.reduce((sum, g) => sum + g.count, 0);
    const keepaliveCount = keepalive.reduce((sum, g) => sum + g.count, 0);

    const lines = [
      `**Return brief** · last ${formatSpan(span)}${modes.length > 0 ? ` · ${modes.join(", ")}` : ""}`,
    ];
    if (auto.length > 0) {
      lines.push("", "**Decided for you**");
      for (const g of auto) {
        const origin = [g.machine, g.agent ?? g.terminal].filter(Boolean).join("/");
        const rule = g.decidedBy ? ` ${code(g.decidedBy)}` : "";
        lines.push(
          `- ${g.effect}${rule} ×${g.count} · latest ${formatSpan(until - g.at)} ago · ${origin} · ${g.tool}: ${code(g.preview)}`,
        );
      }
    }
    if (relayed.length > 0) {
      lines.push("", "**Decided by you**");
      for (const item of relayed.slice(0, MAX_RELAYED_LINES)) {
        lines.push(`- ${item.outcome} · ${item.who} · ${code(item.what)}`);
      }
      if (relayed.length > MAX_RELAYED_LINES) {
        lines.push(`- +${relayed.length - MAX_RELAYED_LINES} more`);
      }
    }
    if (runs.length > 0) {
      lines.push("", "**Runs**");
      lines.push(...runs.map(formatPeriodRun));
    }
    if (agentLines.length > 0) {
      lines.push("", "**Agents**");
      lines.push(...agentLines);
    }
    if (attention.length > 0) {
      lines.push("", "**Needs you**");
      for (const entry of attention) {
        const focusUrl = this.focusUrlFor(entry);
        lines.push(
          `- ${formatAttentionLine(entry)}${focusUrl ? ` · [Focus in Herdr](${focusUrl})` : ""}`,
        );
      }
    }
    if (keepalive.length > 0) {
      lines.push("", "**Keepalive actions**");
      for (const g of keepalive) {
        lines.push(
          `- ${g.action}${g.ok ? "" : " failed"} ×${g.count} · latest ${code(g.target)} ${formatSpan(until - g.at)} ago`,
        );
      }
    }
    const eventful = autoCount + relayed.length + keepaliveCount + changedCount + runs.length > 0;
    if (!eventful) lines.push("", "Nothing was decided and no agent changed state.");

    const summary = [
      autoCount > 0 ? `${autoCount} decided for you` : null,
      relayed.length > 0 ? `${relayed.length} decided by you` : null,
      runs.length > 0 ? `${plural(runs.length, "run")} changed` : null,
      changedCount > 0 ? `${plural(changedCount, "agent")} changed` : null,
      attention.length > 0
        ? `${attention.length} need${attention.length === 1 ? "s" : ""} you`
        : null,
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      result: {
        text: lines.join("\n"),
        summary: summary || "Nothing happened",
        since,
        until,
        eventful,
      },
      attentionIds,
    };
  }
}

/** One run: what happened in the period, its state now, and each item's status and criteria. */
function formatPeriodRun({ events, report }: RunPeriodReport): string {
  const items = report.items.map((item) =>
    [
      item.id,
      item.status ?? "status unknown",
      item.criteria_total !== null
        ? `${item.criteria_checked}/${item.criteria_total} criteria`
        : null,
    ]
      .filter(Boolean)
      .join(" "),
  );
  const parts = [
    code(report.id),
    formatRunTarget(report.root, report.root_name ?? null),
    report.space ? `space ${code(report.space)}` : null,
    report.cwd ? code(formatRunCwd(report.cwd)) : null,
    events.join(", "),
    `now ${report.state}`,
    ...items,
  ].filter((p): p is string => Boolean(p));
  return `- ${parts.join(" · ")}`;
}

/**
 * Changed agents formatted with human-readable titles/directories, inline backlog IDs when set,
 * and parent-child nesting when both a parent and its child changed.
 */
function formatChangedAgents(
  hosts: readonly FleetHostNode[],
  isChanged: (node: FleetNode) => boolean,
): string[] {
  const hostsWithChanges = hosts.filter((h) => flattenNodes(h.agents).some(isChanged));
  const showHost = hostsWithChanges.length > 1;
  const lines: string[] = [];

  const walk = (host: string, nodes: readonly FleetNode[], depth: number): void => {
    for (const node of nodes) {
      if (isChanged(node)) {
        const identity = formatAgentIdentity(node);
        const parts = [
          ...identity,
          showHost && identity[0] !== code(node.id) ? host : null,
          node.bl ?? null,
          STATE_WORDS[node.status] ?? node.status,
        ].filter((p): p is string => Boolean(p));
        lines.push(`${"  ".repeat(depth)}- ${parts.join(" · ")}`);
        walk(host, node.children, depth + 1);
      } else {
        walk(host, node.children, depth);
      }
    }
  };

  for (const host of hostsWithChanges) {
    walk(host.host, host.agents, 0);
  }
  return lines;
}
