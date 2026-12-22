import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, relative, resolve } from "node:path";
import type { TrustProfile } from "../config-primitives.ts";
import { bunCommandRunner, type CommandRunner } from "../macos/runner.ts";
import type { HerdrConfig } from "./extension.ts";

export type HerdrAgentKind = "pi" | "claude" | "codex";
export type HerdrAgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";
export type HerdrWatchState = HerdrAgentStatus | "absent";

export interface HerdrWorkspaceInfo {
  workspace_id: string;
  label: string;
  focused: boolean;
  tab_count: number;
  pane_count: number;
  agent_status?: HerdrAgentStatus | null;
  worktree?: unknown;
}

export interface HerdrTabInfo {
  tab_id: string;
  workspace_id: string;
  label: string;
  focused: boolean;
  pane_count: number;
  agent_status?: HerdrAgentStatus | null;
}

export interface HerdrPaneInfo {
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  title?: string | null;
  label?: string | null;
  cwd?: string | null;
  foreground_cwd?: string | null;
  focused: boolean;
  agent?: string | null;
  agent_status?: HerdrAgentStatus | null;
}

export interface HerdrAgentInfo {
  name?: string | null;
  agent?: string | null;
  agent_status: HerdrAgentStatus;
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  title?: string | null;
  cwd?: string | null;
  foreground_cwd?: string | null;
  focused: boolean;
  state_change_seq?: number;
}

export interface HerdrSessionSnapshot {
  workspaces: HerdrWorkspaceInfo[];
  tabs: HerdrTabInfo[];
  panes: HerdrPaneInfo[];
  agents: HerdrAgentInfo[];
  focused_workspace_id?: string | null;
  focused_tab_id?: string | null;
  focused_pane_id?: string | null;
}

export interface HerdrServerStatus {
  running: boolean;
  socket?: string | null;
  version?: string | null;
  protocol?: number | null;
}

const LIVE_NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;
export const HERDR_ID_RE = /^w[a-zA-Z0-9]{1,16}(?::(?:t|p)[a-zA-Z0-9]{1,16})?$/;
export const HERDR_SCOPED_ID_RE = /^w[a-zA-Z0-9]{1,16}:(?:t|p)[a-zA-Z0-9]{1,16}$/;
const BRANCH_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,127}$/;
const RESERVED_GLOBAL_FLAGS = new Set([
  "--session",
  "--machine",
  "--remote",
  "--remote-keybindings",
  "--handoff",
  "--help",
  "-h",
  "help",
]);
const MAX_READ_CHARS = 16_000;

export function assertValidAgentName(name: string): string {
  const trimmed = name.trim();
  if (!LIVE_NAME_RE.test(trimmed)) {
    throw new Error(`Invalid Herdr agent name "${name}": must match /^[a-z][a-z0-9_-]{0,31}$/`);
  }
  return trimmed;
}

export function assertValidHerdrId(id: string): string {
  const trimmed = id.trim();
  if (!HERDR_ID_RE.test(trimmed)) {
    throw new Error(`Invalid Herdr ID: ${id}`);
  }
  return trimmed;
}

export function assertValidBranchName(branch: string): string {
  const trimmed = branch.trim();
  if (!BRANCH_RE.test(trimmed) || trimmed.includes("..") || trimmed.endsWith("/")) {
    throw new Error(`Invalid Git branch name: ${branch}`);
  }
  return trimmed;
}

export function assertSafePositional(value: string, fieldName: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error(`Invalid ${fieldName}`);
  }
  for (const token of trimmed.split(/\s+/)) {
    if (
      RESERVED_GLOBAL_FLAGS.has(token) ||
      token.startsWith("--session=") ||
      token.startsWith("--machine=") ||
      token.startsWith("--remote=")
    ) {
      throw new Error(`${fieldName} conflicts with reserved Herdr CLI option`);
    }
  }
  if (trimmed.startsWith("-")) {
    throw new Error(`${fieldName} must not start with '-'`);
  }
  return trimmed;
}

