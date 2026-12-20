import { randomBytes } from "node:crypto";
import { type IsolationCheckOptions, runSandboxIsolationChecks } from "./isolation.ts";
import {
  DEFAULT_SANDBOX_LIMITS,
  runSandboxedScript,
  type SandboxInputFile,
  type SandboxLimits,
  type SandboxRunOptions,
  type SandboxRuntime,
  validateSafeFilename,
} from "./runner.ts";

const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26"]);
const DEFAULT_PROTOCOL_VERSION = "2025-03-26";
const MAX_REQUEST_BODY_BYTES = 24 * 1024 * 1024;
const MAX_SCRIPT_CHARS = 65_536;
const ARTIFACT_URI_RE = /^artifact:\/\/[A-Za-z0-9_-]{1,64}$/;

export interface SandboxServerOptions {
  readonly bind?: string;
  readonly port?: number;
  readonly limits?: Partial<SandboxLimits>;
  readonly runOptions?: SandboxRunOptions;
  readonly isolationOptions?: IsolationCheckOptions;
  readonly serverName?: string;
  readonly serverVersion?: string;
}

export interface RunningSandboxServer {
  readonly url: string;
  readonly healthUrl: string;
  readonly port: number;
  stop(): void;
}

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: Record<string, unknown>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTextOutputMime(mimeType: string): boolean {
  const base = (mimeType.split(";")[0] ?? "").trim().toLowerCase();
  if (base.startsWith("text/")) return true;
  if (
    base === "application/json" ||
    base === "application/xml" ||
    base === "application/yaml" ||
    base === "image/svg+xml"
  ) {
    return true;
  }
  return base.endsWith("+json") || base.endsWith("+xml");
}

function decodeArtifactInputBlock(filename: string, raw: unknown): SandboxInputFile {
  const safeName = validateSafeFilename(filename);

  if (!isPlainRecord(raw)) {
    throw new Error(
      `Input "${safeName}" must be passed as an artifact handle (artifact://<id>); raw values and paths are rejected`,
    );
  }

  if (raw.type === "image" && typeof raw.data === "string" && typeof raw.mimeType === "string") {
    const mimeType = raw.mimeType.trim();
    if (!mimeType.toLowerCase().startsWith("image/")) {
      throw new Error(`Input "${safeName}" has invalid image MIME type "${mimeType}"`);
    }
    return {
      filename: safeName,
      mimeType,
      data: new Uint8Array(Buffer.from(raw.data, "base64")),
    };
  }

  if (raw.type === "resource" && isPlainRecord(raw.resource)) {
    const res = raw.resource;
    const uri = typeof res.uri === "string" ? res.uri.trim() : "";
    if (!ARTIFACT_URI_RE.test(uri)) {
      throw new Error(
        `Input "${safeName}" resource URI "${uri}" must be a valid artifact handle (artifact://<id>)`,
      );
    }
    const mimeType =
      typeof res.mimeType === "string" && res.mimeType.trim()
        ? res.mimeType.trim()
        : typeof res.blob === "string"
          ? "application/octet-stream"
          : "text/plain";
    if (typeof res.blob === "string") {
      return {
        filename: safeName,
        mimeType,
        data: new Uint8Array(Buffer.from(res.blob, "base64")),
      };
    }
    if (typeof res.text === "string") {
      return {
        filename: safeName,
        mimeType,
        data: new Uint8Array(Buffer.from(res.text, "utf8")),
      };
    }
    throw new Error(`Input "${safeName}" artifact resource is missing text or blob payload`);
  }

  throw new Error(
    `Input "${safeName}" must be passed as an artifact handle (artifact://<id>); unsupported input shape`,
  );
}

const TOOL_DESCRIPTORS = [
  {
    name: "run_script",
    description:
      "Execute a Python or shell script in an isolated per-request working directory under strict CPU, memory, process, time, and scratch limits. Inputs must be passed as artifact handles (artifact://<id>) and are mounted under $SANDBOX_INPUT_DIR/<filename> (inputs/<filename>). Any files written to $SANDBOX_OUTPUT_DIR/<filename> (outputs/<filename>) are returned as artifacts.",
    inputSchema: {
      type: "object",
      properties: {
        runtime: {
          type: "string",
          enum: ["python", "sh"],
          default: "python",
          description: "Script runtime ('python' or 'sh').",
        },
        script: {
          type: "string",
          minLength: 1,
          maxLength: MAX_SCRIPT_CHARS,
          description: "Script source code to execute.",
        },
        inputs: {
          type: "object",
          description:
            "Map of safe relative filename to artifact handle URI (artifact://<id>). Raw strings or file paths are rejected.",
          additionalProperties: {
            type: "string",
            pattern: "^artifact://[A-Za-z0-9_-]{1,64}$",
          },
        },
        timeout_ms: {
          type: "integer",
          minimum: 100,
          maximum: 60_000,
          description: "Optional wall-clock timeout override (clamped to sidecar max).",
        },
      },
      required: ["script"],
      additionalProperties: false,
    },
  },
  {
    name: "check_isolation",
    description:
      "Verify from inside the compute sidecar that outbound network egress, agent state/config mounts, environment secrets, root privileges, and container runtime sockets are unavailable.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
] as const;

function jsonRpcOk(id: string | number | null, result: unknown, headers?: Record<string, string>) {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
    status: 200,
    headers: {
      "Content-Type": "application/json",
      ...headers,
    },
  });
}

