import type { Extension } from "@earendil-works/pi-durable";
import { visualsExtension } from "../channels/visuals-extension.ts";
import type { HostTrustEntry, TrustProfile } from "../config-primitives.ts";
import { followupsExtension } from "../followups/extension.ts";
import { githubIntegration } from "../github/integration.ts";
import { herdrExtension } from "../herdr/extension.ts";
import { homeAssistantIntegration } from "../home-assistant/integration.ts";
import { homelabIntegration } from "../homelab/integration.ts";
import { commsExtension } from "../macos/comms-extension.ts";
import { macosExtension } from "../macos/extension.ts";
import { notesExtension } from "../macos/notes-extension.ts";
import {
  collectMcpHostTrustEntries,
  MCP_SERVER_ID_RE,
  McpServerConfigSchema,
  validateMcpHostTrust,
} from "../mcp/config.ts";
import { mealieIntegration } from "../mealie/integration.ts";
import { mediaIntegration } from "../media/integration.ts";
import { memoryExtension } from "../memory/extension.ts";
import { readerExtension } from "../reader/extension.ts";
import { linkdingIntegration } from "../reading/linkding.ts";
import { minifluxIntegration } from "../reading/miniflux.ts";
import { remindersExtension } from "../reminders-extension.ts";
import { reposExtension } from "../repos/extension.ts";
import { schedulesExtension } from "../schedules/extension.ts";
import { skillsExtension } from "../skills/extension.ts";
import { sparkyFitnessIntegration } from "../sparkyfitness/integration.ts";
import { systemExtension } from "../system/extension.ts";
import { calendarExtension } from "../watch/calendar-extension.ts";
import { watchExtension } from "../watch/extension.ts";
import { webExtension } from "../web/extension.ts";
import type {
  AgentExtension,
  ApprovalFormatting,
  BuiltinSkill,
  CoreConfigValidationTarget,
  DoctorCheck,
  ExtensionDoctorContext,
  ExtensionRuntimeContext,
  ExtensionStatusContext,
  FormatApprovalOptions,
  ToolGroupSpec,
  ToolLabel,
} from "./types.ts";

/**
 * Ordered registry of built-in `AgentExtension` modules.
 *
 * Each extension provides a Pi Durable `Extension` (tools, prompt sections, hooks, tasks)
 * installed directly in the Pi Durable `Registry`, plus config schema, per-tool labels,
 * lazy tool groups, approval formatting, mutation validation, doctor checks, and skills.
 *
 * Remote MCP servers are instantiated dynamically via `createMcpRemoteExtensions` and
 * combined with `AGENT_EXTENSIONS` at runtime.
 */
export const AGENT_EXTENSIONS: readonly AgentExtension[] = [
  homeAssistantIntegration,
  mealieIntegration,
  sparkyFitnessIntegration,
  homelabIntegration,
  githubIntegration,
  minifluxIntegration,
  linkdingIntegration,
  mediaIntegration,
  webExtension,
  remindersExtension,
  followupsExtension,
  schedulesExtension,
  calendarExtension,
  notesExtension,
  commsExtension,
  watchExtension,
  herdrExtension,
  reposExtension,
  systemExtension,
  skillsExtension,
  visualsExtension,
  macosExtension,
  readerExtension,
  // Curated core memory installs last so static prompt sections (`identity`, `safety`,
  // `routing`, `skills`) stay ahead of mutable core memory for prompt-cache stability (§6.1).
  memoryExtension,
];

export type ExtensionConfigBag = Record<string, unknown>;

export function getExtensionConfigKey(ext: AgentExtension): string {
  return ext.configKey ?? ext.id;
}

