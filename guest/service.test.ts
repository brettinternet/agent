import assert from "node:assert/strict";
import { test } from "node:test";
import { chmod, lstat, readdir, symlink, writeFile } from "node:fs/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import {
  AssistantEntry,
  CompactionEntry,
  InboxDoc,
  UserEntry,
} from "@earendil-works/pi-durable";
import { openService } from "./service.ts";
import { recall } from "./recall.ts";
import { fake, testDirectory } from "./test-support.ts";
import { ReminderState } from "./reminder.ts";

const answer = () => fauxAssistantMessage("Synthetic answer");

test("explicit tools/instructions, private SQLite, stable IDs and unauthorized tools", async () => {
  const directory = await testDirectory();
  const f = fake([
    fauxAssistantMessage(fauxToolCall("bash", { command: "echo forbidden" }), {
      stopReason: "toolUse",
    }),
    answer(),
  ]);
  const service = await openService(directory, () => f.models, f.model);
  try {
    const agent = await service.root.agent(context);
    assert.deepEqual(agent.tools.map((tool) => tool.name).sort(), [
      "computer_history_recall",
      "computer_host_time",
      "computer_read_text",
    ]);
    const first = await service.submit("stable-1", "Synthetic question");
    const duplicate = await service.submit("stable-1", "Synthetic question");
    assert.equal(first.id, duplicate.id);
    assert.equal((await first.wait(context)).status, "done");
    const entries = (await service.root.entries({}, 100, undefined, context))
      .items;
    assert.equal(entries.filter(UserEntry.is).length, 1);
    assert.ok(
      entries.some(
        (entry) =>
          entry.kind === "pi.tool-result" &&
          entry.model?.some(
            (message) => message.role === "toolResult" && message.isError,
          ),
      ),
    );
    assert.ok(JSON.stringify(entries).includes("untrusted"));
    await assert.rejects(service.submit("reminder:1", "reserved"));
    await assert.rejects(service.submit("bad", "x".repeat(16_385)));
    await assert.rejects(
      openService(directory, () => f.models, f.model),
      /owned|unavailable/,
    );
    for (const name of await readdir(directory))
      assert.equal((await lstat(`${directory}/${name}`)).mode & 0o077, 0);
  } finally {
    await service.close();
  }
  const reopened = await openService(directory, () => f.models, f.model);
  try {
    assert.equal(
      (
        await (
          await reopened.submit("stable-1", "Synthetic question")
        ).wait(context)
      ).status,
      "done",
    );
  } finally {
    await reopened.close();
  }
});

test("private state rejects unsafe permissions, symlinks and shared files", async () => {
  const f = fake();
  const directory = await testDirectory();
  await chmod(directory, 0o755);
  await assert.rejects(
    openService(directory, () => f.models, f.model),
    /owner-only/,
  );
  await chmod(directory, 0o700);
  const alias = `${directory}-link`;
  await symlink(directory, alias);
  await assert.rejects(
    openService(alias, () => f.models, f.model),
    /canonical/,
  );
  await writeFile(`${directory}/session.sqlite`, "", { mode: 0o644 });
  await chmod(`${directory}/session.sqlite`, 0o644);
  await assert.rejects(
    openService(directory, () => f.models, f.model),
    /private regular/,
  );
});

