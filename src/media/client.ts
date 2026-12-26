import { z } from "zod";
import {
  assertSafeHomelabUrl,
  type DnsResolver,
  fetchBounded,
  readBoundedBody,
  redactHomelabText,
} from "../integrations/http.ts";
import { formatUntrustedOutput } from "../integrations/output.ts";
import {
  type ArrRequestContext,
  addRadarrMovie,
  addSonarrSeries,
  inspectProwlarr,
  inspectRadarr,
  inspectSonarr,
  type ProwlarrInspectAction,
  type RadarrInspectAction,
  type RadarrWriteAction,
  runRadarrAction,
  runSonarrAction,
  type SonarrInspectAction,
  type SonarrWriteAction,
} from "./arr.ts";
import type { MediaConfig } from "./integration.ts";
import {
  inspectNzbget,
  type NzbgetInspectAction,
  type NzbgetRequestContext,
  type NzbgetWriteAction,
  runNzbgetAction,
} from "./nzbget.ts";

export type MediaFetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface MediaClientOptions {
  fetchImpl?: MediaFetchFn;
  env?: Record<string, string | undefined>;
  resolveDns?: DnsResolver;
}

export const PLEX_MEDIA_TYPES = ["movie", "show", "episode", "artist", "album"] as const;
export type PlexMediaType = (typeof PLEX_MEDIA_TYPES)[number];

export const PLEX_LIBRARY_MODES = [
  "sections",
  "collections",
  "item",
  "on_deck",
  "playlists",
] as const;
export type PlexLibraryMode = (typeof PLEX_LIBRARY_MODES)[number];

export const PLEX_ITEM_ACTIONS = [
  "scrobble",
  "unscrobble",
  "collection_add",
  "collection_remove",
  "label_add",
  "label_remove",
  "playlist_add",
] as const;
export type PlexItemAction = (typeof PLEX_ITEM_ACTIONS)[number];

export const PLEX_COLLECTION_MEDIA_TYPES = ["movie", "show"] as const;
export type PlexCollectionMediaType = (typeof PLEX_COLLECTION_MEDIA_TYPES)[number];

export const TAUTULLI_ACTIONS = ["activity", "recently_added", "history"] as const;
export type TautulliAction = (typeof TAUTULLI_ACTIONS)[number];

export const SEERR_REQUEST_FILTERS = [
  "all",
  "pending",
  "approved",
  "processing",
  "available",
  "unavailable",
  "failed",
  "deleted",
  "completed",
] as const;
export type SeerrRequestFilter = (typeof SEERR_REQUEST_FILTERS)[number];

export const SEERR_MEDIA_TYPES = ["movie", "tv"] as const;
export type SeerrMediaType = (typeof SEERR_MEDIA_TYPES)[number];

export const SEERR_MODIFY_ACTIONS = ["approve", "decline", "retry", "delete", "update"] as const;
export type SeerrModifyAction = (typeof SEERR_MODIFY_ACTIONS)[number];

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_PLEX_LIMIT = 25;
const MAX_TAUTULLI_LIMIT = 25;
const MAX_SEERR_LIMIT = 25;
const MAX_SEASONS = 50;

const NUMERIC_ID_RE = /^\d{1,12}$/;

const SEERR_REQUEST_STATUS_LABELS: Readonly<Record<number, string>> = {
  1: "pending",
  2: "approved",
  3: "declined",
  4: "failed",
  5: "completed",
};

const SEERR_MEDIA_STATUS_LABELS: Readonly<Record<number, string>> = {
  1: "unknown",
  2: "pending",
  3: "processing",
  4: "partially_available",
  5: "available",
  6: "blacklisted",
  7: "deleted",
};

// ---------------------------------------------------------------------------
// Zod response schemas (tolerant of extra fields, strict on used fields)
// ---------------------------------------------------------------------------

const PlexTagSchema = z
  .object({
    tag: z.string().optional(),
  })
  .passthrough();

const PlexMetadataItemSchema = z
  .object({
    ratingKey: z.union([z.string(), z.number()]).optional(),
    key: z.string().optional(),
    type: z.string().optional(),
    title: z.string().optional(),
    parentTitle: z.string().optional(),
    grandparentTitle: z.string().optional(),
    librarySectionTitle: z.string().optional(),
    librarySectionID: z.union([z.string(), z.number()]).optional(),
    year: z.number().int().optional(),
    rating: z.number().optional(),
    audienceRating: z.number().optional(),
    viewCount: z.number().int().optional(),
    addedAt: z.number().optional(),
    duration: z.number().optional(),
    summary: z.string().optional(),
    index: z.number().int().optional(),
    parentIndex: z.number().int().optional(),
    Genre: z.array(PlexTagSchema).optional(),
    Collection: z.array(PlexTagSchema).optional(),
    Label: z.array(PlexTagSchema).optional(),
    childCount: z.number().int().optional(),
    leafCount: z.number().int().optional(),
    playlistType: z.string().optional(),
  })
  .passthrough();

