import { createHash, timingSafeEqual } from "node:crypto";
import { InboxEventInputSchema, type InboxEventRecord, type InboxStore } from "./store.ts";

const MAX_BODY_BYTES = 16_384; // 16 KiB
const CLIENT_NAME_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const MIN_TOKEN_LENGTH = 16;
const RATE_WINDOW_MS = 60_000;

const SUPPORTED_MCP_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const DEFAULT_MCP_VERSION = "2025-03-26";

const NOTIFY_ASSISTANT_TOOL = {
  name: "notify_assistant",
  description:
    "Send a structured update, completion notice, blocker, question, or alert to the user's personal assistant. The assistant decides whether to message the user, escalate, remember, or stay silent.",
  inputSchema: {
    type: "object",
    additionalProperties: false,
    required: ["summary"],
    properties: {
      kind: {
        type: "string",
        enum: ["update", "completed", "blocked", "question", "alert"],
        default: "update",
        description: "Category of the event.",
      },
      summary: {
        type: "string",
        minLength: 1,
        maxLength: 300,
        description: "Concise one-line summary of what happened or what is needed.",
      },
      details: {
        type: "string",
        maxLength: 4096,
        description: "Optional additional context, diff summary, error excerpt, or next steps.",
      },
      urgency: {
        type: "string",
        enum: ["low", "normal", "high"],
        default: "normal",
        description: "Suggested urgency level for triage.",
      },
      project: {
        type: "string",
        minLength: 1,
        maxLength: 120,
        description: "Optional repository, workspace, or project name.",
      },
      idempotency_key: {
        type: "string",
        minLength: 1,
        maxLength: 128,
        description: "Optional caller-chosen key to deduplicate retries.",
      },
    },
  },
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
} as const;

export interface InboxClientCredential {
  readonly client: string;
  readonly tokenDigest: Buffer;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Parses `AGENT_INBOX_TOKENS` formatted as comma-separated `client:token` pairs.
 * Fails closed on empty, duplicate client names, invalid client names, or tokens < 16 chars.
 */
export function parseInboxTokens(raw: string | undefined): InboxClientCredential[] {
  if (!raw?.trim()) {
    throw new Error("AGENT_INBOX_TOKENS must contain at least one client:token entry");
  }
  const credentials: InboxClientCredential[] = [];
  const seenClients = new Set<string>();

  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const sep = entry.indexOf(":");
    if (sep <= 0) {
      throw new Error("AGENT_INBOX_TOKENS entries must use client:token format");
    }
    const client = entry.slice(0, sep).trim();
    const token = entry.slice(sep + 1).trim();
    if (!CLIENT_NAME_PATTERN.test(client)) {
      throw new Error(`Invalid inbox client name: "${client}"`);
    }
    if (token.length < MIN_TOKEN_LENGTH) {
      throw new Error(
        `Inbox token for client "${client}" must be at least ${MIN_TOKEN_LENGTH} characters`,
      );
    }
    if (seenClients.has(client)) {
      throw new Error(`Duplicate inbox client name: "${client}"`);
    }
    seenClients.add(client);
    credentials.push({ client, tokenDigest: sha256(token) });
  }

  if (credentials.length === 0) {
    throw new Error("AGENT_INBOX_TOKENS must contain at least one client:token entry");
  }
  return credentials;
}

function authenticateBearer(
  header: string | null,
  credentials: readonly InboxClientCredential[],
): string | null {
  if (!header?.startsWith("Bearer ")) return null;
  const supplied = header.slice("Bearer ".length).trim();
  if (!supplied) return null;
  const suppliedDigest = sha256(supplied);

  let matchedClient: string | null = null;
  for (const cred of credentials) {
    if (timingSafeEqual(suppliedDigest, cred.tokenDigest)) {
      matchedClient = cred.client;
    }
  }
  return matchedClient;
}

