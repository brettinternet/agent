import type { CardArtifact } from "@unharness/protocol";
import type { SupervisionMode } from "../inbox/presence.ts";
import { buildHerdrAlertCard } from "../inbox/router.ts";
import {
  buildHerdrFocusUrl,
  type InboxEventRecord,
  type InboxHerdrContext,
  InboxHerdrContextSchema,
} from "../inbox/store.ts";
import { stripMcpProvenance } from "../mcp/bridge.ts";
import type { FleetAttentionEntry } from "./attention.ts";
import type { Fleet, FleetHostNode, FleetNode, FleetStatus } from "./fleet.ts";
import { terminalId } from "./fleet.ts";
import {
  formatRunLine,
  type RunRecord,
  type RunStore,
  type RunView,
  runNodes,
  syncRunContext,
  viewRun,
} from "./runs.ts";

/** The read-only (Tier-1) tools a run report may call on the run's host. */
export type RunInspectTool = "git_inspect" | "backlog_inspect";

/** Tier-1 tool access on a run's host, checked by PolicyGate. */
export interface RunInspector {
  has(host: string, tool: RunInspectTool): boolean;
  call(host: string, tool: RunInspectTool, args: Record<string, unknown>): Promise<string>;
}

export interface RunItemFacts {
  readonly id: string;
  readonly status: string | null;
  readonly criteria_checked: number | null;
  readonly criteria_total: number | null;
}

export interface RunCheckoutFacts {
  readonly cwd: string;
  readonly branch: string | null;
  readonly dirty: boolean | null;
}

/** Structured facts about one run: the run report, `/run <id>`, and `fleet_status` `runs`. */
export interface RunReport {
  readonly id: string;
  readonly host: string;
  /** `host/terminal` of the root. */
  readonly root: string;
  readonly root_name?: string;
  readonly space?: string;
  readonly cwd?: string;
  /** `unknown` when the host is unreachable; `ended` when every member exited. */
  readonly state: "running" | "stopped" | "ended" | "unknown";
  /** The run's `/runs` line. */
  readonly line: string;
  readonly elapsed_seconds: number;
  /** Set for a restricted-trust host: only `fleet_status` fields, no inspection. */
  readonly restricted?: true;
  readonly items: readonly RunItemFacts[];
  readonly checkouts: readonly RunCheckoutFacts[];
}

export interface RunReportDelivery {
  /** `report` when the run stopped or ended; `progress` for an update while it works. */
  readonly kind: "report" | "progress";
  readonly run: RunRecord;
  readonly report: RunReport;
  readonly text: string;
  readonly card: CardArtifact;
  readonly urgency: "low" | "normal";
  readonly tag: string;
  readonly focusUrl: string | null;
}

export interface RunReportSink {
  readonly mode: SupervisionMode;
  deliver(delivery: RunReportDelivery): void | Promise<void>;
}

/** A run in the return brief with what happened to it in the period. */
export interface RunPeriodReport {
  readonly events: ReadonlyArray<"started" | "stopped" | "closed">;
  readonly report: RunReport;
}

const ACTIVE: ReadonlySet<string> = new Set(["working", "blocked"]);
const MAX_INSPECTIONS = 8;
const BRANCH_RE = /^[A-Za-z0-9._/-]{1,128}$/;
const STATUS_RE = /^[A-Za-z][A-Za-z_-]{0,31}$/;

/** One run joined with its host's fleet tree. */
interface Assessment {
  readonly view: RunView;
  readonly members: string[] | null;
  readonly reachable: boolean;
  readonly restricted: boolean;
  readonly root: FleetNode | undefined;
  readonly nodes: readonly FleetNode[];
  readonly gone: boolean;
  readonly active: boolean;
}

function assess(run: RunRecord, host: FleetHostNode | undefined, known: readonly string[]) {
  const { view, members, gone } = viewRun(run, host, known);
  if (!host || host.unreachable) {
    return {
      view,
      members,
      reachable: false,
      restricted: false,
      root: undefined,
      nodes: [],
      gone: false,
      active: false,
    } satisfies Assessment;
  }
  const { root, descendants } = runNodes(run, host, members ?? known);
  const nodes = [...(root ? [root] : []), ...descendants.values()];
  return {
    view,
    members,
    reachable: true,
    restricted: Boolean(host.restricted),
    root,
    nodes,
    gone,
    active: nodes.some((n) => ACTIVE.has(n.status)),
  } satisfies Assessment;
}

