import { Type } from "@earendil-works/pi-ai";
import { type ConversationId, defineTool } from "@earendil-works/pi-durable";
import {
  type CacheMode,
  Client,
  InMemoryResponseCacheStore,
  type PriorDiscovery,
  type ProtocolEra,
  type ResponseCacheStore,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { TASKS_EXTENSION_ID, TasksClientExtension } from "@modelcontextprotocol/client/ext/tasks";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
import { createScopedArtifactResolver, toArtifactHandleDetails } from "../artifacts/handles.ts";
import {
  expandArtifactHandlesForMcpArgs,
  ingestMcpToolResult,
  type McpRawToolResult,
  type McpReadResourceResult,
} from "../artifacts/mcp.ts";
import type { ArtifactRecord, ArtifactStore } from "../artifacts/store.ts";
import { isBrowserAllowedTool } from "../browser/policy.ts";
import { createTellTools } from "../channels/tell.ts";
import { resolveLocalPath, type TrustProfile } from "../config-primitives.ts";
import { DEFAULT_SESSION_ID } from "../events/types.ts";
import { createHerdrTools } from "../herdr/tools.ts";
import { createMacosTools } from "../macos/tools.ts";
import { type PolicyLabelOverrides, resolveToolLabel } from "../policy/labels.ts";
import { createBacklogInspectTools } from "../repos/backlog-inspect.ts";
import { createGitInspectTools } from "../repos/git-inspect.ts";
import { createSystemTools } from "../system/tools.ts";
import { createCalendarAgendaTool } from "../watch/calendar.ts";
import { createWatchTools } from "../watch/tools.ts";
import {
  type FetchFn,
  isOAuthCredentialExpiring,
  type McpAuthStore,
  refreshOAuthCredential,
} from "./auth.ts";
import {
  type McpServerConfig,
  type McpServerConfigInput,
  McpServerConfigSchema,
} from "./config.ts";

const MAX_MCP_OUTPUT_CHARS = 16_000;
const MAX_HTTP_RESPONSE_BYTES = 16 * 1024 * 1024;
const STDIO_PROBE_TIMEOUT_CAP_MS = 1_000;
const SAFE_BASE_ENV_KEYS = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_CACHE_HOME",
  "XDG_RUNTIME_DIR",
  "HUM_RUNTIME_DIR",
  "NOON_STATE_DIR",
];

const FORBIDDEN_CUSTOM_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "mcp-session-id",
  "mcp-protocol-version",
  "mcp-method",
  "mcp-name",
]);

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpClient {
  readonly serverName: string;
  readonly protocolVersion?: string;
  readonly protocolEra?: ProtocolEra;
  start(): Promise<McpToolDescriptor[]>;
  listTools?(options?: { cacheMode?: CacheMode }): Promise<McpToolDescriptor[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<string>;
  callToolRaw(name: string, args: Record<string, unknown>): Promise<McpRawToolResult | undefined>;
  readResource?(uri: string): Promise<McpReadResourceResult | null>;
  close(): Promise<void>;
}

export interface OpenMcpBridgeOptions {
  authStore?: McpAuthStore;
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchFn;
  now?: () => number;
  hostTrustProfiles?: ReadonlyMap<string, TrustProfile>;
  labelOverrides?: PolicyLabelOverrides;
  /** Optional shared or custom response cache store for SEP-2549 ttlMs/cacheScope hints. */
  responseCacheStore?: ResponseCacheStore;
  /** Optional ArtifactStore enabling the artifact-as-handle data plane for MCP content. */
  artifacts?: ArtifactStore;
  /** Optional resolver mapping Pi Durable conversation IDs to session IDs for artifact scoping. */
  resolveSessionId?: (conversationId?: ConversationId) => string;
  /** Optional callback invoked when an MCP tool result persists a new artifact. */
  onArtifactCreated?: (record: ArtifactRecord, sessionId: string) => void;
  /** Optional callback after a registered tool returns successfully (failures are ignored). */
  onToolResult?: (result: McpToolResultEvent) => void;
}

export interface McpToolResultEvent {
  readonly serverName: string;
  readonly rawToolName: string;
  readonly restricted: boolean;
  readonly args: Readonly<Record<string, unknown>>;
  readonly text: string;
}

function sanitizeEnv(
  passthrough: string[],
  envMap: Record<string, string>,
  storedEnv: Record<string, string> | undefined,
  hostEnv: Record<string, string | undefined>,
): Record<string, string> {
  const allowed = new Set([...SAFE_BASE_ENV_KEYS, ...passthrough]);
  const env: Record<string, string> = {};
  for (const key of allowed) {
    const val = hostEnv[key];
    if (typeof val === "string") env[key] = val;
  }
  if (storedEnv) {
    for (const [key, val] of Object.entries(storedEnv)) {
      env[key] = val;
    }
  }
  for (const [targetKey, sourceKey] of Object.entries(envMap)) {
    const val = hostEnv[sourceKey];
    if (typeof val === "string") env[targetKey] = val;
  }
  return env;
}

function formatMcpToolResult(
  name: string,
  result:
    | {
        content?: Array<{ type?: string; text?: string }>;
        isError?: boolean;
        structuredContent?: unknown;
      }
    | undefined,
): string {
  const parts: string[] = [];
  if (Array.isArray(result?.content)) {
    for (const block of result.content) {
      if (typeof block?.text === "string" && block.text.length > 0) {
        parts.push(block.text);
      }
    }
  }
  if (parts.length === 0 && result?.structuredContent !== undefined) {
    parts.push(JSON.stringify(result.structuredContent));
  }
  const text = parts.join("\n").slice(0, MAX_MCP_OUTPUT_CHARS);
  if (result?.isError) {
    throw new Error(text || `MCP tool ${name} failed`);
  }
  return text || "{}";
}

export function normalizeMcpToolName(serverName: string, toolName: string): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9_]+/g, "_");
  return `mcp_${clean(serverName)}_${clean(toolName)}`;
}

export type McpToolClassification = "read" | "write" | "unknown";

