import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { TrustProfile } from "../config-primitives.ts";
import { expandHerdrGroupKeyAliases, redactInboxText } from "../inbox/store.ts";
import {
  type McpBridgeHandle,
  normalizeMcpToolName,
  resolveMcpToolPolicy,
  stripMcpProvenance,
} from "../mcp/bridge.ts";
import type { McpServerConfig } from "../mcp/config.ts";
import type { FleetAttention, FleetAttentionEntry } from "./attention.ts";
import {
  type HerdrAgentStatus,
  type HerdrBlockedKind,
  type HerdrClient,
  normalizeBlockedKind,
  normalizeTerminalLabels,
  parseHerdrCoreAddress,
} from "./client.ts";
import type { RunReport } from "./run-report.ts";

const SNAPSHOT_TOOL = "herdr_snapshot";
const AGENT_STATUSES: ReadonlySet<string> = new Set([
  "idle",
  "working",
  "blocked",
  "done",
  "error",
  "unknown",
]);

export type FleetWaitingOn = "operator_question" | "operator_approval" | "auth" | "supervisor";

/** An open operator request correlated to a Herdr terminal by its group key. */
export interface FleetPendingRequest {
  readonly groupKey: string;
  readonly kind: "operator_question" | "operator_approval";
}

export interface FleetTerminal {
  readonly address: string;
  readonly name: string | null;
  readonly title?: string | null;
  readonly kind: string | null;
  readonly status: HerdrAgentStatus;
  readonly blockedKind: HerdrBlockedKind | null;
  readonly statusMs: number | null;
  readonly turn: number | null;
  readonly focused: boolean;
  readonly parent: string | null;
  readonly labels: Readonly<Record<string, string>>;
  readonly space?: string | null;
  readonly cwd?: string | null;
}

export interface FleetHostSnapshot {
  readonly agents: readonly FleetTerminal[];
  /** Addresses of every live terminal (agents and plain panes). */
  readonly live: readonly string[];
}

/** One queryable fleet host: the in-process Herdr client or a bridged MCP server. */
export interface FleetSource {
  readonly host: string;
  /** Machine label used in Herdr group keys (`herdr:<machine>:<terminal>`). */
  readonly machine: string;
  readonly restricted: boolean;
  snapshot(): Promise<FleetHostSnapshot>;
}

export interface FleetNode {
  readonly id: string;
  readonly name: string | null;
  readonly title?: string | null;
  readonly kind: string | null;
  readonly role?: string;
  readonly status: HerdrAgentStatus;
  readonly blocked_kind?: HerdrBlockedKind | null;
  readonly status_seconds: number | null;
  readonly turn?: number | null;
  readonly focused?: boolean;
  readonly bl?: string | null;
  readonly repo?: string | null;
  readonly branch?: string | null;
  readonly run?: string | null;
  readonly space?: string | null;
  readonly cwd?: string | null;
  readonly waiting_on?: FleetWaitingOn | null;
  readonly orphaned?: boolean;
  readonly children: FleetNode[];
}

export interface FleetHostNode {
  readonly host: string;
  readonly unreachable?: true;
  readonly error?: string;
  readonly restricted?: true;
  readonly agents: FleetNode[];
}

export interface FleetStatus {
  /** Ranked attention queue; present when the fleet tracks attention. */
  readonly attention?: FleetAttentionEntry[];
  readonly hosts: FleetHostNode[];
}

export type FleetHostResult =
  | { readonly source: FleetSource; readonly snapshot: FleetHostSnapshot }
  | { readonly source: FleetSource; readonly error: string };

export function terminalId(address: string): string {
  return parseHerdrCoreAddress(address)?.terminal ?? address.trim().toLowerCase();
}

function nodeGroupKeys(machine: string, t: FleetTerminal): string[] {
  const m = machine.trim().toLowerCase() || "local";
  const targets = [t.address, terminalId(t.address), ...(t.name ? [t.name] : [])];
  return targets.flatMap((target) =>
    expandHerdrGroupKeyAliases(`herdr:${m}:${target.trim().toLowerCase()}`),
  );
}

