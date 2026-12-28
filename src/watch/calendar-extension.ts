import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension, ApprovalFormatting } from "../extensions/types.ts";
import { trimApprovalText } from "../integrations/helpers.ts";
import { type MacosConfig, MacosConfigSchema } from "../macos/extension.ts";
import { createMacosTools } from "../macos/tools.ts";
import { getMcpRemoteServers } from "../mcp/config.ts";
import { buildPolicyLabelOverrides } from "../policy/labels.ts";
import {
  createCalendarAgendaTool,
  resolveBridgedAppleCalendarSource,
  resolveBridgedWatchCalendarSources,
} from "./calendar.ts";
import { type WatchConfig, WatchConfigSchema } from "./extension.ts";

export const CalendarConfigSchema = z.object({
  allow_calendars: z.array(z.string().min(1)).default([]),
});
export type CalendarConfig = z.infer<typeof CalendarConfigSchema>;

function formatCalendarApproval(
  toolName: string,
  args: Record<string, unknown>,
): ApprovalFormatting | null {
  switch (toolName) {
    case "calendar_create": {
      const topCal = typeof args.calendar === "string" ? args.calendar.trim() : "";
      if (Array.isArray(args.events) && args.events.length > 0) {
        const items = args.events.filter(
          (item): item is Record<string, unknown> =>
            typeof item === "object" && item !== null && !Array.isArray(item),
        );
        const calendars = new Set(
          items
            .map((item) =>
              typeof item.calendar === "string" && item.calendar.trim()
                ? item.calendar.trim()
                : topCal,
            )
            .filter(Boolean),
        );
        const calLabel =
          calendars.size === 1
            ? ` in "${[...calendars][0]}"`
            : calendars.size > 1
              ? ` across ${calendars.size} calendars`
              : "";
        const preview = items
          .slice(0, 4)
          .map(
            (item) =>
              `"${String(item.title ?? "?").slice(0, 48)}" (${String(item.start_iso ?? "?")})`,
          )
          .join(", ");
        const extra = items.length > 4 ? ` (+${items.length - 4} more)` : "";
        return {
          summary: `Create ${items.length} calendar event${items.length === 1 ? "" : "s"}${calLabel}: ${preview}${extra}`,
          title: `Create ${items.length} calendar event${items.length === 1 ? "" : "s"}${calLabel}`,
          hostBadge: "local",
          previewArgs: {
            calendar: topCal || undefined,
            count: items.length,
            events: items.map((item) => ({
              title: item.title,
              calendar: item.calendar,
              start_iso: item.start_iso,
              end_iso: item.end_iso,
            })),
          },
        };
      }
      const calSuffix = topCal ? ` in "${topCal}"` : "";
      return {
        summary: `Create calendar event "${String(args.title ?? "?")}"${calSuffix} (${String(args.start_iso ?? "?")} → ${String(args.end_iso ?? "?")})`,
        title: `Create calendar event "${trimApprovalText(String(args.title ?? "?"), 64)}"`,
        hostBadge: "local",
        previewArgs: {
          title: args.title,
          calendar: topCal || undefined,
          start_iso: args.start_iso,
          end_iso: args.end_iso,
          location: args.location,
          notes: args.notes,
        },
      };
    }
    case "calendar_update": {
      const label =
        typeof args.title === "string" && args.title.trim()
          ? `"${args.title.trim().slice(0, 60)}"`
          : `event ${String(args.id ?? "?").slice(0, 36)}`;
      const titleLabel =
        typeof args.title === "string" && args.title.trim()
          ? `"${trimApprovalText(args.title, 60)}"`
          : `event ${trimApprovalText(String(args.id ?? "?"), 36)}`;
      const cal =
        typeof args.calendar === "string" && args.calendar.trim() ? args.calendar.trim() : "";
      const targetCal =
        typeof args.target_calendar === "string" && args.target_calendar.trim()
          ? args.target_calendar.trim()
          : "";
      const calInfo =
        cal && targetCal && cal.toLowerCase() !== targetCal.toLowerCase()
          ? ` (${cal} → ${targetCal})`
          : targetCal
            ? ` (→ ${targetCal})`
            : cal
              ? ` in "${cal}"`
              : "";
      const timeInfo =
        args.start_iso || args.end_iso
          ? ` [${String(args.start_iso ?? "…")} → ${String(args.end_iso ?? "…")}]`
          : "";
      const spanInfo = args.span === "future" ? " (this & future)" : "";
      return {
        summary: `Update calendar ${label}${calInfo}${timeInfo}${spanInfo}`,
        title: `Update calendar ${titleLabel}`,
        hostBadge: "local",
        previewArgs: {
          id: args.id,
          title: args.title,
          calendar: args.calendar,
          target_calendar: args.target_calendar,
          start_iso: args.start_iso,
          end_iso: args.end_iso,
          span: args.span,
        },
      };
    }
    case "calendar_delete": {
      const label =
        typeof args.title === "string" && args.title.trim()
          ? `"${args.title.trim().slice(0, 60)}"`
          : `event ${String(args.id ?? "?").slice(0, 36)}`;
      const titleLabel =
        typeof args.title === "string" && args.title.trim()
          ? `"${trimApprovalText(args.title, 60)}"`
          : `event ${trimApprovalText(String(args.id ?? "?"), 36)}`;
      const cal =
        typeof args.calendar === "string" && args.calendar.trim()
          ? ` from "${args.calendar.trim()}"`
          : "";
      const spanInfo = args.span === "future" ? " (this & future)" : "";
      return {
        summary: `Delete calendar ${label}${cal}${spanInfo}`,
        title: `Delete calendar ${titleLabel}`,
        hostBadge: "local",
        previewArgs: {
          id: args.id,
          title: args.title,
          calendar: args.calendar,
          span: args.span,
        },
      };
    }
    default:
      return null;
  }
}

