import {
  type InboxEventInput,
  type InboxEventKind,
  type InboxEventUrgency,
  type InboxHerdrContext,
  InboxHerdrContextSchema,
} from "./store.ts";

export const TOPIC_SLUG_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const IDEMPOTENCY_KEY_PATTERN = /^[a-zA-Z0-9._:/-]{1,128}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

/** Standard ntfy tag shortcodes mapped to real emoji (per ntfy's emoji tag convention). */
const NTFY_TAG_EMOJI: Readonly<Record<string, string>> = {
  red_circle: "🔴",
  orange_circle: "🟠",
  yellow_circle: "🟡",
  green_circle: "🟢",
  large_green_circle: "🟢",
  blue_circle: "🔵",
  white_circle: "⚪",
  black_circle: "⚫",
  white_check_mark: "✅",
  heavy_check_mark: "✅",
  check: "✅",
  x: "❌",
  cross_mark: "❌",
  warning: "⚠️",
  rotating_light: "🚨",
  fire: "🔥",
  skull: "💀",
  boom: "💥",
  exclamation: "❗",
  bangbang: "‼️",
  bell: "🔔",
  no_bell: "🔕",
  information_source: "ℹ️",
  mega: "📢",
  loudspeaker: "📢",
  package: "📦",
  floppy_disk: "💾",
  lock: "🔒",
  unlock: "🔓",
  wrench: "🔧",
  gear: "⚙️",
  hourglass: "⏳",
  stopwatch: "⏱️",
  rocket: "🚀",
  tada: "🎉",
  thumbsup: "👍",
  "+1": "👍",
  thumbsdown: "👎",
  "-1": "👎",
  eyes: "👀",
  chart_with_upwards_trend: "📈",
  chart_with_downwards_trend: "📉",
  computer: "💻",
  desktop_computer: "🖥️",
  globe_with_meridians: "🌐",
  shield: "🛡️",
  satellite: "📡",
  zap: "⚡",
  clock: "🕒",
};

/** Resolves a known ntfy tag shortcode (e.g. `red_circle`) to its emoji, or null. */
export function resolveNtfyTagEmoji(tag: string): string | null {
  const normalized = tag
    .trim()
    .toLowerCase()
    .replace(/^:+|:+$/g, "");
  return NTFY_TAG_EMOJI[normalized] ?? null;
}

/** Splits ntfy tags into deduplicated leading emojis (max 3) and remaining non-emoji label tags. */
export function splitNtfyTags(tags: readonly string[]): {
  readonly emojis: readonly string[];
  readonly labels: readonly string[];
} {
  const emojis: string[] = [];
  const seenEmoji = new Set<string>();
  const labels: string[] = [];
  for (const raw of tags) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const emoji = resolveNtfyTagEmoji(trimmed);
    if (emoji) {
      if (!seenEmoji.has(emoji) && emojis.length < 3) {
        seenEmoji.add(emoji);
        emojis.push(emoji);
      }
    } else {
      labels.push(trimmed);
    }
  }
  return { emojis, labels };
}

const MAX_SUMMARY_CHARS = 300;
const MAX_DETAILS_CHARS = 4096;
const MAX_PROJECT_CHARS = 120;
const MAX_URL_CHARS = 2048;
const MAX_EXTRAS_CHARS = 1024;

export interface MappedPriority {
  readonly urgency: InboxEventUrgency;
  readonly kind: InboxEventKind;
}

export type AdapterParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export interface GotifyNormalizedPayload {
  readonly input: InboxEventInput;
  readonly title: string;
  readonly message: string;
  readonly priority: number;
}

export interface NtfyNormalizedPayload {
  readonly input: InboxEventInput;
  readonly topic: string;
}

export interface PushoverNormalizedPayload {
  readonly input: InboxEventInput;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getMediaType(contentType: string | null): string {
  if (!contentType) return "";
  return contentType.split(";")[0]?.trim().toLowerCase() ?? "";
}

function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  if (maxLength <= 1) return text.slice(0, maxLength);
  return `${text.slice(0, maxLength - 1).trimEnd()}…`;
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length > 0) return trimmed;
  }
  return text.trim();
}

function extractIdempotencyKey(headers: Headers): AdapterParseResult<string | undefined> {
  const raw = headers.get("idempotency-key") ?? headers.get("x-idempotency-key");
  if (raw === null) return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!IDEMPOTENCY_KEY_PATTERN.test(trimmed)) {
    return { ok: false, error: "idempotency_key header contains unsupported characters" };
  }
  return { ok: true, value: trimmed };
}

