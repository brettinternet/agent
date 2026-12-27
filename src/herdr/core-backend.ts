import { existsSync } from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { redactInboxText } from "../inbox/store.ts";
import type { CommandRunner } from "../macos/runner.ts";
import {
  assertAllowedCwd,
  assertHerdrLayoutLabels,
  assertSafePositional,
  assertValidAgentName,
  assertValidBranchName,
  assertValidFleetLabels,
  assertValidUnblockKeys,
  assertValidUnblockText,
  expandHome,
  HERDR_CORE_NAME_RE,
  type HerdrAgentInfo,
  type HerdrAgentKind,
  type HerdrAgentStatus,
  type HerdrBackend,
  type HerdrClosePaneOptions,
  type HerdrClosePaneResult,
  type HerdrDocEvent,
  type HerdrDocSubscriptionHandlers,
  type HerdrOpenLayoutOptions,
  type HerdrOpenLayoutResult,
  type HerdrPaneInfo,
  type HerdrPromptAgentOptions,
  type HerdrPromptAgentResult,
  type HerdrReadResult,
  type HerdrServerStatus,
  type HerdrSessionSnapshot,
  type HerdrStartAgentOptions,
  type HerdrStartAgentResult,
  type HerdrSubscriptionHandle,
  type HerdrSubscriptionHandlers,
  type HerdrTabInfo,
  type HerdrUnblockAgentOptions,
  type HerdrUnblockAgentResult,
  type HerdrWorkspaceInfo,
  isRemoteCwdAllowed,
  MAX_READ_CHARS,
  normalizeAgentStatus,
  normalizeBlockedKind,
  normalizeTerminalLabels,
  parseHerdrCoreAddress,
  resolveTargetMachine,
} from "./backend.ts";

interface RawCoreStatus {
  state?: unknown;
  app?: unknown;
  kind?: unknown;
  msg?: unknown;
  title?: unknown;
}

interface RawCoreForeground {
  pid?: unknown;
  name?: unknown;
  argv?: unknown;
  cwd?: unknown;
}

interface RawCoreTerminal {
  address?: unknown;
  name?: unknown;
  argv?: unknown;
  cwd?: unknown;
  foreground?: RawCoreForeground | null;
  labels?: Record<string, unknown>;
  parent?: unknown;
  state?: unknown;
  status?: RawCoreStatus | null;
  status_ms?: unknown;
  turn?: unknown;
  reported?: unknown;
  template?: unknown;
  title?: unknown;
}

interface CorePolicyHelpers {
  assertAllowedMachine(machine?: string): string;
  isRestrictedMachine(machine?: string): boolean;
  getRestrictedReadRoots(machine: string): readonly string[];
  readonly allowedRoots: readonly string[];
  readonly allowedKinds: ReadonlySet<HerdrAgentKind>;
  readonly defaultKind: HerdrAgentKind;
  readonly defaultWorktree: boolean;
}

export interface HerdrCoreBackendOptions {
  readonly session: string;
  readonly socketPath?: string;
  readonly env?: Record<string, string | undefined>;
  readonly runner: CommandRunner;
  readonly policy: CorePolicyHelpers;
  /** Bounded wait for first-prompt delivery confirmation (default 20s). */
  readonly promptConfirmTimeoutMs?: number;
}

type FirstPromptOutcome = Pick<
  HerdrStartAgentResult,
  "prompted" | "status" | "blockedKind" | "reason"
>;

const KNOWN_AGENT_BINS = new Set(["pi", "claude", "codex"]);
const REQUEST_TIMEOUT_MS = 15_000;
const PROMPT_CONFIRM_TIMEOUT_MS = 20_000;
const PROMPT_CONFIRM_POLL_MS = 500;
const SUBSCRIBE_TIMEOUT_MS = 5_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolveHerdrCoreSocketPath(
  session: string,
  options: {
    socketOverride?: string;
    env?: Record<string, string | undefined>;
    platform?: NodeJS.Platform;
  } = {},
): string {
  const override = options.socketOverride?.trim();
  if (override) return expandHome(override);
  const platform = options.platform ?? process.platform;
  if (platform === "win32") {
    return `\\\\.\\pipe\\herdr-core-${session}`;
  }
  const env = options.env ?? process.env;
  const stateHome = env.XDG_STATE_HOME?.trim() || join(homedir(), ".local", "state");
  return join(stateHome, "herdr-core", session, `${session}.sock`);
}