function jsonRpcError(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function parseOptionalInt(raw: string | undefined): number | undefined {
  if (!raw?.trim()) return undefined;
  const parsed = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function startSandboxServer(options: SandboxServerOptions = {}): RunningSandboxServer {
  const bind = options.bind ?? "127.0.0.1";
  const port = options.port ?? 0;
  const serverName = options.serverName ?? "agent-compute-sandbox";
  const serverVersion = options.serverVersion ?? "0.1.0";
  const baseLimits: SandboxLimits = {
    ...DEFAULT_SANDBOX_LIMITS,
    ...options.limits,
  };
  const sessions = new Set<string>();

  const handleRunScript = async (args: Record<string, unknown>) => {
    const runtimeRaw = args.runtime === undefined ? "python" : args.runtime;
    if (runtimeRaw !== "python" && runtimeRaw !== "sh") {
      return {
        isError: true,
        content: [{ type: "text", text: 'Invalid runtime: expected "python" or "sh"' }],
      };
    }
    const runtime: SandboxRuntime = runtimeRaw;

    if (typeof args.script !== "string" || args.script.trim().length === 0) {
      return {
        isError: true,
        content: [{ type: "text", text: "Missing required non-empty script" }],
      };
    }
    if (args.script.length > MAX_SCRIPT_CHARS) {
      return {
        isError: true,
        content: [
          { type: "text", text: `Script exceeds maximum length (${MAX_SCRIPT_CHARS} chars)` },
        ],
      };
    }

    const inputs: SandboxInputFile[] = [];
    if (args.inputs !== undefined) {
      if (!isPlainRecord(args.inputs)) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Invalid inputs: expected an object mapping filenames to artifact handles (artifact://<id>)",
            },
          ],
        };
      }
      try {
        for (const [filename, rawBlock] of Object.entries(args.inputs)) {
          inputs.push(decodeArtifactInputBlock(filename, rawBlock));
        }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
        };
      }
    }

    const requestedTimeout =
      typeof args.timeout_ms === "number" && Number.isFinite(args.timeout_ms)
        ? Math.min(Math.max(100, Math.floor(args.timeout_ms)), baseLimits.timeoutMs)
        : baseLimits.timeoutMs;

    try {
      const result = await runSandboxedScript(
        {
          runtime,
          script: args.script,
          inputs,
          limits: { ...baseLimits, timeoutMs: requestedTimeout },
        },
        options.runOptions,
      );

      if (!result.ok) {
        const reason = result.limitExceeded
          ? `Sandbox limit exceeded: ${result.limitExceeded}`
          : `Script exited with code ${result.exitCode ?? "null"}${result.signal ? ` (signal ${result.signal})` : ""}`;
        const detail = [reason, result.stderr.trim()].filter(Boolean).join("\n");
        return {
          isError: true,
          content: [{ type: "text", text: detail }],
        };
      }

      const content: Array<Record<string, unknown>> = [];
      const outputNames = result.outputs.map((o) => o.filename);
      const summaryLines = [
        `Sandbox ${runtime} script succeeded in ${result.durationMs}ms (outputs: ${outputNames.length > 0 ? outputNames.join(", ") : "none"})`,
      ];
      if (result.stdout.trim().length > 0) {
        summaryLines.push(result.stdout.trim());
      }
      content.push({ type: "text", text: summaryLines.join("\n") });

      for (const output of result.outputs) {
        const baseMime = (output.mimeType.split(";")[0] ?? "").trim().toLowerCase();
        if (baseMime.startsWith("image/") && baseMime !== "image/svg+xml") {
          content.push({
            type: "image",
            data: Buffer.from(output.data).toString("base64"),
            mimeType: output.mimeType,
          });
        } else if (isTextOutputMime(output.mimeType)) {
          content.push({
            type: "resource",
            resource: {
              uri: `sandbox://output/${output.filename}`,
              name: output.filename,
              mimeType: output.mimeType,
              text: new TextDecoder("utf-8").decode(output.data),
            },
          });
        } else {
          content.push({
            type: "resource",
            resource: {
              uri: `sandbox://output/${output.filename}`,
              name: output.filename,
              mimeType: output.mimeType,
              blob: Buffer.from(output.data).toString("base64"),
            },
          });
        }
      }

      return { content };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }],
      };
    }
  };

  const server = Bun.serve({
    hostname: bind,
    port,
    async fetch(req) {
      const url = new URL(req.url);

      if (url.pathname === "/healthz" && req.method === "GET") {
        return new Response(JSON.stringify({ status: "ok", service: serverName }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (url.pathname !== "/mcp") {
        return new Response("Not Found", { status: 404 });
      }

      if (req.method === "DELETE") {
        const sessionId = req.headers.get("mcp-session-id");
        if (sessionId) sessions.delete(sessionId);
        return new Response(null, { status: 204 });
      }

      if (req.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405 });
      }

      const contentLength = Number.parseInt(req.headers.get("content-length") ?? "0", 10);
      if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BODY_BYTES) {
        return jsonRpcError(null, -32600, "Request body too large", 413);
      }

      let bodyText: string;
      try {
        bodyText = await req.text();
      } catch {
        return jsonRpcError(null, -32700, "Failed to read request body", 400);
      }
      if (Buffer.byteLength(bodyText, "utf8") > MAX_REQUEST_BODY_BYTES) {
        return jsonRpcError(null, -32600, "Request body too large", 413);
      }

      let rpc: JsonRpcRequest;
      try {
        rpc = JSON.parse(bodyText) as JsonRpcRequest;
      } catch {
        return jsonRpcError(null, -32700, "Parse error", 400);
      }

      if (!isPlainRecord(rpc) || rpc.jsonrpc !== "2.0" || typeof rpc.method !== "string") {
        return jsonRpcError(null, -32600, "Invalid JSON-RPC request", 400);
      }

      const id =
        typeof rpc.id === "string" || typeof rpc.id === "number" || rpc.id === null ? rpc.id : null;
      const params = isPlainRecord(rpc.params) ? rpc.params : {};

      // Notifications (no id)
      if (rpc.method === "notifications/initialized" || rpc.id === undefined) {
        return new Response(null, { status: 202 });
      }

      if (rpc.method === "initialize") {
        const requestedVersion =
          typeof params.protocolVersion === "string" &&
          SUPPORTED_PROTOCOL_VERSIONS.has(params.protocolVersion)
            ? params.protocolVersion
            : DEFAULT_PROTOCOL_VERSION;
        const sessionId = randomBytes(16).toString("hex");
        sessions.add(sessionId);
        return jsonRpcOk(
          id,
          {
            protocolVersion: requestedVersion,
            capabilities: { tools: {} },
            serverInfo: { name: serverName, version: serverVersion },
          },
          { "Mcp-Session-Id": sessionId },
        );
      }

      if (rpc.method === "tools/list") {
        return jsonRpcOk(id, { tools: TOOL_DESCRIPTORS });
      }

      if (rpc.method === "tools/call") {
        const toolName = typeof params.name === "string" ? params.name : "";
        const toolArgs = isPlainRecord(params.arguments) ? params.arguments : {};

        if (toolName === "run_script") {
          const result = await handleRunScript(toolArgs);
          return jsonRpcOk(id, result);
        }

        if (toolName === "check_isolation") {
          const report = await runSandboxIsolationChecks(options.isolationOptions);
          return jsonRpcOk(id, {
            content: [{ type: "text", text: JSON.stringify(report) }],
            structuredContent: report,
          });
        }

        return jsonRpcError(id, -32601, `Unknown tool "${toolName}"`);
      }

      return jsonRpcError(id, -32601, `Method not found: ${rpc.method}`);
    },
  });

  const resolvedPort = server.port ?? port;
  const displayHost = bind === "0.0.0.0" ? "127.0.0.1" : bind;
  return {
    url: `http://${displayHost}:${resolvedPort}/mcp`,
    healthUrl: `http://${displayHost}:${resolvedPort}/healthz`,
    port: resolvedPort,
    stop() {
      server.stop(true);
    },
  };
}

if (import.meta.main) {
  const bind = process.env.SANDBOX_BIND?.trim() || "0.0.0.0";
  const port = parseOptionalInt(process.env.SANDBOX_PORT) ?? 8780;
  const scratchRoot = process.env.SANDBOX_SCRATCH_DIR?.trim() || "/sandbox/work";
  const scratchMb = parseOptionalInt(process.env.SANDBOX_SCRATCH_MB);
  const running = startSandboxServer({
    bind,
    port,
    limits: {
      cpuSeconds: parseOptionalInt(process.env.SANDBOX_CPU_SECONDS),
      memoryMb: parseOptionalInt(process.env.SANDBOX_MEMORY_MB),
      maxProcesses: parseOptionalInt(process.env.SANDBOX_MAX_PROCESSES),
      timeoutMs: parseOptionalInt(process.env.SANDBOX_TIMEOUT_MS),
      scratchBytes: scratchMb !== undefined ? scratchMb * 1024 * 1024 : undefined,
    },
    runOptions: { scratchRoot },
  });
  console.log(`agent-compute-sandbox listening on ${running.url}`);
}
