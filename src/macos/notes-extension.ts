import { existsSync } from "node:fs";
import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import { resolveLocalPath } from "../config-primitives.ts";
import type { AgentExtension, ApprovalFormatting, DoctorCheck } from "../extensions/types.ts";
import { trimApprovalText } from "../integrations/helpers.ts";
import { type MacosConfig, MacosConfigSchema } from "./extension.ts";
import { createMacosTools } from "./tools.ts";

export const NotesConfigSchema = z.object({
  vault_dir: z.string().default(""),
  allow_folders: z.array(z.string().min(1)).default([]),
});

export type NotesConfig = z.infer<typeof NotesConfigSchema>;

/**
 * Resolves the configured read-only Markdown notes vault directory from
 * `extensions.notes.vault_dir`.
 */
export function resolveNotesVaultDir(
  rootDir: string,
  extensions: Record<string, unknown>,
): string | null {
  const notesCfg = (extensions.notes as NotesConfig | undefined) ?? NotesConfigSchema.parse({});
  return resolveLocalPath(rootDir, notesCfg.vault_dir);
}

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
  defaultApproveTools: ["notes_append"],
  extension(ctx) {
    if (!ctx.fullConfig) {
      return defineExtension({ name: "notes", tools: [] });
    }
    const macosConfig =
      (ctx.fullConfig.extensions.macos as MacosConfig | undefined) ?? MacosConfigSchema.parse({});
    const notesVaultDir =
      ctx.notesVaultDir !== undefined
        ? ctx.notesVaultDir
        : resolveLocalPath(ctx.rootDir ?? process.cwd(), ctx.config.vault_dir);
    return defineExtension({
      name: "notes",
      tools: createMacosTools({
        config: macosConfig,
        platform: ctx.platform,
        notesVaultDir,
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
  allowMutationWithoutApproval(toolName, args, config) {
    if (toolName !== "notes_append") return false;
    const folder = typeof args.folder === "string" ? args.folder.trim().toLowerCase() : "";
    if (!folder) return false;
    return config.allow_folders.some((entry) => entry.trim().toLowerCase() === folder);
  },
  statusSummary(config, ctx) {
    const vaultDir = resolveLocalPath(ctx?.rootDir ?? process.cwd(), config.vault_dir);
    return {
      vaultConfigured: Boolean(vaultDir),
      allowFolders: config.allow_folders,
    };
  },
  doctorChecks({ config, fullConfig, rootDir }): DoctorCheck[] {
    if (!fullConfig) return [];
    const configuredVaultDir = config.vault_dir.trim();
    const vaultDir = resolveNotesVaultDir(rootDir, fullConfig.extensions);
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
