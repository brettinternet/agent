import type { SupervisionMode } from "../inbox/presence.ts";
import { stripMcpProvenance } from "../mcp/bridge.ts";
import type { RunActionCall } from "../policy/gate.ts";
import { type Fleet, type FleetHostNode, type FleetNode, terminalId } from "./fleet.ts";
import {
  formatRunLine,
  nodeTerminal,
  type RunRecord,
  type RunStore,
  runNodes,
  START_TOOL,
  viewRun,
} from "./runs.ts";

export const PROMPT_TOOL = "herdr_agent_prompt";
export const SYSTEM_ACTION_TOOL = "system_action";

export type KeepaliveAction = "continue" | "relaunch" | "stay_awake";

/** A host's tool as PolicyGate sees it: in process (with `machine` for a federated host) or bridged. */
export interface HostTool {
  readonly toolName: string;
  readonly machine?: string;
}

/** `system_action` keep_awake bounds (minutes). */
const KEEP_AWAKE_MIN_MINUTES = 5;
const KEEP_AWAKE_MAX_MINUTES = 480;
const STOPPED: ReadonlySet<string> = new Set(["idle", "done", "error"]);

/** `herdr_agent_prompt` with the fixed continue prompt; a stalled (working) target pins its turn. */
export function continueCall(tool: HostTool, node: FleetNode, prompt: string): RunActionCall {
  return {
    toolName: tool.toolName,
    args: {
      target: nodeTerminal(node),
      prompt,
      ...(tool.machine ? { machine: tool.machine } : {}),
      ...(node.status === "working" && typeof node.turn === "number"
        ? { expected_turn: node.turn }
        : {}),
    },
  };
}

/** `herdr_agent_start` with the run's stored launch arguments; null for an adopted run. */
export function relaunchCall(tool: HostTool, run: RunRecord): RunActionCall | null {
  return run.launchArgs ? { toolName: tool.toolName, args: { ...run.launchArgs } } : null;
}

export function stayAwakeCall(tool: HostTool, minutes: number): RunActionCall {
  return { toolName: tool.toolName, args: { action: "keep_awake", duration_minutes: minutes } };
}

export interface KeepaliveOptions {
  readonly store: RunStore;
  readonly fleet: Fleet;
  readonly mode: () => SupervisionMode;
  /** `supervision.keepalive.continue_prompt`. */
  readonly continuePrompt: string;
  /** `supervision.keepalive.min_interval_seconds`. */
  readonly minIntervalSeconds: number;
  /** Resolves a tool on a run's host, or null when the host does not expose it. */
  readonly toolFor: (host: string, rawTool: string) => HostTool | null;
  /**
   * Runs a call derived from the run record without a new approval (PolicyGate
   * `evaluateRunAction`); rejects when the gate or the tool refuses it.
   */
  readonly execute: (call: RunActionCall, derived: readonly RunActionCall[]) => Promise<string>;
  /** Delivers the run's single escalation once keepalive stops for it. */
  readonly escalate: (run: RunRecord, text: string) => void | Promise<void>;
  readonly now?: () => number;
  readonly onError?: (error: unknown) => void;
}

/** A failure described in the daemon's own words, safe to show even for a bridged host. */
class KeepaliveFailure extends Error {}

function clip(value: unknown): string {
  const text = value instanceof Error ? value.message : String(value);
  return text.replace(/\s+/g, " ").trim().slice(0, 200);
}

