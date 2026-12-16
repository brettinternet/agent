import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isNoReply } from "../inbox/store.ts";
import {
  filterQualifyingDelta,
  formatWatchDeltaPrompt,
  hasWatchDelta,
  highestDeltaPriority,
  type WatchIngestDelta,
  type WatchPriority,
  WatchSnapshotSchema,
  type WatchStore,
} from "./store.ts";

const MAX_BODY_BYTES = 1_048_576; // 1 MiB
const HOST_NAME_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const MIN_TOKEN_LENGTH = 16;

export interface WatchIngestCredential {
  /** Bound host name for per-host WATCH_INGEST_TOKENS, or null for wildcard WATCH_INGEST_TOKEN. */
  readonly host: string | null;
  readonly tokenDigest: Buffer;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

/**
 * Parses `WATCH_INGEST_TOKENS` formatted as comma-separated `host:token` pairs.
 * Fails closed on empty, malformed, duplicate host names, invalid host names, or tokens < 16 chars.
 */
export function parseWatchIngestTokens(raw: string | undefined): WatchIngestCredential[] {
  if (!raw?.trim()) {
    throw new Error("WATCH_INGEST_TOKENS must contain at least one host:token entry");
  }
  const credentials: WatchIngestCredential[] = [];
  const seenHosts = new Set<string>();

  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const sep = entry.indexOf(":");
    if (sep <= 0) {
      throw new Error("WATCH_INGEST_TOKENS entries must use host:token format");
    }
    const host = entry.slice(0, sep).trim();
    const token = entry.slice(sep + 1).trim();
    if (!HOST_NAME_PATTERN.test(host)) {
      throw new Error(`Invalid watch ingest host name: "${host}"`);
    }
    if (token.length < MIN_TOKEN_LENGTH) {
      throw new Error(
        `Watch ingest token for host "${host}" must be at least ${MIN_TOKEN_LENGTH} characters`,
      );
    }
    if (seenHosts.has(host)) {
      throw new Error(`Duplicate watch ingest host name: "${host}"`);
    }
    seenHosts.add(host);
    credentials.push({ host, tokenDigest: sha256(token) });
  }

  if (credentials.length === 0) {
    throw new Error("WATCH_INGEST_TOKENS must contain at least one host:token entry");
  }
  return credentials;
}

/**
 * Resolves Watch ingest credentials from `WATCH_INGEST_TOKENS` (per-host) and/or
 * `WATCH_INGEST_TOKEN` (legacy single wildcard token for local `scripts/watch-pull.ts`).
 */
export function resolveWatchIngestCredentials(
  env: Record<string, string | undefined>,
): WatchIngestCredential[] {
  const credentials: WatchIngestCredential[] = [];

  if (env.WATCH_INGEST_TOKENS?.trim()) {
    credentials.push(...parseWatchIngestTokens(env.WATCH_INGEST_TOKENS));
  }

  const single = env.WATCH_INGEST_TOKEN?.trim() ?? "";
  if (single.length > 0) {
    if (single.length < MIN_TOKEN_LENGTH) {
      throw new Error(`WATCH_INGEST_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`);
    }
    credentials.push({ host: null, tokenDigest: sha256(single) });
  }

  if (credentials.length === 0) {
    throw new Error(
      `WATCH_INGEST_TOKEN (>= ${MIN_TOKEN_LENGTH} chars) or WATCH_INGEST_TOKENS must be configured`,
    );
  }

  return credentials;
}

function authenticateBearer(
  header: string | null,
  credentials: readonly WatchIngestCredential[],
): WatchIngestCredential | null {
  if (!header?.startsWith("Bearer ")) return null;
  const supplied = header.slice("Bearer ".length).trim();
  if (!supplied) return null;
  const suppliedDigest = sha256(supplied);

  let matched: WatchIngestCredential | null = null;
  for (const cred of credentials) {
    if (timingSafeEqual(suppliedDigest, cred.tokenDigest)) {
      if (matched === null || (matched.host === null && cred.host !== null)) {
        matched = cred;
      }
    }
  }
  return matched;
}

export interface WatchIngestServerOptions {
  bind: string;
  port: number;
  token?: string;
  credentials?: readonly WatchIngestCredential[];
  store: WatchStore;
  onDelta?: (delta: WatchIngestDelta) => unknown;
}

export interface WatchIngestServer {
  readonly url: string;
  readonly port: number;
  stop(): Promise<void>;
}

/**
 * Authenticated HTTP ingest endpoint for consolidating snapshots from local and LAN watch clones.
 * Supports per-host `WATCH_INGEST_TOKENS` (binding authenticated host to `payload.host`) and
 * backward-compatible single `WATCH_INGEST_TOKEN`.
 */
