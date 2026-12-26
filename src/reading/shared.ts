import { z } from "zod";
import { ENV_NAME_RE } from "../integrations/helpers.ts";
import {
  assertSafeHomelabUrl,
  type DnsResolver,
  type FetchFn,
  fetchBounded,
  joinEndpointPath,
  readBoundedBody,
  redactSecretText,
  validateHomelabEndpointUrl,
} from "../integrations/http.ts";
import { formatUntrustedOutput } from "../integrations/output.ts";

export const MAX_RESPONSE_BYTES = 1024 * 1024; // 1 MiB bounded read
export const MAX_OFFSET = 5_000;
export const MAX_QUERY_CHARS = 200;
export const MAX_FILTER_CHARS = 100;

export const READING_TOOL_GROUP_SUMMARY =
  "Self-hosted reading lists: Miniflux RSS feeds/entries (`miniflux_entries`, `miniflux_feeds`, plus optional Tier-2 approval-gated feed/entry writes) and Linkding bookmarks/tags (`linkding_bookmarks`, `linkding_tags`, `linkding_bookmark_get`, plus optional Tier-2 approval-gated bookmark writes)";

export function createReadingServiceBaseFields(defaultTokenEnv: string) {
  return {
    enabled: z.boolean().default(false),
    base_url: z.string().max(2048).default(""),
    allow_insecure_local: z.boolean().default(false),
    token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default(defaultTokenEnv),
    timeout_ms: z.number().int().min(1000).max(60_000).default(10_000),
    max_output_chars: z.number().int().min(500).max(32_000).default(10_000),
  };
}

export function refineReadingServiceBaseUrl(
  label: string,
  val: { enabled: boolean; base_url: string; allow_insecure_local: boolean },
  ctx: z.RefinementCtx,
): void {
  const trimmedUrl = val.base_url.trim();
  if (val.enabled && !trimmedUrl) {
    ctx.addIssue({
      code: "custom",
      path: ["base_url"],
      message: `${label}.base_url is required when ${label}.enabled is true`,
    });
    return;
  }
  if (trimmedUrl) {
    const err = validateHomelabEndpointUrl(
      trimmedUrl,
      val.allow_insecure_local,
      `${label}.base_url`,
    );
    if (err) {
      ctx.addIssue({ code: "custom", path: ["base_url"], message: err });
    }
  }
}

export function createReadingServiceConfigSchema(label: string, defaultTokenEnv: string) {
  return z
    .object(createReadingServiceBaseFields(defaultTokenEnv))
    .superRefine((val, ctx) => refineReadingServiceBaseUrl(label, val, ctx));
}

export function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Rejects control characters except LF (`\n`), CR (`\r`), and TAB (`\t`) for multiline text fields. */
export function hasDisallowedMultilineControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Synchronous SSRF-safe validation for Miniflux and Linkding base URLs. */
export function validateReadingBaseUrl(
  rawUrl: string,
  allowInsecureLocal: boolean,
  label: string,
): string | null {
  return validateHomelabEndpointUrl(rawUrl, allowInsecureLocal, label);
}

/** Request-time SSRF guard including DNS resolution checks against metadata/reserved/public HTTP IPs. */
export async function assertSafeReadingUrl(
  rawUrl: string,
  options: { allowInsecureLocal: boolean; label: string; resolveDns?: DnsResolver },
): Promise<URL> {
  return assertSafeHomelabUrl(rawUrl, options);
}

/** Redacts API tokens, auth headers, JWTs, URL credentials, and sensitive query parameters. */
export function redactReadingSecrets(text: string, secretToken?: string): string {
  return redactSecretText(text, [secretToken]);
}

export function clipReadingText(
  value: string | null | undefined,
  maxChars: number,
  secretToken?: string,
): { text: string; clipped: boolean } {
  const normalized = redactReadingSecrets((value ?? "").replace(/\r\n/g, "\n").trim(), secretToken);
  if (normalized.length <= maxChars) return { text: normalized, clipped: false };
  return { text: `${normalized.slice(0, Math.max(1, maxChars - 1))}…`, clipped: true };
}

export function assertValidReadingQuery(
  raw: string | undefined,
  label: string,
  maxLen: number,
): string | undefined {
  if (raw === undefined) return undefined;
  if (hasControlChars(raw)) {
    throw new Error(`Invalid ${label}: control characters are not allowed`);
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error(`Invalid ${label}: must not be empty or whitespace-only`);
  }
  if (trimmed.length > maxLen) {
    throw new Error(`Invalid ${label}: exceeds maximum length (${maxLen} characters)`);
  }
  return trimmed;
}

