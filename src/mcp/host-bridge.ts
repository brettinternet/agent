import { Database } from "bun:sqlite";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { defineTool } from "@earendil-works/pi-durable";
import { createTellTools, TellNotifier } from "../channels/tell.ts";
import {
  type AgentConfig,
  collectHostTrustProfiles,
  collectRestrictedHosts,
  loadConfig,
  resolveLocalPath,
} from "../config.ts";
import { HerdrClient } from "../herdr/client.ts";
import { createHerdrTools } from "../herdr/tools.ts";
import { HerdrWatcher } from "../herdr/watcher.ts";
import { bunCommandRunner, type CommandRunner } from "../macos/runner.ts";
import { createMacosTools } from "../macos/tools.ts";
import { createCalendarAgendaTool } from "../watch/calendar.ts";
import { WatchStore } from "../watch/store.ts";
import { createWatchTools } from "../watch/tools.ts";

export const HOST_BRIDGE_TOOL_GROUPS = ["macos", "herdr", "watch", "tell"] as const;
export type HostBridgeToolGroup = (typeof HOST_BRIDGE_TOOL_GROUPS)[number];

const HOST_BRIDGE_GROUP_SET = new Set<string>(HOST_BRIDGE_TOOL_GROUPS);
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26"]);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const MAX_RPC_LINE_BYTES = 1024 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 64 * 1024;

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous pi-durable tool registrations
type AnyHostTool = ReturnType<typeof defineTool<any, any>>;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface HostBridgeOptions {
  /** Explicitly allowlisted tool groups. Empty array fails closed (exposes 0 tools). */
  groups: readonly HostBridgeToolGroup[];
  /** Optional per-tool allowlist intersection within the enabled groups. */
  allowTools?: readonly string[] | null;
  /** Preloaded AgentConfig; when omitted, loads agent.yaml + agent.local.yaml from rootDir. */
  config?: AgentConfig;
  /** Workspace/config root directory (defaults to process.cwd()). */
  rootDir?: string;
  /** Environment variables used when loading config (defaults to process.env). */
  env?: Record<string, string | undefined>;
  /** Target platform override for macOS tool gating (defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Argv-only command runner override (defaults to bunCommandRunner). */
  runner?: CommandRunner;
  /** Optional pre-opened SQLite database for WatchStore / HerdrWatcher. */
  db?: Database;
  /** Optional SQLite file path for WatchStore / HerdrWatcher (defaults to in-memory). */
  stateDbPath?: string | null;
  /** Optional override for macOS Messages chat.db path. */
  chatDbPath?: string;
  /** MCP serverInfo.name (default: "agent-host-mcp-bridge"). */
  serverName?: string;
  /** MCP serverInfo.version (default: "0.1.0"). */
  serverVersion?: string;
}

export interface HostBridgeCliArgs {
  groups: HostBridgeToolGroup[];
  allowTools: string[] | null;
  rootDir: string;
  stateDbPath: string | null;
  help: boolean;
}

export interface HostMcpBridge {
  readonly groups: readonly HostBridgeToolGroup[];
  readonly toolNames: readonly string[];
  handleLine(line: string): Promise<JsonRpcResponse | null>;
  handleMessage(message: unknown): Promise<JsonRpcResponse | null>;
  close(): void;
}

export function parseHostBridgeGroups(input: string | readonly string[]): HostBridgeToolGroup[] {
  const rawTokens = Array.isArray(input) ? input : [input];
  const result: HostBridgeToolGroup[] = [];
  const seen = new Set<HostBridgeToolGroup>();

  for (const raw of rawTokens) {
    for (const part of raw.split(",")) {
      const normalized = part.trim().toLowerCase();
      if (!normalized) continue;
      if (!HOST_BRIDGE_GROUP_SET.has(normalized)) {
        throw new Error(
          `Unknown host MCP bridge tool group "${part.trim()}". Allowed groups: ${HOST_BRIDGE_TOOL_GROUPS.join(", ")}`,
        );
      }
      const group = normalized as HostBridgeToolGroup;
      if (!seen.has(group)) {
        seen.add(group);
        result.push(group);
      }
    }
  }
  return result;
}

