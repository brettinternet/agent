import { existsSync } from "node:fs";
import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import { resolveLocalPath } from "../config-primitives.ts";
import type {
  AgentExtension,
  ApprovalFormatting,
  DoctorCheck,
  MutationValidation,
} from "../extensions/types.ts";
import { trimApprovalText } from "../integrations/helpers.ts";
import { type MacosConfig, MacosConfigSchema } from "./extension.ts";
import type { CommandRunner } from "./runner.ts";
import {
  createAppleNote,
  createMacosTools,
  isNotesFolderListed,
  resolveNotesWrite,
} from "./tools.ts";

const NotesFolderListSchema = z.array(z.string().trim().min(1)).default([]);

export const NotesConfigSchema = z
  .object({
    vault_dir: z.string().default(""),
    /** Apple Notes folders the agent may search and read. Empty = no Apple Notes read access. */
    read_folders: NotesFolderListSchema,
    /** Apple Notes folders the agent may create/append/replace in. Empty = no Apple Notes write access. */
    write_folders: NotesFolderListSchema,
    /** Folder used when `notes_write` omits `folder`. Must be listed in `write_folders`. */
    default_folder: z.string().trim().default(""),
  })
  .superRefine((val, ctx) => {
    if (val.default_folder && !isNotesFolderListed(val.default_folder, val.write_folders)) {
      ctx.addIssue({
        code: "custom",
        path: ["default_folder"],
        message: `notes.default_folder "${val.default_folder}" must be listed in notes.write_folders`,
      });
    }
  });

export type NotesConfig = z.infer<typeof NotesConfigSchema>;

const DEFAULT_NOTES_CONFIG: NotesConfig = NotesConfigSchema.parse({});

/**
 * Resolves the configured read-only Markdown notes vault directory from
 * `extensions.notes.vault_dir`.
 */
export function resolveNotesVaultDir(
  rootDir: string,
  extensions: Record<string, unknown>,
): string | null {
  const notesCfg = (extensions.notes as NotesConfig | undefined) ?? DEFAULT_NOTES_CONFIG;
  return resolveLocalPath(rootDir, notesCfg.vault_dir);
}

const NOTE_TITLE_MAX_CHARS = 200;

/**
 * `/note <text>`: creates a new Apple Note in `extensions.notes.default_folder` without a model
 * turn. Returns the one-line reply; never echoes the body. Note text is private: do not log it.
 */