function nextRequestId(prefix: string): string {
  return `agent-hc:${prefix}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function formatRpcError(method: string, errorObj: unknown): Error {
  if (isRecord(errorObj)) {
    const data = isRecord(errorObj.data) ? errorObj.data : undefined;
    const kind = typeof data?.kind === "string" ? data.kind : undefined;
    const message = typeof errorObj.message === "string" ? errorObj.message : "unknown error";
    const detail = kind && kind !== message ? `${kind}: ${message}` : message;
    return new Error(`herdr-core ${method} failed: ${detail}`);
  }
  return new Error(`herdr-core ${method} failed`);
}

function extractAgentKindFromTerminal(raw: RawCoreTerminal): string | null {
  const status = isRecord(raw.status) ? raw.status : undefined;
  if (typeof status?.app === "string" && status.app.trim()) return status.app.trim();
  if (typeof raw.template === "string" && raw.template.trim()) return raw.template.trim();
  if (Array.isArray(raw.argv) && typeof raw.argv[0] === "string" && raw.argv[0].trim()) {
    const bin = basename(raw.argv[0].trim());
    if (KNOWN_AGENT_BINS.has(bin)) return bin;
  }
  return null;
}

function isAgentTerminal(raw: RawCoreTerminal): boolean {
  if (isRecord(raw.status) && typeof raw.status.state === "string") return true;
  if (raw.reported === true) return true;
  if (typeof raw.template === "string" && raw.template.trim().length > 0) return true;
  if (Array.isArray(raw.argv) && typeof raw.argv[0] === "string") {
    return KNOWN_AGENT_BINS.has(basename(raw.argv[0].trim()));
  }
  return false;
}

function extractStatusSeq(raw: RawCoreTerminal): number {
  if (typeof raw.status_ms === "number" && Number.isFinite(raw.status_ms) && raw.status_ms > 0) {
    return raw.status_ms;
  }
  if (typeof raw.turn === "number" && Number.isFinite(raw.turn)) {
    return raw.turn;
  }
  return 0;
}

function normalizeNonNegativeInt(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return null;
}

function normalizeParentAddress(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return parseHerdrCoreAddress(trimmed)?.address ?? null;
}

function normalizeTerminalPane(raw: RawCoreTerminal): HerdrPaneInfo | null {
  if (typeof raw.address !== "string" || !raw.address.trim()) return null;
  const address = raw.address.trim();
  const labels = isRecord(raw.labels) ? raw.labels : undefined;
  const normalizedLabels = normalizeTerminalLabels(labels);
  const statusObj = isRecord(raw.status) ? raw.status : undefined;
  const hasStatus = typeof statusObj?.state === "string";
  const agentStatus: HerdrAgentStatus | null = hasStatus
    ? normalizeAgentStatus(statusObj.state)
    : isAgentTerminal(raw)
      ? "unknown"
      : null;
  const statusKind = agentStatus === "blocked" ? normalizeBlockedKind(statusObj?.kind) : undefined;
  const statusMs = normalizeNonNegativeInt(raw.status_ms);
  const turn = normalizeNonNegativeInt(raw.turn);
  const parent = normalizeParentAddress(raw.parent);
  const fg = isRecord(raw.foreground) ? raw.foreground : undefined;
  const title =
    (typeof raw.title === "string" && raw.title.trim()) ||
    (typeof statusObj?.title === "string" && statusObj.title.trim()) ||
    null;
  return {
    pane_id: address,
    tab_id: typeof labels?.["herdr.tab"] === "string" ? labels["herdr.tab"] : "",
    workspace_id: typeof labels?.["herdr.space"] === "string" ? labels["herdr.space"] : "",
    title,
    label: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : null,
    cwd: typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : null,
    foreground_cwd: typeof fg?.cwd === "string" && fg.cwd.trim() ? fg.cwd.trim() : null,
    focused: false,
    agent: extractAgentKindFromTerminal(raw),
    agent_status: agentStatus,
    ...(statusKind ? { status_kind: statusKind } : {}),
    ...(statusMs !== null ? { status_ms: statusMs } : {}),
    ...(turn !== null ? { turn } : {}),
    ...(normalizedLabels ? { labels: normalizedLabels } : {}),
    ...(parent ? { parent } : {}),
  };
}

function normalizeTerminalAgent(raw: RawCoreTerminal): HerdrAgentInfo | null {
  if (!isAgentTerminal(raw)) return null;
  if (typeof raw.address !== "string" || !raw.address.trim()) return null;
  const address = raw.address.trim();
  const labels = isRecord(raw.labels) ? raw.labels : undefined;
  const normalizedLabels = normalizeTerminalLabels(labels);
  const statusObj = isRecord(raw.status) ? raw.status : undefined;
  const agentStatus = normalizeAgentStatus(statusObj?.state);
  const statusKind = agentStatus === "blocked" ? normalizeBlockedKind(statusObj?.kind) : undefined;
  const statusMs = normalizeNonNegativeInt(raw.status_ms);
  const turn = normalizeNonNegativeInt(raw.turn);
  const parent = normalizeParentAddress(raw.parent);
  const fg = isRecord(raw.foreground) ? raw.foreground : undefined;
  const title =
    (typeof raw.title === "string" && raw.title.trim()) ||
    (typeof statusObj?.title === "string" && statusObj.title.trim()) ||
    null;
  return {
    name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : null,
    agent: extractAgentKindFromTerminal(raw),
    agent_status: agentStatus,
    ...(statusKind ? { status_kind: statusKind } : {}),
    ...(statusMs !== null ? { status_ms: statusMs } : {}),
    ...(turn !== null ? { turn } : {}),
    ...(normalizedLabels ? { labels: normalizedLabels } : {}),
    ...(parent ? { parent } : {}),
    pane_id: address,
    tab_id: typeof labels?.["herdr.tab"] === "string" ? labels["herdr.tab"] : "",
    workspace_id: typeof labels?.["herdr.space"] === "string" ? labels["herdr.space"] : "",
    title,
    cwd: typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : null,
    foreground_cwd: typeof fg?.cwd === "string" && fg.cwd.trim() ? fg.cwd.trim() : null,
    focused: false,
    state_change_seq: extractStatusSeq(raw),
  };
}

const STATUS_URGENCY: Readonly<Record<HerdrAgentStatus, number>> = {
  error: 6,
  blocked: 5,
  done: 4,
  working: 3,
  idle: 2,
  unknown: 1,
};

function mergeAgentStatus(
  current: HerdrAgentStatus | null,
  next: HerdrAgentStatus | null | undefined,
): HerdrAgentStatus | null {
  if (!next) return current;
  if (!current) return next;
  return STATUS_URGENCY[next] > STATUS_URGENCY[current] ? next : current;
}

function parseWhereLabel(where: string | undefined): { space?: string; tab?: string } {
  if (!where) return {};
  const trimmed = where.trim();
  if (!trimmed) return {};
  const sep = trimmed.indexOf(" / ");
  if (sep === -1) return { space: trimmed };
  const space = trimmed.slice(0, sep).trim();
  const tab = trimmed.slice(sep + 3).trim();
  return {
    ...(space ? { space } : {}),
    ...(tab ? { tab } : {}),
  };
}

/**
 * Derives `herdr-app` spaces and tabs from live terminals' `herdr.space`, `herdr.tab`, and
 * `where` labels so callers inspecting `herdr_snapshot` can reuse existing workspace/tab IDs.
 */
function buildSnapshotLayout(panes: readonly HerdrPaneInfo[]): {
  readonly workspaces: HerdrWorkspaceInfo[];
  readonly tabs: HerdrTabInfo[];
} {
  const spaces = new Map<
    string,
    {
      label: string;
      tabs: Set<string>;
      paneCount: number;
      focused: boolean;
      agentStatus: HerdrAgentStatus | null;
    }
  >();
  const tabs = new Map<
    string,
    {
      tabId: string;
      workspaceId: string;
      label: string;
      paneCount: number;
      focused: boolean;
      agentStatus: HerdrAgentStatus | null;
    }
  >();

  for (const pane of panes) {
    const spaceId = pane.workspace_id.trim();
    if (!spaceId) continue;
    const where = parseWhereLabel(pane.labels?.where);
    const existingSpace = spaces.get(spaceId);
    if (existingSpace) {
      if (existingSpace.label === spaceId && where.space) existingSpace.label = where.space;
      existingSpace.paneCount += 1;
      existingSpace.focused = existingSpace.focused || pane.focused;
      existingSpace.agentStatus = mergeAgentStatus(existingSpace.agentStatus, pane.agent_status);
    } else {
      spaces.set(spaceId, {
        label: where.space ?? spaceId,
        tabs: new Set<string>(),
        paneCount: 1,
        focused: pane.focused,
        agentStatus: pane.agent_status ?? null,
      });
    }

    const tabId = pane.tab_id.trim();
    if (!tabId) continue;
    spaces.get(spaceId)?.tabs.add(tabId);
    const tabKey = `${spaceId}\0${tabId}`;
    const existingTab = tabs.get(tabKey);
    if (existingTab) {
      if (existingTab.label === tabId && where.tab) existingTab.label = where.tab;
      existingTab.paneCount += 1;
      existingTab.focused = existingTab.focused || pane.focused;
      existingTab.agentStatus = mergeAgentStatus(existingTab.agentStatus, pane.agent_status);
    } else {
      tabs.set(tabKey, {
        tabId,
        workspaceId: spaceId,
        label: where.tab ?? tabId,
        paneCount: 1,
        focused: pane.focused,
        agentStatus: pane.agent_status ?? null,
      });
    }
  }

  return {
    workspaces: Array.from(spaces.entries()).map(([workspace_id, info]) => ({
      workspace_id,
      label: info.label,
      focused: info.focused,
      tab_count: info.tabs.size,
      pane_count: info.paneCount,
      agent_status: info.agentStatus,
    })),
    tabs: Array.from(tabs.values()).map((info) => ({
      tab_id: info.tabId,
      workspace_id: info.workspaceId,
      label: info.label,
      focused: info.focused,
      pane_count: info.paneCount,
      agent_status: info.agentStatus,
    })),
  };
}

function sanitizeWorktreeDirName(branch: string): string {
  return (
    branch
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 64) || "worktree"
  );
}

/**
 * Direct JSON-RPC 2.0 Unix domain socket backend for `herdr-core` (`hc`).
 *
 * Strictly enforces local vs federated `<machine>/t<id>` scoping so connected
 * remote peers on the local core never leak across `allowed_machines` or
 * `restricted_read_roots` boundaries.
 */
export class HerdrCoreBackend implements HerdrBackend {
  private readonly socketPath: string;
  private readonly runner: CommandRunner;
  private readonly policy: CorePolicyHelpers;
  private readonly promptConfirmTimeoutMs: number;

  constructor(options: HerdrCoreBackendOptions) {
    this.promptConfirmTimeoutMs = options.promptConfirmTimeoutMs ?? PROMPT_CONFIRM_TIMEOUT_MS;
    this.socketPath = resolveHerdrCoreSocketPath(options.session, {
      socketOverride: options.socketPath,
      env: options.env,
    });
    this.runner = options.runner;
    this.policy = options.policy;
  }

  getSocketPath(): string {
    return this.socketPath;
  }

  private request<T>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    const id = nextRequestId(method);
    const payload = `${JSON.stringify({ id, jsonrpc: "2.0", method, params })}\n`;

    return new Promise<T>((resolvePromise, rejectPromise) => {
      let settled = false;
      let buffer = "";
      const socket = net.createConnection(this.socketPath);
      socket.unref?.();

      const finish = (
        outcome:
          | { readonly ok: true; readonly value: T }
          | { readonly ok: false; readonly error: Error },
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.destroy();
        if (outcome.ok) resolvePromise(outcome.value);
        else rejectPromise(outcome.error);
      };

      const timer = setTimeout(() => {
        finish({ ok: false, error: new Error(`herdr-core ${method} timed out`) });
      }, timeoutMs);
      timer.unref?.();

      socket.on("error", (err) => {
        finish({
          ok: false,
          error: new Error(`herdr-core socket error (${method}): ${err.message}`),
        });
      });

      socket.on("connect", () => {
        socket.write(payload);
      });

      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        for (;;) {
          const nl = buffer.indexOf("\n");
          if (nl === -1) break;
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          const parsed = parseJsonLine(line);
          if (!parsed || parsed.id !== id) continue;
          if ("error" in parsed && parsed.error !== undefined) {
            finish({ ok: false, error: formatRpcError(method, parsed.error) });
            return;
          }
          finish({ ok: true, value: parsed.result as T });
          return;
        }
      });

      socket.on("end", () => {
        finish({
          ok: false,
          error: new Error(`herdr-core socket closed before responding (${method})`),
        });
      });
    });
  }

  async serverStatus(): Promise<HerdrServerStatus> {
    try {
      const res = await this.request<{ version?: string }>("server.status", {}, 3_000);
      return {
        running: true,
        socket: this.socketPath,
        version: typeof res.version === "string" ? res.version : null,
        protocol: 1,
      };
    } catch {
      return {
        running: false,
        socket: this.socketPath,
      };
    }
  }

  private async listScopedTerminals(machine?: string): Promise<RawCoreTerminal[]> {
    const allowedMachine = this.policy.assertAllowedMachine(machine);
    const res = await this.request<{ terminals?: RawCoreTerminal[] }>("terminal.list", {
      all: false,
    });
    const all = Array.isArray(res.terminals) ? res.terminals : [];
    const targetMachineLower = allowedMachine.toLowerCase();

    return all.filter((item) => {
      if (typeof item.address !== "string") return false;
      const parsed = parseHerdrCoreAddress(item.address);
      if (!parsed) return false;
      if (!targetMachineLower) {
        // Local call: never leak federated remote machines' terminals.
        return parsed.machine === "";
      }
      return parsed.machine.toLowerCase() === targetMachineLower;
    });
  }

  async snapshot(machine?: string): Promise<HerdrSessionSnapshot> {
    const terminals = await this.listScopedTerminals(machine);
    const panes: HerdrPaneInfo[] = [];
    const agents: HerdrAgentInfo[] = [];
    for (const term of terminals) {
      const pane = normalizeTerminalPane(term);
      if (pane) panes.push(pane);
      const agent = normalizeTerminalAgent(term);
      if (agent) agents.push(agent);
    }
    const { workspaces, tabs } = buildSnapshotLayout(panes);
    return {
      workspaces,
      tabs,
      panes,
      agents,
      focused_workspace_id: null,
      focused_tab_id: null,
      focused_pane_id: null,
    };
  }

  async listAgents(machine?: string): Promise<HerdrAgentInfo[]> {
    const terminals = await this.listScopedTerminals(machine);
    const agents: HerdrAgentInfo[] = [];
    for (const term of terminals) {
      const agent = normalizeTerminalAgent(term);
      if (agent) agents.push(agent);
    }
    return agents;
  }

  private async resolveScopedTerminal(
    target: string,
    machine?: string,
  ): Promise<{ terminal: RawCoreTerminal; address: string; machine: string }> {
    const trimmed = target.trim();
    if (!trimmed) throw new Error("Invalid herdr-core target");
    const effectiveMachine = this.policy.assertAllowedMachine(
      resolveTargetMachine(machine, trimmed),
    );
    const parsedAddr = parseHerdrCoreAddress(trimmed);
    const lookupAddr = parsedAddr
      ? effectiveMachine
        ? `${effectiveMachine}/${parsedAddr.terminal}`
        : parsedAddr.terminal
      : null;

    if (!lookupAddr && !HERDR_CORE_NAME_RE.test(trimmed)) {
      throw new Error(`Invalid herdr-core target "${target}"`);
    }

    const terminals = await this.listScopedTerminals(effectiveMachine || undefined);
    let found: RawCoreTerminal | undefined;
    if (lookupAddr) {
      found = terminals.find(
        (t) => typeof t.address === "string" && t.address.trim() === lookupAddr,
      );
    } else {
      found = terminals.find((t) => typeof t.name === "string" && t.name.trim() === trimmed);
    }

    if (!found || typeof found.address !== "string") {
      throw new Error(
        effectiveMachine
          ? `herdr-core terminal not found on ${effectiveMachine}: ${trimmed}`
          : `herdr-core terminal not found: ${trimmed}`,
      );
    }

    // Re-fetch via terminal.get to populate live `foreground.cwd`.
    let detailed = found;
    try {
      const fetched = await this.request<RawCoreTerminal>("terminal.get", {
        terminal: found.address,
      });
      if (isRecord(fetched) && typeof fetched.address === "string") {
        detailed = fetched;
      }
    } catch {
      // Fall back to list record if terminal.get fails transiently.
    }

    return {
      terminal: detailed,
      address: found.address,
      machine: effectiveMachine,
    };
  }

  async getAgent(target: string, machine?: string): Promise<HerdrAgentInfo> {
    const { terminal, address } = await this.resolveScopedTerminal(target, machine);
    const normalized = normalizeTerminalAgent(terminal);
    if (!normalized) {
      // Also allow targeting a live terminal that hasn't emitted 7501 yet if explicitly addressed.
      const pane = normalizeTerminalPane(terminal);
      if (!pane) throw new Error(`herdr-core agent not found: ${address}`);
      return {
        name: pane.label ?? null,
        agent: pane.agent ?? null,
        agent_status: pane.agent_status ?? "unknown",
        pane_id: pane.pane_id,
        tab_id: pane.tab_id,
        workspace_id: pane.workspace_id,
        title: pane.title ?? null,
        cwd: pane.cwd ?? null,
        foreground_cwd: pane.foreground_cwd ?? null,
        focused: false,
        state_change_seq: extractStatusSeq(terminal),
      };
    }
    return normalized;
  }

  async readTarget(
    target: string,
    options: {
      lines?: number;
      source?: "visible" | "recent" | "recent-unwrapped";
      machine?: string;
    } = {},
  ): Promise<HerdrReadResult> {
    const { terminal, address, machine } = await this.resolveScopedTerminal(
      target,
      options.machine,
    );

    if (machine && this.policy.isRestrictedMachine(machine)) {
      const readRoots = this.policy.getRestrictedReadRoots(machine);
      if (readRoots.length === 0) {
        throw new Error(
          `herdr_read is hard-denied on restricted machine "${machine}" (no herdr.restricted_read_roots allowlist configured)`,
        );
      }
      const fg = isRecord(terminal.foreground) ? terminal.foreground : undefined;
      const targetCwd =
        (typeof fg?.cwd === "string" && fg.cwd.trim()) ||
        (typeof terminal.cwd === "string" && terminal.cwd.trim()) ||
        null;
      if (!isRemoteCwdAllowed(targetCwd, readRoots)) {
        throw new Error(
          `herdr_read denied on restricted machine "${machine}": pane cwd "${targetCwd ?? "(unknown)"}" is outside herdr.restricted_read_roots`,
        );
      }
    }

    const lines =
      options.source === "visible" ? 0 : Math.min(Math.max(options.lines ?? 80, 1), 200);
    const readRes = await this.request<{ text?: string }>("terminal.read", {
      terminal: address,
      lines,
    });
    const rawText = typeof readRes.text === "string" ? readRes.text : "";
    const overLimit = rawText.length > MAX_READ_CHARS;
    const text = overLimit ? rawText.slice(rawText.length - MAX_READ_CHARS) : rawText;
    return {
      pane_id: address,
      text,
      truncated: overLimit,
    };
  }

  private async createLocalWorktree(
    canonicalRepoCwd: string,
    branch: string,
    base?: string,
  ): Promise<string> {
    const safeBranch = assertValidBranchName(branch);
    const dirName = sanitizeWorktreeDirName(safeBranch);
    const wtPath = resolve(canonicalRepoCwd, ".worktrees", dirName);
    const argv = ["git", "-C", canonicalRepoCwd, "worktree", "add", "-b", safeBranch, wtPath];
    if (base) {
      argv.push(assertValidBranchName(base));
    }
    const result = await this.runner.exec(argv, { timeoutMs: 30_000 });
    if (result.exitCode !== 0) {
      const detail = result.stderr.trim().slice(0, 200) || `exit ${result.exitCode}`;
      throw new Error(`git worktree add failed: ${detail}`);
    }
    return wtPath;
  }

  async openLayout(options: HerdrOpenLayoutOptions): Promise<HerdrOpenLayoutResult> {
    const allowedMachine = this.policy.assertAllowedMachine(options.machine);
    const { workspaceLabel, tabLabel } = assertHerdrLayoutLabels(
      options.workspaceLabel,
      options.tabLabel,
    );
    const canonicalCwd = allowedMachine
      ? assertSafePositional(options.cwd, "cwd")
      : await assertAllowedCwd(options.cwd, this.policy.allowedRoots);

    let effectiveCwd = canonicalCwd;
    let worktreePath: string | undefined;
    if (options.worktreeBranch) {
      if (allowedMachine) {
        throw new Error(
          "herdr-core worktree creation is only supported on the local machine; pass an explicit remote cwd instead",
        );
      }
      worktreePath = await this.createLocalWorktree(
        canonicalCwd,
        options.worktreeBranch,
        options.worktreeBase,
      );
      effectiveCwd = worktreePath;
    }

    const labels: Record<string, string> = {
      "herdr.space": workspaceLabel,
      "herdr.tab": tabLabel,
    };

    const runRes = await this.request<{ address?: string }>(
      "terminal.run",
      {
        cwd: effectiveCwd,
        keep: true,
        no_parent: true,
        no_notify: true,
        outlive_parent: true,
        labels,
        ...(allowedMachine ? { on: allowedMachine } : {}),
      },
      30_000,
    );
    if (!runRes.address) {
      throw new Error("herdr-core terminal.run returned no terminal address");
    }
    return {
      workspaceId: workspaceLabel,
      tabId: tabLabel,
      paneId: runRes.address,
      ...(worktreePath ? { worktreePath } : {}),
    };
  }

  async startAgent(options: HerdrStartAgentOptions): Promise<HerdrStartAgentResult> {
    const name = assertValidAgentName(options.name);
    const fleetLabels = assertValidFleetLabels(options.labels ?? {});
    const { workspaceLabel, tabLabel } = assertHerdrLayoutLabels(
      options.workspaceLabel,
      options.tabLabel,
    );
    const promptText = options.prompt?.trim();
    if (promptText?.includes("\0")) throw new Error("Invalid prompt");
    const kind = options.kind ?? this.policy.defaultKind;
    if (!this.policy.allowedKinds.has(kind)) {
      throw new Error(`Herdr agent kind not allowlisted: ${kind}`);
    }

    const allowedMachine = this.policy.assertAllowedMachine(options.machine);
    const canonicalCwd = allowedMachine
      ? assertSafePositional(options.cwd, "cwd")
      : await assertAllowedCwd(options.cwd, this.policy.allowedRoots);

    const isGitRepo = !allowedMachine && existsSync(resolve(canonicalCwd, ".git"));
    const shouldCreateWorktree =
      !options.usePrimaryCheckout &&
      !allowedMachine &&
      (Boolean(options.worktreeBranch) || (this.policy.defaultWorktree && isGitRepo));

    let effectiveCwd = canonicalCwd;
    let worktreePath: string | undefined;
    if (shouldCreateWorktree) {
      const branch = assertValidBranchName(options.worktreeBranch ?? `agent/${name}`);
      worktreePath = await this.createLocalWorktree(canonicalCwd, branch, options.worktreeBase);
      effectiveCwd = worktreePath;
    }

    const argv = kind === "codex" ? ["codex", "--no-daemon"] : [kind];
    const labels: Record<string, string> = {
      ...fleetLabels,
      "herdr.space": workspaceLabel,
      "herdr.tab": tabLabel,
    };

    const runRes = await this.request<{ address?: string }>(
      "terminal.run",
      {
        argv,
        cwd: effectiveCwd,
        name,
        keep: true,
        no_parent: true,
        no_notify: true,
        outlive_parent: true,
        labels,
        ...(allowedMachine ? { on: allowedMachine } : {}),
      },
      35_000,
    );
    const address = runRes.address;
    if (!address) {
      throw new Error("herdr-core terminal.run returned no terminal address");
    }

    const launched = {
      name,
      kind,
      workspaceId: workspaceLabel,
      tabId: tabLabel,
      paneId: address,
      ...(worktreePath ? { worktreePath } : {}),
    };
    if (!promptText) return { ...launched, prompted: false };
    return {
      ...launched,
      ...(await this.deliverFirstPrompt(address, promptText, allowedMachine || undefined)),
    };
  }

  /**
   * Sends the launch prompt at most once and confirms delivery from herdr-core state: the
   * terminal must go `working` or advance its turn within the bounded wait. Never throws
   * after launch, so the caller keeps the live terminal and its watch.
   */
  private async deliverFirstPrompt(
    address: string,
    promptText: string,
    machine: string | undefined,
  ): Promise<FirstPromptOutcome> {
    const readFirst = `read the terminal (herdr_read ${address}) before sending again; the prompt may still have arrived`;
    const notDelivered = (
      reason: string,
      info?: HerdrAgentInfo | null,
      hint = readFirst,
    ): FirstPromptOutcome => ({
      prompted: false,
      ...(info ? { status: info.agent_status } : {}),
      ...(info?.status_kind ? { blockedKind: info.status_kind } : {}),
      reason: `${reason}; ${hint}`,
    });
    const blockedHint = `resolve it with herdr_unblock, then read the terminal (herdr_read ${address}) before sending the prompt`;

    // Wait briefly for the interactive agent to settle before checking readiness.
    await this.request("terminal.wait", { terminal: address, timeout: 15 }, 20_000).catch(() => {});
    const before = await this.getAgent(address, machine).catch(() => null);
    if (!before) {
      return notDelivered("prompt not sent: terminal not found after launch");
    }
    if (before.agent_status === "blocked") {
      return notDelivered("prompt not sent: agent is blocked at start", before, blockedHint);
    }
    if (before.agent_status === "error") {
      return notDelivered("prompt not sent: agent reported an error at start", before);
    }

    let baselineTurn = before.turn ?? 0;
    try {
      const sent = await this.request<{ turn?: unknown }>(
        "terminal.send",
        { terminal: address, text: promptText },
        15_000,
      );
      baselineTurn = normalizeNonNegativeInt(sent?.turn) ?? baselineTurn;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      return notDelivered(`prompt send failed: ${detail}`, before);
    }

    const deadline = Date.now() + this.promptConfirmTimeoutMs;
    let last: HerdrAgentInfo | null = before;
    for (;;) {
      const info = await this.getAgent(address, machine).catch(() => null);
      if (info) {
        last = info;
        const advanced = (info.turn ?? 0) > baselineTurn;
        if (info.agent_status === "working" || advanced) {
          return { prompted: true, status: info.agent_status };
        }
        if (info.agent_status === "blocked") {
          return notDelivered("prompt not confirmed: agent is blocked", info, blockedHint);
        }
        if (info.agent_status === "error") {
          return notDelivered("prompt not confirmed: agent reported an error", info);
        }
      }
      if (Date.now() >= deadline) break;
      await Bun.sleep(PROMPT_CONFIRM_POLL_MS);
    }
    return notDelivered(
      `prompt not confirmed within ${Math.round(this.promptConfirmTimeoutMs / 1000)}s`,
      last,
    );
  }

  async promptAgent(options: HerdrPromptAgentOptions): Promise<HerdrPromptAgentResult> {
    const info = await this.getAgent(options.target, options.machine);
    if (info.agent_status === "blocked") {
      throw new Error(
        `Refusing to prompt blocked agent "${options.target}": read its pane and ask the operator instead of auto-unblocking.`,
      );
    }
    if (info.agent_status === "working") {
      const stalled =
        options.expectedTurn !== undefined &&
        info.turn !== undefined &&
        info.turn !== null &&
        info.turn === options.expectedTurn;
      if (!stalled) {
        throw new Error(
          options.expectedTurn === undefined
            ? `Agent "${options.target}" is currently working; wait until it reaches idle or done.`
            : `Agent "${options.target}" is working past turn ${options.expectedTurn}; it is no longer stalled.`,
        );
      }
    }
    if (info.agent_status === "error") {
      throw new Error(
        `Refusing to prompt errored agent "${options.target}": read its terminal output first.`,
      );
    }
    if (info.focused) {
      throw new Error(
        `Refusing to prompt focused agent "${options.target}" while the user is actively viewing it.`,
      );
    }
    const promptText = options.prompt.trim();
    if (!promptText || promptText.includes("\0")) {
      throw new Error("Invalid prompt");
    }
    await this.request("terminal.send", { terminal: info.pane_id, text: promptText }, 15_000);
    return {
      target: info.name ?? info.pane_id,
      paneId: info.pane_id,
      status: info.agent_status,
    };
  }

  async unblockAgent(options: HerdrUnblockAgentOptions): Promise<HerdrUnblockAgentResult> {
    const hasKeys = options.keys !== undefined && options.keys.length > 0;
    const hasText = options.text !== undefined && options.text.trim().length > 0;
    if (hasKeys === hasText) {
      throw new Error("herdr_unblock requires exactly one of keys or text");
    }
    if (
      !Number.isInteger(options.expectedStatusMs) ||
      options.expectedStatusMs < 0 ||
      !Number.isInteger(options.expectedTurn) ||
      options.expectedTurn < 0
    ) {
      throw new Error(
        "herdr_unblock requires non-negative integer expected_status_ms and expected_turn preconditions",
      );
    }

    const validatedKeys = hasKeys ? assertValidUnblockKeys(options.keys ?? []) : undefined;
    const validatedText = hasText ? assertValidUnblockText(options.text ?? "") : undefined;

    const info = await this.getAgent(options.target, options.machine);
    if (info.agent_status !== "blocked") {
      throw new Error(
        `Refusing to unblock "${options.target}": terminal is currently "${info.agent_status}", not "blocked".`,
      );
    }
    if (info.status_kind === "auth") {
      throw new Error(
        `Refusing to unblock "${options.target}": interactive auth prompts must be handled directly in Herdr, never via chat/key forwarding.`,
      );
    }
    if (info.focused) {
      throw new Error(
        `Refusing to unblock focused terminal "${options.target}" while the user is actively viewing it.`,
      );
    }
    if (info.status_ms === undefined || info.status_ms === null) {
      throw new Error(
        `Refusing to unblock "${options.target}": terminal does not report status_ms for CAS verification.`,
      );
    }
    if (info.status_ms !== options.expectedStatusMs) {
      throw new Error(
        `Refusing to unblock "${options.target}": terminal status_ms changed (expected ${options.expectedStatusMs}, current ${info.status_ms}).`,
      );
    }
    if (info.turn === undefined || info.turn === null) {
      throw new Error(
        `Refusing to unblock "${options.target}": terminal does not report turn for CAS verification.`,
      );
    }
    if (info.turn !== options.expectedTurn) {
      throw new Error(
        `Refusing to unblock "${options.target}": terminal turn changed (expected ${options.expectedTurn}, current ${info.turn}).`,
      );
    }

    let method: "keys" | "send";
    if (validatedKeys) {
      method = "keys";
      await this.request("terminal.keys", { terminal: info.pane_id, keys: validatedKeys }, 15_000);
    } else {
      method = "send";
      await this.request(
        "terminal.send",
        {
          terminal: info.pane_id,
          text: validatedText,
          force: true,
          if: "blocked",
        },
        15_000,
      );
    }

    const verifyDelayMs = Math.min(Math.max(options.verifyDelayMs ?? 250, 0), 2_000);
    if (verifyDelayMs > 0) {
      await Bun.sleep(verifyDelayMs);
    }

    const after = await this.getAgent(info.pane_id, options.machine).catch(() => null);
    const currentStatus: HerdrAgentStatus = after?.agent_status ?? "unknown";
    const currentTurn = typeof after?.turn === "number" ? after.turn : null;
    const currentStatusMs = typeof after?.status_ms === "number" ? after.status_ms : null;
    const unblocked =
      currentStatus !== "blocked" || (currentTurn !== null && currentTurn > options.expectedTurn);

    let tail: string | undefined;
    try {
      const read = await this.readTarget(info.pane_id, {
        lines: 20,
        machine: options.machine,
      });
      const redacted = redactInboxText(read.text).trim();
      if (redacted) {
        tail = redacted.slice(-600);
      }
    } catch {
      // Omit tail cleanly when restricted_read_roots forbids reads or terminal exited.
    }

    return {
      target: info.name ?? info.pane_id,
      paneId: info.pane_id,
      method,
      delivered: true,
      unblocked,
      previousStatus: info.agent_status,
      currentStatus,
      previousTurn: options.expectedTurn,
      currentTurn,
      previousStatusMs: options.expectedStatusMs,
      currentStatusMs,
      ...(tail ? { tail } : {}),
    };
  }

  async closePane(options: HerdrClosePaneOptions): Promise<HerdrClosePaneResult> {
    const { address } = await this.resolveScopedTerminal(options.target, options.machine);
    await this.request("terminal.kill", { terminal: address }, 15_000);
    await this.request("terminal.rm", { terminal: address }, 5_000).catch(() => {});
    return {
      paneId: address,
    };
  }

  subscribe(handlers: HerdrSubscriptionHandlers): Promise<HerdrSubscriptionHandle> {
    const id = nextRequestId("sub");
    return new Promise((resolvePromise, rejectPromise) => {
      let acked = false;
      let closedByCaller = false;
      let closeReported = false;
      let buffer = "";

      const socket = net.createConnection(this.socketPath);
      socket.unref?.();

      const handle: HerdrSubscriptionHandle = {
        close() {
          if (closedByCaller) return;
          closedByCaller = true;
          clearTimeout(ackTimer);
          socket.destroy();
        },
      };

      const reportClose = (err?: Error) => {
        if (closedByCaller || closeReported) return;
        closeReported = true;
        clearTimeout(ackTimer);
        socket.destroy();
        if (!acked) {
          rejectPromise(err ?? new Error("herdr-core subscription closed before starting"));
          return;
        }
        handlers.onClose(err);
      };

      const ackTimer = setTimeout(() => {
        reportClose(new Error("herdr-core events.subscribe timed out"));
      }, SUBSCRIBE_TIMEOUT_MS);
      ackTimer.unref?.();

      socket.on("error", (err) => reportClose(err));
      socket.on("end", () => reportClose());
      socket.on("close", () => reportClose());

      socket.on("connect", () => {
        if (closedByCaller) {
          socket.destroy();
          return;
        }
        socket.write(
          `${JSON.stringify({
            id,
            jsonrpc: "2.0",
            method: "events.subscribe",
            params: {},
          })}\n`,
        );
      });

      socket.on("data", (chunk) => {
        if (closedByCaller) return;
        buffer += chunk.toString("utf8");
        for (;;) {
          const nl = buffer.indexOf("\n");
          if (nl === -1) break;
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          const parsed = parseJsonLine(line);
          if (!parsed) continue;

          if (!acked) {
            if (parsed.id !== id) continue;
            if ("error" in parsed && parsed.error !== undefined) {
              reportClose(formatRpcError("events.subscribe", parsed.error));
              return;
            }
            const result = parsed.result;
            if (isRecord(result) && Array.isArray(result.terminals)) {
              acked = true;
              clearTimeout(ackTimer);
              resolvePromise(handle);
              continue;
            }
            reportClose(new Error("Unexpected events.subscribe response from herdr-core"));
            return;
          }

          if (parsed.method === "event" && isRecord(parsed.params)) {
            const type = typeof parsed.params.type === "string" ? parsed.params.type : "";
            const terminal =
              typeof parsed.params.terminal === "string" ? parsed.params.terminal : undefined;
            if (type === "missed") {
              handlers.onEvent({ machine: "", type: "missed" });
              continue;
            }
            if (
              type === "status" ||
              type === "turn" ||
              type === "finished" ||
              type === "removed" ||
              type === "lost" ||
              type === "created" ||
              type === "restarted"
            ) {
              const parsedAddr = terminal ? parseHerdrCoreAddress(terminal) : null;
              handlers.onEvent({
                machine: parsedAddr?.machine ?? "",
                type,
                terminal,
              });
            }
          }
        }
      });
    });
  }

  async setDoc(name: string, value: unknown, machine?: string): Promise<void> {
    const trimmedName = name.trim();
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(trimmedName)) {
      throw new Error(`Invalid herdr-core document name: "${name}"`);
    }
    const targetMachine =
      machine?.trim() && machine.trim() !== "local" ? machine.trim() : undefined;
    const onParam = targetMachine ? { on: targetMachine } : {};

    for (let attempt = 0; attempt < 2; attempt++) {
      let version = 0;
      try {
        const existing = await this.request("doc.get", { name: trimmedName, ...onParam }, 5_000);
        if (isRecord(existing) && typeof existing.version === "number" && existing.version >= 0) {
          version = existing.version;
        }
      } catch {
        version = 0;
      }

      try {
        await this.request(
          "doc.set",
          {
            name: trimmedName,
            value,
            version,
            ...onParam,
          },
          5_000,
        );
        return;
      } catch (err) {
        if (attempt === 0 && err instanceof Error && /version|conflict/i.test(err.message)) {
          continue;
        }
        throw err;
      }
    }
  }

  subscribeDocs(
    prefixes: readonly string[],
    handlers: HerdrDocSubscriptionHandlers,
  ): HerdrSubscriptionHandle {
    let closedByCaller = false;
    let socket: net.Socket | null = null;
    let acked = false;
    let reportedClose = false;
    let buffer = "";
    const id = nextRequestId("doc");

    const handle: HerdrSubscriptionHandle = {
      close: () => {
        closedByCaller = true;
        if (socket) {
          socket.destroy();
          socket = null;
        }
      },
    };

    const reportClose = (err?: Error) => {
      if (reportedClose) return;
      reportedClose = true;
      if (socket) {
        socket.destroy();
        socket = null;
      }
      if (!closedByCaller) {
        if (err) handlers.onError?.(err);
        handlers.onClose?.();
      }
    };

    const emitDoc = (raw: Record<string, unknown>) => {
      const name = typeof raw.name === "string" ? raw.name.trim() : "";
      if (!name) return;
      const machine =
        typeof raw.machine === "string" && raw.machine.trim()
          ? raw.machine.trim()
          : typeof raw.on === "string" && raw.on.trim()
            ? raw.on.trim()
            : undefined;
      const version = typeof raw.version === "number" ? raw.version : undefined;
      const docEvent: HerdrDocEvent = {
        name,
        ...(machine ? { machine } : {}),
        value: raw.value,
        ...(version !== undefined ? { version } : {}),
      };
      handlers.onDoc(docEvent);
    };

    const socketPath = this.socketPath;
    socket = net.createConnection(socketPath);
    socket.unref?.();
    const ackTimer = setTimeout(() => {
      if (!acked) reportClose(new Error("herdr-core doc events.subscribe timed out"));
    }, SUBSCRIBE_TIMEOUT_MS);
    ackTimer.unref?.();

    socket.on("error", (err) => {
      clearTimeout(ackTimer);
      reportClose(err);
    });
    socket.on("end", () => {
      clearTimeout(ackTimer);
      reportClose();
    });
    socket.on("close", () => {
      clearTimeout(ackTimer);
      reportClose();
    });

    socket.on("connect", () => {
      if (closedByCaller || !socket) {
        socket?.destroy();
        return;
      }
      socket.write(
        `${JSON.stringify({
          id,
          jsonrpc: "2.0",
          method: "events.subscribe",
          params: { docs: [...prefixes] },
        })}\n`,
      );
    });

    socket.on("data", (chunk) => {
      if (closedByCaller) return;
      buffer += chunk.toString("utf8");
      for (;;) {
        const nl = buffer.indexOf("\n");
        if (nl === -1) break;
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const parsed = parseJsonLine(line);
        if (!parsed) continue;

        if (!acked) {
          if (parsed.id !== id) continue;
          clearTimeout(ackTimer);
          if ("error" in parsed && parsed.error !== undefined) {
            reportClose(formatRpcError("events.subscribe", parsed.error));
            return;
          }
          acked = true;
          if (isRecord(parsed.result) && Array.isArray(parsed.result.docs)) {
            for (const entry of parsed.result.docs) {
              if (isRecord(entry)) emitDoc(entry);
            }
          }
          continue;
        }

        if (parsed.method === "event" && isRecord(parsed.params)) {
          if (parsed.params.type === "doc") {
            emitDoc(parsed.params);
          }
        }
      }
    });

    return handle;
  }
}
