import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { redactLogText } from "../logs.ts";
import { type DnsResolver, type FetchFn, isPrivateIp } from "../web/tools.ts";

export type { DnsResolver, FetchFn };

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
  "instance-data.ec2.internal",
]);

const AUTH_HEADER_RE =
  /\b(X-Auth-Token\s*:\s*|X-Plex-Token\s*:\s*|X-Api-Key\s*:\s*|Authorization\s*:\s*(?:(?:Token|Bearer|Basic)\s+)?)([^\s,"';]+)/gi;
const BASIC_AUTH_RE = /\bBasic\s+[A-Za-z0-9+/=]{6,}\b/gi;
const TOKEN_SCHEME_RE = /\bToken\s+[A-Za-z0-9._~+/=-]{6,}\b/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
const URL_CREDENTIALS_RE = /\b(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:X-Plex-Token|access_token|token|api_key|apikey|auth|password|secret)=)([^&\s"']+)/gi;
const SENSITIVE_ENV_ASSIGN_RE =
  /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH)[A-Z0-9_]*)=([^\s,"';]+)/gi;
const SENSITIVE_HOST_PATH_RE =
  /(?:\/(?:Users|home|root|etc|var\/lib|proc|sys|private\/etc|Library\/Application Support)\/[^\s"',)}\]]+|[A-Za-z]:\\(?:Users|Windows)\\[^\s"',)}\]]+)/g;

export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  return host === "127.0.0.1" || host === "::1" || host === "localhost";
}

function isBlockedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a = 0, b = 0, c = 0, d = 0] = parts;
  if (a === 0) return true; // Unspecified 0.0.0.0/8
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata (IMDS)
  if (a === 100 && b === 100 && c === 100 && d === 200) return true; // Cloud metadata
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

function isBlockedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase().split("%")[0] ?? "";
  if (normalized === "::") return true;
  if (normalized === "fd00:ec2::254") return true; // AWS IPv6 IMDS
  if (normalized.startsWith("::ffff:")) {
    const mapped = normalized.slice("::ffff:".length);
    if (isIP(mapped) === 4) return isBlockedIpv4(mapped);
  }
  const firstHextet = normalized.split(":")[0] ?? "";
  const first = Number.parseInt(firstHextet || "0", 16);
  if (Number.isNaN(first)) return true;
  if ((first & 0xffc0) === 0xfe80) return true; // Link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return true; // Multicast ff00::/8
  return false;
}

/** Returns true if an IP is cloud metadata, link-local, unspecified, or multicast/reserved. */
export function isBlockedIntegrationIp(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return isBlockedIpv4(ip);
  if (family === 6) return isBlockedIpv6(ip);
  return true;
}

/** Synchronous SSRF-safe validation for integration HTTP endpoint base URLs. Returns an error or null. */
export function validateHomelabEndpointUrl(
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
  if (parsed.search || parsed.hash) {
    return `${label} must not contain query parameters or fragments`;
  }
  const rawAfterScheme = rawUrl.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]*/, "");
  if (
    /(?:^|\/)\.\.(?:\/|$)/.test(rawAfterScheme) ||
    rawAfterScheme.includes("//") ||
    parsed.pathname.includes("..")
  ) {
    return `${label} must not contain path traversal segments`;
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) {
    return `${label} must specify a hostname`;
  }
  if (BLOCKED_METADATA_HOSTS.has(host)) {
    return `${label} blocks metadata host: ${host}`;
  }

  if (isIP(host) !== 0) {
    if (isBlockedIntegrationIp(host)) {
      return `${label} blocks link-local/metadata/reserved IP: ${host}`;
    }
    if (parsed.protocol === "http:" && !isLoopbackHost(host)) {
      if (!allowInsecureLocal) {
        return `${label} using http:// requires loopback or allow_insecure_local: true`;
      }
      if (!isPrivateIp(host)) {
        return `${label} using http:// is restricted to loopback or private LAN/tailnet IPs`;
      }
    }
  } else if (parsed.protocol === "http:" && !isLoopbackHost(host) && !allowInsecureLocal) {
    return `${label} using http:// requires loopback or allow_insecure_local: true`;
  }

  return null;
}