/**
 * Extracts optional structured Herdr coordinates from `X-Herdr-Machine`, `X-Herdr-Agent`,
 * `X-Herdr-Pane-Id`, and `X-Herdr-Workspace-Id` headers, failing closed on invalid values.
 */
export function extractHerdrContextFromHeaders(
  headers: Headers,
): AdapterParseResult<InboxHerdrContext | undefined> {
  const machine = headers.get("x-herdr-machine")?.trim() ?? "";
  const agent = headers.get("x-herdr-agent")?.trim() ?? "";
  const paneId = headers.get("x-herdr-pane-id")?.trim() ?? "";
  const tabId = headers.get("x-herdr-tab-id")?.trim() ?? "";
  const workspaceId = headers.get("x-herdr-workspace-id")?.trim() ?? "";

  if (!machine && !agent && !paneId && !tabId && !workspaceId) {
    return { ok: true, value: undefined };
  }

  const candidate: Record<string, string> = {};
  if (machine) candidate.machine = machine;
  if (agent) candidate.agent = agent;
  if (paneId) candidate.pane_id = paneId;
  if (tabId) candidate.tab_id = tabId;
  if (workspaceId) candidate.workspace_id = workspaceId;

  const parsed = InboxHerdrContextSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, error: issue?.message ?? "Invalid X-Herdr-* headers" };
  }
  return { ok: true, value: parsed.data };
}

/**
 * Merges an optional body `herdr` object with optional `X-Herdr-*` HTTP headers
 * (body fields take precedence) and validates strictly against `InboxHerdrContextSchema`.
 */
export function mergeHerdrContext(
  bodyHerdr: unknown,
  headers: Headers,
): AdapterParseResult<InboxHerdrContext | undefined> {
  const fromHeaders = extractHerdrContextFromHeaders(headers);
  if (!fromHeaders.ok) return fromHeaders;
  if (bodyHerdr === undefined || bodyHerdr === null) {
    return fromHeaders;
  }
  if (!isPlainObject(bodyHerdr)) {
    return { ok: false, error: "herdr must be an object" };
  }
  const merged: Record<string, unknown> = {
    ...(fromHeaders.value ?? {}),
    ...bodyHerdr,
  };
  const parsed = InboxHerdrContextSchema.safeParse(merged);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path?.length ? `herdr.${issue.path.join(".")}: ` : "";
    return { ok: false, error: `${field}${issue?.message ?? "Invalid herdr context"}` };
  }
  return { ok: true, value: parsed.data };
}

function validateOptionalHttpUrl(raw: unknown): AdapterParseResult<string | undefined> {
  if (raw === undefined || raw === null) return { ok: true, value: undefined };
  if (typeof raw !== "string") return { ok: false, error: "url must be a string" };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (trimmed.length > MAX_URL_CHARS) {
    return { ok: false, error: "url exceeds maximum length" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "url must be a valid http(s) URL" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "url must use http:// or https://" };
  }
  return { ok: true, value: trimmed };
}

function formatBoundedExtras(extras: Record<string, unknown>): string | undefined {
  const keys = Object.keys(extras);
  if (keys.length === 0) return undefined;
  try {
    const serialized = JSON.stringify(extras);
    if (!serialized || serialized === "{}") return undefined;
    return `Extras: ${truncateText(serialized, MAX_EXTRAS_CHARS)}`;
  } catch {
    return undefined;
  }
}

function joinDetails(parts: readonly string[]): string | undefined {
  const nonEmpty = parts.map((p) => p.trim()).filter((p) => p.length > 0);
  if (nonEmpty.length === 0) return undefined;
  return truncateText(nonEmpty.join("\n\n"), MAX_DETAILS_CHARS);
}

/** Validates an ntfy topic slug: `^[a-zA-Z0-9._-]{1,64}$` without `.` or `..` traversal segments. */
export function isValidTopicSlug(topic: string): boolean {
  if (!TOPIC_SLUG_PATTERN.test(topic)) return false;
  if (topic === "." || topic === ".." || topic.includes("..")) return false;
  return true;
}

/**
 * Extracts a Gotify token from `X-Gotify-Key`, `Authorization: Bearer`,
 * or `?token=` (only when `allowQueryToken` is explicitly true).
 */
