import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DirectEventBusAlert, InboxRouter } from "../inbox/router.ts";
import {
  answerText,
  type InboxEventInput,
  type InboxStore,
  isNoReply,
  redactInboxText,
} from "../inbox/store.ts";
import { normalizeMcpToolName } from "../mcp/bridge.ts";
import type { McpServerConfig } from "../mcp/config.ts";
import {
  filterQualifyingDelta,
  formatWatchDeltaBody,
  formatWatchDeltaPrompt,
  hasWatchDelta,
  highestDeltaPriority,
  parseIncomingWatchSnapshot,
  type WatchIngestDelta,
  type WatchItem,
  type WatchPriority,
  type WatchStore,
} from "./store.ts";

type WatchSignal = WatchItem["signals"][number];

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
 * `WATCH_INGEST_TOKEN` (legacy single wildcard token; permitted for read-only `/v1/watch/hosts`
 * but rejected on `POST /v1/watch/snapshot` because it cannot assert an authenticated host).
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
 * Enforces per-host `WATCH_INGEST_TOKENS` (binding authenticated host to `payload.host`) on
 * `POST /v1/watch/snapshot`; shared/wildcard `WATCH_INGEST_TOKEN` cannot assert a host.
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
        const parsed = parseIncomingWatchSnapshot(parsedJson);
        if (!parsed.success) {
          return new Response(
            JSON.stringify({ error: "invalid_snapshot", issues: parsed.error.issues.length }),
            { status: 400, headers },
          );
        }
        if (credential.host === null) {
          return new Response(JSON.stringify({ error: "host_binding_required" }), {
            status: 403,
            headers,
          });
        }
        if (parsed.data.host !== credential.host) {
          return new Response(JSON.stringify({ error: "host_mismatch" }), {
            status: 403,
            headers,
          });
        }
        const authenticatedHost = credential.host;
        const stored = options.store.ingest({ ...parsed.data, host: authenticatedHost });
        if (options.onDelta && hasWatchDelta(stored)) {
          const delta: WatchIngestDelta = {
            host: authenticatedHost,
            newItems: stored.newItems,
            escalatedItems: stored.escalatedItems,
            newFollowups: stored.newFollowups,
          };
          Promise.resolve(options.onDelta(delta)).catch(() => {});
        }
        return new Response(
          JSON.stringify({
            ok: true,
            host: authenticatedHost,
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
  ) => Promise<{
    text: string | null;
    answerId?: number;
    status?: "completed" | "budget_exceeded" | "failed";
  } | null>;
  deliverToTelegram?: (text: string, answerId?: number) => Promise<boolean>;
  isUnharnessEnabled?: boolean | (() => boolean);
  /** Reaches Unharness when there is no model reply for it to show. */
  emitToEventBus?: (alert: DirectEventBusAlert) => void | Promise<void>;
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

    const reply = await options.submitAndWait(requestId, prompt, delta.host).catch(() => null);
    const text = answerText(reply);
    if (text === null) {
      return deliverUntriagedDelta(options, qualifying);
    }
    if (isNoReply(text)) {
      return { submitted: true, suppressed: true, delivered: false, escalated: false };
    }

    const telegramDelivered = options.deliverToTelegram
      ? await options.deliverToTelegram(text, reply?.answerId)
      : false;
    const delivered = telegramDelivered || isAppChannelOn(options);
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

function isAppChannelOn({ isUnharnessEnabled }: ProactiveWatchTriageOptions): boolean {
  return typeof isUnharnessEnabled === "function"
    ? isUnharnessEnabled()
    : Boolean(isUnharnessEnabled);
}

/**
 * A delta has no queue to wait in: when the model gives no answer, high and emergency items are
 * sent directly and armed for escalation; the rest stay readable in the Watch store.
 */
async function deliverUntriagedDelta(
  options: ProactiveWatchTriageOptions,
  delta: WatchIngestDelta,
): Promise<ProactiveTriageResult> {
  process.stderr.write("[watch] proactive triage got no answer\n");
  const highest = highestDeltaPriority(delta);
  let delivered = false;
  let escalated = false;
  if (highest === "high" || highest === "emergency") {
    const title = `Untriaged ${highest} Watch alert (${delta.host})`;
    // Only the items named in the title, so lower ones cannot push them past the length cap.
    const body = redactInboxText(formatWatchDeltaBody(filterQualifyingDelta(delta, highest))).slice(
      0,
      3_000,
    );
    const text = `**${title}**\n${body}`;
    if (options.emitToEventBus && isAppChannelOn(options)) {
      await options.emitToEventBus({
        messageId: `msg_watch_untriaged_${randomBytes(6).toString("hex")}`,
        source: "watch:untriaged",
        text,
        pushUrgency: "high",
        notificationTag: "watch:untriaged",
      });
      delivered = true;
    }
    if (options.deliverToTelegram) {
      delivered = (await options.deliverToTelegram(text).catch(() => false)) || delivered;
    }
    if (options.onEscalatableAlert) {
      await options.onEscalatableAlert({ host: delta.host, priority: highest, title, body });
      escalated = true;
    }
  }
  return { submitted: true, suppressed: false, delivered, escalated, highestPriority: highest };
}

export interface WatchInboxRouterHandlerOptions {
  minPriority: WatchPriority;
  store: InboxStore;
  router: Pick<InboxRouter, "handleEvent">;
  mcpServers?: Readonly<Record<string, Pick<McpServerConfig, "enabled" | "host">>>;
  onEscalatableAlert?: ProactiveWatchTriageOptions["onEscalatableAlert"];
  onError?: (message: string) => void;
}

function safeWatchHost(host: string): string {
  return host.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "host";
}

const WATCH_KIND_LABELS: Readonly<Record<string, string>> = {
  traffic: "Traffic",
  weather: "Weather",
  slack: "Slack",
  github: "GitHub",
  linear: "Linear",
  jira: "Jira",
  mail: "Mail",
  usps: "USPS",
  betterstack: "Better Stack",
  rootly: "Rootly",
  feed: "Feed",
  hackernews: "Hacker News",
  airquality: "Air Quality",
  earthquake: "Earthquake",
};

const SELF_CONTAINED_WATCH_KINDS = new Set([
  "traffic",
  "weather",
  "feed",
  "hackernews",
  "airquality",
  "earthquake",
]);

function capitalizeLabel(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return "";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function formatWatchSourceLabel(kind: string, source: string): string {
  const kindLabel = WATCH_KIND_LABELS[kind.toLowerCase()] ?? capitalizeLabel(kind);
  const src = source.trim();
  if (!src || src.toLowerCase() === kind.toLowerCase()) return kindLabel;
  return `${kindLabel} (${src})`;
}

function cleanSingleLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function firstSignalUrl(item: WatchItem): string | null {
  for (const sig of item.signals) {
    if (sig.url?.trim()) return sig.url.trim();
  }
  for (const link of item.research?.links ?? []) {
    if (link.trim()) return link.trim();
  }
  return null;
}

function formatSingleItemHeadline(item: WatchItem): string {
  const primary = item.signals[0];
  const kind = primary?.kind.toLowerCase();
  if (primary && (kind === "traffic" || kind === "weather") && primary.text?.trim()) {
    const snippet = cleanSingleLine(primary.text);
    const channel = primary.channel.trim();
    const headline =
      channel && !snippet.toLowerCase().includes(channel.toLowerCase())
        ? `${channel} — ${snippet}`
        : snippet;
    return headline.slice(0, 240);
  }
  const reason = cleanSingleLine(item.reason);
  if (reason) return reason.slice(0, 240);
  if (primary?.text?.trim()) return cleanSingleLine(primary.text).slice(0, 240);
  return "Watch update";
}

function formatWatchSignalSummary(sig: WatchSignal): string {
  const sourceLabel = formatWatchSourceLabel(sig.kind, sig.source);
  const parts = [sourceLabel, sig.channel.trim(), sig.author.trim()].filter(
    (part, idx, arr) =>
      part.length > 0 &&
      !(idx === 2 && part.toLowerCase() === sig.source.trim().toLowerCase()) &&
      arr.indexOf(part) === idx,
  );
  const snippet = sig.text?.trim() ? `: ${cleanSingleLine(sig.text).slice(0, 240)}` : "";
  return `${parts.join(" · ")}${snippet}`;
}

function formatWatchInboxDetails(
  delta: WatchIngestDelta,
  singleItem: { item: WatchItem; previousPriority?: WatchPriority } | null,
  headline: string,
): string {
  if (singleItem) {
    const { item, previousPriority } = singleItem;
    const primary = item.signals[0];
    const kind = primary?.kind.toLowerCase() ?? "";
    const lines: string[] = [];

    if (primary) {
      lines.push(`Source: ${formatWatchSourceLabel(primary.kind, primary.source)}`);
      if (primary.channel.trim()) {
        const channelKey =
          kind === "traffic" ? "Road" : kind === "weather" ? "Location" : "Channel";
        lines.push(`${channelKey}: ${cleanSingleLine(primary.channel)}`);
      }
      if (
        primary.author.trim() &&
        primary.author.trim().toLowerCase() !== primary.source.trim().toLowerCase()
      ) {
        const authorKey = kind === "traffic" ? "Agency" : "From";
        lines.push(`${authorKey}: ${cleanSingleLine(primary.author)}`);
      }
    }
    if (previousPriority) {
      lines.push(`Escalated: ${previousPriority} -> ${item.priority}`);
    }
    if (
      item.category.trim() &&
      kind !== "traffic" &&
      kind !== "weather" &&
      item.category.trim().toLowerCase() !== kind
    ) {
      lines.push(`Category: ${capitalizeLabel(item.category)}`);
    }
    if (item.research?.findings) {
      lines.push(`Research: ${cleanSingleLine(item.research.findings)}`);
    }
    if (item.research?.next_action) {
      lines.push(`Next: ${cleanSingleLine(item.research.next_action)}`);
    }
    const url = firstSignalUrl(item);
    if (url) {
      lines.push(`URL: ${url}`);
    }

    const prose: string[] = [];
    const reason = cleanSingleLine(item.reason);
    const usedSignalAsHeadline =
      primary !== undefined && (kind === "traffic" || kind === "weather") && Boolean(primary.text);
    if (!usedSignalAsHeadline && primary?.text?.trim()) {
      const snippet = cleanSingleLine(primary.text).slice(0, 320);
      if (snippet.toLowerCase() !== headline.toLowerCase()) {
        prose.push(snippet);
      }
    } else if (usedSignalAsHeadline && reason && !/\bthe user\b/i.test(reason)) {
      if (reason.toLowerCase() !== headline.toLowerCase()) {
        prose.push(reason);
      }
    }

    for (const extra of item.signals.slice(1, 3)) {
      prose.push(`• ${formatWatchSignalSummary(extra)}`);
    }
    if (item.signals.length > 3) {
      prose.push(`• … (+${item.signals.length - 3} more)`);
    }

    if (prose.length > 0) {
      if (lines.length > 0) lines.push("");
      lines.push(...prose);
    }
    return lines.join("\n");
  }

  const lines: string[] = [];
  let firstUrl: string | null = null;
  const recordUrl = (url: string | null | undefined) => {
    if (!firstUrl && url?.trim()) firstUrl = url.trim();
  };

  for (const entry of delta.escalatedItems) {
    recordUrl(firstSignalUrl(entry.item));
    lines.push(
      `• Escalated (${entry.previousPriority} -> ${entry.item.priority}): ${formatSingleItemHeadline(entry.item)}`,
    );
    for (const sig of entry.item.signals.slice(0, 2)) {
      lines.push(`  ${formatWatchSignalSummary(sig)}`);
    }
  }
  for (const item of delta.newItems) {
    recordUrl(firstSignalUrl(item));
    lines.push(`• ${formatSingleItemHeadline(item)}`);
    for (const sig of item.signals.slice(0, 2)) {
      const summary = formatWatchSignalSummary(sig);
      if (!summary.toLowerCase().includes(formatSingleItemHeadline(item).toLowerCase())) {
        lines.push(`  ${summary}`);
      }
    }
    if (item.research?.findings) {
      lines.push(`  Research: ${cleanSingleLine(item.research.findings)}`);
    }
  }
  for (const followup of delta.newFollowups) {
    recordUrl(followup.url);
    const sourcePart = followup.source ? `${followup.source} · ` : "";
    lines.push(`• Follow-up: ${sourcePart}${cleanSingleLine(followup.ask)}`);
  }

  if (firstUrl) {
    lines.unshift(`URL: ${firstUrl}`, "");
  }
  return lines.join("\n").trim();
}

/** Maps a qualifying Watch delta to an Agent Inbox event under client `watch:<host>`. */
export function mapWatchDeltaToInboxEvent(
  delta: WatchIngestDelta,
  mcpServers: WatchInboxRouterHandlerOptions["mcpServers"] = {},
): { client: string; input: InboxEventInput; highest: WatchPriority } {
  const safeHost = safeWatchHost(delta.host);
  const highest = highestDeltaPriority(delta);
  const urgency =
    highest === "high" || highest === "emergency" ? "high" : highest === "low" ? "low" : "normal";
  const allItems = [...delta.escalatedItems.map((e) => e.item), ...delta.newItems];
  const hasIncident = allItems.some((item) => item.category.toLowerCase() === "incident");
  const total = delta.newItems.length + delta.escalatedItems.length + delta.newFollowups.length;

  const singleItem =
    total === 1 && delta.newFollowups.length === 0
      ? delta.escalatedItems[0]
        ? {
            item: delta.escalatedItems[0].item,
            previousPriority: delta.escalatedItems[0].previousPriority,
          }
        : delta.newItems[0]
          ? { item: delta.newItems[0] }
          : null
      : null;

  const firstHeadline = singleItem
    ? formatSingleItemHeadline(singleItem.item)
    : delta.escalatedItems[0]
      ? formatSingleItemHeadline(delta.escalatedItems[0].item)
      : delta.newItems[0]
        ? formatSingleItemHeadline(delta.newItems[0])
        : delta.newFollowups[0]
          ? cleanSingleLine(delta.newFollowups[0].ask)
          : "Watch update";

  const summary =
    total > 1
      ? `${firstHeadline.slice(0, 260)} (+${total - 1} more)`.slice(0, 300)
      : firstHeadline.slice(0, 300);

  const serverName = Object.entries(mcpServers).find(
    ([name, srv]) => srv.enabled && (srv.host ?? name).toLowerCase() === delta.host.toLowerCase(),
  )?.[0];
  const allSignals = allItems.flatMap((item) => item.signals);
  const allSelfContained =
    allSignals.length > 0 &&
    allSignals.every((sig) => SELF_CONTAINED_WATCH_KINDS.has(sig.kind.toLowerCase()));
  const hint =
    serverName && !allSelfContained
      ? `\n\nInspect full context via ${normalizeMcpToolName(serverName, "inbox_get")} / ${normalizeMcpToolName(serverName, "slack_thread")}`
      : "";
  const formattedBody = formatWatchInboxDetails(delta, singleItem, firstHeadline);
  const details = formattedBody.slice(0, 4096 - hint.length) + hint;

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        delta.host,
        delta.newItems.map((i) => [i.key, i.priority]),
        delta.escalatedItems.map((e) => [e.item.key, e.item.priority]),
        delta.newFollowups.map((f) => [f.id, f.priority]),
      ]),
    )
    .digest("hex")
    .slice(0, 32);

  return {
    client: `watch:${safeHost}`.slice(0, 64),
    highest,
    input: {
      kind: hasIncident ? "alert" : "update",
      summary,
      details,
      urgency,
      project: `watch:${safeHost}`,
      idempotency_key: `watch:${safeHost}:${fingerprint}`,
    },
  };
}