test("recall finds older synthetic fact after native compaction, reset and restart; isolates conversations", async () => {
  const directory = await testDirectory();
  const f = fake(Array.from({ length: 25 }, answer));
  let service = await openService(directory, () => f.models, f.model);
  let factReference = "";
  try {
    await (
      await service.submit(
        "fact",
        "Synthetic fact: the amber vault code is 7319.",
      )
    ).wait(context);
    for (let i = 0; i < 15; i++)
      await (
        await service.submit(
          `padding-${i}`,
          `Synthetic filler ${i}: ${"neutral ".repeat(1000)}`,
        )
      ).wait(context);
    const outsider = await service.harness.createConversation(
      { ownership: { kind: "ownerless" } },
      context,
    );
    await outsider.submit(
      {
        type: "write",
        entry: {
          kind: "pi.user",
          model: [
            {
              role: "user",
              content: "Foreign secret: cobalt zebra",
              timestamp: 1,
            },
          ],
        },
      },
      context,
    );
    // Small keep target forces an actual compaction rather than a no-op.
    const task = await service.root.compact(undefined, context);
    const completed = await service.harness.waitForTask(task, context);
    assert.equal(completed.state.outcome.status, "completed");
    if (
      completed.state.outcome.status === "completed" &&
      completed.state.outcome.result.submissionId !== undefined
    ) {
      await (await service.harness.submission(
        completed.state.outcome.result.submissionId,
        context,
      ))!.wait(context);
    }
    const entries = await service.root.entries({}, 100, undefined, context);
    assert.ok(
      entries.items.some(CompactionEntry.is),
      "native compaction was placed",
    );
    await service.root.reset(undefined, context);
    assert.ok(
      !JSON.stringify(await service.root.context(context)).includes("7319"),
    );
    await service.close();
    service = await openService(directory, () => f.models, f.model);
    let before: number | undefined;
    let pages = 0;
    for (;;) {
      const page = await service.root.commit(
        (tx) => recall(tx, service.root.id, { query: "7319", before }),
        context,
      );
      pages++;
      if (page.matches.length) {
        factReference = page.matches[0].reference;
        assert.ok(page.matches[0].excerpt.includes("7319"));
      }
      if (page.next === null) break;
      before = page.next as number;
    }
    assert.ok(pages > 1);
    assert.ok(factReference);
    assert.ok(before !== undefined);
    const isolated = await service.root.commit(
      (tx) => recall(tx, service.root.id, { query: "cobalt zebra" }),
      context,
    );
    assert.deepEqual(isolated.matches, []);
    // Even a cursor derived from another chat only changes pagination, not scope.
    const forged = await service.root.commit(
      (tx) =>
        recall(tx, service.root.id, {
          query: "cobalt zebra",
          before: Number.MAX_SAFE_INTEGER,
        }),
      context,
    );
    assert.deepEqual(forged.matches, []);
    // Exercise the actual tool through a model turn, not just its helper.
    f.provider.setResponses([
      fauxAssistantMessage(
        fauxToolCall("computer_history_recall", { query: "7319", before }),
        { stopReason: "toolUse" },
      ),
      answer(),
    ]);
    await (
      await service.submit("recall-call", "Recall the synthetic fact")
    ).wait(context);
    assert.ok(
      (await service.root.entries({}, 10, undefined, context)).items.some(
        (entry) =>
          entry.kind === "pi.tool-result" &&
          JSON.stringify(entry).includes("7319"),
      ),
    );
  } finally {
    await service.close();
  }
});

test("busy follow-up and steering queue at a tool boundary", async () => {
  const gate = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const f = fake([
    async () => {
      started.resolve();
      await gate.promise;
      return fauxAssistantMessage(
        fauxToolCall("computer_history_recall", { query: "synthetic" }),
        { stopReason: "toolUse" },
      );
    },
    answer(),
    answer(),
  ]);
  const service = await openService(
    await testDirectory(),
    () => f.models,
    f.model,
  );
  try {
    const first = await service.submit("first", "First");
    await started.promise;
    const follow = await service.submit("follow", "Follow up");
    const steer = await service.submit("steer", "Steer", "steer");
    const inbox = await service.harness.snapshot(
      InboxDoc,
      service.root.id,
      context,
    );
    assert.deepEqual(
      inbox?.items.map((item) => item.mode),
      ["followUp", "steer"],
    );
    gate.resolve();
    for (const submission of [first, follow, steer])
      assert.equal((await submission.wait(context)).status, "done");
    const order = (
      await service.root.entries({}, 100, undefined, context)
    ).items
      .filter(UserEntry.is)
      .reverse()
      .map((entry) => entry.model?.[0].content);
    assert.deepEqual(order, ["First", "Steer", "Follow up"]);
  } finally {
    gate.resolve();
    await service.close();
  }
});

test("one background reminder survives close and ordinary stop; overdue restart enqueues once", async () => {
  const directory = await testDirectory();
  const f = fake(Array.from({ length: 5 }, answer));
  let service = await openService(directory, () => f.models, f.model);
  const due = Date.now() + 200;
  try {
    const taskId = await service.remind(due, "Synthetic reminder");
    assert.equal(await service.remind(due, "Synthetic reminder"), taskId);
    await assert.rejects(service.remind(due, "Different"));
    await service.stop();
    assert.notEqual(
      (await service.harness.getTask(taskId, context))?.state.status,
      "terminal",
    );
    await service.close();
    await new Promise((resolve) => setTimeout(resolve, 250));
    service = await openService(directory, () => f.models, f.model);
    await service.harness.waitForTask(taskId, context);
    await service.root.waitForIdle(context);
    await service.close();
    service = await openService(directory, () => f.models, f.model);
    await service.root.waitForIdle(context);
    assert.equal(
      (await service.root.entries({}, 100, undefined, context)).items.filter(
        UserEntry.is,
      ).length,
      1,
    );
    assert.equal(
      (await service.harness.snapshot(ReminderState, service.root.id, context))
        ?.taskId,
      taskId,
    );
    assert.ok(
      (await service.root.entries({}, 100, undefined, context)).items.some(
        AssistantEntry.is,
      ),
    );
  } finally {
    await service.close();
  }
  const cancel = await openService(
    await testDirectory(),
    () => f.models,
    f.model,
  );
  try {
    const id = await cancel.remind(Date.now() + 60_000, "Cancel this");
    await cancel.stop(true);
    const record = await cancel.harness.getTask(id, context);
    assert.equal(record?.state.status, "terminal");
    if (record?.state.status === "terminal")
      assert.equal(record.state.outcome.status, "aborted");
  } finally {
    await cancel.close();
  }
});