export function extractGotifyToken(
  headers: Headers,
  url: URL,
  allowQueryToken: boolean,
): string | null {
  const keyHeader = headers.get("x-gotify-key")?.trim();
  if (keyHeader) return keyHeader;

  const authHeader = headers.get("authorization");
  if (authHeader?.startsWith("Bearer ")) {
    const bearer = authHeader.slice("Bearer ".length).trim();
    if (bearer) return bearer;
  }

  if (allowQueryToken) {
    const queryToken = url.searchParams.get("token")?.trim();
    if (queryToken) return queryToken;
  }

  return null;
}

/**
 * Extracts candidate ntfy tokens from `Authorization: Bearer <token>` or
 * `Authorization: Basic <base64>` (checking password first, then username).
 */
export function extractNtfyTokens(headers: Headers): string[] {
  const authHeader = headers.get("authorization");
  if (!authHeader) return [];

  if (authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice("Bearer ".length).trim();
    return token ? [token] : [];
  }

  if (authHeader.startsWith("Basic ")) {
    const encoded = authHeader.slice("Basic ".length).trim();
    if (!encoded || !BASE64_PATTERN.test(encoded)) return [];
    let decoded: string;
    try {
      decoded = Buffer.from(encoded, "base64").toString("utf8");
    } catch {
      return [];
    }
    const sep = decoded.indexOf(":");
    if (sep < 0) return [];
    const user = decoded.slice(0, sep).trim();
    const pass = decoded.slice(sep + 1).trim();
    const candidates: string[] = [];
    if (pass) candidates.push(pass);
    if (user && user !== pass) candidates.push(user);
    return candidates;
  }

  return [];
}

/** Maps Gotify numeric priority (0-3 -> low, 4-7 -> normal, >=8 -> high; kind alert when >=5). */
export function mapGotifyPriority(priority: number): MappedPriority {
  const urgency: InboxEventUrgency = priority <= 3 ? "low" : priority <= 7 ? "normal" : "high";
  const kind: InboxEventKind = priority >= 5 ? "alert" : "update";
  return { urgency, kind };
}

/**
 * Maps ntfy priority (1-2/min/low -> low, 3/default -> normal, 4-5/high/max/urgent -> high).
 * Returns null on invalid values.
 */
export function mapNtfyPriority(raw: string | number | undefined | null): MappedPriority | null {
  if (raw === undefined || raw === null) {
    return { urgency: "normal", kind: "update" };
  }
  const normalized = typeof raw === "number" ? String(raw) : raw.trim().toLowerCase();
  if (!normalized) {
    return { urgency: "normal", kind: "update" };
  }
  switch (normalized) {
    case "1":
    case "2":
    case "min":
    case "low":
      return { urgency: "low", kind: "update" };
    case "3":
    case "default":
      return { urgency: "normal", kind: "update" };
    case "4":
    case "5":
    case "high":
    case "max":
    case "urgent":
      return { urgency: "high", kind: "alert" };
    default:
      return null;
  }
}

/**
 * Maps Pushover priority (-2..-1 -> low, 0 -> normal, 1..2 -> high).
 * Returns null on invalid values.
 */
export function mapPushoverPriority(
  raw: string | number | undefined | null,
): MappedPriority | null {
  if (raw === undefined || raw === null) {
    return { urgency: "normal", kind: "update" };
  }
  let numeric: number;
  if (typeof raw === "number") {
    numeric = raw;
  } else {
    const trimmed = raw.trim();
    if (!trimmed) return { urgency: "normal", kind: "update" };
    if (!/^-?\d+$/.test(trimmed)) return null;
    numeric = Number(trimmed);
  }
  if (!Number.isInteger(numeric) || numeric < -2 || numeric > 2) return null;
  if (numeric <= -1) return { urgency: "low", kind: "update" };
  if (numeric === 0) return { urgency: "normal", kind: "update" };
  return { urgency: "high", kind: "alert" };
}