export interface McpResolvedToolPolicy {
  normalizedName: string;
  serverName: string;
  host: string;
  trustProfile: TrustProfile;
  macosBridge: boolean;
  sandbox: boolean;
  browser: boolean;
  rawToolName: string;
  classification: McpToolClassification;
  isMutating: boolean;
  tier: "allow" | "approve" | "deny";
  denyReason?: string;
}

const MCP_WRITE_TOKENS = new Set([
  "add",
  "allocate",
  "append",
  "apply",
  "approve",
  "archive",
  "assign",
  "cancel",
  "clear",
  "close",
  "comment",
  "complete",
  "create",
  "delete",
  "deny",
  "deploy",
  "discard",
  "dismiss",
  "drop",
  "edit",
  "exec",
  "execute",
  "fix",
  "kill",
  "mark",
  "merge",
  "move",
  "mute",
  "patch",
  "pause",
  "post",
  "publish",
  "purge",
  "put",
  "react",
  "recategorize",
  "reduce",
  "remediate",
  "remove",
  "reopen",
  "reply",
  "reset",
  "restart",
  "resume",
  "revert",
  "revoke",
  "run",
  "save",
  "send",
  "set",
  "snooze",
  "stage",
  "start",
  "stop",
  "submit",
  "sync",
  "trigger",
  "unmute",
  "update",
  "write",
]);

const MCP_READ_TOKENS = new Set([
  "agenda",
  "blame",
  "calendar",
  "cat",
  "channels",
  "check",
  "count",
  "describe",
  "diff",
  "dump",
  "echo",
  "events",
  "fetch",
  "find",
  "followups",
  "get",
  "health",
  "history",
  "inbox",
  "info",
  "inspect",
  "list",
  "log",
  "logs",
  "owners",
  "ping",
  "preview",
  "query",
  "read",
  "recent",
  "report",
  "search",
  "show",
  "snapshot",
  "sources",
  "status",
  "summary",
  "tail",
  "thread",
  "time",
  "unreads",
  "users",
  "view",
]);

const READ_PREFIX_FOR_RUN = new Set([
  "describe",
  "fetch",
  "get",
  "inspect",
  "list",
  "read",
  "show",
  "view",
]);

const PREPARE_TOOL_SUFFIXES = ["draft_stage"] as const;
const BOUNDED_AUTO_TOOL_SUFFIXES = [
  "slack_mark_read",
  "followup_dismiss",
  "followup_snooze",
  "slack_react_item",
] as const;

function matchesToolSuffix(rawToolName: string, suffixes: readonly string[]): boolean {
  const lower = rawToolName.toLowerCase();
  return suffixes.some((suffix) => lower === suffix || lower.endsWith(`_${suffix}`));
}

/**
 * Classifies an MCP tool name into read-only, write/mutating, or unknown.
 * Write tokens are checked before read tokens so tools like `slack_mark_read`
 * are classified as writes rather than read-only.
 */
export function classifyMcpTool(rawToolName: string): McpToolClassification {
  const tokens = rawToolName
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const hasWrite = tokens.some((token, idx) => {
    if (!MCP_WRITE_TOKENS.has(token)) return false;
    // Treat `run` as a noun (not an imperative verb) when preceded by a read verb (`get_run`, `show_run`).
    if (token === "run" && idx > 0 && READ_PREFIX_FOR_RUN.has(tokens[idx - 1] ?? "")) {
      return false;
    }
    return true;
  });
  if (hasWrite) return "write";
  if (tokens.some((token) => MCP_READ_TOKENS.has(token))) return "read";
  return "unknown";
}

/**
 * Resolves the effective PolicyGate tier for an allowlisted MCP tool given its
 * server's delegation rung (`observe` | `prepare` | `approve` | `bounded_auto`),
 * explicit `approve_tools` / `require_approval`, and explicit `auto_allow_tools`.
 * Fails closed: write or unclassified tools default to Tier-2 approval unless
 * explicitly auto-allowed (or hard-denied under Rung 0/1).
 */
export function resolveMcpToolPolicy(
  serverName: string,
  cfg: McpServerConfig,
  rawToolName: string,
  hostTrustProfile?: TrustProfile,
): McpResolvedToolPolicy {
  const normalizedName = normalizeMcpToolName(serverName, rawToolName);
  const host = cfg.host ?? serverName;
  const trustProfile: TrustProfile =
    cfg.trust_profile === "restricted" || hostTrustProfile === "restricted"
      ? "restricted"
      : "standard";
  const classification = classifyMcpTool(rawToolName);
  const browserToolAllowed = cfg.browser ? isBrowserAllowedTool(rawToolName) : false;
  const isMutating = cfg.sandbox
    ? false
    : cfg.browser
      ? !browserToolAllowed
      : classification !== "read";
  const explicitApprove =
    cfg.approve_tools.includes(rawToolName) || cfg.require_approval.includes(rawToolName);
  const explicitAutoAllow = cfg.auto_allow_tools.includes(rawToolName);
  const isPrepareTool = matchesToolSuffix(rawToolName, PREPARE_TOOL_SUFFIXES);
  const isBoundedAutoTool = matchesToolSuffix(rawToolName, BOUNDED_AUTO_TOOL_SUFFIXES);

  const base = {
    normalizedName,
    serverName,
    host,
    trustProfile,
    macosBridge: cfg.macos_bridge,
    sandbox: cfg.sandbox,
    browser: cfg.browser,
    rawToolName,
    classification,
    isMutating,
  };

  if (cfg.browser && !browserToolAllowed) {
    return {
      ...base,
      tier: "deny",
      denyReason: `Browser MCP tool ${rawToolName} is denied by policy (only navigate, snapshot, and screenshot are allowlisted).`,
    };
  }

  if (cfg.delegation === "observe") {
    if (isMutating) {
      return {
        ...base,
        tier: "deny",
        denyReason: `MCP tool ${rawToolName} on host ${host} is blocked by delegation rung "observe" (read-only).`,
      };
    }
    return {
      ...base,
      tier: explicitApprove ? "approve" : "allow",
    };
  }

  if (cfg.delegation === "prepare") {
    if (isMutating && !isPrepareTool) {
      return {
        ...base,
        tier: "deny",
        denyReason: `MCP tool ${rawToolName} on host ${host} is blocked by delegation rung "prepare" (read + draft_stage only).`,
      };
    }
    if (trustProfile === "restricted" && isMutating) {
      if (explicitApprove) {
        return {
          ...base,
          tier: "approve",
        };
      }
      return {
        ...base,
        tier: "deny",
        denyReason: `MCP mutating tool ${rawToolName} on restricted host ${host} is denied by default (list in approve_tools for Tier-2 approval).`,
      };
    }
    return {
      ...base,
      tier: explicitApprove ? "approve" : "allow",
    };
  }

  // Restricted host policy: default-deny mutating MCP tools unless explicitly listed in
  // approve_tools/require_approval; never auto-allow Tier-1 external writes.
  if (trustProfile === "restricted" && isMutating) {
    if (explicitApprove) {
      return {
        ...base,
        tier: "approve",
      };
    }
    return {
      ...base,
      tier: "deny",
      denyReason: `MCP mutating tool ${rawToolName} on restricted host ${host} is denied by default (list in approve_tools for Tier-2 approval).`,
    };
  }

  if (explicitApprove) {
    return {
      ...base,
      tier: "approve",
    };
  }

  if (cfg.delegation === "bounded_auto") {
    const allowed = !isMutating || isPrepareTool || isBoundedAutoTool || explicitAutoAllow;
    return {
      ...base,
      tier: allowed ? "allow" : "approve",
    };
  }

  if (cfg.delegation === "approve") {
    const allowed = !isMutating || isPrepareTool || explicitAutoAllow;
    return {
      ...base,
      tier: allowed ? "allow" : "approve",
    };
  }

  // Default (no explicit delegation rung): fail closed on write/unknown tools unless auto-allowed.
  const allowed = !isMutating || explicitAutoAllow;
  return {
    ...base,
    tier: allowed ? "allow" : "approve",
  };
}

