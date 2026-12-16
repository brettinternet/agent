import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import { type FileHandle, lstat, mkdir, open, realpath, rename } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import type { McpAuthConfig, McpServerConfig } from "../config.ts";

const MAX_AUTH_FILE_BYTES = 256 * 1024;
const MAX_OAUTH_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_OAUTH_TIMEOUT_MS = 15_000;
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000;
const REFRESH_SKEW_MS = 60_000;

export type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

const McpOAuthCredentialSchema = z.object({
  type: z.literal("oauth"),
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  expiresAt: z.number().finite().optional(),
  tokenType: z.string().min(1).optional(),
  scope: z.string().optional(),
  clientId: z.string().min(1),
  clientSecret: z.string().min(1).optional(),
  tokenEndpoint: z.string().min(1),
  resource: z.string().min(1).optional(),
  updatedAt: z.number().finite(),
});

const McpBearerCredentialSchema = z.object({
  type: z.literal("bearer"),
  token: z.string().min(1),
  updatedAt: z.number().finite(),
});

const McpHeadersCredentialSchema = z.object({
  type: z.literal("headers"),
  headers: z.record(z.string().min(1), z.string()),
  updatedAt: z.number().finite(),
});

const McpEnvCredentialSchema = z.object({
  type: z.literal("env"),
  env: z.record(z.string().min(1), z.string()),
  updatedAt: z.number().finite(),
});

export const McpAuthRecordSchema = z.discriminatedUnion("type", [
  McpOAuthCredentialSchema,
  McpBearerCredentialSchema,
  McpHeadersCredentialSchema,
  McpEnvCredentialSchema,
]);

export type McpOAuthCredential = z.infer<typeof McpOAuthCredentialSchema>;
export type McpBearerCredential = z.infer<typeof McpBearerCredentialSchema>;
export type McpHeadersCredential = z.infer<typeof McpHeadersCredentialSchema>;
export type McpEnvCredential = z.infer<typeof McpEnvCredentialSchema>;
export type McpAuthRecord = z.infer<typeof McpAuthRecordSchema>;

export const McpAuthFileSchema = z.object({
  version: z.literal(1),
  servers: z.record(z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/), McpAuthRecordSchema),
});

export type McpAuthFile = z.infer<typeof McpAuthFileSchema>;

export interface McpAuthSummary {
  serverName: string;
  type: McpAuthRecord["type"];
  expiresAt?: number;
  hasRefreshToken?: boolean;
  headerNames?: string[];
  envNames?: string[];
  updatedAt: number;
}

export interface McpAuthStore {
  get(serverName: string): Promise<McpAuthRecord | undefined>;
  list(): Promise<McpAuthSummary[]>;
  set(serverName: string, record: McpAuthRecord): Promise<void>;
  modify(
    serverName: string,
    update: (
      current: McpAuthRecord | undefined,
    ) => Promise<McpAuthRecord | undefined> | McpAuthRecord | undefined,
  ): Promise<McpAuthRecord | undefined>;
  delete(serverName: string): Promise<void>;
  close(): Promise<void>;
}

function summarizeRecord(serverName: string, record: McpAuthRecord): McpAuthSummary {
  if (record.type === "oauth") {
    return {
      serverName,
      type: "oauth",
      expiresAt: record.expiresAt,
      hasRefreshToken: Boolean(record.refreshToken),
      updatedAt: record.updatedAt,
    };
  }
  if (record.type === "headers") {
    return {
      serverName,
      type: "headers",
      headerNames: Object.keys(record.headers),
      updatedAt: record.updatedAt,
    };
  }
  if (record.type === "env") {
    return {
      serverName,
      type: "env",
      envNames: Object.keys(record.env),
      updatedAt: record.updatedAt,
    };
  }
  return {
    serverName,
    type: "bearer",
    updatedAt: record.updatedAt,
  };
}

