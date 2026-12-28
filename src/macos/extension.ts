import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import { resolveLocalPath } from "../config-primitives.ts";
import type { AgentExtension, DoctorCheck } from "../extensions/types.ts";
import { createMacosTools } from "./tools.ts";

export const BRIDGE_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export const MacosBridgeProfileSchema = z
  .object({
    allow_tools: z.array(z.string().min(1)).optional(),
    calendars: z.array(z.string().min(1)).default([]),
    write_calendars: z.array(z.string().min(1)).default([]),
    reminder_lists: z.array(z.string().min(1)).default([]),
    notes_read_folders: z.array(z.string().min(1)).default([]),
    notes_write_folders: z.array(z.string().min(1)).default([]),
    notes_default_folder: z.string().default(""),
  })
  .strict()
  .superRefine((profile, ctx) => {
    const readCals = new Set(profile.calendars.map((c) => c.trim().toLowerCase()));
    for (const cal of profile.write_calendars) {
      if (!readCals.has(cal.trim().toLowerCase())) {
        ctx.addIssue({
          code: "custom",
          path: ["write_calendars"],
          message: `write_calendars entry "${cal}" must also be listed in calendars`,
        });
      }
    }
    const defFolder = profile.notes_default_folder.trim();
    if (defFolder) {
      const writeFolders = new Set(profile.notes_write_folders.map((f) => f.trim().toLowerCase()));
      if (!writeFolders.has(defFolder.toLowerCase())) {
        ctx.addIssue({
          code: "custom",
          path: ["notes_default_folder"],
          message: `notes_default_folder "${defFolder}" must also be listed in notes_write_folders`,
        });
      }
    }
  });

export type MacosBridgeProfileConfig = z.infer<typeof MacosBridgeProfileSchema>;

export const MacosConfigSchema = z.object({
  app_name: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9 ._-]{0,63}$/, "invalid macOS app name")
    .refine((name) => !name.includes(".."), "app_name must not contain '..'")
    .default("Personal Agent"),
  calendar: z.boolean().default(true),
  reminders: z.boolean().default(true),
  contacts: z.boolean().default(true),
  notes: z.boolean().default(true),
  mail: z.boolean().default(false),
  imessage_read: z.boolean().default(false),
  imessage_send: z.boolean().default(false),
  bridge_profiles: z
    .record(
      z.string().regex(BRIDGE_PROFILE_NAME_RE, "invalid bridge profile name"),
      MacosBridgeProfileSchema,
    )
    .optional(),
});

export type MacosConfig = z.infer<typeof MacosConfigSchema>;

export const macosExtension: AgentExtension<MacosConfig> = {
  id: "macos",
  kind: "builtin",
  configKey: "macos",
  configSchema: MacosConfigSchema,
  applyPlatformOverrides(config, platform) {
    // Gracefully disable Apple-native macOS integrations on non-Darwin hosts.
    // `extensions.notes.vault_dir` remains usable cross-platform.
    if (platform !== "darwin") {
      config.calendar = false;
      config.reminders = false;
      config.contacts = false;
      config.notes = false;
      config.mail = false;
      config.imessage_read = false;
      config.imessage_send = false;
    }
  },
  extension(ctx) {
    return defineExtension({
      name: "macos",
      tools: createMacosTools({
        config: ctx.config,
        platform: ctx.platform,
        runner: ctx.runner,
        domains: ["host_time"],
      }),
    });
  },
  labels: {
    host_time: { integrity: "trusted", confidentiality: "public" },
  },
  toolGroups: [
    {
      id: "system",
      summary:
        "Host health/diagnostics (system_info), gated host controls (system_action), clock, Tell notifications, agent logs",
      tools: ["host_time"],
    },
  ],
  statusSummary(config, ctx) {
    const isDarwin = (ctx?.platform ?? process.platform) === "darwin";
    const notesCfg = ctx?.fullConfig?.extensions.notes as { vault_dir?: string } | undefined;
    const vaultDir = resolveLocalPath(ctx?.rootDir ?? process.cwd(), notesCfg?.vault_dir ?? "");
    return {
      calendar: isDarwin && config.calendar,
      reminders: isDarwin && config.reminders,
      contacts: isDarwin && config.contacts,
      notes: isDarwin && config.notes,
      mail: isDarwin && config.mail,
      imessageRead: isDarwin && config.imessage_read,
      imessageSend: isDarwin && config.imessage_send,
      notesVault: Boolean(vaultDir),
    };
  },
  doctorChecks({ platform }): DoctorCheck[] {
    const resolvedPlatform = platform ?? process.platform;
    if (resolvedPlatform === "darwin") return [];
    return [
      {
        name: "macos",
        status: "info",
        detail: `disabled on non-macOS (${resolvedPlatform})`,
      },
    ];
  },
};
