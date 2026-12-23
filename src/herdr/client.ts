import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { TrustProfile } from "../config-primitives.ts";
import { bunCommandRunner, type CommandRunner } from "../macos/runner.ts";
import {
  assertAllowedCwd,
  assertSafePositional,
  assertValidAgentName,
  assertValidBranchName,
  assertValidHerdrId,
  HERDR_SCOPED_ID_RE,
  type HerdrAgentInfo,
  type HerdrAgentKind,
  type HerdrBackend,
  type HerdrClosePaneOptions,
  type HerdrClosePaneResult,
  type HerdrDocSubscriptionHandlers,
  type HerdrOpenLayoutOptions,
  type HerdrOpenLayoutResult,
  type HerdrPaneInfo,
  type HerdrPromptAgentOptions,
  type HerdrPromptAgentResult,
  type HerdrReadResult,
  type HerdrRuntime,
  type HerdrRuntimeMode,
  type HerdrServerStatus,
  type HerdrSessionSnapshot,
  type HerdrStartAgentOptions,
  type HerdrStartAgentResult,
  type HerdrSubscriptionHandle,
  type HerdrSubscriptionHandlers,
  type HerdrUnblockAgentOptions,
  type HerdrUnblockAgentResult,
  isHerdrCoreAddress,
  isRemoteCwdAllowed,
  MAX_READ_CHARS,
  resolveTargetMachine,
} from "./backend.ts";
import { HerdrCoreBackend } from "./core-backend.ts";
import type { HerdrConfig } from "./extension.ts";

export {
  assertAllowedCwd,
  assertSafePositional,
  assertValidAgentName,
  assertValidBranchName,
  assertValidHerdrId,
  assertValidWatchName,
  HERDR_CORE_ADDR_RE,
  HERDR_CORE_LOCAL_ADDR_RE,
  HERDR_CORE_NAME_RE,
  HERDR_ID_RE,
  HERDR_SCOPED_ID_RE,
  type HerdrAgentInfo,
  type HerdrAgentKind,
  type HerdrAgentStatus,
  type HerdrBackend,
  type HerdrBlockedKind,
  type HerdrClosePaneOptions,
  type HerdrClosePaneResult,
  type HerdrCoreAddress,
  type HerdrDocEvent,
  type HerdrDocSubscriptionHandlers,
  type HerdrOpenLayoutOptions,
  type HerdrOpenLayoutResult,
  type HerdrPaneInfo,
  type HerdrPromptAgentOptions,
  type HerdrPromptAgentResult,
  type HerdrReadResult,
  type HerdrRuntime,
  type HerdrRuntimeMode,
  type HerdrServerStatus,
  type HerdrSessionSnapshot,
  type HerdrStartAgentOptions,
  type HerdrStartAgentResult,
  type HerdrSubscriptionEvent,
  type HerdrSubscriptionHandle,
  type HerdrSubscriptionHandlers,
  type HerdrTabInfo,
  type HerdrUnblockAgentOptions,
  type HerdrUnblockAgentResult,
  type HerdrWatchState,
  type HerdrWorkspaceInfo,
  isHerdrCoreAddress,
  isRemoteCwdAllowed,
  normalizeBlockedKind,
  normalizeTerminalLabels,
  parseHerdrCoreAddress,
  parseTargetMachine,
  resolveTargetMachine,
} from "./backend.ts";

export type HerdrClientConfig = Omit<
  HerdrConfig,
  | "runtime"
  | "default_runtime"
  | "core_session"
  | "core_socket"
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
      | "runtime"
      | "default_runtime"
      | "core_session"
      | "core_socket"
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
  coreSocketPath?: string;
  env?: Record<string, string | undefined>;
}

