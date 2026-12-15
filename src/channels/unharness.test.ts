import { describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  fauxToolCall,
} from "@earendil-works/pi-ai/providers/faux";
import { parseSseStream, type RawSseFrame } from "@unharness/protocol";
import { generateUuidV7, runConformanceSuite } from "@unharness/protocol/conformance";
import { computeActionHash, STRICT_CSP_HEADER } from "@unharness/protocol/server";
import { AgentConfigSchema } from "../config.ts";
import type { CommandRunner } from "../macos/runner.ts";
import { openService } from "../service.ts";
import { fake, testDirectory } from "../tests/test-support.ts";
import { SqlitePairingCodeStore, UnharnessChannel } from "./unharness.ts";

async function waitFor<T>(check: () => T | undefined | false, timeoutMs = 4_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > deadline) {
      throw new Error("Timed out waiting for condition");
    }
    await Bun.sleep(15);
  }
}

async function openTestStream(
  url: string,
  token: string,
): Promise<{
  frames: RawSseFrame[];
  waitForFrame: (predicate: (f: RawSseFrame) => boolean, label: string) => Promise<RawSseFrame>;
  close: () => void;
}> {
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "text/event-stream",
    },
    signal: controller.signal,
  });
  expect(res.status).toBe(200);
  const frames: RawSseFrame[] = [];
  const waiters: Array<{
    predicate: (f: RawSseFrame) => boolean;
    resolve: (f: RawSseFrame) => void;
  }> = [];

  if (res.body) {
    void parseSseStream(
      res.body,
      (frame) => {
        frames.push(frame);
        for (let i = waiters.length - 1; i >= 0; i -= 1) {
          const waiter = waiters[i];
          if (waiter?.predicate(frame)) {
            waiters.splice(i, 1);
            waiter.resolve(frame);
          }
        }
      },
      undefined,
      controller.signal,
    ).catch(() => {});
  }

  return {
    frames,
    waitForFrame(predicate, label) {
      const existing = frames.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise<RawSseFrame>((resolve, reject) => {
        const entry = {
          predicate,
          resolve: (frame: RawSseFrame) => {
            clearTimeout(timer);
            resolve(frame);
          },
        };
        const timer = setTimeout(() => {
          const idx = waiters.indexOf(entry);
          if (idx !== -1) waiters.splice(idx, 1);
          reject(
            new Error(
              `Timed out waiting for ${label}; got [${frames.map((f) => f.event).join(", ")}]`,
            ),
          );
        }, 4_000);
        waiters.push(entry);
      });
    },
    close() {
      controller.abort();
    },
  };
}

function makeAdaptiveFauxStep(): FauxResponseStep {
  return async (ctx, options) => {
    const lastUser = [...ctx.messages].reverse().find((m) => m.role === "user");
    const lastText =
      typeof lastUser?.content === "string"
        ? lastUser.content
        : Array.isArray(lastUser?.content)
          ? lastUser.content
              .filter((b) => b.type === "text")
              .map((b) => (b as { text: string }).text)
              .join("\n")
          : "";

    if (lastText.toLowerCase().includes("slow")) {
      await new Promise<void>((resolve) => {
        if (options?.signal?.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(resolve, 4_000);
        options?.signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            resolve();
          },
          { once: true },
        );
      });
      if (options?.signal?.aborted) {
        return fauxAssistantMessage("Stopped", { stopReason: "aborted" });
      }
      return fauxAssistantMessage("Finished slow run");
    }

    return fauxAssistantMessage([
      fauxThinking("Checking request details."),
      fauxText("Synthetic streaming reply for conformance."),
    ]);
  };
}