function hasActiveBudget(run: RunRecord, now: number): boolean {
  const { budget } = run;
  return (
    budget !== null &&
    !run.keepaliveStopped &&
    budget.actionsUsed < budget.maxActions &&
    budget.expiresAt > now
  );
}

function hostOf(status: FleetStatus, run: RunRecord): FleetHostNode | undefined {
  return status.hosts.find((h) => h.host.toLowerCase() === run.host.toLowerCase());
}

function launchLabel(run: RunRecord, key: string): string | null {
  const labels = run.launchArgs?.labels;
  if (typeof labels !== "object" || labels === null) return null;
  const value = (labels as Record<string, unknown>)[key];
  return typeof value === "string" && value ? value : null;
}

/** `Status:` and checked/total criteria from `backlog_inspect` `show` (section `criteria`). */
export function parseBacklogShow(text: string): Omit<RunItemFacts, "id"> {
  const status = /^Status: ([^|\n]+?)\s*(?:\||$)/m.exec(text)?.[1]?.trim() ?? null;
  const boxes = [...text.matchAll(/^\s*[-*] \[([ xX])\]/gm)].map((m) => m[1]);
  return {
    status: status && STATUS_RE.test(status) ? status : null,
    criteria_checked: boxes.length > 0 ? boxes.filter((b) => b !== " ").length : null,
    criteria_total: boxes.length > 0 ? boxes.length : null,
  };
}

/** Branch and dirty state from `git_inspect` `status` (porcelain v1 with `-b`). */
export function parseGitStatus(text: string): Omit<RunCheckoutFacts, "cwd"> {
  const lines = text.split("\n").map((l) => l.trimEnd());
  const header = lines.find((l) => l.startsWith("## "));
  const raw = header
    ?.slice(3)
    .replace(/^No commits yet on /, "")
    .split("...")[0]
    ?.split(" ")[0];
  return {
    branch: raw && BRANCH_RE.test(raw) ? raw : null,
    dirty: header
      ? lines.some((l) => l !== "" && !l.startsWith("## ") && !l.startsWith("Working tree clean"))
      : null,
  };
}