export const calendarExtension: AgentExtension<CalendarConfig> = {
  id: "calendar",
  kind: "builtin",
  optionalConfig: true,
  configSchema: CalendarConfigSchema,
  defaultApproveTools: ["calendar_create", "calendar_update", "calendar_delete"],
  extension(ctx) {
    const tools = [];
    if (ctx.fullConfig) {
      const isDarwin = (ctx.platform ?? process.platform) === "darwin";
      const macosConfig =
        (ctx.fullConfig.extensions.macos as MacosConfig | undefined) ?? MacosConfigSchema.parse({});
      const watchConfig =
        (ctx.fullConfig.extensions.watch as WatchConfig | undefined) ?? WatchConfigSchema.parse({});
      const mcpServers = getMcpRemoteServers(ctx.fullConfig.extensions);
      const bridgedAppleCalendar =
        isDarwin && macosConfig.calendar
          ? null
          : ctx.mcpBridge
            ? resolveBridgedAppleCalendarSource(
                mcpServers,
                ctx.fullConfig.policy.deny,
                ctx.hostTrustProfiles ?? new Map(),
                ctx.mcpBridge,
              )
            : null;
      const bridgedWatchCalendars = ctx.mcpBridge
        ? resolveBridgedWatchCalendarSources(
            mcpServers,
            ctx.fullConfig.policy.deny,
            ctx.hostTrustProfiles ?? new Map(),
            ctx.mcpBridge,
          )
        : [];
      tools.push(
        ...createCalendarAgendaTool({
          macosCalendarEnabled: isDarwin && macosConfig.calendar,
          bridgedAppleCalendar,
          bridgedWatchCalendars,
          localWatchPath: ctx.localWatchPath ?? null,
          pullSources: watchConfig.pull_sources,
          restrictedHosts: ctx.restrictedHosts,
          labelOverrides: buildPolicyLabelOverrides(ctx.fullConfig.policy),
          runner: ctx.runner,
        }),
        ...createMacosTools({
          config: macosConfig,
          platform: ctx.platform,
          allowCalendars: ctx.config.allow_calendars,
          notesVaultDir: ctx.notesVaultDir,
          chatDbPath: ctx.chatDbPath,
          runner: ctx.runner,
          domains: ["calendar"],
        }),
      );
    }
    return defineExtension({
      name: "calendar",
      tools,
    });
  },
  labels: {
    calendar_list: { integrity: "trusted", confidentiality: "private" },
    calendar_events: { integrity: "trusted", confidentiality: "private" },
    calendar_search: { integrity: "trusted", confidentiality: "private" },
    calendar_free_slots: { integrity: "untrusted", confidentiality: "private", sink: "egress" },
    calendar_agenda: { integrity: "untrusted", confidentiality: "private", sink: "egress" },
    calendar_create: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    calendar_update: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    calendar_delete: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  },
  toolGroups: [
    {
      id: "calendar",
      summary:
        "List calendars, search/query Apple Calendar events, find free slots, and create/edit/delete events",
      tools: [
        "calendar_list",
        "calendar_events",
        "calendar_search",
        "calendar_free_slots",
        "calendar_create",
        "calendar_update",
        "calendar_delete",
      ],
    },
  ],
  formatApproval: formatCalendarApproval,
  allowMutationWithoutApproval(toolName, args, config) {
    const allowed = new Set(
      config.allow_calendars.map((s) => s.trim().toLowerCase()).filter(Boolean),
    );
    if (allowed.size === 0) return false;
    if (toolName === "calendar_create") {
      const topCal = typeof args.calendar === "string" ? args.calendar.trim().toLowerCase() : "";
      if (Array.isArray(args.events)) {
        return (
          args.events.length > 0 &&
          args.events.every((item) => {
            if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
            const itemCal = (item as Record<string, unknown>).calendar;
            const resolved =
              typeof itemCal === "string" && itemCal.trim().length > 0
                ? itemCal.trim().toLowerCase()
                : topCal;
            return Boolean(resolved) && allowed.has(resolved);
          })
        );
      }
      return Boolean(topCal) && allowed.has(topCal);
    }
    if (toolName === "calendar_update") {
      const curCal = typeof args.calendar === "string" ? args.calendar.trim().toLowerCase() : "";
      const targetCal =
        typeof args.target_calendar === "string" ? args.target_calendar.trim().toLowerCase() : "";
      return Boolean(curCal) && allowed.has(curCal) && (!targetCal || allowed.has(targetCal));
    }
    return false;
  },
  statusSummary(config) {
    return {
      allowCalendars: config.allow_calendars,
    };
  },
};