interface LegacyPolicyHelpers {
  assertAllowedMachine(machine?: string): string;
  isRestrictedMachine(machine?: string): boolean;
  getRestrictedReadRoots(machine: string): readonly string[];
  readonly session: string;
  readonly allowedRoots: readonly string[];
  readonly allowedKinds: ReadonlySet<HerdrAgentKind>;
  readonly defaultKind: HerdrAgentKind;
  readonly defaultWorktree: boolean;
  readonly ignoreFocused: boolean;
}

class LegacyHerdrBackend implements HerdrBackend {
  readonly runtime = "herdr" as const;
  private readonly runner: CommandRunner;
  private readonly policy: LegacyPolicyHelpers;

  constructor(runner: CommandRunner, policy: LegacyPolicyHelpers) {
    this.runner = runner;
    this.policy = policy;
  }

  private baseArgv(machine?: string): string[] {
    const allowedMachine = this.policy.assertAllowedMachine(machine);
    if (allowedMachine) {
      return ["herdr", "--machine", allowedMachine];
    }
    return ["herdr", "--session", this.policy.session];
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
      ["herdr", "--session", this.policy.session, "status", "server", "--json"],
      { timeoutMs: 5_000 },
    );
    if (result.exitCode !== 0) {
      return { running: false, runtime: "herdr" };
    }
    try {
      const parsed = JSON.parse(result.stdout) as HerdrServerStatus;
      return {
        running: Boolean(parsed.running),
        runtime: "herdr",
        socket: parsed.socket ?? null,
        version: parsed.version ?? null,
        protocol: parsed.protocol ?? null,
      };
    } catch {
      return { running: false, runtime: "herdr" };
    }
  }

  async snapshot(machine?: string): Promise<HerdrSessionSnapshot> {
    const res = await this.callJson<{ snapshot?: HerdrSessionSnapshot }>(["api", "snapshot"], {
      machine,
    });
    const snap = res.snapshot;
    if (!snap) throw new Error("Unexpected Herdr snapshot response");
    return {
      ...snap,
      workspaces: snap.workspaces.map((w) => ({ ...w, runtime: "herdr" })),
      tabs: snap.tabs.map((t) => ({ ...t, runtime: "herdr" })),
      panes: snap.panes.map((p) => ({ ...p, runtime: "herdr" })),
      agents: snap.agents.map((a) => ({ ...a, runtime: "herdr" })),
    };
  }

  async listAgents(machine?: string): Promise<HerdrAgentInfo[]> {
    const res = await this.callJson<{ agents?: HerdrAgentInfo[] }>(["agent", "list"], { machine });
    return (res.agents ?? []).map((a) => ({ ...a, runtime: "herdr" }));
  }

  async getAgent(target: string, machine?: string): Promise<HerdrAgentInfo> {
    const safeTarget = HERDR_SCOPED_ID_RE.test(target.trim())
      ? assertValidHerdrId(target)
      : assertValidAgentName(target);
    const res = await this.callJson<{ agent?: HerdrAgentInfo }>(["agent", "get", safeTarget], {
      machine,
    });
    if (!res.agent) throw new Error(`Agent not found: ${safeTarget}`);
    return { ...res.agent, runtime: "herdr" };
  }

  async readTarget(
    target: string,
    options: {
      lines?: number;
      source?: "visible" | "recent" | "recent-unwrapped";
      machine?: string;
    } = {},
  ): Promise<HerdrReadResult> {
    const trimmed = target.trim();
    const isPaneId = HERDR_SCOPED_ID_RE.test(trimmed);
    const safeTarget = isPaneId ? assertValidHerdrId(trimmed) : assertValidAgentName(trimmed);
    const allowedMachine = this.policy.assertAllowedMachine(options.machine);

    let resolvedPaneId = isPaneId ? safeTarget : undefined;
    if (allowedMachine && this.policy.isRestrictedMachine(allowedMachine)) {
      const readRoots = this.policy.getRestrictedReadRoots(allowedMachine);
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

  async openLayout(options: HerdrOpenLayoutOptions): Promise<HerdrOpenLayoutResult> {
    const canonicalCwd = options.machine
      ? assertSafePositional(options.cwd, "cwd")
      : await assertAllowedCwd(options.cwd, this.policy.allowedRoots);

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
        runtime: "herdr",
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
        runtime: "herdr",
      };
    }

    const label = options.workspaceLabel
      ? assertSafePositional(options.workspaceLabel, "workspaceLabel")
      : basename(canonicalCwd);
    const tabLabel = options.tabLabel
      ? assertSafePositional(options.tabLabel, "tabLabel")
      : undefined;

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
        runtime: "herdr",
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
      runtime: "herdr",
    };
  }

  async startAgent(options: HerdrStartAgentOptions): Promise<HerdrStartAgentResult> {
    const name = assertValidAgentName(options.name);
    const kind = options.kind ?? this.policy.defaultKind;
    if (!this.policy.allowedKinds.has(kind)) {
      throw new Error(`Herdr agent kind not allowlisted: ${kind}`);
    }

    const canonicalCwd = options.machine
      ? assertSafePositional(options.cwd, "cwd")
      : await assertAllowedCwd(options.cwd, this.policy.allowedRoots);

    const isGitRepo = !options.machine && existsSync(resolve(canonicalCwd, ".git"));
    const shouldCreateWorktree =
      !options.usePrimaryCheckout &&
      (Boolean(options.worktreeBranch) || (this.policy.defaultWorktree && isGitRepo));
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
      runtime: "herdr",
    };
  }

  async promptAgent(options: HerdrPromptAgentOptions): Promise<HerdrPromptAgentResult> {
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
    if (this.policy.ignoreFocused && info.focused) {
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
    return {
      target: safeTarget,
      paneId: info.pane_id,
      status: info.agent_status,
      runtime: "herdr",
    };
  }

  async closePane(options: HerdrClosePaneOptions): Promise<HerdrClosePaneResult> {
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
    if (this.policy.ignoreFocused && pane.focused) {
      throw new Error(
        `Refusing to close focused pane ${pane.pane_id} while the user is actively viewing it.`,
      );
    }
    await this.callJson(["pane", "close", pane.pane_id], { machine: options.machine });
    return { paneId: pane.pane_id, runtime: "herdr" };
  }
}