function expandHome(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return resolve(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

/**
 * Resolves `cwd` to its canonical realpath and verifies it is strictly inside at least
 * one configured `allowedRoots` directory. Fails closed when `allowedRoots` is empty.
 */
export async function assertAllowedCwd(
  cwd: string,
  allowedRoots: readonly string[],
): Promise<string> {
  if (allowedRoots.length === 0) {
    throw new Error(
      "Herdr allowed_roots is empty; configure herdr.allowed_roots in agent.local.yaml before opening workspaces or starting agents",
    );
  }
  const canonicalTarget = await realpath(expandHome(cwd));
  for (const rootRaw of allowedRoots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = await realpath(expandHome(rootRaw));
    } catch {
      continue;
    }
    const rel = relative(canonicalRoot, canonicalTarget);
    if (rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"))) {
      return canonicalTarget;
    }
  }
  throw new Error(`Directory is outside configured herdr.allowed_roots: ${cwd}`);
}

function normalizeRemotePosixPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("\0")) return null;
  if (!trimmed.startsWith("/") && !trimmed.startsWith("~/")) return null;
  const segments = trimmed.split("/");
  if (segments.includes("..")) return null;
  const prefix = trimmed.startsWith("~/") ? "~/" : "/";
  const rest = trimmed
    .slice(prefix.length)
    .split("/")
    .filter((s) => s.length > 0 && s !== ".");
  if (prefix === "/") {
    return rest.length === 0 ? "/" : `/${rest.join("/")}`;
  }
  return rest.length === 0 ? "~" : `~/${rest.join("/")}`;
}

/**
 * Checks whether a remote Herdr pane `cwd` falls strictly inside at least one
 * explicitly configured `herdr.restricted_read_roots` allowlist entry.
 * Fails closed when `allowedRoots` is empty, `cwd` is missing, or either contains `..`.
 */
export function isRemoteCwdAllowed(
  cwd: string | null | undefined,
  allowedRoots: readonly string[],
): boolean {
  if (!cwd || allowedRoots.length === 0) return false;
  const normCwd = normalizeRemotePosixPath(cwd);
  if (!normCwd) return false;
  for (const rootRaw of allowedRoots) {
    const normRoot = normalizeRemotePosixPath(rootRaw);
    if (!normRoot) continue;
    if (normRoot === "/") return normCwd.startsWith("/");
    if (normCwd === normRoot || normCwd.startsWith(`${normRoot}/`)) {
      return true;
    }
  }
  return false;
}

export type HerdrClientConfig = Omit<
  HerdrConfig,
  | "machine_trust_profiles"
  | "restricted_read_roots"
  | "auto_watch_blocked"
  | "auto_watch_done"
  | "auto_watch_dwell_seconds"
  | "auto_watch_done_min_working_seconds"
> &
  Partial<
    Pick<
      HerdrConfig,
      | "machine_trust_profiles"
      | "restricted_read_roots"
      | "auto_watch_blocked"
      | "auto_watch_done"
      | "auto_watch_dwell_seconds"
      | "auto_watch_done_min_working_seconds"
    >
  >;

export interface HerdrClientOptions {
  hostTrustProfiles?: ReadonlyMap<string, TrustProfile>;
}

/**
 * Argv-only Herdr CLI client targeting an explicit session (and optional allowlisted SSH machine).
 * Never inherits ambient HERDR_* pane context and never invokes a shell.
 */
export class HerdrClient {
  private readonly config: HerdrClientConfig;
  private readonly runner: CommandRunner;
  private readonly allowedMachines: ReadonlySet<string>;
  private readonly allowedKinds: ReadonlySet<HerdrAgentKind>;
  private readonly restrictedMachines: ReadonlySet<string>;
  private readonly restrictedReadRoots: ReadonlyMap<string, readonly string[]>;

  constructor(
    config: HerdrClientConfig,
    runner: CommandRunner = bunCommandRunner,
    options: HerdrClientOptions = {},
  ) {
    this.config = config;
    this.runner = runner;
    this.allowedMachines = new Set(config.allowed_machines);
    this.allowedKinds = new Set(config.allowed_kinds);
    const restricted = new Set<string>();
    for (const [machine, profile] of Object.entries(config.machine_trust_profiles ?? {})) {
      if (profile === "restricted") restricted.add(machine.trim().toLowerCase());
    }
    for (const [host, profile] of options.hostTrustProfiles ?? []) {
      if (profile === "restricted") restricted.add(host.trim().toLowerCase());
    }
    this.restrictedMachines = restricted;
    const rootsMap = new Map<string, readonly string[]>();
    for (const [machine, roots] of Object.entries(config.restricted_read_roots ?? {})) {
      rootsMap.set(machine.trim().toLowerCase(), roots);
    }
    this.restrictedReadRoots = rootsMap;
  }