/** Request-time SSRF guard including DNS rebinding checks against metadata/reserved/public HTTP IPs. */
export async function assertSafeHomelabUrl(
  rawUrl: string,
  options: { allowInsecureLocal: boolean; label: string; resolveDns?: DnsResolver },
): Promise<URL> {
  const syncError = validateHomelabEndpointUrl(rawUrl, options.allowInsecureLocal, options.label);
  if (syncError) {
    throw new Error(syncError);
  }
  const url = new URL(rawUrl);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");

  if (isIP(host) !== 0) {
    return url;
  }

  const resolveDns = options.resolveDns ?? ((h) => lookup(h, { all: true }));
  const records = await resolveDns(host);
  if (records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${options.label} host: ${host}`);
  }
  for (const record of records) {
    if (isBlockedIntegrationIp(record.address)) {
      throw new Error(`Blocked ${options.label} host ${host} resolving to metadata/reserved IP`);
    }
    if (url.protocol === "http:" && !isLoopbackHost(host) && !isPrivateIp(record.address)) {
      throw new Error(
        `Blocked plaintext http:// ${options.label} host ${host} resolving to public IP`,
      );
    }
  }
  return url;
}

export interface RedactSecretTextOptions {
  redactHostPaths?: boolean;
}

/**
 * Redacts explicit secrets, auth headers (Bearer/Basic/Token/X-Auth-Token/X-Plex-Token/X-Api-Key),
 * JWTs, URL credentials, sensitive query parameters, secret-like env assignments,
 * common provider tokens (via `redactLogText`), and optionally sensitive host paths.
 */
export function redactSecretText(
  text: string,
  secrets: readonly (string | undefined)[] = [],
  options: RedactSecretTextOptions = {},
): string {
  let out = text;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  out = out.replace(AUTH_HEADER_RE, "$1[REDACTED]");
  out = out.replace(BASIC_AUTH_RE, "Basic [REDACTED]");
  out = out.replace(TOKEN_SCHEME_RE, "Token [REDACTED]");
  out = out.replace(JWT_RE, "[REDACTED]");
  out = out.replace(URL_CREDENTIALS_RE, "$1[REDACTED]:[REDACTED]@");
  out = out.replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]");
  out = out.replace(SENSITIVE_ENV_ASSIGN_RE, "$1=[REDACTED]");
  if (options.redactHostPaths) {
    out = out.replace(SENSITIVE_HOST_PATH_RE, "[REDACTED_PATH]");
  }
  out = redactLogText(out);
  return out;
}

/**
 * Redacts explicit secrets, auth headers, JWTs, URL credentials, secret-like env assignments,
 * and sensitive host paths.
 */
export function redactHomelabText(
  text: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  return redactSecretText(text, secrets, { redactHostPaths: true });
}

/** Reads a response body up to `maxBytes`, returning decoded text and whether the limit was exceeded. */
export async function readBoundedBody(
  response: Response,
  maxBytes: number,
): Promise<{ text: string; exceeded: boolean }> {
  if (!response.body) return { text: "", exceeded: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let exceeded = false;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        exceeded = true;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return {
    text: new TextDecoder("utf-8", { fatal: false }).decode(combined),
    exceeded,
  };
}

/** Joins a relative or absolute API path onto a validated base URL without dropping base path prefixes. */
export function joinEndpointPath(baseUrl: URL, path: string): string {
  const basePath = baseUrl.pathname.replace(/\/+$/, "");
  if (!path) {
    return `${baseUrl.origin}${basePath || "/"}`;
  }
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${baseUrl.origin}${basePath}${suffix}`;
}

export interface BoundedFetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  redirect?: RequestRedirect;
  timeoutMs: number;
  fetchImpl?: FetchFn;
  label: string;
  secrets?: readonly (string | undefined)[];
  redactHostPaths?: boolean;
}

/**
 * Executes an HTTP request with `AbortSignal.timeout(timeoutMs)` and returns
 * redacted timeout/network errors on failure.
 */
export async function fetchBounded(url: string, options: BoundedFetchOptions): Promise<Response> {
  const fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  try {
    return await fetchImpl(url, {
      method: options.method ?? "GET",
      redirect: options.redirect ?? "manual",
      signal: AbortSignal.timeout(options.timeoutMs),
      headers: options.headers,
      ...(options.body !== undefined ? { body: options.body } : {}),
    });
  } catch (err) {
    if (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError")) {
      throw new Error(`${options.label} request timed out after ${options.timeoutMs}ms`);
    }
    const detail =
      err instanceof Error
        ? redactSecretText(err.message, options.secrets, {
            redactHostPaths: options.redactHostPaths,
          })
        : "network error";
    throw new Error(`${options.label} request failed: ${detail}`);
  }
}