describe("UnharnessChannel (USP v0)", () => {
  test("passes 100% of @unharness/protocol conformance checks against the real durable runtime", async () => {
    const dir = await testDirectory();
    const { models, model } = fake(Array.from({ length: 12 }, () => makeAdaptiveFauxStep()));
    const config = AgentConfigSchema.parse({
      channels: {
        tell: { enabled: false },
      },
      macos: {
        calendar: false,
        reminders: true,
        contacts: false,
        notes: false,
      },
    });
    const fakeRunner: CommandRunner = {
      exec: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ added: true, title: "Conformance item", list: "Work" }),
        stderr: "",
      }),
    };

    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config,
      runner: fakeRunner,
    });
    const channel = new UnharnessChannel({
      service,
      bind: "127.0.0.1",
      port: 0,
      backendId: "acme-personal",
      displayName: "Personal Assistant",
    });
    channel.start();

    try {
      const { url: pairingLink } = await channel.mintPairingUrl();
      const report = await runConformanceSuite({
        baseUrl: channel.url,
        pairingLink,
        timeoutMs: 4_000,
        mintPairingCode: async (opts) => {
          const minted = await channel.mintPairingCode(opts);
          return { code: minted.code, scopes: minted.scopes };
        },
        createPendingApproval: async () => {
          service.policy.requestApproval(
            "reminders_add",
            { list: "Work", title: "Buy milk" },
            'Add reminder in "Work": Buy milk',
          );
          channel.syncPendingApprovals();
        },
        createExpiredApproval: async () => {
          const pastNow = Date.now() - 20 * 60_000;
          const expired = service.policy.requestApproval(
            "reminders_add",
            { list: "Work", title: "Expired task" },
            'Add reminder in "Work": Expired task',
            pastNow,
          );
          return {
            approval_id: expired.id,
            option_id: "approve",
            action_hash: expired.actionHash,
          };
        },
      });

      const failed = report.checks.filter((c) => c.status === "fail");
      expect(failed).toEqual([]);
      expect(report.ok).toBe(true);
      // Only the TLS probe is skipped on loopback http://127.0.0.1.
      const skipped = report.checks.filter((c) => c.status === "skip");
      expect(skipped.map((c) => c.id)).toEqual(["transport.tls_x25519mlkem768"]);
      expect(report.summary.passed).toBe(report.summary.total - 1);
    } finally {
      await channel.stop();
      await service.close();
    }
  });

  test("mirrors Telegram-originated messages with channel='telegram', streams live deltas, and emits marker.created on /new", async () => {
    const dir = await testDirectory();
    const { models, model } = fake([
      fauxAssistantMessage([fauxThinking("Thinking aloud."), fauxText("Hello from durable agent")]),
    ]);
    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
    });
    const channel = new UnharnessChannel({ service, bind: "127.0.0.1", port: 0 });
    channel.start();

    try {
      const minted = await channel.mintPairingCode();
      const pairRes = await fetch(`${channel.url}/usp/v0/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: minted.code,
          device_name: "Mirror Test",
          credential: "bearer",
        }),
      });
      const { token } = (await pairRes.json()) as { token: string };

      const stream = await openTestStream(`${channel.url}/usp/v0/sessions/main/events`, token);
      try {
        await stream.waitForFrame((f) => f.event === "replay.complete", "replay.complete");

        // Submit a Telegram-originated user message into the shared durable session.
        const submission = await service.submit("tg:12345:42", "Ping from Telegram", "steer", {
          conversational: true,
        });
        await service.waitForReply(submission);

        const tgUserFrame = await stream.waitForFrame((f) => {
          if (f.event !== "message.created") return false;
          const data = JSON.parse(f.data) as { role?: string; channel?: string };
          return data.role === "user" && data.channel === "telegram";
        }, "telegram user message.created");
        const tgUserData = JSON.parse(tgUserFrame.data) as {
          channel: string;
          parts: Array<{ text: string }>;
        };
        expect(tgUserData.channel).toBe("telegram");
        expect(tgUserData.parts[0]?.text).toContain("Ping from Telegram");

        // Live deltas were streamed without SSE id.
        const sawTextDelta = stream.frames.some(
          (f) => f.event === "text.delta" && f.id === undefined,
        );
        const sawThinkingDelta = stream.frames.some(
          (f) => f.event === "thinking.delta" && f.id === undefined,
        );
        expect(sawTextDelta).toBe(true);
        expect(sawThinkingDelta).toBe(true);

        // Host /new command returns disposition="handled", system reply, and marker.created.
        const cmdRes = await fetch(`${channel.url}/usp/v0/sessions/main/messages`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            idempotency_key: generateUuidV7(),
            text: "/new handoff note",
          }),
        });
        expect(cmdRes.status).toBe(202);
        const cmdBody = (await cmdRes.json()) as { disposition: string };
        expect(cmdBody.disposition).toBe("handled");

        const markerFrame = await stream.waitForFrame(
          (f) => f.event === "marker.created",
          "marker.created",
        );
        const markerData = JSON.parse(markerFrame.data) as { kind: string; label?: string };
        expect(markerData.kind).toBe("context_reset");
        expect(markerData.label).toBe("handoff note");
      } finally {
        stream.close();
      }
    } finally {
      await channel.stop();
      await service.close();
    }
  });

  test("handles host slash commands without a model turn and excludes /approve, /deny, /approvals", async () => {
    const dir = await testDirectory();
    const { models, provider, model } = fake([fauxAssistantMessage("Should not be called")]);
    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
    });
    const channel = new UnharnessChannel({ service, bind: "127.0.0.1", port: 0 });
    channel.start();

    try {
      const minted = await channel.mintPairingCode();
      const pairRes = await fetch(`${channel.url}/usp/v0/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: minted.code, device_name: "Cmd Test", credential: "bearer" }),
      });
      const { token } = (await pairRes.json()) as { token: string };

      const infoRes = await fetch(`${channel.url}/usp/v0/info`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const info = (await infoRes.json()) as {
        commands: Array<{ name: string }>;
        capabilities: { questions: boolean };
      };
      const cmdNames = info.commands.map((c) => c.name);
      expect(cmdNames).toContain("status");
      expect(cmdNames).toContain("usage");
      expect(cmdNames).toContain("new");
      expect(cmdNames).not.toContain("approve");
      expect(cmdNames).not.toContain("deny");
      expect(cmdNames).not.toContain("approvals");
      expect(info.capabilities.questions).toBe(false);

      const statusRes = await fetch(`${channel.url}/usp/v0/sessions/main/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          idempotency_key: generateUuidV7(),
          text: "/status",
        }),
      });
      expect(statusRes.status).toBe(202);
      const statusBody = (await statusRes.json()) as { disposition: string };
      expect(statusBody.disposition).toBe("handled");
      expect(provider.state.callCount).toBe(0);
    } finally {
      await channel.stop();
      await service.close();
    }
  });

  test("executes direct-host and retry-grant approvals asynchronously while enforcing action_hash", async () => {
    const dir = await testDirectory();
    const { models, model } = fake([
      // Retry turn for schedule_create (which requires Harness ToolExecutionApi)
      fauxAssistantMessage([
        fauxToolCall("schedule_create", {
          label: "Daily check",
          every_minutes: 60,
          goal: "Check status",
        }),
      ]),
      fauxAssistantMessage("Created schedule Daily check."),
    ]);
    const runnerCalls: (readonly string[])[] = [];
    const fakeRunner: CommandRunner = {
      exec: async (argv) => {
        runnerCalls.push(argv);
        return {
          exitCode: 0,
          stdout: JSON.stringify({ id: "rem_1", title: "Buy coffee", list: "Work" }),
          stderr: "",
        };
      },
    };

    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config: AgentConfigSchema.parse({
        channels: { tell: { enabled: false } },
        macos: { calendar: false, reminders: true, contacts: false, notes: false },
      }),
      runner: fakeRunner,
    });
    const channel = new UnharnessChannel({ service, bind: "127.0.0.1", port: 0 });
    channel.start();

    try {
      const minted = await channel.mintPairingCode();
      const pairRes = await fetch(`${channel.url}/usp/v0/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: minted.code,
          device_name: "Approval Test",
          credential: "bearer",
        }),
      });
      const { token } = (await pairRes.json()) as { token: string };

      const stream = await openTestStream(`${channel.url}/usp/v0/sessions/main/events`, token);
      try {
        await stream.waitForFrame((f) => f.event === "replay.complete", "replay.complete");

        // 1. Direct-host approval (reminders_add has execute.length <= 1)
        const directArgs = { list: "Work", title: "Buy coffee" };
        const directApproval = service.policy.requestApproval(
          "reminders_add",
          directArgs,
          'Add reminder in "Work": Buy coffee',
        );
        channel.syncPendingApprovals();

        // Wrong action_hash must fail without consuming the approval.
        const badRes = await fetch(`${channel.url}/usp/v0/approvals/resolve`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            idempotency_key: generateUuidV7(),
            resolutions: [
              {
                approval_id: directApproval.id,
                option_id: "approve",
                action_hash:
                  "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
              },
            ],
          }),
        });
        expect(badRes.status).toBe(200);
        const badBody = (await badRes.json()) as { results: Array<{ status: string }> };
        expect(badBody.results[0]?.status).toBe("action_hash_mismatch");
        expect(service.policy.get(directApproval.id)?.status).toBe("pending");

        // Correct action_hash resolves and executes directly in host code with approval_id and NO run_id.
        const computedHash = await computeActionHash("reminders_add", directArgs);
        expect(computedHash).toBe(directApproval.actionHash);

        const okRes = await fetch(`${channel.url}/usp/v0/approvals/resolve`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            idempotency_key: generateUuidV7(),
            resolutions: [
              {
                approval_id: directApproval.id,
                option_id: "approve",
                action_hash: computedHash,
              },
            ],
          }),
        });
        expect(okRes.status).toBe(200);
        const okBody = (await okRes.json()) as { results: Array<{ status: string }> };
        expect(okBody.results[0]?.status).toBe("resolved");

        const toolStarted = await stream.waitForFrame((f) => {
          if (f.event !== "tool.started") return false;
          const d = JSON.parse(f.data) as { approval_id?: string };
          return d.approval_id === directApproval.id;
        }, "direct-host tool.started");
        const toolStartedData = JSON.parse(toolStarted.data) as {
          approval_id?: string;
          run_id?: string;
        };
        expect(toolStartedData.approval_id).toBe(directApproval.id);
        expect(toolStartedData.run_id).toBeUndefined();

        const toolCompleted = await stream.waitForFrame((f) => {
          if (f.event !== "tool.completed") return false;
          const d = JSON.parse(f.data) as { approval_id?: string; status?: string };
          return d.approval_id === directApproval.id && d.status === "ok";
        }, "direct-host tool.completed");
        const toolCompletedData = JSON.parse(toolCompleted.data) as {
          approval_id?: string;
          run_id?: string;
        };
        expect(toolCompletedData.approval_id).toBe(directApproval.id);
        expect(toolCompletedData.run_id).toBeUndefined();
        expect(runnerCalls.length).toBeGreaterThan(0);

        // 2. Retry-grant approval (schedule_create requires Harness ToolExecutionApi)
        const retryArgs = {
          label: "Daily check",
          every_minutes: 60,
          goal: "Check status",
        };
        const retryApproval = service.policy.requestApproval(
          "schedule_create",
          retryArgs,
          'Create recurring schedule "Daily check" (every 60m)',
        );
        channel.syncPendingApprovals();

        const retryRes = await fetch(`${channel.url}/usp/v0/approvals/resolve`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            idempotency_key: generateUuidV7(),
            resolutions: [
              {
                approval_id: retryApproval.id,
                option_id: "approve",
                action_hash: retryApproval.actionHash,
              },
            ],
          }),
        });
        expect(retryRes.status).toBe(200);

        // Wait for the async retry turn to consume the single-use grant and create the schedule.
        await waitFor(() => service.policy.get(retryApproval.id)?.status === "consumed");
        const schedules = await service.listSchedules();
        expect(schedules.some((s) => s.label === "Daily check")).toBe(true);
      } finally {
        stream.close();
      }
    } finally {
      await channel.stop();
      await service.close();
    }
  });

  test("acknowledges Tell escalations ONLY via POST /read (read scope) or POST /approvals/resolve (approve scope), never POST /messages", async () => {
    const dir = await testDirectory();
    const { models, model } = fake([fauxAssistantMessage("Acknowledged text")]);
    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config: AgentConfigSchema.parse({
        channels: {
          tell: {
            enabled: false,
            escalation: { enabled: true, high_delay_minutes: 15, emergency_delay_minutes: 5 },
          },
        },
      }),
    });
    const channel = new UnharnessChannel({ service, bind: "127.0.0.1", port: 0 });
    channel.start();

    try {
      // Mint a send-only token, a read-only token, and a full token.
      const pairToken = async (scopes: Array<"read" | "send" | "approve">) => {
        const minted = await channel.mintPairingCode({ scopes });
        const res = await fetch(`${channel.url}/usp/v0/pair`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            code: minted.code,
            device_name: scopes.join(","),
            credential: "bearer",
          }),
        });
        const body = (await res.json()) as { token: string };
        return body.token;
      };

      const sendToken = await pairToken(["send"]);
      const readToken = await pairToken(["read"]);
      const approveToken = await pairToken(["approve"]);

      // Schedule escalation #1 and send a message with send-only token -> MUST NOT ack!
      await service.scheduleEscalation({
        id: "esc_send_boundary",
        priority: "high",
        title: "Alert 1",
        body: "Needs attention",
        source: "watch:work-a",
        delayMs: 600_000,
      });

      const sendRes = await fetch(`${channel.url}/usp/v0/sessions/main/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${sendToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          idempotency_key: generateUuidV7(),
          text: "Shortcut ping",
        }),
      });
      expect(sendRes.status).toBe(202);
      await waitFor(() => (channel.hub.getSession("main")?.getLastSeq() ?? 0) > 0);

      const afterSend = await service.listEscalations();
      expect(afterSend.some((e) => e.id === "esc_send_boundary" && e.status === "open")).toBe(true);

      // Advance read cursor with read-only token -> MUST acknowledge escalation #1!
      const lastSeq = channel.hub.getSession("main")?.getLastSeq() ?? 1;
      const readRes = await fetch(`${channel.url}/usp/v0/sessions/main/read`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${readToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ seq: lastSeq }),
      });
      expect(readRes.status).toBe(200);

      const afterRead = await service.listEscalations();
      expect(afterRead).toHaveLength(0);

      // Schedule escalation #2 and resolve an approval with approve-only token -> MUST acknowledge!
      await service.scheduleEscalation({
        id: "esc_approve_boundary",
        priority: "emergency",
        title: "Alert 2",
        body: "Critical approval",
        source: "watch:work-a",
        delayMs: 600_000,
      });
      const appr = service.policy.requestApproval(
        "reminders_add",
        { list: "Work", title: "Urgent" },
        'Add reminder in "Work": Urgent',
      );
      channel.syncPendingApprovals();

      const apprRes = await fetch(`${channel.url}/usp/v0/approvals/resolve`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${approveToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          idempotency_key: generateUuidV7(),
          resolutions: [
            {
              approval_id: appr.id,
              option_id: "deny",
              action_hash: appr.actionHash,
            },
          ],
        }),
      });
      expect(apprRes.status).toBe(200);

      const afterApprove = await service.listEscalations();
      expect(afterApprove).toHaveLength(0);
    } finally {
      await channel.stop();
      await service.close();
    }
  });

  test("serves optional static PWA bundle with strict CSP and stores hashed credentials in SQLite", async () => {
    const dir = await testDirectory();
    const staticDir = await testDirectory();
    await mkdir(staticDir, { recursive: true });
    await writeFile(join(staticDir, "index.html"), "<!doctype html><title>Unharness</title>");

    const { models, model } = fake();
    const service = await openService({
      directory: dir,
      buildModels: () => models,
      model,
      config: AgentConfigSchema.parse({ channels: { tell: { enabled: false } } }),
    });
    const channel = new UnharnessChannel({
      service,
      bind: "127.0.0.1",
      port: 0,
      staticDir,
    });
    channel.start();

    try {
      // Unauthenticated liveness probe returns 200 without leaking state.
      const healthRes = await fetch(`${channel.url}/healthz`);
      expect(healthRes.status).toBe(200);
      expect(await healthRes.json()).toEqual({ ok: true });

      // Static root serves index.html with strict CSP headers.
      const indexRes = await fetch(`${channel.url}/`);
      expect(indexRes.status).toBe(200);
      expect(indexRes.headers.get("content-security-policy")).toBe(STRICT_CSP_HEADER);
      expect(await indexRes.text()).toContain("<title>Unharness</title>");

      // Out-of-band CLI pairing code minted via SqlitePairingCodeStore works against the running channel.
      const cliStore = new SqlitePairingCodeStore(service.store.appDb);
      const minted = await cliStore.mint({ scopes: ["read"] });
      const pairRes = await fetch(`${channel.url}/usp/v0/pair`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          code: minted.code,
          device_name: "CLI Paired Phone",
          credential: "bearer",
        }),
      });
      expect(pairRes.status).toBe(200);
      const { device_id, token } = (await pairRes.json()) as { device_id: string; token: string };

      // Verify SQLite never stores the plaintext token, only its 64-char SHA-256 hex digest.
      const row = service.store.appDb
        .prepare("SELECT token_hash FROM usp_devices WHERE device_id = ?")
        .get(device_id) as { token_hash: string } | null;
      expect(row).not.toBeNull();
      expect(row?.token_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row?.token_hash).not.toBe(token);
    } finally {
      await channel.stop();
      await service.close();
    }
  });
});