/** Parses and normalizes a Gotify `POST /gotify/message` payload (JSON or form-urlencoded). */
export function parseGotifyPayload(
  rawBody: string,
  contentType: string | null,
  headers: Headers,
): AdapterParseResult<GotifyNormalizedPayload> {
  const idem = extractIdempotencyKey(headers);
  if (!idem.ok) return idem;

  const mediaType = getMediaType(contentType);
  let record: Record<string, unknown>;

  if (mediaType === "application/x-www-form-urlencoded") {
    const params = new URLSearchParams(rawBody);
    record = {};
    for (const [k, v] of params.entries()) {
      record[k] = v;
    }
  } else if (mediaType === "" || mediaType === "application/json" || mediaType.endsWith("+json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return { ok: false, error: "invalid_json" };
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, error: "payload must be a JSON object" };
    }
    record = parsed;
  } else {
    return { ok: false, error: "unsupported_content_type" };
  }

  if (typeof record.message !== "string" || record.message.trim().length === 0) {
    return { ok: false, error: "message is required" };
  }
  const message = record.message.trim();

  if (record.title !== undefined && record.title !== null && typeof record.title !== "string") {
    return { ok: false, error: "title must be a string" };
  }
  const title = typeof record.title === "string" ? record.title.trim() : "";

  let priority = 0;
  if (record.priority !== undefined && record.priority !== null && record.priority !== "") {
    if (typeof record.priority === "number") {
      if (!Number.isInteger(record.priority) || record.priority < 0 || record.priority > 100) {
        return { ok: false, error: "priority must be an integer between 0 and 100" };
      }
      priority = record.priority;
    } else if (typeof record.priority === "string") {
      const trimmed = record.priority.trim();
      if (!/^\d+$/.test(trimmed)) {
        return { ok: false, error: "priority must be an integer between 0 and 100" };
      }
      const parsedPriority = Number(trimmed);
      if (!Number.isInteger(parsedPriority) || parsedPriority < 0 || parsedPriority > 100) {
        return { ok: false, error: "priority must be an integer between 0 and 100" };
      }
      priority = parsedPriority;
    } else {
      return { ok: false, error: "priority must be an integer between 0 and 100" };
    }
  }

  let extrasSummary: string | undefined;
  let extrasHerdr: unknown;
  if (record.extras !== undefined && record.extras !== null) {
    if (!isPlainObject(record.extras)) {
      return { ok: false, error: "extras must be an object" };
    }
    extrasHerdr = record.extras.herdr;
    extrasSummary = formatBoundedExtras(record.extras);
  }

  const herdr = mergeHerdrContext(extrasHerdr, headers);
  if (!herdr.ok) return herdr;

  const mapped = mapGotifyPriority(priority);
  const summary = truncateText(title || firstNonEmptyLine(message), MAX_SUMMARY_CHARS);
  const detailParts: string[] = [];
  if (title.length > 0 || message !== summary) {
    detailParts.push(message);
  }
  if (extrasSummary) {
    detailParts.push(extrasSummary);
  }
  const details = joinDetails(detailParts);

  return {
    ok: true,
    value: {
      title,
      message,
      priority,
      input: {
        kind: mapped.kind,
        urgency: mapped.urgency,
        summary,
        ...(herdr.value ? { herdr: herdr.value } : {}),
        ...(details ? { details } : {}),
        ...(idem.value ? { idempotency_key: idem.value } : {}),
      },
    },
  };
}

/**
 * Parses and normalizes an ntfy payload from `POST`/`PUT /ntfy/:topic` (plain text + headers
 * or JSON) or root `POST`/`PUT /ntfy` (JSON body with `topic` field, used by Uptime Kuma
 * and Healthchecks).
 */
