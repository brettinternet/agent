import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension, ApprovalFormatting } from "../extensions/types.ts";
import { ENV_NAME_RE, trimApprovalText } from "../integrations/helpers.ts";
import { validateHomelabEndpointUrl } from "../integrations/http.ts";
import { createMediaTools, MEDIA_MUTATING_TOOLS, MEDIA_SUBSYSTEMS } from "./tools.ts";

const MediaHttpEndpointSchema = z.object({
  enabled: z.boolean().default(false),
  base_url: z.string().max(2048).default(""),
  allow_insecure_local: z.boolean().default(false),
  token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name"),
});

export const MediaPlexConfigSchema = MediaHttpEndpointSchema.extend({
  token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default("PLEX_TOKEN"),
  allow_mutations: z.boolean().default(false),
});

export const MediaSeerrConfigSchema = MediaHttpEndpointSchema.extend({
  token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default("SEERR_API_KEY"),
  allow_mutations: z.boolean().default(false),
});

export const MediaSonarrConfigSchema = MediaHttpEndpointSchema.extend({
  token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default("SONARR_API_KEY"),
  allow_mutations: z.boolean().default(false),
});

export const MediaRadarrConfigSchema = MediaHttpEndpointSchema.extend({
  token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default("RADARR_API_KEY"),
  allow_mutations: z.boolean().default(false),
});

export const MediaProwlarrConfigSchema = MediaHttpEndpointSchema.extend({
  token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default("PROWLARR_API_KEY"),
});

export const MediaNzbgetConfigSchema = z.object({
  enabled: z.boolean().default(false),
  base_url: z.string().max(2048).default(""),
  allow_insecure_local: z.boolean().default(false),
  username_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default("NZBGET_USER"),
  password_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default("NZBGET_PASS"),
  allow_mutations: z.boolean().default(false),
});

export const MediaConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    timeout_ms: z.number().int().min(1000).max(60_000).default(10_000),
    max_output_chars: z.number().int().min(500).max(32_000).default(12_000),
    plex: MediaPlexConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "PLEX_TOKEN",
      allow_mutations: false,
    }),
    tautulli: MediaHttpEndpointSchema.extend({
      token_env: z
        .string()
        .regex(ENV_NAME_RE, "invalid env variable name")
        .default("TAUTULLI_API_KEY"),
    }).default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "TAUTULLI_API_KEY",
    }),
    seerr: MediaSeerrConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "SEERR_API_KEY",
      allow_mutations: false,
    }),
    sonarr: MediaSonarrConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "SONARR_API_KEY",
      allow_mutations: false,
    }),
    radarr: MediaRadarrConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "RADARR_API_KEY",
      allow_mutations: false,
    }),
    prowlarr: MediaProwlarrConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "PROWLARR_API_KEY",
    }),
    nzbget: MediaNzbgetConfigSchema.default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      username_env: "NZBGET_USER",
      password_env: "NZBGET_PASS",
      allow_mutations: false,
    }),
  })
  .superRefine((val, ctx) => {
    for (const key of MEDIA_SUBSYSTEMS) {
      const sub = val[key];
      const trimmedUrl = sub.base_url.trim();
      if (sub.enabled && !trimmedUrl) {
        ctx.addIssue({
          code: "custom",
          path: [key, "base_url"],
          message: `media.${key}.base_url is required when media.${key}.enabled is true`,
        });
      } else if (trimmedUrl) {
        const err = validateHomelabEndpointUrl(
          trimmedUrl,
          sub.allow_insecure_local,
          `media.${key}.base_url`,
        );
        if (err) {
          ctx.addIssue({ code: "custom", path: [key, "base_url"], message: err });
        }
      }
    }
  });

export type MediaConfig = z.infer<typeof MediaConfigSchema>;