  isRestrictedMachine(machine?: string): boolean {
    const key = machine?.trim().toLowerCase();
    return Boolean(key && this.restrictedMachines.has(key));
  }

  getRestrictedReadRoots(machine: string): readonly string[] {
    return this.restrictedReadRoots.get(machine.trim().toLowerCase()) ?? [];
  }

  assertAllowedMachine(machine?: string): string {
    const trimmed = machine?.trim() ?? "";
    if (!trimmed) return "";
    if (!this.allowedMachines.has(trimmed)) {
      throw new Error(`Herdr machine not allowlisted: ${trimmed}`);
    }
    return trimmed;
  }

  private baseArgv(machine?: string): string[] {
    const allowedMachine = this.assertAllowedMachine(machine);
    if (allowedMachine) {
      return ["herdr", "--machine", allowedMachine];
    }
    return ["herdr", "--session", this.config.session];
  }

  private async callRaw(
    args: readonly string[],
    options: { machine?: string; timeoutMs?: number } = {},
  ): Promise<string> {
    const argv = [...this.baseArgv(options.machine), ...args];
    const result = await this.runner.exec(argv, { timeoutMs: options.timeoutMs ?? 20_000 });
    if (result.exitCode !== 0) {
      let detail = `exit ${result.exitCode}`;
      try {
        const parsed = JSON.parse(result.stderr) as { error?: { code?: string; message?: string } };
        if (parsed.error?.code || parsed.error?.message) {
          detail = [parsed.error.code, parsed.error.message].filter(Boolean).join(": ");
        }
      } catch {
        const fallback = result.stderr.trim().slice(0, 200);
        if (fallback) detail = fallback;
      }
      throw new Error(`Herdr ${args.slice(0, 2).join(" ")} failed: ${detail}`);
    }
    return result.stdout;
  }

  private async callJson<T>(
    args: readonly string[],
    options: { machine?: string; timeoutMs?: number } = {},
  ): Promise<T> {
    const stdout = await this.callRaw(args, options);
    const parsed = JSON.parse(stdout) as { error?: { message?: string }; result?: T };
    if (parsed.error) {
      throw new Error(`Herdr error: ${parsed.error.message ?? "unknown"}`);
    }
    return (parsed.result ?? (parsed as unknown as T)) as T;
  }

  async serverStatus(): Promise<HerdrServerStatus> {
    const result = await this.runner.exec(
      ["herdr", "--session", this.config.session, "status", "server", "--json"],
      { timeoutMs: 5_000 },
    );
    if (result.exitCode !== 0) {
      return { running: false };
    }
    try {
      const parsed = JSON.parse(result.stdout) as HerdrServerStatus;
      return {
        running: Boolean(parsed.running),
        socket: parsed.socket ?? null,
        version: parsed.version ?? null,
        protocol: parsed.protocol ?? null,
      };
    } catch {
      return { running: false };
    }
  }

  async snapshot(machine?: string): Promise<HerdrSessionSnapshot> {
    const res = await this.callJson<{ snapshot?: HerdrSessionSnapshot }>(["api", "snapshot"], {
      machine,
    });
    const snap = res.snapshot;
    if (!snap) throw new Error("Unexpected Herdr snapshot response");
    return snap;
  }

  async listAgents(machine?: string): Promise<HerdrAgentInfo[]> {
    const res = await this.callJson<{ agents?: HerdrAgentInfo[] }>(["agent", "list"], { machine });
    return res.agents ?? [];
  }

  async getAgent(target: string, machine?: string): Promise<HerdrAgentInfo> {
    const safeTarget = HERDR_SCOPED_ID_RE.test(target.trim())
      ? assertValidHerdrId(target)
      : assertValidAgentName(target);
    const res = await this.callJson<{ agent?: HerdrAgentInfo }>(["agent", "get", safeTarget], {
      machine,
    });
    if (!res.agent) throw new Error(`Agent not found: ${safeTarget}`);
    return res.agent;
  }