export function parseNtfyPayload(
  topic: string,
  rawBody: string,
  contentType: string | null,
  headers: Headers,
): AdapterParseResult<NtfyNormalizedPayload> {
  if (topic.length > 0 && !isValidTopicSlug(topic)) {
    return { ok: false, error: "invalid_topic" };
  }

  const idem = extractIdempotencyKey(headers);
  if (!idem.ok) return idem;

  const herdr = extractHerdrContextFromHeaders(headers);
  if (!herdr.ok) return herdr;

  const mediaType = getMediaType(contentType);
  const isJsonBody =
    mediaType === "application/json" ||
    mediaType.endsWith("+json") ||
    (topic.length === 0 && rawBody.trimStart().startsWith("{"));
  let resolvedTopic = topic;
  let title = "";
  let message = "";
  let rawPriority: string | number | undefined;
  let tags: string[] = [];
  let rawClick: unknown;

  if (isJsonBody) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return { ok: false, error: "invalid_json" };
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, error: "payload must be a JSON object" };
    }
    if (parsed.topic !== undefined && parsed.topic !== null) {
      if (typeof parsed.topic !== "string" || !isValidTopicSlug(parsed.topic)) {
        return { ok: false, error: "invalid_topic" };
      }
      if (topic.length > 0 && parsed.topic !== topic) {
        return { ok: false, error: "topic in payload does not match URL topic" };
      }
      resolvedTopic = parsed.topic;
    } else if (topic.length === 0) {
      return { ok: false, error: "invalid_topic" };
    }
    if (parsed.title !== undefined && parsed.title !== null && typeof parsed.title !== "string") {
      return { ok: false, error: "title must be a string" };
    }
    if (
      parsed.message !== undefined &&
      parsed.message !== null &&
      typeof parsed.message !== "string"
    ) {
      return { ok: false, error: "message must be a string" };
    }
    title = typeof parsed.title === "string" ? parsed.title.trim() : "";
    message = typeof parsed.message === "string" ? parsed.message.trim() : "";

    if (
      parsed.priority !== undefined &&
      parsed.priority !== null &&
      typeof parsed.priority !== "string" &&
      typeof parsed.priority !== "number"
    ) {
      return { ok: false, error: "invalid priority" };
    }
    rawPriority =
      typeof parsed.priority === "string" || typeof parsed.priority === "number"
        ? parsed.priority
        : undefined;

    if (parsed.tags !== undefined && parsed.tags !== null) {
      if (Array.isArray(parsed.tags)) {
        if (!parsed.tags.every((t) => typeof t === "string")) {
          return { ok: false, error: "tags must be strings" };
        }
        tags = parsed.tags
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
          .slice(0, 32)
          .map((t) => truncateText(t, 64));
      } else if (typeof parsed.tags === "string") {
        tags = parsed.tags
          .split(",")
          .map((t) => t.trim())
          .filter((t) => t.length > 0)
          .slice(0, 32)
          .map((t) => truncateText(t, 64));
      } else {
        return { ok: false, error: "tags must be an array or comma-separated string" };
      }
    }

    rawClick = parsed.click;
  } else {
    if (topic.length === 0) {
      return { ok: false, error: "invalid_topic" };
    }
    message = rawBody.trim();
    title = (headers.get("title") ?? headers.get("x-title") ?? "").trim();
    rawPriority = headers.get("priority") ?? headers.get("x-priority") ?? undefined;
    const rawTags = headers.get("tags") ?? headers.get("x-tags");
    if (rawTags) {
      tags = rawTags
        .split(",")
        .map((t) => t.trim())
        .filter((t) => t.length > 0)
        .slice(0, 32)
        .map((t) => truncateText(t, 64));
    }
    rawClick = headers.get("click") ?? headers.get("x-click") ?? undefined;
  }

  if (!title && !message) {
    return { ok: false, error: "message or title is required" };
  }

  const mapped = mapNtfyPriority(rawPriority);
  if (!mapped) {
    return { ok: false, error: "invalid priority" };
  }

  const click = validateOptionalHttpUrl(rawClick);
  if (!click.ok) return click;

  const { emojis, labels } = splitNtfyTags(tags);
  const rawSummary = title || firstNonEmptyLine(message);
  const emojiPrefix = emojis.filter((e) => !rawSummary.startsWith(e)).join("");
  const summary = truncateText(
    emojiPrefix ? `${emojiPrefix} ${rawSummary}` : rawSummary,
    MAX_SUMMARY_CHARS,
  );
  const detailParts: string[] = [];
  if (message && (title.length > 0 || message !== rawSummary)) {
    detailParts.push(message);
  }
  const metaLines: string[] = [];
  if (labels.length > 0) metaLines.push(`Tags: ${labels.join(", ")}`);
  if (click.value) metaLines.push(`Click: ${click.value}`);
  if (metaLines.length > 0) detailParts.push(metaLines.join("\n"));

  const details = joinDetails(detailParts);

  return {
    ok: true,
    value: {
      topic: resolvedTopic,
      input: {
        kind: mapped.kind,
        urgency: mapped.urgency,
        project: resolvedTopic,
        summary,
        ...(herdr.value ? { herdr: herdr.value } : {}),
        ...(details ? { details } : {}),
        ...(idem.value ? { idempotency_key: idem.value } : {}),
      },
    },
  };
}

/**
 * Parses raw Pushover body (form-urlencoded or JSON) into a record so the caller can
 * authenticate `token` before validating message fields.
 */
export function parsePushoverRawBody(
  rawBody: string,
  contentType: string | null,
): AdapterParseResult<Record<string, unknown>> {
  const mediaType = getMediaType(contentType);
  if (mediaType === "application/json" || mediaType.endsWith("+json")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody);
    } catch {
      return { ok: false, error: "invalid_json" };
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, error: "payload must be a JSON object" };
    }
    return { ok: true, value: parsed };
  }

  if (mediaType === "" || mediaType === "application/x-www-form-urlencoded") {
    const params = new URLSearchParams(rawBody);
    const record: Record<string, unknown> = {};
    for (const [k, v] of params.entries()) {
      record[k] = v;
    }
    return { ok: true, value: record };
  }

  return { ok: false, error: "unsupported_content_type" };
}

