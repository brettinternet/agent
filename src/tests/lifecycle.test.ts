import { describe, expect, it } from "bun:test";
import { resolve } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { UserEntry } from "@earendil-works/pi-durable";
import { openService } from "../service.ts";
import { fake, testDirectory } from "./test-support.ts";

describe("Lifecycle semantics and entrypoint isolation", () => {
  for (const operation of ["close", "stop"] as const) {
    it(`${operation} during generation with queued work has explicit semantics`, async () => {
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
      let service = await openService({
        directory,
        buildModels: () => f.models,
        model: f.model,
      });
      try {
        const first = await service.submit("active", "Synthetic active input");
        await started.promise;
        const queued = await service.submit("queued", "Synthetic queued input");
        if (operation === "stop") {
          await service.stop();
          expect((await first.wait(context)).status).toBe("unanswered");
          expect((await queued.wait(context)).status).toBe("unanswered");
        } else {
          await service.close();
          f.provider.setResponses([
            fauxAssistantMessage("Recovered"),
            fauxAssistantMessage("Follow-up"),
          ]);
          service = await openService({
            directory,
            buildModels: () => f.models,
            model: f.model,
          });
          const same = await service.submit("active", "Synthetic active input");
          expect(same.id).toBe(first.id);
          expect((await same.wait(context)).status).toBe("done");
          const queuedSub = await service.harness.submission(queued.id, context);
          expect((await queuedSub?.wait(context))?.status).toBe("done");
          expect(
            (await service.root.entries({}, 100, undefined, context)).items.filter(UserEntry.is)
              .length,
          ).toBe(2);
        }
      } finally {
        await service.close();
      }
    });
  }

  it("entrypoint defaults to faux despite ambient credentials and closes cleanly on EOF", async () => {
    const workDir = await testDirectory();
    const stateDir = await testDirectory();
    const proc = Bun.spawn([process.execPath, resolve("src/main.ts")], {
      cwd: workDir,
      env: {
        ...process.env,
        AGENT_STATE_DIR: stateDir,
        AGENT_PROVIDER: "faux",
        AGENT_MODEL: "faux-1",
        OPENAI_API_KEY: "synthetic-not-a-credential",
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    proc.stdin.write(
      '{"op":"input","id":"cli-1","text":"Synthetic private input"}\n{"op":"wait"}\n',
    );
    proc.stdin.end();

    const [stdout, exitCode] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    expect(exitCode).toBe(0);

    const events = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(events.map((e) => e.status)).toEqual(["ready", "accepted", "idle"]);
    expect(events[0]?.provider).toBe("faux");
    expect(stdout).not.toContain("Synthetic private input");
    expect(stdout).not.toContain("Synthetic response");
  });
});