const PlexIdentityResponseSchema = z
  .object({
    MediaContainer: z
      .object({
        machineIdentifier: z.string().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const PlexDirectorySchema = z
  .object({
    key: z.union([z.string(), z.number()]).optional(),
    title: z.string().optional(),
    type: z.string().optional(),
    agent: z.string().optional(),
    scanner: z.string().optional(),
    refreshing: z.boolean().optional(),
  })
  .passthrough();

const PlexHubSchema = z
  .object({
    type: z.string().optional(),
    title: z.string().optional(),
    Metadata: z.array(PlexMetadataItemSchema).optional(),
  })
  .passthrough();

const PlexContainerResponseSchema = z
  .object({
    MediaContainer: z
      .object({
        size: z.number().int().nonnegative().optional(),
        totalSize: z.number().int().nonnegative().optional(),
        Hub: z.array(PlexHubSchema).optional(),
        Metadata: z.array(PlexMetadataItemSchema).optional(),
        Directory: z.array(PlexDirectorySchema).optional(),
      })
      .passthrough(),
  })
  .passthrough();

const TautulliEnvelopeSchema = z
  .object({
    response: z
      .object({
        result: z.string(),
        message: z.string().nullable().optional(),
        data: z.unknown().optional(),
      })
      .passthrough(),
  })
  .passthrough();

const TautulliSessionSchema = z
  .object({
    session_key: z.union([z.string(), z.number()]).optional(),
    title: z.string().optional(),
    full_title: z.string().optional(),
    grandparent_title: z.string().optional(),
    parent_title: z.string().optional(),
    media_type: z.string().optional(),
    year: z.union([z.string(), z.number()]).optional(),
    state: z.string().optional(),
    progress_percent: z.union([z.string(), z.number()]).optional(),
    transcode_decision: z.string().optional(),
    quality_profile: z.string().optional(),
    stream_video_resolution: z.string().optional(),
    bandwidth: z.union([z.string(), z.number()]).optional(),
    friendly_name: z.string().optional(),
    user: z.string().optional(),
    player: z.string().optional(),
    product: z.string().optional(),
  })
  .passthrough();

const TautulliActivityDataSchema = z
  .object({
    stream_count: z.union([z.string(), z.number()]).optional(),
    stream_count_direct_play: z.union([z.string(), z.number()]).optional(),
    stream_count_direct_stream: z.union([z.string(), z.number()]).optional(),
    stream_count_transcode: z.union([z.string(), z.number()]).optional(),
    total_bandwidth: z.union([z.string(), z.number()]).optional(),
    lan_bandwidth: z.union([z.string(), z.number()]).optional(),
    wan_bandwidth: z.union([z.string(), z.number()]).optional(),
    sessions: z.array(TautulliSessionSchema).optional(),
  })
  .passthrough();

const TautulliRecentlyAddedItemSchema = z
  .object({
    rating_key: z.union([z.string(), z.number()]).optional(),
    media_type: z.string().optional(),
    title: z.string().optional(),
    parent_title: z.string().optional(),
    grandparent_title: z.string().optional(),
    library_name: z.string().optional(),
    year: z.union([z.string(), z.number()]).optional(),
    added_at: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough();

const TautulliRecentlyAddedDataSchema = z
  .object({
    recently_added: z.array(TautulliRecentlyAddedItemSchema).optional(),
  })
  .passthrough();

const TautulliHistoryItemSchema = z
  .object({
    id: z.union([z.string(), z.number()]).optional(),
    media_type: z.string().optional(),
    full_title: z.string().optional(),
    title: z.string().optional(),
    year: z.union([z.string(), z.number()]).optional(),
    friendly_name: z.string().optional(),
    user: z.string().optional(),
    player: z.string().optional(),
    state: z.string().nullable().optional(),
    percent_complete: z.union([z.string(), z.number()]).optional(),
    date: z.union([z.string(), z.number()]).optional(),
    stopped: z.union([z.string(), z.number()]).optional(),
    watched_status: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough();

const TautulliHistoryDataSchema = z
  .object({
    recordsTotal: z.number().int().nonnegative().optional(),
    recordsFiltered: z.number().int().nonnegative().optional(),
    data: z.array(TautulliHistoryItemSchema).optional(),
  })
  .passthrough();

const SeerrUserSchema = z
  .object({
    id: z.number().int().optional(),
    displayName: z.string().nullable().optional(),
    plexUsername: z.string().nullable().optional(),
    username: z.string().nullable().optional(),
  })
  .passthrough();

const SeerrMediaInfoSchema = z
  .object({
    id: z.number().int().optional(),
    tmdbId: z.number().int().optional(),
    tvdbId: z.number().int().nullable().optional(),
    mediaType: z.string().optional(),
    status: z.number().int().optional(),
    status4k: z.number().int().optional(),
    externalServiceSlug: z.string().nullable().optional(),
  })
  .passthrough();

const SeerrSeasonSchema = z
  .object({
    id: z.number().int().optional(),
    seasonNumber: z.number().int(),
    status: z.number().int().optional(),
  })
  .passthrough();

const SeerrRequestItemSchema = z
  .object({
    id: z.number().int(),
    status: z.number().int(),
    type: z.string().optional(),
    is4k: z.boolean().optional(),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
    media: SeerrMediaInfoSchema.nullable().optional(),
    requestedBy: SeerrUserSchema.nullable().optional(),
    modifiedBy: SeerrUserSchema.nullable().optional(),
    seasons: z.array(SeerrSeasonSchema).nullable().optional(),
  })
  .passthrough();

const SeerrRequestListSchema = z
  .object({
    pageInfo: z
      .object({
        pages: z.number().int().nonnegative().optional(),
        pageSize: z.number().int().nonnegative().optional(),
        results: z.number().int().nonnegative().optional(),
        page: z.number().int().nonnegative().optional(),
      })
      .passthrough()
      .optional(),
    results: z.array(SeerrRequestItemSchema),
  })
  .passthrough();

const SeerrSearchResultItemSchema = z
  .object({
    id: z.number().int(),
    mediaType: z.string().optional(),
    title: z.string().nullable().optional(),
    name: z.string().nullable().optional(),
    originalTitle: z.string().nullable().optional(),
    originalName: z.string().nullable().optional(),
    releaseDate: z.string().nullable().optional(),
    firstAirDate: z.string().nullable().optional(),
    overview: z.string().nullable().optional(),
    mediaInfo: SeerrMediaInfoSchema.nullable().optional(),
  })
  .passthrough();

const SeerrSearchResponseSchema = z
  .object({
    page: z.number().int().nonnegative().optional(),
    totalPages: z.number().int().nonnegative().optional(),
    totalResults: z.number().int().nonnegative().optional(),
    results: z.array(SeerrSearchResultItemSchema),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Input validation, redaction, and bounded formatting helpers
// ---------------------------------------------------------------------------

export function assertValidSectionId(raw: string): string {
  const trimmed = raw.trim();
  if (!NUMERIC_ID_RE.test(trimmed)) {
    throw new Error("Invalid Plex section_id: expected 1-12 digits");
  }
  return trimmed;
}

export function assertValidPositiveInt(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
    throw new Error(`Invalid ${label}: expected a positive integer`);
  }
  return value;
}

export function normalizeSeerrSeasons(
  mediaType: SeerrMediaType,
  seasons: readonly number[] | "all" | undefined,
): number[] | "all" | undefined {
  if (seasons === undefined) return undefined;
  if (mediaType === "movie") {
    throw new Error("seasons is only valid for tv requests, not movie requests");
  }
  if (seasons === "all") return "all";
  if (!Array.isArray(seasons) || seasons.length === 0) {
    throw new Error("seasons must be 'all' or a non-empty list of positive season numbers");
  }
  if (seasons.length > MAX_SEASONS) {
    throw new Error(`seasons cannot contain more than ${MAX_SEASONS} entries`);
  }
  const unique = new Set<number>();
  for (const s of seasons) {
    if (!Number.isInteger(s) || s < 1 || s > 200) {
      throw new Error("Each season number must be an integer between 1 and 200");
    }
    unique.add(s);
  }
  return [...unique].sort((a, b) => a - b);
}

/**
 * Redacts explicit tokens, Plex/Seerr/Tautulli header & query secrets,
 * JWTs, URL credentials, env assignments, and host paths.
 */
export function redactMediaText(
  text: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  return redactHomelabText(text, secrets);
}

function clipText(
  value: string | null | undefined,
  maxChars: number,
): { text: string; clipped: boolean } {
  const normalized = (value ?? "").replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return { text: normalized, clipped: false };
  return { text: `${normalized.slice(0, Math.max(1, maxChars - 1))}…`, clipped: true };
}

function toIntOrUndefined(value: string | number | undefined): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return Math.trunc(n);
  }
  return undefined;
}

function toEpochIso(value: string | number | undefined): string | undefined {
  const num = toIntOrUndefined(value);
  if (num === undefined || num <= 0) return undefined;
  const ms = num > 1_000_000_000_000 ? num : num * 1000;
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
}

/**
 * Formats a media payload inside an untrusted `<external_data>` envelope while
 * strictly enforcing `maxChars` total output length and preventing XML tag breakout.
 */
export type MediaSubsystemName =
  | "plex"
  | "tautulli"
  | "seerr"
  | "sonarr"
  | "radarr"
  | "prowlarr"
  | "nzbget";

export function formatUntrustedMediaOutput(
  source: MediaSubsystemName,
  kind: string,
  payload: Record<string, unknown>,
  maxChars: number,
): string {
  return formatUntrustedOutput(source, kind, payload, {
    maxChars,
    trimmableKeys: [
      "items",
      "sessions",
      "requests",
      "results",
      "history",
      "recently_added",
      "series",
      "movies",
      "queue",
      "calendar",
      "records",
      "indexers",
      "groups",
      "sections",
      "collections",
      "playlists",
    ],
  });
}

// ---------------------------------------------------------------------------
// MediaClient
// ---------------------------------------------------------------------------

export class MediaClient {
  private readonly config: MediaConfig;
  private readonly fetchImpl: MediaFetchFn;
  private readonly env: Record<string, string | undefined>;
  private readonly resolveDns?: DnsResolver;

  constructor(config: MediaConfig, options: MediaClientOptions = {}) {
    this.config = config;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.env = options.env ?? process.env;
    this.resolveDns = options.resolveDns;
  }

  get maxOutputChars(): number {
    return this.config.max_output_chars;
  }

  private getAllSecrets(): string[] {
    return [
      this.env[this.config.plex.token_env],
      this.env[this.config.tautulli.token_env],
      this.env[this.config.seerr.token_env],
      this.env[this.config.sonarr.token_env],
      this.env[this.config.radarr.token_env],
      this.env[this.config.prowlarr.token_env],
      this.env[this.config.nzbget.password_env],
    ].filter((v): v is string => Boolean(v?.trim()));
  }

  private resolveSubsystemToken(
    subsystem: "plex" | "tautulli" | "seerr" | "sonarr" | "radarr" | "prowlarr",
  ): string {
    const tokenEnv = this.config[subsystem].token_env;
    const token = (this.env[tokenEnv] ?? "").trim();
    if (!token) {
      throw new Error(
        `${subsystem} token is missing: set ${tokenEnv} in .env.local (managed by Varlock)`,
      );
    }
    return token;
  }

  private resolveNzbgetBasicAuthHeader(): Record<string, string> {
    const userEnv = this.config.nzbget.username_env;
    const passEnv = this.config.nzbget.password_env;
    const user = (this.env[userEnv] ?? "").trim();
    const pass = (this.env[passEnv] ?? "").trim();
    if (!user || !pass) {
      throw new Error(
        `nzbget credentials are missing: set ${userEnv} and ${passEnv} in .env.local (managed by Varlock)`,
      );
    }
    const encoded = Buffer.from(`${user}:${pass}`, "utf8").toString("base64");
    return { Authorization: `Basic ${encoded}` };
  }

  private async requestJson<T>(params: {
    subsystem: MediaSubsystemName;
    path: string;
    query?: Record<string, string | number | undefined>;
    headers?: Record<string, string>;
    method?: "GET" | "POST" | "PUT" | "DELETE";
    body?: Record<string, unknown>;
    schema?: z.ZodType<T>;
    allowEmpty?: boolean;
  }): Promise<T> {
    const subCfg = this.config[params.subsystem];
    if (!subCfg.enabled) {
      throw new Error(`media.${params.subsystem} is disabled in configuration`);
    }
    const baseRaw = subCfg.base_url.trim();
    if (!baseRaw) {
      throw new Error(`media.${params.subsystem}.base_url is not configured`);
    }

    const secrets = this.getAllSecrets();
    const safeBase = await assertSafeHomelabUrl(baseRaw, {
      allowInsecureLocal: subCfg.allow_insecure_local,
      label: `media.${params.subsystem}.base_url`,
      resolveDns: this.resolveDns,
    });

    const baseStr = safeBase.toString().replace(/\/+$/, "");
    const relPath = params.path.startsWith("/") ? params.path : `/${params.path}`;
    const targetUrl = new URL(`${baseStr}${relPath}`);
    if (params.query) {
      for (const [k, v] of Object.entries(params.query)) {
        if (v !== undefined && v !== "") {
          targetUrl.searchParams.set(k, String(v));
        }
      }
    }

    const headers: Record<string, string> = {
      Accept: "application/json",
      ...(params.body ? { "Content-Type": "application/json" } : {}),
      ...(params.headers ?? {}),
    };
    const response = await fetchBounded(targetUrl.toString(), {
      method: params.method ?? "GET",
      headers,
      body: params.body ? JSON.stringify(params.body) : undefined,
      redirect: "manual",
      timeoutMs: this.config.timeout_ms,
      fetchImpl: this.fetchImpl,
      label: params.subsystem,
      secrets,
      redactHostPaths: true,
    });

    if (response.status >= 300 && response.status < 400) {
      throw new Error(
        `${params.subsystem} rejected redirect response (HTTP ${response.status}); point base_url directly at the service`,
      );
    }

    const { text, exceeded } = await readBoundedBody(response, MAX_RESPONSE_BYTES);
    if (!response.ok) {
      const snippet = redactMediaText(text.replace(/\s+/g, " ").trim().slice(0, 240), secrets);
      throw new Error(
        `${params.subsystem} API error (HTTP ${response.status})${snippet ? `: ${snippet}` : ""}`,
      );
    }
    if (exceeded) {
      throw new Error(
        `${params.subsystem} response exceeded ${MAX_RESPONSE_BYTES} byte safety limit`,
      );
    }

    if (params.allowEmpty && text.trim() === "") {
      return undefined as T;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error(`${params.subsystem} returned non-JSON response`);
    }

    if (!params.schema) {
      return parsed as T;
    }

    const validated = params.schema.safeParse(parsed);
    if (!validated.success) {
      const issue = validated.error.issues[0];
      const pathStr = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
      throw new Error(
        `${params.subsystem} returned unexpected response schema${pathStr}: ${issue?.message ?? "validation failed"}`,
      );
    }
    return validated.data;
  }

  // -------------------------------------------------------------------------
  // Plex (read-only)
  // -------------------------------------------------------------------------

  private formatPlexItem(
    item: z.infer<typeof PlexMetadataItemSchema>,
    secrets: readonly string[],
  ): { record: Record<string, unknown>; clipped: boolean } {
    const title = clipText(redactMediaText(item.title ?? "Untitled", secrets), 140);
    const parent = item.parentTitle
      ? clipText(redactMediaText(item.parentTitle, secrets), 100)
      : null;
    const grandparent = item.grandparentTitle
      ? clipText(redactMediaText(item.grandparentTitle, secrets), 100)
      : null;
    const summary = item.summary ? clipText(redactMediaText(item.summary, secrets), 240) : null;
    const library = item.librarySectionTitle
      ? clipText(redactMediaText(item.librarySectionTitle, secrets), 80)
      : null;
    const addedAt = toEpochIso(item.addedAt);
    const clipped = Boolean(
      title.clipped ||
        parent?.clipped ||
        grandparent?.clipped ||
        summary?.clipped ||
        library?.clipped,
    );

    const record: Record<string, unknown> = {
      ...(item.ratingKey !== undefined ? { rating_key: String(item.ratingKey) } : {}),
      type: item.type ?? "unknown",
      title: title.text,
      ...(item.year !== undefined ? { year: item.year } : {}),
      ...(library?.text ? { library_section: library.text } : {}),
      ...(grandparent?.text ? { grandparent_title: grandparent.text } : {}),
      ...(parent?.text ? { parent_title: parent.text } : {}),
      ...(item.parentIndex !== undefined ? { season_number: item.parentIndex } : {}),
      ...(item.index !== undefined ? { index: item.index } : {}),
      ...(addedAt ? { added_at: addedAt } : {}),
      ...(item.viewCount !== undefined ? { view_count: item.viewCount } : {}),
      ...(item.rating !== undefined ? { rating: item.rating } : {}),
      ...(summary?.text ? { summary: summary.text } : {}),
    };
    return { record, clipped };
  }

  async searchPlexLibrary(input: {
    query: string;
    mediaType?: PlexMediaType;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const query = input.query.trim();
    if (!query) {
      throw new Error("Plex search query must not be empty");
    }
    const limit = Math.min(Math.max(input.limit ?? 10, 1), MAX_PLEX_LIMIT);
    const token = this.resolveSubsystemToken("plex");
    const secrets = this.getAllSecrets();

    const data = await this.requestJson({
      subsystem: "plex",
      path: "/hubs/search",
      query: { query, limit },
      headers: { "X-Plex-Token": token },
      schema: PlexContainerResponseSchema,
    });

    const rawItems: Array<z.infer<typeof PlexMetadataItemSchema>> = [];
    if (data.MediaContainer.Hub) {
      for (const hub of data.MediaContainer.Hub) {
        if (hub.Metadata) {
          rawItems.push(...hub.Metadata);
        }
      }
    }
    if (data.MediaContainer.Metadata) {
      rawItems.push(...data.MediaContainer.Metadata);
    }

    const filtered = input.mediaType
      ? rawItems.filter((item) => item.type === input.mediaType)
      : rawItems;

    let truncated = filtered.length > limit;
    const items = filtered.slice(0, limit).map((item) => {
      const formatted = this.formatPlexItem(item, secrets);
      if (formatted.clipped) truncated = true;
      return formatted.record;
    });

    return {
      query,
      ...(input.mediaType ? { media_type: input.mediaType } : {}),
      total: filtered.length,
      count: items.length,
      truncated,
      items,
    };
  }

  async listPlexRecentlyAdded(input: {
    sectionId?: string;
    mediaType?: PlexMediaType;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const limit = Math.min(Math.max(input.limit ?? 10, 1), MAX_PLEX_LIMIT);
    const sectionId = input.sectionId ? assertValidSectionId(input.sectionId) : undefined;
    const token = this.resolveSubsystemToken("plex");
    const secrets = this.getAllSecrets();

    const path = sectionId
      ? `/library/sections/${sectionId}/recentlyAdded`
      : "/library/recentlyAdded";

    const data = await this.requestJson({
      subsystem: "plex",
      path,
      query: {
        "X-Plex-Container-Start": 0,
        "X-Plex-Container-Size": limit,
      },
      headers: { "X-Plex-Token": token },
      schema: PlexContainerResponseSchema,
    });

    const rawItems = data.MediaContainer.Metadata ?? [];
    const filtered = input.mediaType
      ? rawItems.filter((item) => item.type === input.mediaType)
      : rawItems;

    const totalSize = data.MediaContainer.totalSize ?? filtered.length;
    let truncated = totalSize > limit || filtered.length > limit;
    const items = filtered.slice(0, limit).map((item) => {
      const formatted = this.formatPlexItem(item, secrets);
      if (formatted.clipped) truncated = true;
      return formatted.record;
    });

    return {
      ...(sectionId ? { section_id: sectionId } : {}),
      ...(input.mediaType ? { media_type: input.mediaType } : {}),
      total: totalSize,
      count: items.length,
      truncated,
      items,
    };
  }

  async inspectPlexLibrary(input: {
    mode?: PlexLibraryMode;
    sectionId?: string;
    ratingKey?: string;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const token = this.resolveSubsystemToken("plex");
    const secrets = this.getAllSecrets();
    const limit = Math.min(Math.max(input.limit ?? 20, 1), MAX_PLEX_LIMIT);
    const resolvedMode: PlexLibraryMode =
      input.mode ?? (input.ratingKey ? "item" : input.sectionId ? "collections" : "sections");

    if (resolvedMode === "on_deck") {
      const data = await this.requestJson({
        subsystem: "plex",
        path: "/library/onDeck",
        query: { "X-Plex-Container-Start": 0, "X-Plex-Container-Size": limit },
        headers: { "X-Plex-Token": token },
        schema: PlexContainerResponseSchema,
      });
      const rawItems = data.MediaContainer.Metadata ?? [];
      let truncated = rawItems.length > limit;
      const items = rawItems.slice(0, limit).map((item) => {
        const formatted = this.formatPlexItem(item, secrets);
        if (formatted.clipped) truncated = true;
        return formatted.record;
      });
      return {
        mode: "on_deck",
        total: data.MediaContainer.totalSize ?? rawItems.length,
        count: items.length,
        truncated,
        items,
      };
    }

    if (resolvedMode === "playlists") {
      const data = await this.requestJson({
        subsystem: "plex",
        path: "/playlists",
        headers: { "X-Plex-Token": token },
        schema: PlexContainerResponseSchema,
      });
      const rawPlaylists = data.MediaContainer.Metadata ?? [];
      let truncated = rawPlaylists.length > limit;
      const playlists = rawPlaylists.slice(0, limit).map((p) => {
        const title = clipText(redactMediaText(p.title ?? "Untitled", secrets), 120);
        if (title.clipped) truncated = true;
        return {
          ...(p.ratingKey !== undefined ? { playlist_id: String(p.ratingKey) } : {}),
          title: title.text,
          ...(p.playlistType ? { playlist_type: p.playlistType } : {}),
          ...(p.leafCount !== undefined ? { item_count: p.leafCount } : {}),
        };
      });
      return {
        mode: "playlists",
        total: rawPlaylists.length,
        count: playlists.length,
        truncated,
        playlists,
      };
    }

    if (resolvedMode === "item" || input.ratingKey) {
      const ratingKey = assertValidSectionId(input.ratingKey ?? "");
      const data = await this.requestJson({
        subsystem: "plex",
        path: `/library/metadata/${ratingKey}`,
        headers: { "X-Plex-Token": token },
        schema: PlexContainerResponseSchema,
      });
      const raw = data.MediaContainer.Metadata?.[0];
      if (!raw) {
        throw new Error(`Plex item ${ratingKey} not found`);
      }
      const formatted = this.formatPlexItem(raw, secrets);
      const genres = (raw.Genre ?? [])
        .map((g) => g.tag?.trim())
        .filter((v): v is string => Boolean(v))
        .slice(0, 12);
      const collections = (raw.Collection ?? [])
        .map((c) => c.tag?.trim())
        .filter((v): v is string => Boolean(v))
        .slice(0, 12);
      const labels = (raw.Label ?? [])
        .map((l) => l.tag?.trim())
        .filter((v): v is string => Boolean(v))
        .slice(0, 12);
      return {
        mode: "item",
        item: {
          ...formatted.record,
          ...(raw.librarySectionID !== undefined
            ? { section_id: String(raw.librarySectionID) }
            : {}),
          ...(genres.length > 0 ? { genres } : {}),
          ...(collections.length > 0 ? { collections } : {}),
          ...(labels.length > 0 ? { labels } : {}),
        },
      };
    }

    if (resolvedMode === "collections" || input.sectionId) {
      const sectionId = assertValidSectionId(input.sectionId ?? "");
      const data = await this.requestJson({
        subsystem: "plex",
        path: `/library/sections/${sectionId}/collections`,
        headers: { "X-Plex-Token": token },
        schema: PlexContainerResponseSchema,
      });
      const rawCollections = data.MediaContainer.Metadata ?? [];
      let truncated = rawCollections.length > limit;
      const collections = rawCollections.slice(0, limit).map((c) => {
        const title = clipText(redactMediaText(c.title ?? "Untitled", secrets), 120);
        if (title.clipped) truncated = true;
        return {
          ...(c.ratingKey !== undefined ? { rating_key: String(c.ratingKey) } : {}),
          title: title.text,
          ...(c.childCount !== undefined ? { item_count: c.childCount } : {}),
        };
      });
      return {
        mode: "collections",
        section_id: sectionId,
        total: rawCollections.length,
        count: collections.length,
        truncated,
        collections,
      };
    }

    const data = await this.requestJson({
      subsystem: "plex",
      path: "/library/sections",
      headers: { "X-Plex-Token": token },
      schema: PlexContainerResponseSchema,
    });
    const dirs = data.MediaContainer.Directory ?? [];
    const sections = dirs.slice(0, 50).map((d) => ({
      section_id: String(d.key ?? ""),
      title: clipText(redactMediaText(d.title ?? "Untitled", secrets), 80).text,
      type: d.type ?? "unknown",
      ...(d.refreshing !== undefined ? { refreshing: d.refreshing } : {}),
    }));
    return {
      mode: "sections",
      total: dirs.length,
      count: sections.length,
      sections,
    };
  }

  async scanPlexLibrary(input: { sectionId: string }): Promise<Record<string, unknown>> {
    if (!this.config.plex.allow_mutations) {
      throw new Error("Plex mutations are disabled (set media.plex.allow_mutations: true)");
    }
    const sectionId = assertValidSectionId(input.sectionId);
    const token = this.resolveSubsystemToken("plex");
    await this.requestJson({
      subsystem: "plex",
      path: `/library/sections/${sectionId}/refresh`,
      headers: { "X-Plex-Token": token },
      allowEmpty: true,
    });
    return { ok: true, action: "scan", section_id: sectionId };
  }

  async runPlexItemAction(input: {
    action: PlexItemAction;
    ratingKey: string;
    sectionId?: string;
    mediaType?: PlexCollectionMediaType;
    collection?: string;
    label?: string;
    playlistId?: string;
  }): Promise<Record<string, unknown>> {
    if (!this.config.plex.allow_mutations) {
      throw new Error("Plex mutations are disabled (set media.plex.allow_mutations: true)");
    }
    const ratingKey = assertValidSectionId(input.ratingKey);
    const token = this.resolveSubsystemToken("plex");

    if (input.action === "scrobble" || input.action === "unscrobble") {
      await this.requestJson({
        subsystem: "plex",
        path: `/:/${input.action}`,
        query: {
          identifier: "com.plexapp.plugins.library",
          key: ratingKey,
        },
        headers: { "X-Plex-Token": token },
        allowEmpty: true,
      });
      return { ok: true, action: input.action, rating_key: ratingKey };
    }

    if (input.action === "playlist_add") {
      const playlistId = assertValidSectionId(input.playlistId ?? "");
      const identity = await this.requestJson({
        subsystem: "plex",
        path: "/identity",
        headers: { "X-Plex-Token": token },
        schema: PlexIdentityResponseSchema,
      });
      const machineId = identity.MediaContainer.machineIdentifier?.trim();
      if (!machineId) {
        throw new Error("Plex /identity did not return machineIdentifier");
      }
      await this.requestJson({
        subsystem: "plex",
        path: `/playlists/${playlistId}/items`,
        method: "PUT",
        query: {
          uri: `server://${machineId}/com.plexapp.plugins.library/library/metadata/${ratingKey}`,
        },
        headers: { "X-Plex-Token": token },
        allowEmpty: true,
      });
      return { ok: true, action: input.action, rating_key: ratingKey, playlist_id: playlistId };
    }

    const sectionId = assertValidSectionId(input.sectionId ?? "");
    const typeNum = input.mediaType === "show" ? 2 : 1;

    if (input.action === "label_add" || input.action === "label_remove") {
      const label = input.label?.trim() ?? "";
      if (!label || label.length > 100) {
        throw new Error("Plex label action requires a non-empty label name (1..100 chars)");
      }
      const tagParam = input.action === "label_add" ? "label[0].tag.tag" : "label[].tag.tag-";
      await this.requestJson({
        subsystem: "plex",
        path: `/library/sections/${sectionId}/all`,
        method: "PUT",
        query: {
          type: typeNum,
          id: ratingKey,
          [tagParam]: label,
          "label.locked": 1,
        },
        headers: { "X-Plex-Token": token },
        allowEmpty: true,
      });
      return {
        ok: true,
        action: input.action,
        rating_key: ratingKey,
        section_id: sectionId,
        label,
      };
    }

    const collection = input.collection?.trim() ?? "";
    if (!collection || collection.length > 100) {
      throw new Error("Plex collection action requires a non-empty collection name (1..100 chars)");
    }
    const tagParam =
      input.action === "collection_add" ? "collection[0].tag.tag" : "collection[].tag.tag-";
    await this.requestJson({
      subsystem: "plex",
      path: `/library/sections/${sectionId}/all`,
      method: "PUT",
      query: {
        type: typeNum,
        id: ratingKey,
        [tagParam]: collection,
        "collection.locked": 1,
      },
      headers: { "X-Plex-Token": token },
      allowEmpty: true,
    });
    return {
      ok: true,
      action: input.action,
      rating_key: ratingKey,
      section_id: sectionId,
      collection,
    };
  }

  // -------------------------------------------------------------------------
  // Tautulli (read-only)
  // -------------------------------------------------------------------------

  private async requestTautulli<T>(
    cmd: string,
    extraQuery: Record<string, string | number | undefined>,
    dataSchema: z.ZodType<T>,
  ): Promise<T> {
    const apiKey = this.resolveSubsystemToken("tautulli");
    const secrets = this.getAllSecrets();

    const envelope = await this.requestJson({
      subsystem: "tautulli",
      path: "/api/v2",
      query: {
        cmd,
        apikey: apiKey,
        ...extraQuery,
      },
      schema: TautulliEnvelopeSchema,
    });

    if (envelope.response.result !== "success") {
      const errMsg = redactMediaText(
        envelope.response.message ?? "Tautulli returned an error",
        secrets,
      );
      throw new Error(`tautulli API error (${cmd}): ${errMsg}`);
    }

    const validated = dataSchema.safeParse(envelope.response.data);
    if (!validated.success) {
      const issue = validated.error.issues[0];
      const pathStr = issue?.path.length ? ` at ${issue.path.join(".")}` : "";
      throw new Error(
        `tautulli returned unexpected ${cmd} payload${pathStr}: ${issue?.message ?? "validation failed"}`,
      );
    }
    return validated.data;
  }

  async inspectTautulli(input: {
    action?: TautulliAction;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const action = input.action ?? "activity";
    const limit = Math.min(Math.max(input.limit ?? 10, 1), MAX_TAUTULLI_LIMIT);
    const secrets = this.getAllSecrets();

    if (action === "activity") {
      const data = await this.requestTautulli("get_activity", {}, TautulliActivityDataSchema);
      const allSessions = data.sessions ?? [];
      let truncated = allSessions.length > limit;
      const sessions = allSessions.slice(0, limit).map((s) => {
        const title = clipText(redactMediaText(s.full_title || s.title || "Unknown", secrets), 140);
        const user = clipText(redactMediaText(s.friendly_name || s.user || "Unknown", secrets), 64);
        const player = clipText(redactMediaText(s.player || s.product || "", secrets), 64);
        if (title.clipped || user.clipped || player.clipped) truncated = true;
        return {
          title: title.text,
          ...(s.media_type ? { media_type: s.media_type } : {}),
          ...(s.state ? { state: s.state } : {}),
          ...(s.progress_percent !== undefined
            ? { progress_percent: toIntOrUndefined(s.progress_percent) }
            : {}),
          ...(s.transcode_decision ? { transcode_decision: s.transcode_decision } : {}),
          ...(s.quality_profile ? { quality_profile: clipText(s.quality_profile, 48).text } : {}),
          ...(s.stream_video_resolution ? { resolution: s.stream_video_resolution } : {}),
          user: user.text,
          ...(player.text ? { player: player.text } : {}),
        };
      });

      return {
        action: "activity",
        stream_count: toIntOrUndefined(data.stream_count) ?? sessions.length,
        direct_play_count: toIntOrUndefined(data.stream_count_direct_play) ?? 0,
        direct_stream_count: toIntOrUndefined(data.stream_count_direct_stream) ?? 0,
        transcode_count: toIntOrUndefined(data.stream_count_transcode) ?? 0,
        ...(data.total_bandwidth !== undefined
          ? { total_bandwidth_kbps: toIntOrUndefined(data.total_bandwidth) }
          : {}),
        ...(data.lan_bandwidth !== undefined
          ? { lan_bandwidth_kbps: toIntOrUndefined(data.lan_bandwidth) }
          : {}),
        ...(data.wan_bandwidth !== undefined
          ? { wan_bandwidth_kbps: toIntOrUndefined(data.wan_bandwidth) }
          : {}),
        truncated,
        sessions,
      };
    }

    if (action === "recently_added") {
      const data = await this.requestTautulli(
        "get_recently_added",
        { count: limit },
        TautulliRecentlyAddedDataSchema,
      );
      const raw = data.recently_added ?? [];
      let truncated = raw.length > limit;
      const items = raw.slice(0, limit).map((item) => {
        const title = clipText(redactMediaText(item.title || "Untitled", secrets), 140);
        const library = item.library_name
          ? clipText(redactMediaText(item.library_name, secrets), 80)
          : null;
        if (title.clipped || library?.clipped) truncated = true;
        const addedAt = toEpochIso(item.added_at);
        return {
          ...(item.rating_key !== undefined ? { rating_key: String(item.rating_key) } : {}),
          ...(item.media_type ? { media_type: item.media_type } : {}),
          title: title.text,
          ...(item.grandparent_title
            ? {
                grandparent_title: clipText(redactMediaText(item.grandparent_title, secrets), 100)
                  .text,
              }
            : {}),
          ...(item.parent_title
            ? { parent_title: clipText(redactMediaText(item.parent_title, secrets), 100).text }
            : {}),
          ...(library?.text ? { library_name: library.text } : {}),
          ...(item.year !== undefined ? { year: toIntOrUndefined(item.year) } : {}),
          ...(addedAt ? { added_at: addedAt } : {}),
        };
      });

      return {
        action: "recently_added",
        count: items.length,
        truncated,
        items,
      };
    }

    const data = await this.requestTautulli(
      "get_history",
      { length: limit },
      TautulliHistoryDataSchema,
    );
    const raw = data.data ?? [];
    const total = data.recordsFiltered ?? data.recordsTotal ?? raw.length;
    let truncated = total > limit || raw.length > limit;
    const history = raw.slice(0, limit).map((item) => {
      const title = clipText(
        redactMediaText(item.full_title || item.title || "Untitled", secrets),
        140,
      );
      const user = clipText(
        redactMediaText(item.friendly_name || item.user || "Unknown", secrets),
        64,
      );
      if (title.clipped || user.clipped) truncated = true;
      const watchedAt = toEpochIso(item.stopped ?? item.date);
      return {
        title: title.text,
        ...(item.media_type ? { media_type: item.media_type } : {}),
        ...(item.year !== undefined ? { year: toIntOrUndefined(item.year) } : {}),
        user: user.text,
        ...(item.player
          ? { player: clipText(redactMediaText(item.player, secrets), 64).text }
          : {}),
        ...(item.percent_complete !== undefined
          ? { percent_complete: toIntOrUndefined(item.percent_complete) }
          : {}),
        ...(watchedAt ? { watched_at: watchedAt } : {}),
      };
    });

    return {
      action: "history",
      total,
      count: history.length,
      truncated,
      history,
    };
  }

  // -------------------------------------------------------------------------
  // Seerr (read-only status & search + Tier-2 approval-gated writes)
  // -------------------------------------------------------------------------

  private formatSeerrRequest(
    req: z.infer<typeof SeerrRequestItemSchema>,
    secrets: readonly string[],
  ): Record<string, unknown> {
    const requestedBy =
      req.requestedBy?.displayName ||
      req.requestedBy?.plexUsername ||
      req.requestedBy?.username ||
      undefined;
    const mediaStatus = req.media?.status;
    return {
      id: req.id,
      status: SEERR_REQUEST_STATUS_LABELS[req.status] ?? `unknown(${req.status})`,
      status_code: req.status,
      media_type: req.type ?? req.media?.mediaType ?? "unknown",
      ...(req.media?.tmdbId !== undefined ? { tmdb_id: req.media.tmdbId } : {}),
      ...(mediaStatus !== undefined
        ? {
            media_status: SEERR_MEDIA_STATUS_LABELS[mediaStatus] ?? `unknown(${mediaStatus})`,
          }
        : {}),
      is_4k: Boolean(req.is4k),
      ...(req.seasons && req.seasons.length > 0
        ? { seasons: req.seasons.map((s) => s.seasonNumber).slice(0, MAX_SEASONS) }
        : {}),
      ...(requestedBy
        ? { requested_by: clipText(redactMediaText(requestedBy, secrets), 64).text }
        : {}),
      ...(req.createdAt ? { created_at: req.createdAt } : {}),
      ...(req.updatedAt ? { updated_at: req.updatedAt } : {}),
    };
  }

  async listSeerrRequests(input: {
    requestId?: number;
    filter?: SeerrRequestFilter;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    const apiKey = this.resolveSubsystemToken("seerr");
    const secrets = this.getAllSecrets();

    if (input.requestId !== undefined) {
      const requestId = assertValidPositiveInt(input.requestId, "request_id");
      const req = await this.requestJson({
        subsystem: "seerr",
        path: `/api/v1/request/${requestId}`,
        headers: { "X-Api-Key": apiKey },
        schema: SeerrRequestItemSchema,
      });
      return {
        request: this.formatSeerrRequest(req, secrets),
      };
    }

    const filter = input.filter ?? "all";
    const limit = Math.min(Math.max(input.limit ?? 10, 1), MAX_SEERR_LIMIT);
    const data = await this.requestJson({
      subsystem: "seerr",
      path: "/api/v1/request",
      query: {
        take: limit,
        skip: 0,
        filter,
        sort: "added",
      },
      headers: { "X-Api-Key": apiKey },
      schema: SeerrRequestListSchema,
    });

    const total = data.pageInfo?.results ?? data.results.length;
    const truncated = total > limit || data.results.length > limit;
    const requests = data.results
      .slice(0, limit)
      .map((req) => this.formatSeerrRequest(req, secrets));

    return {
      filter,
      total,
      count: requests.length,
      truncated,
      requests,
    };
  }

  async searchSeerr(input: { query: string; limit?: number }): Promise<Record<string, unknown>> {
    const query = input.query.trim();
    if (!query) {
      throw new Error("Seerr search query must not be empty");
    }
    const limit = Math.min(Math.max(input.limit ?? 10, 1), MAX_SEERR_LIMIT);
    const apiKey = this.resolveSubsystemToken("seerr");
    const secrets = this.getAllSecrets();

    const data = await this.requestJson({
      subsystem: "seerr",
      path: "/api/v1/search",
      query: { query, page: 1 },
      headers: { "X-Api-Key": apiKey },
      schema: SeerrSearchResponseSchema,
    });

    const mediaResults = data.results.filter(
      (item) => item.mediaType === "movie" || item.mediaType === "tv",
    );
    const total = data.totalResults ?? mediaResults.length;
    let truncated = total > limit || mediaResults.length > limit;

    const results = mediaResults.slice(0, limit).map((item) => {
      const title = clipText(
        redactMediaText(
          item.title || item.name || item.originalTitle || item.originalName || "Untitled",
          secrets,
        ),
        140,
      );
      const overview = item.overview
        ? clipText(redactMediaText(item.overview, secrets), 220)
        : null;
      if (title.clipped || overview?.clipped) truncated = true;
      const mediaStatus = item.mediaInfo?.status;
      return {
        tmdb_id: item.id,
        media_type: item.mediaType,
        title: title.text,
        ...(item.releaseDate || item.firstAirDate
          ? { release_date: item.releaseDate || item.firstAirDate }
          : {}),
        ...(mediaStatus !== undefined
          ? { media_status: SEERR_MEDIA_STATUS_LABELS[mediaStatus] ?? `unknown(${mediaStatus})` }
          : {}),
        ...(overview?.text ? { overview: overview.text } : {}),
      };
    });

    return {
      query,
      total,
      count: results.length,
      truncated,
      results,
    };
  }

  async createSeerrRequest(input: {
    mediaType: SeerrMediaType;
    mediaId: number;
    title?: string;
    seasons?: readonly number[] | "all";
    is4k?: boolean;
  }): Promise<Record<string, unknown>> {
    if (!this.config.seerr.allow_mutations) {
      throw new Error("Seerr mutations are disabled (set media.seerr.allow_mutations: true)");
    }
    const mediaId = assertValidPositiveInt(input.mediaId, "media_id");
    const seasons = normalizeSeerrSeasons(input.mediaType, input.seasons);
    const apiKey = this.resolveSubsystemToken("seerr");
    const secrets = this.getAllSecrets();

    const body: Record<string, unknown> = {
      mediaType: input.mediaType,
      mediaId,
      ...(seasons !== undefined ? { seasons } : {}),
      ...(input.is4k !== undefined ? { is4k: input.is4k } : {}),
    };

    const created = await this.requestJson({
      subsystem: "seerr",
      path: "/api/v1/request",
      method: "POST",
      headers: { "X-Api-Key": apiKey },
      body,
      schema: SeerrRequestItemSchema,
    });

    return {
      created: true,
      ...(input.title?.trim()
        ? { title: clipText(redactMediaText(input.title.trim(), secrets), 140).text }
        : {}),
      request: this.formatSeerrRequest(created, secrets),
    };
  }

  async modifySeerrRequest(input: {
    requestId: number;
    action: SeerrModifyAction;
    mediaType?: SeerrMediaType;
    seasons?: readonly number[] | "all";
    is4k?: boolean;
  }): Promise<Record<string, unknown>> {
    if (!this.config.seerr.allow_mutations) {
      throw new Error("Seerr mutations are disabled (set media.seerr.allow_mutations: true)");
    }
    const requestId = assertValidPositiveInt(input.requestId, "request_id");
    const apiKey = this.resolveSubsystemToken("seerr");
    const secrets = this.getAllSecrets();

    if (input.action === "delete") {
      await this.requestJson({
        subsystem: "seerr",
        path: `/api/v1/request/${requestId}`,
        method: "DELETE",
        headers: { "X-Api-Key": apiKey },
        allowEmpty: true,
      });
      return {
        modified: true,
        action: "delete",
        request_id: requestId,
        deleted: true,
      };
    }

    if (input.action === "update") {
      if (!input.mediaType) {
        throw new Error("media_type ('movie' or 'tv') is required when action is 'update'");
      }
      const seasons = normalizeSeerrSeasons(input.mediaType, input.seasons);
      const updated = await this.requestJson({
        subsystem: "seerr",
        path: `/api/v1/request/${requestId}`,
        method: "PUT",
        headers: { "X-Api-Key": apiKey },
        body: {
          mediaType: input.mediaType,
          ...(seasons !== undefined ? { seasons } : {}),
          ...(input.is4k !== undefined ? { is4k: input.is4k } : {}),
        },
        schema: SeerrRequestItemSchema,
      });
      return {
        modified: true,
        action: "update",
        request_id: requestId,
        request: this.formatSeerrRequest(updated, secrets),
      };
    }

    const updated = await this.requestJson({
      subsystem: "seerr",
      path: `/api/v1/request/${requestId}/${input.action}`,
      method: "POST",
      headers: { "X-Api-Key": apiKey },
      schema: SeerrRequestItemSchema,
    });

    return {
      modified: true,
      action: input.action,
      request_id: requestId,
      request: this.formatSeerrRequest(updated, secrets),
    };
  }

  // -------------------------------------------------------------------------
  // Sonarr / Radarr / Prowlarr / NZBGet delegates
  // -------------------------------------------------------------------------

  private createArrContext(): ArrRequestContext {
    return {
      requestJson: (params) => this.requestJson(params),
      resolveApiKey: (subsystem) => this.resolveSubsystemToken(subsystem),
      getAllSecrets: () => this.getAllSecrets(),
      assertMutationsAllowed: (subsystem) => {
        if (!this.config[subsystem].allow_mutations) {
          throw new Error(
            `${subsystem} mutations are disabled (set media.${subsystem}.allow_mutations: true)`,
          );
        }
      },
    };
  }

  private createNzbgetContext(): NzbgetRequestContext {
    return {
      requestJson: (params) => this.requestJson(params),
      resolveBasicAuthHeader: () => this.resolveNzbgetBasicAuthHeader(),
      getAllSecrets: () => this.getAllSecrets(),
      assertMutationsAllowed: () => {
        if (!this.config.nzbget.allow_mutations) {
          throw new Error("nzbget mutations are disabled (set media.nzbget.allow_mutations: true)");
        }
      },
    };
  }

  inspectSonarr(input: {
    action: SonarrInspectAction;
    query?: string;
    seriesId?: number;
    seasonNumber?: number;
    episodeId?: number;
    days?: number;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    return inspectSonarr(this.createArrContext(), input);
  }

  addSonarrSeries(input: {
    tvdbId: number;
    title: string;
    qualityProfileId: number;
    rootFolderPath: string;
    monitored?: boolean;
    searchForMissing?: boolean;
  }): Promise<Record<string, unknown>> {
    return addSonarrSeries(this.createArrContext(), input);
  }

  runSonarrAction(input: {
    action: SonarrWriteAction;
    seriesId?: number;
    seasonNumber?: number;
    episodeIds?: readonly number[];
    queueId?: number;
    guid?: string;
    indexerId?: number;
    monitored?: boolean;
    qualityProfileId?: number;
    deleteFiles?: boolean;
    blocklist?: boolean;
    removeFromClient?: boolean;
  }): Promise<Record<string, unknown>> {
    return runSonarrAction(this.createArrContext(), input);
  }

  inspectRadarr(input: {
    action: RadarrInspectAction;
    query?: string;
    movieId?: number;
    days?: number;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    return inspectRadarr(this.createArrContext(), input);
  }

  addRadarrMovie(input: {
    tmdbId: number;
    title: string;
    qualityProfileId: number;
    rootFolderPath: string;
    monitored?: boolean;
    searchForMovie?: boolean;
  }): Promise<Record<string, unknown>> {
    return addRadarrMovie(this.createArrContext(), input);
  }

  runRadarrAction(input: {
    action: RadarrWriteAction;
    movieId?: number;
    queueId?: number;
    guid?: string;
    indexerId?: number;
    monitored?: boolean;
    qualityProfileId?: number;
    deleteFiles?: boolean;
    blocklist?: boolean;
    removeFromClient?: boolean;
  }): Promise<Record<string, unknown>> {
    return runRadarrAction(this.createArrContext(), input);
  }

  inspectProwlarr(input: {
    action: ProwlarrInspectAction;
    query?: string;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    return inspectProwlarr(this.createArrContext(), input);
  }

  inspectNzbget(input: {
    action: NzbgetInspectAction;
    limit?: number;
  }): Promise<Record<string, unknown>> {
    return inspectNzbget(this.createNzbgetContext(), input);
  }

  runNzbgetAction(input: {
    action: NzbgetWriteAction;
    nzbId?: number;
  }): Promise<Record<string, unknown>> {
    return runNzbgetAction(this.createNzbgetContext(), input);
  }
}
