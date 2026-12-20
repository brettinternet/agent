import { Type } from "@earendil-works/pi-ai";
import { type ConversationId, defineTool } from "@earendil-works/pi-durable";
import { createScopedArtifactResolver, toArtifactHandleDetails } from "../artifacts/handles.ts";
import {
  expandArtifactHandlesForMcpArgs,
  ingestMcpToolResult,
  type McpRawToolResult,
  type McpReadResourceResult,
} from "../artifacts/mcp.ts";
import type { ArtifactRecord, ArtifactStore } from "../artifacts/store.ts";
import { isBrowserAllowedTool } from "../browser/policy.ts";
import { resolveLocalPath, type TrustProfile } from "../config-primitives.ts";
import { DEFAULT_SESSION_ID } from "../events/types.ts";
import { resolveToolLabel } from "../policy/labels.ts";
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
const MCP_HTTP_PROTOCOL_VERSION = "2025-03-26";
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
]);

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpClient {
  readonly serverName: string;
  start(): Promise<McpToolDescriptor[]>;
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
  /** Optional ArtifactStore enabling the artifact-as-handle data plane for MCP content. */
  artifacts?: ArtifactStore;
  /** Optional resolver mapping Pi Durable conversation IDs to session IDs for artifact scoping. */
  resolveSessionId?: (conversationId?: ConversationId) => string;
  /** Optional callback invoked when an MCP tool result persists a new artifact. */
  onArtifactCreated?: (record: ArtifactRecord, sessionId: string) => void;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface JsonRpcResponseMessage {
  jsonrpc?: string;
  id?: unknown;
  result?: unknown;
  error?: { message?: string; code?: number };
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

function formatProvenanceOutput(
  serverName: string,
  host: string | undefined,
  output: string,
): string {
  if (!host) return output;
  return `[host=${host} server=${serverName}]\n${output}`;
}

/**
 * Minimal, strict JSON-RPC 2.0 stdio MCP client (newline-delimited framing).
 * Keeps child environment minimal, enforces per-call timeouts, and supports
 * lazy startup plus transparent reconnect after child exit / SSH drop.
 */
export class StdioMcpClient implements McpClient {
  private proc: Bun.Subprocess<"pipe", "pipe", "ignore"> | null = null;
  private connectPromise: Promise<void> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private supportsResources = false;
  private closed = false;

  constructor(
    readonly serverName: string,
    private readonly config: McpServerConfig,
    private readonly rootDir: string,
    private readonly options: OpenMcpBridgeOptions = {},
  ) {}

  async start(): Promise<McpToolDescriptor[]> {
    await this.ensureConnected();
    const listed = (await this.request("tools/list", {})) as {
      tools?: McpToolDescriptor[];
    };
    return Array.isArray(listed?.tools) ? listed.tools : [];
  }

  async callToolRaw(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpRawToolResult | undefined> {
    await this.ensureConnected();
    return (await this.request("tools/call", {
      name,
      arguments: args,
    })) as McpRawToolResult | undefined;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await this.callToolRaw(name, args);
    return formatMcpToolResult(name, result as Parameters<typeof formatMcpToolResult>[1]);
  }

  async readResource(uri: string): Promise<McpReadResourceResult | null> {
    if (!this.supportsResources) return null;
    await this.ensureConnected();
    const result = (await this.request("resources/read", { uri })) as
      | McpReadResourceResult
      | undefined;
    return result ?? null;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error(`MCP server "${this.serverName}" closed`));
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      await this.teardownProc(proc);
    }
    if (this.connectPromise) {
      await this.connectPromise.catch(() => {});
    }
  }

  private async ensureConnected(): Promise<void> {
    if (this.closed) {
      throw new Error(`MCP server "${this.serverName}" is closed`);
    }
    if (this.proc) return;
    if (this.connectPromise) {
      await this.connectPromise;
      if (this.closed || !this.proc) {
        throw new Error(`MCP server "${this.serverName}" is not running`);
      }
      return;
    }

    const attempt = this.spawnAndInitialize();
    this.connectPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.connectPromise === attempt) {
        this.connectPromise = null;
      }
    }
  }

  private async spawnAndInitialize(): Promise<void> {
    if (!this.config.command || this.config.command.length === 0) {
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
    const proc = Bun.spawn(this.config.command, {
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
    });

    if (this.closed) {
      await this.teardownProc(proc);
      throw new Error(`MCP server "${this.serverName}" is closed`);
    }

    this.proc = proc;
    this.consumeStdout(proc, proc.stdout);
    void proc.exited.then((code) => {
      if (this.proc === proc) {
        this.proc = null;
        this.failAll(new Error(`MCP server "${this.serverName}" exited (code ${code})`));
      }
    });

    try {
      const initResult = (await this.requestOn(proc, "initialize", {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "agent", version: "0.1.0" },
      })) as { capabilities?: { resources?: unknown } } | undefined;
      this.supportsResources = Boolean(initResult?.capabilities?.resources);
      if (this.closed || this.proc !== proc) {
        throw new Error(`MCP server "${this.serverName}" closed during initialization`);
      }
      this.notifyOn(proc, "notifications/initialized", {});
    } catch (error) {
      if (this.proc === proc) {
        this.proc = null;
        this.failAll(error instanceof Error ? error : new Error(String(error)));
      }
      await this.teardownProc(proc);
      throw error;
    }
  }

  private async teardownProc(proc: Bun.Subprocess<"pipe", "pipe", "ignore">): Promise<void> {
    try {
      proc.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    try {
      proc.kill();
    } catch {
      // Ignore already-exited child.
    }
    const exited = await Promise.race([
      proc.exited.then(() => true),
      Bun.sleep(500).then(() => false),
    ]);
    if (!exited) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Ignore already-exited child.
      }
      await Promise.race([proc.exited, Bun.sleep(500)]);
    }
  }

  private notifyOn(
    proc: Bun.Subprocess<"pipe", "pipe", "ignore">,
    method: string,
    params: Record<string, unknown>,
  ): void {
    if (this.proc !== proc || this.closed) return;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
    proc.stdin.write(payload);
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    const proc = this.proc;
    if (!proc || this.closed) {
      return Promise.reject(new Error(`MCP server "${this.serverName}" is not running`));
    }
    return this.requestOn(proc, method, params);
  }

  private requestOn(
    proc: Bun.Subprocess<"pipe", "pipe", "ignore">,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (this.proc !== proc || this.closed) {
      return Promise.reject(new Error(`MCP server "${this.serverName}" is not running`));
    }
    const id = this.nextId++;
    const timeoutMs = this.config.timeout_ms;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP "${this.serverName}" ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
        proc.stdin.write(line);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private consumeStdout(
    proc: Bun.Subprocess<"pipe", "pipe", "ignore">,
    stream: ReadableStream<Uint8Array>,
  ): void {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const pump = async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (this.proc !== proc) break;
          buffer += decoder.decode(value, { stream: true });
          for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            this.handleMessage(proc, line);
          }
        }
      } catch {
        // Stream terminated during shutdown or remote disconnect.
      } finally {
        reader.releaseLock();
      }
    };
    void pump();
  }

  private handleMessage(proc: Bun.Subprocess<"pipe", "pipe", "ignore">, line: string): void {
    if (this.proc !== proc) return;
    let parsed: JsonRpcResponseMessage;
    try {
      parsed = JSON.parse(line) as JsonRpcResponseMessage;
    } catch {
      return;
    }
    if (typeof parsed.id !== "number") return;
    const waiter = this.pending.get(parsed.id);
    if (!waiter) return;
    this.pending.delete(parsed.id);
    clearTimeout(waiter.timer);
    if (parsed.error) {
      waiter.reject(
        new Error(
          `MCP error (${parsed.error.code ?? "unknown"}): ${parsed.error.message ?? "failed"}`,
        ),
      );
    } else {
      waiter.resolve(parsed.result);
    }
  }

  private failAll(error: Error): void {
    for (const [id, waiter] of this.pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
      this.pending.delete(id);
    }
  }
}

