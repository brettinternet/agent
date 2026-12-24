import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  createMcpHandler,
  hostHeaderValidationResponse,
  isLegacyRequest,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  McpServer,
  originValidationResponse,
  WebStandardStreamableHTTPServerTransport,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { isLoopbackHost } from "../config-primitives.ts";
import {
  type RelayFollowupCandidateEventInput,
  RelayFollowupCandidateEventInputSchema,
  type RelayFollowupSyncEventInput,
  RelayFollowupSyncEventInputSchema,
} from "../followups/store.ts";
import {
  type ClaudeApprovalBroker,
  ClaudePermissionRequestSchema,
  formatPermissionHookOutput,
  type PermissionRequestSource,
} from "../herdr/approval-broker.ts";
import { PiBrokerQuestionRequestSchema, type PiQuestionBroker } from "../herdr/question-broker.ts";
import {
  buildGotifyReceipt,
  buildNtfyReceipt,
  buildPushoverReceipt,
  extractGotifyToken,
  extractNtfyTokens,
  isValidTopicSlug,
  mergeHerdrContext,
  normalizePushoverPayload,
  parseGotifyPayload,
  parseNtfyPayload,
  parsePushoverRawBody,
} from "./adapters.ts";
import {
  type DeskPresenceTracker,
  PresenceReportSchema,
  type PresenceState,
  type SupervisionController,
} from "./presence.ts";
import {
  type InboxEventInput,
  InboxEventInputSchema,
  type InboxEventRecord,
  type InboxStore,
  normalizeRelaySignalEvent,
  RelayPresenceEventInputSchema,
  RelaySignalEventInputSchema,
} from "./store.ts";

const MAX_BODY_BYTES = 16_384; // 16 KiB
const CLIENT_NAME_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const MIN_TOKEN_LENGTH = 16;
const RATE_WINDOW_MS = 60_000;

const INBOX_MCP_INSTRUCTIONS =
  "Use notify_assistant to report completed work, blockers, questions, or notable changes to the user's personal assistant. The assistant decides whether to message the user, escalate, remember, or ignore.";

const NOTIFY_ASSISTANT_INPUT_SCHEMA = {
  kind: z
    .enum(["update", "completed", "blocked", "question", "alert"])
    .default("update")
    .optional()
    .describe("Category of the event."),
  summary: z
    .string()
    .min(1)
    .max(300)
    .describe("Concise one-line summary of what happened or what is needed."),
  details: z
    .string()
    .max(4096)
    .optional()
    .describe("Optional additional context, diff summary, error excerpt, or next steps."),
  urgency: z
    .enum(["low", "normal", "high"])
    .default("normal")
    .optional()
    .describe("Suggested urgency level for triage."),
  project: z
    .string()
    .min(1)
    .max(120)
    .optional()
    .describe("Optional repository, workspace, or project name."),
  herdr: z
    .object({
      machine: z
        .string()
        .min(1)
        .max(64)
        .optional()
        .describe("Herdr machine label (`local` or allowlisted saved SSH machine name)."),
      agent: z.string().min(1).max(64).optional().describe("Live Herdr agent name."),
      pane_id: z
        .string()
        .min(1)
        .max(80)
        .optional()
        .describe("herdr-core terminal address (for example `t7` or `host/t7`)."),
      tab_id: z
        .string()
        .min(1)
        .max(32)
        .optional()
        .describe("Herdr tab ID (for example `w1:t2` or `wZP:t6`)."),
      workspace_id: z
        .string()
        .min(1)
        .max(32)
        .optional()
        .describe("Herdr workspace ID (for example `w1` or `wZP`)."),
    })
    .strict()
    .optional()
    .describe(
      "Optional Herdr coordinates so the personal assistant can inspect the pane (`herdr_read`) or follow up (`herdr_agent_prompt`).",
    ),
  idempotency_key: z
    .string()
    .min(1)
    .max(128)
    .optional()
    .describe("Optional caller-chosen key to deduplicate retries."),
};

function normalizeBindHostname(bind: string): string {
  const trimmed = bind.trim();
  if (trimmed.includes(":") && !trimmed.startsWith("[")) return `[${trimmed}]`;
  return trimmed;
}

function resolveInboxAllowedOrigins(bind: string, extra?: readonly string[]): string[] {
  const set = new Set<string>();
  if (isLoopbackHost(bind)) {
    for (const h of localhostAllowedOrigins()) set.add(h);
  }
  set.add(normalizeBindHostname(bind));
  for (const origin of extra ?? []) set.add(origin);
  return [...set];
}

function resolveInboxAllowedHostnames(bind: string, extra?: readonly string[]): string[] {
  const set = new Set<string>();
  if (isLoopbackHost(bind)) {
    for (const h of localhostAllowedHostnames()) set.add(h);
  }
  set.add(normalizeBindHostname(bind));
  for (const host of extra ?? []) set.add(host);
  return [...set];
}

