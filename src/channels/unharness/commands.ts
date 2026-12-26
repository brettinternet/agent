import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import type { CommandArgChoice, CommandArgOption, CommandInfo } from "@unharness/protocol";
import { formatScheduleSpec, type ScheduleSpec } from "../../schedules/cron.ts";

export const MODEL_OPTION_ID = "model";
export const THINKING_OPTION_ID = "thinking";

export const THINKING_LEVEL_LABELS: Record<ModelThinkingLevel, string> = {
  off: "Off",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

export const UNHARNESS_COMMANDS: readonly CommandInfo[] = [
  {
    name: "status",
    description: "Show model, deep worker, context, Watch hosts, Herdr, and approvals",
  },
  {
    name: "deep",
    description: "Run a task directly on the deep-reasoning background worker",
    args_hint: "<request>",
  },
  {
    name: "run",
    description: "Run a skill script, report on a run, or adopt or close a run",
    args_hint:
      "[<skill>/<script> [json-input] | <run-id> | adopt <host/terminal> [duration] | close <id>]",
  },
  {
    name: "think",
    description: "Show or change root thinking effort",
    args_hint: "[off|minimal|low|medium|high|xhigh|max]",
    args: (Object.keys(THINKING_LEVEL_LABELS) as ModelThinkingLevel[]).map((level) => ({
      value: level,
      label: THINKING_LEVEL_LABELS[level],
    })),
  },
  {
    name: "note",
    description: "Save an Apple Note to the default folder",
    args_hint: "<text>",
  },
  {
    name: "new",
    description: "Start a fresh conversation thread",
    args_hint: "[handoff note]",
  },
  {
    name: "handoff",
    description: "Create a portable handoff artifact from this thread",
    args_hint: "[focus or instructions]",
  },
  {
    name: "compact",
    description: "Summarize older turns to shrink active context",
    args_hint: "[instructions]",
  },
  {
    name: "usage",
    description: "Show spend, budgets, and usage by caller, model, session, and tool",
    args_hint: "[today|7d|30d]",
    args: [
      { value: "today", label: "Today" },
      { value: "7d", label: "7 days" },
      { value: "30d", label: "30 days" },
    ],
  },
  {
    name: "schedules",
    description: "List or manage recurring schedules",
    args_hint: "[all | pause|resume|run|delete <id>]",
    args: [
      { value: "all", description: "Include paused and completed schedules" },
      { value: "pause", description: "Pause an active schedule", args_hint: "<id>" },
      { value: "resume", description: "Resume a paused schedule", args_hint: "<id>" },
      { value: "run", description: "Run a schedule immediately", args_hint: "<id>" },
      { value: "delete", description: "Delete a schedule", args_hint: "<id>" },
    ],
  },
  {
    name: "mode",
    description: "Show the supervision mode, its source, and expiry",
  },
  {
    name: "away",
    description: "Relay agent requests to your phone",
    args_hint: "[duration]",
  },
  {
    name: "autopilot",
    description: "Put the assistant in charge for a bounded time",
    args_hint: "<duration>|log [n]",
  },
  {
    name: "grant",
    description: "Approve a relayed request and allow similar ones for a bounded time",
    args_hint: "<approval-id> [duration] | revoke <id|all>",
  },
  {
    name: "grants",
    description: "List active approval grants",
  },
  {
    name: "desk",
    description: "Clear the mode override and follow desk presence",
  },
  {
    name: "fleet",
    description: "Show coding agents as a tree with their work and what they wait on",
    args_hint: "[host]",
  },
  {
    name: "brief",
    description: "Show what happened since the last brief",
  },
  {
    name: "dispatch",
    description: "Propose starting an agent from a run template",
    args_hint: "<template> <cwd> [args]",
  },
  {
    name: "runs",
    description: "List open runs with root state, descendants, and keepalive budget",
  },
  {
    name: "ack",
    description: "Acknowledge active escalation alerts",
    args_hint: "[id|all]",
    args: [{ value: "all", description: "Acknowledge all active escalations" }],
  },
  {
    name: "stop",
    description: "Abort active run",
    args_hint: "[all]",
    args: [{ value: "all", description: "Stop active and background runs" }],
  },
];

export const UNHARNESS_COMMAND_NAMES = new Set(UNHARNESS_COMMANDS.map((cmd) => cmd.name));

export function parseSlashCommandText(text: string): { name: string; args: string } | null {
  const trimmed = text.trim();
  const match = /^\/([a-z][a-z0-9_-]*)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match?.[1]) return null;
  const name = match[1].toLowerCase();
  if (!UNHARNESS_COMMAND_NAMES.has(name)) return null;
  return { name, args: (match[2] ?? "").trim() };
}

