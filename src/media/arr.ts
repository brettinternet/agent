import { z } from "zod";
import { assertValidPositiveInt, redactMediaText } from "./client.ts";

export const SONARR_INSPECT_ACTIONS = [
  "series",
  "episodes",
  "lookup",
  "queue",
  "calendar",
  "wanted",
  "history",
  "releases",
  "status",
] as const;
export type SonarrInspectAction = (typeof SONARR_INSPECT_ACTIONS)[number];

export const SONARR_WRITE_ACTIONS = [
  "search_series",
  "search_season",
  "search_episode",
  "search_missing",
  "grab_release",
  "set_monitored",
  "delete_series",
  "queue_remove",
] as const;
export type SonarrWriteAction = (typeof SONARR_WRITE_ACTIONS)[number];

export const RADARR_INSPECT_ACTIONS = [
  "movies",
  "lookup",
  "queue",
  "calendar",
  "wanted",
  "history",
  "releases",
  "status",
] as const;
export type RadarrInspectAction = (typeof RADARR_INSPECT_ACTIONS)[number];

export const RADARR_WRITE_ACTIONS = [
  "search_movie",
  "search_missing",
  "grab_release",
  "set_monitored",
  "delete_movie",
  "queue_remove",
] as const;
export type RadarrWriteAction = (typeof RADARR_WRITE_ACTIONS)[number];

export const PROWLARR_INSPECT_ACTIONS = ["indexers", "health", "search"] as const;
export type ProwlarrInspectAction = (typeof PROWLARR_INSPECT_ACTIONS)[number];

const MAX_ARR_LIMIT = 25;

export interface ArrRequestContext {
  requestJson<T>(params: {
    subsystem: "sonarr" | "radarr" | "prowlarr";
    path: string;
    query?: Record<string, string | number | undefined>;
    headers?: Record<string, string>;
    method?: "GET" | "POST" | "PUT" | "DELETE";
    body?: Record<string, unknown>;
    schema?: z.ZodType<T>;
    allowEmpty?: boolean;
  }): Promise<T>;
  resolveApiKey(subsystem: "sonarr" | "radarr" | "prowlarr"): string;
  getAllSecrets(): string[];
  assertMutationsAllowed(subsystem: "sonarr" | "radarr"): void;
}

function clipText(
  value: string | null | undefined,
  maxChars: number,
): { text: string; clipped: boolean } {
  const normalized = (value ?? "").replace(/\r\n/g, "\n").trim();
  if (normalized.length <= maxChars) return { text: normalized, clipped: false };
  return { text: `${normalized.slice(0, Math.max(1, maxChars - 1))}…`, clipped: true };
}

function formatDateRange(days: number): { start: string; end: string } {
  const now = new Date();
  const end = new Date(now.getTime() + days * 86_400_000);
  return { start: now.toISOString(), end: end.toISOString() };
}

// ---------------------------------------------------------------------------
// Zod Schemas (tolerant of extra fields, strict on fields we surface)
// ---------------------------------------------------------------------------

const ArrHealthItemSchema = z
  .object({
    source: z.string().optional(),
    type: z.string().optional(),
    message: z.string().optional(),
    wikiUrl: z.string().optional(),
  })
  .passthrough();

const ArrQualityProfileSchema = z
  .object({
    id: z.number().int(),
    name: z.string().optional(),
  })
  .passthrough();

const ArrRootFolderSchema = z
  .object({
    id: z.number().int().optional(),
    path: z.string().optional(),
    accessible: z.boolean().optional(),
    freeSpace: z.number().optional(),
  })
  .passthrough();