function formatMediaApproval(
  toolName: string,
  args: Record<string, unknown>,
): ApprovalFormatting | null {
  switch (toolName) {
    case "seerr_request_create": {
      const mediaType = String(args.media_type ?? "media");
      const mediaId = String(args.media_id ?? "?");
      const title =
        typeof args.title === "string" && args.title.trim()
          ? `"${trimApprovalText(args.title, 80)}" `
          : "";
      const quality = args.is_4k ? " [4K]" : "";
      const seasons =
        args.seasons === "all"
          ? " (all seasons)"
          : Array.isArray(args.seasons) && args.seasons.length > 0
            ? ` (seasons ${args.seasons.slice(0, 8).join(",")})`
            : "";
      return {
        summary: `Request ${mediaType} in Seerr: ${title}(TMDB ${mediaId})${seasons}${quality}`,
        title:
          typeof args.title === "string" && args.title.trim()
            ? `Request ${trimApprovalText(String(args.media_type ?? "media"), 16)} "${trimApprovalText(args.title, 64)}" in Seerr`
            : `Request ${trimApprovalText(String(args.media_type ?? "media"), 16)} (TMDB ${trimApprovalText(String(args.media_id ?? "?"), 16)}) in Seerr`,
        hostBadge: "seerr",
        previewArgs: {
          media_type: args.media_type,
          media_id: args.media_id,
          title: args.title,
          seasons: args.seasons,
          is_4k: args.is_4k,
        },
      };
    }
    case "seerr_request_modify": {
      const action = trimApprovalText(String(args.action ?? "modify"), 24);
      const requestId = String(args.request_id ?? "?");
      const warnings = action === "delete" ? ["Deletes an existing Seerr media request."] : [];
      return {
        summary: `${
          String(args.action ?? "modify")
            .charAt(0)
            .toUpperCase() + String(args.action ?? "modify").slice(1)
        } Seerr request #${requestId}`,
        title: `${action.charAt(0).toUpperCase() + action.slice(1)} Seerr request #${trimApprovalText(String(args.request_id ?? "?"), 16)}`,
        hostBadge: "seerr",
        warnings,
        previewArgs: {
          request_id: args.request_id,
          action: args.action,
          media_type: args.media_type,
          seasons: args.seasons,
          is_4k: args.is_4k,
        },
      };
    }
    case "plex_library_scan": {
      const sectionId = trimApprovalText(String(args.section_id ?? "?"), 16);
      return {
        summary: `Trigger Plex library scan for section #${sectionId}`,
        title: `Scan Plex library section #${sectionId}`,
        hostBadge: "plex",
        previewArgs: { section_id: args.section_id },
      };
    }
    case "plex_item_action": {
      const action = trimApprovalText(String(args.action ?? "action"), 24);
      const ratingKey = trimApprovalText(String(args.rating_key ?? "?"), 16);
      const coll =
        typeof args.collection === "string" && args.collection.trim()
          ? ` "${trimApprovalText(args.collection, 64)}"`
          : "";
      return {
        summary: `Plex item #${ratingKey}: ${action}${coll}`,
        title: `Plex ${action} on item #${ratingKey}`,
        hostBadge: "plex",
        previewArgs: {
          action: args.action,
          rating_key: args.rating_key,
          section_id: args.section_id,
          media_type: args.media_type,
          collection: args.collection,
        },
      };
    }
    case "sonarr_series_add": {
      const title = trimApprovalText(String(args.title ?? "?"), 80);
      const tvdbId = String(args.tvdb_id ?? "?");
      return {
        summary: `Add TV series "${title}" (TVDB ${tvdbId}) to Sonarr`,
        title: `Add "${title}" to Sonarr`,
        hostBadge: "sonarr",
        previewArgs: {
          tvdb_id: args.tvdb_id,
          title: args.title,
          quality_profile_id: args.quality_profile_id,
          root_folder_path: args.root_folder_path,
          monitored: args.monitored,
          search_for_missing: args.search_for_missing,
        },
      };
    }
    case "sonarr_action": {
      const action = trimApprovalText(String(args.action ?? "action"), 24);
      const target =
        args.series_id !== undefined
          ? ` series #${String(args.series_id)}`
          : args.queue_id !== undefined
            ? ` queue #${String(args.queue_id)}`
            : "";
      const warnings =
        action === "delete_series"
          ? [
              args.delete_files
                ? "Deletes the series from Sonarr AND permanently deletes its media files on disk."
                : "Removes the series from Sonarr.",
            ]
          : [];
      return {
        summary: `Sonarr ${action}${target}`,
        title: `Sonarr ${action}${target}`,
        hostBadge: "sonarr",
        warnings,
        previewArgs: {
          action: args.action,
          series_id: args.series_id,
          queue_id: args.queue_id,
          monitored: args.monitored,
          quality_profile_id: args.quality_profile_id,
          delete_files: args.delete_files,
          blocklist: args.blocklist,
        },
      };
    }
    case "radarr_movie_add": {
      const title = trimApprovalText(String(args.title ?? "?"), 80);
      const tmdbId = String(args.tmdb_id ?? "?");
      return {
        summary: `Add movie "${title}" (TMDB ${tmdbId}) to Radarr`,
        title: `Add "${title}" to Radarr`,
        hostBadge: "radarr",
        previewArgs: {
          tmdb_id: args.tmdb_id,
          title: args.title,
          quality_profile_id: args.quality_profile_id,
          root_folder_path: args.root_folder_path,
          monitored: args.monitored,
          search_for_movie: args.search_for_movie,
        },
      };
    }
    case "radarr_action": {
      const action = trimApprovalText(String(args.action ?? "action"), 24);
      const target =
        args.movie_id !== undefined
          ? ` movie #${String(args.movie_id)}`
          : args.queue_id !== undefined
            ? ` queue #${String(args.queue_id)}`
            : "";
      const warnings =
        action === "delete_movie"
          ? [
              args.delete_files
                ? "Deletes the movie from Radarr AND permanently deletes its media files on disk."
                : "Removes the movie from Radarr.",
            ]
          : [];
      return {
        summary: `Radarr ${action}${target}`,
        title: `Radarr ${action}${target}`,
        hostBadge: "radarr",
        warnings,
        previewArgs: {
          action: args.action,
          movie_id: args.movie_id,
          queue_id: args.queue_id,
          monitored: args.monitored,
          quality_profile_id: args.quality_profile_id,
          delete_files: args.delete_files,
          blocklist: args.blocklist,
        },
      };
    }
    case "nzbget_action": {
      const action = trimApprovalText(String(args.action ?? "action"), 24);
      const target = args.nzb_id !== undefined ? ` NZB #${String(args.nzb_id)}` : "";
      const warnings =
        action === "delete_group" ? ["Deletes the queued download group from NZBGet."] : [];
      return {
        summary: `NZBGet ${action}${target}`,
        title: `NZBGet ${action}${target}`,
        hostBadge: "nzbget",
        warnings,
        previewArgs: {
          action: args.action,
          nzb_id: args.nzb_id,
        },
      };
    }
    default:
      return null;
  }
}