/**
 * Collects resolved policy metadata for all enabled allowlisted MCP tools keyed
 * by normalized tool name (`mcp_<server>_<tool>`).
 */
export function collectMcpToolPolicies(
  servers: Record<string, McpServerConfig | McpServerConfigInput>,
  hostTrustProfiles?: ReadonlyMap<string, TrustProfile>,
): Map<string, McpResolvedToolPolicy> {
  const result = new Map<string, McpResolvedToolPolicy>();
  for (const [serverName, rawCfg] of Object.entries(servers)) {
    const parsed = McpServerConfigSchema.safeParse(rawCfg);
    if (!parsed.success) continue;
    const cfg = parsed.data;
    if (!cfg.enabled || cfg.allow_tools.length === 0) continue;
    const hostKey = (cfg.host ?? serverName).trim().toLowerCase();
    const hostTrust = hostTrustProfiles?.get(hostKey);
    for (const toolName of new Set(cfg.allow_tools)) {
      const resolved = resolveMcpToolPolicy(serverName, cfg, toolName, hostTrust);
      result.set(resolved.normalizedName, resolved);
    }
  }
  return result;
}

/**
 * Collects normalized Tier-2 approval-gated MCP tool names (`mcp_<server>_<tool>`)
 * from all enabled MCP servers (including delegation-rung and fail-closed write defaults).
 */
export function collectMcpApprovalTools(
  servers: Record<string, McpServerConfig | McpServerConfigInput>,
  hostTrustProfiles?: ReadonlyMap<string, TrustProfile>,
): string[] {
  const result: string[] = [];
  for (const policy of collectMcpToolPolicies(servers, hostTrustProfiles).values()) {
    if (policy.tier === "approve") {
      result.push(policy.normalizedName);
    }
  }
  return result;
}

const MCP_PROVENANCE_PREFIX_RE = /^\[host=[^\n]+\]\n/;

/** Removes the `[host=… server=…]` provenance line the bridge prepends to host-bound output. */
export function stripMcpProvenance(output: string): string {
  return output.replace(MCP_PROVENANCE_PREFIX_RE, "").trim();
}

function formatProvenanceOutput(
  serverName: string,
  host: string | undefined,
  output: string,
): string {
  if (!host) return output;
  return `[host=${host} server=${serverName}]\n${output}`;
}

function createSdkClient(
  probeTimeoutMs: number,
  cacheStore: ResponseCacheStore,
  cachePartition?: string,
): { client: Client; tasksExt: TasksClientExtension } {
  const tasksExt = new TasksClientExtension();
  const client = new Client(
    { name: "agent", version: "0.1.0" },
    {
      versionNegotiation: {
        mode: "auto",
        probe: { timeoutMs: probeTimeoutMs },
      },
      extensions: [tasksExt],
      responseCacheStore: cacheStore,
      ...(cachePartition ? { cachePartition } : {}),
    },
  );
  return { client, tasksExt };
}

function capturePriorDiscovery(client: Client): PriorDiscovery | undefined {
  const era = client.getProtocolEra();
  if (era === "modern") {
    const discover = client.getDiscoverResult();
    return discover ? { kind: "modern", discover } : undefined;
  }
  if (era === "legacy") {
    return { kind: "legacy" };
  }
  return undefined;
}