class ClientRateLimiter {
  private readonly maxPerMinute: number;
  private readonly now: () => number;
  private readonly buckets = new Map<string, number[]>();

  constructor(maxPerMinute: number, now: () => number = () => Date.now()) {
    this.maxPerMinute = maxPerMinute;
    this.now = now;
  }

  allow(client: string): boolean {
    const current = this.now();
    const cutoff = current - RATE_WINDOW_MS;
    const timestamps = (this.buckets.get(client) ?? []).filter((t) => t > cutoff);
    if (timestamps.length >= this.maxPerMinute) {
      this.buckets.set(client, timestamps);
      return false;
    }
    timestamps.push(current);
    this.buckets.set(client, timestamps);
    return true;
  }
}

export interface InboxServerOptions {
  bind: string;
  port: number;
  credentials: readonly InboxClientCredential[];
  store: InboxStore;
  rateLimitPerMinute?: number;
  now?: () => number;
  onEvent?: (event: InboxEventRecord) => void | Promise<void>;
}

export interface InboxServer {
  readonly url: string;
  readonly mcpUrl: string;
  readonly port: number;
  stop(): Promise<void>;
}

type IngestOutcome =
  | {
      ok: true;
      accepted: true;
      deduplicated: boolean;
      event_id: string;
      client: string;
    }
  | {
      ok: false;
      status: 400 | 429;
      code: "invalid_event" | "rate_limited";
      message: string;
    };

function jsonResponse(
  body: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "application/json",
      ...extraHeaders,
    },
  });
}

function rpcResult(id: string | number | null, result: unknown): Response {
  return jsonResponse({ jsonrpc: "2.0", id, result }, 200);
}

function rpcError(
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
): Response {
  return jsonResponse({ jsonrpc: "2.0", id, error: { code, message } }, status);
}

async function readBoundedJson(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413; error: string }> {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: "payload_too_large" };
  }
  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: "payload_too_large" };
  }
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch {
    return { ok: false, status: 400, error: "invalid_json" };
  }
}

/**
 * Authenticated HTTP + Streamable HTTP MCP server for receiving events from local
 * and Tailscale/LAN coding sessions. Bind to 127.0.0.1 or a private Tailscale IP only.
 */
