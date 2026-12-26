import type { TrustProfile } from "../config-primitives.ts";
import { bunCommandRunner, type CommandRunner } from "../macos/runner.ts";
import {
  type HerdrAgentInfo,
  type HerdrAgentKind,
  type HerdrClosePaneOptions,
  type HerdrClosePaneResult,
  type HerdrDocSubscriptionHandlers,
  type HerdrOpenLayoutOptions,
  type HerdrOpenLayoutResult,
  type HerdrPromptAgentOptions,
  type HerdrPromptAgentResult,
  type HerdrReadResult,
  type HerdrServerStatus,
  type HerdrSessionSnapshot,
  type HerdrStartAgentOptions,
  type HerdrStartAgentResult,
  type HerdrSubscriptionHandle,
  type HerdrSubscriptionHandlers,
  type HerdrUnblockAgentOptions,
  type HerdrUnblockAgentResult,
  resolveTargetMachine,
} from "./backend.ts";
import { HerdrCoreBackend } from "./core-backend.ts";
import type { HerdrConfig } from "./extension.ts";

export {
  assertAllowedCwd,
  assertHerdrLayoutLabels,
  assertSafePositional,
  assertValidAgentName,
  assertValidBranchName,
  assertValidWatchName,
  deriveWorkspaceLabelFromCwd,
  FLEET_LABEL_VALUE_PATTERN,
  FLEET_ROLES,
  HERDR_CORE_ADDR_RE,
  HERDR_CORE_LOCAL_ADDR_RE,
  HERDR_CORE_NAME_RE,
  HERDR_LAYOUT_LABEL_MAX_CHARS,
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
  labelsMatch,
  normalizeBlockedKind,
  normalizeTerminalLabels,
  parseHerdrCoreAddress,
  parseTargetMachine,
  resolveTargetMachine,
} from "./backend.ts";

export type HerdrClientConfig = Omit<
  HerdrConfig,
  | "socket"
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
      | "socket"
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
  socketPath?: string;
  env?: Record<string, string | undefined>;
  promptConfirmTimeoutMs?: number;
}

/**
 * Policy-checked `herdr-core` (`hc`) client.
 * Speaks JSON-RPC 2.0 over the `herdr-core` Unix socket and enforces machine allowlists,
 * restricted-host read roots, allowed local roots, and guarded unblock/prompt rules.
 */
export class HerdrClient {
  private readonly allowedMachines: ReadonlySet<string>;
  private readonly allowedKinds: ReadonlySet<HerdrAgentKind>;
  private readonly restrictedMachines: ReadonlySet<string>;
  private readonly restrictedReadRoots: ReadonlyMap<string, readonly string[]>;
  private readonly backend: HerdrCoreBackend;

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

    this.backend = new HerdrCoreBackend({
      session: config.session,
      socketPath: options.socketPath ?? config.socket,
      env: options.env,
      runner,
      promptConfirmTimeoutMs: options.promptConfirmTimeoutMs,
      policy: {
        assertAllowedMachine: (machine?: string) => this.assertAllowedMachine(machine),
        isRestrictedMachine: (machine?: string) => this.isRestrictedMachine(machine),
        getRestrictedReadRoots: (machine: string) => this.getRestrictedReadRoots(machine),
        allowedRoots: config.allowed_roots,
        allowedKinds: this.allowedKinds,
        defaultKind: config.default_kind,
        defaultWorktree: config.default_worktree,
      },
    });
  }

  getSocketPath(): string {
    return this.backend.getSocketPath();
  }

  subscribe(handlers: HerdrSubscriptionHandlers): Promise<HerdrSubscriptionHandle> {
    return this.backend.subscribe(handlers);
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

  async serverStatus(): Promise<HerdrServerStatus> {
    return this.backend.serverStatus();
  }

  async snapshot(machine?: string): Promise<HerdrSessionSnapshot> {
    return this.backend.snapshot(machine);
  }

  async listAgents(machine?: string): Promise<HerdrAgentInfo[]> {
    return this.backend.listAgents(machine);
  }

  async getAgent(target: string, machine?: string): Promise<HerdrAgentInfo> {
    const effectiveMachine = this.assertAllowedMachine(resolveTargetMachine(machine, target));
    return this.backend.getAgent(target, effectiveMachine || undefined);
  }

  async readTarget(
    target: string,
    options: {
      lines?: number;
      source?: "visible" | "recent" | "recent-unwrapped";
      machine?: string;
    } = {},
  ): Promise<HerdrReadResult> {
    const effectiveMachine = this.assertAllowedMachine(
      resolveTargetMachine(options.machine, target),
    );
    return this.backend.readTarget(target, {
      lines: options.lines,
      source: options.source,
      machine: effectiveMachine || undefined,
    });
  }

  async openLayout(options: HerdrOpenLayoutOptions): Promise<HerdrOpenLayoutResult> {
    return this.backend.openLayout(options);
  }

  async startAgent(options: HerdrStartAgentOptions): Promise<HerdrStartAgentResult> {
    return this.backend.startAgent(options);
  }

  async promptAgent(options: HerdrPromptAgentOptions): Promise<HerdrPromptAgentResult> {
    const effectiveMachine = this.assertAllowedMachine(
      resolveTargetMachine(options.machine, options.target),
    );
    return this.backend.promptAgent({
      ...options,
      machine: effectiveMachine || undefined,
    });
  }

  async unblockAgent(options: HerdrUnblockAgentOptions): Promise<HerdrUnblockAgentResult> {
    const effectiveMachine = this.assertAllowedMachine(
      resolveTargetMachine(options.machine, options.target),
    );
    return this.backend.unblockAgent({
      ...options,
      machine: effectiveMachine || undefined,
    });
  }

  async closePane(options: HerdrClosePaneOptions): Promise<HerdrClosePaneResult> {
    const effectiveMachine = this.assertAllowedMachine(
      resolveTargetMachine(options.machine, options.target),
    );
    return this.backend.closePane({
      ...options,
      machine: effectiveMachine || undefined,
    });
  }

  async setDoc(name: string, value: unknown, machine?: string): Promise<void> {
    const effectiveMachine = machine ? this.assertAllowedMachine(machine) : "";
    return this.backend.setDoc(name, value, effectiveMachine || undefined);
  }

  subscribeDocs(
    prefixes: readonly string[],
    handlers: HerdrDocSubscriptionHandlers,
  ): HerdrSubscriptionHandle {
    return this.backend.subscribeDocs(prefixes, handlers);
  }
}
