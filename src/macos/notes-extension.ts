import { existsSync } from "node:fs";
import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import { resolveNotesVaultDir } from "../config.ts";
import type { AgentExtension, ApprovalFormatting, DoctorCheck } from "../extensions/types.ts";
import { trimApprovalText } from "../integrations/helpers.ts";
import { createMacosTools } from "./tools.ts";

export const NotesConfigSchema = z.object({
  vault_dir: z.string().default(""),
});

export type NotesConfig = z.infer<typeof NotesConfigSchema>;

function formatNotesApproval(
  toolName: string,
  args: Record<string, unknown>,
): ApprovalFormatting | null {
  if (toolName !== "notes_append") return null;
  return {
    summary: `Append to Apple Note "${String(args.title ?? "?")}" in folder "${String(args.folder ?? "Notes")}"`,
    title: `Append to Apple Note "${trimApprovalText(String(args.title ?? "?"), 64)}"`,
    hostBadge: "local",
    previewArgs: {
      folder: args.folder ?? "Notes",
      title: args.title,
      text: args.text ?? args.body,
    },
  };
}

export const notesExtension: AgentExtension<NotesConfig> = {
  id: "notes",
  kind: "builtin",
  configKey: "notes",
  configSchema: NotesConfigSchema,
  extension(ctx) {
    if (!ctx.fullConfig) {
      return defineExtension({ name: "notes", tools: [] });
    }
    return defineExtension({
      name: "notes",
      tools: createMacosTools({
        config: ctx.fullConfig.macos,
        platform: ctx.platform,
        allowReminderLists: ctx.fullConfig.policy.allow_reminder_lists,
        allowCalendars: ctx.fullConfig.policy.allow_calendars,
        notesVaultDir: ctx.notesVaultDir,
        chatDbPath: ctx.chatDbPath,
        runner: ctx.runner,
        domains: ["notes"],
      }),
    });
  },
  labels: {
    notes_search: { integrity: "trusted", confidentiality: "private" },
    notes_read_vault: { integrity: "trusted", confidentiality: "private" },
    notes_append: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  },
  toolGroups: [
    {
      id: "notes",
      summary: "Search Apple Notes, read local Markdown vault notes, append to Apple Notes",
      tools: ["notes_search", "notes_read_vault", "notes_append"],
    },
  ],
  formatApproval: formatNotesApproval,
  doctorChecks({ config, fullConfig, rootDir }): DoctorCheck[] {
    if (!fullConfig) return [];
    const configuredVaultDir = config.vault_dir.trim() || fullConfig.macos.notes_vault_dir.trim();
    const vaultDir = resolveNotesVaultDir(rootDir, fullConfig);
    if (!vaultDir) return [];
    return [
      {
        name: "notes:vault",
        status: existsSync(vaultDir) ? "pass" : "warn",
        detail: existsSync(vaultDir) ? `${configuredVaultDir} exists` : `${vaultDir} not found`,
      },
    ];
  },
};