/** Normalizes an authenticated Pushover payload record into `InboxEventInput`. */
export function normalizePushoverPayload(
  record: Record<string, unknown>,
  headers: Headers,
): AdapterParseResult<PushoverNormalizedPayload> {
  const idem = extractIdempotencyKey(headers);
  if (!idem.ok) return idem;

  const herdr = extractHerdrContextFromHeaders(headers);
  if (!herdr.ok) return herdr;

  if (typeof record.message !== "string" || record.message.trim().length === 0) {
    return { ok: false, error: "message cannot be blank" };
  }
  const message = record.message.trim();

  if (record.title !== undefined && record.title !== null && typeof record.title !== "string") {
    return { ok: false, error: "title must be a string" };
  }
  const title = typeof record.title === "string" ? record.title.trim() : "";

  if (
    record.priority !== undefined &&
    record.priority !== null &&
    typeof record.priority !== "string" &&
    typeof record.priority !== "number"
  ) {
    return { ok: false, error: "priority must be an integer between -2 and 2" };
  }
  const mapped = mapPushoverPriority(
    typeof record.priority === "string" || typeof record.priority === "number"
      ? record.priority
      : undefined,
  );
  if (!mapped) {
    return { ok: false, error: "priority must be an integer between -2 and 2" };
  }

  const urlRes = validateOptionalHttpUrl(record.url);
  if (!urlRes.ok) return urlRes;

  if (
    record.url_title !== undefined &&
    record.url_title !== null &&
    typeof record.url_title !== "string"
  ) {
    return { ok: false, error: "url_title must be a string" };
  }
  const urlTitle =
    typeof record.url_title === "string" ? truncateText(record.url_title.trim(), 200) : "";

  if (record.device !== undefined && record.device !== null && typeof record.device !== "string") {
    return { ok: false, error: "device must be a string" };
  }
  const device =
    typeof record.device === "string" && record.device.trim().length > 0
      ? truncateText(record.device.trim(), MAX_PROJECT_CHARS)
      : undefined;

  const summary = truncateText(title || firstNonEmptyLine(message), MAX_SUMMARY_CHARS);
  const detailParts: string[] = [];
  if (title.length > 0 || message !== summary) {
    detailParts.push(message);
  }
  if (urlRes.value) {
    detailParts.push(urlTitle ? `${urlTitle}: ${urlRes.value}` : `URL: ${urlRes.value}`);
  }
  const details = joinDetails(detailParts);

  return {
    ok: true,
    value: {
      input: {
        kind: mapped.kind,
        urgency: mapped.urgency,
        ...(device ? { project: device } : {}),
        ...(herdr.value ? { herdr: herdr.value } : {}),
        summary,
        ...(details ? { details } : {}),
        ...(idem.value ? { idempotency_key: idem.value } : {}),
      },
    },
  };
}

/** Derives a deterministic positive 31-bit integer ID from an inbox `event_id` for Gotify receipts. */
export function gotifyEventNumericId(eventId: string): number {
  const hex = eventId.startsWith("evt_") ? eventId.slice(4, 12) : eventId.slice(0, 8);
  const parsed = Number.parseInt(hex, 16);
  if (!Number.isFinite(parsed) || parsed <= 0) return 1;
  return parsed & 0x7fffffff || 1;
}

export function buildGotifyReceipt(
  eventId: string,
  createdAt: number,
  meta: { title: string; message: string; priority: number },
): {
  id: number;
  appid: number;
  message: string;
  title: string;
  priority: number;
  date: string;
} {
  return {
    id: gotifyEventNumericId(eventId),
    appid: 1,
    message: meta.message,
    title: meta.title,
    priority: meta.priority,
    date: new Date(createdAt).toISOString(),
  };
}

export function buildNtfyReceipt(
  eventId: string,
  createdAt: number,
  topic: string,
): {
  id: string;
  time: number;
  event: "message";
  topic: string;
} {
  return {
    id: eventId,
    time: Math.floor(createdAt / 1000),
    event: "message",
    topic,
  };
}

export function buildPushoverReceipt(eventId: string): {
  status: 1;
  request: string;
} {
  return {
    status: 1,
    request: eventId,
  };
}