  async readTarget(
    target: string,
    options: {
      lines?: number;
      source?: "visible" | "recent" | "recent-unwrapped";
      machine?: string;
    } = {},
  ): Promise<{ pane_id: string; text: string; truncated: boolean }> {
    const trimmed = target.trim();
    const isPaneId = HERDR_SCOPED_ID_RE.test(trimmed);
    const safeTarget = isPaneId ? assertValidHerdrId(trimmed) : assertValidAgentName(trimmed);
    const allowedMachine = this.assertAllowedMachine(options.machine);

    let resolvedPaneId = isPaneId ? safeTarget : undefined;
    if (allowedMachine && this.isRestrictedMachine(allowedMachine)) {
      const readRoots = this.getRestrictedReadRoots(allowedMachine);
      if (readRoots.length === 0) {
        throw new Error(
          `herdr_read is hard-denied on restricted machine "${allowedMachine}" (no herdr.restricted_read_roots allowlist configured)`,
        );
      }
      let targetCwd: string | null | undefined;
      if (isPaneId) {
        const snap = await this.snapshot(allowedMachine);
        const pane = snap.panes.find((p) => p.pane_id === safeTarget);
        if (!pane) throw new Error(`Herdr pane not found on ${allowedMachine}: ${safeTarget}`);
        targetCwd = pane.foreground_cwd ?? pane.cwd;
      } else {
        const agent = await this.getAgent(safeTarget, allowedMachine);
        resolvedPaneId = agent.pane_id;
        targetCwd = agent.foreground_cwd ?? agent.cwd;
      }
      if (!isRemoteCwdAllowed(targetCwd, readRoots)) {
        throw new Error(
          `herdr_read denied on restricted machine "${allowedMachine}": pane cwd "${targetCwd ?? "(unknown)"}" is outside herdr.restricted_read_roots`,
        );
      }
    }

    const lines = Math.min(Math.max(options.lines ?? 80, 1), 200);
    const source = options.source ?? "recent-unwrapped";
    const subcommand = isPaneId ? ["pane", "read"] : ["agent", "read"];
    const rawText = await this.callRaw(
      [...subcommand, safeTarget, "--source", source, "--lines", String(lines)],
      {
        machine: allowedMachine || undefined,
      },
    );
    const overLimit = rawText.length > MAX_READ_CHARS;
    const text = overLimit ? rawText.slice(rawText.length - MAX_READ_CHARS) : rawText;
    return {
      pane_id: resolvedPaneId ?? safeTarget,
      text,
      truncated: overLimit,
    };
  }

