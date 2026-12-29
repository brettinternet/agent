import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension, ApprovalFormatting } from "../extensions/types.ts";
import { trimApprovalText } from "../integrations/helpers.ts";
import { parseInboxDigestSchedule, validateScheduleSpec } from "./cron.ts";
import {
  type CreateScheduleInput,
  createSchedule,
  createScheduleTask,
  createScheduleTools,
  deleteSchedule,
  listSchedules,
  pauseSchedule,
  resumeSchedule,
  runScheduleNow,
  type ScheduleRecord,
  type ScheduleRunHandler,
  type UpdateScheduleInput,
  updateSchedule,
} from "./schedules.ts";
import {
  createScheduleWorkerStateTools,
  SCHEDULE_WORKER_STATE_TOOLS,
  ScheduleStateStore,
  ScheduleWorkerScopeDoc,
} from "./state.ts";

export {
  type CreateScheduleInput,
  createSchedule,
  createScheduleTask,
  createScheduleWorkerStateTools,
  deleteSchedule,
  listSchedules,
  pauseSchedule,
  resumeSchedule,
  runScheduleNow,
  SCHEDULE_WORKER_STATE_TOOLS,
  type ScheduleRecord,
  type ScheduleRunHandler,
  ScheduleStateStore,
  ScheduleWorkerScopeDoc,
  type UpdateScheduleInput,
  updateSchedule,
};

export const SchedulesConfigSchema = z.object({});
export type SchedulesConfig = z.infer<typeof SchedulesConfigSchema>;

function formatSchedulesApproval(
  toolName: string,
  args: Record<string, unknown>,
): ApprovalFormatting | null {
  switch (toolName) {
    case "schedule_create": {
      const label = String(args.label ?? "?");
      const cadence =
        typeof args.cron === "string" && args.cron.trim()
          ? `cron "${args.cron.trim()}"${typeof args.timezone === "string" && args.timezone.trim() ? ` (${args.timezone.trim()})` : ""}`
          : typeof args.every_minutes === "number"
            ? `every ${args.every_minutes}m`
            : "?";
      const modelSuffix = args.model === "deep" ? " [deep]" : "";
      const runSuffix =
        typeof args.run === "string" && args.run.trim() ? ` · run \`${args.run.trim()}\`` : "";
      const goalPreview = args.goal ? ` — "${String(args.goal).slice(0, 140)}"` : "";
      return {
        summary: `Create recurring schedule "${label}" (${cadence})${modelSuffix}${runSuffix}${goalPreview}`,
        title: `Create schedule "${trimApprovalText(label, 64)}"`,
        hostBadge: "local",
        previewArgs: {
          label: args.label,
          cron: args.cron,
          timezone: args.timezone,
          every_minutes: args.every_minutes,
          model: args.model,
          run: args.run,
          goal: args.goal,
        },
      };
    }
    case "schedule_update": {
      const id = String(args.id ?? "?");
      const label = typeof args.label === "string" && args.label.trim() ? args.label.trim() : null;
      const fields: string[] = [];
      if (args.label !== undefined) fields.push(`label="${String(args.label)}"`);
      if (typeof args.cron === "string") fields.push(`cron="${args.cron}"`);
      if (typeof args.timezone === "string") fields.push(`tz=${args.timezone}`);
      if (typeof args.every_minutes === "number") fields.push(`every ${args.every_minutes}m`);
      if (args.model !== undefined) fields.push(`model=${String(args.model)}`);
      if (typeof args.run === "string") fields.push(`run=${args.run}`);
      if (args.goal !== undefined) fields.push(`goal="${String(args.goal).slice(0, 100)}"`);
      return {
        summary: `Update recurring schedule ${label ? `"${label}" (${id})` : id}${fields.length > 0 ? ` (${fields.join(", ")})` : ""}`,
        title: label
          ? `Update schedule "${trimApprovalText(label, 64)}"`
          : `Update schedule ${trimApprovalText(id, 48)}`,
        hostBadge: "local",
        previewArgs: {
          id: args.id,
          label: args.label,
          cron: args.cron,
          timezone: args.timezone,
          every_minutes: args.every_minutes,
          model: args.model,
          run: args.run,
          goal: args.goal,
        },
      };
    }
    default:
      return null;
  }
}

export const schedulesExtension: AgentExtension<SchedulesConfig> = {
  id: "schedules",
  kind: "builtin",
  optionalConfig: true,
  configSchema: SchedulesConfigSchema,
  validateCoreConfig(_config, fullConfig, addIssue) {
    const digest = fullConfig.inbox.digest;
    if (!digest.enabled) return;
    try {
      const spec = parseInboxDigestSchedule(digest.schedule, digest.timezone);
      validateScheduleSpec(spec);
    } catch (err) {
      addIssue(
        ["inbox", "digest", "schedule"],
        err instanceof Error ? err.message : "invalid digest schedule",
      );
    }
  },
  defaultApproveTools: ["schedule_create", "schedule_update"],
  workerOnlyTools: [...SCHEDULE_WORKER_STATE_TOOLS],
  extension(ctx) {
    if (!ctx.schedules) {
      return defineExtension({ name: "schedules", tools: [] });
    }
    const scheduleTools = createScheduleTools(ctx.schedules.task, {
      getRoot: ctx.schedules.getRoot,
      catalog: ctx.schedules.getCatalog,
      now: ctx.now,
      minIntervalMinutes: ctx.schedules.minIntervalMinutes,
      abortTask: ctx.schedules.abortTask,
      stateStore: ctx.schedules.stateStore,
      getConversationLabels: ctx.schedules.getConversationLabels,
    });
    const workerStateTools = ctx.schedules.stateStore
      ? createScheduleWorkerStateTools(ctx.schedules.stateStore, {
          now: ctx.now,
          getConversationLabels: ctx.schedules.getConversationLabels,
        })
      : [];
    return defineExtension({
      name: "schedules",
      tools: [...scheduleTools, ...workerStateTools],
      tasks: [ctx.schedules.task],
    });
  },
  labels: {
    schedule_list: { integrity: "trusted", confidentiality: "private" },
    schedule_create: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    schedule_update: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    schedule_pause: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    schedule_resume: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    schedule_delete: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    schedule_run_now: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    schedule_state: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    schedule_seen_check: { integrity: "trusted", confidentiality: "private" },
    schedule_seen_mark: { integrity: "trusted", confidentiality: "private" },
    schedule_state_get: { integrity: "untrusted", confidentiality: "private" },
    schedule_state_set: { integrity: "trusted", confidentiality: "private" },
  },
  toolGroups: [
    {
      id: "schedules",
      summary:
        "List, update, pause, resume, delete, trigger, or manage state for recurring durable schedules",
      tools: [
        "schedule_list",
        "schedule_update",
        "schedule_pause",
        "schedule_resume",
        "schedule_delete",
        "schedule_run_now",
        "schedule_state",
      ],
    },
  ],
  formatApproval: formatSchedulesApproval,
};
