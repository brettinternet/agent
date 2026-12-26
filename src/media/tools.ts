import { StringEnum, Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import {
  PROWLARR_INSPECT_ACTIONS,
  RADARR_INSPECT_ACTIONS,
  RADARR_WRITE_ACTIONS,
  SONARR_INSPECT_ACTIONS,
  SONARR_WRITE_ACTIONS,
} from "./arr.ts";
import {
  formatUntrustedMediaOutput,
  MediaClient,
  type MediaClientOptions,
  PLEX_COLLECTION_MEDIA_TYPES,
  PLEX_ITEM_ACTIONS,
  PLEX_LIBRARY_MODES,
  PLEX_MEDIA_TYPES,
  SEERR_MEDIA_TYPES,
  SEERR_MODIFY_ACTIONS,
  SEERR_REQUEST_FILTERS,
  TAUTULLI_ACTIONS,
} from "./client.ts";
import type { MediaConfig } from "./integration.ts";
import { NZBGET_INSPECT_ACTIONS, NZBGET_WRITE_ACTIONS } from "./nzbget.ts";

export const MEDIA_SUBSYSTEMS = [
  "plex",
  "tautulli",
  "seerr",
  "sonarr",
  "radarr",
  "prowlarr",
  "nzbget",
] as const;
export type MediaSubsystem = (typeof MEDIA_SUBSYSTEMS)[number];

export const SEERR_MUTATING_TOOLS = ["seerr_request_create", "seerr_request_modify"] as const;

export const SEERR_MUTATING_TOOL_SET: ReadonlySet<string> = new Set(SEERR_MUTATING_TOOLS);

export const MEDIA_MUTATING_TOOLS = [
  "plex_library_scan",
  "plex_item_action",
  ...SEERR_MUTATING_TOOLS,
  "sonarr_series_add",
  "sonarr_action",
  "radarr_movie_add",
  "radarr_action",
  "nzbget_action",
] as const;

export const MEDIA_MUTATING_TOOL_SET: ReadonlySet<string> = new Set(MEDIA_MUTATING_TOOLS);

const SeerrSeasonsParamSchema = Type.Optional(
  Type.Union([
    Type.Literal("all"),
    Type.Array(Type.Integer({ minimum: 1, maximum: 200 }), { minItems: 1, maxItems: 50 }),
  ]),
);

export function createMediaTools(config: MediaConfig, options: MediaClientOptions = {}) {
  if (!config.enabled) {
    return [];
  }

  const client = new MediaClient(config, options);
  const tools: ToolRegistration[] = [];

  if (config.plex.enabled) {
    const plexLibrarySearch = defineTool({
      name: "plex_library_search",
      description:
        "Search Plex media library items (movies, shows, episodes, artists, albums) by keyword (read-only). Returns bounded summaries; titles and descriptions are untrusted external data.",
      parameters: Type.Object(
        {
          query: Type.String({ minLength: 1, maxLength: 200 }),
          media_type: Type.Optional(StringEnum(PLEX_MEDIA_TYPES)),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args) {
        const result = await client.searchPlexLibrary({
          query: args.query,
          mediaType: args.media_type,
          limit: args.limit,
        });
        return {
          content: [
            {
              type: "text",
              text: formatUntrustedMediaOutput(
                "plex",
                "library_search",
                result,
                client.maxOutputChars,
              ),
            },
          ],
        };
      },
    });

    const plexRecentlyAdded = defineTool({
      name: "plex_recently_added",
      description:
        "List recently added media items in Plex, optionally filtered by library section_id or media_type (read-only). Output is bounded and untrusted external data.",
      parameters: Type.Object(
        {
          section_id: Type.Optional(Type.String({ minLength: 1, maxLength: 12 })),
          media_type: Type.Optional(StringEnum(PLEX_MEDIA_TYPES)),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args) {
        const result = await client.listPlexRecentlyAdded({
          sectionId: args.section_id,
          mediaType: args.media_type,
          limit: args.limit,
        });
        return {
          content: [
            {
              type: "text",
              text: formatUntrustedMediaOutput(
                "plex",
                "recently_added",
                result,
                client.maxOutputChars,
              ),
            },
          ],
        };
      },
    });

    const plexLibraries = defineTool({
      name: "plex_libraries",
      description:
        "Inspect Plex library sections (default), collections in a section (section_id), item details/labels/collections (rating_key), Continue Watching (mode='on_deck'), or playlists (mode='playlists') (read-only). Output is bounded and untrusted external data.",
      parameters: Type.Object(
        {
          mode: Type.Optional(StringEnum(PLEX_LIBRARY_MODES)),
          section_id: Type.Optional(Type.String({ minLength: 1, maxLength: 12 })),
          rating_key: Type.Optional(Type.String({ minLength: 1, maxLength: 12 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args) {
        const result = await client.inspectPlexLibrary({
          mode: args.mode,
          sectionId: args.section_id,
          ratingKey: args.rating_key,
          limit: args.limit,
        });
        return {
          content: [
            {
              type: "text",
              text: formatUntrustedMediaOutput("plex", "libraries", result, client.maxOutputChars),
            },
          ],
        };
      },
    });

    tools.push(plexLibrarySearch, plexRecentlyAdded, plexLibraries);

    if (config.plex.allow_mutations) {
      const plexLibraryScan = defineTool({
        name: "plex_library_scan",
        description:
          "Trigger a Plex library section scan/refresh by section_id. Always requires Tier-2 human approval via PolicyGate.",
        parameters: Type.Object(
          {
            section_id: Type.String({ minLength: 1, maxLength: 12 }),
          },
          { additionalProperties: false },
        ),
        replay: "unsafe",
        async execute(args) {
          const result = await client.scanPlexLibrary({ sectionId: args.section_id });
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        },
      });

      const plexItemAction = defineTool({
        name: "plex_item_action",
        description:
          "Mark a Plex item watched/unwatched ('scrobble'/'unscrobble'), manage collections ('collection_add'/'collection_remove'), manage labels ('label_add'/'label_remove'), or add to a playlist ('playlist_add', requires playlist_id). Always requires Tier-2 human approval via PolicyGate.",
        parameters: Type.Object(
          {
            action: StringEnum(PLEX_ITEM_ACTIONS),
            rating_key: Type.String({ minLength: 1, maxLength: 12 }),
            section_id: Type.Optional(Type.String({ minLength: 1, maxLength: 12 })),
            media_type: Type.Optional(StringEnum(PLEX_COLLECTION_MEDIA_TYPES)),
            collection: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
            label: Type.Optional(Type.String({ minLength: 1, maxLength: 100 })),
            playlist_id: Type.Optional(Type.String({ minLength: 1, maxLength: 12 })),
          },
          { additionalProperties: false },
        ),
        replay: "unsafe",
        async execute(args) {
          const result = await client.runPlexItemAction({
            action: args.action,
            ratingKey: args.rating_key,
            sectionId: args.section_id,
            mediaType: args.media_type,
            collection: args.collection,
            label: args.label,
            playlistId: args.playlist_id,
          });
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        },
      });

      tools.push(plexLibraryScan, plexItemAction);
    }
  }

  if (config.tautulli.enabled) {
    const tautulliActivity = defineTool({
      name: "tautulli_activity",
      description:
        "Inspect Tautulli playback activity (active streams, direct-play/transcode counts, bandwidth), recently added items, or recent watch history (read-only). Output is bounded and untrusted external data.",
      parameters: Type.Object(
        {
          action: Type.Optional(StringEnum(TAUTULLI_ACTIONS)),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args) {
        const action = args.action ?? "activity";
        const result = await client.inspectTautulli({
          action,
          limit: args.limit,
        });
        return {
          content: [
            {
              type: "text",
              text: formatUntrustedMediaOutput("tautulli", action, result, client.maxOutputChars),
            },
          ],
        };
      },
    });

    tools.push(tautulliActivity);
  }

  if (config.seerr.enabled) {
    const seerrRequestsList = defineTool({
      name: "seerr_requests_list",
      description:
        "Check Seerr (Jellyseerr/Overseerr) media request status — list requests filtered by status or inspect a single request by request_id (read-only). Output is bounded and untrusted external data.",
      parameters: Type.Object(
        {
          request_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
          filter: Type.Optional(StringEnum(SEERR_REQUEST_FILTERS)),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args) {
        const result = await client.listSeerrRequests({
          requestId: args.request_id,
          filter: args.filter,
          limit: args.limit,
        });
        return {
          content: [
            {
              type: "text",
              text: formatUntrustedMediaOutput(
                "seerr",
                args.request_id !== undefined ? "request_detail" : "requests_list",
                result,
                client.maxOutputChars,
              ),
            },
          ],
        };
      },
    });

    const seerrSearch = defineTool({
      name: "seerr_search",
      description:
        "Search Seerr (Jellyseerr/Overseerr) for movies and TV shows to look up TMDB IDs and current availability/request status (read-only). Output is bounded and untrusted external data.",
      parameters: Type.Object(
        {
          query: Type.String({ minLength: 1, maxLength: 200 }),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args) {
        const result = await client.searchSeerr({
          query: args.query,
          limit: args.limit,
        });
        return {
          content: [
            {
              type: "text",
              text: formatUntrustedMediaOutput("seerr", "search", result, client.maxOutputChars),
            },
          ],
        };
      },
    });

    tools.push(seerrRequestsList, seerrSearch);

    if (config.seerr.allow_mutations) {
      const seerrRequestCreate = defineTool({
        name: "seerr_request_create",
        description:
          "Create a new movie or TV media request in Seerr by TMDB media_id. Always requires Tier-2 human approval via PolicyGate.",
        parameters: Type.Object(
          {
            media_type: StringEnum(SEERR_MEDIA_TYPES),
            media_id: Type.Integer({ minimum: 1, maximum: 2_147_483_647 }),
            title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
            seasons: SeerrSeasonsParamSchema,
            is_4k: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        replay: "unsafe",
        async execute(args) {
          const result = await client.createSeerrRequest({
            mediaType: args.media_type,
            mediaId: args.media_id,
            title: args.title,
            seasons: args.seasons,
            is4k: args.is_4k,
          });
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        },
      });

      const seerrRequestModify = defineTool({
        name: "seerr_request_modify",
        description:
          "Modify an existing Seerr media request by request_id (approve, decline, retry, delete, or update seasons/4k). Always requires Tier-2 human approval via PolicyGate.",
        parameters: Type.Object(
          {
            request_id: Type.Integer({ minimum: 1, maximum: 2_147_483_647 }),
            action: StringEnum(SEERR_MODIFY_ACTIONS),
            media_type: Type.Optional(StringEnum(SEERR_MEDIA_TYPES)),
            seasons: SeerrSeasonsParamSchema,
            is_4k: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        replay: "unsafe",
        async execute(args) {
          const result = await client.modifySeerrRequest({
            requestId: args.request_id,
            action: args.action,
            mediaType: args.media_type,
            seasons: args.seasons,
            is4k: args.is_4k,
          });
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        },
      });

      tools.push(seerrRequestCreate, seerrRequestModify);
    }
  }

  if (config.sonarr.enabled) {
    const sonarrInspect = defineTool({
      name: "sonarr_inspect",
      description:
        "Inspect Sonarr TV library, episodes (series_id + optional season_number), lookup, queue, calendar, wanted/missing, history, interactive releases (episode_id or series_id), or health/profiles/root folders (read-only). Output is bounded and untrusted external data.",
      parameters: Type.Object(
        {
          action: StringEnum(SONARR_INSPECT_ACTIONS),
          query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          series_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
          season_number: Type.Optional(Type.Integer({ minimum: 0, maximum: 200 })),
          episode_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
          days: Type.Optional(Type.Integer({ minimum: 1, maximum: 30 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args) {
        const result = await client.inspectSonarr({
          action: args.action,
          query: args.query,
          seriesId: args.series_id,
          seasonNumber: args.season_number,
          episodeId: args.episode_id,
          days: args.days,
          limit: args.limit,
        });
        return {
          content: [
            {
              type: "text",
              text: formatUntrustedMediaOutput(
                "sonarr",
                args.action,
                result,
                client.maxOutputChars,
              ),
            },
          ],
        };
      },
    });
    tools.push(sonarrInspect);

    if (config.sonarr.allow_mutations) {
      const sonarrSeriesAdd = defineTool({
        name: "sonarr_series_add",
        description:
          "Add a TV series to Sonarr by TVDB ID, quality_profile_id, and root_folder_path (discover IDs via sonarr_inspect lookup/status). Always requires Tier-2 human approval via PolicyGate.",
        parameters: Type.Object(
          {
            tvdb_id: Type.Integer({ minimum: 1, maximum: 2_147_483_647 }),
            title: Type.String({ minLength: 1, maxLength: 200 }),
            quality_profile_id: Type.Integer({ minimum: 1, maximum: 2_147_483_647 }),
            root_folder_path: Type.String({ minLength: 1, maxLength: 512 }),
            monitored: Type.Optional(Type.Boolean()),
            search_for_missing: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        replay: "unsafe",
        async execute(args) {
          const result = await client.addSonarrSeries({
            tvdbId: args.tvdb_id,
            title: args.title,
            qualityProfileId: args.quality_profile_id,
            rootFolderPath: args.root_folder_path,
            monitored: args.monitored,
            searchForMissing: args.search_for_missing,
          });
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        },
      });

      const sonarrAction = defineTool({
        name: "sonarr_action",
        description:
          "Run a Sonarr mutation: trigger series/season/episode/missing search, grab an interactive release (guid + indexer_id), update monitored/quality_profile_id, delete a series, or remove/blocklist a queue item. Always requires Tier-2 human approval via PolicyGate.",
        parameters: Type.Object(
          {
            action: StringEnum(SONARR_WRITE_ACTIONS),
            series_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
            season_number: Type.Optional(Type.Integer({ minimum: 0, maximum: 200 })),
            episode_ids: Type.Optional(
              Type.Array(Type.Integer({ minimum: 1, maximum: 2_147_483_647 }), {
                minItems: 1,
                maxItems: 25,
              }),
            ),
            queue_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
            guid: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
            indexer_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
            monitored: Type.Optional(Type.Boolean()),
            quality_profile_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
            delete_files: Type.Optional(Type.Boolean()),
            blocklist: Type.Optional(Type.Boolean()),
            remove_from_client: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        replay: "unsafe",
        async execute(args) {
          const result = await client.runSonarrAction({
            action: args.action,
            seriesId: args.series_id,
            seasonNumber: args.season_number,
            episodeIds: args.episode_ids,
            queueId: args.queue_id,
            guid: args.guid,
            indexerId: args.indexer_id,
            monitored: args.monitored,
            qualityProfileId: args.quality_profile_id,
            deleteFiles: args.delete_files,
            blocklist: args.blocklist,
            removeFromClient: args.remove_from_client,
          });
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        },
      });

      tools.push(sonarrSeriesAdd, sonarrAction);
    }
  }

  if (config.radarr.enabled) {
    const radarrInspect = defineTool({
      name: "radarr_inspect",
      description:
        "Inspect Radarr movie library, lookup new movies, check download queue, upcoming calendar, wanted/missing movies, or health/profiles/root folders (read-only). Output is bounded and untrusted external data.",
      parameters: Type.Object(
        {
          action: StringEnum(RADARR_INSPECT_ACTIONS),
          query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          movie_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
          days: Type.Optional(Type.Integer({ minimum: 1, maximum: 60 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args) {
        const result = await client.inspectRadarr({
          action: args.action,
          query: args.query,
          movieId: args.movie_id,
          days: args.days,
          limit: args.limit,
        });
        return {
          content: [
            {
              type: "text",
              text: formatUntrustedMediaOutput(
                "radarr",
                args.action,
                result,
                client.maxOutputChars,
              ),
            },
          ],
        };
      },
    });
    tools.push(radarrInspect);

    if (config.radarr.allow_mutations) {
      const radarrMovieAdd = defineTool({
        name: "radarr_movie_add",
        description:
          "Add a movie to Radarr by TMDB ID, quality_profile_id, and root_folder_path (discover IDs via radarr_inspect lookup/status). Always requires Tier-2 human approval via PolicyGate.",
        parameters: Type.Object(
          {
            tmdb_id: Type.Integer({ minimum: 1, maximum: 2_147_483_647 }),
            title: Type.String({ minLength: 1, maxLength: 200 }),
            quality_profile_id: Type.Integer({ minimum: 1, maximum: 2_147_483_647 }),
            root_folder_path: Type.String({ minLength: 1, maxLength: 512 }),
            monitored: Type.Optional(Type.Boolean()),
            search_for_movie: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        replay: "unsafe",
        async execute(args) {
          const result = await client.addRadarrMovie({
            tmdbId: args.tmdb_id,
            title: args.title,
            qualityProfileId: args.quality_profile_id,
            rootFolderPath: args.root_folder_path,
            monitored: args.monitored,
            searchForMovie: args.search_for_movie,
          });
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        },
      });

      const radarrAction = defineTool({
        name: "radarr_action",
        description:
          "Run a Radarr mutation: trigger movie/missing search, grab an interactive release (guid + indexer_id), update monitored/quality_profile_id, delete a movie, or remove/blocklist a queue item. Always requires Tier-2 human approval via PolicyGate.",
        parameters: Type.Object(
          {
            action: StringEnum(RADARR_WRITE_ACTIONS),
            movie_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
            queue_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
            guid: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
            indexer_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
            monitored: Type.Optional(Type.Boolean()),
            quality_profile_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
            delete_files: Type.Optional(Type.Boolean()),
            blocklist: Type.Optional(Type.Boolean()),
            remove_from_client: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        replay: "unsafe",
        async execute(args) {
          const result = await client.runRadarrAction({
            action: args.action,
            movieId: args.movie_id,
            queueId: args.queue_id,
            guid: args.guid,
            indexerId: args.indexer_id,
            monitored: args.monitored,
            qualityProfileId: args.quality_profile_id,
            deleteFiles: args.delete_files,
            blocklist: args.blocklist,
            removeFromClient: args.remove_from_client,
          });
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        },
      });

      tools.push(radarrMovieAdd, radarrAction);
    }
  }

  if (config.prowlarr.enabled) {
    const prowlarrInspect = defineTool({
      name: "prowlarr_inspect",
      description:
        "Inspect Prowlarr indexers/failure statuses, health warnings, or search releases across indexers (read-only). Output is bounded and untrusted external data.",
      parameters: Type.Object(
        {
          action: StringEnum(PROWLARR_INSPECT_ACTIONS),
          query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args) {
        const result = await client.inspectProwlarr({
          action: args.action,
          query: args.query,
          limit: args.limit,
        });
        return {
          content: [
            {
              type: "text",
              text: formatUntrustedMediaOutput(
                "prowlarr",
                args.action,
                result,
                client.maxOutputChars,
              ),
            },
          ],
        };
      },
    });
    tools.push(prowlarrInspect);
  }

  if (config.nzbget.enabled) {
    const nzbgetInspect = defineTool({
      name: "nzbget_inspect",
      description:
        "Inspect NZBGet download status (rate, paused, free disk), active download queue, or recent history (read-only). Output is bounded and untrusted external data.",
      parameters: Type.Object(
        {
          action: StringEnum(NZBGET_INSPECT_ACTIONS),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 25 })),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args) {
        const result = await client.inspectNzbget({
          action: args.action,
          limit: args.limit,
        });
        return {
          content: [
            {
              type: "text",
              text: formatUntrustedMediaOutput(
                "nzbget",
                args.action,
                result,
                client.maxOutputChars,
              ),
            },
          ],
        };
      },
    });
    tools.push(nzbgetInspect);

    if (config.nzbget.allow_mutations) {
      const nzbgetAction = defineTool({
        name: "nzbget_action",
        description:
          "Pause or resume NZBGet downloads globally or for one queue group, or delete a queued group by nzb_id. Always requires Tier-2 human approval via PolicyGate.",
        parameters: Type.Object(
          {
            action: StringEnum(NZBGET_WRITE_ACTIONS),
            nzb_id: Type.Optional(Type.Integer({ minimum: 1, maximum: 2_147_483_647 })),
          },
          { additionalProperties: false },
        ),
        replay: "unsafe",
        async execute(args) {
          const result = await client.runNzbgetAction({
            action: args.action,
            nzbId: args.nzb_id,
          });
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        },
      });
      tools.push(nzbgetAction);
    }
  }

  return tools;
}
