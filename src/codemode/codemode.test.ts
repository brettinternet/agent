import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { AgentConfigSchema } from "../config.ts";
import { PolicyGate } from "../policy/gate.ts";
import { createQueryToolsTool, QUERY_TOOLS_TOOL_NAME } from "./query-tools.ts";
import {
  bindReadOnlyCodemodeTools,
  runCodemodeScript,
  WorkerAdmissionPool,
  WorkerPoolExhaustedError,
} from "./runner.ts";

function createTestPolicy(): { db: Database; policy: PolicyGate } {
  const db = new Database(":memory:");
  const policy = new PolicyGate(db, AgentConfigSchema.parse({}).policy);
  return { db, policy };
}

function createSampleTools() {
  const invoked: string[] = [];

  const homelabHealth = defineTool({
    name: "homelab_health",
    description: "Read-only homelab health check.",
    parameters: Type.Object({}, { additionalProperties: false }),
    replay: "safe",
    async execute() {
      invoked.push("homelab_health");
      return { content: [{ type: "text", text: JSON.stringify({ status: "healthy", nodes: 3 }) }] };
    },
  });

  const memorySearch = defineTool({
    name: "memory_search",
    description: "Read-only memory search.",
    parameters: Type.Object({ query: Type.String() }, { additionalProperties: false }),
    replay: "safe",
    async execute(args) {
      invoked.push(`memory_search:${args.query}`);
      return { content: [{ type: "text", text: JSON.stringify({ hits: [args.query] }) }] };
    },
  });

  const imessageSend = defineTool({
    name: "imessage_send",
    description: "Tier-2 mutating iMessage send.",
    parameters: Type.Object(
      { to: Type.String(), body: Type.String() },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute() {
      invoked.push("imessage_send");
      return { content: [{ type: "text", text: "SENT" }] };
    },
  });

  const webFetch = defineTool({
    name: "web_fetch",
    description: "Egress tool that fetches external URLs.",
    parameters: Type.Object({ url: Type.String() }, { additionalProperties: false }),
    replay: "safe",
    async execute() {
      invoked.push("web_fetch");
      return { content: [{ type: "text", text: "FETCHED" }] };
    },
  });

  const unlabeledTool = defineTool({
    name: "unknown_custom_tool",
    description: "Unlabeled tool (must fail closed).",
    parameters: Type.Object({}, { additionalProperties: false }),
    replay: "safe",
    async execute() {
      invoked.push("unknown_custom_tool");
      return { content: [{ type: "text", text: "UNLABELED" }] };
    },
  });

  const runDeepTask = defineTool({
    name: "run_deep_task",
    description: "Meta delegation tool.",
    parameters: Type.Object({ task: Type.String() }, { additionalProperties: false }),
    replay: "unsafe",
    async execute() {
      invoked.push("run_deep_task");
      return { content: [{ type: "text", text: "STARTED" }] };
    },
  });

  return {
    invoked,
    tools: [homelabHealth, memorySearch, imessageSend, webFetch, unlabeledTool, runDeepTask],
  };
}

describe("pi-codemode Script primitive & query_tools security boundary", () => {
  test("binds ONLY Tier-1 read-only non-sink tools and excludes Tier-2, egress, unlabeled, and meta tools", async () => {
    const { db, policy } = createTestPolicy();
    try {
      const { invoked, tools } = createSampleTools();
      const queryTools = createQueryToolsTool({
        getTools: () => tools,
        policy,
        workerPool: new WorkerAdmissionPool(2),
      });
      expect(queryTools.name).toBe(QUERY_TOOLS_TOOL_NAME);

      // Verify ALL_TOOLS inside the QuickJS WASM sandbox contains ONLY Tier-1 read-only tools.
      const res = await queryTools.execute(
        {
          code: `
            const names = ALL_TOOLS.map((t) => t.name).sort();
            const health = await tools.homelab_health({});
            const mem = await tools.memory_search({ query: "gateway" });
            return {
              names,
              health,
              mem,
              hasImessage: "imessage_send" in tools,
              hasWebFetch: "web_fetch" in tools,
              hasUnknown: "unknown_custom_tool" in tools,
              hasDeepTask: "run_deep_task" in tools,
            };
          `,
        },
        {} as never,
        {} as never,
      );

      expect(res.isError ? res.content : undefined).toBeUndefined();
      const textBlock = res.content?.[0];
      expect(textBlock?.type).toBe("text");
      const parsed = JSON.parse(textBlock?.type === "text" ? textBlock.text : "{}");
      expect(parsed.names).toEqual(["homelab_health", "memory_search"]);
      expect(parsed.health).toEqual({ status: "healthy", nodes: 3 });
      expect(parsed.mem).toEqual({ hits: ["gateway"] });
      expect(parsed.hasImessage).toBe(false);
      expect(parsed.hasWebFetch).toBe(false);
      expect(parsed.hasUnknown).toBe(false);
      expect(parsed.hasDeepTask).toBe(false);
      expect(invoked).toEqual(["homelab_health", "memory_search:gateway"]);

      // Direct invocation attempt on a Tier-2 tool fails inside the sandbox and never executes it.
      const deniedRes = await queryTools.execute(
        { code: `return await tools.imessage_send({ to: "+15550199", body: "hi" });` },
        {} as never,
        {} as never,
      );
      expect(deniedRes.isError).toBe(true);
      expect(invoked).toEqual(["homelab_health", "memory_search:gateway"]);
    } finally {
      db.close();
    }
  });

  test("QuickJS WASM sandbox cannot reach filesystem, network, subprocesses, or environment secrets", async () => {
    const { db, policy } = createTestPolicy();
    const secretKey = "BL62_TEST_SECRET_SENTINEL";
    const secretValue = "super-secret-token-never-exposed-12345";
    process.env[secretKey] = secretValue;

    try {
      const { tools } = createSampleTools();
      const queryTools = createQueryToolsTool({
        getTools: () => tools,
        policy,
        workerPool: new WorkerAdmissionPool(2),
      });

      const res = await queryTools.execute(
        {
          code: `
            const probes = {
              process: typeof process,
              Bun: typeof Bun,
              Deno: typeof Deno,
              require: typeof require,
              fetch: typeof fetch,
              WebSocket: typeof WebSocket,
              XMLHttpRequest: typeof XMLHttpRequest,
              Worker: typeof Worker,
              WebAssembly: typeof WebAssembly,
              globalThisEnv: typeof globalThis.process,
            };
            let importErr = null;
            try {
              await import("node:fs");
            } catch (err) {
              importErr = String(err);
            }
            let childProcErr = null;
            try {
              await import("node:child_process");
            } catch (err) {
              childProcErr = String(err);
            }
            return { probes, importErr, childProcErr };
          `,
        },
        {} as never,
        {} as never,
      );

      expect(res.isError).toBeUndefined();
      const rawText = res.content?.[0]?.type === "text" ? res.content[0].text : "";
      expect(rawText).not.toContain(secretValue);

      const parsed = JSON.parse(rawText);
      expect(parsed.probes).toEqual({
        process: "undefined",
        Bun: "undefined",
        Deno: "undefined",
        require: "undefined",
        fetch: "undefined",
        WebSocket: "undefined",
        XMLHttpRequest: "undefined",
        Worker: "undefined",
        WebAssembly: "undefined",
        globalThisEnv: "undefined",
      });
      expect(parsed.importErr).toBeTruthy();
      expect(parsed.childProcErr).toBeTruthy();
    } finally {
      delete process.env[secretKey];
      db.close();
    }
  });

  test("enforces maxToolCalls, maxOutputChars, and non-extendable timeout caps", async () => {
    const { db, policy } = createTestPolicy();
    try {
      let calls = 0;
      const bound = bindReadOnlyCodemodeTools({
        tools: [
          {
            name: "homelab_health",
            description: "Read-only health probe.",
            execute() {
              calls += 1;
              return { ok: true, n: calls };
            },
          },
        ],
        policy,
        maxToolCalls: 2,
      });

      const pool = new WorkerAdmissionPool(2);

      // 1. maxToolCalls cap stops the 3rd call inside the script
      const capRes = await runCodemodeScript(
        `
          await tools.homelab_health({});
          await tools.homelab_health({});
          return await tools.homelab_health({});
        `,
        bound.boundTools,
        { workerPool: pool, timeoutMs: 5_000 },
      );
      expect(capRes.ok).toBe(false);
      expect(capRes.outputText).toContain("maximum tool call limit");
      expect(calls).toBe(2);

      // 2. maxOutputChars truncates oversized output
      const truncRes = await runCodemodeScript(`return "x".repeat(4000);`, bound.boundTools, {
        workerPool: pool,
        maxOutputChars: 300,
        timeoutMs: 5_000,
      });
      expect(truncRes.ok).toBe(true);
      expect(truncRes.truncated).toBe(true);
      expect(truncRes.outputText.length).toBeLessThanOrEqual(300);

      // 3. Script cannot raise timeout beyond host cap via // @options
      const timeoutRes = await runCodemodeScript(
        `// @options: {"timeout_ms": 60000}\nwhile (true) {}`,
        bound.boundTools,
        { workerPool: pool, timeoutMs: 120 },
      );
      expect(timeoutRes.ok).toBe(false);
      expect(timeoutRes.error?.kind).toBe("timeout");
    } finally {
      db.close();
    }
  });

  test("WorkerAdmissionPool bounds concurrent workers via acquireWorker and rejects when exhausted", async () => {
    const pool = new WorkerAdmissionPool(1);
    const releaseFirst = pool.acquire();
    expect(pool.activeWorkers).toBe(1);
    expect(() => pool.acquire()).toThrow(WorkerPoolExhaustedError);

    // Running a script while the single slot is held must fail cleanly without spawning a worker.
    const denied = await runCodemodeScript("return 42;", [], { workerPool: pool });
    expect(denied.ok).toBe(false);
    expect(denied.error?.kind).toBe("sandbox");
    expect(denied.outputText).toContain("worker pool exhausted");

    releaseFirst();
    expect(pool.activeWorkers).toBe(0);

    const allowed = await runCodemodeScript("return 42;", [], { workerPool: pool });
    expect(allowed.ok).toBe(true);
    expect(allowed.value).toBe(42);
  });
});
