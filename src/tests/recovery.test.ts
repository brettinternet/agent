import { describe, expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { testDirectory } from "./test-support.ts";

const FIXTURE = fileURLToPath(new URL("./crash-fixture.ts", import.meta.url));

function launch(directory: string, mode: string, phase: string) {
  const proc = Bun.spawn([process.execPath, FIXTURE, directory, mode, phase], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const messages: Record<string, unknown>[] = [];
  const reached = Promise.withResolvers<void>();

  const readerTask = (async () => {
    const reader = proc.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        for (;;) {
          const nl = buf.indexOf("\n");
          if (nl === -1) break;
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line) as Record<string, unknown>;
          messages.push(msg);
          if (msg.stage) reached.resolve();
        }
      }
    } finally {
      reader.releaseLock();
    }
  })();

  const exited = proc.exited.then(async (code) => {
    await readerTask.catch(() => {});
    return code;
  });

  return { proc, messages, reached: reached.promise, exited };
}

describe("SIGKILL crash recovery and exclusive SQLite lock", () => {
  for (const mode of ["generation", "safe", "unsafe"] as const) {
    it(`recovers same input and enforces replay policy after SIGKILL during ${mode}`, async () => {
      const directory = await testDirectory();
      const first = launch(directory, mode, "first");
      try {
        await Promise.race([
          first.reached,
          first.exited.then(() => {
            throw new Error("Fixture exited before checkpoint");
          }),
        ]);

        // Competing process must fail immediately on the exclusive SQLite lock.
        const contender = launch(directory, mode, "resume");
        expect(await contender.exited).toBe(1);
        expect(contender.messages.length).toBe(0);

        first.proc.kill("SIGKILL");
        await first.exited;

        const second = launch(directory, mode, "resume");
        try {
          expect(await second.exited).toBe(0);
          expect(second.messages.find((m) => m.submission)?.submission).toBe(
            first.messages.find((m) => m.submission)?.submission,
          );
          expect(second.messages.find((m) => m.status)).toEqual({
            status: "done",
            users: 1,
            interrupted: mode === "unsafe",
          });
          expect(second.messages.filter((m) => m.stage === "tool").length).toBe(
            mode === "safe" ? 1 : 0,
          );
        } finally {
          second.proc.kill("SIGKILL");
        }
      } finally {
        first.proc.kill("SIGKILL");
      }
    }, 15_000);
  }

  it("recovers multiple concurrent active sessions after SIGKILL without cross-contamination or duplicate turns", async () => {
    const directory = await testDirectory();
    const first = launch(directory, "multi-session", "first");
    try {
      await Promise.race([
        first.reached,
        first.exited.then(() => {
          throw new Error("Multi-session fixture exited before both runs reached generation");
        }),
      ]);

      first.proc.kill("SIGKILL");
      await first.exited;

      const second = launch(directory, "multi-session", "resume");
      try {
        expect(await second.exited).toBe(0);
        const firstSubs = first.messages.find((m) => m.submissions)?.submissions;
        const secondSubs = second.messages.find((m) => m.submissions)?.submissions;
        expect(secondSubs).toEqual(firstSubs);

        const doneMsg = second.messages.find((m) => m.status === "done");
        expect(doneMsg).toBeDefined();
        expect(doneMsg?.mainTurns).toBe(1);
        expect(doneMsg?.secTurns).toBe(1);
        expect([doneMsg?.mainText, doneMsg?.secText].sort()).toEqual([
          "Recovered answer A",
          "Recovered answer B",
        ]);
        expect(doneMsg?.sessions).toEqual([
          { id: "main", title: "Personal Assistant" },
          { id: "sess_crash_alpha", title: "Alpha Project" },
        ]);
        expect(Number(doneMsg?.traceSpanCount ?? 0)).toBeGreaterThanOrEqual(4);
      } finally {
        second.proc.kill("SIGKILL");
      }
    } finally {
      first.proc.kill("SIGKILL");
    }
  }, 15_000);
});
