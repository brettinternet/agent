import { describe, expect, test } from "bun:test";
import { buildUnharnessCommands, parseSlashCommandText, UNHARNESS_COMMANDS } from "./commands.ts";

describe("src/channels/unharness/commands", () => {
  test("parses supported host slash commands and rejects approval slash commands per USP", () => {
    expect(parseSlashCommandText("/think high")).toEqual({ name: "think", args: "high" });
    expect(parseSlashCommandText("/status")).toEqual({ name: "status", args: "" });
    expect(parseSlashCommandText("/approve appr_1")).toBeNull();
    expect(parseSlashCommandText("/deny appr_1")).toBeNull();
    expect(parseSlashCommandText("/approvals")).toBeNull();
    expect(parseSlashCommandText("hello world")).toBeNull();
    expect(UNHARNESS_COMMANDS.some((c) => c.name === "approve")).toBe(false);
  });

  test("builds dynamic thinking, schedule, and escalation command choices without full service", async () => {
    const commands = await buildUnharnessCommands({
      getSupportedThinkingLevels: () => ["off", "low", "high"],
      listSchedules: async () => [
        {
          id: "sched_1",
          label: "Morning Brief",
          status: "active",
          schedule: { kind: "cron", expr: "0 8 * * *", timezone: "UTC" },
        },
        {
          id: "sched_2",
          label: "Paused Job",
          status: "paused",
          schedule: { kind: "interval", everyMinutes: 10 },
        },
      ],
      listEscalations: async () => [
        { id: "esc_1", title: "Disk Alert", priority: "high", status: "active" },
      ],
    });

    const think = commands.find((c) => c.name === "think");
    expect(think?.args_hint).toBe("[off|low|high]");
    expect(think?.args?.map((a) => a.value)).toEqual(["off", "low", "high"]);

    const schedules = commands.find((c) => c.name === "schedules");
    const pauseArg = schedules?.args?.find((a) => a.value === "pause");
    const resumeArg = schedules?.args?.find((a) => a.value === "resume");
    expect(pauseArg?.args?.map((a) => a.value)).toEqual(["sched_1"]);
    expect(resumeArg?.args?.map((a) => a.value)).toEqual(["sched_2"]);

    const ack = commands.find((c) => c.name === "ack");
    expect(ack?.args?.map((a) => a.value)).toEqual(["all", "esc_1"]);
  });
});