export function startInboxServer(options: InboxServerOptions): InboxServer {
  if (options.credentials.length === 0) {
    throw new Error("Inbox server requires at least one client credential");
  }

  const limiter = new ClientRateLimiter(options.rateLimitPerMinute ?? 10, options.now);

  const ingestEvent = (client: string, payload: unknown): IngestOutcome => {
    const parsed = InboxEventInputSchema.safeParse(payload);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const field = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
      return {
        ok: false,
        status: 400,
        code: "invalid_event",
        message: `${field}${issue?.message ?? "Invalid event payload"}`,
      };
    }

    // Deduplicated retries do not consume rate-limit budget or trigger a duplicate turn.
    if (parsed.data.idempotency_key) {
      const existing = options.store.findByIdempotencyKey(client, parsed.data.idempotency_key);
      if (existing) {
        return {
          ok: true,
          accepted: true,
          deduplicated: true,
          event_id: existing.id,
          client,
        };
      }
    }

    if (!limiter.allow(client)) {
      return {
        ok: false,
        status: 429,
        code: "rate_limited",
        message: "Rate limit exceeded for this client; retry later.",
      };
    }

    const { event, deduplicated } = options.store.record(client, parsed.data);
    if (!deduplicated && options.onEvent) {
      Promise.resolve(options.onEvent(event)).catch(() => {});
    }

    return {
      ok: true,
      accepted: true,
      deduplicated,
      event_id: event.id,
      client,
    };
  };

  const handleMcpPost = async (client: string, request: Request): Promise<Response> => {
    const body = await readBoundedJson(request);
    if (!body.ok) {
      return rpcError(null, -32700, body.error, body.status);
    }
    const msg = body.value;
    if (typeof msg !== "object" || msg === null || Array.isArray(msg)) {
      return rpcError(null, -32600, "Invalid JSON-RPC request", 400);
    }

    const record = msg as Record<string, unknown>;
    if (record.jsonrpc !== "2.0" || typeof record.method !== "string") {
      return rpcError(null, -32600, "Invalid JSON-RPC request", 400);
    }

    const hasId = "id" in record && record.id !== undefined;
    const id =
      typeof record.id === "string" || typeof record.id === "number" || record.id === null
        ? record.id
        : null;

    // Notifications (no id) require HTTP 202 Accepted with empty body per Streamable HTTP spec.
    if (!hasId) {
      return new Response(null, { status: 202, headers: { "Cache-Control": "no-store" } });
    }

    const params =
      typeof record.params === "object" && record.params !== null && !Array.isArray(record.params)
        ? (record.params as Record<string, unknown>)
        : {};

    switch (record.method) {
      case "initialize": {
        const requested =
          typeof params.protocolVersion === "string" ? params.protocolVersion : DEFAULT_MCP_VERSION;
        const protocolVersion = SUPPORTED_MCP_VERSIONS.has(requested)
          ? requested
          : DEFAULT_MCP_VERSION;
        return rpcResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: "personal-agent-inbox",
            version: "1.0.0",
          },
          instructions:
            "Use notify_assistant to report completed work, blockers, questions, or notable changes to the user's personal assistant. The assistant decides whether to message the user, escalate, remember, or ignore.",
        });
      }
      case "ping":
        return rpcResult(id, {});
      case "tools/list":
        return rpcResult(id, { tools: [NOTIFY_ASSISTANT_TOOL] });
      case "tools/call": {
        const name = params.name;
        if (name !== NOTIFY_ASSISTANT_TOOL.name) {
          return rpcError(id, -32602, `Unknown tool: ${String(name)}`);
        }
        const outcome = ingestEvent(client, params.arguments ?? {});
        if (!outcome.ok) {
          return rpcResult(id, {
            content: [{ type: "text", text: outcome.message }],
            isError: true,
          });
        }
        const structured = {
          accepted: outcome.accepted,
          deduplicated: outcome.deduplicated,
          event_id: outcome.event_id,
          client: outcome.client,
        };
        return rpcResult(id, {
          content: [{ type: "text", text: JSON.stringify(structured) }],
          structuredContent: structured,
          isError: false,
        });
      }
      default:
        return rpcError(id, -32601, `Method not found: ${record.method}`);
    }
  };

  const server = Bun.serve({
    hostname: options.bind,
    port: options.port,
    async fetch(request) {
      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/healthz") {
        return jsonResponse({ ok: true }, 200);
      }

      const client = authenticateBearer(request.headers.get("authorization"), options.credentials);
      if (!client) {
        return jsonResponse({ error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
      }

      if (url.pathname === "/mcp") {
        if (request.method === "POST") return handleMcpPost(client, request);
        if (request.method === "DELETE") {
          return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
        }
        if (request.method === "GET") {
          return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST, DELETE" });
        }
        return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST, DELETE" });
      }

      if (request.method === "POST" && url.pathname === "/v1/events") {
        const body = await readBoundedJson(request);
        if (!body.ok) {
          return jsonResponse({ error: body.error }, body.status);
        }
        const outcome = ingestEvent(client, body.value);
        if (!outcome.ok) {
          return jsonResponse({ error: outcome.code, message: outcome.message }, outcome.status);
        }
        return jsonResponse(
          {
            accepted: outcome.accepted,
            deduplicated: outcome.deduplicated,
            event_id: outcome.event_id,
            client: outcome.client,
          },
          202,
        );
      }

      return jsonResponse({ error: "not_found" }, 404);
    },
  });

  const port = server.port ?? options.port;
  const baseUrl = `http://${options.bind}:${port}`;
  return {
    url: baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    port,
    async stop() {
      await server.stop(false);
    },
  };
}