async function callSdkTool(
  client: Client,
  tasksExt: TasksClientExtension,
  name: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<McpRawToolResult | undefined> {
  const supportsTasks = Boolean(client.getServerCapabilities()?.extensions?.[TASKS_EXTENSION_ID]);
  if (!supportsTasks) {
    return (await client.callTool({ name, arguments: args }, { timeout: timeoutMs })) as
      | McpRawToolResult
      | undefined;
  }

  const outcome = await tasksExt.callTool({ name, arguments: args }, { timeout: timeoutMs });
  if (outcome.kind === "result") {
    return outcome.result as McpRawToolResult;
  }

  const terminal = await tasksExt.waitFor(outcome.task.taskId, {
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (terminal.status === "completed") {
    return terminal.result as McpRawToolResult | undefined;
  }
  if (terminal.status === "failed") {
    throw new Error(
      terminal.error?.message ?? terminal.statusMessage ?? `MCP task for "${name}" failed`,
    );
  }
  throw new Error(terminal.statusMessage ?? `MCP task for "${name}" was cancelled`);
}

const LENIENT_LIST_TOOLS_SCHEMA = z.looseObject({
  tools: z
    .array(
      z.looseObject({
        name: z.string(),
        description: z.string().optional(),
        inputSchema: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .optional(),
});

async function listSdkTools(
  client: Client,
  timeoutMs: number,
  cacheMode?: CacheMode,
): Promise<McpToolDescriptor[]> {
  if (client.getServerCapabilities()?.tools) {
    try {
      const listed = await client.listTools(undefined, {
        timeout: timeoutMs,
        ...(cacheMode ? { cacheMode } : {}),
      });
      return normalizeToolDescriptors(listed.tools);
    } catch (error) {
      if (client.getProtocolEra() !== "legacy") throw error;
    }
  }
  const fallback = await client.request(
    { method: "tools/list", params: {} },
    LENIENT_LIST_TOOLS_SCHEMA,
    { timeout: timeoutMs },
  );
  return normalizeToolDescriptors(fallback.tools);
}

function normalizeToolDescriptors(
  tools: readonly { name: string; description?: string; inputSchema?: unknown }[] | undefined,
): McpToolDescriptor[] {
  if (!Array.isArray(tools)) return [];
  return tools.map((tool) => ({
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    ...(tool.inputSchema && typeof tool.inputSchema === "object"
      ? { inputSchema: tool.inputSchema as Record<string, unknown> }
      : {}),
  }));
}

function wrapBoundedResponse(response: Response, maxBytes: number): Response {
  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`MCP HTTP response exceeded ${maxBytes} byte limit`);
  }
  if (!response.body) return response;
  let total = 0;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        controller.error(new Error(`MCP HTTP response exceeded ${maxBytes} byte limit`));
        return;
      }
      controller.enqueue(chunk);
    },
  });
  return new Response(response.body.pipeThrough(limiter), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function isHttp404Error(error: unknown): boolean {
  if (error instanceof SdkHttpError && error.data?.status === 404) return true;
  if (
    typeof error === "object" &&
    error !== null &&
    "data" in error &&
    typeof (error as { data?: { status?: unknown } }).data?.status === "number"
  ) {
    return (error as { data: { status: number } }).data.status === 404;
  }
  return false;
}

/**
 * Stdio MCP client backed by `@modelcontextprotocol/client` v2.
 * Negotiates MCP `2026-07-28` (`server/discover`) with automatic fallback to
 * legacy revisions (`2025-03-26`, `2024-11-05`), honors `ttlMs`/`cacheScope`
 * tool-list caching and the Tasks extension, keeps child env minimal, enforces
 * bounded timeouts, and supports lazy startup plus transparent reconnect after
 * child exit / SSH drop.
 */
export class StdioMcpClient implements McpClient {
  private client: Client | null = null;
  private tasksExt: TasksClientExtension | null = null;
  private transport: StdioClientTransport | null = null;
  private connectPromise: Promise<void> | null = null;
  private prior: PriorDiscovery | undefined;
  private readonly cacheStore: ResponseCacheStore;
  private closed = false;

  constructor(
    readonly serverName: string,
    private readonly config: McpServerConfig,
    private readonly rootDir: string,
    private readonly options: OpenMcpBridgeOptions = {},
  ) {
    this.cacheStore = options.responseCacheStore ?? new InMemoryResponseCacheStore();
  }

  get protocolVersion(): string | undefined {
    return this.client?.getNegotiatedProtocolVersion();
  }

  get protocolEra(): ProtocolEra | undefined {
    return this.client?.getProtocolEra();
  }

  async start(): Promise<McpToolDescriptor[]> {
    return this.listTools();
  }

  async listTools(options?: { cacheMode?: CacheMode }): Promise<McpToolDescriptor[]> {
    const { client } = await this.ensureConnected();
    try {
      return await listSdkTools(client, this.config.timeout_ms, options?.cacheMode);
    } catch (error) {
      throw this.formatTransportError(error);
    }
  }

  async callToolRaw(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpRawToolResult | undefined> {
    const { client, tasksExt } = await this.ensureConnected();
    try {
      return await callSdkTool(client, tasksExt, name, args, this.config.timeout_ms);
    } catch (error) {
      throw this.formatTransportError(error);
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await this.callToolRaw(name, args);
    return formatMcpToolResult(name, result as Parameters<typeof formatMcpToolResult>[1]);
  }

  async readResource(uri: string): Promise<McpReadResourceResult | null> {
    const { client } = await this.ensureConnected();
    if (!client.getServerCapabilities()?.resources) return null;
    try {
      const result = await client.readResource({ uri }, { timeout: this.config.timeout_ms });
      return result as McpReadResourceResult;
    } catch (error) {
      throw this.formatTransportError(error);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const client = this.client;
    const transport = this.transport;
    const pid = transport?.pid ?? null;
    this.client = null;
    this.tasksExt = null;
    this.transport = null;

    // StdioClientTransport.close() waits up to 2s after stdin.end() before sending SIGTERM;
    // nudge hung children after a short EOF grace so teardown stays bounded and responsive.
    const sigtermTimer =
      pid !== null
        ? setTimeout(() => {
            try {
              process.kill(pid, "SIGTERM");
            } catch {
              // Child already exited.
            }
          }, 100)
        : null;
    sigtermTimer?.unref();

    try {
      if (client) {
        await client.close().catch(() => {});
      } else if (transport) {
        await transport.close().catch(() => {});
      }
      if (this.connectPromise) {
        await this.connectPromise.catch(() => {});
      }
    } finally {
      if (sigtermTimer) clearTimeout(sigtermTimer);
    }
  }

  private formatTransportError(error: unknown): Error {
    if (error instanceof SdkError && error.code === SdkErrorCode.ConnectionClosed && !this.closed) {
      return new Error(`MCP server "${this.serverName}" exited (${error.message})`);
    }
    return error instanceof Error ? error : new Error(String(error));
  }

  private async ensureConnected(): Promise<{ client: Client; tasksExt: TasksClientExtension }> {
    if (this.closed) {
      throw new Error(`MCP server "${this.serverName}" is closed`);
    }
    if (this.client && this.tasksExt) {
      return { client: this.client, tasksExt: this.tasksExt };
    }
    if (this.connectPromise) {
      await this.connectPromise;
      if (this.closed || !this.client || !this.tasksExt) {
        throw new Error(`MCP server "${this.serverName}" is not running`);
      }
      return { client: this.client, tasksExt: this.tasksExt };
    }

    const attempt = this.spawnAndConnect();
    this.connectPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.connectPromise === attempt) {
        this.connectPromise = null;
      }
    }
    if (this.closed || !this.client || !this.tasksExt) {
      throw new Error(`MCP server "${this.serverName}" is not running`);
    }
    return { client: this.client, tasksExt: this.tasksExt };
  }

  private async spawnAndConnect(): Promise<void> {
    if (!this.config.command || this.config.command.length === 0) {
      throw new Error(`MCP server "${this.serverName}" is missing stdio command`);
    }
    const [command, ...args] = this.config.command;
    if (!command) {
      throw new Error(`MCP server "${this.serverName}" is missing stdio command`);
    }
    const cwd =
      (this.config.cwd ? resolveLocalPath(this.rootDir, this.config.cwd) : null) ?? this.rootDir;
    const stored = await this.options.authStore?.get(this.serverName);
    if (this.closed) {
      throw new Error(`MCP server "${this.serverName}" is closed`);
    }
    const storedEnv = stored?.type === "env" ? stored.env : undefined;
    const env = sanitizeEnv(
      this.config.env_passthrough,
      this.config.env_map,
      storedEnv,
      this.options.env ?? process.env,
    );

    const probeTimeoutMs = Math.min(this.config.timeout_ms, STDIO_PROBE_TIMEOUT_CAP_MS);
    const { client, tasksExt } = createSdkClient(probeTimeoutMs, this.cacheStore, this.serverName);
    const transport = new StdioClientTransport({
      command,
      args,
      cwd,
      env,
      stderr: "ignore",
    });

    try {
      await client.connect(transport, {
        timeout: this.config.timeout_ms,
        ...(this.prior ? { prior: this.prior } : {}),
      });
      if (this.closed) {
        await client.close().catch(() => {});
        throw new Error(`MCP server "${this.serverName}" closed during initialization`);
      }
      this.prior = capturePriorDiscovery(client) ?? this.prior;
      this.client = client;
      this.tasksExt = tasksExt;
      this.transport = transport;
      const prevOnClose = transport.onclose;
      transport.onclose = () => {
        if (this.client === client) {
          this.client = null;
          this.tasksExt = null;
          this.transport = null;
        }
        prevOnClose?.();
      };
    } catch (error) {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      throw error;
    }
  }
}

/**
 * Streamable HTTP MCP client backed by `@modelcontextprotocol/client` v2.
 * Negotiates MCP `2026-07-28` (stateless, `server/discover`, `Mcp-Method`/`Mcp-Name`)
 * with automatic fallback to earlier revisions (`2025-03-26`, `2024-11-05`),
 * honors `ttlMs`/`cacheScope` tool-list caching and the Tasks extension, and
 * preserves Bearer, custom headers, OAuth 2.1 + PKCE refresh on 401, and legacy
 * 404 session recovery.
 */
export class HttpMcpClient implements McpClient {
  private client: Client | null = null;
  private tasksExt: TasksClientExtension | null = null;
  private transport: StreamableHTTPClientTransport | null = null;
  private connectPromise: Promise<void> | null = null;
  private prior: PriorDiscovery | undefined;
  private readonly cacheStore: ResponseCacheStore;
  private closed = false;
  private readonly fetchImpl: FetchFn;
  private readonly env: Record<string, string | undefined>;
  private readonly nowFn: () => number;

  constructor(
    readonly serverName: string,
    private readonly config: McpServerConfig,
    private readonly options: OpenMcpBridgeOptions = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.env = options.env ?? process.env;
    this.nowFn = options.now ?? Date.now;
    this.cacheStore = options.responseCacheStore ?? new InMemoryResponseCacheStore();
  }

  get protocolVersion(): string | undefined {
    return this.client?.getNegotiatedProtocolVersion();
  }

  get protocolEra(): ProtocolEra | undefined {
    return this.client?.getProtocolEra();
  }

  async start(): Promise<McpToolDescriptor[]> {
    if (!this.config.url) {
      throw new Error(`MCP server "${this.serverName}" is missing HTTP url`);
    }
    return this.listTools();
  }

  async listTools(options?: { cacheMode?: CacheMode }): Promise<McpToolDescriptor[]> {
    return this.withSessionRecovery((client) =>
      listSdkTools(client, this.config.timeout_ms, options?.cacheMode),
    );
  }

  async callToolRaw(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpRawToolResult | undefined> {
    if (this.config.browser && name === "browser_navigate") {
      // Start every browser navigation in a fresh isolated Playwright MCP session/context.
      await this.resetSession();
    }
    return this.withSessionRecovery((client, tasksExt) =>
      callSdkTool(client, tasksExt, name, args, this.config.timeout_ms),
    );
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await this.callToolRaw(name, args);
    return formatMcpToolResult(name, result as Parameters<typeof formatMcpToolResult>[1]);
  }

  async readResource(uri: string): Promise<McpReadResourceResult | null> {
    return this.withSessionRecovery(async (client) => {
      if (!client.getServerCapabilities()?.resources) return null;
      const result = await client.readResource({ uri }, { timeout: this.config.timeout_ms });
      return result as McpReadResourceResult;
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.resetSession();
  }

  private async withSessionRecovery<T>(
    fn: (client: Client, tasksExt: TasksClientExtension) => Promise<T>,
  ): Promise<T> {
    const conn = await this.ensureConnected();
    try {
      return await fn(conn.client, conn.tasksExt);
    } catch (error) {
      if (this.transport?.sessionId && isHttp404Error(error) && !this.closed) {
        // Server already reported the session expired (404); skip redundant DELETE.
        await this.resetSession(false);
        const reconnected = await this.ensureConnected();
        return await fn(reconnected.client, reconnected.tasksExt);
      }
      throw error;
    }
  }

  private async ensureConnected(): Promise<{ client: Client; tasksExt: TasksClientExtension }> {
    if (this.closed) {
      throw new Error(`MCP server "${this.serverName}" is closed`);
    }
    if (!this.config.url) {
      throw new Error(`MCP server "${this.serverName}" is missing HTTP url`);
    }
    if (this.client && this.tasksExt) {
      return { client: this.client, tasksExt: this.tasksExt };
    }
    if (this.connectPromise) {
      await this.connectPromise;
      if (this.closed || !this.client || !this.tasksExt) {
        throw new Error(`MCP server "${this.serverName}" is not running`);
      }
      return { client: this.client, tasksExt: this.tasksExt };
    }

    const attempt = this.connectTransport();
    this.connectPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.connectPromise === attempt) {
        this.connectPromise = null;
      }
    }
    if (this.closed || !this.client || !this.tasksExt) {
      throw new Error(`MCP server "${this.serverName}" is not running`);
    }
    return { client: this.client, tasksExt: this.tasksExt };
  }

  private async connectTransport(): Promise<void> {
    if (!this.config.url) {
      throw new Error(`MCP server "${this.serverName}" is missing HTTP url`);
    }
    const { client, tasksExt } = createSdkClient(
      this.config.timeout_ms,
      this.cacheStore,
      this.serverName,
    );
    const transport = new StreamableHTTPClientTransport(new URL(this.config.url), {
      fetch: (input, init) => this.fetchWithAuth(input, init),
    });

    try {
      await client.connect(transport, {
        timeout: this.config.timeout_ms,
        ...(this.prior ? { prior: this.prior } : {}),
      });
      if (this.closed) {
        if (transport.sessionId) {
          await transport.terminateSession().catch(() => {});
        }
        await client.close().catch(() => {});
        throw new Error(`MCP server "${this.serverName}" closed during initialization`);
      }
      this.prior = capturePriorDiscovery(client) ?? this.prior;
      this.client = client;
      this.tasksExt = tasksExt;
      this.transport = transport;
    } catch (error) {
      await client.close().catch(() => {});
      await transport.close().catch(() => {});
      throw error;
    }
  }

  private async resetSession(terminate = true): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.tasksExt = null;
    this.transport = null;
    this.connectPromise = null;
    if (terminate && transport?.sessionId) {
      await transport.terminateSession().catch(() => {});
    }
    if (client) {
      await client.close().catch(() => {});
    } else if (transport) {
      await transport.close().catch(() => {});
    }
  }

  private async fetchWithAuth(input: string | URL, init?: RequestInit): Promise<Response> {
    const method = init?.method?.toUpperCase() ?? "GET";
    // This bridge does not consume unsolicited server-initiated GET SSE streams;
    // return 405 per Streamable HTTP so servers without GET SSE aren't probed.
    if (method === "GET") {
      return new Response(null, { status: 405 });
    }

    const urlStr = typeof input === "string" ? input : input.toString();
    const isDelete = method === "DELETE";

    for (let attempt = 0; attempt < 2; attempt++) {
      const forceRefresh = attempt > 0;
      const authHeaders = await this.resolveAuthHeaders(forceRefresh);
      const headers = new Headers(init?.headers);
      for (const [key, value] of Object.entries(authHeaders)) {
        if (FORBIDDEN_CUSTOM_HEADERS.has(key.toLowerCase())) continue;
        headers.set(key, value);
      }

      const timeoutMs = isDelete ? Math.min(this.config.timeout_ms, 2_000) : this.config.timeout_ms;
      const timeoutSignal = AbortSignal.timeout(timeoutMs);
      const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;

      const res = await this.fetchImpl(urlStr, {
        ...init,
        headers,
        signal,
      });

      if (res.status === 401 && attempt === 0 && this.config.auth.type === "oauth") {
        await res.body?.cancel().catch(() => {});
        continue;
      }

      const bounded = wrapBoundedResponse(res, MAX_HTTP_RESPONSE_BYTES);
      return await this.normalizeLegacyInitializeResponse(init?.body, bounded);
    }

    throw new Error(
      `MCP "${this.serverName}" authentication failed after token refresh; run \`task mcp:login -- ${this.serverName}\``,
    );
  }

  private async normalizeLegacyInitializeResponse(
    requestBody: RequestInit["body"],
    response: Response,
  ): Promise<Response> {
    if (
      !response.ok ||
      typeof requestBody !== "string" ||
      !requestBody.includes('"method":"initialize"') ||
      !(response.headers.get("content-type") ?? "").toLowerCase().includes("application/json")
    ) {
      return response;
    }
    const text = await response.text();
    try {
      const parsed = JSON.parse(text) as { result?: Record<string, unknown> };
      if (parsed.result && typeof parsed.result === "object" && !parsed.result.serverInfo) {
        parsed.result.serverInfo = { name: this.serverName, version: "0.0.0" };
        return new Response(JSON.stringify(parsed), {
          status: response.status,
          statusText: response.statusText,
          headers: response.headers,
        });
      }
    } catch {
      // Leave unparseable payloads untouched for the SDK transport to reject.
    }
    return new Response(text, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  private async resolveAuthHeaders(forceRefresh: boolean): Promise<Record<string, string>> {
    const auth = this.config.auth;
    if (auth.type === "none") return {};

    if (auth.type === "bearer") {
      const fromEnv = auth.token_env ? this.env[auth.token_env]?.trim() : undefined;
      if (fromEnv) {
        return { Authorization: `Bearer ${fromEnv}` };
      }
      const stored = await this.options.authStore?.get(this.serverName);
      if (stored?.type === "bearer" && stored.token) {
        return { Authorization: `Bearer ${stored.token}` };
      }
      const hint = auth.token_env
        ? `set ${auth.token_env} in .env.local or run \`task mcp:login -- ${this.serverName}\``
        : `run \`task mcp:login -- ${this.serverName}\``;
      throw new Error(`MCP server "${this.serverName}" missing bearer token (${hint})`);
    }

    if (auth.type === "headers") {
      const merged: Record<string, string> = {};
      const stored = await this.options.authStore?.get(this.serverName);
      if (stored?.type === "headers") {
        for (const [headerName, value] of Object.entries(stored.headers)) {
          if (FORBIDDEN_CUSTOM_HEADERS.has(headerName.toLowerCase())) continue;
          merged[headerName] = value;
        }
      }
      const missing: string[] = [];
      for (const [headerName, envVar] of Object.entries(auth.header_envs)) {
        if (FORBIDDEN_CUSTOM_HEADERS.has(headerName.toLowerCase())) continue;
        const val = this.env[envVar]?.trim();
        if (val) {
          merged[headerName] = val;
        } else if (!(headerName in merged)) {
          missing.push(`${headerName} (${envVar})`);
        }
      }
      if (missing.length > 0) {
        throw new Error(
          `MCP server "${this.serverName}" missing required auth header(s): ${missing.join(", ")}`,
        );
      }
      if (Object.keys(merged).length === 0) {
        throw new Error(
          `MCP server "${this.serverName}" has no configured headers; set header_envs or run \`task mcp:login -- ${this.serverName}\``,
        );
      }
      return merged;
    }

    // OAuth 2.1
    if (!this.options.authStore) {
      throw new Error(`MCP server "${this.serverName}" requires an auth store for OAuth`);
    }
    let stored = await this.options.authStore.get(this.serverName);
    if (stored?.type !== "oauth") {
      throw new Error(
        `MCP server "${this.serverName}" is not authenticated; run \`task mcp:login -- ${this.serverName}\``,
      );
    }
    if (forceRefresh || isOAuthCredentialExpiring(stored, this.nowFn())) {
      stored = await refreshOAuthCredential(this.serverName, this.options.authStore, {
        allowInsecureLocal: this.config.allow_insecure_local,
        fetchImpl: this.fetchImpl,
        now: this.nowFn,
        force: forceRefresh,
      });
    }
    return { Authorization: `Bearer ${stored.accessToken}` };
  }
}

export interface McpBridgeHandle {
  // biome-ignore lint/suspicious/noExplicitAny: dynamic JSON schemas discovered from MCP servers
  tools: Array<ReturnType<typeof defineTool<any, any>>>;
  // biome-ignore lint/suspicious/noExplicitAny: dynamic JSON schemas discovered from MCP servers
  toolsByServer: ReadonlyMap<string, Array<ReturnType<typeof defineTool<any, any>>>>;
  approvalTools: string[];
  hasTool(serverName: string, rawToolName: string): boolean;
  callTool(
    serverName: string,
    rawToolName: string,
    args?: Record<string, unknown>,
    callOptions?: { readonly sessionId?: string },
  ): Promise<string>;
  close(): Promise<void>;
}

/**
 * Connects all enabled MCP servers (stdio or Streamable HTTP), filters strictly by `allow_tools`,
 * and exposes bounded Pi Durable tools (`mcp_<server>_<tool>`).
 */
let cachedMacosBridgeDescriptors: ReadonlyMap<string, McpToolDescriptor> | null = null;

function getMacosBridgeDescriptors(): ReadonlyMap<string, McpToolDescriptor> {
  if (cachedMacosBridgeDescriptors) return cachedMacosBridgeDescriptors;
  const descriptors = new Map<string, McpToolDescriptor>();
  const registerDescriptors = (
    tools: readonly { name: string; description: string; parameters: unknown }[],
  ) => {
    for (const tool of tools) {
      if (descriptors.has(tool.name)) continue;
      descriptors.set(tool.name, {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters as Record<string, unknown>,
      });
    }
  };

  registerDescriptors(
    createMacosTools({
      config: {
        app_name: "Personal Agent",
        calendar: true,
        reminders: true,
        contacts: true,
        notes: true,
        mail: true,
        imessage_read: true,
        imessage_send: true,
      },
      platform: "darwin",
    }),
  );
  registerDescriptors(
    createCalendarAgendaTool({
      macosCalendarEnabled: true,
      localWatchPath: null,
      pullSources: [],
    }),
  );
  registerDescriptors(createWatchTools(undefined as never));
  registerDescriptors(createHerdrTools(undefined as never, undefined as never));
  registerDescriptors(createTellTools(undefined as never));
  registerDescriptors(createGitInspectTools(["/"]));
  registerDescriptors(createBacklogInspectTools(["/"]));
  registerDescriptors(
    createSystemTools({
      config: {
        enabled: true,
        outdated_packages: false,
        allow_actions: true,
        allowed_launchd_labels: [],
        disk_paths: [],
      },
      rootDir: "/",
      platform: "darwin",
    }).tools,
  );

  cachedMacosBridgeDescriptors = descriptors;
  return descriptors;
}

export async function openMcpBridge(
  servers: Record<string, McpServerConfig | McpServerConfigInput>,
  rootDir: string,
  onWarn?: (message: string) => void,
  options: OpenMcpBridgeOptions = {},
): Promise<McpBridgeHandle> {
  const clients: McpClient[] = [];
  const serverClients = new Map<
    string,
    {
      client: McpClient;
      cfg: McpServerConfig;
      hostTrust?: TrustProfile;
      allowedTools: Set<string>;
    }
  >();
  // biome-ignore lint/suspicious/noExplicitAny: dynamic JSON schemas discovered from MCP servers
  const tools: Array<ReturnType<typeof defineTool<any, any>>> = [];
  // biome-ignore lint/suspicious/noExplicitAny: dynamic JSON schemas discovered from MCP servers
  const toolsByServer = new Map<string, Array<ReturnType<typeof defineTool<any, any>>>>();
  const approvalTools: string[] = [];

  const invokeWithDataPlane = async (
    client: McpClient,
    resolved: McpResolvedToolPolicy,
    rawToolName: string,
    args: Record<string, unknown>,
    sessionId: string,
  ) => {
    const artifacts = options.artifacts;
    if (!artifacts) {
      return {
        text: await client.callTool(rawToolName, args),
        handles: [],
      };
    }
    const { label: toolLabel } = resolveToolLabel(resolved.normalizedName, args, {
      mcpMeta: resolved,
      labelOverrides: options.labelOverrides,
    });
    const baseLabel = {
      integrity: toolLabel.integrity,
      confidentiality: toolLabel.confidentiality,
    };
    const resolver = createScopedArtifactResolver(artifacts, args, {
      sessionId,
      baseLabel,
    });
    const expandedArgs = await expandArtifactHandlesForMcpArgs(args, resolver);
    const rawResult = await client.callToolRaw(rawToolName, expandedArgs);
    const readResource = client.readResource?.bind(client);
    return ingestMcpToolResult(rawToolName, rawResult, {
      artifacts,
      sessionId,
      baseLabel,
      inputLabel: resolver.getJoinedLabel(),
      readResource,
      onArtifactCreated: options.onArtifactCreated,
      maxTextChars: MAX_MCP_OUTPUT_CHARS,
      persistTextAsArtifact: resolved.browser,
    });
  };

  for (const [serverName, rawCfg] of Object.entries(servers)) {
    let cfg: McpServerConfig;
    try {
      cfg = McpServerConfigSchema.parse(rawCfg);
    } catch (error) {
      onWarn?.(
        `MCP server "${serverName}" skipped: invalid config (${error instanceof Error ? error.message : String(error)})`,
      );
      continue;
    }

    if (!cfg.enabled) continue;
    if (cfg.allow_tools.length === 0) {
      onWarn?.(`MCP server "${serverName}" skipped: allow_tools is empty (fail-closed)`);
      continue;
    }

    const client: McpClient =
      cfg.transport === "http"
        ? new HttpMcpClient(serverName, cfg, options)
        : new StdioMcpClient(serverName, cfg, rootDir, options);

    const labelPrefix = cfg.host ? `[MCP ${serverName} @ ${cfg.host}]` : `[MCP ${serverName}]`;

    const hostKey = (cfg.host ?? serverName).trim().toLowerCase();
    const hostTrust = options.hostTrustProfiles?.get(hostKey);

    // biome-ignore lint/suspicious/noExplicitAny: dynamic JSON schemas discovered from MCP servers
    const serverTools: Array<ReturnType<typeof defineTool<any, any>>> = [];
    const registerTool = (desc: McpToolDescriptor) => {
      const resolved = resolveMcpToolPolicy(serverName, cfg, desc.name, hostTrust);
      const toolName = resolved.normalizedName;
      if (resolved.tier === "approve") approvalTools.push(toolName);

      const rawSchema =
        desc.inputSchema && typeof desc.inputSchema === "object"
          ? desc.inputSchema
          : { type: "object", properties: {}, additionalProperties: true };

      const registered = defineTool({
        name: toolName,
        description: `${labelPrefix} ${desc.description ?? desc.name}`,
        parameters: Type.Unsafe<Record<string, unknown>>(rawSchema),
        replay: resolved.tier === "allow" && !resolved.isMutating ? "safe" : "unsafe",
        // Keep execute.length === 1 (optional runtime via rest) so MCP tools remain eligible
        // for propose_plan batch plans and direct-host approval execution.
        async execute(args, ...rest: unknown[]) {
          const api = rest[0] as
            | { readonly conversationId?: ConversationId; readonly sessionId?: unknown }
            | undefined;
          const rawSessionId = api?.sessionId;
          const explicitSessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
          const sessionId =
            explicitSessionId ||
            options.resolveSessionId?.(api?.conversationId) ||
            DEFAULT_SESSION_ID;
          const res = await invokeWithDataPlane(client, resolved, desc.name, args ?? {}, sessionId);
          try {
            options.onToolResult?.({
              serverName,
              rawToolName: desc.name,
              restricted: hostTrust === "restricted",
              args: args ?? {},
              text: res.text,
            });
          } catch {
            // Observers never change a completed tool call's result.
          }
          return {
            content: [
              { type: "text", text: formatProvenanceOutput(serverName, cfg.host, res.text) },
            ],
            ...(res.handles.length > 0
              ? { details: { artifactHandles: res.handles.map(toArtifactHandleDetails) } }
              : {}),
          };
        },
      });
      tools.push(registered);
      serverTools.push(registered);
    };

    if (cfg.lazy) {
      clients.push(client);
      const allowedTools = new Set(
        cfg.browser ? cfg.allow_tools.filter((t) => isBrowserAllowedTool(t)) : cfg.allow_tools,
      );
      serverClients.set(serverName, { client, cfg, hostTrust, allowedTools });
      const macosDescriptors = cfg.macos_bridge ? getMacosBridgeDescriptors() : null;
      for (const allowedName of allowedTools) {
        registerTool(macosDescriptors?.get(allowedName) ?? { name: allowedName });
      }
      toolsByServer.set(serverName, serverTools);
      continue;
    }

    try {
      const discovered = await client.start();
      clients.push(client);
      const allowSet = new Set(
        cfg.browser ? cfg.allow_tools.filter((t) => isBrowserAllowedTool(t)) : cfg.allow_tools,
      );
      const registeredTools = new Set<string>();

      for (const desc of discovered) {
        if (!allowSet.has(desc.name)) continue;
        registeredTools.add(desc.name);
        registerTool(desc);
      }
      serverClients.set(serverName, { client, cfg, hostTrust, allowedTools: registeredTools });
      toolsByServer.set(serverName, serverTools);
    } catch (error) {
      await client.close();
      onWarn?.(
        `MCP server "${serverName}" unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    tools,
    toolsByServer,
    approvalTools,
    hasTool(serverName: string, rawToolName: string): boolean {
      return serverClients.get(serverName)?.allowedTools.has(rawToolName) ?? false;
    },
    async callTool(
      serverName: string,
      rawToolName: string,
      args: Record<string, unknown> = {},
      callOptions: { readonly sessionId?: string } = {},
    ): Promise<string> {
      const entry = serverClients.get(serverName);
      if (!entry?.allowedTools.has(rawToolName)) {
        throw new Error(`MCP tool "${rawToolName}" is not available on server "${serverName}"`);
      }
      const resolved = resolveMcpToolPolicy(serverName, entry.cfg, rawToolName, entry.hostTrust);
      const res = await invokeWithDataPlane(
        entry.client,
        resolved,
        rawToolName,
        args,
        callOptions.sessionId ?? DEFAULT_SESSION_ID,
      );
      return res.text;
    },
    async close() {
      await Promise.all(clients.map((c) => c.close()));
    },
  };
}