async function assertPrivateStateDir(directory: string, createIfMissing: boolean): Promise<string> {
  const resolved = resolve(directory);
  if (createIfMissing) {
    await mkdir(resolved, { recursive: true, mode: 0o700 });
  }
  const info = await lstat(resolved);
  const uid = process.getuid?.();
  const canonicalParent = await realpath(dirname(resolved));
  const canonicalSelf = await realpath(resolved);
  if (
    !info.isDirectory() ||
    info.isSymbolicLink() ||
    (uid !== undefined && info.uid !== uid) ||
    (info.mode & 0o077) !== 0 ||
    canonicalSelf !== join(canonicalParent, basename(resolved))
  ) {
    throw new Error("State directory must be owner-only and not a symlink");
  }
  return canonicalSelf;
}

async function readAuthFile(path: string): Promise<McpAuthFile> {
  let file: FileHandle;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { version: 1, servers: {} };
    }
    throw error;
  }
  try {
    const info = await file.stat();
    const uid = process.getuid?.();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      (uid !== undefined && info.uid !== uid) ||
      (info.mode & 0o077) !== 0 ||
      info.size > MAX_AUTH_FILE_BYTES
    ) {
      throw new Error("Unsafe MCP auth credential file");
    }
    const raw = await file.readFile("utf8");
    const parsed = JSON.parse(raw) as unknown;
    return McpAuthFileSchema.parse(parsed);
  } finally {
    await file.close();
  }
}