function buildHostNodes(
  source: FleetSource,
  snapshot: FleetHostSnapshot,
  pending: ReadonlyMap<string, FleetPendingRequest["kind"]>,
  filter: { readonly run?: string },
  nowMs: number,
): FleetNode[] {
  const live = new Set(snapshot.live.map(terminalId));
  for (const agent of snapshot.agents) live.add(terminalId(agent.address));
  const agents = snapshot.agents.filter(
    (a) => !filter.run || (!source.restricted && a.labels.run === filter.run),
  );
  const included = new Set(agents.map((a) => terminalId(a.address)));
  const childrenOf = new Map<string, FleetTerminal[]>();
  const roots: FleetTerminal[] = [];
  for (const agent of agents) {
    const parent = agent.parent ? terminalId(agent.parent) : null;
    if (parent && parent !== terminalId(agent.address) && included.has(parent)) {
      const list = childrenOf.get(parent) ?? [];
      list.push(agent);
      childrenOf.set(parent, list);
    } else {
      roots.push(agent);
    }
  }

  const toNode = (t: FleetTerminal, seen: Set<string>): FleetNode => {
    const tid = terminalId(t.address);
    seen.add(tid);
    const children = (childrenOf.get(tid) ?? [])
      .filter((c) => !seen.has(terminalId(c.address)))
      .map((c) => toNode(c, seen));
    const id = `${source.host}/${tid}`;
    const statusSeconds =
      t.statusMs !== null ? Math.max(0, Math.floor((nowMs - t.statusMs) / 1000)) : null;
    if (source.restricted) {
      return {
        id,
        name: t.name,
        kind: t.kind,
        status: t.status,
        status_seconds: statusSeconds,
        children,
      };
    }
    const parentLive = t.parent ? live.has(terminalId(t.parent)) : false;
    const requested = nodeGroupKeys(source.machine, t)
      .map((key) => pending.get(key))
      .find((kind) => kind !== undefined);
    const blocked = t.status === "blocked";
    const waitingOn: FleetWaitingOn | null =
      requested ??
      (blocked && t.blockedKind === "auth" ? "auth" : blocked && parentLive ? "supervisor" : null);
    return {
      id,
      name: t.name,
      title: t.title ?? null,
      kind: t.kind,
      role: t.labels.role ?? (children.length > 0 ? "supervisor" : "agent"),
      status: t.status,
      blocked_kind: t.blockedKind,
      status_seconds: statusSeconds,
      turn: t.turn,
      focused: t.focused,
      bl: t.labels.bl ?? null,
      repo: t.labels.repo ?? null,
      branch: t.labels.branch ?? null,
      run: t.labels.run ?? null,
      space: t.space ?? null,
      cwd: t.cwd ?? null,
      waiting_on: waitingOn,
      orphaned: Boolean(t.parent) && !parentLive,
      children,
    };
  };

  const seen = new Set<string>();
  const nodes = roots.map((r) => toNode(r, seen));
  // Parent cycles have no root; surface their members rather than dropping them.
  for (const agent of agents) {
    if (!seen.has(terminalId(agent.address))) nodes.push(toNode(agent, seen));
  }
  return nodes;
}

/**
 * Pure fleet builder: joins per-host terminal snapshots and pending operator
 * requests into one tree per host keyed `host/terminal`.
 */
export function buildFleet(
  results: readonly FleetHostResult[],
  pending: readonly FleetPendingRequest[],
  options: { readonly run?: string; readonly nowMs: number },
): FleetStatus {
  const pendingByKey = new Map<string, FleetPendingRequest["kind"]>();
  for (const request of pending) {
    for (const key of expandHerdrGroupKeyAliases(request.groupKey)) {
      if (!pendingByKey.has(key)) pendingByKey.set(key, request.kind);
    }
  }
  return {
    hosts: results.map((result): FleetHostNode => {
      const { source } = result;
      if ("error" in result) {
        return { host: source.host, unreachable: true, error: result.error, agents: [] };
      }
      return {
        host: source.host,
        ...(source.restricted ? { restricted: true as const } : {}),
        agents: buildHostNodes(source, result.snapshot, pendingByKey, options, options.nowMs),
      };
    }),
  };
}

function clipError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

