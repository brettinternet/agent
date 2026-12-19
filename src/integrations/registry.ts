import type { ToolRegistration } from "@earendil-works/pi-durable";
import {
  AGENT_EXTENSIONS,
  applyExtensionEnvOverrides,
  type ExtensionConfigBag,
  formatExtensionApproval,
  getExtensionForMutatingTool,
  getExtensionMutatingToolNames,
  getExtensionStatusSummary,
  getExtensionToolGroups,
  instantiateAgentExtensions,
  runExtensionDoctorChecks,
} from "../extensions/registry.ts";
import type {
  AgentExtension,
  ApprovalFormatting,
  DoctorCheck,
  ToolGroupSpec,
} from "../extensions/types.ts";

/**
 * Compatibility view of the eight optional service integrations (now first-class
 * `AgentExtension`s registered in `src/extensions/registry.ts`).
 */
const SERVICE_INTEGRATION_IDS = new Set([
  "home_assistant",
  "mealie",
  "sparkyfitness",
  "homelab",
  "github",
  "miniflux",
  "linkding",
  "media",
]);

export const INTEGRATIONS: readonly AgentExtension[] = AGENT_EXTENSIONS.filter((ext) =>
  SERVICE_INTEGRATION_IDS.has(ext.id),
);

export type IntegrationConfigBag = ExtensionConfigBag;

export function createIntegrationTools(ctx: {
  readonly config: IntegrationConfigBag;
}): ToolRegistration[] {
  return instantiateAgentExtensions({ config: ctx.config }, INTEGRATIONS).flatMap((ext) => [
    ...(ext.tools ?? []),
  ]);
}

export function getIntegrationToolGroups(): ToolGroupSpec[] {
  return getExtensionToolGroups(INTEGRATIONS);
}

export function getIntegrationMutatingToolNames(): string[] {
  return getExtensionMutatingToolNames(INTEGRATIONS);
}

export function getIntegrationForMutatingTool(toolName: string): AgentExtension | undefined {
  return getExtensionForMutatingTool(toolName, INTEGRATIONS);
}

export function formatIntegrationApproval(
  toolName: string,
  args: Record<string, unknown>,
): ApprovalFormatting | null {
  return formatExtensionApproval(toolName, args, INTEGRATIONS);
}

export async function runIntegrationDoctorChecks(ctx: {
  readonly config: IntegrationConfigBag;
  readonly env: Record<string, string | undefined>;
  readonly rootDir: string;
}): Promise<DoctorCheck[]> {
  return runExtensionDoctorChecks(ctx, INTEGRATIONS);
}

export function getIntegrationStatusSummary(
  config: IntegrationConfigBag,
): Record<string, Record<string, unknown>> {
  return getExtensionStatusSummary(config, INTEGRATIONS);
}

export function applyIntegrationEnvOverrides(
  config: IntegrationConfigBag,
  env: Record<string, string | undefined>,
): void {
  applyExtensionEnvOverrides(config, env, INTEGRATIONS);
}