async function writeAuthFile(path: string, data: McpAuthFile): Promise<void> {
  const validated = McpAuthFileSchema.parse(data);
  const encoded = `${JSON.stringify(validated, null, 2)}\n`;
  if (Buffer.byteLength(encoded) > MAX_AUTH_FILE_BYTES) {
    throw new Error("MCP auth credential file exceeds maximum size");
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  const file = await open(temporary, "wx", 0o600);
  try {
    await file.writeFile(encoded);
    await file.sync();
  } finally {
    await file.close();
  }
  await rename(temporary, path);
}

/**
 * Owner-only credential store at `<stateDir>/mcp-auth.json` (0600, atomic rename).
 * Safe to use from both the daemon and interactive CLI commands (`task mcp:login`).
 */
export function openMcpAuthStore(directory: string): McpAuthStore {
  const resolvedDir = resolve(directory);
  const path = join(resolvedDir, "mcp-auth.json");
  let tail: Promise<unknown> = Promise.resolve();
  let closed = false;

  function serial<T>(operation: () => Promise<T>): Promise<T> {
    if (closed) return Promise.reject(new Error("MCP auth store is closed"));
    const next = tail.then(operation);
    tail = next.catch(() => {});
    return next;
  }

  return {
    get: (serverName) =>
      serial(async () => {
        try {
          await assertPrivateStateDir(resolvedDir, false);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
          throw error;
        }
        const file = await readAuthFile(path);
        return file.servers[serverName];
      }),
    list: () =>
      serial(async () => {
        try {
          await assertPrivateStateDir(resolvedDir, false);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
          throw error;
        }
        const file = await readAuthFile(path);
        return Object.entries(file.servers).map(([name, record]) => summarizeRecord(name, record));
      }),
    set: (serverName, record) =>
      serial(async () => {
        await assertPrivateStateDir(resolvedDir, true);
        const file = await readAuthFile(path);
        file.servers[serverName] = McpAuthRecordSchema.parse(record);
        await writeAuthFile(path, file);
      }),
    modify: (serverName, update) =>
      serial(async () => {
        await assertPrivateStateDir(resolvedDir, true);
        const file = await readAuthFile(path);
        const current = file.servers[serverName];
        const next = await update(current);
        if (next === undefined) {
          if (serverName in file.servers) {
            delete file.servers[serverName];
            await writeAuthFile(path, file);
          }
          return undefined;
        }
        const parsed = McpAuthRecordSchema.parse(next);
        file.servers[serverName] = parsed;
        await writeAuthFile(path, file);
        return parsed;
      }),
    delete: (serverName) =>
      serial(async () => {
        try {
          await assertPrivateStateDir(resolvedDir, false);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
          throw error;
        }
        const file = await readAuthFile(path);
        if (serverName in file.servers) {
          delete file.servers[serverName];
          await writeAuthFile(path, file);
        }
      }),
    async close() {
      closed = true;
      await tail;
    },
  };
}

/** Read-only inspection for `doctor` and `mcp:status` without creating files or exposing secrets. */
export async function inspectMcpAuthStore(
  directory: string,
): Promise<{ ok: true; summaries: Map<string, McpAuthSummary> } | { ok: false; error: string }> {
  try {
    const resolvedDir = resolve(directory);
    try {
      await assertPrivateStateDir(resolvedDir, false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { ok: true, summaries: new Map() };
      }
      throw error;
    }
    const file = await readAuthFile(join(resolvedDir, "mcp-auth.json"));
    const summaries = new Map<string, McpAuthSummary>();
    for (const [name, record] of Object.entries(file.servers)) {
      summaries.set(name, summarizeRecord(name, record));
    }
    return { ok: true, summaries };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

// --- OAuth 2.1 + PKCE + Discovery (RFC 9728 / RFC 8414 / RFC 7591) ---

function base64Url(buf: Uint8Array): string {
  return Buffer.from(buf).toString("base64url");
}

export function generatePkcePair(): { verifier: string; challenge: string } {
  const verifier = base64Url(randomBytes(32));
  const challenge = base64Url(createHash("sha256").update(verifier).digest());
  return { verifier, challenge };
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

export function assertSafeOAuthUrl(rawUrl: string, allowInsecureLocal: boolean): URL {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("Invalid OAuth endpoint URL");
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Unsupported OAuth URL protocol: ${url.protocol}`);
  }
  if (url.username || url.password) {
    throw new Error("OAuth endpoint URL must not contain embedded credentials");
  }
  if (url.protocol === "http:" && !isLoopbackHost(url.hostname) && !allowInsecureLocal) {
    throw new Error(`Refusing non-HTTPS OAuth endpoint: ${url.origin}`);
  }
  return url;
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const contentLength = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`Response exceeded ${maxBytes} byte limit`);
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
        throw new Error(`Response exceeded ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function fetchJsonObject(
  url: string,
  fetchImpl: FetchFn,
  init: RequestInit = {},
): Promise<{
  status: number;
  ok: boolean;
  headers: Headers;
  json: Record<string, unknown> | null;
}> {
  const res = await fetchImpl(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(DEFAULT_OAUTH_TIMEOUT_MS),
  });
  let json: Record<string, unknown> | null = null;
  try {
    const text = await readBoundedText(res, MAX_OAUTH_RESPONSE_BYTES);
    if (text.trim()) {
      const parsed = JSON.parse(text) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        json = parsed as Record<string, unknown>;
      }
    }
  } catch {
    json = null;
  }
  return { status: res.status, ok: res.ok, headers: res.headers, json };
}

function parseWwwAuthenticateResourceMetadata(header: string | null): string | null {
  if (!header) return null;
  const match = /resource_metadata="([^"]+)"/i.exec(header);
  return match?.[1] ?? null;
}

export interface DiscoveredOAuthMetadata {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint?: string;
  scopesSupported?: string[];
  resource?: string;
}

export async function discoverOAuthMetadata(
  serverUrl: string,
  auth: Extract<McpAuthConfig, { type: "oauth" }>,
  options: { allowInsecureLocal?: boolean; fetchImpl?: FetchFn } = {},
): Promise<DiscoveredOAuthMetadata> {
  const allowInsecureLocal = options.allowInsecureLocal ?? false;
  const fetchImpl = options.fetchImpl ?? fetch;

  if (auth.authorization_url && auth.token_url) {
    assertSafeOAuthUrl(auth.authorization_url, allowInsecureLocal);
    assertSafeOAuthUrl(auth.token_url, allowInsecureLocal);
    if (auth.registration_url) {
      assertSafeOAuthUrl(auth.registration_url, allowInsecureLocal);
    }
    return {
      authorizationEndpoint: auth.authorization_url,
      tokenEndpoint: auth.token_url,
      registrationEndpoint: auth.registration_url,
    };
  }

  const parsedServer = assertSafeOAuthUrl(serverUrl, allowInsecureLocal);
  const trimmedPath = parsedServer.pathname.replace(/\/+$/, "");

  // 1. Discover RFC 9728 Protected Resource Metadata (prefer WWW-Authenticate hint if present)
  const prmCandidates: string[] = [];
  try {
    const probe = await fetchImpl(parsedServer.href, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "agent", version: "0.1.0" },
        },
      }),
      signal: AbortSignal.timeout(DEFAULT_OAUTH_TIMEOUT_MS),
    });
    const hinted = parseWwwAuthenticateResourceMetadata(probe.headers.get("www-authenticate"));
    if (hinted) {
      try {
        prmCandidates.push(assertSafeOAuthUrl(hinted, allowInsecureLocal).href);
      } catch {
        // Ignore unsafe hinted URL
      }
    }
    // Drain/cancel body to avoid leaking connection
    await probe.body?.cancel().catch(() => {});
  } catch {
    // Proceed directly to standard well-known endpoints
  }

  if (trimmedPath && trimmedPath !== "/") {
    prmCandidates.push(`${parsedServer.origin}/.well-known/oauth-protected-resource${trimmedPath}`);
  }
  prmCandidates.push(`${parsedServer.origin}/.well-known/oauth-protected-resource`);

  let authServerBase = parsedServer.origin;
  let resource: string | undefined;
  let scopesSupported: string[] | undefined;

  for (const candidate of [...new Set(prmCandidates)]) {
    try {
      const res = await fetchJsonObject(candidate, fetchImpl, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok || !res.json) continue;
      const servers = res.json.authorization_servers;
      if (Array.isArray(servers) && typeof servers[0] === "string") {
        authServerBase = assertSafeOAuthUrl(servers[0], allowInsecureLocal).href;
      }
      if (typeof res.json.resource === "string" && res.json.resource.trim()) {
        resource = res.json.resource.trim();
      }
      if (Array.isArray(res.json.scopes_supported)) {
        scopesSupported = res.json.scopes_supported.filter(
          (s): s is string => typeof s === "string" && s.length > 0,
        );
      }
      break;
    } catch {
      // Try next candidate
    }
  }

  // 2. Discover RFC 8414 Authorization Server Metadata (with OIDC fallback)
  const issuerUrl = assertSafeOAuthUrl(authServerBase, allowInsecureLocal);
  const issuerPath = issuerUrl.pathname.replace(/\/+$/, "");
  const asCandidates =
    issuerPath && issuerPath !== "/"
      ? [
          `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`,
          `${issuerUrl.origin}/.well-known/openid-configuration${issuerPath}`,
          `${issuerUrl.origin}${issuerPath}/.well-known/openid-configuration`,
          `${issuerUrl.origin}/.well-known/oauth-authorization-server`,
        ]
      : [
          `${issuerUrl.origin}/.well-known/oauth-authorization-server`,
          `${issuerUrl.origin}/.well-known/openid-configuration`,
        ];

  for (const candidate of [...new Set(asCandidates)]) {
    try {
      const res = await fetchJsonObject(candidate, fetchImpl, {
        headers: { Accept: "application/json" },
      });
      if (!res.ok || !res.json) continue;
      const authorizationEndpoint =
        auth.authorization_url ??
        (typeof res.json.authorization_endpoint === "string"
          ? res.json.authorization_endpoint
          : undefined);
      const tokenEndpoint =
        auth.token_url ??
        (typeof res.json.token_endpoint === "string" ? res.json.token_endpoint : undefined);
      if (!authorizationEndpoint || !tokenEndpoint) continue;

      const methods = res.json.code_challenge_methods_supported;
      if (Array.isArray(methods) && !methods.includes("S256")) {
        throw new Error("Authorization server does not support PKCE S256");
      }

      assertSafeOAuthUrl(authorizationEndpoint, allowInsecureLocal);
      assertSafeOAuthUrl(tokenEndpoint, allowInsecureLocal);

      const registrationEndpoint =
        auth.registration_url ??
        (typeof res.json.registration_endpoint === "string"
          ? res.json.registration_endpoint
          : undefined);
      if (registrationEndpoint) {
        assertSafeOAuthUrl(registrationEndpoint, allowInsecureLocal);
      }

      if (!scopesSupported && Array.isArray(res.json.scopes_supported)) {
        scopesSupported = res.json.scopes_supported.filter(
          (s): s is string => typeof s === "string" && s.length > 0,
        );
      }

      return {
        authorizationEndpoint,
        tokenEndpoint,
        registrationEndpoint,
        scopesSupported,
        resource,
      };
    } catch (error) {
      if (error instanceof Error && error.message.includes("PKCE S256")) {
        throw error;
      }
      // Try next candidate
    }
  }

  throw new Error(
    "Could not discover OAuth metadata for MCP server; configure auth.authorization_url and auth.token_url explicitly",
  );
}