export interface Fleet {
  readonly hosts: readonly string[];
  readonly attention: FleetAttention | null;
  /** Herdr machine label of a host, for focus links. */
  machineFor(host: string): string | undefined;
  query(filter?: { readonly host?: string; readonly run?: string }): Promise<FleetStatus>;
  /** Registers a provider of open operator requests (brokers start after the service). */
  addPendingSource(source: () => readonly FleetPendingRequest[]): void;
}

/** Returns null when no fleet host exists, so `fleet_status` is not registered. */
export function createFleet(
  sources: readonly FleetSource[],
  options: { readonly now?: () => number; readonly attention?: FleetAttention } = {},
): Fleet | null {
  if (sources.length === 0) return null;
  const pendingSources: Array<() => readonly FleetPendingRequest[]> = [];
  const now = options.now ?? Date.now;
  return {
    hosts: sources.map((s) => s.host),
    attention: options.attention ?? null,
    machineFor: (host) => sources.find((s) => s.host === host)?.machine,
    addPendingSource(source) {
      pendingSources.push(source);
    },
    async query(filter = {}) {
      const wanted = filter.host?.trim().toLowerCase();
      const targets = wanted ? sources.filter((s) => s.host.toLowerCase() === wanted) : sources;
      if (wanted && targets.length === 0) {
        throw new Error(
          `Unknown fleet host "${filter.host}" (available: ${sources.map((s) => s.host).join(", ")})`,
        );
      }
      const settled = await Promise.allSettled(targets.map((s) => s.snapshot()));
      const results = settled.map((res, i): FleetHostResult => {
        const source = targets[i] as FleetSource;
        return res.status === "fulfilled"
          ? { source, snapshot: res.value }
          : { source, error: clipError(res.reason) };
      });
      const pending = pendingSources.flatMap((source) => source());
      const status = buildFleet(results, pending, { run: filter.run, nowMs: now() });
      return options.attention
        ? { attention: options.attention.observe(status), hosts: status.hosts }
        : status;
    },
  };
}

function fromHerdrAgent(a: {
  pane_id: string;
  name?: string | null;
  title?: string | null;
  agent?: string | null;
  agent_status: HerdrAgentStatus;
  status_kind?: HerdrBlockedKind | null;
  status_ms?: number | null;
  turn?: number | null;
  focused: boolean;
  parent?: string | null;
  labels?: Record<string, string>;
  workspace_id?: string | null;
  cwd?: string | null;
  foreground_cwd?: string | null;
}): FleetTerminal {
  return {
    address: a.pane_id,
    name: a.name ?? null,
    title: a.title ?? null,
    kind: a.agent ?? null,
    status: a.agent_status,
    blockedKind: a.status_kind ?? null,
    statusMs: a.status_ms ?? null,
    turn: a.turn ?? null,
    focused: a.focused,
    parent: a.parent ?? null,
    labels: a.labels ?? {},
    space: a.workspace_id?.trim() || null,
    cwd: a.foreground_cwd || a.cwd || null,
  };
}

const nullableString = z.string().max(256).nullish().catch(null);
const nullableInt = z.number().int().nonnegative().nullish().catch(null);

const BridgedSnapshotSchema = z.object({
  agents: z
    .array(
      z.object({
        pane_id: z.string().min(1).max(96),
        name: nullableString,
        title: nullableString,
        kind: nullableString,
        status: z.string().max(32).nullish(),
        status_kind: z.unknown().optional(),
        status_ms: nullableInt,
        turn: nullableInt,
        focused: z.boolean().catch(false).default(false),
        parent: nullableString,
        labels: z.unknown().optional(),
        workspace_id: nullableString,
        cwd: z.string().max(512).nullish().catch(null),
      }),
    )
    .max(500)
    .default([]),
  panes: z
    .array(z.object({ pane_id: z.string().min(1).max(96), title: nullableString }).passthrough())
    .max(1000)
    .default([]),
});