function formatElapsed(seconds: number): string {
  const minutes = Math.max(0, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${hours}h ${rest}m` : `${hours}h`;
}

const STATE_TITLE: Record<RunReport["state"], string> = {
  running: "running",
  stopped: "stopped",
  ended: "ended",
  unknown: "host unreachable",
};

function reportTitle(report: RunReport, id = report.id): string {
  return `Run ${id} ${STATE_TITLE[report.state]} · ${formatElapsed(report.elapsed_seconds)}`;
}

function reportLines(report: RunReport): string[] {
  const lines = [`- ${report.line}`];
  for (const item of report.items) {
    const criteria =
      item.criteria_total !== null
        ? `${item.criteria_checked}/${item.criteria_total} criteria`
        : null;
    lines.push(
      `- ${[item.id, item.status ?? "status unknown", criteria].filter(Boolean).join(" · ")}`,
    );
  }
  for (const checkout of report.checkouts) {
    const dirty = checkout.dirty === null ? null : checkout.dirty ? "uncommitted changes" : "clean";
    lines.push(
      `- ${[checkout.branch ? `\`${checkout.branch}\`` : "branch unknown", dirty].filter(Boolean).join(" · ")}`,
    );
  }
  return lines;
}

/** Markdown run report for `/run <id>` and the channel text. */
export function formatRunReport(report: RunReport): string {
  return [`**${reportTitle(report, `\`${report.id}\``)}**`, ...reportLines(report)].join("\n");
}

export interface RunReporterOptions {
  readonly store: RunStore;
  readonly fleet: Pick<Fleet, "query" | "machineFor">;
  readonly inspector: RunInspector | null;
  /** `supervision.runs.settle_seconds`. */
  readonly settleSeconds: number;
  /** `supervision.runs.progress_minutes`; 0 turns progress updates off. */
  readonly progressMinutes: number;
  readonly herdrFocusBaseUrl?: string;
  readonly now?: () => number;
}

/**
 * Follows every open run to its end. On each fleet refresh it marks runs with a `working` or
 * `blocked` member active, sends one run report once a run has had none for the settle window,
 * and closes (and, if unreported, reports) a run whose members all exited. Reports are
 * composed from the run record, the snapshot, and Tier-1 `backlog_inspect`/`git_inspect`
 * calls; no model is called.
 */
export class RunReporter {
  private readonly options: RunReporterOptions;
  private readonly now: () => number;
  private readonly settleMs: number;
  private readonly progressMs: number;

  constructor(options: RunReporterOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.settleMs = options.settleSeconds * 1000;
    this.progressMs = options.progressMinutes * 60_000;
  }

  /** True when a Herdr `completed` event belongs to an open run. */
  isRunCompletion(event: InboxEventRecord): boolean {
    const herdr = event.herdr;
    if (event.kind !== "completed" || !herdr) return false;
    const open = this.options.store.listOpen();
    const labelled = herdr.labels?.run;
    if (labelled && open.some((r) => r.id === labelled)) return true;
    const machine = (herdr.machine || "local").toLowerCase();
    const terminal = herdr.pane_id ? terminalId(herdr.pane_id) : null;
    return open.some(
      (r) =>
        r.host.toLowerCase() === machine &&
        ((terminal !== null &&
          (r.root === terminal || this.options.store.members(r.id).includes(terminal))) ||
          (herdr.agent !== undefined && r.rootName === herdr.agent)),
    );
  }

  /** Reports for open runs, joined with `status` (`fleet_status` `runs`). */
  async reports(status: FleetStatus): Promise<RunReport[]> {
    const { store } = this.options;
    return Promise.all(
      store.listOpen().map((run) => {
        const a = assess(run, hostOf(status, run), store.members(run.id));
        return this.compose(run, a, this.stateOf(a));
      }),
    );
  }

  /** `/run <id>`: the report for one run, open or closed. */
  async report(id: string): Promise<RunReport> {
    const run = this.options.store.get(id.trim());
    if (!run) throw new Error(`Unknown run \`${id}\`.`);
    if (run.closedAt !== null) {
      return this.compose(run, assess(run, undefined, []), "ended");
    }
    const status = await this.options.fleet.query();
    const a = assess(run, hostOf(status, run), this.options.store.members(run.id));
    return this.compose(run, a, this.stateOf(a));
  }

  /**
   * Away from the desk, the open run whose member `entry` is stuck with nobody handling it:
   * `stalled`, `orphaned`, or `blocked` waiting on its supervisor. A stalled member in
   * `autopilot` is keepalive's while its run has an active budget. Restricted hosts carry no
   * attention entries.
   */
  stuckRun(entry: FleetAttentionEntry, status: FleetStatus, mode: SupervisionMode): string | null {
    if (mode === "desk") return null;
    const stuck =
      entry.class === "stalled" ||
      entry.class === "orphaned" ||
      (entry.class === "blocked" && entry.waiting_on === "supervisor");
    if (!stuck) return null;
    const { store } = this.options;
    const now = this.now();
    for (const run of store.listOpen()) {
      if (run.host.toLowerCase() !== entry.host.toLowerCase()) continue;
      const a = assess(run, hostOf(status, run), store.members(run.id));
      if (!a.reachable || a.restricted || !a.nodes.some((n) => n.id === entry.id)) continue;
      if (entry.class === "stalled" && mode === "autopilot" && hasActiveBudget(run, now)) {
        return null;
      }
      return run.id;
    }
    return null;
  }

  /**
   * Brief facts for runs that started, stopped (sent a run report), or closed in
   * `[since, until)`, with their items' status and criteria now.
   */
  async periodReports(
    status: FleetStatus | null,
    since: number,
    until: number,
  ): Promise<RunPeriodReport[]> {
    const { store } = this.options;
    const within = (at: number | null) => at !== null && at >= since && at < until;
    return Promise.all(
      store.listChanged(since, until).map(async (run) => {
        const closed = within(run.closedAt);
        const events = [
          ...(within(run.startedAt) ? ["started" as const] : []),
          ...(within(run.reportedAt) && !closed ? ["stopped" as const] : []),
          ...(closed ? ["closed" as const] : []),
        ];
        const host = status ? hostOf(status, run) : undefined;
        const a = assess(run, host, store.members(run.id));
        const state = run.closedAt !== null ? "ended" : this.stateOf(a);
        return { events, report: await this.compose(run, a, state, false) };
      }),
    );
  }

  private stateOf(a: Assessment): RunReport["state"] {
    if (!a.reachable) return "unknown";
    if (a.gone) return "ended";
    return a.active ? "running" : "stopped";
  }

  /** Updates every open run from one fleet snapshot and delivers due run reports. */
  async observe(status: FleetStatus, sink: RunReportSink): Promise<void> {
    const { store } = this.options;
    const now = this.now();
    for (const run of store.listOpen()) {
      const known = store.members(run.id);
      const a = assess(run, hostOf(status, run), known);
      if (!a.reachable) continue;
      if (a.members && a.members.length !== known.length) store.setMembers(run.id, a.members);
      syncRunContext(store, run, a.view, a.restricted);
      const unreported = run.reportedActiveAt !== run.activeAt;
      if (a.gone) {
        // A run whose terminal has not shown up yet is not gone.
        if (now - run.startedAt < this.settleMs) continue;
        const closed = store.close(run.id, "gone") ?? run;
        if (unreported) {
          store.markReported(run.id, run.activeAt);
          await this.send(closed, a, "ended", sink, false);
        }
        continue;
      }
      if (a.active) {
        store.markActive(run.id, now);
        if (a.nodes.some((n) => n.status === "working")) await this.progress(run, a, sink);
        continue;
      }
      // Quiet since the last activity seen, or the latest member status change if later.
      const quietSince = Math.max(
        run.activeAt,
        ...a.nodes.map((n) => (n.status_seconds !== null ? now - n.status_seconds * 1000 : 0)),
      );
      if (!unreported || now - quietSince < this.settleMs) continue;
      store.markReported(run.id, run.activeAt);
      // At the desk, a run whose root the operator is looking at needs no report.
      if (sink.mode === "desk" && a.root?.focused) continue;
      await this.send(run, a, "stopped", sink, true);
    }
  }

  /**
   * Away from the desk, a low-urgency update for a working run when its facts changed since
   * the last update and at least `progress_minutes` passed (since the start for the first).
   */
  private async progress(run: RunRecord, a: Assessment, sink: RunReportSink): Promise<void> {
    if (sink.mode === "desk" || this.progressMs === 0 || a.restricted) return;
    if (this.now() - (run.progressAt ?? run.startedAt) < this.progressMs) return;
    const report = await this.compose(run, a, "running", false);
    const key = JSON.stringify([a.view.rootState, a.view.descendants, a.view.bl, report.items]);
    if (key === run.progressKey) return;
    this.options.store.markProgress(run.id, key);
    await this.deliver(run, a, report, sink, "progress");
  }

  private async send(
    run: RunRecord,
    a: Assessment,
    state: RunReport["state"],
    sink: RunReportSink,
    handoff: boolean,
  ): Promise<void> {
    const report = await this.compose(run, a, state);
    await this.deliver(run, a, report, sink, "report", handoff);
  }

  private async deliver(
    run: RunRecord,
    a: Assessment,
    report: RunReport,
    sink: RunReportSink,
    kind: RunReportDelivery["kind"],
    handoff = false,
  ): Promise<void> {
    const urgency = kind === "progress" || sink.mode === "desk" ? "low" : "normal";
    const event = this.reportEvent(run, report, a, urgency, kind);
    const focusUrl = buildHerdrFocusUrl(event.herdr, this.options.herdrFocusBaseUrl);
    const card = buildHerdrAlertCard(
      event,
      { mode: "direct", herdrFocusBaseUrl: this.options.herdrFocusBaseUrl },
      { handoff: handoff && !a.restricted },
    );
    await sink.deliver({
      kind,
      run,
      report,
      text: formatRunReport(report),
      card,
      urgency,
      tag: `fleet:run:${run.id}`,
      focusUrl,
    });
  }

  /**
   * An event for the run's root: a completion for a report, so the card keeps its labels and
   * handoff actions, or an update for progress.
   */
  private reportEvent(
    run: RunRecord,
    report: RunReport,
    a: Assessment,
    urgency: "low" | "normal",
    kind: RunReportDelivery["kind"],
  ): InboxEventRecord {
    const now = this.now();
    const labels: Record<string, string> = {};
    if (!a.restricted) {
      for (const key of ["bl", "repo", "branch", "role", "run"] as const) {
        const value = a.root?.[key] ?? launchLabel(run, key);
        if (typeof value === "string" && value) labels[key] = value;
      }
    }
    const machine = this.options.fleet.machineFor(run.host) ?? run.host;
    const candidate = {
      machine,
      ...(run.rootName ? { agent: run.rootName } : {}),
      ...(run.root !== run.rootName ? { pane_id: run.root } : {}),
      ...(Object.keys(labels).length > 0 ? { labels } : {}),
    };
    const parsed = InboxHerdrContextSchema.safeParse(candidate);
    const herdr: InboxHerdrContext | null = parsed.success
      ? parsed.data
      : (InboxHerdrContextSchema.safeParse({ machine }).data ?? null);
    const cwd = a.restricted ? null : (a.root?.cwd ?? run.cwd);
    return {
      id: `run_${run.id}_${kind === "progress" ? now : run.activeAt}`,
      client: `herdr:${machine}`,
      kind: kind === "progress" ? "update" : "completed",
      urgency,
      project: null,
      herdr,
      summary: reportTitle(report),
      details: [...(cwd ? [`cwd: ${cwd}`, ""] : []), ...reportLines(report)].join("\n"),
      idempotencyKey: null,
      createdAt: now,
      status: "triaged",
      triagedAt: now,
      decisionNote: "run_report",
    };
  }

  private async compose(
    run: RunRecord,
    a: Assessment,
    state: RunReport["state"],
    checkouts = true,
  ): Promise<RunReport> {
    const now = this.now();
    const base = {
      id: run.id,
      host: run.host,
      root: `${run.host}/${run.root}`,
      ...(a.view.rootName ? { root_name: a.view.rootName } : {}),
      ...(!a.restricted && a.view.space ? { space: a.view.space } : {}),
      ...(!a.restricted && a.view.cwd ? { cwd: a.view.cwd } : {}),
      state,
      line: formatRunLine(a.view, now),
      elapsed_seconds: Math.max(0, Math.floor((now - run.startedAt) / 1000)),
    };
    if (a.restricted) return { ...base, restricted: true, items: [], checkouts: [] };
    // An unreachable host's trust is unknown (and a closed run has no host view): no inspection.
    if (!a.reachable) return { ...base, items: [], checkouts: [] };

    const cwds = [
      ...new Set([run.cwd, ...a.nodes.map((n) => n.cwd)].filter((c): c is string => Boolean(c))),
    ].slice(0, MAX_INSPECTIONS);
    const launchBl = launchLabel(run, "bl");
    const ids = [...new Set([...a.view.bl, ...(launchBl ? [launchBl] : [])])]
      .sort()
      .slice(0, MAX_INSPECTIONS);
    const [items, checkoutFacts] = await Promise.all([
      Promise.all(
        ids.map(async (id): Promise<RunItemFacts> => {
          const repo = a.nodes.find((n) => n.bl === id && n.cwd)?.cwd ?? cwds[0];
          const text = repo
            ? await this.inspect(run.host, "backlog_inspect", {
                action: "show",
                repository: repo,
                id,
                section: "criteria",
              })
            : null;
          return text !== null
            ? { id, ...parseBacklogShow(text) }
            : { id, status: null, criteria_checked: null, criteria_total: null };
        }),
      ),
      Promise.all(
        (checkouts ? cwds : []).map(async (cwd): Promise<RunCheckoutFacts> => {
          const text = await this.inspect(run.host, "git_inspect", {
            action: "status",
            repository: cwd,
          });
          return text !== null
            ? { cwd, ...parseGitStatus(text) }
            : { cwd, branch: null, dirty: null };
        }),
      ),
    ]);
    return { ...base, items, checkouts: checkoutFacts };
  }

  /** Tool text, or null when the host lacks the tool or the call fails. */
  private async inspect(
    host: string,
    tool: RunInspectTool,
    args: Record<string, unknown>,
  ): Promise<string | null> {
    const { inspector } = this.options;
    if (!inspector?.has(host, tool)) return null;
    try {
      return stripMcpProvenance(await inspector.call(host, tool, args));
    } catch {
      return null;
    }
  }
}
