import type { ToolRegistration } from "@earendil-works/pi-durable";
import type { z } from "zod";

export interface ToolGroupSpec {
  readonly id: string;
  readonly summary: string;
  readonly tools: readonly string[];
}

export interface IntegrationDoctorCheck {
  name: string;
  status: "pass" | "warn" | "fail";
  detail: string;
}

export interface IntegrationContext<TConfig = unknown> {
  readonly config: TConfig;
}

export interface IntegrationDoctorContext<TConfig = unknown> {
  readonly config: TConfig;
  readonly env: Record<string, string | undefined>;
  readonly rootDir: string;
}

export interface IntegrationApprovalFormatting {
  readonly summary: string;
  readonly hostBadge: string;
  readonly title?: string;
  readonly warnings?: readonly string[];
  readonly previewArgs?: Record<string, unknown>;
}

export type IntegrationMutationValidation =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous registry array holds modules with distinct config types
export interface IntegrationModule<TConfig = any> {
  readonly id: string;
  readonly configKey: string;
  /** Key used inside `ServiceConfigSummary.integrations` (defaults to `configKey`). */
  readonly statusKey?: string;
  /** Zod schema validating and supplying defaults for this integration's top-level config block. */
  readonly configSchema: z.ZodType<TConfig>;
  /** Optional environment-variable overrides applied during `loadConfig` after YAML parsing. */
  readonly applyEnvOverrides?: (config: TConfig, env: Record<string, string | undefined>) => void;
  /** Lazy tool group contributions (groups with the same `id` are merged in registration order). */
  readonly toolGroups?: readonly ToolGroupSpec[];
  /** Tool names that always require Tier-2 approval (even if omitted from `policy.approve`). */
  readonly mutatingTools?: readonly string[];
  /** Format approval summary, badge, title, warnings, and bounded preview fields for mutating tools. */
  readonly formatApproval?: (
    toolName: string,
    args: Record<string, unknown>,
  ) => IntegrationApprovalFormatting | null;
  /** Optional host-side scope/allowlist validation executed before Tier-2 approval is requested. */
  readonly validateMutation?: (
    config: TConfig,
    args: Record<string, unknown>,
    toolName: string,
  ) => IntegrationMutationValidation;
  /** When true, PolicyGate denies mutating calls if no config for this integration was provided. */
  readonly requireConfiguredForMutation?: boolean;
  /** Optional target host label checked against turn source hosts for cross-host mutation warnings. */
  readonly crossHostTarget?: string;
  /** Create runtime tools for this integration (return `[]` when disabled). */
  readonly createTools: (ctx: IntegrationContext<TConfig>) => ToolRegistration[];
  /** Optional doctor checks for this integration. */
  readonly doctorCheck?: (ctx: IntegrationDoctorContext<TConfig>) => IntegrationDoctorCheck[];
  /** Optional runtime status summary exposed in `/status` and `system_info`. */
  readonly statusSummary?: (config: TConfig) => Record<string, unknown> | undefined;
}
