import { describe, expect, it } from "bun:test";
import { chmod, lstat, readdir, symlink, writeFile } from "node:fs/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { CompactionEntry, InboxDoc, UserEntry } from "@earendil-works/pi-durable";
import { AgentConfigSchema } from "../config.ts";
import type { CommandRunner } from "../macos/runner.ts";
import { recallConversationHistory } from "../memory/tools.ts";
import { openService } from "../service.ts";
import { fake, testDirectory } from "./test-support.ts";

const answer = () => fauxAssistantMessage("Synthetic answer");

describe("AgentService core durability, security, and approval gates", () => {
  it("enforces explicit toolset, rejects bash, keeps private state, and deduplicates request IDs", async () => {
    const directory = await testDirectory();
    const f = fake([
      fauxAssistantMessage(fauxToolCall("bash", { command: "echo forbidden" }), {
        stopReason: "toolUse",
      }),
      answer(),
    ]);
    const service = await openService({
      directory,
      buildModels: () => f.models,
      model: f.model,
    });
    try {
      const agent = await service.root.agent(context);
      const toolNames = agent.tools.map((tool) => tool.name);
      expect(toolNames).not.toContain("bash");
      expect(toolNames).toContain("memory_search");
      expect(toolNames).toContain("history_recall");
      expect(toolNames).toContain("watch_sources");
      expect(toolNames).toContain("host_time");

      const first = await service.submit("stable-1", "Synthetic question");
      const duplicate = await service.submit("stable-1", "Synthetic question");
      expect(first.id).toBe(duplicate.id);
      expect((await first.wait(context)).status).toBe("done");

      const entries = (await service.root.entries({}, 100, undefined, context)).items;
      expect(entries.filter(UserEntry.is).length).toBe(1);
      expect(
        entries.some(
          (entry) =>
            entry.kind === "pi.tool-result" &&
            entry.model?.some((message) => message.role === "toolResult" && message.isError),
        ),
      ).toBe(true);

      await expect(service.submit("reminder:1", "reserved")).rejects.toThrow();
      await expect(service.submit("bad", "x".repeat(16_385))).rejects.toThrow();
      await expect(
        openService({ directory, buildModels: () => f.models, model: f.model }),
      ).rejects.toThrow(/owned|unavailable/);

      for (const name of await readdir(directory)) {
        const stat = await lstat(`${directory}/${name}`);
        expect(stat.mode & 0o077).toBe(0);
      }
    } finally {
      await service.close();
    }

    const reopened = await openService({
      directory,
      buildModels: () => f.models,
      model: f.model,
    });
    try {
      expect(
        (await (await reopened.submit("stable-1", "Synthetic question")).wait(context)).status,
      ).toBe("done");
    } finally {
      await reopened.close();
    }
  });

  it("blocks Tier-2 external writes in beforeTool until explicitly approved, then executes once", async () => {
    const directory = await testDirectory();
    const sentCommands: string[][] = [];
    const mockRunner: CommandRunner = {
      async exec(argv) {
        sentCommands.push([...argv]);
        return { exitCode: 0, stdout: JSON.stringify({ sent: true, to: "+15550199" }), stderr: "" };
      },
    };
    const config = AgentConfigSchema.parse({
      macos: {
        imessage_send: true,
        calendar: false,
        reminders: false,
        contacts: false,
        notes: false,
      },
    });

    const f = fake([
      fauxAssistantMessage(
        fauxToolCall("imessage_send", { to: "+15550199", text: "See you soon" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Waiting for your approval before sending."),
      // After approval, the agent invokes the exact same tool call and succeeds.
      fauxAssistantMessage(
        fauxToolCall("imessage_send", { to: "+15550199", text: "See you soon" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Sent your iMessage."),
    ]);

    const service = await openService({
      directory,
      buildModels: () => f.models,
      model: f.model,
      config,
      runner: mockRunner,
    });
    try {
      const reply1 = await service.ask("send-1", "Text +15550199 that I will see them soon");
      expect(reply1).toContain("Waiting for your approval");
      expect(sentCommands.length).toBe(0);

      const pending = service.policy.listPending();
      expect(pending.length).toBe(1);
      const approval = pending[0];
      expect(approval?.toolName).toBe("imessage_send");
      if (!approval) return;

      const resolved = await service.resolveApproval(approval.id, "approved");
      expect(resolved.ok).toBe(true);
      expect(resolved.reply).toBe("Sent your iMessage.");
      expect(sentCommands.length).toBe(1);
    } finally {
      await service.close();
    }
  });

  it("rejects unsafe permissions, symlinks, and non-private files in state directory", async () => {
    const f = fake();
    const directory = await testDirectory();
    await chmod(directory, 0o755);
    await expect(
      openService({ directory, buildModels: () => f.models, model: f.model }),
    ).rejects.toThrow(/owner-only/);

    await chmod(directory, 0o700);
    const alias = `${directory}-link`;
    await symlink(directory, alias);
    await expect(
      openService({ directory: alias, buildModels: () => f.models, model: f.model }),
    ).rejects.toThrow(/canonical/);

    await writeFile(`${directory}/session.sqlite`, "", { mode: 0o644 });
    await chmod(`${directory}/session.sqlite`, 0o644);
    await expect(
      openService({ directory, buildModels: () => f.models, model: f.model }),
    ).rejects.toThrow(/private regular/);
  });

  it("recalls older facts after native compaction, reset, and restart while isolating conversations", async () => {
    const directory = await testDirectory();
    const f = fake(Array.from({ length: 25 }, answer));
    let service = await openService({
      directory,
      buildModels: () => f.models,
      model: f.model,
    });
    let factReference = "";
    try {
      await (await service.submit("fact", "Synthetic fact: the amber vault code is 7319.")).wait(
        context,
      );
      for (let i = 0; i < 15; i++) {
        await (
          await service.submit(`padding-${i}`, `Synthetic filler ${i}: ${"neutral ".repeat(1000)}`)
        ).wait(context);
      }

      const outsider = await service.harness.createConversation(
        { ownership: { kind: "ownerless" } },
        context,
      );
      await outsider.submit(
        {
          type: "write",
          entry: {
            kind: "pi.user",
            model: [{ role: "user", content: "Foreign secret: cobalt zebra", timestamp: 1 }],
          },
        },
        context,
      );

      const task = await service.root.compact(undefined, context);
      const completed = await service.harness.waitForTask(task, context);
      expect(completed.state.outcome.status).toBe("completed");
      if (
        completed.state.outcome.status === "completed" &&
        completed.state.outcome.result.submissionId !== undefined
      ) {
        const sub = await service.harness.submission(
          completed.state.outcome.result.submissionId,
          context,
        );
        await sub?.wait(context);
      }
      const entries = await service.root.entries({}, 100, undefined, context);
      expect(entries.items.some(CompactionEntry.is)).toBe(true);

      await service.root.reset(undefined, context);
      expect(JSON.stringify(await service.root.context(context))).not.toContain("7319");
      await service.close();

      service = await openService({
        directory,
        buildModels: () => f.models,
        model: f.model,
      });
      let before: number | undefined;
      let pages = 0;
      for (;;) {
        const page = await service.root.commit(
          (tx) => recallConversationHistory(tx, service.root.id, { query: "7319", before }),
          context,
        );
        pages++;
        if (page.matches.length > 0) {
          factReference = page.matches[0]?.reference ?? "";
          expect(page.matches[0]?.excerpt).toContain("7319");
        }
        if (page.next === null) break;
        before = page.next as number;
      }
      expect(pages).toBeGreaterThan(1);
      expect(factReference).not.toBe("");

      const isolated = await service.root.commit(
        (tx) => recallConversationHistory(tx, service.root.id, { query: "cobalt zebra" }),
        context,
      );
      expect(isolated.matches).toEqual([]);
    } finally {
      await service.close();
    }
  });

  it("orders busy steer ahead of follow-up at a tool boundary", async () => {
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    const f = fake([
      async () => {
        started.resolve();
        await gate.promise;
        return fauxAssistantMessage(fauxToolCall("history_recall", { query: "synthetic" }), {
          stopReason: "toolUse",
        });
      },
      answer(),
      answer(),
    ]);
    const service = await openService({
      directory: await testDirectory(),
      buildModels: () => f.models,
      model: f.model,
    });
    try {
      const first = await service.submit("first", "First");
      await started.promise;
      const follow = await service.submit("follow", "Follow up");
      const steer = await service.submit("steer", "Steer", "steer");
      const inbox = await service.harness.snapshot(InboxDoc, service.root.id, context);
      expect(inbox?.items.map((item) => item.mode)).toEqual(["followUp", "steer"]);
      gate.resolve();
      for (const submission of [first, follow, steer]) {
        expect((await submission.wait(context)).status).toBe("done");
      }
      const order = (await service.root.entries({}, 100, undefined, context)).items
        .filter(UserEntry.is)
        .reverse()
        .map((entry) => entry.model?.[0]?.content);
      expect(order).toEqual(["First", "Steer", "Follow up"]);
    } finally {
      gate.resolve();
      await service.close();
    }
  });

  it("batches multiple busy steers and follow-ups into single runs sharing one answerId", async () => {
    const gate = Promise.withResolvers<void>();
    const started = Promise.withResolvers<void>();
    let modelCalls = 0;
    const f = fake([
      async () => {
        modelCalls += 1;
        started.resolve();
        await gate.promise;
        return fauxAssistantMessage("First turn reply");
      },
      async () => {
        modelCalls += 1;
        return fauxAssistantMessage("Batched reply");
      },
    ]);
    const service = await openService({
      directory: await testDirectory(),
      buildModels: () => f.models,
      model: f.model,
    });
    try {
      const first = await service.submit("m1", "Initial");
      await started.promise;
      const s2 = await service.submit("m2", "Second", "steer");
      const s3 = await service.submit("m3", "Third", "steer");
      gate.resolve();

      const [r1, r2, r3] = await Promise.all([
        service.waitForReply(first),
        service.waitForReply(s2),
        service.waitForReply(s3),
      ]);
      expect(r1?.text).toBe("First turn reply");
      expect(r2?.text).toBe("Batched reply");
      expect(r3?.text).toBe("Batched reply");
      expect(r2?.answerId).toBe(r3?.answerId);
      expect(modelCalls).toBe(2);
    } finally {
      gate.resolve();
      await service.close();
    }
  });

  it("persists background reminders across stop/close and fires overdue reminder exactly once", async () => {
    const directory = await testDirectory();
    const f = fake(Array.from({ length: 5 }, answer));
    const fired: string[] = [];
    let service = await openService({
      directory,
      buildModels: () => f.models,
      model: f.model,
      onReminderFired: async (r) => {
        fired.push(r.text);
      },
    });
    const due = Date.now() + 200;
    try {
      const rec = await service.remind(due, "Synthetic reminder", "rem-1");
      expect((await service.remind(due, "Synthetic reminder", "rem-1")).taskId).toBe(rec.taskId);
      await expect(service.remind(due, "Different text", "rem-1")).rejects.toThrow();

      await service.stop();
      expect((await service.harness.getTask(rec.taskId, context))?.state.status).not.toBe(
        "terminal",
      );
      await service.close();

      await new Promise((resolve) => setTimeout(resolve, 250));
      service = await openService({
        directory,
        buildModels: () => f.models,
        model: f.model,
        onReminderFired: async (r) => {
          fired.push(r.text);
        },
      });
      await service.harness.waitForTask(rec.taskId, context);
      await service.root.waitForIdle(context);
      await service.close();

      service = await openService({
        directory,
        buildModels: () => f.models,
        model: f.model,
      });
      await service.root.waitForIdle(context);
      expect(
        (await service.root.entries({}, 100, undefined, context)).items.filter(UserEntry.is).length,
      ).toBe(1);
      expect(fired).toEqual(["Synthetic reminder"]);
    } finally {
      await service.close();
    }
  });
});