export function startWatchIngestServer(options: WatchIngestServerOptions): WatchIngestServer {
  const credentials: WatchIngestCredential[] = [...(options.credentials ?? [])];
  if (options.token !== undefined) {
    if (!options.token || options.token.length < MIN_TOKEN_LENGTH) {
      throw new Error(`WATCH_INGEST_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters`);
    }
    credentials.push({ host: null, tokenDigest: sha256(options.token) });
  }
  if (credentials.length === 0) {
    throw new Error(
      `Watch ingest server requires WATCH_INGEST_TOKEN (>= ${MIN_TOKEN_LENGTH} chars) or credentials`,
    );
  }

  const server = Bun.serve({
    hostname: options.bind,
    port: options.port,
    async fetch(request) {
      const url = new URL(request.url);
      const headers = { "Cache-Control": "no-store", "Content-Type": "application/json" };

      if (request.method === "GET" && url.pathname === "/healthz") {
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
      }

      const credential = authenticateBearer(request.headers.get("authorization"), credentials);
      if (!credential) {
        return new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { ...headers, "WWW-Authenticate": "Bearer" },
        });
      }

      if (request.method === "POST" && url.pathname === "/v1/watch/snapshot") {
        const contentLength = Number(request.headers.get("content-length") ?? "0");
        if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
          return new Response(JSON.stringify({ error: "payload_too_large" }), {
            status: 413,
            headers,
          });
        }
        const raw = await request.text();
        if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) {
          return new Response(JSON.stringify({ error: "payload_too_large" }), {
            status: 413,
            headers,
          });
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(raw);
        } catch {
          return new Response(JSON.stringify({ error: "invalid_json" }), { status: 400, headers });
        }
        const parsed = WatchSnapshotSchema.safeParse(parsedJson);
        if (!parsed.success) {
          return new Response(
            JSON.stringify({ error: "invalid_snapshot", issues: parsed.error.issues.length }),
            { status: 400, headers },
          );
        }
        if (credential.host !== null && parsed.data.host !== credential.host) {
          return new Response(JSON.stringify({ error: "host_mismatch" }), {
            status: 403,
            headers,
          });
        }
        const stored = options.store.ingest(parsed.data);
        if (options.onDelta && hasWatchDelta(stored)) {
          const delta: WatchIngestDelta = {
            host: stored.host,
            newItems: stored.newItems,
            escalatedItems: stored.escalatedItems,
            newFollowups: stored.newFollowups,
          };
          Promise.resolve(options.onDelta(delta)).catch(() => {});
        }
        return new Response(
          JSON.stringify({
            ok: true,
            host: parsed.data.host,
            items_stored: stored.itemsStored,
            followups_stored: stored.followupsStored,
            new_items: stored.newItems.length,
            escalated_items: stored.escalatedItems.length,
            new_followups: stored.newFollowups.length,
          }),
          { status: 200, headers },
        );
      }

      if (request.method === "GET" && url.pathname === "/v1/watch/hosts") {
        return new Response(JSON.stringify({ hosts: options.store.listHosts() }), {
          status: 200,
          headers,
        });
      }

      return new Response(JSON.stringify({ error: "not_found" }), { status: 404, headers });
    },
  });

  const port = server.port ?? options.port;
  return {
    url: `http://${options.bind}:${port}`,
    port,
    async stop() {
      await server.stop(false);
    },
  };
}

export interface ProactiveTriageResult {
  submitted: boolean;
  suppressed: boolean;
  delivered: boolean;
  escalated: boolean;
  highestPriority?: WatchPriority;
}

export interface ProactiveWatchTriageOptions {
  minPriority: WatchPriority;
  submitAndWait: (
    requestId: string,
    prompt: string,
    sourceHost?: string,
  ) => Promise<{ text: string | null; answerId?: number } | null>;
  deliverToTelegram?: (text: string, answerId?: number) => Promise<boolean>;
  isUnharnessEnabled?: boolean | (() => boolean);
  onEscalatableAlert?: (alert: {
    host: string;
    priority: "high" | "emergency";
    title: string;
    body: string;
  }) => Promise<void> | void;
}

/**
 * Handles a Watch ingest delta for proactive assistant triage:
 * filters by minimum priority, wraps in untrusted XML tags, honors `NO_REPLY`,
 * delivers non-silent replies to Telegram and/or Unharness, and arms escalation
 * for high/emergency alerts whenever at least one delivery channel received it.
 */
export function createProactiveWatchDeltaHandler(
  options: ProactiveWatchTriageOptions,
): (delta: WatchIngestDelta) => Promise<ProactiveTriageResult> {
  return async (delta: WatchIngestDelta): Promise<ProactiveTriageResult> => {
    const qualifying = filterQualifyingDelta(delta, options.minPriority);
    if (!hasWatchDelta(qualifying)) {
      return { submitted: false, suppressed: false, delivered: false, escalated: false };
    }

    const safeHost = delta.host.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "host";
    const batchId = randomBytes(6).toString("hex");
    const requestId = `watch:${safeHost}:${batchId}`;
    const prompt = formatWatchDeltaPrompt(qualifying);

    const reply = await options.submitAndWait(requestId, prompt, delta.host);
    const text = reply?.text?.trim() ?? "";
    if (isNoReply(text)) {
      return { submitted: true, suppressed: true, delivered: false, escalated: false };
    }

    const telegramDelivered = options.deliverToTelegram
      ? await options.deliverToTelegram(text, reply?.answerId)
      : false;
    const unharnessDelivered =
      typeof options.isUnharnessEnabled === "function"
        ? options.isUnharnessEnabled()
        : Boolean(options.isUnharnessEnabled);
    const delivered = telegramDelivered || unharnessDelivered;
    const highest = highestDeltaPriority(qualifying);
    let escalated = false;
    if (
      delivered &&
      options.onEscalatableAlert &&
      (highest === "high" || highest === "emergency")
    ) {
      await options.onEscalatableAlert({
        host: delta.host,
        priority: highest,
        title:
          highest === "emergency"
            ? `Emergency Watch alert (${delta.host})`
            : `High-priority Watch alert (${delta.host})`,
        body: text,
      });
      escalated = true;
    }

    return {
      submitted: true,
      suppressed: false,
      delivered,
      escalated,
      highestPriority: highest,
    };
  };
}
