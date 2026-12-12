import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { type McpServerConfig, resolveLocalPath } from "../config.ts";

const MAX_MCP_OUTPUT_CHARS = 16_000;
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

export interface McpToolDescriptor {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

function sanitizeEnv(passthrough: string[]): Record<string, string> {
  const allowed = new Set([...SAFE_BASE_ENV_KEYS, ...passthrough]);
  const env: Record<string, string> = {};
  for (const key of allowed) {
    const val = process.env[key];
    if (typeof val === "string") env[key] = val;
  }
  return env;
}

export function normalizeMcpToolName(serverName: string, toolName: string): string {
  const clean = (s: string) => s.toLowerCase().replace(/[^a-z0-9_]+/g, "_");
  return `mcp_${clean(serverName)}_${clean(toolName)}`;
}

/**
 * Minimal, strict JSON-RPC 2.0 stdio MCP client (newline-delimited framing).
 * Keeps child environment minimal and enforces per-call timeouts.
 */
export class StdioMcpClient {
  private proc: Bun.Subprocess<"pipe", "pipe", "pipe"> | null = null;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private closed = false;

  constructor(
    readonly serverName: string,
    private readonly config: McpServerConfig,
    private readonly rootDir: string,
  ) {}

  async start(): Promise<McpToolDescriptor[]> {
    const cwd =
      (this.config.cwd ? resolveLocalPath(this.rootDir, this.config.cwd) : null) ?? this.rootDir;
    const env = sanitizeEnv(this.config.env_passthrough);
    this.proc = Bun.spawn(this.config.command, {
      cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    this.consumeStdout(this.proc.stdout);
    void this.proc.exited.then((code) => {
      this.failAll(new Error(`MCP server "${this.serverName}" exited (code ${code})`));
    });

    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "agent", version: "0.1.0" },
    });
    this.notify("notifications/initialized", {});

    const listed = (await this.request("tools/list", {})) as {
      tools?: McpToolDescriptor[];
    };
    return Array.isArray(listed?.tools) ? listed.tools : [];
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = (await this.request("tools/call", {
      name,
      arguments: args,
    })) as {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
      structuredContent?: unknown;
    };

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

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.failAll(new Error(`MCP server "${this.serverName}" closed`));
    if (this.proc) {
      try {
        this.proc.stdin.end();
      } catch {
        // Ignore already-closed stdin.
      }
      try {
        this.proc.kill();
      } catch {
        // Ignore already-exited child.
      }
      await Promise.race([this.proc.exited, Bun.sleep(1000)]);
      this.proc = null;
    }
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc || this.closed) return;
    const payload = `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`;
    this.proc.stdin.write(payload);
  }

  private request(method: string, params: Record<string, unknown>): Promise<unknown> {
    if (!this.proc || this.closed) {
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
        this.proc?.stdin.write(line);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  private consumeStdout(stream: ReadableStream<Uint8Array>): void {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    const pump = async () => {
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
            const line = buffer.slice(0, nl).trim();
            buffer = buffer.slice(nl + 1);
            if (!line) continue;
            this.handleMessage(line);
          }
        }
      } catch {
        // Stream terminated during shutdown.
      }
    };
    void pump();
  }

  private handleMessage(line: string): void {
    let parsed: { id?: unknown; result?: unknown; error?: { message?: string; code?: number } };
    try {
      parsed = JSON.parse(line) as typeof parsed;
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

export interface McpBridgeHandle {
  // biome-ignore lint/suspicious/noExplicitAny: dynamic JSON schemas discovered from MCP servers
  tools: Array<ReturnType<typeof defineTool<any, any>>>;
  approvalTools: string[];
  close(): Promise<void>;
}

/**
 * Connects all enabled MCP servers, filters strictly by `allow_tools`, and exposes
 * bounded Pi Durable tools (`mcp_<server>_<tool>`).
 */
export async function openMcpBridge(
  servers: Record<string, McpServerConfig>,
  rootDir: string,
  onWarn?: (message: string) => void,
): Promise<McpBridgeHandle> {
  const clients: StdioMcpClient[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: dynamic JSON schemas discovered from MCP servers
  const tools: Array<ReturnType<typeof defineTool<any, any>>> = [];
  const approvalTools: string[] = [];

  for (const [serverName, cfg] of Object.entries(servers)) {
    if (!cfg.enabled) continue;
    if (cfg.allow_tools.length === 0) {
      onWarn?.(`MCP server "${serverName}" skipped: allow_tools is empty (fail-closed)`);
      continue;
    }

    const client = new StdioMcpClient(serverName, cfg, rootDir);
    try {
      const discovered = await client.start();
      clients.push(client);
      const allowSet = new Set(cfg.allow_tools);
      const approvalSet = new Set(cfg.require_approval);

      for (const desc of discovered) {
        if (!allowSet.has(desc.name)) continue;
        const toolName = normalizeMcpToolName(serverName, desc.name);
        const needsApproval = approvalSet.has(desc.name);
        if (needsApproval) approvalTools.push(toolName);

        const rawSchema =
          desc.inputSchema && typeof desc.inputSchema === "object"
            ? desc.inputSchema
            : { type: "object", properties: {} };

        tools.push(
          defineTool({
            name: toolName,
            description: `[MCP ${serverName}] ${desc.description ?? desc.name}`,
            parameters: Type.Unsafe<Record<string, unknown>>(rawSchema),
            replay: needsApproval ? "unsafe" : "safe",
            async execute(args) {
              const output = await client.callTool(desc.name, args ?? {});
              return { content: [{ type: "text", text: output }] };
            },
          }),
        );
      }
    } catch (error) {
      await client.close();
      onWarn?.(
        `MCP server "${serverName}" unavailable: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return {
    tools,
    approvalTools,
    async close() {
      await Promise.all(clients.map((c) => c.close()));
    },
  };
}
