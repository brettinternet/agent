import { join } from "node:path";
import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import { createTellTools } from "../channels/tell.ts";
import type { AgentExtension, ApprovalFormatting, DoctorCheck } from "../extensions/types.ts";
import { createLogTools } from "../logs.ts";
import { createSystemTools } from "./tools.ts";

const LAUNCHD_LABEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

export const SystemConfigSchema = z.object({
  enabled: z.boolean().default(true),
  outdated_packages: z.boolean().default(false),
  allow_actions: z.boolean().default(false),
  allowed_launchd_labels: z
    .array(z.string().regex(LAUNCHD_LABEL_RE, "invalid launchd label"))
    .max(32)
    .default(["com.local.agent"]),
  disk_paths: z
    .array(
      z
        .string()
        .min(1)
        .max(256)
        .regex(/^\/[^\0]*$/, "disk path must be an absolute path")
        .refine((p) => !p.includes(".."), "disk path must not contain '..'"),
    )
    .max(16)
    .default(["/"]),
});

export type SystemConfig = z.infer<typeof SystemConfigSchema>;

function formatSystemApproval(
  toolName: string,
  args: Record<string, unknown>,
): ApprovalFormatting | null {
  if (toolName !== "system_action") return null;
  const action = String(args.action ?? "?");
  let summary: string;
  switch (action) {
    case "keep_awake":
      summary = `Keep host awake for ${String(args.duration_minutes ?? 60)} min (caffeinate)`;
      break;
    case "cancel_keep_awake":
      summary = "Cancel active agent keep-awake (caffeinate)";
      break;
    case "sleep_display":
      summary = "Put host display to sleep now";
      break;
    case "service_restart":
      summary = `Restart launchd service "${String(args.label ?? "?")}"`;
      break;
    case "audio_set": {
      const parts: string[] = [];
      if (typeof args.volume === "number") parts.push(`volume=${args.volume}%`);
      if (typeof args.muted === "boolean") parts.push(args.muted ? "muted" : "unmuted");
      summary = `Set host audio (${parts.join(", ") || "no change"})`;
      break;
    }
    default:
      summary = `Run system_action(${action})`;
      break;
  }
  return {
    summary,
    title: summary,
    hostBadge: "local",
    previewArgs: {
      action: args.action,
      duration_minutes: args.duration_minutes,
      label: args.label,
      volume: args.volume,
      muted: args.muted,
    },
  };
}

export const systemExtension: AgentExtension<SystemConfig> = {
  id: "system",
  kind: "builtin",
  configKey: "system",
  configSchema: SystemConfigSchema,
  defaultApproveTools: ["system_action"],
  extension(ctx) {
    const tools = [];
    if (ctx.rootDir) {
      const systemTools = createSystemTools({
        config: ctx.config,
        rootDir: ctx.rootDir,
        runner: ctx.runner,
        platform: ctx.platform,
        now: ctx.now,
        getServiceMeta: ctx.system?.getServiceMeta,
        getServiceConfig: ctx.system?.getServiceConfig,
        getInboxRecent: ctx.system?.getInboxRecent,
      });
      ctx.onDispose?.(() => systemTools.controller.dispose());
      tools.push(...systemTools.tools);
      tools.push(...createLogTools(join(ctx.rootDir, ".local", "logs")));
    }
    if (ctx.tell) {
      tools.push(...createTellTools(ctx.tell));
    }
    return defineExtension({
      name: "system",
      tools,
    });
  },
  labels: {
    system_info: { integrity: "trusted", confidentiality: "private" },
    system_action: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    tell_notify: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    tell_cancel_alert: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    agent_logs: { integrity: "trusted", confidentiality: "private" },
  },
  toolGroups: [
    {
      id: "system",
      summary:
        "Host health/diagnostics (system_info), gated host controls (system_action), clock, Tell notifications, agent logs",
      tools: ["system_info", "system_action", "tell_notify", "tell_cancel_alert", "agent_logs"],
    },
  ],
  formatApproval: formatSystemApproval,
  statusSummary(config) {
    return {
      enabled: config.enabled,
      allowActions: config.allow_actions,
      outdatedPackages: config.outdated_packages,
      allowedLaunchdLabels: config.allowed_launchd_labels,
    };
  },
  doctorChecks({ fullConfig }): DoctorCheck[] {
    if (!fullConfig?.channels.tell.enabled) return [];
    const tellBin = Bun.which("tell");
    return [
      {
        name: "tell",
        status: tellBin ? "pass" : "warn",
        detail: tellBin
          ? "tell CLI found on PATH"
          : "channels.tell.enabled=true but `tell` not on PATH",
      },
    ];
  },
};