  /**
   * Opens a workspace, tab, pane split, or git worktree strictly within `allowed_roots`.
   * Reuses an existing workspace matching `(workspaceLabel, cwd)` just like dotfiles `herdr_launch`.
   */
  async openLayout(options: {
    cwd: string;
    workspaceLabel?: string;
    tabLabel?: string;
    splitPaneId?: string;
    splitDirection?: "right" | "down";
    worktreeBranch?: string;
    worktreeBase?: string;
    focus?: boolean;
    machine?: string;
  }): Promise<{ workspaceId?: string; tabId?: string; paneId: string; worktreePath?: string }> {
    const canonicalCwd = options.machine
      ? assertSafePositional(options.cwd, "cwd")
      : await assertAllowedCwd(options.cwd, this.config.allowed_roots);

    const focusFlag = options.focus ? "--focus" : "--no-focus";

    if (options.worktreeBranch) {
      const branch = assertValidBranchName(options.worktreeBranch);
      const args = ["worktree", "create", "--cwd", canonicalCwd, "--branch", branch, focusFlag];
      if (options.worktreeBase) {
        args.push("--base", assertValidBranchName(options.worktreeBase));
      }
      if (options.workspaceLabel) {
        args.push("--label", assertSafePositional(options.workspaceLabel, "workspaceLabel"));
      }
      const created = await this.callJson<{
        workspace?: { workspace_id: string };
        tab?: { tab_id: string };
        root_pane?: { pane_id: string };
        worktree?: { path?: string };
      }>(args, { machine: options.machine, timeoutMs: 30_000 });
      const paneId = created.root_pane?.pane_id;
      if (!paneId) throw new Error("Herdr worktree create returned no pane ID");
      if (options.tabLabel && created.tab?.tab_id) {
        await this.callJson(
          ["tab", "rename", created.tab.tab_id, assertSafePositional(options.tabLabel, "tabLabel")],
          { machine: options.machine },
        ).catch(() => {});
      }
      return {
        workspaceId: created.workspace?.workspace_id,
        tabId: created.tab?.tab_id,
        paneId,
        worktreePath: created.worktree?.path,
      };
    }

    if (options.splitPaneId) {
      const targetPane = assertValidHerdrId(options.splitPaneId);
      const direction = options.splitDirection ?? "right";
      const created = await this.callJson<{
        pane?: { pane_id: string; tab_id?: string; workspace_id?: string };
      }>(["pane", "split", targetPane, "--direction", direction, "--cwd", canonicalCwd], {
        machine: options.machine,
      });
      const paneId = created.pane?.pane_id;
      if (!paneId) throw new Error("Herdr pane split returned no pane ID");
      return {
        workspaceId: created.pane?.workspace_id,
        tabId: created.pane?.tab_id,
        paneId,
      };
    }

    const label = options.workspaceLabel
      ? assertSafePositional(options.workspaceLabel, "workspaceLabel")
      : basename(canonicalCwd);
    const tabLabel = options.tabLabel
      ? assertSafePositional(options.tabLabel, "tabLabel")
      : undefined;

    // Check for an existing workspace with the same label + cwd to avoid workspace sprawl.
    const snap = await this.snapshot(options.machine);
    const matchingWorkspace = snap.workspaces.find((ws) => {
      if (ws.label !== label) return false;
      return snap.panes.some(
        (p) =>
          p.workspace_id === ws.workspace_id &&
          (p.cwd === canonicalCwd || p.foreground_cwd === canonicalCwd),
      );
    });

    if (matchingWorkspace) {
      const args = [
        "tab",
        "create",
        "--workspace",
        matchingWorkspace.workspace_id,
        "--cwd",
        canonicalCwd,
        focusFlag,
      ];
      if (tabLabel) args.push("--label", tabLabel);
      const created = await this.callJson<{
        tab?: { tab_id: string };
        root_pane?: { pane_id: string };
      }>(args, { machine: options.machine });
      const paneId = created.root_pane?.pane_id;
      if (!paneId) throw new Error("Herdr tab create returned no pane ID");
      return {
        workspaceId: matchingWorkspace.workspace_id,
        tabId: created.tab?.tab_id,
        paneId,
      };
    }

    const created = await this.callJson<{
      workspace?: { workspace_id: string };
      tab?: { tab_id: string };
      root_pane?: { pane_id: string };
    }>(["workspace", "create", "--label", label, "--cwd", canonicalCwd, focusFlag], {
      machine: options.machine,
    });
    const paneId = created.root_pane?.pane_id;
    if (!paneId) throw new Error("Herdr workspace create returned no pane ID");
    if (tabLabel && created.tab?.tab_id) {
      await this.callJson(["tab", "rename", created.tab.tab_id, tabLabel], {
        machine: options.machine,
      }).catch(() => {});
    }
    return {
      workspaceId: created.workspace?.workspace_id,
      tabId: created.tab?.tab_id,
      paneId,
    };
  }

