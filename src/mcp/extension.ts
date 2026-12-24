import { existsSync } from "node:fs";
import { defineExtension, type ToolRegistration } from "@earendil-works/pi-durable";
import { resolveLocalPath, type TrustProfile } from "../config-primitives.ts";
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
import {
  type McpServerConfig,
  type McpServerConfigInput,
  McpServerConfigSchema,
} from "./config.ts";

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
    doctorChecks({
      config,
      env,
      rootDir,
      hostTrustProfiles,
      mcpAuthSummaries,
      mcpDescriptorSummaries,
    }): DoctorCheck[] {
      const parsedCfg = McpServerConfigSchema.safeParse(config);
      const srv =
        parsedCfg.success && config && Object.keys(config).length > 0 ? parsedCfg.data : cfg;
      if (!srv.enabled) return [];
      const checkName = `mcp:${options.serverName}`;
      if (srv.allow_tools.length === 0) {
        return [
          {
            name: checkName,
            status: "warn",
            detail: `${srv.transport} enabled with empty allow_tools (fail-closed; skipped at startup)`,
          },
        ];
      }

      const cachedDesc = mcpDescriptorSummaries?.get(options.serverName);
      const cachedToolSet = cachedDesc ? new Set(cachedDesc.toolNames) : null;
      const missingAllowTools = cachedToolSet
        ? [...new Set(srv.allow_tools)].filter((tool) => !cachedToolSet.has(tool))
        : [];
      const extraChecks: DoctorCheck[] =
        missingAllowTools.length > 0
          ? [
              {
                name: `${checkName}:missing_tools`,
                status: "warn",
                detail: `allowlisted tool(s) not exposed by server: ${missingAllowTools.join(", ")}`,
              },
            ]
          : [];

      const resolvedHostTrust =
        hostTrustProfiles?.get(hostKey) ?? options.hostTrustProfiles?.get(hostKey);
      const effectiveTrust =
        srv.trust_profile === "restricted" || resolvedHostTrust === "restricted"
          ? "restricted"
          : "standard";
      const approvalCount = srv.allow_tools.filter(
        (tool) =>
          resolveMcpToolPolicy(options.serverName, srv, tool, resolvedHostTrust).tier === "approve",
      ).length;
      const hostTag = srv.host ? ` @ ${srv.host}` : "";
      const trustTag = effectiveTrust === "restricted" ? ", trust=restricted" : "";
      const delegationTag = srv.delegation ? `, rung=${srv.delegation}` : "";
      const lazyTag = srv.lazy ? ", lazy" : "";
      const toolsSummary = `${srv.allow_tools.length} allowed tool(s)${approvalCount > 0 ? `, ${approvalCount} approval-gated` : ""}${trustTag}${delegationTag}${lazyTag}${hostTag}`;
      const stored = mcpAuthSummaries?.get(options.serverName);

      if (srv.transport === "stdio") {
        const bin = srv.command?.[0] ?? "";
        const binExists = bin
          ? bin.includes("/")
            ? existsSync(resolveLocalPath(rootDir, bin) ?? bin)
            : Boolean(Bun.which(bin))
          : false;
        const missingMapped = Object.entries(srv.env_map)
          .filter(([, sourceVar]) => !env[sourceVar]?.trim())
          .map(([, sourceVar]) => sourceVar);
        if (!binExists) {
          return [
            {
              name: checkName,
              status: "fail",
              detail: `stdio command "${bin}" not found (${toolsSummary})`,
            },
          ];
        }
        if (missingMapped.length > 0) {
          return [
            {
              name: checkName,
              status: "warn",
              detail: `stdio ready, missing env_map var(s): ${missingMapped.join(", ")} (${toolsSummary})`,
            },
          ];
        }
        const envNote =
          stored?.type === "env" ? `; ${stored.envNames?.length ?? 0} stored secret var(s)` : "";
        return [
          {
            name: checkName,
            status: "pass",
            detail: `stdio ready (${toolsSummary}${envNote})`,
          },
          ...extraChecks,
        ];
      }

      // HTTP transport
      if (!srv.url) {
        return [{ name: checkName, status: "fail", detail: "http transport requires url" }];
      }
      if (srv.auth.type === "none") {
        return [
          {
            name: checkName,
            status: "pass",
            detail: `http ready (auth=none; ${toolsSummary})`,
          },
          ...extraChecks,
        ];
      }
      if (srv.auth.type === "bearer") {
        const hasEnv = Boolean(srv.auth.token_env && env[srv.auth.token_env]?.trim());
        const hasStored = stored?.type === "bearer";
        if (hasEnv || hasStored) {
          return [
            {
              name: checkName,
              status: "pass",
              detail: `http ready (auth=bearer via ${hasEnv ? srv.auth.token_env : ".state/mcp-auth.json"}; ${toolsSummary})`,
            },
            ...extraChecks,
          ];
        }
        const hint = srv.auth.token_env
          ? `set ${srv.auth.token_env} or run \`task mcp:login -- ${options.serverName}\``
          : `run \`task mcp:login -- ${options.serverName}\``;
        return [
          {
            name: checkName,
            status: "fail",
            detail: `http missing bearer token (${hint})`,
          },
        ];
      }
      if (srv.auth.type === "headers") {
        const storedHeaderSet = new Set(
          stored?.type === "headers" ? (stored.headerNames ?? []) : [],
        );
        const missing = Object.entries(srv.auth.header_envs)
          .filter(
            ([headerName, envVar]) => !env[envVar]?.trim() && !storedHeaderSet.has(headerName),
          )
          .map(([headerName, envVar]) => `${headerName} (${envVar})`);
        const totalConfigured = Object.keys(srv.auth.header_envs).length + storedHeaderSet.size;
        if (missing.length > 0) {
          return [
            {
              name: checkName,
              status: "fail",
              detail: `http missing auth header(s): ${missing.join(", ")}`,
            },
          ];
        }
        if (totalConfigured === 0) {
          return [
            {
              name: checkName,
              status: "fail",
              detail: `http auth=headers has no headers configured (run \`task mcp:login -- ${options.serverName}\`)`,
            },
          ];
        }
        return [
          {
            name: checkName,
            status: "pass",
            detail: `http ready (auth=headers; ${toolsSummary})`,
          },
          ...extraChecks,
        ];
      }
      // OAuth
      if (stored?.type !== "oauth") {
        return [
          {
            name: checkName,
            status: "fail",
            detail: `http OAuth not logged in (run \`task mcp:login -- ${options.serverName}\`)`,
          },
        ];
      }
      if (stored.expiresAt !== undefined && stored.expiresAt <= Date.now()) {
        if (stored.hasRefreshToken) {
          return [
            {
              name: checkName,
              status: "warn",
              detail: `http OAuth access token expired (refresh token present; will auto-refresh; ${toolsSummary})`,
            },
            ...extraChecks,
          ];
        }
        return [
          {
            name: checkName,
            status: "fail",
            detail: `http OAuth token expired with no refresh token (run \`task mcp:login -- ${options.serverName}\`)`,
          },
        ];
      }
      const mins =
        stored.expiresAt !== undefined
          ? Math.max(0, Math.round((stored.expiresAt - Date.now()) / 60_000))
          : null;
      return [
        {
          name: checkName,
          status: "pass",
          detail: `http ready (auth=oauth${mins !== null ? `, ~${mins}m left` : ""}; ${toolsSummary})`,
        },
        ...extraChecks,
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
  readonly bridge?: McpBridgeHandle;
  readonly hostTrustProfiles?: ReadonlyMap<string, TrustProfile>;
}): AgentExtension<McpServerConfig>[] {
  const extensions: AgentExtension<McpServerConfig>[] = [];
  for (const [serverName, rawCfg] of Object.entries(options.servers)) {
    const parsed = McpServerConfigSchema.safeParse(rawCfg);
    if (!parsed.success || !parsed.data.enabled) continue;
    const serverTools = options.bridge?.toolsByServer.get(serverName) ?? [];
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
