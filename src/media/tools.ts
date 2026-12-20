import { StringEnum, Type } from "@earendil-works/pi-ai";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import {
  formatUntrustedMediaOutput,
  MediaClient,
  type MediaClientOptions,
  PLEX_MEDIA_TYPES,
  SEERR_MEDIA_TYPES,
  SEERR_MODIFY_ACTIONS,
  SEERR_REQUEST_FILTERS,
  TAUTULLI_ACTIONS,
} from "./client.ts";
import type { MediaConfig } from "./integration.ts";

export const MEDIA_SUBSYSTEMS = ["plex", "tautulli", "seerr"] as const;
export type MediaSubsystem = (typeof MEDIA_SUBSYSTEMS)[number];

export const SEERR_MUTATING_TOOLS = ["seerr_request_create", "seerr_request_modify"] as const;

export const SEERR_MUTATING_TOOL_SET: ReadonlySet<string> = new Set(SEERR_MUTATING_TOOLS);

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

    tools.push(plexLibrarySearch, plexRecentlyAdded);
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

  return tools;
}