function isBridged(call: RunActionCall): boolean {
  return call.toolName.startsWith("mcp_");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Keeps recorded runs moving in `autopilot` with fixed actions inside each run's approved
 * budget: continue a stalled or stopped agent, relaunch a gone root, and hold a power
 * assertion while the run works. Each action spends one budget unit and is audited as
 * `keepalive:<action>`; a spent budget, expiry, or failed action escalates once and stops
 * keepalive for that run.
 */
export class Keepalive {
  private readonly options: KeepaliveOptions;
  private readonly now: () => number;
  private readonly minIntervalMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private running: Promise<void> | null = null;

  constructor(options: KeepaliveOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
    this.minIntervalMs = options.minIntervalSeconds * 1000;
  }

  start(intervalMs: number): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref?.();
    void this.tick();
  }

  /** Stops scheduling passes; an in-flight action finishes on its own (shutdown does not wait). */
  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** One pass over open runs with a live budget; concurrent calls share the running pass. */
  tick(): Promise<void> {
    this.running ??= this.pass()
      .catch((error) => this.options.onError?.(error))
      .finally(() => {
        this.running = null;
      });
    return this.running;
  }

  private active(): boolean {
    return this.options.mode() === "autopilot";
  }

  private async pass(): Promise<void> {
    if (!this.active()) return;
    const runs = this.options.store.listOpen().filter((r) => r.budget && !r.keepaliveStopped);
    if (runs.length === 0) return;
    const status = await this.options.fleet.query();
    const stalled = new Set(
      (status.attention ?? []).filter((e) => e.class === "stalled").map((e) => e.id),
    );
    for (const run of runs) {
      if (!this.active()) return;
      const host = status.hosts.find((h) => h.host.toLowerCase() === run.host.toLowerCase());
      try {
        const budget = run.budget;
        if (!budget) continue;
        if (this.now() >= budget.expiresAt) await this.halt(run, host, "run expired");
        else if (budget.actionsUsed >= budget.maxActions) {
          await this.halt(run, host, "budget spent");
        } else if (host && !host.unreachable && !host.restricted) {
          await this.keep(run, host, stalled);
        }
      } catch (error) {
        this.options.onError?.(error);
      }
    }
  }

  private async keep(run: RunRecord, host: FleetHostNode, stalled: ReadonlySet<string>) {
    const { store } = this.options;
    const { root, descendants } = runNodes(run, host, store.members(run.id));
    const others = [...descendants.values()];

    if (!root) {
      if (others.length === 0) return;
      const tool = this.options.toolFor(run.host, START_TOOL);
      const call = tool ? relaunchCall(tool, run) : null;
      if (!call) {
        return this.halt(
          run,
          host,
          run.launchArgs
            ? `root gone and ${run.host} has no ${START_TOOL}`
            : "root gone and the adopted run has no stored launch arguments",
        );
      }
      const target = `${run.host}/run:${run.id}`;
      if (!this.due(target)) return;
      const bridged = isBridged(call);
      await this.act(run, host, "relaunch", target, call, (text) => {
        const result = parseStartResult(text);
        if (result.paneId || result.name) {
          const name = result.name ?? run.rootName;
          store.setRoot(
            run.id,
            result.paneId ? terminalId(result.paneId) : (name ?? run.root),
            name,
          );
        }
        if (result.prompted !== true) {
          throw new KeepaliveFailure(
            `relaunch prompt not delivered${result.reason && !bridged ? `: ${result.reason}` : ""}`,
          );
        }
        return null;
      });
      return;
    }

    for (const node of [root, ...others]) {
      if (node.focused || node.status === "blocked" || node.waiting_on) continue;
      const liveBelow = node === root ? others.length > 0 : node.children.length > 0;
      const stopped = STOPPED.has(node.status) && liveBelow;
      if (!stalled.has(node.id) && !stopped) continue;
      if (!this.due(node.id)) continue;
      const tool = this.options.toolFor(run.host, PROMPT_TOOL);
      if (!tool) return this.halt(run, host, `${run.host} has no ${PROMPT_TOOL}`);
      const call = continueCall(tool, node, this.options.continuePrompt);
      if (!(await this.act(run, host, "continue", node.id, call))) return;
    }

    if ([root, ...others].some((n) => n.status === "working")) await this.stayAwake(run, host);
  }

  /** Holds a power assertion on the run host through its expiry, re-requested only when it would lapse. */
  private async stayAwake(run: RunRecord, host: FleetHostNode): Promise<void> {
    const budget = run.budget;
    const tool = this.options.toolFor(run.host, SYSTEM_ACTION_TOOL);
    if (!budget || !tool) return;
    const now = this.now();
    const minutes = Math.min(KEEP_AWAKE_MAX_MINUTES, Math.floor((budget.expiresAt - now) / 60_000));
    if (minutes < KEEP_AWAKE_MIN_MINUTES) return;
    const target = `${run.host.toLowerCase()}:power`;
    const until = now + minutes * 60_000;
    const held = this.options.store.actions(target).find((a) => a.ok && a.until !== null);
    if (held?.until && held.until >= until - this.minIntervalMs) return;
    if (!this.due(target)) return;
    await this.act(run, host, "stay_awake", target, stayAwakeCall(tool, minutes), () => until);
  }

  private due(target: string): boolean {
    const last = this.options.store.actions(target)[0];
    return !last || this.now() - last.at >= this.minIntervalMs;
  }

  /** Spends one unit, runs the call, and audits it; false when keepalive stopped for the run. */
  private async act(
    run: RunRecord,
    host: FleetHostNode,
    action: KeepaliveAction,
    target: string,
    call: RunActionCall,
    check?: (text: string) => number | null,
  ): Promise<boolean> {
    const { store } = this.options;
    if (!this.active() || !store.spendAction(run.id)) return false;
    let until: number | null = null;
    try {
      const text = await this.options.execute(call, [call]);
      until = check ? check(text) : null;
    } catch (error) {
      store.recordAction({
        runId: run.id,
        action: `keepalive:${action}`,
        target,
        ok: false,
        until: null,
        detail: clip(error),
      });
      // A bridged host's error text is untrusted: it stays in the audit row, out of the escalation.
      const shown = error instanceof KeepaliveFailure || !isBridged(call) ? `: ${clip(error)}` : "";
      await this.halt(run, host, `keepalive:${action} on ${target} failed${shown}`);
      return false;
    }
    store.recordAction({
      runId: run.id,
      action: `keepalive:${action}`,
      target,
      ok: true,
      until,
      detail: null,
    });
    const budget = store.get(run.id)?.budget;
    if (budget && budget.actionsUsed >= budget.maxActions) {
      await this.halt(run, host, "budget spent");
      return false;
    }
    return true;
  }

  /** Stops keepalive for the run and escalates once with its fleet context. */
  private async halt(
    run: RunRecord,
    host: FleetHostNode | undefined,
    reason: string,
  ): Promise<void> {
    const { store } = this.options;
    if (!store.stopKeepalive(run.id, reason)) return;
    const fresh = store.get(run.id) ?? run;
    const { view } = viewRun(fresh, host, store.members(run.id));
    const text = [
      `**Keepalive stopped** for run \`${run.id}\`: ${reason}`,
      `- ${formatRunLine(view, this.now())}`,
    ].join("\n");
    await this.options.escalate(fresh, text);
  }
}

/** Parses a `herdr_agent_start` result (in process or bridged, untrusted). */
function parseStartResult(text: string): {
  prompted?: boolean;
  reason?: string;
  paneId?: string;
  name?: string;
} {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(stripMcpProvenance(text));
  } catch {
    return {};
  }
  if (!isRecord(parsed)) return {};
  const str = (value: unknown, max: number) =>
    typeof value === "string" && value.length > 0 && value.length <= max ? value : undefined;
  return {
    prompted: parsed.prompted === true,
    reason: str(parsed.reason, 400) ? clip(parsed.reason) : undefined,
    paneId: str(parsed.paneId, 96),
    name: str(parsed.name, 32),
  };
}