/**
 * Unified Herdr client supporting legacy `herdr` CLI, `herdr-core` JSON-RPC 2.0 Unix socket,
 * or both simultaneously (`runtime: "both"`). Never inherits ambient `HERDR_*` or `HC_*` context
 * and never invokes a shell.
 */
export class HerdrClient {
  private readonly allowedMachines: ReadonlySet<string>;
  private readonly allowedKinds: ReadonlySet<HerdrAgentKind>;
  private readonly restrictedMachines: ReadonlySet<string>;
  private readonly restrictedReadRoots: ReadonlyMap<string, readonly string[]>;
  private readonly legacyBackend: LegacyHerdrBackend | null;
  private readonly coreBackend: HerdrCoreBackend | null;
  readonly runtimeMode: HerdrRuntimeMode;
  readonly defaultRuntime: HerdrRuntime;

  constructor(
    config: HerdrClientConfig,
    runner: CommandRunner = bunCommandRunner,
    options: HerdrClientOptions = {},
  ) {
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

    this.runtimeMode = config.runtime ?? "herdr";
    this.defaultRuntime =
      this.runtimeMode === "herdr-core"
        ? "herdr-core"
        : this.runtimeMode === "herdr"
          ? "herdr"
          : (config.default_runtime ?? "herdr");

    const commonPolicy = {
      assertAllowedMachine: (machine?: string) => this.assertAllowedMachine(machine),
      isRestrictedMachine: (machine?: string) => this.isRestrictedMachine(machine),
      getRestrictedReadRoots: (machine: string) => this.getRestrictedReadRoots(machine),
      allowedRoots: config.allowed_roots,
      allowedKinds: this.allowedKinds,
      defaultKind: config.default_kind,
      defaultWorktree: config.default_worktree,
    };

    this.legacyBackend =
      this.runtimeMode === "herdr" || this.runtimeMode === "both"
        ? new LegacyHerdrBackend(runner, {
            ...commonPolicy,
            session: config.session,
            ignoreFocused: config.ignore_focused,
          })
        : null;

    this.coreBackend =
      this.runtimeMode === "herdr-core" || this.runtimeMode === "both"
        ? new HerdrCoreBackend({
            session: config.core_session ?? "default",
            socketPath: options.coreSocketPath ?? config.core_socket,
            env: options.env,
            runner,
            policy: commonPolicy,
          })
        : null;
  }