async function readBoundedResponseText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`MCP HTTP response exceeded ${maxBytes} byte limit`);
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new Error(`MCP HTTP response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function extractRpcMessageFromSse(sseText: string, expectedId: number): JsonRpcResponseMessage {
  const normalized = sseText.replace(/\r\n/g, "\n");
  const events = normalized.split("\n\n");
  let fallback: JsonRpcResponseMessage | null = null;

  for (const event of events) {
    const dataLines: string[] = [];
    for (const line of event.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const payload = dataLines.join("\n").trim();
    if (!payload || payload === "[DONE]") continue;
    try {
      const parsed = JSON.parse(payload) as JsonRpcResponseMessage | JsonRpcResponseMessage[];
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (item.id === expectedId) return item;
        if (item.result !== undefined || item.error !== undefined) {
          fallback = item;
        }
      }
    } catch {
      // Ignore non-JSON SSE comments or heartbeats
    }
  }

  if (fallback) return fallback;
  throw new Error("MCP SSE stream did not contain a JSON-RPC response");
}

function parseRpcHttpBody(
  contentType: string,
  bodyText: string,
  expectedId: number,
): JsonRpcResponseMessage {
  if (contentType.toLowerCase().includes("text/event-stream")) {
    return extractRpcMessageFromSse(bodyText, expectedId);
  }
  if (!bodyText.trim()) {
    throw new Error("MCP HTTP server returned an empty JSON-RPC body");
  }
  const parsed = JSON.parse(bodyText) as JsonRpcResponseMessage | JsonRpcResponseMessage[];
  if (Array.isArray(parsed)) {
    const match = parsed.find((m) => m.id === expectedId) ?? parsed[0];
    if (!match) throw new Error("MCP HTTP server returned an empty JSON-RPC batch");
    return match;
  }
  return parsed;
}

/**
 * Streamable HTTP MCP client supporting Bearer, custom headers, and OAuth 2.1 + PKCE
 * (with automatic token refresh on expiry/401 and session re-initialization on 404).
 */
export class HttpMcpClient implements McpClient {
  private nextId = 1;
  private sessionId: string | null = null;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private supportsResources = false;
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
  }

  async start(): Promise<McpToolDescriptor[]> {
    if (!this.config.url) {
      throw new Error(`MCP server "${this.serverName}" is missing HTTP url`);
    }
    await this.ensureInitialized();
    const listed = (await this.request("tools/list", {})) as {
      tools?: McpToolDescriptor[];
    };
    return Array.isArray(listed?.tools) ? listed.tools : [];
  }

  async callToolRaw(
    name: string,
    args: Record<string, unknown>,
  ): Promise<McpRawToolResult | undefined> {
    if (this.config.browser && name === "browser_navigate") {
      // Start every browser navigation in a fresh isolated Playwright MCP session/context.
      await this.resetSession();
    }
    await this.ensureInitialized();
    return (await this.request("tools/call", {
      name,
      arguments: args,
    })) as McpRawToolResult | undefined;
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await this.callToolRaw(name, args);
    return formatMcpToolResult(name, result as Parameters<typeof formatMcpToolResult>[1]);
  }

  async readResource(uri: string): Promise<McpReadResourceResult | null> {
    if (!this.supportsResources) return null;
    await this.ensureInitialized();
    const result = (await this.request("resources/read", { uri })) as
      | McpReadResourceResult
      | undefined;
    return result ?? null;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.closed) {
      throw new Error(`MCP server "${this.serverName}" is closed`);
    }
    if (this.initialized) return;
    if (this.initPromise) {
      await this.initPromise;
      return;
    }
    const attempt = this.initializeSession().then(() => {
      this.initialized = true;
    });
    this.initPromise = attempt;
    try {
      await attempt;
    } finally {
      if (this.initPromise === attempt) {
        this.initPromise = null;
      }
    }
  }

  private async resetSession(): Promise<void> {
    const session = this.sessionId;
    this.sessionId = null;
    this.initialized = false;
    this.initPromise = null;
    if (!session || !this.config.url) return;
    try {
      const authHeaders = await this.resolveAuthHeaders(false);
      await this.fetchImpl(this.config.url, {
        method: "DELETE",
        headers: {
          ...authHeaders,
          "Mcp-Session-Id": session,
          "MCP-Protocol-Version": MCP_HTTP_PROTOCOL_VERSION,
        },
        signal: AbortSignal.timeout(2_000),
      });
    } catch {
      // Best-effort session teardown
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.resetSession();
  }

  private async initializeSession(): Promise<void> {
    this.sessionId = null;
    const initResult = (await this.sendRpc("initialize", {
      protocolVersion: MCP_HTTP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "agent", version: "0.1.0" },
    })) as { capabilities?: { resources?: unknown } } | undefined;
    this.supportsResources = Boolean(initResult?.capabilities?.resources);
    await this.sendNotification("notifications/initialized", {});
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

  private async request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (this.closed) {
      throw new Error(`MCP server "${this.serverName}" is closed`);
    }
    try {
      return await this.sendRpc(method, params);
    } catch (error) {
      if (error instanceof StaleSessionError) {
        await this.initializeSession();
        return await this.sendRpc(method, params);
      }
      throw error;
    }
  }

  private async sendNotification(method: string, params: Record<string, unknown>): Promise<void> {
    if (!this.config.url || this.closed) return;
    await this.postWithAuthRetry({ jsonrpc: "2.0", method, params }, null);
  }

  private async sendRpc(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.config.url || this.closed) {
      throw new Error(`MCP server "${this.serverName}" is not running`);
    }
    const id = this.nextId++;
    const message = await this.postWithAuthRetry({ jsonrpc: "2.0", id, method, params }, id);
    if (!message) {
      throw new Error(`MCP "${this.serverName}" ${method} returned no response`);
    }
    if (message.error) {
      throw new Error(
        `MCP error (${message.error.code ?? "unknown"}): ${message.error.message ?? "failed"}`,
      );
    }
    return message.result;
  }

  private async postWithAuthRetry(
    payload: Record<string, unknown>,
    expectedId: number | null,
  ): Promise<JsonRpcResponseMessage | null> {
    const url = this.config.url;
    if (!url) throw new Error(`MCP server "${this.serverName}" missing url`);

    for (let attempt = 0; attempt < 2; attempt++) {
      const forceRefresh = attempt > 0;
      const authHeaders = await this.resolveAuthHeaders(forceRefresh);
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": MCP_HTTP_PROTOCOL_VERSION,
        ...authHeaders,
      };
      if (this.sessionId) {
        headers["Mcp-Session-Id"] = this.sessionId;
      }

      const res = await this.fetchImpl(url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.config.timeout_ms),
      });

      const returnedSession = res.headers.get("mcp-session-id");
      if (returnedSession) {
        this.sessionId = returnedSession;
      }

      if (res.status === 401 && attempt === 0 && this.config.auth.type === "oauth") {
        await res.body?.cancel().catch(() => {});
        continue;
      }

      if (res.status === 404 && this.sessionId && expectedId !== null) {
        await res.body?.cancel().catch(() => {});
        throw new StaleSessionError();
      }

      if (res.status === 202 || res.status === 204) {
        await res.body?.cancel().catch(() => {});
        return null;
      }

      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        const hint =
          res.status === 401 || res.status === 403
            ? ` (authentication rejected; check credentials or run \`task mcp:login -- ${this.serverName}\`)`
            : "";
        throw new Error(`MCP "${this.serverName}" HTTP ${res.status}${hint}`);
      }

      if (expectedId === null) {
        await res.body?.cancel().catch(() => {});
        return null;
      }

      const contentType = res.headers.get("content-type") ?? "application/json";
      const bodyText = await readBoundedResponseText(res, MAX_HTTP_RESPONSE_BYTES);
      return parseRpcHttpBody(contentType, bodyText, expectedId);
    }

    throw new Error(
      `MCP "${this.serverName}" authentication failed after token refresh; run \`task mcp:login -- ${this.serverName}\``,
    );
  }
}

class StaleSessionError extends Error {
  constructor() {
    super("MCP HTTP session expired");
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
        async execute(args, api) {
          const rawSessionId = (api as unknown as { sessionId?: unknown } | undefined)?.sessionId;
          const explicitSessionId = typeof rawSessionId === "string" ? rawSessionId.trim() : "";
          const sessionId =
            explicitSessionId ||
            options.resolveSessionId?.(api?.conversationId) ||
            DEFAULT_SESSION_ID;
          const res = await invokeWithDataPlane(client, resolved, desc.name, args ?? {}, sessionId);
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
      for (const allowedName of allowedTools) {
        registerTool({ name: allowedName });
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