export function getExtensionConfig<TConfig>(
  extensionsConfig: ExtensionConfigBag,
  ext: AgentExtension<TConfig>,
): TConfig {
  const key = getExtensionConfigKey(ext);
  const existing = extensionsConfig[key];
  if (existing !== undefined) {
    return existing as TConfig;
  }
  return ext.configSchema.parse({});
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates the `extensions` config map by delegating every `extensions.<id>` block
 * to its owning `AgentExtension.configSchema` (or `McpServerConfigSchema` when
 * `type: "mcp_remote"`), failing closed on unknown extension IDs and populating
 * defaults for omitted built-in extensions.
 */
export function parseExtensionsConfig(
  rawExtensions: Record<string, unknown>,
  addIssue: (path: (string | number)[], message: string) => void,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): ExtensionConfigBag {
  const byKey = new Map<string, AgentExtension>();
  for (const ext of extensions) {
    byKey.set(getExtensionConfigKey(ext), ext);
  }

  const parsed: ExtensionConfigBag = {};
  for (const [id, rawValue] of Object.entries(rawExtensions)) {
    const isMcpRemote = isPlainRecord(rawValue) && rawValue.type === "mcp_remote";
    if (isMcpRemote) {
      if (!MCP_SERVER_ID_RE.test(id)) {
        addIssue([id], `invalid mcp_remote extension id "${id}"`);
        continue;
      }
      if (byKey.has(id)) {
        addIssue([id], `mcp_remote extension id "${id}" collides with built-in extension "${id}"`);
        continue;
      }
      const res = McpServerConfigSchema.safeParse(rawValue);
      if (!res.success) {
        for (const issue of res.error.issues) {
          addIssue(
            [id, ...issue.path.filter((p): p is string | number => typeof p !== "symbol")],
            issue.message,
          );
        }
        continue;
      }
      parsed[id] = res.data;
      continue;
    }

    const owner = byKey.get(id);
    if (!owner) {
      addIssue([id], `unknown extension "${id}" (for a remote MCP server, set type: mcp_remote)`);
      continue;
    }
    const res = owner.configSchema.safeParse(rawValue ?? {});
    if (!res.success) {
      for (const issue of res.error.issues) {
        addIssue(
          [id, ...issue.path.filter((p): p is string | number => typeof p !== "symbol")],
          issue.message,
        );
      }
      continue;
    }
    parsed[id] = res.data;
  }

  for (const ext of extensions) {
    const key = getExtensionConfigKey(ext);
    if (!(key in parsed)) {
      parsed[key] = ext.configSchema.parse({});
    }
  }

  return parsed;
}

export interface InstantiateExtensionsContext
  extends Omit<ExtensionRuntimeContext<unknown>, "config"> {
  readonly config: ExtensionConfigBag;
}

/**
 * Instantiates Pi Durable `Extension` objects for each registered `AgentExtension`.
 * Install the returned extensions directly into Pi Durable's `Registry` (`registry.install(ext)`).
 */
export function instantiateAgentExtensions(
  ctx: InstantiateExtensionsContext,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): Extension[] {
  const { config: configBag, ...shared } = ctx;
  const result: Extension[] = [];
  for (const ext of extensions) {
    const key = getExtensionConfigKey(ext);
    const cfg =
      ext.kind === "mcp_remote"
        ? (configBag[key] ?? {})
        : configBag[key] !== undefined
          ? configBag[key]
          : ext.optionalConfig
            ? ext.configSchema.parse({})
            : undefined;
    if (cfg === undefined) continue;
    result.push(ext.extension({ ...shared, config: cfg }));
  }
  return result;
}

export function collectExtensionLabels(
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): Record<string, ToolLabel> {
  const labels: Record<string, ToolLabel> = {};
  for (const ext of extensions) {
    for (const [toolName, label] of Object.entries(ext.labels)) {
      labels[toolName] = label;
    }
  }
  return labels;
}

export function getExtensionToolGroups(
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): ToolGroupSpec[] {
  const merged = new Map<string, { summary: string; tools: string[] }>();
  for (const ext of extensions) {
    for (const group of ext.toolGroups ?? []) {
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

export function getExtensionMutatingToolNames(
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): string[] {
  const names = new Set<string>();
  for (const ext of extensions) {
    for (const toolName of ext.mutatingTools ?? []) {
      names.add(toolName);
    }
  }
  return [...names];
}

export function getExtensionDefaultApproveToolNames(
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): string[] {
  const names = new Set<string>();
  for (const ext of extensions) {
    for (const toolName of ext.defaultApproveTools ?? []) {
      names.add(toolName);
    }
    for (const toolName of ext.mutatingTools ?? []) {
      names.add(toolName);
    }
  }
  return [...names];
}

export function collectExtensionWorkerOnlyToolNames(
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): Set<string> {
  const names = new Set<string>();
  for (const ext of extensions) {
    for (const toolName of ext.workerOnlyTools ?? []) {
      names.add(toolName);
    }
  }
  return names;
}

export function getExtensionForMutatingTool(
  toolName: string,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): AgentExtension | undefined {
  for (const ext of extensions) {
    if (ext.mutatingTools?.includes(toolName)) {
      return ext;
    }
  }
  return undefined;
}

export function getExtensionForTool(
  toolName: string,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): AgentExtension | undefined {
  for (const ext of extensions) {
    if (ext.mutatingTools?.includes(toolName) || toolName in ext.labels) {
      return ext;
    }
  }
  return undefined;
}

export function formatExtensionApproval(
  toolName: string,
  args: Record<string, unknown>,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
  options?: FormatApprovalOptions,
): ApprovalFormatting | null {
  const owner = getExtensionForMutatingTool(toolName, extensions);
  if (owner?.formatApproval) {
    return owner.formatApproval(toolName, args, options);
  }
  for (const ext of extensions) {
    if (!ext.formatApproval) continue;
    const formatted = ext.formatApproval(toolName, args, options);
    if (formatted) return formatted;
  }
  return null;
}

export async function runExtensionDoctorChecks(
  ctx: Omit<ExtensionDoctorContext<unknown>, "config"> & {
    readonly config: ExtensionConfigBag;
  },
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): Promise<DoctorCheck[]> {
  const { config: configBag, ...shared } = ctx;
  const checks: DoctorCheck[] = [];
  for (const ext of extensions) {
    if (!ext.doctorChecks) continue;
    const key = getExtensionConfigKey(ext);
    const cfg =
      ext.kind === "mcp_remote"
        ? (configBag[key] ?? {})
        : configBag[key] !== undefined
          ? configBag[key]
          : ext.optionalConfig
            ? ext.configSchema.parse({})
            : undefined;
    if (cfg === undefined) continue;
    const extChecks = await ext.doctorChecks({
      ...shared,
      config: cfg,
    });
    checks.push(...extChecks);
  }
  return checks;
}

export function getExtensionStatusSummary(
  config: ExtensionConfigBag,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
  ctx?: ExtensionStatusContext,
): Record<string, Record<string, unknown>> {
  const summary: Record<string, Record<string, unknown>> = {};
  for (const ext of extensions) {
    if (!ext.statusSummary) continue;
    const key = getExtensionConfigKey(ext);
    const cfg = config[key];
    if (cfg === undefined) continue;
    const result = ext.statusSummary(cfg, ctx);
    if (result !== undefined) {
      summary[ext.statusKey ?? key] = result;
    }
  }
  return summary;
}

export function isExtensionMutationAutoAllowed(
  toolName: string,
  args: Record<string, unknown>,
  extensionsConfig: ExtensionConfigBag,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): boolean {
  for (const ext of extensions) {
    if (!ext.allowMutationWithoutApproval) continue;
    if (!(toolName in ext.labels) && !ext.defaultApproveTools?.includes(toolName)) continue;
    const cfg = getExtensionConfig(extensionsConfig, ext);
    if (ext.allowMutationWithoutApproval(toolName, args, cfg)) {
      return true;
    }
  }
  return false;
}

export function validateExtensionsCoreConfig(
  fullConfig: CoreConfigValidationTarget,
  extensionsConfig: ExtensionConfigBag,
  addIssue: (path: (string | number)[], message: string) => void,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): void {
  for (const ext of extensions) {
    if (!ext.validateCoreConfig) continue;
    const key = getExtensionConfigKey(ext);
    const cfg = extensionsConfig[key];
    if (cfg === undefined) continue;
    ext.validateCoreConfig(cfg, fullConfig, addIssue);
  }
}

export function collectExtensionOperatorDestinations(
  config: ExtensionConfigBag,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): string[] {
  const destinations: string[] = [];
  for (const ext of extensions) {
    if (!ext.operatorDestinations) continue;
    const key = getExtensionConfigKey(ext);
    const cfg = config[key];
    if (cfg === undefined) continue;
    destinations.push(...ext.operatorDestinations(cfg));
  }
  return destinations;
}

export function collectExtensionRestrictedReadRoots(
  config: ExtensionConfigBag,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): string[] {
  const roots: string[] = [];
  for (const ext of extensions) {
    if (!ext.restrictedReadRoots) continue;
    const key = getExtensionConfigKey(ext);
    const cfg = config[key];
    if (cfg === undefined) continue;
    roots.push(...ext.restrictedReadRoots(cfg));
  }
  return roots;
}

export function applyExtensionEnvOverrides(
  config: ExtensionConfigBag,
  env: Record<string, string | undefined>,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): void {
  for (const ext of extensions) {
    if (!ext.applyEnvOverrides) continue;
    const key = getExtensionConfigKey(ext);
    const cfg = config[key];
    if (cfg === undefined) continue;
    ext.applyEnvOverrides(cfg, env);
  }
}

export function applyExtensionPlatformOverrides(
  config: ExtensionConfigBag,
  platform: NodeJS.Platform,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): void {
  for (const ext of extensions) {
    if (!ext.applyPlatformOverrides) continue;
    const key = getExtensionConfigKey(ext);
    const cfg = config[key];
    if (cfg === undefined) continue;
    ext.applyPlatformOverrides(cfg, platform);
  }
}

export function collectExtensionHostTrustEntries(
  config: ExtensionConfigBag,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): HostTrustEntry[] {
  const entries: HostTrustEntry[] = [];
  for (const ext of extensions) {
    if (!ext.hostTrustEntries) continue;
    const key = getExtensionConfigKey(ext);
    const cfg = config[key];
    if (cfg === undefined) continue;
    entries.push(...ext.hostTrustEntries(cfg));
  }
  entries.push(...collectMcpHostTrustEntries(config));
  return entries;
}

export function validateExtensionsWithHostTrust(
  config: ExtensionConfigBag,
  hostTrustProfiles: ReadonlyMap<string, TrustProfile>,
  addIssue: (path: (string | number)[], message: string) => void,
): void {
  validateMcpHostTrust(config, hostTrustProfiles, addIssue);
}

export function collectExtensionSkills(
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): BuiltinSkill[] {
  const skills: BuiltinSkill[] = [];
  for (const ext of extensions) {
    if (ext.skills) {
      skills.push(...ext.skills);
    }
  }
  return skills;
}