/**
 * Routes qualifying Watch deltas through the unified Agent Inbox (`InboxStore` + `InboxRouter`)
 * so they inherit Layer-0 routing, Layer-1 triage, and Unharness/Telegram delivery. Schedules
 * Tell escalation for high/emergency alerts the router actually delivered.
 */
export function createWatchInboxRouterHandler(
  options: WatchInboxRouterHandlerOptions,
): (delta: WatchIngestDelta) => Promise<ProactiveTriageResult> {
  const onError =
    options.onError ?? ((msg: string) => process.stderr.write(`[watch-inbox] ${msg}\n`));
  return async (delta) => {
    const qualifying = filterQualifyingDelta(delta, options.minPriority);
    if (!hasWatchDelta(qualifying)) {
      return { submitted: false, suppressed: false, delivered: false, escalated: false };
    }
    try {
      const { client, input, highest } = mapWatchDeltaToInboxEvent(qualifying, options.mcpServers);
      const { event, deduplicated } = options.store.record(client, input);
      if (deduplicated) {
        return { submitted: false, suppressed: true, delivered: false, escalated: false };
      }
      const outcome = await options.router.handleEvent(event);
      const delivered = outcome.action === "triaged" && outcome.delivered && !outcome.noReply;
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
          body: input.summary,
        });
        escalated = true;
      }
      return {
        submitted: true,
        suppressed: outcome.action === "suppressed",
        delivered,
        escalated,
        highestPriority: highest,
      };
    } catch (error) {
      onError(
        `Failed to route Watch delta through InboxRouter: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { submitted: false, suppressed: false, delivered: false, escalated: false };
    }
  };
}
