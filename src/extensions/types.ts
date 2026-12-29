import type { Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import type {
  Conversation,
  ConversationId,
  Extension,
  Harness,
  ModelRef,
} from "@earendil-works/pi-durable";
import type { z } from "zod";
import type { ArtifactStore } from "../artifacts/store.ts";
import type { TellNotifier } from "../channels/tell.ts";
import type { CreateVisualToolsOptions, VisualSender } from "../channels/visuals.ts";
import type { AgentConfig } from "../config.ts";
import type { HostTrustEntry, TrustProfile } from "../config-primitives.ts";
import type { FollowupStore } from "../followups/store.ts";
import type { HerdrClient } from "../herdr/client.ts";
import type { Fleet } from "../herdr/fleet.ts";
import type { RunReporter } from "../herdr/run-report.ts";
import type { RunStore } from "../herdr/runs.ts";
import type { HerdrWatcher } from "../herdr/watcher.ts";
import type { CommandRunner } from "../macos/runner.ts";
import type { McpAuthSummary } from "../mcp/auth.ts";
import type { McpBridgeHandle } from "../mcp/bridge.ts";
import type { McpDescriptorCacheSummary } from "../mcp/descriptor-cache.ts";
import type { MemoryStore } from "../memory/store.ts";
import type { TranscriptIndex } from "../memory/transcript-index.ts";
import type { ApprovalProvenance } from "../policy/gate.ts";
import type { ContextLabelState, ToolLabel } from "../policy/labels.ts";
import type { createReminderTask } from "../reminders.ts";
import type { createScheduleTask } from "../schedules/schedules.ts";
import type { ScheduleStateStore } from "../schedules/state.ts";
import type { SkillCatalog } from "../skills/loader.ts";
import type { createSkillScriptTask, SkillScriptStore } from "../skills/scripts.ts";
import type { SystemToolsOptions } from "../system/tools.ts";
import type { SpendGuard } from "../telemetry/spend-guard.ts";
import type { SqliteTelemetryContext } from "../telemetry/sqlite-adapter.ts";
import type { ToolCatalog } from "../tool-groups.ts";
import type { WatchStore } from "../watch/store.ts";

export type { ToolLabel };

export interface ToolGroupSpec {
  readonly id: string;
  readonly summary: string;
  readonly tools: readonly string[];
}

export interface DoctorCheck {
  name: string;
  status: "pass" | "warn" | "fail" | "info";
  detail: string;
}

export interface BuiltinSkill {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly content: string;
}

export interface ApprovalFormatting {
  readonly summary: string;
  readonly hostBadge: string;
  readonly title?: string;
  readonly warnings?: readonly string[];
  readonly previewArgs?: Record<string, unknown>;
  readonly provenance?: ApprovalProvenance;
}

export interface FormatApprovalOptions {
  readonly restrictedHosts?: ReadonlySet<string>;
}

export interface EnrichApprovalOptions extends FormatApprovalOptions {
  readonly platform?: NodeJS.Platform;
  readonly runner?: CommandRunner;
}

export type MutationValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface ExtensionRuntimeContext<TConfig = unknown> {
  readonly config: TConfig;
  readonly fullConfig?: AgentConfig;
  readonly rootDir?: string;
  /** Owner-only state directory (`.state/`) for extension-private files. */
  readonly stateDir?: string;
  readonly env?: Record<string, string | undefined>;
  readonly platform?: NodeJS.Platform;
  readonly runner?: CommandRunner;
  readonly now?: () => number;
  readonly memory?: MemoryStore;
  readonly transcriptIndex?: TranscriptIndex;
  readonly restrictedHosts?: ReadonlySet<string>;
  readonly hostTrustProfiles?: ReadonlyMap<string, TrustProfile>;
  readonly sourceHosts?: readonly string[];
  readonly mcpBridge?: McpBridgeHandle;
  readonly artifacts?: ArtifactStore;
  readonly models?: Models | (() => Models | undefined);
  readonly defaultModel?: ModelRef;
  readonly readerModelRef?: ModelRef;
  readonly readerThinkingLevel?: ModelThinkingLevel;
  readonly telemetry?: SqliteTelemetryContext;
  readonly spendGuard?: SpendGuard;
  readonly resolveSessionId?: (conversationId: ConversationId | undefined) => string;
  readonly resolveToolLabel?: (
    toolName: string,
    args?: Record<string, unknown>,
    resultText?: string,
  ) => { readonly label: ToolLabel; readonly sourceTag: string };
  readonly watch?: WatchStore;
  readonly followups?: FollowupStore;
  readonly localWatchPath?: string | null;
  readonly herdr?: { readonly client: HerdrClient; readonly watcher: HerdrWatcher } | null;
  readonly fleet?: Fleet | null;
  /** Run records written when an approved `herdr_agent_start` carries `labels.run`. */
  readonly runs?: RunStore | null;
  /** Open-run reports for `fleet_status` `runs`. */
  readonly runReporter?: Pick<RunReporter, "reports"> | null;
  readonly skills?: SkillCatalog;
  readonly skillScripts?: {
    readonly store: SkillScriptStore;
    readonly task: ReturnType<typeof createSkillScriptTask>;
  };
  readonly tell?: TellNotifier;
  readonly notesVaultDir?: string | null;
  readonly chatDbPath?: string;
  readonly visuals?: {
    readonly enabled: boolean;
    readonly sender?: VisualSender;
    readonly saveArtifact?: CreateVisualToolsOptions["saveArtifact"];
  };
  readonly reminders?: {
    readonly task: ReturnType<typeof createReminderTask>;
    readonly abortTask?: Harness["abortTask"];
  };
  readonly schedules?: {
    readonly task: ReturnType<typeof createScheduleTask>;
    readonly stateStore?: ScheduleStateStore;
    readonly getConversationLabels?: (conversationId: ConversationId) => ContextLabelState;
    readonly getRoot: () => Conversation;
    readonly getCatalog: () => ToolCatalog;
    readonly minIntervalMinutes?: number;
    readonly abortTask?: Harness["abortTask"];
  };
  readonly system?: {
    readonly getServiceMeta?: SystemToolsOptions["getServiceMeta"];
    readonly getServiceConfig?: SystemToolsOptions["getServiceConfig"];
    readonly getInboxRecent?: SystemToolsOptions["getInboxRecent"];
  };
  readonly onDispose?: (dispose: () => void) => void;
}

export interface ExtensionStatusContext {
  readonly rootDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly fullConfig?: AgentConfig;
}

export interface CoreConfigValidationTarget {
  readonly inbox: {
    readonly digest: {
      readonly enabled: boolean;
      readonly schedule: string;
      readonly timezone?: string;
    };
    readonly sources: Record<
      string,
      { run?: string; readonly rules?: ReadonlyArray<{ run?: string }> }
    >;
  };
}

export interface ExtensionDoctorContext<TConfig = unknown> {
  readonly config: TConfig;
  readonly fullConfig?: AgentConfig;
  readonly env: Record<string, string | undefined>;
  readonly rootDir: string;
  readonly stateDir?: string;
  readonly platform?: NodeJS.Platform;
  readonly offline?: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly hostTrustProfiles?: ReadonlyMap<string, TrustProfile>;
  readonly mcpAuthSummaries?: ReadonlyMap<string, McpAuthSummary>;
  readonly mcpDescriptorSummaries?: ReadonlyMap<string, McpDescriptorCacheSummary>;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous registry array holds extensions with distinct config types
export interface AgentExtension<TConfig = any> {
  readonly id: string;
  readonly kind: "builtin" | "mcp_remote";
  /** Top-level config key in AgentConfig (defaults to `id`). */
  readonly configKey?: string;
  /** When true, instantiate with `configSchema.parse({})` if no top-level config block is present. */
  readonly optionalConfig?: boolean;
  /** Key used inside `ServiceConfigSummary.integrations` (defaults to `configKey ?? id`). */
  readonly statusKey?: string;
  /** Zod schema validating and supplying defaults for this extension's config block. */
  readonly configSchema: z.ZodType<TConfig>;
  /** Optional environment-variable overrides applied during `loadConfig` after YAML parsing. */
  readonly applyEnvOverrides?: (config: TConfig, env: Record<string, string | undefined>) => void;
  /** Optional platform-specific overrides applied during `loadConfig` (e.g. disabling Darwin-only flags on Linux). */
  readonly applyPlatformOverrides?: (config: TConfig, platform: NodeJS.Platform) => void;
  /** Optional per-host trust profile declarations contributed by this extension (strictest-wins). */
  readonly hostTrustEntries?: (config: TConfig) => readonly HostTrustEntry[];
  /** Optional cross-section core config validation owned by this extension (e.g. inbox schedule/script syntax). */
  readonly validateCoreConfig?: (
    config: TConfig,
    fullConfig: CoreConfigValidationTarget,
    addIssue: (path: (string | number)[], message: string) => void,
  ) => void;
  /** Optional operator-supplied destination tags contributed by this extension (e.g. github:<owner/repo>). */
  readonly operatorDestinations?: (config: TConfig) => readonly string[];
  /** Optional restricted local read roots contributed by this extension for restricted-tool detection. */
  readonly restrictedReadRoots?: (config: TConfig) => readonly string[];
  /** Tools, prompt sections, hooks, and tasks, installed directly in the Pi Durable registry. */
  readonly extension: (ctx: ExtensionRuntimeContext<TConfig>) => Extension;
  /** One label per tool. A tool without one fails closed as untrusted, egress-capable, and mutating. */
  readonly labels: Readonly<Record<string, ToolLabel>>;
  /** Lazy tool group contributions (groups with the same `id` are merged in registration order). */
  readonly toolGroups?: readonly ToolGroupSpec[];
  /** Tool names that always require Tier-2 approval (even when context is trusted). */
  readonly mutatingTools?: readonly string[];
  /** Tool names included in the default `policy.approve` list (may still be conditionally allowlisted). */
  readonly defaultApproveTools?: readonly string[];
  /**
   * Tool names registered in Pi Durable and PolicyGate, but omitted from interactive/root sessions
   * and the shared catalog (bound only to their owning worker runtime).
   */
  readonly workerOnlyTools?: readonly string[];
  /** Format approval summary, badge, title, warnings, and bounded preview fields for mutating tools. */
  readonly formatApproval?: (
    toolName: string,
    args: Record<string, unknown>,
    options?: FormatApprovalOptions,
  ) => ApprovalFormatting | null;
  /** Optional best-effort async enrichment of approval presentation (e.g. resolving a contact name). */
  readonly enrichApproval?: (
    toolName: string,
    args: Record<string, unknown>,
    options?: EnrichApprovalOptions,
  ) => Promise<ApprovalFormatting | null>;
  /** Optional conditional Tier-1 auto-allow check for an otherwise approval-gated personal tool call. */
  readonly allowMutationWithoutApproval?: (
    toolName: string,
    args: Record<string, unknown>,
    config: TConfig,
  ) => boolean;
  /** Optional host-side scope/allowlist validation executed before Tier-2 approval or execution. */
  readonly validateMutation?: (
    toolName: string,
    args: Record<string, unknown>,
    ctx: ExtensionRuntimeContext<TConfig>,
  ) => MutationValidation;
  /** When true, PolicyGate denies mutating calls if no config for this extension was provided. */
  readonly requireConfiguredForMutation?: boolean;
  /** Optional target host label checked against turn source hosts for cross-host mutation warnings. */
  readonly crossHostTarget?: string;
  /** Optional doctor checks for this extension. */
  readonly doctorChecks?: (
    ctx: ExtensionDoctorContext<TConfig>,
  ) => Promise<DoctorCheck[]> | DoctorCheck[];
  /** Optional built-in skills contributed by this extension. */
  readonly skills?: readonly BuiltinSkill[];
  /** Optional runtime status summary exposed in `/status` and `system_info`. */
  readonly statusSummary?: (
    config: TConfig,
    ctx?: ExtensionStatusContext,
  ) => Record<string, unknown> | undefined;
}
