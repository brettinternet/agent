import { z } from "zod";
import { BROWSER_ALLOWED_TOOLS, isBrowserAllowedTool } from "../browser/policy.ts";
import {
  HOST_LABEL_RE,
  type HostTrustEntry,
  isLoopbackHost,
  type TrustProfile,
  TrustProfileSchema,
} from "../config-primitives.ts";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HTTP_HEADER_NAME_RE = /^[A-Za-z0-9-]{1,128}$/;
export const MCP_SERVER_ID_RE = /^[a-zA-Z0-9_-]{1,32}$/;

const FORBIDDEN_MCP_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "mcp-session-id",
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
]);

function validateHttpUrl(
  rawUrl: string,
  allowInsecureLocal: boolean,
  label: string,
): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `${label} must be a valid URL`;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return `${label} must use https:// or http://`;
  }
  if (parsed.username || parsed.password) {
    return `${label} must not contain embedded credentials`;
  }
  if (parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname) && !allowInsecureLocal) {
    return `${label} using http:// requires a loopback host or allow_insecure_local: true`;
  }
  return null;
}

export const McpAuthConfigSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("none"),
  }),
  z.object({
    type: z.literal("bearer"),
    token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").optional(),
  }),
  z.object({
    type: z.literal("headers"),
    header_envs: z
      .record(
        z
          .string()
          .regex(HTTP_HEADER_NAME_RE, "invalid HTTP header name")
          .refine((h) => !FORBIDDEN_MCP_HEADERS.has(h.toLowerCase()), "forbidden HTTP header name"),
        z.string().regex(ENV_NAME_RE, "invalid env variable name"),
      )
      .default({}),
  }),
  z.object({
    type: z.literal("oauth"),
    client_id: z.string().min(1).max(256).optional(),
    client_id_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").optional(),
    client_secret_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").optional(),
    scopes: z.array(z.string().min(1).max(128)).max(32).default([]),
    authorization_url: z.string().min(1).max(2048).optional(),
    token_url: z.string().min(1).max(2048).optional(),
    registration_url: z.string().min(1).max(2048).optional(),
    callback_port: z.number().int().min(1024).max(65535).optional(),
  }),
]);

export type McpAuthConfig = z.infer<typeof McpAuthConfigSchema>;

export const MCP_DELEGATION_RUNGS = ["observe", "prepare", "approve", "bounded_auto"] as const;
export type McpDelegationRung = (typeof MCP_DELEGATION_RUNGS)[number];

const DELEGATION_NUMBER_MAP: Record<0 | 1 | 2 | 3, McpDelegationRung> = {
  0: "observe",
  1: "prepare",
  2: "approve",
  3: "bounded_auto",
};

export const McpDelegationRungSchema = z
  .union([z.enum(MCP_DELEGATION_RUNGS), z.literal(0), z.literal(1), z.literal(2), z.literal(3)])
  .transform(
    (val): McpDelegationRung => (typeof val === "number" ? DELEGATION_NUMBER_MAP[val] : val),
  );

