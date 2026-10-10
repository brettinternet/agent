import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { UserEntry } from "@earendil-works/pi-durable";
import { openService } from "./service.ts";
import { fake, testDirectory } from "./test-support.ts";

for (const operation of ["close", "stop"] as const) {
  test(
    `${operation} during generation with queued work has explicit semantics`,
    { timeout: 5000 },
    async () => {
      const directory = await testDirectory();
      const started = Promise.withResolvers<void>();
      const f = fake([
        async (_messages, options) => {
          started.resolve();
          await new Promise<void>((_resolve, reject) => {
            options?.signal?.addEventListener(
              "abort",
              () => reject(new Error("Synthetic cancellation")),
              { once: true },
            );
          });
          return fauxAssistantMessage("Not reached");
        },
      ]);
      let service = await openService(directory, () => f.models, f.model);
      try {
        const first = await service.submit("active", "Synthetic active input");
        await started.promise;
        const queued = await service.submit("queued", "Synthetic queued input");
        if (operation === "stop") {
          await service.stop();
          assert.equal((await first.wait(context)).status, "unanswered");
          assert.equal((await queued.wait(context)).status, "unanswered");
        } else {
          await service.close();
          f.provider.setResponses([
            fauxAssistantMessage("Recovered"),
            fauxAssistantMessage("Follow-up"),
          ]);
          service = await openService(directory, () => f.models, f.model);
          const same = await service.submit("active", "Synthetic active input");
          assert.equal(same.id, first.id);
          assert.equal((await same.wait(context)).status, "done");
          assert.equal(
            (
              await (await service.harness.submission(
                queued.id,
                context,
              ))!.wait(context)
            ).status,
            "done",
          );
          assert.equal(
            (
              await service.root.entries({}, 100, undefined, context)
            ).items.filter(UserEntry.is).length,
            2,
          );
        }
      } finally {
        await service.close();
      }
    },
  );
}

test(
  "entrypoint defaults to fake despite ambient provider credentials and closes on EOF",
  { timeout: 5000 },
  async () => {
    const child = spawn(process.execPath, ["guest/main.ts"], {
      env: {
        ...process.env,
        COMPUTER_STATE_DIR: await testDirectory(),
        COMPUTER_PROVIDER: "faux",
        COMPUTER_MODEL: "faux-1",
        OPENAI_API_KEY: "synthetic-not-a-credential",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => {
      output += chunk;
    });
    const exited = once(child, "exit");
    child.stdin.end(
      '{"op":"input","id":"cli-1","text":"Synthetic private input"}\n{"op":"wait"}\n',
    );
    assert.equal((await exited)[0], 0);
    const events = output
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      events.map((event) => event.status),
      ["ready", "accepted", "idle"],
    );
    assert.equal(events[0].provider, "faux");
    assert.ok(!output.includes("Synthetic private input"));
    assert.ok(!output.includes("Synthetic response"));
  },
);