async function registerDynamicClient(
  registrationEndpoint: string,
  redirectUri: string,
  fetchImpl: FetchFn,
): Promise<{ clientId: string; clientSecret?: string }> {
  const res = await fetchJsonObject(registrationEndpoint, fetchImpl, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
    },
    body: JSON.stringify({
      client_name: "agent-mcp-client",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
  });
  if (!res.ok || !res.json || typeof res.json.client_id !== "string" || !res.json.client_id) {
    const oauthErr = typeof res.json?.error === "string" ? ` (${res.json.error})` : "";
    throw new Error(`OAuth dynamic client registration failed (HTTP ${res.status}${oauthErr})`);
  }
  return {
    clientId: res.json.client_id,
    clientSecret:
      typeof res.json.client_secret === "string" && res.json.client_secret
        ? res.json.client_secret
        : undefined,
  };
}

function parseTokenResponse(
  res: { status: number; ok: boolean; json: Record<string, unknown> | null },
  now: number,
  context: string,
): {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  tokenType?: string;
  scope?: string;
} {
  if (!res.ok || !res.json || typeof res.json.access_token !== "string" || !res.json.access_token) {
    const oauthErr = typeof res.json?.error === "string" ? `: ${res.json.error}` : "";
    throw new Error(`${context} failed (HTTP ${res.status}${oauthErr})`);
  }
  const expiresIn =
    typeof res.json.expires_in === "number" && Number.isFinite(res.json.expires_in)
      ? res.json.expires_in
      : undefined;
  return {
    accessToken: res.json.access_token,
    refreshToken:
      typeof res.json.refresh_token === "string" && res.json.refresh_token
        ? res.json.refresh_token
        : undefined,
    expiresAt: expiresIn !== undefined && expiresIn > 0 ? now + expiresIn * 1000 : undefined,
    tokenType:
      typeof res.json.token_type === "string" && res.json.token_type
        ? res.json.token_type
        : undefined,
    scope: typeof res.json.scope === "string" ? res.json.scope : undefined,
  };
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export interface OAuthLoginOptions {
  env?: Record<string, string | undefined>;
  fetchImpl?: FetchFn;
  now?: () => number;
  signal?: AbortSignal;
  timeoutMs?: number;
  onAuthorizeUrl: (authorizeUrl: string) => void | Promise<void>;
}

const CALLBACK_SUCCESS_HTML =
  "<!doctype html><html><body><h2>Authorization complete</h2><p>You can close this window and return to the terminal.</p></body></html>";
const CALLBACK_ERROR_HTML =
  "<!doctype html><html><body><h2>Authorization failed</h2><p>Return to the terminal for details.</p></body></html>";

/**
 * Runs an interactive OAuth 2.1 + PKCE loopback login flow for an HTTP MCP server
 * and persists the resulting tokens into `.state/mcp-auth.json`.
 */
export async function loginOAuthMcpServer(
  serverName: string,
  config: McpServerConfig,
  authStore: McpAuthStore,
  options: OAuthLoginOptions,
): Promise<McpOAuthCredential> {
  if (config.transport !== "http" || !config.url || config.auth.type !== "oauth") {
    throw new Error(`MCP server "${serverName}" is not configured for HTTP OAuth`);
  }
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowFn = options.now ?? Date.now;
  const authCfg = config.auth;
  const allowInsecureLocal = config.allow_insecure_local;

  const metadata = await discoverOAuthMetadata(config.url, authCfg, {
    allowInsecureLocal,
    fetchImpl,
  });

  const { verifier, challenge } = generatePkcePair();
  const expectedState = base64Url(randomBytes(24));

  let resolveCode!: (code: string) => void;
  let rejectCode!: (error: Error) => void;
  const codePromise = new Promise<string>((resolveFn, rejectFn) => {
    resolveCode = resolveFn;
    rejectCode = rejectFn;
  });

  const callbackServer = Bun.serve({
    hostname: "127.0.0.1",
    port: authCfg.callback_port ?? 0,
    fetch(req) {
      const reqUrl = new URL(req.url);
      if (reqUrl.pathname !== "/callback") {
        return new Response("Not found", { status: 404 });
      }
      const err = reqUrl.searchParams.get("error");
      if (err) {
        rejectCode(new Error(`OAuth authorization rejected: ${err}`));
        return new Response(CALLBACK_ERROR_HTML, {
          status: 400,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      const state = reqUrl.searchParams.get("state") ?? "";
      const code = reqUrl.searchParams.get("code") ?? "";
      if (!state || !constantTimeEquals(state, expectedState)) {
        rejectCode(new Error("OAuth callback state mismatch"));
        return new Response(CALLBACK_ERROR_HTML, {
          status: 400,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      if (!code) {
        rejectCode(new Error("OAuth callback missing authorization code"));
        return new Response(CALLBACK_ERROR_HTML, {
          status: 400,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        });
      }
      resolveCode(code);
      return new Response(CALLBACK_SUCCESS_HTML, {
        status: 200,
        headers: { "Content-Type": "text/html; charset=utf-8" },
      });
    },
  });

  const timeoutMs = options.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onAbort = () => rejectCode(new Error("OAuth login cancelled"));

  try {
    const redirectUri = `http://127.0.0.1:${callbackServer.port}/callback`;

    // Resolve client credentials (configured -> DCR)
    let clientId =
      authCfg.client_id ?? (authCfg.client_id_env ? env[authCfg.client_id_env]?.trim() : undefined);
    let clientSecret = authCfg.client_secret_env
      ? env[authCfg.client_secret_env]?.trim() || undefined
      : undefined;

    if (!clientId) {
      if (!metadata.registrationEndpoint) {
        throw new Error(
          `MCP server "${serverName}" does not advertise dynamic client registration; configure auth.client_id or auth.client_id_env`,
        );
      }
      const registered = await registerDynamicClient(
        metadata.registrationEndpoint,
        redirectUri,
        fetchImpl,
      );
      clientId = registered.clientId;
      clientSecret = registered.clientSecret ?? clientSecret;
    }

    const authUrl = new URL(metadata.authorizationEndpoint);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", clientId);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", expectedState);
    const scopes =
      authCfg.scopes.length > 0 ? authCfg.scopes : (metadata.scopesSupported ?? []).slice(0, 16);
    if (scopes.length > 0) {
      authUrl.searchParams.set("scope", scopes.join(" "));
    }
    if (metadata.resource) {
      authUrl.searchParams.set("resource", metadata.resource);
    }

    timer = setTimeout(() => {
      rejectCode(new Error(`OAuth login timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    options.signal?.addEventListener("abort", onAbort, { once: true });

    await options.onAuthorizeUrl(authUrl.href);
    const code = await codePromise;

    const form = new URLSearchParams();
    form.set("grant_type", "authorization_code");
    form.set("code", code);
    form.set("redirect_uri", redirectUri);
    form.set("client_id", clientId);
    form.set("code_verifier", verifier);
    if (clientSecret) {
      form.set("client_secret", clientSecret);
    }
    if (metadata.resource) {
      form.set("resource", metadata.resource);
    }

    const tokenRes = await fetchJsonObject(metadata.tokenEndpoint, fetchImpl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: form.toString(),
    });
    const now = nowFn();
    const parsed = parseTokenResponse(tokenRes, now, "OAuth token exchange");
    const credential: McpOAuthCredential = {
      type: "oauth",
      accessToken: parsed.accessToken,
      refreshToken: parsed.refreshToken,
      expiresAt: parsed.expiresAt,
      tokenType: parsed.tokenType,
      scope: parsed.scope,
      clientId,
      clientSecret,
      tokenEndpoint: metadata.tokenEndpoint,
      resource: metadata.resource,
      updatedAt: now,
    };
    await authStore.set(serverName, credential);
    return credential;
  } finally {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    await callbackServer.stop(true);
  }
}

const inFlightRefreshes = new Map<string, Promise<McpOAuthCredential>>();

export function isOAuthCredentialExpiring(
  cred: McpOAuthCredential,
  now: number = Date.now(),
  skewMs: number = REFRESH_SKEW_MS,
): boolean {
  return cred.expiresAt !== undefined && cred.expiresAt <= now + skewMs;
}

/**
 * Refreshes an OAuth credential atomically, coalescing concurrent refresh attempts per server.
 */
export function refreshOAuthCredential(
  serverName: string,
  authStore: McpAuthStore,
  options: {
    allowInsecureLocal?: boolean;
    fetchImpl?: FetchFn;
    now?: () => number;
    force?: boolean;
  } = {},
): Promise<McpOAuthCredential> {
  const inflightKey = serverName;
  const existing = inFlightRefreshes.get(inflightKey);
  if (existing) return existing;

  const fetchImpl = options.fetchImpl ?? fetch;
  const nowFn = options.now ?? Date.now;
  const allowInsecureLocal = options.allowInsecureLocal ?? false;

  const task = (async (): Promise<McpOAuthCredential> => {
    const updated = await authStore.modify(serverName, async (current) => {
      if (current?.type !== "oauth") {
        throw new Error(
          `MCP server "${serverName}" has no OAuth credentials; run \`task mcp:login -- ${serverName}\``,
        );
      }
      const now = nowFn();
      if (!options.force && !isOAuthCredentialExpiring(current, now)) {
        return current;
      }
      if (!current.refreshToken) {
        throw new Error(
          `OAuth token for MCP server "${serverName}" expired and has no refresh token; run \`task mcp:login -- ${serverName}\``,
        );
      }
      assertSafeOAuthUrl(current.tokenEndpoint, allowInsecureLocal);

      const form = new URLSearchParams();
      form.set("grant_type", "refresh_token");
      form.set("refresh_token", current.refreshToken);
      form.set("client_id", current.clientId);
      if (current.clientSecret) {
        form.set("client_secret", current.clientSecret);
      }
      if (current.resource) {
        form.set("resource", current.resource);
      }

      const tokenRes = await fetchJsonObject(current.tokenEndpoint, fetchImpl, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body: form.toString(),
      });
      const refreshedAt = nowFn();
      const parsed = parseTokenResponse(tokenRes, refreshedAt, `OAuth refresh for "${serverName}"`);
      return {
        ...current,
        accessToken: parsed.accessToken,
        refreshToken: parsed.refreshToken ?? current.refreshToken,
        expiresAt: parsed.expiresAt,
        tokenType: parsed.tokenType ?? current.tokenType,
        scope: parsed.scope ?? current.scope,
        updatedAt: refreshedAt,
      };
    });

    if (updated?.type !== "oauth") {
      throw new Error(`Failed to refresh OAuth credentials for MCP server "${serverName}"`);
    }
    return updated;
  })();

  inFlightRefreshes.set(inflightKey, task);
  void task.finally(() => {
    if (inFlightRefreshes.get(inflightKey) === task) {
      inFlightRefreshes.delete(inflightKey);
    }
  });
  return task;
}