export const McpServerConfigSchema = z
  .object({
    type: z.literal("mcp_remote").default("mcp_remote"),
    enabled: z.boolean().default(false),
    host: z.string().regex(HOST_LABEL_RE, "invalid MCP host label").optional(),
    trust_profile: TrustProfileSchema.optional(),
    delegation: McpDelegationRungSchema.optional(),
    macos_bridge: z.boolean().default(false),
    sandbox: z.boolean().default(false),
    browser: z.boolean().default(false),
    lazy: z.boolean().default(false),
    transport: z.enum(["stdio", "http"]).optional(),
    command: z.array(z.string().min(1)).min(1).optional(),
    cwd: z.string().min(1).optional(),
    url: z.string().min(1).max(2048).optional(),
    allow_insecure_local: z.boolean().default(false),
    auth: McpAuthConfigSchema.default({ type: "none" }),
    allow_tools: z.array(z.string().min(1)).default([]),
    approve_tools: z.array(z.string().min(1)).default([]),
    auto_allow_tools: z.array(z.string().min(1)).default([]),
    require_approval: z.array(z.string().min(1)).default([]),
    timeout_ms: z.number().int().min(1000).max(120_000).default(20_000),
    env_passthrough: z
      .array(z.string().regex(ENV_NAME_RE, "invalid env variable name"))
      .default([]),
    env_map: z
      .record(
        z.string().regex(ENV_NAME_RE, "invalid env variable name"),
        z.string().regex(ENV_NAME_RE, "invalid env variable name"),
      )
      .default({}),
  })
  .superRefine((val, ctx) => {
    const allowSet = new Set(val.allow_tools);
    const approveSet = new Set([...val.approve_tools, ...val.require_approval]);
    for (let i = 0; i < val.approve_tools.length; i++) {
      const tool = val.approve_tools[i];
      if (tool && !allowSet.has(tool)) {
        ctx.addIssue({
          code: "custom",
          path: ["approve_tools", i],
          message: `approve_tools entry "${tool}" must also be listed in allow_tools`,
        });
      }
    }
    if (val.delegation === "observe" && val.auto_allow_tools.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["auto_allow_tools"],
        message: 'delegation "observe" (Rung 0) is read-only and cannot set auto_allow_tools',
      });
    }
    if (val.trust_profile === "restricted" && val.auto_allow_tools.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["auto_allow_tools"],
        message:
          'trust_profile "restricted" disallows Tier-1 auto_allow_tools; use approve_tools instead',
      });
    }
    for (let i = 0; i < val.auto_allow_tools.length; i++) {
      const tool = val.auto_allow_tools[i];
      if (!tool) continue;
      if (!allowSet.has(tool)) {
        ctx.addIssue({
          code: "custom",
          path: ["auto_allow_tools", i],
          message: `auto_allow_tools entry "${tool}" must also be listed in allow_tools`,
        });
      }
      if (approveSet.has(tool)) {
        ctx.addIssue({
          code: "custom",
          path: ["auto_allow_tools", i],
          message: `auto_allow_tools entry "${tool}" conflicts with approve_tools/require_approval`,
        });
      }
    }
    const transport = val.transport ?? (val.url && !val.command ? "http" : "stdio");
    if (val.sandbox && val.browser) {
      ctx.addIssue({
        code: "custom",
        path: ["browser"],
        message: "MCP server cannot set both sandbox and browser",
      });
    }
    if (val.sandbox && transport !== "http") {
      ctx.addIssue({
        code: "custom",
        path: ["transport"],
        message: "sandbox MCP server must use http transport (separately deployed sidecar)",
      });
    }
    if (val.browser && transport !== "http") {
      ctx.addIssue({
        code: "custom",
        path: ["transport"],
        message: "browser MCP server must use http transport (separately deployed sidecar)",
      });
    }
    if (val.browser) {
      for (let i = 0; i < val.allow_tools.length; i++) {
        const tool = val.allow_tools[i];
        if (tool && !isBrowserAllowedTool(tool)) {
          ctx.addIssue({
            code: "custom",
            path: ["allow_tools", i],
            message: `browser MCP tool "${tool}" is denied (only ${BROWSER_ALLOWED_TOOLS.join(", ")} may be allowlisted)`,
          });
        }
      }
    }
    if (transport === "stdio") {
      if (!val.command || val.command.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["command"],
          message: "stdio MCP server requires command",
        });
      }
      if (val.url) {
        ctx.addIssue({
          code: "custom",
          path: ["url"],
          message: "stdio MCP server cannot set url",
        });
      }
      if (val.auth.type !== "none") {
        ctx.addIssue({
          code: "custom",
          path: ["auth"],
          message:
            "stdio MCP server auth must be 'none' (use env_passthrough, env_map, or stored env secrets)",
        });
      }
    } else {
      if (!val.url) {
        ctx.addIssue({
          code: "custom",
          path: ["url"],
          message: "http MCP server requires url",
        });
      } else {
        const err = validateHttpUrl(val.url, val.allow_insecure_local, "MCP url");
        if (err) {
          ctx.addIssue({ code: "custom", path: ["url"], message: err });
        }
      }
      if (val.command) {
        ctx.addIssue({
          code: "custom",
          path: ["command"],
          message: "http MCP server cannot set command",
        });
      }
      if (val.auth.type === "oauth") {
        for (const [field, endpoint] of [
          ["authorization_url", val.auth.authorization_url],
          ["token_url", val.auth.token_url],
          ["registration_url", val.auth.registration_url],
        ] as const) {
          if (!endpoint) continue;
          const err = validateHttpUrl(endpoint, val.allow_insecure_local, `OAuth ${field}`);
          if (err) {
            ctx.addIssue({ code: "custom", path: ["auth", field], message: err });
          }
        }
      }
    }
  })
  .transform((val) => ({
    ...val,
    transport: val.transport ?? (val.url && !val.command ? ("http" as const) : ("stdio" as const)),
  }));

export type McpServerConfig = z.output<typeof McpServerConfigSchema>;
export type McpServerConfigInput = z.input<typeof McpServerConfigSchema>;

export function isMcpRemoteConfig(value: unknown): value is McpServerConfig {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as { type?: unknown }).type === "mcp_remote"
  );
}

/**
 * Extracts all validated `type: "mcp_remote"` server configs from `config.extensions`.
 */
export function getMcpRemoteServers(
  extensions: Record<string, unknown>,
): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig> = {};
  for (const [name, value] of Object.entries(extensions)) {
    if (isMcpRemoteConfig(value)) {
      servers[name] = value;
    }
  }
  return servers;
}

export function collectMcpHostTrustEntries(extensions: Record<string, unknown>): HostTrustEntry[] {
  const entries: HostTrustEntry[] = [];
  for (const [serverName, srv] of Object.entries(getMcpRemoteServers(extensions))) {
    if (!srv.enabled && srv.trust_profile !== "restricted") continue;
    entries.push({
      host: srv.host ?? serverName,
      trustProfile: srv.trust_profile,
      source: `mcp:${serverName}`,
    });
  }
  return entries;
}

export function validateMcpHostTrust(
  extensions: Record<string, unknown>,
  profiles: ReadonlyMap<string, TrustProfile>,
  addIssue: (path: (string | number)[], message: string) => void,
): void {
  for (const [serverName, srv] of Object.entries(getMcpRemoteServers(extensions))) {
    const hostKey = (srv.host ?? serverName).trim().toLowerCase();
    if (profiles.get(hostKey) === "restricted" && srv.auto_allow_tools.length > 0) {
      addIssue(
        ["extensions", serverName, "auto_allow_tools"],
        `host "${srv.host ?? serverName}" has trust_profile "restricted" and cannot set auto_allow_tools`,
      );
    }
  }
}