/** Parses a bridged `herdr_snapshot` result (untrusted) into a fleet host snapshot. */
export function parseBridgedSnapshot(raw: string): FleetHostSnapshot {
  let json: unknown;
  try {
    json = JSON.parse(stripMcpProvenance(raw));
  } catch (error) {
    throw new Error(
      `herdr_snapshot returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = BridgedSnapshotSchema.safeParse(json);
  if (!parsed.success) throw new Error("herdr_snapshot returned unexpected payload");
  const paneTitleById = new Map<string, string>();
  for (const pane of parsed.data.panes) {
    const title = pane.title?.trim();
    if (title) paneTitleById.set(pane.pane_id, title);
  }
  return {
    agents: parsed.data.agents.map((a) => {
      const status = a.status && AGENT_STATUSES.has(a.status) ? a.status : "unknown";
      return {
        address: a.pane_id,
        name: a.name ?? null,
        title: a.title?.trim() || paneTitleById.get(a.pane_id) || null,
        kind: a.kind ?? null,
        status: status as HerdrAgentStatus,
        blockedKind: status === "blocked" ? (normalizeBlockedKind(a.status_kind) ?? null) : null,
        statusMs: a.status_ms ?? null,
        turn: a.turn ?? null,
        focused: a.focused,
        parent: a.parent ?? null,
        labels: normalizeTerminalLabels(a.labels) ?? {},
        space: a.workspace_id?.trim() || null,
        cwd: a.cwd ?? null,
      };
    }),
    live: parsed.data.panes.map((p) => p.pane_id),
  };
}

/**
 * Resolves fleet hosts: the in-process Herdr client (local plus each allowlisted
 * machine) and every MCP server exposing a read-allowed `herdr_snapshot`.
 */
export function resolveFleetSources(options: {
  readonly herdr?: { readonly client: HerdrClient; readonly machines: readonly string[] } | null;
  readonly servers: Record<string, McpServerConfig>;
  readonly policyDeny: readonly string[];
  readonly hostTrustProfiles: ReadonlyMap<string, TrustProfile>;
  readonly mcpBridge?: Pick<McpBridgeHandle, "hasTool" | "callTool">;
}): FleetSource[] {
  const sources: FleetSource[] = [];
  const herdr = options.herdr;
  if (herdr) {
    for (const machine of ["", ...herdr.machines]) {
      sources.push({
        host: machine || "local",
        machine: machine || "local",
        restricted: herdr.client.isRestrictedMachine(machine),
        async snapshot() {
          const snap = await herdr.client.snapshot(machine || undefined);
          return {
            agents: snap.agents.map(fromHerdrAgent),
            live: snap.panes.map((p) => p.pane_id),
          };
        },
      });
    }
  }
  const bridge = options.mcpBridge;
  if (!bridge) return sources;
  const deny = new Set(options.policyDeny);
  for (const [serverName, srv] of Object.entries(options.servers)) {
    if (!srv.enabled || !srv.allow_tools.includes(SNAPSHOT_TOOL)) continue;
    if (deny.has(normalizeMcpToolName(serverName, SNAPSHOT_TOOL))) continue;
    const hostKey = (srv.host ?? serverName).trim().toLowerCase();
    const trust = options.hostTrustProfiles.get(hostKey);
    if (resolveMcpToolPolicy(serverName, srv, SNAPSHOT_TOOL, trust).tier !== "allow") continue;
    if (!bridge.hasTool(serverName, SNAPSHOT_TOOL)) continue;
    sources.push({
      host: serverName,
      machine: hostKey,
      restricted: trust === "restricted",
      snapshot: async () =>
        parseBridgedSnapshot(await bridge.callTool(serverName, SNAPSHOT_TOOL, {})),
    });
  }
  return sources;
}

export function createFleetTool(
  fleet: Fleet,
  runReports?: (status: FleetStatus) => Promise<readonly RunReport[]>,
) {
  return defineTool({
    name: "fleet_status",
    description: `Show every coding agent across fleet hosts (${fleet.hosts.join(", ")}) as one tree: role, status, seconds in status, bl/repo/branch/run labels, cwd, and what each waits on (operator_question, operator_approval, auth, supervisor). \`attention\` ranks agents needing the operator: auth/error, orphaned, stale blocked, stalled, unreviewed done. ${runReports ? "`runs` reports each open run the assistant started or adopted: state, elapsed time, backlog item status and criteria, and each checkout's branch and uncommitted changes. " : ""}Unreachable hosts are marked, not fatal. Read-only.`,
    parameters: Type.Object(
      {
        host: Type.Optional(
          Type.String({ minLength: 1, maxLength: 64, description: "Limit to one host" }),
        ),
        run: Type.Optional(
          Type.String({
            pattern: "^[A-Za-z0-9._/-]{1,64}$",
            description: "Limit to agents labelled with this run ID",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args) {
      const status = await fleet.query({ host: args.host, run: args.run });
      const wantedHost = args.host?.trim().toLowerCase();
      const runs = runReports
        ? (await runReports(status)).filter(
            (r) =>
              (!wantedHost || r.host.toLowerCase() === wantedHost) &&
              (!args.run || r.id === args.run),
          )
        : null;
      return {
        content: [{ type: "text", text: JSON.stringify(runs ? { ...status, runs } : status) }],
      };
    },
  });
}

function formatAge(seconds: number | null): string | null {
  if (seconds === null) return null;
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86_400)}d`;
}

const MAX_AGENT_TITLE_CHARS = 72;

function codeSpan(text: string): string {
  return `\`${text.replaceAll("`", "'")}\``;
}

/** Shortens `/Users/<user>/...` or `/home/<user>/...` to `~/...` for display. */
export function formatDisplayCwd(cwd: string): string {
  return cwd.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
}

/**
 * Human-readable agent identity: redacted bounded `title`, else `name`, else shortened `cwd`,
 * else `id`, followed by `cwd` when present and distinct from the primary label.
 */
export function formatAgentIdentity(agent: {
  readonly id: string;
  readonly name?: string | null;
  readonly title?: string | null;
  readonly cwd?: string | null;
}): string[] {
  const rawTitle = agent.title ? redactInboxText(agent.title).replace(/\s+/g, " ").trim() : "";
  const title = rawTitle
    ? rawTitle.length > MAX_AGENT_TITLE_CHARS
      ? `${rawTitle.slice(0, MAX_AGENT_TITLE_CHARS - 1).trimEnd()}…`
      : rawTitle
    : null;
  const name = agent.name?.trim() || null;
  const rawCwd = agent.cwd?.trim() ? redactInboxText(formatDisplayCwd(agent.cwd.trim())) : null;
  const cwd = rawCwd ? codeSpan(rawCwd) : null;
  const label = title ?? (name ? codeSpan(name) : (cwd ?? codeSpan(agent.id)));
  return cwd && label !== cwd ? [label, cwd] : [label];
}

/** One compact line per attention entry, shared by `/fleet`, return briefs, and desk notices. */
export function formatAttentionLine(entry: FleetAttentionEntry): string {
  const parts = [
    ...formatAgentIdentity(entry),
    entry.host,
    `${entry.class} ${formatAge(entry.age_seconds)}`,
    entry.bl,
    entry.waiting_on ? `waits on ${entry.waiting_on}` : null,
  ];
  return parts.filter((p): p is string => Boolean(p)).join(" · ");
}

function formatNodeLine(node: FleetNode): string {
  const age = formatAge(node.status_seconds);
  const parts = [
    `\`${node.name ?? node.id}\``,
    node.role && node.role !== "agent" ? node.role : null,
    age ? `${node.status} ${age}` : node.status,
    node.bl ?? null,
    node.branch ? `\`${node.branch}\`` : null,
    node.waiting_on ? `waits on ${node.waiting_on}` : null,
    node.orphaned ? "orphaned" : null,
  ];
  return parts.filter((p): p is string => Boolean(p)).join(" · ");
}

/** Compact Markdown tree for `/fleet`. */
export function formatFleetTree(status: FleetStatus): string {
  const lines: string[] = [];
  if (status.attention && status.attention.length > 0) {
    lines.push("**Attention**");
    for (const entry of status.attention) lines.push(`- ${formatAttentionLine(entry)}`);
    lines.push("");
  }
  lines.push("**Fleet**");
  for (const host of status.hosts) {
    lines.push("");
    if (host.unreachable) {
      lines.push(`**${host.host}** · unreachable`);
      continue;
    }
    lines.push(`**${host.host}**${host.restricted ? " · restricted" : ""}`);
    if (host.agents.length === 0) lines.push("- no agents");
    const walk = (nodes: readonly FleetNode[], depth: number) => {
      for (const node of nodes) {
        lines.push(`${"  ".repeat(depth)}- ${formatNodeLine(node)}`);
        walk(node.children, depth + 1);
      }
    };
    walk(host.agents, 0);
  }
  return lines.join("\n");
}
