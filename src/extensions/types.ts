import type { Extension } from "@earendil-works/pi-durable";
import type { z } from "zod";
import type { McpBridgeHandle } from "../mcp/bridge.ts";
import type { MemoryStore } from "../memory/store.ts";
import type { TranscriptIndex } from "../memory/transcript-index.ts";
import type { ToolLabel } from "../policy/labels.ts";

export type { ToolLabel };

export interface ToolGroupSpec {
  readonly id: string;
  readonly summary: string;
  readonly tools: readonly string[];
}

export interface DoctorCheck {
  name: string;
  status: "pass" | "warn" | "fail";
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
}

export type MutationValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

export interface ExtensionRuntimeContext<TConfig = unknown> {
  readonly config: TConfig;
  readonly rootDir?: string;
  readonly env?: Record<string, string | undefined>;
  readonly memory?: MemoryStore;
  readonly transcriptIndex?: TranscriptIndex;
  readonly restrictedHosts?: ReadonlySet<string>;
  readonly sourceHosts?: readonly string[];
  readonly mcpBridge?: McpBridgeHandle;
}

export interface ExtensionDoctorContext<TConfig = unknown> {
  readonly config: TConfig;
  readonly env: Record<string, string | undefined>;
  readonly rootDir: string;
}

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous registry array holds extensions with distinct config types
export interface AgentExtension<TConfig = any> {
  readonly id: string;
  readonly kind: "builtin" | "mcp_remote";
  /** Top-level config key in AgentConfig (defaults to `id`). */
  readonly configKey?: string;
  /** Key used inside `ServiceConfigSummary.integrations` (defaults to `configKey ?? id`). */
  readonly statusKey?: string;
  /** Zod schema validating and supplying defaults for this extension's config block. */
  readonly configSchema: z.ZodType<TConfig>;
  /** Optional environment-variable overrides applied during `loadConfig` after YAML parsing. */
  readonly applyEnvOverrides?: (config: TConfig, env: Record<string, string | undefined>) => void;
  /** Tools, prompt sections, hooks, and tasks, installed directly in the Pi Durable registry. */
  readonly extension: (ctx: ExtensionRuntimeContext<TConfig>) => Extension;
  /** One label per tool. A tool without one fails closed as untrusted, egress-capable, and mutating. */
  readonly labels: Readonly<Record<string, ToolLabel>>;
  /** Lazy tool group contributions (groups with the same `id` are merged in registration order). */
  readonly toolGroups?: readonly ToolGroupSpec[];
  /** Tool names that always require Tier-2 approval (even when context is trusted). */
  readonly mutatingTools?: readonly string[];
  /** Format approval summary, badge, title, warnings, and bounded preview fields for mutating tools. */
  readonly formatApproval?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => ApprovalFormatting | null;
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
  readonly statusSummary?: (config: TConfig) => Record<string, unknown> | undefined;
}