const SonarrSeriesSchema = z
  .object({
    id: z.number().int().optional(),
    title: z.string().optional(),
    year: z.number().int().optional(),
    tvdbId: z.number().int().optional(),
    status: z.string().optional(),
    monitored: z.boolean().optional(),
    qualityProfileId: z.number().int().optional(),
    path: z.string().optional(),
    overview: z.string().optional(),
    statistics: z
      .object({
        seasonCount: z.number().int().optional(),
        episodeFileCount: z.number().int().optional(),
        episodeCount: z.number().int().optional(),
        percentOfEpisodes: z.number().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const SonarrEpisodeSchema = z
  .object({
    id: z.number().int().optional(),
    seriesId: z.number().int().optional(),
    seasonNumber: z.number().int().optional(),
    episodeNumber: z.number().int().optional(),
    title: z.string().optional(),
    airDateUtc: z.string().optional(),
    hasFile: z.boolean().optional(),
    monitored: z.boolean().optional(),
    series: z.object({ title: z.string().optional() }).passthrough().optional(),
  })
  .passthrough();

const RadarrMovieSchema = z
  .object({
    id: z.number().int().optional(),
    title: z.string().optional(),
    year: z.number().int().optional(),
    tmdbId: z.number().int().optional(),
    status: z.string().optional(),
    monitored: z.boolean().optional(),
    hasFile: z.boolean().optional(),
    qualityProfileId: z.number().int().optional(),
    path: z.string().optional(),
    overview: z.string().optional(),
    inCinemas: z.string().optional(),
    digitalRelease: z.string().optional(),
    physicalRelease: z.string().optional(),
  })
  .passthrough();

const ArrQueueItemSchema = z
  .object({
    id: z.number().int(),
    title: z.string().optional(),
    status: z.string().optional(),
    trackedDownloadStatus: z.string().optional(),
    trackedDownloadState: z.string().optional(),
    errorMessage: z.string().nullable().optional(),
    size: z.number().optional(),
    sizeleft: z.number().optional(),
    timeleft: z.string().nullable().optional(),
    protocol: z.string().optional(),
    downloadClient: z.string().optional(),
    seriesId: z.number().int().optional(),
    movieId: z.number().int().optional(),
    series: z.object({ title: z.string().optional() }).passthrough().optional(),
    movie: z.object({ title: z.string().optional() }).passthrough().optional(),
    episode: z
      .object({
        seasonNumber: z.number().int().optional(),
        episodeNumber: z.number().int().optional(),
        title: z.string().optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const ArrPagedQueueSchema = z
  .object({
    totalRecords: z.number().int().nonnegative().optional(),
    records: z.array(ArrQueueItemSchema),
  })
  .passthrough();

const SonarrPagedWantedSchema = z
  .object({
    totalRecords: z.number().int().nonnegative().optional(),
    records: z.array(SonarrEpisodeSchema),
  })
  .passthrough();

const RadarrPagedWantedSchema = z
  .object({
    totalRecords: z.number().int().nonnegative().optional(),
    records: z.array(RadarrMovieSchema),
  })
  .passthrough();

const ArrCommandResponseSchema = z
  .object({
    id: z.number().int().optional(),
    name: z.string().optional(),
    status: z.string().optional(),
  })
  .passthrough();

const ArrHistoryRecordSchema = z
  .object({
    id: z.number().int(),
    sourceTitle: z.string().optional(),
    eventType: z.string().optional(),
    date: z.string().optional(),
    seriesId: z.number().int().optional(),
    movieId: z.number().int().optional(),
    episodeId: z.number().int().optional(),
    quality: z
      .object({ quality: z.object({ name: z.string().optional() }).passthrough().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const ArrPagedHistorySchema = z
  .object({
    totalRecords: z.number().int().nonnegative().optional(),
    records: z.array(ArrHistoryRecordSchema),
  })
  .passthrough();

const ArrReleaseSchema = z
  .object({
    guid: z.string(),
    indexerId: z.number().int(),
    indexer: z.string().optional(),
    title: z.string().optional(),
    size: z.number().optional(),
    age: z.number().optional(),
    protocol: z.string().optional(),
    approved: z.boolean().optional(),
    rejected: z.boolean().optional(),
    rejections: z.array(z.string()).optional(),
    quality: z
      .object({ quality: z.object({ name: z.string().optional() }).passthrough().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

const ProwlarrIndexerSchema = z
  .object({
    id: z.number().int(),
    name: z.string().optional(),
    enable: z.boolean().optional(),
    protocol: z.string().optional(),
    privacy: z.string().optional(),
    priority: z.number().int().optional(),
  })
  .passthrough();

const ProwlarrIndexerStatusSchema = z
  .object({
    indexerId: z.number().int(),
    initialFailure: z.string().nullable().optional(),
    mostRecentFailure: z.string().nullable().optional(),
    disabledTill: z.string().nullable().optional(),
  })
  .passthrough();

const ProwlarrSearchResultSchema = z
  .object({
    guid: z.string().optional(),
    title: z.string().optional(),
    indexer: z.string().optional(),
    protocol: z.string().optional(),
    size: z.number().optional(),
    age: z.number().optional(),
    seeders: z.number().int().nullable().optional(),
    publishDate: z.string().optional(),
  })
  .passthrough();

// ---------------------------------------------------------------------------
// Formatting helpers
// ---------------------------------------------------------------------------

function formatQueueItem(
  item: z.infer<typeof ArrQueueItemSchema>,
  secrets: readonly string[],
): { record: Record<string, unknown>; clipped: boolean } {
  const title = clipText(redactMediaText(item.title ?? "Untitled", secrets), 140);
  const errorMessage = item.errorMessage
    ? clipText(redactMediaText(item.errorMessage, secrets), 160)
    : null;
  const pct =
    typeof item.size === "number" && item.size > 0 && typeof item.sizeleft === "number"
      ? Math.round(((item.size - item.sizeleft) / item.size) * 100)
      : undefined;
  return {
    clipped: Boolean(title.clipped || errorMessage?.clipped),
    record: {
      id: item.id,
      title: title.text,
      ...(item.series?.title
        ? { series: clipText(redactMediaText(item.series.title, secrets), 100).text }
        : {}),
      ...(item.movie?.title
        ? { movie: clipText(redactMediaText(item.movie.title, secrets), 100).text }
        : {}),
      ...(item.episode
        ? {
            episode: `S${String(item.episode.seasonNumber ?? 0).padStart(2, "0")}E${String(item.episode.episodeNumber ?? 0).padStart(2, "0")}`,
          }
        : {}),
      ...(item.status ? { status: item.status } : {}),
      ...(item.trackedDownloadState ? { state: item.trackedDownloadState } : {}),
      ...(item.trackedDownloadStatus ? { tracked_status: item.trackedDownloadStatus } : {}),
      ...(pct !== undefined ? { progress_percent: pct } : {}),
      ...(item.timeleft ? { time_left: item.timeleft } : {}),
      ...(item.protocol ? { protocol: item.protocol } : {}),
      ...(errorMessage?.text ? { error: errorMessage.text } : {}),
    },
  };
}

function formatSeriesSummary(
  s: z.infer<typeof SonarrSeriesSchema>,
  secrets: readonly string[],
): { record: Record<string, unknown>; clipped: boolean } {
  const title = clipText(redactMediaText(s.title ?? "Untitled", secrets), 140);
  const overview = s.overview ? clipText(redactMediaText(s.overview, secrets), 200) : null;
  return {
    clipped: Boolean(title.clipped || overview?.clipped),
    record: {
      ...(s.id !== undefined ? { id: s.id } : {}),
      ...(s.tvdbId !== undefined ? { tvdb_id: s.tvdbId } : {}),
      title: title.text,
      ...(s.year !== undefined ? { year: s.year } : {}),
      ...(s.status ? { status: s.status } : {}),
      ...(s.monitored !== undefined ? { monitored: s.monitored } : {}),
      ...(s.qualityProfileId !== undefined ? { quality_profile_id: s.qualityProfileId } : {}),
      ...(s.statistics?.episodeCount !== undefined
        ? {
            episodes: `${s.statistics.episodeFileCount ?? 0}/${s.statistics.episodeCount}`,
          }
        : {}),
      ...(overview?.text ? { overview: overview.text } : {}),
    },
  };
}

function formatMovieSummary(
  m: z.infer<typeof RadarrMovieSchema>,
  secrets: readonly string[],
): { record: Record<string, unknown>; clipped: boolean } {
  const title = clipText(redactMediaText(m.title ?? "Untitled", secrets), 140);
  const overview = m.overview ? clipText(redactMediaText(m.overview, secrets), 200) : null;
  return {
    clipped: Boolean(title.clipped || overview?.clipped),
    record: {
      ...(m.id !== undefined ? { id: m.id } : {}),
      ...(m.tmdbId !== undefined ? { tmdb_id: m.tmdbId } : {}),
      title: title.text,
      ...(m.year !== undefined ? { year: m.year } : {}),
      ...(m.status ? { status: m.status } : {}),
      ...(m.monitored !== undefined ? { monitored: m.monitored } : {}),
      ...(m.hasFile !== undefined ? { has_file: m.hasFile } : {}),
      ...(m.qualityProfileId !== undefined ? { quality_profile_id: m.qualityProfileId } : {}),
      ...(overview?.text ? { overview: overview.text } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Sonarr
// ---------------------------------------------------------------------------

export async function inspectSonarr(
  ctx: ArrRequestContext,
  input: {
    action: SonarrInspectAction;
    query?: string;
    seriesId?: number;
    seasonNumber?: number;
    episodeId?: number;
    days?: number;
    limit?: number;
  },
): Promise<Record<string, unknown>> {
  const apiKey = ctx.resolveApiKey("sonarr");
  const headers = { "X-Api-Key": apiKey };
  const secrets = ctx.getAllSecrets();
  const limit = Math.min(Math.max(input.limit ?? 15, 1), MAX_ARR_LIMIT);

  switch (input.action) {
    case "series": {
      if (input.seriesId !== undefined) {
        const id = assertValidPositiveInt(input.seriesId, "series_id");
        const item = await ctx.requestJson({
          subsystem: "sonarr",
          path: `/api/v3/series/${id}`,
          headers,
          schema: SonarrSeriesSchema,
        });
        const formatted = formatSeriesSummary(item, secrets);
        return { action: "series", truncated: formatted.clipped, series: [formatted.record] };
      }
      const list = await ctx.requestJson({
        subsystem: "sonarr",
        path: "/api/v3/series",
        headers,
        schema: z.array(SonarrSeriesSchema),
      });
      const q = input.query?.trim().toLowerCase();
      const filtered = q ? list.filter((s) => (s.title ?? "").toLowerCase().includes(q)) : list;
      let truncated = filtered.length > limit;
      const series = filtered.slice(0, limit).map((s) => {
        const f = formatSeriesSummary(s, secrets);
        if (f.clipped) truncated = true;
        return f.record;
      });
      return { action: "series", total: filtered.length, count: series.length, truncated, series };
    }

    case "episodes": {
      const seriesId = assertValidPositiveInt(input.seriesId ?? 0, "series_id");
      const list = await ctx.requestJson({
        subsystem: "sonarr",
        path: "/api/v3/episode",
        query: {
          seriesId,
          ...(input.seasonNumber !== undefined ? { seasonNumber: input.seasonNumber } : {}),
        },
        headers,
        schema: z.array(SonarrEpisodeSchema),
      });
      let truncated = list.length > limit;
      const episodes = list.slice(0, limit).map((ep) => {
        const epTitle = clipText(redactMediaText(ep.title ?? "TBA", secrets), 100);
        if (epTitle.clipped) truncated = true;
        return {
          ...(ep.id !== undefined ? { episode_id: ep.id } : {}),
          ...(ep.seasonNumber !== undefined && ep.episodeNumber !== undefined
            ? {
                episode: `S${String(ep.seasonNumber).padStart(2, "0")}E${String(ep.episodeNumber).padStart(2, "0")}`,
              }
            : {}),
          title: epTitle.text,
          ...(ep.airDateUtc ? { air_date: ep.airDateUtc } : {}),
          ...(ep.hasFile !== undefined ? { has_file: ep.hasFile } : {}),
          ...(ep.monitored !== undefined ? { monitored: ep.monitored } : {}),
        };
      });
      return {
        action: "episodes",
        series_id: seriesId,
        ...(input.seasonNumber !== undefined ? { season_number: input.seasonNumber } : {}),
        total: list.length,
        count: episodes.length,
        truncated,
        records: episodes,
      };
    }

    case "history": {
      const data = await ctx.requestJson({
        subsystem: "sonarr",
        path: "/api/v3/history",
        query: {
          page: 1,
          pageSize: limit,
          sortKey: "date",
          sortDirection: "descending",
          ...(input.seriesId !== undefined
            ? { seriesIds: assertValidPositiveInt(input.seriesId, "series_id") }
            : {}),
        },
        headers,
        schema: ArrPagedHistorySchema,
      });
      let truncated = (data.totalRecords ?? data.records.length) > limit;
      const history = data.records.slice(0, limit).map((h) => {
        const title = clipText(redactMediaText(h.sourceTitle ?? "", secrets), 140);
        if (title.clipped) truncated = true;
        return {
          id: h.id,
          event_type: h.eventType ?? "unknown",
          title: title.text,
          ...(h.date ? { date: h.date } : {}),
          ...(h.quality?.quality?.name ? { quality: h.quality.quality.name } : {}),
          ...(h.seriesId !== undefined ? { series_id: h.seriesId } : {}),
          ...(h.episodeId !== undefined ? { episode_id: h.episodeId } : {}),
        };
      });
      return {
        action: "history",
        total: data.totalRecords ?? history.length,
        count: history.length,
        truncated,
        history,
      };
    }

    case "releases": {
      if (input.episodeId === undefined && input.seriesId === undefined) {
        throw new Error("Sonarr releases requires episode_id or series_id");
      }
      const query: Record<string, string | number | undefined> = {};
      if (input.episodeId !== undefined) {
        query.episodeId = assertValidPositiveInt(input.episodeId, "episode_id");
      } else {
        query.seriesId = assertValidPositiveInt(input.seriesId ?? 0, "series_id");
        if (input.seasonNumber !== undefined) query.seasonNumber = input.seasonNumber;
      }
      const list = await ctx.requestJson({
        subsystem: "sonarr",
        path: "/api/v3/release",
        query,
        headers,
        schema: z.array(ArrReleaseSchema),
      });
      let truncated = list.length > limit;
      const results = list.slice(0, limit).map((r) => {
        const title = clipText(redactMediaText(r.title ?? "Untitled", secrets), 140);
        if (title.clipped) truncated = true;
        return {
          guid: r.guid,
          indexer_id: r.indexerId,
          ...(r.indexer ? { indexer: r.indexer } : {}),
          title: title.text,
          ...(r.quality?.quality?.name ? { quality: r.quality.quality.name } : {}),
          ...(typeof r.size === "number"
            ? { size_mb: Math.round((r.size / 1_048_576) * 10) / 10 }
            : {}),
          ...(r.protocol ? { protocol: r.protocol } : {}),
          approved: Boolean(r.approved),
          ...(r.rejections && r.rejections.length > 0
            ? { rejections: r.rejections.slice(0, 3) }
            : {}),
        };
      });
      return {
        action: "releases",
        total: list.length,
        count: results.length,
        truncated,
        results,
      };
    }

    case "lookup": {
      const term = input.query?.trim();
      if (!term) {
        throw new Error("Sonarr lookup requires a non-empty query");
      }
      const list = await ctx.requestJson({
        subsystem: "sonarr",
        path: "/api/v3/series/lookup",
        query: { term },
        headers,
        schema: z.array(SonarrSeriesSchema),
      });
      let truncated = list.length > limit;
      const results = list.slice(0, limit).map((s) => {
        const f = formatSeriesSummary(s, secrets);
        if (f.clipped) truncated = true;
        return f.record;
      });
      return {
        action: "lookup",
        query: term,
        total: list.length,
        count: results.length,
        truncated,
        results,
      };
    }

    case "queue": {
      const data = await ctx.requestJson({
        subsystem: "sonarr",
        path: "/api/v3/queue",
        query: { page: 1, pageSize: limit, includeSeries: "true", includeEpisode: "true" },
        headers,
        schema: ArrPagedQueueSchema,
      });
      let truncated = (data.totalRecords ?? data.records.length) > limit;
      const queue = data.records.slice(0, limit).map((item) => {
        const f = formatQueueItem(item, secrets);
        if (f.clipped) truncated = true;
        return f.record;
      });
      return {
        action: "queue",
        total: data.totalRecords ?? queue.length,
        count: queue.length,
        truncated,
        queue,
      };
    }

    case "calendar": {
      const days = Math.min(Math.max(input.days ?? 7, 1), 30);
      const { start, end } = formatDateRange(days);
      const list = await ctx.requestJson({
        subsystem: "sonarr",
        path: "/api/v3/calendar",
        query: { start, end, includeSeries: "true" },
        headers,
        schema: z.array(SonarrEpisodeSchema),
      });
      let truncated = list.length > limit;
      const calendar = list.slice(0, limit).map((ep) => {
        const epTitle = clipText(redactMediaText(ep.title ?? "TBA", secrets), 100);
        const seriesTitle = clipText(redactMediaText(ep.series?.title ?? "", secrets), 100);
        if (epTitle.clipped || seriesTitle.clipped) truncated = true;
        return {
          ...(ep.id !== undefined ? { id: ep.id } : {}),
          ...(seriesTitle.text ? { series: seriesTitle.text } : {}),
          ...(ep.seasonNumber !== undefined && ep.episodeNumber !== undefined
            ? {
                episode: `S${String(ep.seasonNumber).padStart(2, "0")}E${String(ep.episodeNumber).padStart(2, "0")}`,
              }
            : {}),
          title: epTitle.text,
          ...(ep.airDateUtc ? { air_date: ep.airDateUtc } : {}),
          ...(ep.hasFile !== undefined ? { has_file: ep.hasFile } : {}),
        };
      });
      return {
        action: "calendar",
        days,
        total: list.length,
        count: calendar.length,
        truncated,
        calendar,
      };
    }

    case "wanted": {
      const data = await ctx.requestJson({
        subsystem: "sonarr",
        path: "/api/v3/wanted/missing",
        query: { page: 1, pageSize: limit, includeSeries: "true" },
        headers,
        schema: SonarrPagedWantedSchema,
      });
      let truncated = (data.totalRecords ?? data.records.length) > limit;
      const records = data.records.slice(0, limit).map((ep) => {
        const epTitle = clipText(redactMediaText(ep.title ?? "TBA", secrets), 100);
        const seriesTitle = clipText(redactMediaText(ep.series?.title ?? "", secrets), 100);
        if (epTitle.clipped || seriesTitle.clipped) truncated = true;
        return {
          ...(ep.id !== undefined ? { id: ep.id } : {}),
          ...(ep.seriesId !== undefined ? { series_id: ep.seriesId } : {}),
          ...(seriesTitle.text ? { series: seriesTitle.text } : {}),
          ...(ep.seasonNumber !== undefined && ep.episodeNumber !== undefined
            ? {
                episode: `S${String(ep.seasonNumber).padStart(2, "0")}E${String(ep.episodeNumber).padStart(2, "0")}`,
              }
            : {}),
          title: epTitle.text,
          ...(ep.airDateUtc ? { air_date: ep.airDateUtc } : {}),
        };
      });
      return {
        action: "wanted",
        total: data.totalRecords ?? records.length,
        count: records.length,
        truncated,
        records,
      };
    }

    case "status": {
      const [health, profiles, rootFolders] = await Promise.all([
        ctx.requestJson({
          subsystem: "sonarr",
          path: "/api/v3/health",
          headers,
          schema: z.array(ArrHealthItemSchema),
        }),
        ctx.requestJson({
          subsystem: "sonarr",
          path: "/api/v3/qualityprofile",
          headers,
          schema: z.array(ArrQualityProfileSchema),
        }),
        ctx.requestJson({
          subsystem: "sonarr",
          path: "/api/v3/rootfolder",
          headers,
          schema: z.array(ArrRootFolderSchema),
        }),
      ]);
      return {
        action: "status",
        health_issues: health.slice(0, 15).map((h) => ({
          type: h.type ?? "warning",
          source: h.source ?? "",
          message: clipText(redactMediaText(h.message ?? "", secrets), 200).text,
        })),
        quality_profiles: profiles.slice(0, 25).map((p) => ({ id: p.id, name: p.name ?? "" })),
        root_folders: rootFolders.slice(0, 10).map((r) => ({
          path: r.path ?? "",
          accessible: r.accessible ?? true,
          ...(typeof r.freeSpace === "number"
            ? { free_gb: Math.round((r.freeSpace / 1_073_741_824) * 10) / 10 }
            : {}),
        })),
      };
    }
  }
}

export async function addSonarrSeries(
  ctx: ArrRequestContext,
  input: {
    tvdbId: number;
    title: string;
    qualityProfileId: number;
    rootFolderPath: string;
    monitored?: boolean;
    searchForMissing?: boolean;
  },
): Promise<Record<string, unknown>> {
  ctx.assertMutationsAllowed("sonarr");
  const tvdbId = assertValidPositiveInt(input.tvdbId, "tvdb_id");
  const qualityProfileId = assertValidPositiveInt(input.qualityProfileId, "quality_profile_id");
  const title = input.title.trim();
  const rootFolderPath = input.rootFolderPath.trim();
  if (!title) throw new Error("Sonarr add requires a non-empty title");
  if (!rootFolderPath) throw new Error("Sonarr add requires a non-empty root_folder_path");

  const apiKey = ctx.resolveApiKey("sonarr");
  const created = await ctx.requestJson({
    subsystem: "sonarr",
    path: "/api/v3/series",
    method: "POST",
    headers: { "X-Api-Key": apiKey },
    body: {
      tvdbId,
      title,
      qualityProfileId,
      rootFolderPath,
      monitored: input.monitored ?? true,
      seasonFolder: true,
      addOptions: {
        searchForMissingEpisodes: input.searchForMissing ?? true,
      },
    },
    schema: SonarrSeriesSchema,
  });

  return {
    added: true,
    id: created.id,
    tvdb_id: created.tvdbId ?? tvdbId,
    title: created.title ?? title,
    monitored: created.monitored ?? true,
  };
}

export async function runSonarrAction(
  ctx: ArrRequestContext,
  input: {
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
  },
): Promise<Record<string, unknown>> {
  ctx.assertMutationsAllowed("sonarr");
  const apiKey = ctx.resolveApiKey("sonarr");
  const headers = { "X-Api-Key": apiKey };

  switch (input.action) {
    case "search_series": {
      const seriesId = assertValidPositiveInt(input.seriesId ?? 0, "series_id");
      const cmd = await ctx.requestJson({
        subsystem: "sonarr",
        path: "/api/v3/command",
        method: "POST",
        headers,
        body: { name: "SeriesSearch", seriesId },
        schema: ArrCommandResponseSchema,
      });
      return {
        ok: true,
        action: input.action,
        series_id: seriesId,
        command_id: cmd.id,
        status: cmd.status,
      };
    }

    case "search_season": {
      const seriesId = assertValidPositiveInt(input.seriesId ?? 0, "series_id");
      if (
        input.seasonNumber === undefined ||
        !Number.isInteger(input.seasonNumber) ||
        input.seasonNumber < 0 ||
        input.seasonNumber > 200
      ) {
        throw new Error("search_season requires season_number (0..200)");
      }
      const cmd = await ctx.requestJson({
        subsystem: "sonarr",
        path: "/api/v3/command",
        method: "POST",
        headers,
        body: { name: "SeasonSearch", seriesId, seasonNumber: input.seasonNumber },
        schema: ArrCommandResponseSchema,
      });
      return {
        ok: true,
        action: input.action,
        series_id: seriesId,
        season_number: input.seasonNumber,
        command_id: cmd.id,
        status: cmd.status,
      };
    }

    case "search_episode": {
      if (!input.episodeIds || input.episodeIds.length === 0) {
        throw new Error("search_episode requires non-empty episode_ids");
      }
      const episodeIds = input.episodeIds
        .slice(0, 25)
        .map((id, i) => assertValidPositiveInt(id, `episode_ids[${i}]`));
      const cmd = await ctx.requestJson({
        subsystem: "sonarr",
        path: "/api/v3/command",
        method: "POST",
        headers,
        body: { name: "EpisodeSearch", episodeIds },
        schema: ArrCommandResponseSchema,
      });
      return {
        ok: true,
        action: input.action,
        episode_ids: episodeIds,
        command_id: cmd.id,
        status: cmd.status,
      };
    }

    case "grab_release": {
      const guid = input.guid?.trim() ?? "";
      if (!guid) throw new Error("grab_release requires guid");
      const indexerId = assertValidPositiveInt(input.indexerId ?? 0, "indexer_id");
      await ctx.requestJson({
        subsystem: "sonarr",
        path: "/api/v3/release",
        method: "POST",
        headers,
        body: { guid, indexerId },
        allowEmpty: true,
      });
      return { ok: true, action: input.action, guid, indexer_id: indexerId };
    }

    case "search_missing": {
      const cmd = await ctx.requestJson({
        subsystem: "sonarr",
        path: "/api/v3/command",
        method: "POST",
        headers,
        body: { name: "MissingEpisodeSearch" },
        schema: ArrCommandResponseSchema,
      });
      return { ok: true, action: input.action, command_id: cmd.id, status: cmd.status };
    }

    case "set_monitored": {
      const seriesId = assertValidPositiveInt(input.seriesId ?? 0, "series_id");
      if (input.monitored === undefined && input.qualityProfileId === undefined) {
        throw new Error("set_monitored requires monitored and/or quality_profile_id");
      }
      const existing = await ctx.requestJson({
        subsystem: "sonarr",
        path: `/api/v3/series/${seriesId}`,
        headers,
        schema: SonarrSeriesSchema,
      });
      const updated = await ctx.requestJson({
        subsystem: "sonarr",
        path: `/api/v3/series/${seriesId}`,
        method: "PUT",
        headers,
        body: {
          ...existing,
          ...(input.monitored !== undefined ? { monitored: input.monitored } : {}),
          ...(input.qualityProfileId !== undefined
            ? {
                qualityProfileId: assertValidPositiveInt(
                  input.qualityProfileId,
                  "quality_profile_id",
                ),
              }
            : {}),
        },
        schema: SonarrSeriesSchema,
      });
      return {
        ok: true,
        action: input.action,
        series_id: seriesId,
        monitored: updated.monitored,
        quality_profile_id: updated.qualityProfileId,
      };
    }

    case "delete_series": {
      const seriesId = assertValidPositiveInt(input.seriesId ?? 0, "series_id");
      await ctx.requestJson({
        subsystem: "sonarr",
        path: `/api/v3/series/${seriesId}`,
        method: "DELETE",
        query: { deleteFiles: input.deleteFiles ? "true" : "false" },
        headers,
        allowEmpty: true,
      });
      return {
        ok: true,
        action: input.action,
        series_id: seriesId,
        deleted_files: Boolean(input.deleteFiles),
      };
    }

    case "queue_remove": {
      const queueId = assertValidPositiveInt(input.queueId ?? 0, "queue_id");
      await ctx.requestJson({
        subsystem: "sonarr",
        path: `/api/v3/queue/${queueId}`,
        method: "DELETE",
        query: {
          blocklist: input.blocklist ? "true" : "false",
          removeFromClient: input.removeFromClient === false ? "false" : "true",
        },
        headers,
        allowEmpty: true,
      });
      return {
        ok: true,
        action: input.action,
        queue_id: queueId,
        blocklisted: Boolean(input.blocklist),
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Radarr
// ---------------------------------------------------------------------------

export async function inspectRadarr(
  ctx: ArrRequestContext,
  input: {
    action: RadarrInspectAction;
    query?: string;
    movieId?: number;
    days?: number;
    limit?: number;
  },
): Promise<Record<string, unknown>> {
  const apiKey = ctx.resolveApiKey("radarr");
  const headers = { "X-Api-Key": apiKey };
  const secrets = ctx.getAllSecrets();
  const limit = Math.min(Math.max(input.limit ?? 15, 1), MAX_ARR_LIMIT);

  switch (input.action) {
    case "movies": {
      if (input.movieId !== undefined) {
        const id = assertValidPositiveInt(input.movieId, "movie_id");
        const item = await ctx.requestJson({
          subsystem: "radarr",
          path: `/api/v3/movie/${id}`,
          headers,
          schema: RadarrMovieSchema,
        });
        const formatted = formatMovieSummary(item, secrets);
        return { action: "movies", truncated: formatted.clipped, movies: [formatted.record] };
      }
      const list = await ctx.requestJson({
        subsystem: "radarr",
        path: "/api/v3/movie",
        headers,
        schema: z.array(RadarrMovieSchema),
      });
      const q = input.query?.trim().toLowerCase();
      const filtered = q ? list.filter((m) => (m.title ?? "").toLowerCase().includes(q)) : list;
      let truncated = filtered.length > limit;
      const movies = filtered.slice(0, limit).map((m) => {
        const f = formatMovieSummary(m, secrets);
        if (f.clipped) truncated = true;
        return f.record;
      });
      return { action: "movies", total: filtered.length, count: movies.length, truncated, movies };
    }

    case "history": {
      const data = await ctx.requestJson({
        subsystem: "radarr",
        path: "/api/v3/history",
        query: {
          page: 1,
          pageSize: limit,
          sortKey: "date",
          sortDirection: "descending",
          ...(input.movieId !== undefined
            ? { movieIds: assertValidPositiveInt(input.movieId, "movie_id") }
            : {}),
        },
        headers,
        schema: ArrPagedHistorySchema,
      });
      let truncated = (data.totalRecords ?? data.records.length) > limit;
      const history = data.records.slice(0, limit).map((h) => {
        const title = clipText(redactMediaText(h.sourceTitle ?? "", secrets), 140);
        if (title.clipped) truncated = true;
        return {
          id: h.id,
          event_type: h.eventType ?? "unknown",
          title: title.text,
          ...(h.date ? { date: h.date } : {}),
          ...(h.quality?.quality?.name ? { quality: h.quality.quality.name } : {}),
          ...(h.movieId !== undefined ? { movie_id: h.movieId } : {}),
        };
      });
      return {
        action: "history",
        total: data.totalRecords ?? history.length,
        count: history.length,
        truncated,
        history,
      };
    }

    case "releases": {
      const movieId = assertValidPositiveInt(input.movieId ?? 0, "movie_id");
      const list = await ctx.requestJson({
        subsystem: "radarr",
        path: "/api/v3/release",
        query: { movieId },
        headers,
        schema: z.array(ArrReleaseSchema),
      });
      let truncated = list.length > limit;
      const results = list.slice(0, limit).map((r) => {
        const title = clipText(redactMediaText(r.title ?? "Untitled", secrets), 140);
        if (title.clipped) truncated = true;
        return {
          guid: r.guid,
          indexer_id: r.indexerId,
          ...(r.indexer ? { indexer: r.indexer } : {}),
          title: title.text,
          ...(r.quality?.quality?.name ? { quality: r.quality.quality.name } : {}),
          ...(typeof r.size === "number"
            ? { size_mb: Math.round((r.size / 1_048_576) * 10) / 10 }
            : {}),
          ...(r.protocol ? { protocol: r.protocol } : {}),
          approved: Boolean(r.approved),
          ...(r.rejections && r.rejections.length > 0
            ? { rejections: r.rejections.slice(0, 3) }
            : {}),
        };
      });
      return {
        action: "releases",
        movie_id: movieId,
        total: list.length,
        count: results.length,
        truncated,
        results,
      };
    }

    case "lookup": {
      const term = input.query?.trim();
      if (!term) {
        throw new Error("Radarr lookup requires a non-empty query");
      }
      const list = await ctx.requestJson({
        subsystem: "radarr",
        path: "/api/v3/movie/lookup",
        query: { term },
        headers,
        schema: z.array(RadarrMovieSchema),
      });
      let truncated = list.length > limit;
      const results = list.slice(0, limit).map((m) => {
        const f = formatMovieSummary(m, secrets);
        if (f.clipped) truncated = true;
        return f.record;
      });
      return {
        action: "lookup",
        query: term,
        total: list.length,
        count: results.length,
        truncated,
        results,
      };
    }

    case "queue": {
      const data = await ctx.requestJson({
        subsystem: "radarr",
        path: "/api/v3/queue",
        query: { page: 1, pageSize: limit, includeMovie: "true" },
        headers,
        schema: ArrPagedQueueSchema,
      });
      let truncated = (data.totalRecords ?? data.records.length) > limit;
      const queue = data.records.slice(0, limit).map((item) => {
        const f = formatQueueItem(item, secrets);
        if (f.clipped) truncated = true;
        return f.record;
      });
      return {
        action: "queue",
        total: data.totalRecords ?? queue.length,
        count: queue.length,
        truncated,
        queue,
      };
    }

    case "calendar": {
      const days = Math.min(Math.max(input.days ?? 14, 1), 60);
      const { start, end } = formatDateRange(days);
      const list = await ctx.requestJson({
        subsystem: "radarr",
        path: "/api/v3/calendar",
        query: { start, end },
        headers,
        schema: z.array(RadarrMovieSchema),
      });
      let truncated = list.length > limit;
      const calendar = list.slice(0, limit).map((m) => {
        const f = formatMovieSummary(m, secrets);
        if (f.clipped) truncated = true;
        return {
          ...f.record,
          ...(m.digitalRelease ? { digital_release: m.digitalRelease } : {}),
          ...(m.physicalRelease ? { physical_release: m.physicalRelease } : {}),
        };
      });
      return {
        action: "calendar",
        days,
        total: list.length,
        count: calendar.length,
        truncated,
        calendar,
      };
    }

    case "wanted": {
      const data = await ctx.requestJson({
        subsystem: "radarr",
        path: "/api/v3/wanted/missing",
        query: { page: 1, pageSize: limit },
        headers,
        schema: RadarrPagedWantedSchema,
      });
      let truncated = (data.totalRecords ?? data.records.length) > limit;
      const records = data.records.slice(0, limit).map((m) => {
        const f = formatMovieSummary(m, secrets);
        if (f.clipped) truncated = true;
        return f.record;
      });
      return {
        action: "wanted",
        total: data.totalRecords ?? records.length,
        count: records.length,
        truncated,
        records,
      };
    }

    case "status": {
      const [health, profiles, rootFolders] = await Promise.all([
        ctx.requestJson({
          subsystem: "radarr",
          path: "/api/v3/health",
          headers,
          schema: z.array(ArrHealthItemSchema),
        }),
        ctx.requestJson({
          subsystem: "radarr",
          path: "/api/v3/qualityprofile",
          headers,
          schema: z.array(ArrQualityProfileSchema),
        }),
        ctx.requestJson({
          subsystem: "radarr",
          path: "/api/v3/rootfolder",
          headers,
          schema: z.array(ArrRootFolderSchema),
        }),
      ]);
      return {
        action: "status",
        health_issues: health.slice(0, 15).map((h) => ({
          type: h.type ?? "warning",
          source: h.source ?? "",
          message: clipText(redactMediaText(h.message ?? "", secrets), 200).text,
        })),
        quality_profiles: profiles.slice(0, 25).map((p) => ({ id: p.id, name: p.name ?? "" })),
        root_folders: rootFolders.slice(0, 10).map((r) => ({
          path: r.path ?? "",
          accessible: r.accessible ?? true,
          ...(typeof r.freeSpace === "number"
            ? { free_gb: Math.round((r.freeSpace / 1_073_741_824) * 10) / 10 }
            : {}),
        })),
      };
    }
  }
}

export async function addRadarrMovie(
  ctx: ArrRequestContext,
  input: {
    tmdbId: number;
    title: string;
    qualityProfileId: number;
    rootFolderPath: string;
    monitored?: boolean;
    searchForMovie?: boolean;
  },
): Promise<Record<string, unknown>> {
  ctx.assertMutationsAllowed("radarr");
  const tmdbId = assertValidPositiveInt(input.tmdbId, "tmdb_id");
  const qualityProfileId = assertValidPositiveInt(input.qualityProfileId, "quality_profile_id");
  const title = input.title.trim();
  const rootFolderPath = input.rootFolderPath.trim();
  if (!title) throw new Error("Radarr add requires a non-empty title");
  if (!rootFolderPath) throw new Error("Radarr add requires a non-empty root_folder_path");

  const apiKey = ctx.resolveApiKey("radarr");
  const created = await ctx.requestJson({
    subsystem: "radarr",
    path: "/api/v3/movie",
    method: "POST",
    headers: { "X-Api-Key": apiKey },
    body: {
      tmdbId,
      title,
      qualityProfileId,
      rootFolderPath,
      monitored: input.monitored ?? true,
      addOptions: {
        searchForMovie: input.searchForMovie ?? true,
      },
    },
    schema: RadarrMovieSchema,
  });

  return {
    added: true,
    id: created.id,
    tmdb_id: created.tmdbId ?? tmdbId,
    title: created.title ?? title,
    monitored: created.monitored ?? true,
  };
}

export async function runRadarrAction(
  ctx: ArrRequestContext,
  input: {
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
  },
): Promise<Record<string, unknown>> {
  ctx.assertMutationsAllowed("radarr");
  const apiKey = ctx.resolveApiKey("radarr");
  const headers = { "X-Api-Key": apiKey };

  switch (input.action) {
    case "search_movie": {
      const movieId = assertValidPositiveInt(input.movieId ?? 0, "movie_id");
      const cmd = await ctx.requestJson({
        subsystem: "radarr",
        path: "/api/v3/command",
        method: "POST",
        headers,
        body: { name: "MoviesSearch", movieIds: [movieId] },
        schema: ArrCommandResponseSchema,
      });
      return {
        ok: true,
        action: input.action,
        movie_id: movieId,
        command_id: cmd.id,
        status: cmd.status,
      };
    }

    case "search_missing": {
      const cmd = await ctx.requestJson({
        subsystem: "radarr",
        path: "/api/v3/command",
        method: "POST",
        headers,
        body: { name: "MissingMoviesSearch" },
        schema: ArrCommandResponseSchema,
      });
      return { ok: true, action: input.action, command_id: cmd.id, status: cmd.status };
    }

    case "grab_release": {
      const guid = input.guid?.trim() ?? "";
      if (!guid) throw new Error("grab_release requires guid");
      const indexerId = assertValidPositiveInt(input.indexerId ?? 0, "indexer_id");
      await ctx.requestJson({
        subsystem: "radarr",
        path: "/api/v3/release",
        method: "POST",
        headers,
        body: { guid, indexerId },
        allowEmpty: true,
      });
      return { ok: true, action: input.action, guid, indexer_id: indexerId };
    }

    case "set_monitored": {
      const movieId = assertValidPositiveInt(input.movieId ?? 0, "movie_id");
      if (input.monitored === undefined && input.qualityProfileId === undefined) {
        throw new Error("set_monitored requires monitored and/or quality_profile_id");
      }
      const existing = await ctx.requestJson({
        subsystem: "radarr",
        path: `/api/v3/movie/${movieId}`,
        headers,
        schema: RadarrMovieSchema,
      });
      const updated = await ctx.requestJson({
        subsystem: "radarr",
        path: `/api/v3/movie/${movieId}`,
        method: "PUT",
        headers,
        body: {
          ...existing,
          ...(input.monitored !== undefined ? { monitored: input.monitored } : {}),
          ...(input.qualityProfileId !== undefined
            ? {
                qualityProfileId: assertValidPositiveInt(
                  input.qualityProfileId,
                  "quality_profile_id",
                ),
              }
            : {}),
        },
        schema: RadarrMovieSchema,
      });
      return {
        ok: true,
        action: input.action,
        movie_id: movieId,
        monitored: updated.monitored,
        quality_profile_id: updated.qualityProfileId,
      };
    }

    case "delete_movie": {
      const movieId = assertValidPositiveInt(input.movieId ?? 0, "movie_id");
      await ctx.requestJson({
        subsystem: "radarr",
        path: `/api/v3/movie/${movieId}`,
        method: "DELETE",
        query: { deleteFiles: input.deleteFiles ? "true" : "false" },
        headers,
        allowEmpty: true,
      });
      return {
        ok: true,
        action: input.action,
        movie_id: movieId,
        deleted_files: Boolean(input.deleteFiles),
      };
    }

    case "queue_remove": {
      const queueId = assertValidPositiveInt(input.queueId ?? 0, "queue_id");
      await ctx.requestJson({
        subsystem: "radarr",
        path: `/api/v3/queue/${queueId}`,
        method: "DELETE",
        query: {
          blocklist: input.blocklist ? "true" : "false",
          removeFromClient: input.removeFromClient === false ? "false" : "true",
        },
        headers,
        allowEmpty: true,
      });
      return {
        ok: true,
        action: input.action,
        queue_id: queueId,
        blocklisted: Boolean(input.blocklist),
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Prowlarr (read-only)
// ---------------------------------------------------------------------------

export async function inspectProwlarr(
  ctx: ArrRequestContext,
  input: {
    action: ProwlarrInspectAction;
    query?: string;
    limit?: number;
  },
): Promise<Record<string, unknown>> {
  const apiKey = ctx.resolveApiKey("prowlarr");
  const headers = { "X-Api-Key": apiKey };
  const secrets = ctx.getAllSecrets();
  const limit = Math.min(Math.max(input.limit ?? 15, 1), MAX_ARR_LIMIT);

  switch (input.action) {
    case "indexers": {
      const [indexers, statuses] = await Promise.all([
        ctx.requestJson({
          subsystem: "prowlarr",
          path: "/api/v1/indexer",
          headers,
          schema: z.array(ProwlarrIndexerSchema),
        }),
        ctx.requestJson({
          subsystem: "prowlarr",
          path: "/api/v1/indexerstatus",
          headers,
          schema: z.array(ProwlarrIndexerStatusSchema),
        }),
      ]);
      const statusMap = new Map(statuses.map((s) => [s.indexerId, s]));
      return {
        action: "indexers",
        total: indexers.length,
        indexers: indexers.slice(0, 50).map((idx) => {
          const st = statusMap.get(idx.id);
          return {
            id: idx.id,
            name: clipText(redactMediaText(idx.name ?? "", secrets), 80).text,
            enabled: Boolean(idx.enable),
            ...(idx.protocol ? { protocol: idx.protocol } : {}),
            ...(st?.disabledTill ? { disabled_till: st.disabledTill } : {}),
            ...(st?.mostRecentFailure ? { last_failure: st.mostRecentFailure } : {}),
          };
        }),
      };
    }

    case "health": {
      const health = await ctx.requestJson({
        subsystem: "prowlarr",
        path: "/api/v1/health",
        headers,
        schema: z.array(ArrHealthItemSchema),
      });
      return {
        action: "health",
        issues: health.slice(0, 20).map((h) => ({
          type: h.type ?? "warning",
          source: h.source ?? "",
          message: clipText(redactMediaText(h.message ?? "", secrets), 200).text,
        })),
      };
    }

    case "search": {
      const q = input.query?.trim();
      if (!q) {
        throw new Error("Prowlarr search requires a non-empty query");
      }
      const list = await ctx.requestJson({
        subsystem: "prowlarr",
        path: "/api/v1/search",
        query: { query: q, limit },
        headers,
        schema: z.array(ProwlarrSearchResultSchema),
      });
      let truncated = list.length > limit;
      const results = list.slice(0, limit).map((r) => {
        const title = clipText(redactMediaText(r.title ?? "Untitled", secrets), 140);
        if (title.clipped) truncated = true;
        return {
          title: title.text,
          ...(r.indexer ? { indexer: r.indexer } : {}),
          ...(r.protocol ? { protocol: r.protocol } : {}),
          ...(typeof r.size === "number"
            ? { size_mb: Math.round((r.size / 1_048_576) * 10) / 10 }
            : {}),
          ...(typeof r.age === "number" ? { age_days: r.age } : {}),
          ...(typeof r.seeders === "number" ? { seeders: r.seeders } : {}),
        };
      });
      return {
        action: "search",
        query: q,
        total: list.length,
        count: results.length,
        truncated,
        results,
      };
    }
  }
}
