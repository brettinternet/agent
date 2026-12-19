import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import {
  type McpServerConfig,
  type McpServerConfigInput,
  McpServerConfigSchema,
  type TrustProfile,
} from "../config.ts";
import type {
  AgentExtension,
  ApprovalFormatting,
  DoctorCheck,
  ToolGroupSpec,
  ToolLabel,
} from "../extensions/types.ts";
import { trimApprovalText } from "../integrations/helpers.ts";
import { computeMcpToolLabel } from "../policy/labels.ts";
import {
  type McpBridgeHandle,
  type McpResolvedToolPolicy,
  resolveMcpToolPolicy,
} from "./bridge.ts";

function cleanMcpServerId(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]+/g, "_");
}

function readStringField(args: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
  }
  return null;
}

function formatMcpExtensionApproval(
  meta: McpResolvedToolPolicy,
  args: Record<string, unknown>,
): ApprovalFormatting {
  const hostBadge =
    meta.trustProfile === "restricted"
      ? `[host: ${meta.host} | restricted]`
      : `[host: ${meta.host}]`;
  const parts: string[] = [`${hostBadge} ${meta.rawToolName}`];

  const itemKey = readStringField(args, ["item_key"]);
  const draftId = readStringField(args, ["draft_id"]);
  const target = readStringField(args, ["target"]);
  const emoji = readStringField(args, ["emoji"]);
  const fallbackId =
    !itemKey && !draftId && !target
      ? readStringField(args, ["id", "service", "job", "channel", "title"])
      : null;

  if (itemKey) parts.push(`item=${trimApprovalText(itemKey, 96)}`);
  if (draftId) parts.push(`draft=${trimApprovalText(draftId, 64)}`);
  if (target) parts.push(`target=${trimApprovalText(target, 64)}`);
  if (emoji) parts.push(`emoji=${trimApprovalText(emoji, 32)}`);
  if (fallbackId) parts.push(`target=${trimApprovalText(fallbackId, 64)}`);

  const body = readStringField(args, ["text", "body", "message"]);
  if (body) parts.push(`"${trimApprovalText(body, 160)}"`);

  if (parts.length === 1 && Object.keys(args).length > 0) {
    parts.push(trimApprovalText(JSON.stringify(args), 160));
  }

  return {
    summary: parts.join(" · "),
    title: `${meta.rawToolName} on ${meta.host}`,
    hostBadge: meta.host,
    ...(meta.trustProfile === "restricted" ? { warnings: ["RESTRICTED"] } : {}),
    previewArgs: args,
  };
}

export interface CreateMcpRemoteExtensionOptions {
  readonly serverName: string;
  readonly config: McpServerConfig | McpServerConfigInput;
  readonly tools: readonly ToolRegistration[];
  readonly hostTrustProfiles?: ReadonlyMap<string, TrustProfile>;
}

/**
 * Wraps a configured MCP server as a first-class `AgentExtension` (`kind: "mcp_remote"`)
 * installed directly in the Pi Durable registry, owning its tool labels, lazy tool group,
 * approval formatting, and doctor checks.
 */
export function createMcpRemoteExtension(
  options: CreateMcpRemoteExtensionOptions,
): AgentExtension<McpServerConfig> {
  const cfg = McpServerConfigSchema.parse(options.config);
  const cleanId = cleanMcpServerId(options.serverName);
  const extId = `mcp_${cleanId}`;
  const hostKey = (cfg.host ?? options.serverName).trim().toLowerCase();
  const hostTrust = options.hostTrustProfiles?.get(hostKey);

  const policyByTool = new Map<string, McpResolvedToolPolicy>();
  const labels: Record<string, ToolLabel> = {};
  const mutatingTools: string[] = [];

  for (const rawToolName of cfg.allow_tools) {
    const resolved = resolveMcpToolPolicy(options.serverName, cfg, rawToolName, hostTrust);
    policyByTool.set(resolved.normalizedName, resolved);
    labels[resolved.normalizedName] = computeMcpToolLabel(resolved);
    if (resolved.tier === "approve") {
      mutatingTools.push(resolved.normalizedName);
    }
  }

  const toolNames = options.tools.map((t) => t.name);
  const prefix = `${extId}_`;
  const suffixes = toolNames.map((t) => (t.startsWith(prefix) ? t.slice(prefix.length) : t));
  const preview =
    suffixes.length <= 6
      ? suffixes.join(", ")
      : `${suffixes.slice(0, 6).join(", ")} (+${suffixes.length - 6} more)`;

  const toolGroups: readonly ToolGroupSpec[] =
    toolNames.length > 0
      ? [
          {
            id: extId,
            summary: `MCP server \`${cleanId}\` tools: ${preview}`,
            tools: toolNames,
          },
        ]
      : [];

  return {
    id: extId,
    kind: "mcp_remote",
    configKey: options.serverName,
    configSchema: McpServerConfigSchema,
    extension() {
      return defineExtension({
        name: extId,
        tools: [...options.tools],
      });
    },
    labels,
    toolGroups,
    mutatingTools,
    formatApproval(toolName, args) {
      const meta = policyByTool.get(toolName);
      if (!meta) return null;
      return formatMcpExtensionApproval(meta, args);
    },
    doctorChecks({ config, env }): DoctorCheck[] {
      if (!config.enabled) return [];
      const checkName = `mcp:${options.serverName}`;
      if (config.allow_tools.length === 0) {
        return [
          {
            name: checkName,
            status: "warn",
            detail: "enabled but allow_tools is empty (no tools will be exposed)",
          },
        ];
      }
      if (config.transport === "http") {
        if (!config.url) {
          return [{ name: checkName, status: "fail", detail: "http transport requires url" }];
        }
        if (config.auth.type === "bearer" && config.auth.token_env && !env[config.auth.token_env]) {
          return [
            {
              name: checkName,
              status: "fail",
              detail: `http bearer token env ${config.auth.token_env} is not set`,
            },
          ];
        }
        return [
          {
            name: checkName,
            status: "pass",
            detail: `http ready (auth=${config.auth.type}; allow_tools=${config.allow_tools.length})`,
          },
        ];
      }
      return [
        {
          name: checkName,
          status: "pass",
          detail: `stdio ready (allow_tools=${config.allow_tools.length})`,
        },
      ];
    },
  };
}

/**
 * Creates `AgentExtension` instances (`kind: "mcp_remote"`) for all enabled MCP servers
 * connected through `McpBridgeHandle`.
 */
export function createMcpRemoteExtensions(options: {
  readonly servers: Record<string, McpServerConfig | McpServerConfigInput>;
  readonly bridge: McpBridgeHandle;
  readonly hostTrustProfiles?: ReadonlyMap<string, TrustProfile>;
}): AgentExtension<McpServerConfig>[] {
  const extensions: AgentExtension<McpServerConfig>[] = [];
  for (const [serverName, rawCfg] of Object.entries(options.servers)) {
    const parsed = McpServerConfigSchema.safeParse(rawCfg);
    if (!parsed.success || !parsed.data.enabled) continue;
    const serverTools = options.bridge.toolsByServer.get(serverName) ?? [];
    extensions.push(
      createMcpRemoteExtension({
        serverName,
        config: parsed.data,
        tools: serverTools,
        hostTrustProfiles: options.hostTrustProfiles,
      }),
    );
  }
  return extensions;
}