export async function captureAppleNote(
  input: {
    extensions: Record<string, unknown>;
    platform: NodeJS.Platform;
    runner: CommandRunner;
  },
  text: string,
): Promise<string> {
  const trimmed = text.trim();
  if (!trimmed) return "Usage: /note <text>";
  if (input.platform !== "darwin") return "/note requires macOS (Apple Notes).";
  const macos = (input.extensions.macos as MacosConfig | undefined) ?? MacosConfigSchema.parse({});
  if (!macos.notes) return "Apple Notes is disabled: set extensions.macos.notes to true.";
  const notes = (input.extensions.notes as NotesConfig | undefined) ?? DEFAULT_NOTES_CONFIG;
  if (!notes.default_folder) return "No default Notes folder: set extensions.notes.default_folder.";
  const [firstLine = "", ...rest] = trimmed.split(/\r?\n/);
  const line = firstLine.trim();
  const title = line.slice(0, NOTE_TITLE_MAX_CHARS);
  // Keep a truncated first line whole in the body so nothing typed is lost.
  const body = [...(line.length > title.length ? [line] : []), ...rest].join("\n").trim();
  const target = resolveNotesWrite(
    { mode: "create", title },
    notes.write_folders,
    notes.default_folder,
  );
  if (!target.ok) return target.reason;
  try {
    const created = await createAppleNote(input.runner, {
      folder: target.folder,
      title,
      text: body,
    });
    return `Noted in ${created.folder}: "${created.title}"`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function formatNotesApproval(
  toolName: string,
  args: Record<string, unknown>,
): ApprovalFormatting | null {
  if (toolName !== "notes_write") return null;
  const mode = typeof args.mode === "string" ? args.mode : "write";
  const folder = typeof args.folder === "string" && args.folder.trim() ? args.folder : "(default)";
  const target =
    typeof args.title === "string" && args.title.trim()
      ? `"${args.title}"`
      : `id ${String(args.id ?? "?")}`;
  const verb = mode.charAt(0).toUpperCase() + mode.slice(1);
  return {
    summary: `${verb} Apple Note ${target} in folder "${folder}"`,
    title: `${verb} Apple Note ${trimApprovalText(target, 64)}`,
    hostBadge: "local",
    previewArgs: {
      mode,
      folder,
      ...(args.title !== undefined ? { title: args.title } : {}),
      ...(args.id !== undefined ? { id: args.id } : {}),
      text: args.text,
    },
  };
}

export const notesExtension: AgentExtension<NotesConfig> = {
  id: "notes",
  kind: "builtin",
  configKey: "notes",
  configSchema: NotesConfigSchema,
  defaultApproveTools: ["notes_write"],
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
        notesReadFolders: ctx.config.read_folders,
        notesWriteFolders: ctx.config.write_folders,
        notesDefaultFolder: ctx.config.default_folder,
        chatDbPath: ctx.chatDbPath,
        runner: ctx.runner,
        domains: ["notes"],
      }),
    });
  },
  labels: {
    notes_search: { integrity: "trusted", confidentiality: "private" },
    notes_read: { integrity: "trusted", confidentiality: "private" },
    notes_read_vault: { integrity: "trusted", confidentiality: "private" },
    notes_write: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  },
  toolGroups: [
    {
      id: "notes",
      summary:
        "Search and read Apple Notes in configured folders, read local Markdown vault notes, create/append/replace Apple Notes",
      tools: ["notes_search", "notes_read", "notes_read_vault", "notes_write"],
    },
  ],
  formatApproval: formatNotesApproval,
  validateMutation(toolName, args, ctx): MutationValidation {
    if (toolName !== "notes_write") return { ok: true };
    const config = ctx.config ?? DEFAULT_NOTES_CONFIG;
    const resolved = resolveNotesWrite(args, config.write_folders, config.default_folder);
    return resolved.ok ? { ok: true } : resolved;
  },
  allowMutationWithoutApproval(toolName, args, config) {
    if (toolName !== "notes_write") return false;
    if (args.mode !== "create" && args.mode !== "append") return false;
    return resolveNotesWrite(args, config.write_folders, config.default_folder).ok;
  },
  statusSummary(config, ctx) {
    const vaultDir = resolveLocalPath(ctx?.rootDir ?? process.cwd(), config.vault_dir);
    return {
      vaultConfigured: Boolean(vaultDir),
      readFolders: config.read_folders,
      writeFolders: config.write_folders,
      defaultFolder: config.default_folder,
    };
  },
  doctorChecks({ config, fullConfig, rootDir }): DoctorCheck[] {
    if (!fullConfig) return [];
    const checks: DoctorCheck[] = [];
    const macosConfig = fullConfig.extensions.macos as MacosConfig | undefined;
    if (
      macosConfig?.notes &&
      config.read_folders.length === 0 &&
      config.write_folders.length === 0
    ) {
      checks.push({
        name: "notes:folders",
        status: "warn",
        detail:
          "macos.notes is enabled but notes.read_folders and notes.write_folders are empty; Apple Notes tools are not registered",
      });
    }
    const configuredVaultDir = config.vault_dir.trim();
    const vaultDir = resolveNotesVaultDir(rootDir, fullConfig.extensions);
    if (vaultDir) {
      checks.push({
        name: "notes:vault",
        status: existsSync(vaultDir) ? "pass" : "warn",
        detail: existsSync(vaultDir) ? `${configuredVaultDir} exists` : `${vaultDir} not found`,
      });
    }
    return checks;
  },
};