  /**
   * Starts a named interactive coding agent (`pi` / `claude` / `codex`) in a new pane
   * (defaulting to an isolated git worktree on git repos) and optionally submits an initial prompt.
   */
  async startAgent(options: {
    name: string;
    kind?: HerdrAgentKind;
    cwd: string;
    prompt?: string;
    workspaceLabel?: string;
    tabLabel?: string;
    worktreeBranch?: string;
    worktreeBase?: string;
    usePrimaryCheckout?: boolean;
    machine?: string;
  }): Promise<{
    name: string;
    kind: HerdrAgentKind;
    paneId: string;
    workspaceId?: string;
    tabId?: string;
    worktreePath?: string;
    prompted: boolean;
  }> {
    const name = assertValidAgentName(options.name);
    const kind = options.kind ?? this.config.default_kind;
    if (!this.allowedKinds.has(kind)) {
      throw new Error(`Herdr agent kind not allowlisted: ${kind}`);
    }

    const canonicalCwd = options.machine
      ? assertSafePositional(options.cwd, "cwd")
      : await assertAllowedCwd(options.cwd, this.config.allowed_roots);

    const isGitRepo = !options.machine && existsSync(resolve(canonicalCwd, ".git"));
    const shouldCreateWorktree =
      !options.usePrimaryCheckout &&
      (Boolean(options.worktreeBranch) || (this.config.default_worktree && isGitRepo));
    const branch = shouldCreateWorktree
      ? assertValidBranchName(options.worktreeBranch ?? `agent/${name}`)
      : undefined;

    const layout = await this.openLayout({
      cwd: canonicalCwd,
      workspaceLabel: options.workspaceLabel,
      tabLabel: options.tabLabel ?? name,
      worktreeBranch: branch,
      worktreeBase: options.worktreeBase,
      focus: false,
      machine: options.machine,
    });

    await this.callJson(
      ["agent", "start", name, "--kind", kind, "--pane", layout.paneId, "--timeout", "30000"],
      { machine: options.machine, timeoutMs: 35_000 },
    );

    let prompted = false;
    if (options.prompt?.trim()) {
      const promptText = options.prompt.trim();
      await this.callJson(["agent", "prompt", name, "--", promptText], {
        machine: options.machine,
        timeoutMs: 15_000,
      }).catch(async () => {
        // Fallback if Herdr's prompt subcommand rejects `--` separator on older builds.
        await this.callJson(["agent", "prompt", name, assertSafePositional(promptText, "prompt")], {
          machine: options.machine,
          timeoutMs: 15_000,
        });
      });
      prompted = true;
    }

    return {
      name,
      kind,
      paneId: layout.paneId,
      workspaceId: layout.workspaceId,
      tabId: layout.tabId,
      worktreePath: layout.worktreePath,
      prompted,
    };
  }

  /** Submits a follow-up prompt to an existing idle/done agent (refuses blocked, working, or focused). */
  async promptAgent(options: {
    target: string;
    prompt: string;
    machine?: string;
  }): Promise<{ target: string; paneId: string; status: HerdrAgentStatus }> {
    const info = await this.getAgent(options.target, options.machine);
    if (info.agent_status === "blocked") {
      throw new Error(
        `Refusing to prompt blocked agent "${options.target}": read its pane and ask the operator instead of auto-unblocking.`,
      );
    }
    if (info.agent_status === "working") {
      throw new Error(
        `Agent "${options.target}" is currently working; wait until it reaches idle or done.`,
      );
    }
    if (this.config.ignore_focused && info.focused) {
      throw new Error(
        `Refusing to prompt focused agent "${options.target}" while the user is actively viewing its pane.`,
      );
    }
    const safeTarget = info.name
      ? assertValidAgentName(info.name)
      : assertValidHerdrId(info.pane_id);
    const promptText = assertSafePositional(options.prompt, "prompt");
    await this.callJson(["agent", "prompt", safeTarget, promptText], {
      machine: options.machine,
      timeoutMs: 15_000,
    });
    return { target: safeTarget, paneId: info.pane_id, status: info.agent_status };
  }

  /** Closes an unfocused pane or live named agent cleanly. */
  async closePane(options: { target: string; machine?: string }): Promise<{ paneId: string }> {
    const trimmed = options.target.trim();
    const snap = await this.snapshot(options.machine);

    let pane: HerdrPaneInfo | undefined;
    if (HERDR_SCOPED_ID_RE.test(trimmed)) {
      pane = snap.panes.find((p) => p.pane_id === trimmed);
    } else {
      const safeName = assertValidAgentName(trimmed);
      const agent = snap.agents.find((a) => a.name === safeName);
      if (agent) {
        pane = snap.panes.find((p) => p.pane_id === agent.pane_id);
      }
    }
    if (!pane) throw new Error(`Herdr pane or live agent not found: ${options.target}`);
    if (this.config.ignore_focused && pane.focused) {
      throw new Error(
        `Refusing to close focused pane ${pane.pane_id} while the user is actively viewing it.`,
      );
    }
    await this.callJson(["pane", "close", pane.pane_id], { machine: options.machine });
    return { paneId: pane.pane_id };
  }
}