export const mediaIntegration: AgentExtension<MediaConfig> = {
  id: "media",
  kind: "builtin",
  configKey: "media",
  configSchema: MediaConfigSchema,
  extension({ config }) {
    return defineExtension({
      name: "media",
      tools: createMediaTools(config),
    });
  },
  labels: {
    plex_library_search: { integrity: "trusted", confidentiality: "private" },
    plex_recently_added: { integrity: "trusted", confidentiality: "private" },
    plex_libraries: { integrity: "trusted", confidentiality: "private" },
    plex_library_scan: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    plex_item_action: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    tautulli_activity: { integrity: "trusted", confidentiality: "private" },
    seerr_requests_list: { integrity: "trusted", confidentiality: "private" },
    seerr_search: { integrity: "untrusted", confidentiality: "public" },
    seerr_request_create: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    seerr_request_modify: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    sonarr_inspect: { integrity: "trusted", confidentiality: "private" },
    sonarr_series_add: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    sonarr_action: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    radarr_inspect: { integrity: "trusted", confidentiality: "private" },
    radarr_movie_add: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    radarr_action: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    prowlarr_inspect: { integrity: "untrusted", confidentiality: "private" },
    nzbget_inspect: { integrity: "trusted", confidentiality: "private" },
    nzbget_action: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  },
  toolGroups: [
    {
      id: "media",
      summary:
        "Self-hosted media stack: Plex libraries/search/scans/watched/collections, Tautulli playback activity, Seerr requests, Sonarr TV and Radarr movie library/queue/calendar/mutations, Prowlarr indexers, and NZBGet download queue/control (all writes Tier-2 approval-gated)",
      tools: [
        "plex_library_search",
        "plex_recently_added",
        "plex_libraries",
        "plex_library_scan",
        "plex_item_action",
        "tautulli_activity",
        "seerr_requests_list",
        "seerr_search",
        "seerr_request_create",
        "seerr_request_modify",
        "sonarr_inspect",
        "sonarr_series_add",
        "sonarr_action",
        "radarr_inspect",
        "radarr_movie_add",
        "radarr_action",
        "prowlarr_inspect",
        "nzbget_inspect",
        "nzbget_action",
      ],
    },
  ],
  mutatingTools: MEDIA_MUTATING_TOOLS,
  formatApproval: formatMediaApproval,
  doctorChecks({ config, env }) {
    if (!config.enabled) return [];
    const enabledSubs: string[] = [];
    const missingTokens: string[] = [];
    for (const sub of MEDIA_SUBSYSTEMS) {
      const cfg = config[sub];
      if (!cfg.enabled) continue;
      enabledSubs.push(sub);
      if (sub === "nzbget") {
        const nzbCfg = config.nzbget;
        if (!env[nzbCfg.username_env]?.trim()) {
          missingTokens.push(`nzbget:${nzbCfg.username_env}`);
        }
        if (!env[nzbCfg.password_env]?.trim()) {
          missingTokens.push(`nzbget:${nzbCfg.password_env}`);
        }
        continue;
      }
      if ("token_env" in cfg && !env[cfg.token_env]?.trim()) {
        missingTokens.push(`${sub}:${cfg.token_env}`);
      }
    }
    if (enabledSubs.length === 0) {
      return [
        {
          name: "media",
          status: "warn",
          detail:
            "enabled but no subsystems (plex, tautulli, seerr, sonarr, radarr, prowlarr, nzbget) are enabled",
        },
      ];
    }
    if (missingTokens.length > 0) {
      return [
        {
          name: "media",
          status: "fail",
          detail: `enabled but missing tokens in .env.local: ${missingTokens.join(", ")}`,
        },
      ];
    }
    const mutatingSubs = (["plex", "seerr", "sonarr", "radarr", "nzbget"] as const).filter(
      (s) => config[s].enabled && config[s].allow_mutations,
    );
    return [
      {
        name: "media",
        status: "pass",
        detail: `ready (subsystems=${enabledSubs.join(",")}; mutations=${mutatingSubs.length > 0 ? `${mutatingSubs.join(",")} approval-gated` : "disabled"})`,
      },
    ];
  },
  statusSummary(config) {
    return {
      enabled: config.enabled,
      enabledSubsystems: MEDIA_SUBSYSTEMS.filter((sub) => config[sub].enabled),
      plexAllowMutations: config.plex.allow_mutations,
      seerrAllowMutations: config.seerr.allow_mutations,
      sonarrAllowMutations: config.sonarr.allow_mutations,
      radarrAllowMutations: config.radarr.allow_mutations,
      nzbgetAllowMutations: config.nzbget.allow_mutations,
    };
  },
};
