import { accessSync, constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type {
  AgentExtension,
  ApprovalFormatting,
  DoctorCheck,
  EnrichApprovalOptions,
} from "../extensions/types.ts";
import { trimApprovalText } from "../integrations/helpers.ts";
import { type MacosConfig, MacosConfigSchema } from "./extension.ts";
import { createMacosTools, lookupImessageContactName } from "./tools.ts";

export const CommsConfigSchema = z.object({});
export type CommsConfig = z.infer<typeof CommsConfigSchema>;

function formatCommsApproval(
  toolName: string,
  args: Record<string, unknown>,
  contactName?: string | null,
): ApprovalFormatting | null {
  if (toolName !== "imessage_send") return null;
  const rawTo = String(args.to ?? "?");
  const toDisplay = contactName ? `${contactName} (${rawTo})` : rawTo;
  return {
    summary: `Send iMessage to ${toDisplay} : "${String(args.text ?? "").slice(0, 160)}"`,
    title: `Send iMessage to ${trimApprovalText(toDisplay, 64)}`,
    hostBadge: "local",
    previewArgs: { to: toDisplay, text: args.text },
  };
}

async function enrichCommsApproval(
  toolName: string,
  args: Record<string, unknown>,
  options?: EnrichApprovalOptions,
): Promise<ApprovalFormatting | null> {
  if (toolName !== "imessage_send") return null;
  if ((options?.platform ?? process.platform) !== "darwin" || !options?.runner) return null;
  if (typeof args.to !== "string" || !args.to.trim()) return null;
  const contactName = await lookupImessageContactName(options.runner, args.to);
  if (!contactName) return null;
  return formatCommsApproval(toolName, args, contactName);
}

export const commsExtension: AgentExtension<CommsConfig> = {
  id: "comms",
  kind: "builtin",
  optionalConfig: true,
  configSchema: CommsConfigSchema,
  defaultApproveTools: ["imessage_send"],
  extension(ctx) {
    if (!ctx.fullConfig) {
      return defineExtension({ name: "comms", tools: [] });
    }
    const macosConfig =
      (ctx.fullConfig.extensions.macos as MacosConfig | undefined) ?? MacosConfigSchema.parse({});
    return defineExtension({
      name: "comms",
      tools: createMacosTools({
        config: macosConfig,
        platform: ctx.platform,
        notesVaultDir: ctx.notesVaultDir,
        chatDbPath: ctx.chatDbPath,
        runner: ctx.runner,
        domains: ["comms"],
      }),
    });
  },
  labels: {
    contacts_search: { integrity: "trusted", confidentiality: "private" },
    mail_list: { integrity: "untrusted", confidentiality: "private" },
    mail_read: { integrity: "untrusted", confidentiality: "private" },
    imessage_recent: { integrity: "untrusted", confidentiality: "private" },
    imessage_send: {
      integrity: "trusted",
      confidentiality: "private",
      sink: ["egress", "mutation"],
    },
  },
  toolGroups: [
    {
      id: "comms",
      summary: "Search Contacts, read Apple Mail, read or send iMessages",
      tools: ["contacts_search", "mail_list", "mail_read", "imessage_recent", "imessage_send"],
    },
  ],
  formatApproval: (toolName, args) => formatCommsApproval(toolName, args),
  enrichApproval: enrichCommsApproval,
  doctorChecks({ fullConfig, platform }): DoctorCheck[] {
    const macosConfig =
      (fullConfig?.extensions.macos as MacosConfig | undefined) ?? MacosConfigSchema.parse({});
    if ((platform ?? process.platform) !== "darwin" || !macosConfig.imessage_read) {
      return [];
    }
    const chatDb = join(homedir(), "Library", "Messages", "chat.db");
    let readable = false;
    try {
      accessSync(chatDb, constants.R_OK);
      readable = true;
    } catch {
      readable = false;
    }
    return [
      {
        name: "macos:imessage",
        status: readable ? "pass" : "warn",
        detail: readable
          ? "chat.db readable"
          : "imessage_read=true but ~/Library/Messages/chat.db is not readable (needs Full Disk Access)",
      },
    ];
  },
};