export interface UnharnessCommandsDeps {
  readonly getSupportedThinkingLevels: () => readonly ModelThinkingLevel[];
  readonly listSchedules: (
    includeInactive: boolean,
  ) => Promise<
    ReadonlyArray<{ id: string; label: string; status: string; schedule: ScheduleSpec }>
  >;
  readonly listEscalations: (
    includeInactive: boolean,
  ) => Promise<ReadonlyArray<{ id: string; title: string; priority: string; status: string }>>;
  readonly listSkillScripts?: () => ReadonlyArray<{ ref: string; state: string }>;
}

export async function buildUnharnessCommands(deps: UnharnessCommandsDeps): Promise<CommandInfo[]> {
  const supportedLevels = deps.getSupportedThinkingLevels();
  const [schedules, escalations] = await Promise.all([
    deps.listSchedules(false).catch(() => []),
    deps.listEscalations(false).catch(() => []),
  ]);

  const toScheduleChoice = (s: (typeof schedules)[number]): CommandArgChoice => ({
    value: s.id,
    label: s.label,
    description:
      s.status === "paused"
        ? `Paused · ${formatScheduleSpec(s.schedule)}`
        : formatScheduleSpec(s.schedule),
  });

  const activeSchedules = schedules.filter((s) => s.status === "active").map(toScheduleChoice);
  const pausedSchedules = schedules.filter((s) => s.status === "paused").map(toScheduleChoice);
  const manageableSchedules = schedules.map(toScheduleChoice);

  const escalationArgs: CommandArgOption[] = [
    { value: "all", description: "Acknowledge all active escalations" },
    ...escalations.map((e) => ({
      value: e.id,
      label: e.title,
      description: `${e.priority} · ${e.status}`,
    })),
  ];

  const skillScripts = deps.listSkillScripts?.() ?? [];
  const runArgs: CommandArgOption[] = skillScripts.map((s) => ({
    value: s.ref,
    description: s.state === "approved" ? "Approved script" : `Script (${s.state})`,
  }));

  return UNHARNESS_COMMANDS.map((cmd): CommandInfo => {
    if (cmd.name === "run" && runArgs.length > 0) {
      return {
        ...cmd,
        args: runArgs,
      };
    }
    if (cmd.name === "think" && supportedLevels.length > 0) {
      return {
        ...cmd,
        args_hint: `[${supportedLevels.join("|")}]`,
        args: supportedLevels.map((level) => ({
          value: level,
          label: THINKING_LEVEL_LABELS[level],
        })),
      };
    }
    if (cmd.name === "schedules") {
      return {
        ...cmd,
        args: [
          { value: "all", description: "Include paused and completed schedules" },
          {
            value: "pause",
            description: "Pause an active schedule",
            args_hint: "<id>",
            ...(activeSchedules.length > 0 ? { args: activeSchedules } : {}),
          },
          {
            value: "resume",
            description: "Resume a paused schedule",
            args_hint: "<id>",
            ...(pausedSchedules.length > 0 ? { args: pausedSchedules } : {}),
          },
          {
            value: "run",
            description: "Run a schedule immediately",
            args_hint: "<id>",
            ...(manageableSchedules.length > 0 ? { args: manageableSchedules } : {}),
          },
          {
            value: "delete",
            description: "Delete a schedule",
            args_hint: "<id>",
            ...(manageableSchedules.length > 0 ? { args: manageableSchedules } : {}),
          },
        ],
      };
    }
    if (cmd.name === "ack") {
      return { ...cmd, args: escalationArgs };
    }
    return {
      ...cmd,
      ...(cmd.args ? { args: cmd.args.map((a) => ({ ...a })) } : {}),
    };
  });
}
