import type { ToolRegistration } from "@earendil-works/pi-durable";
import { githubIntegration } from "../github/integration.ts";
import { homeAssistantIntegration } from "../home-assistant/integration.ts";
import { homelabIntegration } from "../homelab/integration.ts";
import { mealieIntegration } from "../mealie/integration.ts";
import { mediaIntegration } from "../media/integration.ts";
import { linkdingIntegration } from "../reading/linkding.ts";
import { minifluxIntegration } from "../reading/miniflux.ts";
import { sparkyFitnessIntegration } from "../sparkyfitness/integration.ts";
import type {
  IntegrationApprovalFormatting,
  IntegrationDoctorCheck,
  IntegrationModule,
  ToolGroupSpec,
} from "./types.ts";

/**
 * Ordered registry of optional service integrations.
 *
 * Core runtime domains (memory, reminders, schedules, calendar, notes, comms,
 * watch, macos, herdr, system, repos, skills, web) stay explicit in core modules.
 */
export const INTEGRATIONS: readonly IntegrationModule[] = [
  homeAssistantIntegration,
  mealieIntegration,
  sparkyFitnessIntegration,
  homelabIntegration,
  githubIntegration,
  minifluxIntegration,
  linkdingIntegration,
  mediaIntegration,
];

export type IntegrationConfigBag = Record<string, unknown>;

const MUTATING_TOOL_TO_INTEGRATION: ReadonlyMap<string, IntegrationModule> = (() => {
  const map = new Map<string, IntegrationModule>();
  for (const mod of INTEGRATIONS) {
    for (const toolName of mod.mutatingTools ?? []) {
      map.set(toolName, mod);
    }
  }
  return map;
})();

export function createIntegrationTools(ctx: {
  readonly config: IntegrationConfigBag;
}): ToolRegistration[] {
  const tools: ToolRegistration[] = [];
  for (const mod of INTEGRATIONS) {
    const cfg = ctx.config[mod.configKey];
    if (cfg === undefined) continue;
    tools.push(...mod.createTools({ config: cfg }));
  }
  return tools;
}

export function getIntegrationToolGroups(): ToolGroupSpec[] {
  const merged = new Map<string, { summary: string; tools: string[] }>();
  for (const mod of INTEGRATIONS) {
    for (const group of mod.toolGroups ?? []) {
      const existing = merged.get(group.id);
      if (existing) {
        for (const tool of group.tools) {
          if (!existing.tools.includes(tool)) {
            existing.tools.push(tool);
          }
        }
      } else {
        merged.set(group.id, { summary: group.summary, tools: [...group.tools] });
      }
    }
  }
  return [...merged.entries()].map(([id, spec]) => ({
    id,
    summary: spec.summary,
    tools: spec.tools,
  }));
}

export function getIntegrationMutatingToolNames(): string[] {
  return [...MUTATING_TOOL_TO_INTEGRATION.keys()];
}

export function getIntegrationForMutatingTool(toolName: string): IntegrationModule | undefined {
  return MUTATING_TOOL_TO_INTEGRATION.get(toolName);
}

export function formatIntegrationApproval(
  toolName: string,
  args: Record<string, unknown>,
): IntegrationApprovalFormatting | null {
  const owner = MUTATING_TOOL_TO_INTEGRATION.get(toolName);
  if (owner?.formatApproval) {
    return owner.formatApproval(toolName, args);
  }
  for (const mod of INTEGRATIONS) {
    if (!mod.formatApproval) continue;
    const formatted = mod.formatApproval(toolName, args);
    if (formatted) return formatted;
  }
  return null;
}

export function runIntegrationDoctorChecks(ctx: {
  readonly config: IntegrationConfigBag;
  readonly env: Record<string, string | undefined>;
  readonly rootDir: string;
}): IntegrationDoctorCheck[] {
  const checks: IntegrationDoctorCheck[] = [];
  for (const mod of INTEGRATIONS) {
    if (!mod.doctorCheck) continue;
    const cfg = ctx.config[mod.configKey];
    if (cfg === undefined) continue;
    checks.push(...mod.doctorCheck({ config: cfg, env: ctx.env, rootDir: ctx.rootDir }));
  }
  return checks;
}

export function getIntegrationStatusSummary(
  config: IntegrationConfigBag,
): Record<string, Record<string, unknown>> {
  const summary: Record<string, Record<string, unknown>> = {};
  for (const mod of INTEGRATIONS) {
    if (!mod.statusSummary) continue;
    const cfg = config[mod.configKey];
    if (cfg === undefined) continue;
    const result = mod.statusSummary(cfg);
    if (result !== undefined) {
      summary[mod.statusKey ?? mod.configKey] = result;
    }
  }
  return summary;
}

export function applyIntegrationEnvOverrides(
  config: IntegrationConfigBag,
  env: Record<string, string | undefined>,
): void {
  for (const mod of INTEGRATIONS) {
    if (!mod.applyEnvOverrides) continue;
    const cfg = config[mod.configKey];
    if (cfg === undefined) continue;
    mod.applyEnvOverrides(cfg, env);
  }
}
