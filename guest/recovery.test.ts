import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { testDirectory } from "./test-support.ts";

function launch(directory: string, mode: string, phase: string) {
  const child = fork(
    new URL("./crash-fixture.ts", import.meta.url),
    [directory, mode, phase],
    { stdio: ["ignore", "ignore", "pipe", "ipc"] },
  );
  const messages: Record<string, unknown>[] = [];
  const reached = Promise.withResolvers<void>();
  child.on("message", (message: Record<string, unknown>) => {
    messages.push(message);
    if (message.stage) reached.resolve();
  });
  child.once("error", reached.reject);
  const exited = once(child, "exit");
  return { child, messages, reached: reached.promise, exited };
}

for (const mode of ["generation", "safe", "unsafe"]) {
  test(
    `SIGKILL during ${mode}: recover same input and enforce replay policy`,
    { timeout: 15_000 },
    async () => {
      const directory = await testDirectory();
      const first = launch(directory, mode, "first");
      try {
        await Promise.race([
          first.reached,
          first.exited.then(() => {
            throw new Error("Fixture exited before checkpoint");
          }),
        ]);
        const contender = launch(directory, mode, "resume");
        assert.equal((await contender.exited)[0], 1);
        assert.equal(contender.messages.length, 0);
        first.child.kill("SIGKILL");
        await first.exited;
        const second = launch(directory, mode, "resume");
        try {
          assert.equal((await second.exited)[0], 0);
          assert.equal(
            second.messages.find((message) => message.submission)?.submission,
            first.messages.find((message) => message.submission)?.submission,
          );
          assert.deepEqual(
            second.messages.find((message) => message.status),
            { status: "done", users: 1, interrupted: mode === "unsafe" },
          );
          assert.equal(
            second.messages.filter((message) => message.stage === "tool")
              .length,
            mode === "safe" ? 1 : 0,
          );
        } finally {
          if (second.child.exitCode === null) second.child.kill("SIGKILL");
        }
      } finally {
        if (first.child.signalCode === null) first.child.kill("SIGKILL");
      }
    },
  );
}
