import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension, ApprovalFormatting } from "./extensions/types.ts";
import { trimApprovalText } from "./integrations/helpers.ts";
import { type MacosConfig, MacosConfigSchema } from "./macos/extension.ts";
import { createMacosTools } from "./macos/tools.ts";
import { createReminderTools } from "./reminders.ts";

export const RemindersConfigSchema = z.object({});
export type RemindersConfig = z.infer<typeof RemindersConfigSchema>;

function formatRemindersApproval(
  toolName: string,
  args: Record<string, unknown>,
): ApprovalFormatting | null {
  switch (toolName) {
    case "reminders_add":
      return {
        summary: `Add reminder in "${String(args.list ?? "default")}": ${String(args.title ?? "?")}`,
        title: `Add reminder "${trimApprovalText(String(args.title ?? "?"), 64)}"`,
        hostBadge: "local",
        previewArgs: {
          list: args.list ?? "default",
          title: args.title,
          due_iso: args.due_iso,
          notes: args.notes,
        },
      };
    case "reminders_complete":
      return {
        summary: `Complete reminder ${String(args.id ?? "?")} in "${String(args.list ?? "default")}"`,
        title: `Complete reminder ${trimApprovalText(String(args.id ?? "?"), 48)}`,
        hostBadge: "local",
        previewArgs: {
          id: args.id,
          list: args.list ?? "default",
        },
      };
    default:
      return null;
  }
}

export const remindersExtension: AgentExtension<RemindersConfig> = {
  id: "reminders",
  kind: "builtin",
  optionalConfig: true,
  configSchema: RemindersConfigSchema,
  defaultApproveTools: ["reminders_add", "reminders_complete"],
  extension(ctx) {
    const tools = [];
    const tasks = [];
    if (ctx.reminders) {
      tools.push(
        ...createReminderTools(ctx.reminders.task, {
          abortTask: ctx.reminders.abortTask,
        }),
      );
      tasks.push(ctx.reminders.task);
    }
    if (ctx.fullConfig) {
      const macosConfig =
        (ctx.fullConfig.extensions.macos as MacosConfig | undefined) ?? MacosConfigSchema.parse({});
      tools.push(
        ...createMacosTools({
          config: macosConfig,
          platform: ctx.platform,
          allowReminderLists: ctx.fullConfig.policy.allow_reminder_lists,
          allowCalendars: ctx.fullConfig.policy.allow_calendars,
          notesVaultDir: ctx.notesVaultDir,
          chatDbPath: ctx.chatDbPath,
          runner: ctx.runner,
          domains: ["reminders"],
        }),
      );
    }
    return defineExtension({
      name: "reminders",
      tools,
      ...(tasks.length > 0 ? { tasks } : {}),
    });
  },
  labels: {
    reminder_schedule: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    reminder_list: { integrity: "trusted", confidentiality: "private" },
    reminder_cancel: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    reminders_list: { integrity: "trusted", confidentiality: "private" },
    reminders_add: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    reminders_complete: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  },
  toolGroups: [
    {
      id: "reminders",
      summary: "List/cancel durable agent follow-ups and complete Apple Reminders",
      tools: ["reminder_list", "reminder_cancel", "reminders_complete"],
    },
  ],
  formatApproval: formatRemindersApproval,
};