export function assertValidReadingPagination(
  limit: number | undefined,
  offset: number | undefined,
  defaults: { defaultLimit: number; maxLimit: number },
): { limit: number; offset: number } {
  const resolvedLimit = limit ?? defaults.defaultLimit;
  if (!Number.isInteger(resolvedLimit) || resolvedLimit < 1 || resolvedLimit > defaults.maxLimit) {
    throw new Error(`Invalid limit: expected integer between 1 and ${defaults.maxLimit}`);
  }
  const resolvedOffset = offset ?? 0;
  if (!Number.isInteger(resolvedOffset) || resolvedOffset < 0 || resolvedOffset > MAX_OFFSET) {
    throw new Error(`Invalid offset: expected integer between 0 and ${MAX_OFFSET}`);
  }
  return { limit: resolvedLimit, offset: resolvedOffset };
}

export function assertPositiveInt(value: number | undefined, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`Invalid ${label}: expected positive integer`);
  }
  return value;
}

/**
 * Formats a Miniflux or Linkding payload inside an untrusted `<external_data>` envelope,
 * redacting secrets, escaping XML tag delimiters, and strictly enforcing `maxChars`.
 */
export function formatUntrustedReadingOutput(
  source: "miniflux" | "linkding",
  kind: string,
  payload: Record<string, unknown>,
  options: { maxChars: number; secretToken?: string },
): string {
  const sourceLabel = source === "miniflux" ? "Miniflux" : "Linkding";
  return formatUntrustedOutput(source, kind, payload, {
    maxChars: options.maxChars,
    sourceLabel,
    trimmableKeys: ["entries", "feeds", "bookmarks", "tags", "results"],
    updateReturnedCount: true,
    secrets: [options.secretToken],
    fallbackMessage: `${sourceLabel} output exceeded max_output_chars; narrow query or limit.`,
  });
}

export interface ReadingRequestOptions {
  service: "Miniflux" | "Linkding";
  baseUrl: string;
  allowInsecureLocal: boolean;
  label: string;
  tokenEnv: string;
  token: string;
  authHeader: Record<string, string>;
  timeoutMs: number;
  fetchImpl?: FetchFn;
  resolveDns?: DnsResolver;
}

export interface ReadingRequestInit {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: Record<string, unknown>;
}

async function sendReadingRequest(
  opts: ReadingRequestOptions,
  apiPath: string,
  init: ReadingRequestInit = {},
): Promise<Response> {
  const safeBase = await assertSafeReadingUrl(opts.baseUrl, {
    allowInsecureLocal: opts.allowInsecureLocal,
    label: opts.label,
    resolveDns: opts.resolveDns,
  });
  const url = joinEndpointPath(safeBase, apiPath);
  const method = init.method ?? "GET";
  const hasBody = init.body !== undefined;

  const response = await fetchBounded(url, {
    method,
    redirect: "manual",
    timeoutMs: opts.timeoutMs,
    fetchImpl: opts.fetchImpl,
    label: opts.service,
    secrets: [opts.token],
    headers: {
      ...opts.authHeader,
      Accept: "application/json",
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
      "User-Agent": `personal-agent-${opts.service.toLowerCase()}/1.0`,
    },
    ...(hasBody ? { body: JSON.stringify(init.body) } : {}),
  });

  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => {});
    throw new Error(
      `${opts.service} request refused redirect (HTTP ${response.status}); configure the canonical ${opts.label}`,
    );
  }
  if (response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {});
    throw new Error(
      `${opts.service} authentication failed (HTTP ${response.status}): verify ${opts.tokenEnv}`,
    );
  }
  if (response.status === 404) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${opts.service} resource not found (HTTP 404)`);
  }
  if (response.status === 429) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`${opts.service} rate limit exceeded (HTTP 429)`);
  }
  if (!response.ok) {
    const { text } = await readBoundedBody(response, 4096);
    const snippet = redactReadingSecrets(text.trim().slice(0, 160), opts.token);
    throw new Error(
      `${opts.service} API request failed (HTTP ${response.status})${snippet ? `: ${snippet}` : ""}`,
    );
  }

  return response;
}

export async function requestReadingJson<T>(
  opts: ReadingRequestOptions,
  apiPath: string,
  schema: z.ZodType<T>,
  init?: ReadingRequestInit,
): Promise<T> {
  const response = await sendReadingRequest(opts, apiPath, init);

  const { text, exceeded } = await readBoundedBody(response, MAX_RESPONSE_BYTES);
  if (exceeded) {
    throw new Error(
      `${opts.service} API response exceeded maximum size (${MAX_RESPONSE_BYTES} bytes); narrow your query`,
    );
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(text);
  } catch {
    throw new Error(`${opts.service} API returned invalid JSON`);
  }

  const parsed = schema.safeParse(rawJson);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const pathStr = issue?.path.length ? issue.path.join(".") : "root";
    throw new Error(
      `${opts.service} API response failed schema validation at ${pathStr}: ${issue?.message ?? "invalid shape"}`,
    );
  }

  return parsed.data;
}

export async function requestReadingNoContent(
  opts: ReadingRequestOptions,
  apiPath: string,
  init: ReadingRequestInit,
): Promise<void> {
  const response = await sendReadingRequest(opts, apiPath, init);
  await response.body?.cancel().catch(() => {});
}
