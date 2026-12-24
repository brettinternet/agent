import { describe, expect, it } from "bun:test";
import { rm } from "node:fs/promises";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { AgentConfigSchema } from "../config.ts";
import { BlockerEscalator, blockerEscalationTag } from "../inbox/blocker-escalation.ts";
import type { CommandResult, CommandRunner } from "../macos/runner.ts";
import { openService } from "../service.ts";
import { fake, testDirectory } from "../tests/test-support.ts";
import { handleSlashCommand } from "./commands.ts";

function makeRecordingTellRunner() {
  const calls: Array<{ argv: string[]; stdin?: string }> = [];
  const runner: CommandRunner = {
    async exec(argv, options): Promise<CommandResult> {
      calls.push({ argv: [...argv], stdin: options?.stdin });
      if (argv[0] === "tell" && argv.includes("notify")) {
        return {
          stdout: JSON.stringify({ outcome: "delivered", route: "pushover", receipt: "rcpt-1" }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (argv[0] === "tell" && argv[1] === "pushover" && argv[2] === "cancel") {
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return { stdout: JSON.stringify({ sent: true, to: "Alex" }), stderr: "", exitCode: 0 };
    },
  };
  return { calls, runner };
}

async function waitUntil(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 2000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await Bun.sleep(20);
  }
  return false;
}

describe("Durable Pi escalation timers", () => {
  it("recovers an armed emergency escalation across restart, fires via Tell, and cancels Pushover tag on /ack", async () => {
    const dir = await testDirectory();
    const firstTell = makeRecordingTellRunner();
    const secondTell = makeRecordingTellRunner();
    const config = AgentConfigSchema.parse({
      channels: {
        tell: {
          enabled: true,
          default_level: "normal",
          escalation: {
            enabled: true,
            high_delay_minutes: 15,
            emergency_delay_minutes: 5,
          },
        },
      },
    });

    try {
      const f1 = fake();
      const s1 = await openService({
        directory: dir,
        buildModels: () => f1.models,
        model: f1.model,
        config,
        runner: firstTell.runner,
      });

      const armed = await s1.scheduleEscalation({
        priority: "emergency",
        title: "Emergency Watch alert (work-a)",
        body: "Database primary is unreachable.",
        source: "watch:work-a",
        delayMs: 250,
      });
      expect(armed.status).toBe("open");
      expect(armed.pushoverTag).toMatch(/^agent-[0-9a-f]{8}$/);

      // Simulate restart before deadline fires.
      await s1.close();
      expect(firstTell.calls.length).toBe(0);

      // Reopen service and verify Pi Durable resumes and fires the escalation timer.
      const f2 = fake();
      const s2 = await openService({
        directory: dir,
        buildModels: () => f2.models,
        model: f2.model,
        config,
        runner: secondTell.runner,
      });

      try {
        const fired = await waitUntil(async () => {
          const list = await s2.listEscalations(true);
          return list.some((e) => e.id === armed.id && e.status === "escalated");
        }, 3000);
        expect(fired).toBe(true);

        const notifyCalls = secondTell.calls.filter(
          (c) => c.argv[0] === "tell" && c.argv.includes("notify"),
        );
        expect(notifyCalls.length).toBe(1);
        expect(notifyCalls[0]?.argv).toEqual([
          "tell",
          "--json",
          "notify",
          "--level",
          "critical",
          "--title",
          "Emergency Watch alert (work-a)",
          "--type",
          "failure",
          "--pushover-tag",
          armed.pushoverTag,
          "-",
        ]);
        expect(notifyCalls[0]?.stdin).toBe("Database primary is unreachable.");

        // Acknowledging via /ack cancels the active emergency Pushover tag automatically.
        const ackReply = await handleSlashCommand(s2, "ack", armed.id);
        expect(ackReply).toContain("Acknowledged 1 escalation");
        expect(ackReply).toContain(armed.pushoverTag);

        const cancelCalls = secondTell.calls.filter(
          (c) => c.argv[0] === "tell" && c.argv[1] === "pushover" && c.argv[2] === "cancel",
        );
        expect(cancelCalls.length).toBe(1);
        expect(cancelCalls[0]?.argv).toEqual([
          "tell",
          "pushover",
          "cancel",
          "--tag",
          armed.pushoverTag,
        ]);

        const after = await s2.listEscalations(true);
        expect(after.find((e) => e.id === armed.id)?.status).toBe("acknowledged");
      } finally {
        await s2.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("schedules an unanswered away blocker on the durable ladder and cancels it by group key before Tell fires", async () => {
    const dir = await testDirectory();
    const recorded = makeRecordingTellRunner();
    const config = AgentConfigSchema.parse({
      channels: { tell: { escalation: { enabled: true, high_delay_minutes: 15 } } },
    });
    const f = fake();
    const service = await openService({
      directory: dir,
      buildModels: () => f.models,
      model: f.model,
      config,
      runner: recorded.runner,
    });
    let nowMs = Date.now();
    const escalator = new BlockerEscalator({
      escalation: config.channels.tell.escalation,
      sources: { "work-a": { escalate_unanswered_seconds: 300 } },
      mode: () => "away",
      listOpenRequests: () => [],
      schedule: (input) => service.scheduleEscalation(input),
      listActive: () => service.listEscalations(),
      acknowledge: (tag) => service.acknowledgeEscalations(tag, "blocker_closed"),
      now: () => nowMs,
      autoScheduleTimers: false,
    });
    try {
      const groupKey = "herdr:work-a:t7";
      escalator.track({ client: "work-a", groupKey, label: "worker-a" });
      nowMs += 300_000;
      expect(await escalator.runDue()).toBe(1);
      const [open] = await service.listEscalations();
      expect(open?.priority).toBe("high");
      expect(open?.status).toBe("open");
      expect(open?.pushoverTag).toBe(blockerEscalationTag(groupKey));

      escalator.resolve(groupKey);
      expect(
        await waitUntil(async () => {
          const all = await service.listEscalations(true);
          return all.find((e) => e.id === open?.id)?.status === "acknowledged";
        }),
      ).toBe(true);
      expect(recorded.calls.filter((c) => c.argv[0] === "tell")).toHaveLength(0);
    } finally {
      escalator.stop();
      await service.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("cancels open escalations on user reply or approval resolution before deadline without calling Tell", async () => {
    const dir = await testDirectory();
    const recorded = makeRecordingTellRunner();
    const config = AgentConfigSchema.parse({
      extensions: {
        macos: {
          calendar: false,
          reminders: false,
          contacts: false,
          notes: false,
          imessage_send: true,
        },
      },
      channels: {
        tell: {
          enabled: true,
          default_level: "normal",
          escalation: {
            enabled: true,
            high_delay_minutes: 15,
            emergency_delay_minutes: 5,
          },
        },
      },
    });

    const f = fake([
      fauxAssistantMessage(fauxToolCall("imessage_send", { to: "+15550199", text: "On it" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Approval requested."),
    ]);

    const service = await openService({
      directory: dir,
      buildModels: () => f.models,
      model: f.model,
      config,
      runner: recorded.runner,
      platform: "darwin",
    });

    try {
      // 1. Cancel via user reply before deadline.
      const escReply = await service.scheduleEscalation({
        priority: "high",
        title: "High Watch alert (work-a)",
        body: "Build pipeline failed on main.",
        source: "watch:work-a",
        delayMs: 250,
      });
      const replyAck = await service.acknowledgeEscalations("all", "reply");
      expect(replyAck.acknowledged.map((e) => e.id)).toEqual([escReply.id]);
      expect(replyAck.cancelledTags).toEqual([]);

      // 2. Cancel via resolving a pending approval.
      await service.ask("req-imsg", "Send iMessage to Alex");
      const pending = service.policy.listPending();
      expect(pending.length).toBe(1);

      const escApproval = await service.scheduleEscalation({
        priority: "high",
        title: "High Watch alert (home-b)",
        body: "Action awaiting approval.",
        source: "watch:home-b",
        delayMs: 250,
      });

      const approvalId = pending[0]?.id;
      expect(approvalId).toBeDefined();
      if (!approvalId) throw new Error("Expected pending approval");
      const resolved = await service.resolveApproval(approvalId, "denied");
      expect(resolved.ok).toBe(true);

      // Wait past both deadlines and verify Tell was never invoked.
      await Bun.sleep(350);
      const tellCalls = recorded.calls.filter((c) => c.argv[0] === "tell");
      expect(tellCalls.length).toBe(0);

      const all = await service.listEscalations(true);
      expect(all.find((e) => e.id === escReply.id)?.status).toBe("acknowledged");
      expect(all.find((e) => e.id === escApproval.id)?.status).toBe("acknowledged");
    } finally {
      await service.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
