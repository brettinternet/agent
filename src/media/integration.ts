import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension, ApprovalFormatting } from "../extensions/types.ts";
import { ENV_NAME_RE, trimApprovalText } from "../integrations/helpers.ts";
import { validateHomelabEndpointUrl } from "../integrations/http.ts";
import { createMediaTools, MEDIA_SUBSYSTEMS, SEERR_MUTATING_TOOLS } from "./tools.ts";

const MediaHttpEndpointSchema = z.object({
  enabled: z.boolean().default(false),
  base_url: z.string().max(2048).default(""),
  allow_insecure_local: z.boolean().default(false),
  token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name"),
});

export const MediaSeerrConfigSchema = MediaHttpEndpointSchema.extend({
  token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default("SEERR_API_KEY"),
  allow_mutations: z.boolean().default(false),
});

export const MediaConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    timeout_ms: z.number().int().min(1000).max(60_000).default(10_000),
    max_output_chars: z.number().int().min(500).max(32_000).default(12_000),
    plex: MediaHttpEndpointSchema.extend({
      token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default("PLEX_TOKEN"),
    }).default({
      enabled: false,
      base_url: "",
      allow_insecure_local: false,
      token_env: "PLEX_TOKEN",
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
    tautulli_activity: { integrity: "trusted", confidentiality: "private" },
    seerr_requests_list: { integrity: "trusted", confidentiality: "private" },
    seerr_search: { integrity: "untrusted", confidentiality: "public" },
    seerr_request_create: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    seerr_request_modify: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  },
  toolGroups: [
    {
      id: "media",
      summary:
        "Read-only Plex library search and recently added media, Tautulli playback activity/history, Seerr request status/search, and Tier-2 approval-gated Seerr media requests",
      tools: [
        "plex_library_search",
        "plex_recently_added",
        "tautulli_activity",
        "seerr_requests_list",
        "seerr_search",
        "seerr_request_create",
        "seerr_request_modify",
      ],
    },
  ],
  mutatingTools: SEERR_MUTATING_TOOLS,
  formatApproval: formatMediaApproval,
  doctorChecks({ config, env }) {
    if (!config.enabled) return [];
    const enabledSubs: string[] = [];
    const missingTokens: string[] = [];
    for (const sub of MEDIA_SUBSYSTEMS) {
      const cfg = config[sub];
      if (!cfg.enabled) continue;
      enabledSubs.push(sub);
      if (!env[cfg.token_env]?.trim()) {
        missingTokens.push(`${sub}:${cfg.token_env}`);
      }
    }
    if (enabledSubs.length === 0) {
      return [
        {
          name: "media",
          status: "warn",
          detail: "enabled but no subsystems (plex, tautulli, seerr) are enabled",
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
    return [
      {
        name: "media",
        status: "pass",
        detail: `ready (subsystems=${enabledSubs.join(",")}; seerr_mutations=${config.seerr.allow_mutations ? "approval-gated" : "disabled"})`,
      },
    ];
  },
  statusSummary(config) {
    return {
      enabled: config.enabled,
      enabledSubsystems: MEDIA_SUBSYSTEMS.filter((sub) => config[sub].enabled),
      seerrAllowMutations: config.seerr.allow_mutations,
    };
  },
};