export interface InboxClientCredential {
  readonly client: string;
  readonly tokenDigest: Buffer;
}

const HERDR_MACHINE_RE = /^[a-zA-Z0-9._-]{1,64}$/;
const HERDR_TERMINAL_RE = /^t[a-zA-Z0-9]{1,16}$/;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function renderHerdrFocusFallbackPage(url: URL): Response {
  const machineRaw = url.searchParams.get("machine")?.trim() ?? "";
  const terminalRaw = url.searchParams.get("terminal")?.trim() ?? "";

  if (
    url.searchParams.has("workspace") ||
    url.searchParams.has("tab") ||
    url.searchParams.has("pane")
  ) {
    return jsonResponse({ error: "invalid_focus_target" }, 400);
  }
  if (machineRaw && !HERDR_MACHINE_RE.test(machineRaw)) {
    return jsonResponse({ error: "invalid_focus_target" }, 400);
  }
  const machine = machineRaw;
  const terminal = terminalRaw && HERDR_TERMINAL_RE.test(terminalRaw) ? terminalRaw : "";

  if (!terminal) {
    return jsonResponse({ error: "invalid_focus_target" }, 400);
  }

  const params = new URLSearchParams();
  if (machine && machine !== "local") params.set("machine", machine);
  params.set("terminal", terminal);
  const tellHref = `tell://herdr?${params.toString()}`;

  const summaryParts = [machine ? `machine=${machine}` : null, `terminal=${terminal}`].filter(
    (part): part is string => part !== null,
  );

  const nonce = randomBytes(16).toString("base64");
  const jsHref = JSON.stringify(tellHref).replaceAll("<", "\\u003c");
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Focus in Herdr</title>
<style>
  body{font-family:system-ui,-apple-system,sans-serif;background:#111;color:#f3f4f6;display:grid;place-items:center;min-height:100vh;margin:0;padding:24px}
  main{max-width:420px;width:100%;background:#1a1a1d;border:1px solid #2e2e34;border-radius:14px;padding:24px}
  h1{font-size:18px;margin:0 0 12px}
  code{display:block;background:#111;border:1px solid #2e2e34;border-radius:8px;padding:10px 12px;font-size:13px;word-break:break-all;margin-bottom:16px}
  a{display:inline-block;background:#2563eb;color:#fff;text-decoration:none;font-weight:600;padding:10px 16px;border-radius:10px}
</style>
</head>
<body>
<main>
  <h1>Focus in Herdr</h1>
  <code>${escapeHtml(summaryParts.join(" · "))}</code>
  <a href="${escapeHtml(tellHref)}">Open in Tell</a>
</main>
<script nonce="${nonce}">
  (function () {
    var closed = false;
    var blurTimer = 0;
    function closeTab() {
      if (closed) return;
      closed = true;
      if (blurTimer) clearTimeout(blurTimer);
      window.close();
    }
    window.addEventListener("blur", function () {
      if (closed || blurTimer) return;
      blurTimer = setTimeout(closeTab, 1200);
    });
    window.addEventListener("focus", function () {
      if (blurTimer) {
        clearTimeout(blurTimer);
        blurTimer = 0;
      }
    });
    document.addEventListener("visibilitychange", function () {
      if (document.hidden) setTimeout(closeTab, 150);
    });
    if (/Macintosh|Mac OS X/i.test(navigator.userAgent) && (navigator.maxTouchPoints || 0) <= 1) {
      window.location.replace(${jsHref});
    }
  })();
</script>
</body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'`,
      "X-Content-Type-Options": "nosniff",
    },
  });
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

function authenticateToken(
  supplied: string | null | undefined,
  credentials: readonly InboxClientCredential[],
): string | null {
  const trimmed = supplied?.trim();
  if (!trimmed) return null;
  const suppliedDigest = sha256(trimmed);

  let matchedClient: string | null = null;
  for (const cred of credentials) {
    if (timingSafeEqual(suppliedDigest, cred.tokenDigest)) {
      matchedClient = cred.client;
    }
  }
  return matchedClient;
}

function authenticateBearer(
  header: string | null,
  credentials: readonly InboxClientCredential[],
): string | null {
  if (!header?.startsWith("Bearer ")) return null;
  return authenticateToken(header.slice("Bearer ".length), credentials);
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

export interface InboxServerAdapters {
  readonly gotify?: boolean;
  readonly ntfy?: boolean;
  readonly pushover?: boolean;
}

export interface InboxServerOptions {
  bind: string;
  port: number;
  credentials: readonly InboxClientCredential[];
  store: InboxStore;
  presence?: DeskPresenceTracker;
  supervision?: Pick<SupervisionController, "getStatus">;
  questionBroker?: PiQuestionBroker;
  approvalBroker?: ClaudeApprovalBroker;
  rateLimitPerMinute?: number;
  allowedOrigins?: readonly string[];
  adapters?: InboxServerAdapters;
  allowQueryToken?: boolean;
  now?: () => number;
  onEvent?: (event: InboxEventRecord) => void | Promise<void>;
  onFollowupCandidate?: (
    client: string,
    candidate: RelayFollowupCandidateEventInput,
  ) => void | Promise<void>;
  onFollowupSync?: (client: string, sync: RelayFollowupSyncEventInput) => void | Promise<void>;
  recordFollowupIdempotencyKey?: (client: string, key: string) => boolean;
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
      created_at: number;
    }
  | {
      ok: false;
      status: 400 | 403 | 429;
      code: "invalid_event" | "node_id_mismatch" | "rate_limited";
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

async function readBoundedText(
  request: Request,
): Promise<{ ok: true; text: string } | { ok: false; status: 413; error: string }> {
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: "payload_too_large" };
  }
  const raw = await request.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
    return { ok: false, status: 413, error: "payload_too_large" };
  }
  return { ok: true, text: raw };
}

async function readBoundedJson(
  request: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; status: 400 | 413; error: string }> {
  const body = await readBoundedText(request);
  if (!body.ok) return body;
  try {
    return { ok: true, value: JSON.parse(body.text) };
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
  const adapters = {
    gotify: options.adapters?.gotify === true,
    ntfy: options.adapters?.ntfy === true,
    pushover: options.adapters?.pushover === true,
  };
  const allowQueryToken = options.allowQueryToken === true;

  const ingestEvent = (client: string, payload: unknown): IngestOutcome => {
    const isSignal =
      typeof payload === "object" &&
      payload !== null &&
      !Array.isArray(payload) &&
      (payload as Record<string, unknown>).kind === "signal";

    let eventInput: InboxEventInput;
    if (isSignal) {
      const parsed = RelaySignalEventInputSchema.safeParse(payload);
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
      if (parsed.data.node_id !== client) {
        return {
          ok: false,
          status: 403,
          code: "node_id_mismatch",
          message: "Payload node_id does not match authenticated client.",
        };
      }
      eventInput = normalizeRelaySignalEvent(parsed.data);
    } else {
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
      if (parsed.data.node_id !== undefined && parsed.data.node_id !== client) {
        return {
          ok: false,
          status: 403,
          code: "node_id_mismatch",
          message: "Payload node_id does not match authenticated client.",
        };
      }
      eventInput = parsed.data;
    }

    // Deduplicated retries do not consume rate-limit budget or trigger a duplicate turn.
    if (eventInput.idempotency_key) {
      const existing = options.store.findByIdempotencyKey(client, eventInput.idempotency_key);
      if (existing) {
        return {
          ok: true,
          accepted: true,
          deduplicated: true,
          event_id: existing.id,
          client,
          created_at: existing.createdAt,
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

    const { event, deduplicated } = options.store.record(client, eventInput);
    if (!deduplicated && options.onEvent) {
      Promise.resolve(options.onEvent(event)).catch(() => {});
    }

    return {
      ok: true,
      accepted: true,
      deduplicated,
      event_id: event.id,
      client,
      created_at: event.createdAt,
    };
  };

  const allowedOrigins = resolveInboxAllowedOrigins(options.bind, options.allowedOrigins);
  const allowedHostnames = resolveInboxAllowedHostnames(options.bind, options.allowedOrigins);

  const createInboxMcpServer = (client: string): McpServer => {
    const mcpServer = new McpServer(
      { name: "personal-agent-inbox", version: "1.0.0" },
      { instructions: INBOX_MCP_INSTRUCTIONS },
    );
    mcpServer.registerTool(
      "notify_assistant",
      {
        description:
          "Send a structured update, completion notice, blocker, question, or alert to the user's personal assistant. The assistant decides whether to message the user, escalate, remember, or stay silent.",
        inputSchema: NOTIFY_ASSISTANT_INPUT_SCHEMA,
        annotations: {
          readOnlyHint: false,
          destructiveHint: false,
          idempotentHint: true,
          openWorldHint: false,
        },
      },
      (args) => {
        const outcome = ingestEvent(client, args ?? {});
        if (!outcome.ok) {
          return {
            content: [{ type: "text", text: outcome.message }],
            isError: true,
          };
        }
        const structured = {
          accepted: outcome.accepted,
          deduplicated: outcome.deduplicated,
          event_id: outcome.event_id,
          client: outcome.client,
        };
        return {
          content: [{ type: "text", text: JSON.stringify(structured) }],
          structuredContent: structured,
          isError: false,
        };
      },
    );
    return mcpServer;
  };

  const modernMcpHandler = createMcpHandler(
    (ctx) => {
      const client = ctx.authInfo?.clientId;
      if (!client) {
        throw new Error("Inbox MCP server requires an authenticated client context");
      }
      return createInboxMcpServer(client);
    },
    {
      legacy: "reject",
      responseMode: "json",
      maxRequestBodySize: MAX_BODY_BYTES,
      logger: {},
    },
  );

  const handleLegacyMcpPost = async (client: string, request: Request): Promise<Response> => {
    const body = await readBoundedJson(request);
    if (!body.ok) {
      return jsonResponse(
        { jsonrpc: "2.0", id: null, error: { code: -32700, message: body.error } },
        body.status,
      );
    }
    let parsedBody = body.value;
    if (
      typeof parsedBody === "object" &&
      parsedBody !== null &&
      !Array.isArray(parsedBody) &&
      (parsedBody as Record<string, unknown>).method === "initialize"
    ) {
      const rec = parsedBody as Record<string, unknown>;
      const params =
        typeof rec.params === "object" && rec.params !== null && !Array.isArray(rec.params)
          ? ({ ...(rec.params as Record<string, unknown>) } as Record<string, unknown>)
          : {};
      if (!params.clientInfo) {
        params.clientInfo = { name: client, version: "0.0.0" };
      }
      parsedBody = { ...rec, params };
    }

    const headers = new Headers(request.headers);
    const accept = (headers.get("accept") ?? "").toLowerCase();
    if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
      headers.set("accept", "application/json, text/event-stream");
    }
    const normalizedReq = new Request(request.url, {
      method: request.method,
      headers,
    });

    const mcpServer = createInboxMcpServer(client);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      maxRequestBodySize: MAX_BODY_BYTES,
    });
    await mcpServer.connect(transport);
    try {
      return await transport.handleRequest(normalizedReq, {
        authInfo: { token: "", clientId: client, scopes: [] },
        parsedBody,
      });
    } finally {
      await transport.close().catch(() => {});
      await mcpServer.close().catch(() => {});
    }
  };

  const handleMcpRequest = async (client: string, request: Request): Promise<Response> => {
    if (await isLegacyRequest(request)) {
      if (request.method === "POST") return handleLegacyMcpPost(client, request);
      if (request.method === "DELETE") {
        return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
      }
      return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST, DELETE" });
    }
    return modernMcpHandler.fetch(request, {
      authInfo: { token: "", clientId: client, scopes: [] },
    });
  };

  const server = Bun.serve({
    hostname: options.bind,
    port: options.port,
    idleTimeout: 255,
    async fetch(request) {
      const url = new URL(request.url);

      if (request.method === "GET" && url.pathname === "/healthz") {
        return jsonResponse({ ok: true }, 200);
      }

      if (
        request.method === "GET" &&
        (url.pathname === "/focus/herdr" || url.pathname === "/focus/herdr/")
      ) {
        return renderHerdrFocusFallbackPage(url);
      }

      // Opt-in Gotify adapter: POST /gotify/message
      if (url.pathname === "/gotify/message") {
        if (!adapters.gotify) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        if (request.method !== "POST") {
          return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST" });
        }
        const token = extractGotifyToken(request.headers, url, allowQueryToken);
        const client = authenticateToken(token, options.credentials);
        if (!client) {
          return jsonResponse(
            { error: "unauthorized", errorCode: 401, errorDescription: "invalid token" },
            401,
            { "WWW-Authenticate": "Bearer" },
          );
        }
        const body = await readBoundedText(request);
        if (!body.ok) {
          return jsonResponse({ error: body.error }, body.status);
        }
        const parsed = parseGotifyPayload(
          body.text,
          request.headers.get("content-type"),
          request.headers,
        );
        if (!parsed.ok) {
          return jsonResponse({ error: "invalid_event", message: parsed.error }, 400);
        }
        const outcome = ingestEvent(client, parsed.value.input);
        if (!outcome.ok) {
          return jsonResponse({ error: outcome.code, message: outcome.message }, outcome.status);
        }
        return jsonResponse(
          buildGotifyReceipt(outcome.event_id, outcome.created_at, parsed.value),
          200,
        );
      }

      // Opt-in ntfy adapter: POST/PUT /ntfy/:topic and root JSON publish POST/PUT /ntfy
      if (url.pathname === "/ntfy" || url.pathname.startsWith("/ntfy/")) {
        if (!adapters.ntfy) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        if (request.method !== "POST" && request.method !== "PUT") {
          return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST, PUT" });
        }
        const candidates = extractNtfyTokens(request.headers);
        let client: string | null = null;
        for (const candidate of candidates) {
          const matched = authenticateToken(candidate, options.credentials);
          if (matched) {
            client = matched;
            break;
          }
        }
        if (!client) {
          return jsonResponse({ error: "unauthorized" }, 401, {
            "WWW-Authenticate": 'Bearer, Basic realm="inbox"',
          });
        }
        const rawTopic = url.pathname.startsWith("/ntfy/")
          ? url.pathname.slice("/ntfy/".length)
          : "";
        if (rawTopic.length > 0 && (rawTopic.includes("/") || !isValidTopicSlug(rawTopic))) {
          return jsonResponse(
            { error: "invalid_topic", message: "Topic must match ^[a-zA-Z0-9._-]{1,64}$" },
            400,
          );
        }
        const body = await readBoundedText(request);
        if (!body.ok) {
          return jsonResponse({ error: body.error }, body.status);
        }
        const parsed = parseNtfyPayload(
          rawTopic,
          body.text,
          request.headers.get("content-type"),
          request.headers,
        );
        if (!parsed.ok) {
          return jsonResponse(
            {
              error: parsed.error === "invalid_topic" ? "invalid_topic" : "invalid_event",
              message: parsed.error,
            },
            400,
          );
        }
        const outcome = ingestEvent(client, parsed.value.input);
        if (!outcome.ok) {
          return jsonResponse({ error: outcome.code, message: outcome.message }, outcome.status);
        }
        return jsonResponse(
          buildNtfyReceipt(outcome.event_id, outcome.created_at, parsed.value.topic),
          200,
        );
      }

      // Opt-in Pushover adapter: POST /pushover/1/messages.json
      if (url.pathname === "/pushover/1/messages.json") {
        if (!adapters.pushover) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        if (request.method !== "POST") {
          return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST" });
        }
        const body = await readBoundedText(request);
        if (!body.ok) {
          return jsonResponse({ status: 0, errors: [body.error] }, body.status);
        }
        const rawParsed = parsePushoverRawBody(body.text, request.headers.get("content-type"));
        if (!rawParsed.ok) {
          return jsonResponse({ status: 0, errors: [rawParsed.error] }, 400);
        }
        const token = typeof rawParsed.value.token === "string" ? rawParsed.value.token : null;
        const client = authenticateToken(token, options.credentials);
        if (!client) {
          return jsonResponse({ status: 0, errors: ["application token is invalid"] }, 401);
        }
        const normalized = normalizePushoverPayload(rawParsed.value, request.headers);
        if (!normalized.ok) {
          return jsonResponse({ status: 0, errors: [normalized.error] }, 400);
        }
        const outcome = ingestEvent(client, normalized.value.input);
        if (!outcome.ok) {
          return jsonResponse(
            { status: 0, error: outcome.code, errors: [outcome.message] },
            outcome.status,
          );
        }
        return jsonResponse(buildPushoverReceipt(outcome.event_id), 200);
      }

      if (url.pathname === "/mcp") {
        const hostRejected = hostHeaderValidationResponse(request, allowedHostnames);
        if (hostRejected) return hostRejected;

        const originHeader = request.headers.get("origin");
        if (originHeader !== null) {
          if (originHeader.trim() === "") {
            return jsonResponse({ error: "invalid_origin" }, 403);
          }
          const originRejected = originValidationResponse(request, allowedOrigins);
          if (originRejected) return originRejected;
        }
      }

      const client = authenticateBearer(request.headers.get("authorization"), options.credentials);
      if (!client) {
        return jsonResponse({ error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
      }

      if (url.pathname === "/mcp") {
        return handleMcpRequest(client, request);
      }

      if (request.method === "GET" && url.pathname === "/v1/presence") {
        const snapshot = options.presence
          ? options.presence.getSnapshot()
          : { state: "away" as PresenceState, reporters: [] };
        const supervision = options.supervision?.getStatus();
        return jsonResponse(
          supervision
            ? {
                ...snapshot,
                mode: supervision.mode,
                mode_source: supervision.source,
                mode_expires_at: supervision.expiresAt,
              }
            : snapshot,
          200,
        );
      }

      if (request.method === "POST" && url.pathname === "/v1/presence") {
        if (!limiter.allow(client)) {
          return jsonResponse(
            { error: "rate_limited", message: "Rate limit exceeded for this client; retry later." },
            429,
          );
        }
        const body = await readBoundedJson(request);
        if (!body.ok) {
          return jsonResponse({ error: body.error }, body.status);
        }
        const parsed = PresenceReportSchema.safeParse(body.value);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          const field = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
          return jsonResponse(
            {
              error: "invalid_presence",
              message: `${field}${issue?.message ?? "Invalid presence payload"}`,
            },
            400,
          );
        }
        const result = options.presence
          ? options.presence.report(client, parsed.data)
          : {
              previousState: "away" as PresenceState,
              state: parsed.data.state,
              expiresAt: (options.now ?? Date.now)() + parsed.data.ttl_seconds * 1000,
            };
        return jsonResponse(
          {
            ok: true,
            client,
            reported_state: parsed.data.state,
            state: result.state,
            expires_at: result.expiresAt,
          },
          200,
        );
      }

      if (request.method === "POST" && url.pathname === "/v1/events") {
        const body = await readBoundedJson(request);
        if (!body.ok) {
          return jsonResponse({ error: body.error }, body.status);
        }
        let payload = body.value;
        if (typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
          const record = payload as Record<string, unknown>;
          if (record.kind === "presence") {
            const parsed = RelayPresenceEventInputSchema.safeParse(record);
            if (!parsed.success) {
              const issue = parsed.error.issues[0];
              const field = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
              return jsonResponse(
                {
                  error: "invalid_event",
                  message: `${field}${issue?.message ?? "Invalid presence payload"}`,
                },
                400,
              );
            }
            if (parsed.data.node_id !== client) {
              return jsonResponse(
                {
                  error: "node_id_mismatch",
                  message: "Payload node_id does not match authenticated client.",
                },
                403,
              );
            }
            if (!limiter.allow(client)) {
              return jsonResponse(
                {
                  error: "rate_limited",
                  message: "Rate limit exceeded for this client; retry later.",
                },
                429,
              );
            }
            const result = options.presence
              ? options.presence.report(client, {
                  state: parsed.data.state,
                  idle_seconds: parsed.data.idle_seconds,
                  ttl_seconds: parsed.data.ttl_seconds,
                })
              : {
                  previousState: "away" as PresenceState,
                  state: parsed.data.state,
                  expiresAt: (options.now ?? Date.now)() + parsed.data.ttl_seconds * 1000,
                };
            return jsonResponse(
              {
                accepted: true,
                deduplicated: false,
                client,
                reported_state: parsed.data.state,
                state: result.state,
                expires_at: result.expiresAt,
              },
              202,
            );
          }

          if (record.kind === "followup_candidate") {
            const parsed = RelayFollowupCandidateEventInputSchema.safeParse(record);
            if (!parsed.success) {
              const issue = parsed.error.issues[0];
              const field = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
              return jsonResponse(
                {
                  error: "invalid_event",
                  message: `${field}${issue?.message ?? "Invalid followup_candidate payload"}`,
                },
                400,
              );
            }
            if (parsed.data.node_id !== client) {
              return jsonResponse(
                {
                  error: "node_id_mismatch",
                  message: "Payload node_id does not match authenticated client.",
                },
                403,
              );
            }
            if (!limiter.allow(client)) {
              return jsonResponse(
                {
                  error: "rate_limited",
                  message: "Rate limit exceeded for this client; retry later.",
                },
                429,
              );
            }
            const deduplicated = options.recordFollowupIdempotencyKey
              ? !options.recordFollowupIdempotencyKey(client, parsed.data.idempotency_key)
              : false;
            if (!deduplicated && options.onFollowupCandidate) {
              void Promise.resolve(options.onFollowupCandidate(client, parsed.data)).catch(
                () => {},
              );
            }
            return jsonResponse(
              {
                accepted: true,
                deduplicated,
                client,
                anchor_key: parsed.data.anchor_key,
              },
              202,
            );
          }

          if (record.kind === "followup_sync") {
            const parsed = RelayFollowupSyncEventInputSchema.safeParse(record);
            if (!parsed.success) {
              const issue = parsed.error.issues[0];
              const field = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
              return jsonResponse(
                {
                  error: "invalid_event",
                  message: `${field}${issue?.message ?? "Invalid followup_sync payload"}`,
                },
                400,
              );
            }
            if (parsed.data.node_id !== client) {
              return jsonResponse(
                {
                  error: "node_id_mismatch",
                  message: "Payload node_id does not match authenticated client.",
                },
                403,
              );
            }
            if (!limiter.allow(client)) {
              return jsonResponse(
                {
                  error: "rate_limited",
                  message: "Rate limit exceeded for this client; retry later.",
                },
                429,
              );
            }
            const deduplicated = options.recordFollowupIdempotencyKey
              ? !options.recordFollowupIdempotencyKey(client, parsed.data.idempotency_key)
              : false;
            if (!deduplicated && options.onFollowupSync) {
              void Promise.resolve(options.onFollowupSync(client, parsed.data)).catch(() => {});
            }
            return jsonResponse(
              {
                accepted: true,
                deduplicated,
                client,
                source_kind: parsed.data.source_kind,
                source: parsed.data.source,
              },
              202,
            );
          }

          const mergedHerdr = mergeHerdrContext(record.herdr, request.headers);
          if (!mergedHerdr.ok) {
            return jsonResponse({ error: "invalid_event", message: mergedHerdr.error }, 400);
          }
          if (mergedHerdr.value) {
            payload = { ...record, herdr: mergedHerdr.value };
          }
        }
        const outcome = ingestEvent(client, payload);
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

      if (url.pathname === "/v1/broker/questions") {
        if (!options.questionBroker) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        if (request.method !== "POST") {
          return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST" });
        }
        if (!limiter.allow(client)) {
          return jsonResponse(
            { error: "rate_limited", message: "Rate limit exceeded for this client; retry later." },
            429,
          );
        }
        const body = await readBoundedJson(request);
        if (!body.ok) {
          return jsonResponse({ error: body.error }, body.status);
        }
        const parsed = PiBrokerQuestionRequestSchema.safeParse(body.value);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          const field = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
          return jsonResponse(
            {
              error: "invalid_request",
              message: `${field}${issue?.message ?? "Invalid broker question payload"}`,
            },
            400,
          );
        }
        let submitted: ReturnType<PiQuestionBroker["submit"]>;
        try {
          submitted = options.questionBroker.submit(client, parsed.data);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = /another client|different client/i.test(msg) ? 409 : 400;
          return jsonResponse(
            { error: status === 409 ? "conflict" : "invalid_request", message: msg },
            status,
          );
        }
        const rawWaitMs = Number(url.searchParams.get("wait_ms") ?? "0");
        if (Number.isFinite(rawWaitMs) && rawWaitMs > 0) {
          const clampedWaitMs = Math.min(Math.max(Math.trunc(rawWaitMs), 1), 55_000);
          const waited = await options.questionBroker.waitForResult(
            submitted.requestId,
            clampedWaitMs,
            request.signal,
          );
          if (waited) {
            return jsonResponse({ ok: true, ...waited }, 200);
          }
        }
        return jsonResponse(
          {
            ok: true,
            request_id: submitted.requestId,
            status: submitted.status,
            active_question_id: submitted.activeQuestionId,
            herdr_group_key: submitted.herdrGroupKey,
            due_at: submitted.dueAt,
            expires_at: submitted.expiresAt,
            deduplicated: submitted.deduplicated,
          },
          submitted.deduplicated ? 200 : 201,
        );
      }

      if (url.pathname.startsWith("/v1/broker/questions/")) {
        if (!options.questionBroker) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        const rawId = url.pathname.slice("/v1/broker/questions/".length);
        if (!rawId || rawId.includes("/") || !/^[A-Za-z0-9._:-]{1,64}$/.test(rawId)) {
          return jsonResponse({ error: "invalid_request", message: "Invalid request_id" }, 400);
        }
        const existing = options.questionBroker.get(rawId);
        if (!existing) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        if (existing.client !== client) {
          return jsonResponse({ error: "forbidden" }, 403);
        }

        if (request.method === "GET") {
          const rawWaitMs = Number(url.searchParams.get("wait_ms") ?? "0");
          const waitMs =
            Number.isFinite(rawWaitMs) && rawWaitMs > 0
              ? Math.min(Math.trunc(rawWaitMs), 55_000)
              : 0;
          const result = await options.questionBroker.waitForResult(rawId, waitMs, request.signal);
          if (!result) {
            return jsonResponse({ error: "not_found" }, 404);
          }
          return jsonResponse({ ok: true, ...result }, 200);
        }

        if (request.method === "DELETE") {
          let reason = url.searchParams.get("reason")?.trim() || undefined;
          if (!reason && (request.headers.get("content-type") ?? "").includes("application/json")) {
            const body = await readBoundedJson(request);
            if (body.ok && typeof body.value === "object" && body.value !== null) {
              const rawReason = (body.value as Record<string, unknown>).reason;
              if (typeof rawReason === "string" && rawReason.trim()) {
                reason = rawReason.trim().slice(0, 120);
              }
            }
          }
          const cancelled = await options.questionBroker.cancel(rawId, reason);
          if (!cancelled) {
            return jsonResponse({ error: "not_found" }, 404);
          }
          return jsonResponse({ ok: true, ...cancelled }, 200);
        }

        return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET, DELETE" });
      }

      const approvalRoute = /^\/v1\/broker\/approvals\/(claude|codex)(?:\/(.*))?$/.exec(
        url.pathname,
      );
      const approvalSource = approvalRoute?.[1] as PermissionRequestSource | undefined;
      const approvalRequestId = approvalRoute?.[2];

      if (approvalSource && approvalRequestId === undefined) {
        if (!options.approvalBroker) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        if (request.method !== "POST") {
          return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "POST" });
        }
        if (!limiter.allow(client)) {
          return jsonResponse(
            { error: "rate_limited", message: "Rate limit exceeded for this client; retry later." },
            429,
          );
        }
        const body = await readBoundedJson(request);
        if (!body.ok) {
          return jsonResponse({ error: body.error }, body.status);
        }
        const parsed = ClaudePermissionRequestSchema.safeParse(body.value);
        if (!parsed.success) {
          const issue = parsed.error.issues[0];
          const field = issue?.path?.length ? `${issue.path.join(".")}: ` : "";
          return jsonResponse(
            {
              error: "invalid_request",
              message: `${field}${issue?.message ?? "Invalid PermissionRequest payload"}`,
            },
            400,
          );
        }

        const isAsync =
          url.searchParams.get("async") === "true" || url.searchParams.get("wait_ms") === "0";
        const submitted = await options.approvalBroker.submit(client, {
          ...parsed.data,
          source: approvalSource,
        });

        if (submitted.status === "passthrough") {
          if (isAsync) {
            return jsonResponse({ ok: true, ...submitted }, 200);
          }
          return jsonResponse(formatPermissionHookOutput(submitted), 200);
        }

        if (submitted.status === "resolved") {
          const hookOutput = formatPermissionHookOutput(submitted.outcome);
          if (isAsync) {
            return jsonResponse(
              {
                ok: true,
                status: submitted.status,
                request_id: submitted.requestId,
                rule_id: submitted.ruleId,
                grant_id: submitted.grantId,
                decision: submitted.outcome.decision,
                hook_output: hookOutput,
              },
              200,
            );
          }
          return jsonResponse(hookOutput, 200);
        }

        if (isAsync) {
          return jsonResponse(
            {
              ok: true,
              status: submitted.status,
              request_id: submitted.requestId,
              approval_id: submitted.approvalId,
              action_hash: submitted.actionHash,
              expires_at: submitted.expiresAt,
            },
            201,
          );
        }

        const rawWaitMs = Number(url.searchParams.get("wait_ms") ?? "");
        const defaultWaitMs = Math.min(parsed.data.expires_in_seconds * 1000, 240_000);
        const waitMs =
          Number.isFinite(rawWaitMs) && rawWaitMs > 0
            ? Math.min(Math.trunc(rawWaitMs), 240_000)
            : defaultWaitMs;

        const outcome = await options.approvalBroker.waitForDecision(
          submitted.requestId,
          waitMs,
          request.signal,
        );
        if (outcome.status === "aborted") {
          options.approvalBroker.cancel(submitted.requestId, "caller_disconnected");
        }
        return jsonResponse(formatPermissionHookOutput(outcome), 200);
      }

      if (approvalSource && approvalRequestId !== undefined) {
        if (!options.approvalBroker) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        const rawId = approvalRequestId;
        if (!rawId || rawId.includes("/") || !/^[A-Za-z0-9._:-]{1,64}$/.test(rawId)) {
          return jsonResponse({ error: "invalid_request", message: "Invalid request_id" }, 400);
        }
        const existing = options.approvalBroker.get(rawId);
        if (!existing || existing.source !== approvalSource) {
          return jsonResponse({ error: "not_found" }, 404);
        }
        if (existing.client !== client) {
          return jsonResponse({ error: "forbidden" }, 403);
        }

        if (request.method === "GET") {
          const rawWaitMs = Number(url.searchParams.get("wait_ms") ?? "0");
          if (Number.isFinite(rawWaitMs) && rawWaitMs > 0) {
            const waitMs = Math.min(Math.trunc(rawWaitMs), 240_000);
            const outcome = await options.approvalBroker.waitForDecision(
              rawId,
              waitMs,
              request.signal,
            );
            return jsonResponse(
              { ok: true, ...outcome, hook_output: formatPermissionHookOutput(outcome) },
              200,
            );
          }
          return jsonResponse({ ok: true, record: existing }, 200);
        }

        if (request.method === "DELETE") {
          let reason = url.searchParams.get("reason")?.trim() || undefined;
          if (!reason && (request.headers.get("content-type") ?? "").includes("application/json")) {
            const body = await readBoundedJson(request);
            if (body.ok && typeof body.value === "object" && body.value !== null) {
              const rawReason = (body.value as Record<string, unknown>).reason;
              if (typeof rawReason === "string" && rawReason.trim()) {
                reason = rawReason.trim().slice(0, 120);
              }
            }
          }
          const cancelled = options.approvalBroker.cancel(rawId, reason);
          if (!cancelled) {
            return jsonResponse({ error: "not_found" }, 404);
          }
          return jsonResponse(
            { ok: true, ...cancelled, hook_output: formatPermissionHookOutput(cancelled) },
            200,
          );
        }

        return jsonResponse({ error: "method_not_allowed" }, 405, { Allow: "GET, DELETE" });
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
      await modernMcpHandler.close();
      await server.stop(false);
    },
  };
}