  hasLegacyRuntime(): boolean {
    return this.legacyBackend !== null;
  }

  hasCoreRuntime(): boolean {
    return this.coreBackend !== null;
  }

  getCoreSocketPath(): string | null {
    return this.coreBackend?.getSocketPath() ?? null;
  }

  subscribeCore(handlers: HerdrSubscriptionHandlers): Promise<HerdrSubscriptionHandle> {
    if (!this.coreBackend) {
      return Promise.reject(new Error("herdr-core runtime is not enabled"));
    }
    return this.coreBackend.subscribe(handlers);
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

  private getBackend(runtime: HerdrRuntime): HerdrBackend {
    if (runtime === "herdr-core") {
      if (!this.coreBackend) {
        throw new Error(
          'herdr-core runtime is not enabled (set herdr.runtime to "herdr-core" or "both")',
        );
      }
      return this.coreBackend;
    }
    if (!this.legacyBackend) {
      throw new Error(
        'Legacy herdr runtime is not enabled (set herdr.runtime to "herdr" or "both")',
      );
    }
    return this.legacyBackend;
  }

  private resolveTargetBackend(
    target: string,
    explicitRuntime?: HerdrRuntime,
  ): HerdrBackend | null {
    if (explicitRuntime) return this.getBackend(explicitRuntime);
    const trimmed = target.trim();
    if (HERDR_SCOPED_ID_RE.test(trimmed)) {
      return this.getBackend("herdr");
    }
    if (isHerdrCoreAddress(trimmed)) {
      return this.getBackend("herdr-core");
    }
    if (this.legacyBackend && !this.coreBackend) return this.legacyBackend;
    if (this.coreBackend && !this.legacyBackend) return this.coreBackend;
    return null;
  }

  async serverStatus(runtime?: HerdrRuntime): Promise<HerdrServerStatus> {
    if (runtime) {
      return this.getBackend(runtime).serverStatus();
    }
    const legacyBackend = this.legacyBackend;
    const coreBackend = this.coreBackend;
    if (legacyBackend && !coreBackend) {
      return legacyBackend.serverStatus();
    }
    if (coreBackend && !legacyBackend) {
      return coreBackend.serverStatus();
    }
    if (!legacyBackend || !coreBackend) {
      return { running: false };
    }
    const [legacy, core] = await Promise.all([
      legacyBackend.serverStatus(),
      coreBackend.serverStatus(),
    ]);
    return legacy.running ? legacy : core;
  }

  async snapshot(machine?: string, runtime?: HerdrRuntime): Promise<HerdrSessionSnapshot> {
    if (runtime) {
      return this.getBackend(runtime).snapshot(machine);
    }
    const backends: HerdrBackend[] = [];
    if (this.legacyBackend) backends.push(this.legacyBackend);
    if (this.coreBackend) backends.push(this.coreBackend);
    const single = backends.length === 1 ? backends[0] : undefined;
    if (single) {
      return single.snapshot(machine);
    }

    const settled = await Promise.allSettled(backends.map((b) => b.snapshot(machine)));
    const fulfilled: HerdrSessionSnapshot[] = [];
    const errors: string[] = [];
    for (const res of settled) {
      if (res.status === "fulfilled") {
        fulfilled.push(res.value);
      } else {
        errors.push(res.reason instanceof Error ? res.reason.message : String(res.reason));
      }
    }
    if (fulfilled.length === 0) {
      throw new Error(`All Herdr runtimes failed: ${errors.join("; ")}`);
    }
    return {
      workspaces: fulfilled.flatMap((s) => s.workspaces),
      tabs: fulfilled.flatMap((s) => s.tabs),
      panes: fulfilled.flatMap((s) => s.panes),
      agents: fulfilled.flatMap((s) => s.agents),
      focused_workspace_id:
        fulfilled.find((s) => s.focused_workspace_id)?.focused_workspace_id ?? null,
      focused_tab_id: fulfilled.find((s) => s.focused_tab_id)?.focused_tab_id ?? null,
      focused_pane_id: fulfilled.find((s) => s.focused_pane_id)?.focused_pane_id ?? null,
    };
  }

  async listAgents(machine?: string, runtime?: HerdrRuntime): Promise<HerdrAgentInfo[]> {
    if (runtime) {
      return this.getBackend(runtime).listAgents(machine);
    }
    const backends: HerdrBackend[] = [];
    if (this.legacyBackend) backends.push(this.legacyBackend);
    if (this.coreBackend) backends.push(this.coreBackend);
    const single = backends.length === 1 ? backends[0] : undefined;
    if (single) {
      return single.listAgents(machine);
    }

    const settled = await Promise.allSettled(backends.map((b) => b.listAgents(machine)));
    const agents: HerdrAgentInfo[] = [];
    const errors: string[] = [];
    for (const res of settled) {
      if (res.status === "fulfilled") {
        agents.push(...res.value);
      } else {
        errors.push(res.reason instanceof Error ? res.reason.message : String(res.reason));
      }
    }
    if (agents.length === 0 && errors.length === backends.length) {
      throw new Error(`All Herdr runtimes failed: ${errors.join("; ")}`);
    }
    return agents;
  }

  private async disambiguateNameBackend(target: string, machine?: string): Promise<HerdrBackend> {
    const legacyBackend = this.legacyBackend;
    const coreBackend = this.coreBackend;
    if (!legacyBackend && coreBackend) return coreBackend;
    if (!coreBackend && legacyBackend) return legacyBackend;
    if (!legacyBackend || !coreBackend) {
      throw new Error(`No Herdr runtime enabled for target "${target}"`);
    }
    const [legacyRes, coreRes] = await Promise.allSettled([
      legacyBackend.getAgent(target, machine),
      coreBackend.getAgent(target, machine),
    ]);
    const legacyOk = legacyRes.status === "fulfilled";
    const coreOk = coreRes.status === "fulfilled";
    if (legacyOk && coreOk) {
      throw new Error(
        `Target "${target}" exists in both herdr (${legacyRes.value.pane_id}) and herdr-core (${coreRes.value.pane_id}); specify the pane/terminal ID or runtime`,
      );
    }
    if (legacyOk) return legacyBackend;
    if (coreOk) return coreBackend;
    const detail = [legacyRes.reason, coreRes.reason]
      .map((r) => (r instanceof Error ? r.message : String(r)))
      .join("; ");
    throw new Error(`Herdr target "${target}" not found in any enabled runtime (${detail})`);
  }

  async getAgent(
    target: string,
    machine?: string,
    runtime?: HerdrRuntime,
  ): Promise<HerdrAgentInfo> {
    const effectiveMachine = this.assertAllowedMachine(resolveTargetMachine(machine, target));
    const direct = this.resolveTargetBackend(target, runtime);
    if (direct) return direct.getAgent(target, effectiveMachine || undefined);
    const resolved = await this.disambiguateNameBackend(target, effectiveMachine || undefined);
    return resolved.getAgent(target, effectiveMachine || undefined);
  }

  async readTarget(
    target: string,
    options: {
      lines?: number;
      source?: "visible" | "recent" | "recent-unwrapped";
      machine?: string;
      runtime?: HerdrRuntime;
    } = {},
  ): Promise<HerdrReadResult> {
    const effectiveMachine = this.assertAllowedMachine(
      resolveTargetMachine(options.machine, target),
    );
    const direct = this.resolveTargetBackend(target, options.runtime);
    const backend =
      direct ?? (await this.disambiguateNameBackend(target, effectiveMachine || undefined));
    return backend.readTarget(target, {
      lines: options.lines,
      source: options.source,
      machine: effectiveMachine || undefined,
    });
  }

  async openLayout(options: HerdrOpenLayoutOptions): Promise<HerdrOpenLayoutResult> {
    const runtime =
      options.runtime ??
      (options.splitPaneId && HERDR_SCOPED_ID_RE.test(options.splitPaneId.trim())
        ? "herdr"
        : this.defaultRuntime);
    return this.getBackend(runtime).openLayout(options);
  }

  async startAgent(options: HerdrStartAgentOptions): Promise<HerdrStartAgentResult> {
    const runtime = options.runtime ?? this.defaultRuntime;
    return this.getBackend(runtime).startAgent(options);
  }

  async promptAgent(options: HerdrPromptAgentOptions): Promise<HerdrPromptAgentResult> {
    const effectiveMachine = this.assertAllowedMachine(
      resolveTargetMachine(options.machine, options.target),
    );
    const direct = this.resolveTargetBackend(options.target, options.runtime);
    const backend =
      direct ?? (await this.disambiguateNameBackend(options.target, effectiveMachine || undefined));
    return backend.promptAgent({
      ...options,
      machine: effectiveMachine || undefined,
    });
  }

  async unblockAgent(options: HerdrUnblockAgentOptions): Promise<HerdrUnblockAgentResult> {
    const effectiveMachine = this.assertAllowedMachine(
      resolveTargetMachine(options.machine, options.target),
    );
    if (options.runtime === "herdr" || HERDR_SCOPED_ID_RE.test(options.target.trim())) {
      throw new Error(
        "herdr_unblock requires the herdr-core runtime for CAS-guarded (status_ms/turn) unblock delivery",
      );
    }
    const core = this.getBackend("herdr-core");
    if (!core.unblockAgent) {
      throw new Error("Configured herdr-core backend does not support guarded unblockAgent");
    }
    return core.unblockAgent({
      ...options,
      machine: effectiveMachine || undefined,
    });
  }

  async closePane(options: HerdrClosePaneOptions): Promise<HerdrClosePaneResult> {
    const effectiveMachine = this.assertAllowedMachine(
      resolveTargetMachine(options.machine, options.target),
    );
    const direct = this.resolveTargetBackend(options.target, options.runtime);
    const backend =
      direct ?? (await this.disambiguateNameBackend(options.target, effectiveMachine || undefined));
    return backend.closePane({
      ...options,
      machine: effectiveMachine || undefined,
    });
  }

  isCoreEnabled(): boolean {
    return this.coreBackend !== null;
  }

  async setDoc(name: string, value: unknown, machine?: string): Promise<void> {
    const effectiveMachine = machine ? this.assertAllowedMachine(machine) : "";
    const core = this.getBackend("herdr-core");
    if (!core.setDoc) {
      throw new Error("Configured herdr-core backend does not support setDoc");
    }
    return core.setDoc(name, value, effectiveMachine || undefined);
  }

  subscribeDocs(
    prefixes: readonly string[],
    handlers: HerdrDocSubscriptionHandlers,
  ): HerdrSubscriptionHandle {
    const core = this.getBackend("herdr-core");
    if (!core.subscribeDocs) {
      throw new Error("Configured herdr-core backend does not support subscribeDocs");
    }
    return core.subscribeDocs(prefixes, handlers);
  }
}