export function parseHostBridgeCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): HostBridgeCliArgs {
  const rawGroups: string[] = [];
  let allowTools: string[] | null = null;
  let rootDir = process.cwd();
  let stateDbPath: string | null = null;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if ((arg === "--groups" || arg === "--group") && argv[i + 1] !== undefined) {
      rawGroups.push(argv[++i] ?? "");
    } else if (arg?.startsWith("--groups=")) {
      rawGroups.push(arg.slice("--groups=".length));
    } else if (arg?.startsWith("--group=")) {
      rawGroups.push(arg.slice("--group=".length));
    } else if (arg === "--allow-tools" && argv[i + 1] !== undefined) {
      const items = (argv[++i] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      allowTools = [...(allowTools ?? []), ...items];
    } else if (arg?.startsWith("--allow-tools=")) {
      const items = arg
        .slice("--allow-tools=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      allowTools = [...(allowTools ?? []), ...items];
    } else if (arg === "--root" && argv[i + 1] !== undefined) {
      rootDir = argv[++i] ?? rootDir;
    } else if (arg?.startsWith("--root=")) {
      rootDir = arg.slice("--root=".length);
    } else if (arg === "--state-db" && argv[i + 1] !== undefined) {
      stateDbPath = argv[++i] ?? null;
    } else if (arg?.startsWith("--state-db=")) {
      stateDbPath = arg.slice("--state-db=".length) || null;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (rawGroups.length === 0 && env.HOST_MCP_BRIDGE_GROUPS?.trim()) {
    rawGroups.push(env.HOST_MCP_BRIDGE_GROUPS);
  }

  return {
    groups: parseHostBridgeGroups(rawGroups),
    allowTools,
    rootDir,
    stateDbPath,
    help,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeRpcId(id: unknown): string | number | null {
  if (typeof id === "string" || typeof id === "number") return id;
  return null;
}

function formatError(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
}

function boundToolContent(
  content: ReadonlyArray<{ type: string; text?: string }> | undefined,
): Array<{ type: "text"; text: string }> {
  const blocks: Array<{ type: "text"; text: string }> = [];
  let remaining = MAX_TOOL_OUTPUT_CHARS;

  for (const part of content ?? []) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    if (remaining <= 0) break;
    const text = part.text.length > remaining ? part.text.slice(0, remaining) : part.text;
    remaining -= text.length;
    blocks.push({ type: "text", text });
  }

  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "{}" });
  }
  return blocks;
}

/**
 * Builds a narrow, fail-closed Host MCP Bridge exposing ONLY explicitly allowlisted
 * tool groups (`macos`, `herdr`, `watch`, `tell`) while enforcing all host containment
 * invariants locally inside the bridge process.
 */
export function createHostMcpBridge(options: HostBridgeOptions): HostMcpBridge {
  const groups = parseHostBridgeGroups(options.groups);
  const selectedGroups = new Set<HostBridgeToolGroup>(groups);
  const rootDir = options.rootDir ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const isDarwin = platform === "darwin";
  const runner = options.runner ?? bunCommandRunner;
  const config = options.config ?? loadConfig(rootDir, options.env ?? process.env, { platform });

  const hostTrustProfiles = collectHostTrustProfiles(config);
  const restrictedHosts = collectRestrictedHosts(config);
  const localWatchPath = resolveLocalPath(rootDir, config.watch.local_path);
  const deniedTools = new Set(config.policy.deny);
  const allowToolsFilter =
    options.allowTools !== undefined && options.allowTools !== null
      ? new Set(options.allowTools.map((t) => t.trim()).filter(Boolean))
      : null;

  const needsDb =
    selectedGroups.has("watch") || (selectedGroups.has("herdr") && config.herdr.enabled);
  let ownedDb: Database | null = null;
  let db: Database | null = options.db ?? null;
  if (needsDb && !db) {
    const dbPath = options.stateDbPath?.trim() || ":memory:";
    ownedDb = new Database(dbPath, { create: true });
    if (dbPath !== ":memory:") {
      ownedDb.exec(
        "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL",
      );
    }
    db = ownedDb;
  }

  const candidateTools: AnyHostTool[] = [];

  if (selectedGroups.has("macos")) {
    const notesVaultDir = resolveLocalPath(rootDir, config.macos.notes_vault_dir);
    candidateTools.push(
      ...createMacosTools({
        config: config.macos,
        platform,
        allowReminderLists: config.policy.allow_reminder_lists,
        allowCalendars: config.policy.allow_calendars,
        notesVaultDir,
        chatDbPath: options.chatDbPath,
        runner,
      }),
    );
  }

  if (selectedGroups.has("macos") || selectedGroups.has("watch")) {
    candidateTools.push(
      ...createCalendarAgendaTool({
        macosCalendarEnabled: selectedGroups.has("macos") && isDarwin && config.macos.calendar,
        localWatchPath: selectedGroups.has("watch") ? localWatchPath : null,
        pullSources: selectedGroups.has("watch") ? config.watch.pull_sources : [],
        runner,
      }),
    );
  }

  if (selectedGroups.has("watch") && db) {
    const watchStore = new WatchStore(db, {
      retentionDays: config.watch.retention_days,
      restrictedRetentionDays: config.watch.restricted_retention_days,
      restrictedHosts,
      localWatchPath,
    });
    candidateTools.push(...createWatchTools(watchStore));
  }

  if (selectedGroups.has("herdr") && config.herdr.enabled && db) {
    const client = new HerdrClient(config.herdr, runner, { hostTrustProfiles });
    const watcher = new HerdrWatcher(db, client, {
      ignoreFocused: config.herdr.ignore_focused,
    });
    candidateTools.push(...createHerdrTools(client, watcher));
  }

  if (selectedGroups.has("tell") && config.channels.tell.enabled) {
    const tell = new TellNotifier(config.channels.tell, runner);
    candidateTools.push(...createTellTools(tell));
  }

  const toolMap = new Map<string, AnyHostTool>();
  for (const tool of candidateTools) {
    if (deniedTools.has(tool.name)) continue;
    if (allowToolsFilter && !allowToolsFilter.has(tool.name)) continue;
    if (!toolMap.has(tool.name)) {
      toolMap.set(tool.name, tool);
    }
  }

  const serverName = options.serverName ?? "agent-host-mcp-bridge";
  const serverVersion = options.serverVersion ?? "0.1.0";
  let closed = false;

  async function handleMessage(message: unknown): Promise<JsonRpcResponse | null> {
    if (!isPlainObject(message)) {
      return formatError(null, -32600, "Invalid Request");
    }

    const hasId = Object.hasOwn(message, "id") && message.id !== undefined;
    const id = hasId ? normalizeRpcId(message.id) : null;

    if (message.jsonrpc !== "2.0" || typeof message.method !== "string" || !message.method) {
      return hasId ? formatError(id, -32600, "Invalid Request") : null;
    }

    const method = message.method;
    const params = message.params;

    // Notifications (no id) never receive a JSON-RPC response.
    if (!hasId) {
      return null;
    }

    if (closed) {
      return formatError(id, -32000, "Host MCP bridge is closed");
    }

    if (method === "initialize") {
      const requestedVersion =
        isPlainObject(params) && typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: serverName,
            version: serverVersion,
          },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      const tools = [...toolMap.values()].map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
      }));
      return { jsonrpc: "2.0", id, result: { tools } };
    }

    if (method === "tools/call") {
      if (!isPlainObject(params) || typeof params.name !== "string" || !params.name.trim()) {
        return formatError(id, -32602, "Invalid params: tools/call requires a tool name");
      }
      const toolName = params.name.trim();
      const tool = toolMap.get(toolName);
      if (!tool) {
        return formatError(id, -32602, `Tool not found or not allowlisted: ${toolName}`);
      }

      const rawArgs = params.arguments === undefined ? {} : params.arguments;
      if (!isPlainObject(rawArgs)) {
        return formatError(
          id,
          -32602,
          `Invalid params: arguments for tool "${toolName}" must be an object`,
        );
      }

      let validatedArgs: unknown;
      try {
        validatedArgs = validateToolArguments(tool, {
          type: "toolCall",
          id: String(id ?? "0"),
          name: tool.name,
          arguments: rawArgs as never,
        });
      } catch (error) {
        return formatError(
          id,
          -32602,
          `Invalid arguments for tool "${toolName}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      try {
        const result = await tool.execute(validatedArgs, {} as never, {} as never);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: boundToolContent(result?.content),
            ...(result?.isError ? { isError: true } : {}),
          },
        };
      } catch (error) {
        const messageText = (error instanceof Error ? error.message : String(error)).slice(
          0,
          MAX_TOOL_OUTPUT_CHARS,
        );
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: messageText }],
            isError: true,
          },
        };
      }
    }

    return formatError(id, -32601, `Method not found: ${method}`);
  }

  async function handleLine(line: string): Promise<JsonRpcResponse | null> {
    const trimmed = line.trim();
    if (!trimmed) return null;
    if (Buffer.byteLength(trimmed, "utf8") > MAX_RPC_LINE_BYTES) {
      return formatError(null, -32600, `Request exceeds ${MAX_RPC_LINE_BYTES} byte limit`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return formatError(null, -32700, "Parse error");
    }
    return await handleMessage(parsed);
  }

  return {
    groups,
    toolNames: [...toolMap.keys()],
    handleLine,
    handleMessage,
    close() {
      if (closed) return;
      closed = true;
      if (ownedDb) {
        try {
          ownedDb.close();
        } catch {
          // Ignore already-closed DB
        }
        ownedDb = null;
      }
    },
  };
}

export interface ServeStdioOptions {
  input?: ReadableStream<Uint8Array>;
  write?: (chunk: string) => void;
  signal?: AbortSignal;
}

/**
 * Runs the newline-delimited JSON-RPC 2.0 stdio loop until EOF or abort signal.
 * Closes the bridge cleanly on exit.
 */
export async function serveHostMcpBridge(
  bridge: HostMcpBridge,
  options: ServeStdioOptions = {},
): Promise<void> {
  const input = options.input ?? Bun.stdin.stream();
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const reader = input.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let aborted = false;

  const onAbort = () => {
    aborted = true;
    void reader.cancel().catch(() => {});
  };

  if (options.signal) {
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const processLine = async (line: string) => {
    const response = await bridge.handleLine(line);
    if (response && !aborted) {
      write(`${JSON.stringify(response)}\n`);
    }
  };

  try {
    while (!aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      buffer += decoder.decode(value, { stream: true });

      // Prevent unbounded memory growth on a single newline-free chunk.
      if (buffer.indexOf("\n") === -1 && Buffer.byteLength(buffer, "utf8") > MAX_RPC_LINE_BYTES) {
        write(
          `${JSON.stringify(formatError(null, -32600, `Request exceeds ${MAX_RPC_LINE_BYTES} byte limit`))}\n`,
        );
        buffer = "";
        continue;
      }

      for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        await processLine(line);
        if (aborted) break;
      }
    }

    if (!aborted) {
      buffer += decoder.decode();
      if (buffer.trim().length > 0) {
        await processLine(buffer);
      }
    }
  } finally {
    if (options.signal) {
      options.signal.removeEventListener("abort", onAbort);
    }
    reader.releaseLock();
    bridge.close();
  }
}
