import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension } from "../extensions/types.ts";
import { parseInboxDigestSchedule } from "../schedules/cron.ts";
import type { FollowupsConfig } from "./router.ts";
import { createFollowupTools } from "./tools.ts";

const HHMM_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

const FollowupQuietHoursSchema = z
  .object({
    start: z.string().regex(HHMM_RE, "quiet_hours.start must be HH:MM (24h)"),
    end: z.string().regex(HHMM_RE, "quiet_hours.end must be HH:MM (24h)"),
    timezone: z.string().trim().min(1).optional(),
  })
  .strict();

export const FollowupsDigestConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    schedule: z
      .string()
      .trim()
      .min(1)
      .default("0 9,16 * * *")
      .refine((expr) => {
        try {
          parseInboxDigestSchedule(expr);
          return true;
        } catch {
          return false;
        }
      }, "Invalid follow-up digest cron schedule"),
    timezone: z.string().trim().optional(),
    max_items: z.number().int().min(1).max(100).default(15),
    min_renotify_hours: z.number().min(1).max(168).default(24),
    max_notifications_per_item: z.number().int().min(1).max(10).default(3),
    quiet_hours: FollowupQuietHoursSchema.optional(),
  })
  .strict();

export const FollowupsConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    digest: FollowupsDigestConfigSchema.default(() => FollowupsDigestConfigSchema.parse({})),
    retention_days: z.number().int().min(1).max(365).default(30),
    restricted_retention_days: z.number().int().min(1).max(30).default(2),
  })
  .strict();

export const followupsExtension: AgentExtension<FollowupsConfig> = {
  id: "followups",
  kind: "builtin",
  optionalConfig: true,
  configSchema: FollowupsConfigSchema,
  extension(ctx) {
    if (!ctx.config.enabled || !ctx.followups) {
      return defineExtension({ name: "followups", tools: [] });
    }
    return defineExtension({
      name: "followups",
      tools: createFollowupTools(ctx.followups, ctx.now),
    });
  },
  labels: {
    followup_list: { integrity: "untrusted", confidentiality: "private" },
    followup_track: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    followup_snooze: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    followup_dismiss: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    followup_resolve: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  },
  toolGroups: [
    {
      id: "followups",
      summary: "Track, list, snooze, dismiss, and resolve cross-source follow-ups",
      tools: [
        "followup_list",
        "followup_track",
        "followup_snooze",
        "followup_dismiss",
        "followup_resolve",
      ],
    },
  ],
  statusSummary(config) {
    return {
      enabled: config.enabled,
      digestEnabled: config.digest.enabled,
      digestSchedule: config.digest.schedule,
    };
  },
};
