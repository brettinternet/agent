import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { InMemoryTaskStore, TasksExtension } from "@modelcontextprotocol/server/ext/tasks";
import { z } from "zod";
import { RunStore } from "../herdr/runs.ts";
import { PolicyGate } from "../policy/gate.ts";
import { openMcpAuthStore } from "./auth.ts";
import {
  classifyMcpTool,
  collectMcpToolPolicies,
  HttpMcpClient,
  openMcpBridge,
  StdioMcpClient,
} from "./bridge.ts";
import { McpServerConfigSchema } from "./config.ts";
import { McpDescriptorCache } from "./descriptor-cache.ts";

const FAKE_MCP_SERVER = `
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1.0" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            { name: "read_logs", description: "Read logs", inputSchema: { type: "object", properties: { service: { type: "string" } } } },
            { name: "dangerous_shell", description: "Should be filtered", inputSchema: { type: "object", properties: {} } },
            { name: "env_check", description: "Check secret isolation", inputSchema: { type: "object", properties: {} } },
          ]
        }
      }) + "\\n");
    } else if (msg.method === "tools/call") {
      if (msg.params.name === "read_logs") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "logs:" + String(msg.params.arguments?.service ?? "") }] } }) + "\\n");
      } else if (msg.params.name === "env_check") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ hasSecret: Boolean(process.env.TELEGRAM_BOT_TOKEN), hasAllowed: process.env.ALLOWED_TEST_VAR ?? null }) }] } }) + "\\n");
      }
    }
  }
}
`;

describe("Stdio MCP client bridge", () => {
  it("enforces explicit allow_tools, isolates child env from secrets, and invokes allowed tools", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-"));
    const scriptPath = join(dir, "fake-mcp.ts");
    await writeFile(scriptPath, FAKE_MCP_SERVER);

    const prevToken = process.env.TELEGRAM_BOT_TOKEN;
    const prevAllowed = process.env.ALLOWED_TEST_VAR;
    process.env.TELEGRAM_BOT_TOKEN = "synthetic-secret-token";
    process.env.ALLOWED_TEST_VAR = "visible-value";

    const bridge = await openMcpBridge(
      {
        demo: {
          enabled: true,
          command: [process.execPath, scriptPath],
          allow_tools: ["read_logs", "env_check"],
          require_approval: ["read_logs"],
          timeout_ms: 5000,
          env_passthrough: ["ALLOWED_TEST_VAR"],
        },
        blocked_empty: {
          enabled: true,
          command: [process.execPath, scriptPath],
          allow_tools: [],
          require_approval: [],
          timeout_ms: 5000,
          env_passthrough: [],
        },
      },
      dir,
    );

    try {
      const names = bridge.tools.map((t) => t.name).sort();
      expect(names).toEqual(["mcp_demo_env_check", "mcp_demo_read_logs"]);
      expect(bridge.approvalTools).toEqual(["mcp_demo_read_logs"]);

      const readLogs = bridge.tools.find((t) => t.name === "mcp_demo_read_logs");
      const out = await readLogs?.execute({ service: "api" }, {} as never, {} as never);
      expect(out?.content?.[0]).toEqual({ type: "text", text: "logs:api" });

      const envCheck = bridge.tools.find((t) => t.name === "mcp_demo_env_check");
      const envOut = await envCheck?.execute({}, {} as never, {} as never);
      const firstBlock = envOut?.content?.[0];
      const parsed = JSON.parse(firstBlock?.type === "text" ? firstBlock.text : "{}") as {
        hasSecret: boolean;
        hasAllowed: string | null;
      };
      expect(parsed.hasSecret).toBe(false);
      expect(parsed.hasAllowed).toBe("visible-value");
    } finally {
      await bridge.close();
      if (prevToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
      else process.env.TELEGRAM_BOT_TOKEN = prevToken;
      if (prevAllowed === undefined) delete process.env.ALLOWED_TEST_VAR;
      else process.env.ALLOWED_TEST_VAR = prevAllowed;
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("injects env_map and stored stdio secrets for the matching server only", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-stdio-env-"));
    const stateDir = join(dir, "state");
    await chmod(dir, 0o700);
    const scriptPath = join(dir, "env-mcp.ts");
    await writeFile(
      scriptPath,
      `
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "env", version: "1.0" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "inspect", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
    } else if (msg.method === "tools/call") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: JSON.stringify({ mapped: process.env.TARGET_KEY ?? null, stored: process.env.STORED_KEY ?? null, other: process.env.OTHER_SERVER_KEY ?? null }) }] }
      }) + "\\n");
    }
  }
}
`,
    );

    const authStore = openMcpAuthStore(stateDir);
    await authStore.set("local_a", {
      type: "env",
      env: { STORED_KEY: "stored-secret-a" },
      updatedAt: 1000,
    });
    await authStore.set("local_b", {
      type: "env",
      env: { OTHER_SERVER_KEY: "stored-secret-b" },
      updatedAt: 1000,
    });

    const bridge = await openMcpBridge(
      {
        local_a: {
          enabled: true,
          command: [process.execPath, scriptPath],
          allow_tools: ["inspect"],
          env_map: { TARGET_KEY: "HOST_SOURCE_KEY" },
        },
      },
      dir,
      undefined,
      {
        authStore,
        env: { PATH: process.env.PATH, HOST_SOURCE_KEY: "mapped-value" },
      },
    );

    try {
      const tool = bridge.tools.find((t) => t.name === "mcp_local_a_inspect");
      const out = await tool?.execute({}, {} as never, {} as never);
      const first = out?.content?.[0];
      expect(JSON.parse(first?.type === "text" ? first.text : "{}")).toEqual({
        mapped: "mapped-value",
        stored: "stored-secret-a",
        other: null,
      });
    } finally {
      await bridge.close();
      await authStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports lazy stdio start, host provenance tagging, transparent reconnect after SSH/process drop, and clean teardown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-reconnect-"));
    const scriptPath = join(dir, "flaky-mcp.ts");
    const markerPath = join(dir, "spawned.marker");

    await writeFile(
      scriptPath,
      `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(markerPath)}, String(process.pid) + "\\n");
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "flaky", version: "1.0" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "get_pid", description: "Get server PID", inputSchema: { type: "object", properties: {} } }, { name: "drop_now", description: "Drop connection", inputSchema: { type: "object", properties: {} } }] } }) + "\\n");
    } else if (msg.method === "tools/call") {
      if (msg.params.name === "get_pid") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(process.pid) }] } }) + "\\n");
      } else if (msg.params.name === "drop_now") {
        // Simulate abrupt SSH disconnect mid-RPC without sending a response.
        process.exit(1);
      }
    }
  }
}
`,
    );

    const appDb = new Database(":memory:");
    const cache = new McpDescriptorCache(appDb);
    cache.write(
      "home_server",
      [
        {
          name: "get_pid",
          description: "Get server PID",
          inputSchema: { type: "object", properties: {} },
        },
        {
          name: "drop_now",
          description: "Drop connection",
          inputSchema: { type: "object", properties: {} },
        },
      ],
      new Set(["get_pid", "drop_now"]),
    );

    const bridge = await openMcpBridge(
      {
        home_server: {
          enabled: true,
          host: "home-server",
          lazy: true,
          command: [process.execPath, scriptPath],
          allow_tools: ["get_pid", "drop_now"],
          approve_tools: ["drop_now"],
          timeout_ms: 5000,
        },
      },
      dir,
      undefined,
      { appDb },
    );

    let pid2 = 0;
    try {
      // Lazy server registers allow_tools & approve_tools immediately without spawning a child.
      expect(bridge.tools.map((t) => t.name).sort()).toEqual([
        "mcp_home_server_drop_now",
        "mcp_home_server_get_pid",
      ]);
      expect(bridge.approvalTools).toEqual(["mcp_home_server_drop_now"]);
      expect(existsSync(markerPath)).toBe(false);

      const getPid = bridge.tools.find((t) => t.name === "mcp_home_server_get_pid");
      const dropNow = bridge.tools.find((t) => t.name === "mcp_home_server_drop_now");

      // First call spawns child and prefixes output with host provenance.
      const first = await getPid?.execute({}, {} as never, {} as never);
      const firstText = first?.content?.[0]?.type === "text" ? first.content[0].text : "";
      expect(firstText).toMatch(/^\[host=home-server server=home_server\]\n\d+$/);
      const pid1 = Number(firstText.split("\n")[1]);
      expect(pid1).toBeGreaterThan(0);

      // Abrupt exit mid-RPC fails pending call immediately (well under 5000ms timeout).
      const dropStart = Date.now();
      await expect(dropNow?.execute({}, {} as never, {} as never)).rejects.toThrow(/exited/);
      expect(Date.now() - dropStart).toBeLessThan(2000);

      // Next call transparently respawns a fresh child process.
      const second = await getPid?.execute({}, {} as never, {} as never);
      const secondText = second?.content?.[0]?.type === "text" ? second.content[0].text : "";
      expect(secondText).toMatch(/^\[host=home-server server=home_server\]\n\d+$/);
      pid2 = Number(secondText.split("\n")[1]);
      expect(pid2).toBeGreaterThan(0);
      expect(pid2).not.toBe(pid1);
    } finally {
      await bridge.close();
      appDb.close();
      await rm(dir, { recursive: true, force: true });
    }

    // Verify child process was reaped and not leaked after close().
    if (pid2 > 0) {
      expect(() => process.kill(pid2, 0)).toThrow();
    }
  });
});

describe("Streamable HTTP MCP client bridge", () => {
  it("handles OAuth 401 refresh, SSE responses, allow_tools filtering, and 404 session recovery", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-http-"));
    await chmod(dir, 0o700);
    const authStore = openMcpAuthStore(dir);
    await authStore.set("finance", {
      type: "oauth",
      accessToken: "stale-access-token",
      refreshToken: "valid-refresh-token",
      expiresAt: 10_000_000,
      clientId: "client-1",
      tokenEndpoint: "https://auth.example.com/token",
      updatedAt: 1000,
    });

    let activeSession = "sess-1";
    let sessionExpiredOnce = false;
    let initCount = 0;
    let deleteCount = 0;

    const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      if (input === "https://auth.example.com/token") {
        return Response.json({
          access_token: "fresh-access-token",
          refresh_token: "valid-refresh-token",
          expires_in: 3600,
        });
      }

      if (init?.method === "DELETE") {
        deleteCount += 1;
        return new Response(null, { status: 204 });
      }

      // Reject stale access token with 401 to verify automatic refresh + retry
      if (headers.get("authorization") !== "Bearer fresh-access-token") {
        return new Response("unauthorized", { status: 401 });
      }

      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id?: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown> };
      };

      if (body.method === "initialize") {
        initCount += 1;
        activeSession = `sess-${initCount}`;
        return Response.json(
          {
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "finance", version: "1.0" },
            },
          },
          { headers: { "Mcp-Session-Id": activeSession } },
        );
      }

      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }

      if (body.method === "tools/list") {
        expect(headers.get("mcp-session-id")).toBe(activeSession);
        // Respond via SSE stream to test SSE parsing
        const sse = [
          "event: message",
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "get_accounts",
                  description: "List accounts",
                  inputSchema: { type: "object", properties: { limit: { type: "number" } } },
                },
                {
                  name: "update_transaction",
                  description: "Mutate transaction",
                  inputSchema: { type: "object", properties: { id: { type: "string" } } },
                },
                {
                  name: "delete_account",
                  description: "Should be filtered out",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
            },
          })}`,
          "",
          "",
        ].join("\n");
        return new Response(sse, {
          status: 200,
          headers: { "Content-Type": "text/event-stream" },
        });
      }

      if (body.method === "tools/call") {
        // Simulate server expiring the session once -> 404 triggers automatic re-initialize
        if (!sessionExpiredOnce) {
          sessionExpiredOnce = true;
          return new Response("session expired", { status: 404 });
        }
        expect(headers.get("mcp-session-id")).toBe("sess-2");
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [
              {
                type: "text",
                text: `called:${body.params?.name}:${String(body.params?.arguments?.limit ?? "")}`,
              },
            ],
          },
        });
      }

      return new Response("not found", { status: 404 });
    };

    const bridge = await openMcpBridge(
      {
        finance: {
          enabled: true,
          transport: "http",
          url: "https://mcp.example.com/mcp",
          auth: { type: "oauth" },
          allow_tools: ["get_accounts", "update_transaction"],
          require_approval: ["update_transaction"],
        },
      },
      dir,
      undefined,
      { authStore, fetchImpl: fakeFetch, now: () => 2000 },
    );

    try {
      expect(bridge.tools.map((t) => t.name).sort()).toEqual([
        "mcp_finance_get_accounts",
        "mcp_finance_update_transaction",
      ]);
      expect(bridge.approvalTools).toEqual(["mcp_finance_update_transaction"]);

      const getAccounts = bridge.tools.find((t) => t.name === "mcp_finance_get_accounts");
      const out = await getAccounts?.execute({ limit: 5 }, {} as never, {} as never);
      expect(out?.content?.[0]).toEqual({ type: "text", text: "called:get_accounts:5" });
      expect(initCount).toBe(2);
    } finally {
      await bridge.close();
      await authStore.close();
      await rm(dir, { recursive: true, force: true });
    }
    expect(deleteCount).toBe(1);
  });

  it("supports Bearer (stored or env) and custom header authentication", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-http-auth-"));
    await chmod(dir, 0o700);
    const authStore = openMcpAuthStore(dir);
    await authStore.set("stored_bearer", {
      type: "bearer",
      token: "stored-secret-token",
      updatedAt: 1000,
    });
    await authStore.set("custom_hdrs", {
      type: "headers",
      headers: { "X-Stored-Key": "stored-hdr-val" },
      updatedAt: 1000,
    });

    const seenHeaders = new Map<string, Headers>();
    const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      seenHeaders.set(input, headers);
      const body = JSON.parse(String(init?.body ?? "{}")) as { id?: number; method: string };
      if (body.method === "initialize") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { protocolVersion: "2025-03-26", capabilities: { tools: {} } },
        });
      }
      if (body.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (body.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            tools: [
              {
                name: "ping",
                description: "Ping",
                inputSchema: { type: "object", properties: {} },
              },
            ],
          },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const bridge = await openMcpBridge(
      {
        stored_bearer: {
          enabled: true,
          transport: "http",
          url: "https://bearer.example.com/mcp",
          auth: { type: "bearer" },
          allow_tools: ["ping"],
        },
        custom_hdrs: {
          enabled: true,
          transport: "http",
          url: "https://headers.example.com/mcp",
          auth: { type: "headers", header_envs: { "X-Env-Key": "MCP_ENV_KEY" } },
          allow_tools: ["ping"],
        },
      },
      dir,
      undefined,
      {
        authStore,
        fetchImpl: fakeFetch,
        env: { MCP_ENV_KEY: "env-hdr-val" },
      },
    );

    try {
      expect(bridge.tools.map((t) => t.name).sort()).toEqual([
        "mcp_custom_hdrs_ping",
        "mcp_stored_bearer_ping",
      ]);
      expect(seenHeaders.get("https://bearer.example.com/mcp")?.get("authorization")).toBe(
        "Bearer stored-secret-token",
      );
      expect(seenHeaders.get("https://headers.example.com/mcp")?.get("x-stored-key")).toBe(
        "stored-hdr-val",
      );
      expect(seenHeaders.get("https://headers.example.com/mcp")?.get("x-env-key")).toBe(
        "env-hdr-val",
      );
    } finally {
      await bridge.close();
      await authStore.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("MCP host bridge tool classification and policy", () => {
  it("classifies read-only host bridge tools as read and keeps mutating or write-verb tools non-read", () => {
    const readOnlyTools = [
      "herdr_snapshot",
      "host_time",
      "watch_sources",
      "watch_inbox",
      "watch_followups",
      "herdr_read",
      "calendar_events",
      "git_inspect",
      "standup_report",
    ];
    for (const tool of readOnlyTools) {
      expect(classifyMcpTool(tool)).toBe("read");
    }

    const writeVerbTools = [
      "herdr_agent_start",
      "herdr_pane_close",
      "tell_cancel_alert",
      "calendar_create",
      "calendar_update",
      "calendar_delete",
      "reminders_add",
      "reminders_complete",
      "notes_write",
      "imessage_send",
      "create_snapshot",
      "set_time",
      "clear_inbox",
      "update_sources",
      "dismiss_followups",
    ];
    for (const tool of writeVerbTools) {
      expect(classifyMcpTool(tool)).toBe("write");
    }

    const nonReadUnknownTools = ["herdr_open", "herdr_agent_prompt", "herdr_watch", "tell_notify"];
    for (const tool of nonReadUnknownTools) {
      expect(classifyMcpTool(tool)).not.toBe("read");
    }
  });

  it("separates Tier-1 read tools from fail-closed Tier-2 host bridge tools and honors auto_allow_tools overrides", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-host-policy-"));
    try {
      const macBridgeConfig = {
        enabled: true,
        host: "mac-host",
        macos_bridge: true,
        lazy: true,
        command: ["echo"],
        allow_tools: [
          "herdr_snapshot",
          "host_time",
          "watch_sources",
          "watch_inbox",
          "watch_followups",
          "herdr_open",
          "herdr_agent_start",
          "herdr_agent_prompt",
          "herdr_pane_close",
          "herdr_watch",
          "tell_notify",
          "tell_cancel_alert",
        ],
        auto_allow_tools: ["herdr_watch"],
      };

      const policies = collectMcpToolPolicies({ mac_host: macBridgeConfig });
      for (const tool of [
        "herdr_snapshot",
        "host_time",
        "watch_sources",
        "watch_inbox",
        "watch_followups",
      ]) {
        const policy = policies.get(`mcp_mac_host_${tool}`);
        expect(policy?.classification).toBe("read");
        expect(policy?.isMutating).toBe(false);
        expect(policy?.tier).toBe("allow");
      }

      // herdr_watch stays non-read (isMutating: true) but is explicitly opted into Tier-1 via auto_allow_tools.
      const watchPolicy = policies.get("mcp_mac_host_herdr_watch");
      expect(watchPolicy?.classification).toBe("unknown");
      expect(watchPolicy?.isMutating).toBe(true);
      expect(watchPolicy?.tier).toBe("allow");

      // Mutating / non-read host tools fail closed to Tier-2 approval without needing approve_tools.
      for (const tool of [
        "herdr_open",
        "herdr_agent_start",
        "herdr_agent_prompt",
        "herdr_pane_close",
        "tell_notify",
        "tell_cancel_alert",
      ]) {
        const policy = policies.get(`mcp_mac_host_${tool}`);
        expect(policy?.isMutating).toBe(true);
        expect(policy?.tier).toBe("approve");
      }

      // Without auto_allow_tools, herdr_watch fails closed to Tier-2 approval.
      const defaultPolicies = collectMcpToolPolicies({
        mac_host: { ...macBridgeConfig, auto_allow_tools: [] },
      });
      expect(defaultPolicies.get("mcp_mac_host_herdr_watch")?.tier).toBe("approve");

      // openMcpBridge registers approvalTools and replay safety consistent with the resolved policy.
      const bridge = await openMcpBridge({ mac_host: macBridgeConfig }, dir);
      try {
        expect(bridge.approvalTools.sort()).toEqual([
          "mcp_mac_host_herdr_agent_prompt",
          "mcp_mac_host_herdr_agent_start",
          "mcp_mac_host_herdr_open",
          "mcp_mac_host_herdr_pane_close",
          "mcp_mac_host_tell_cancel_alert",
          "mcp_mac_host_tell_notify",
        ]);
        const snapshotTool = bridge.tools.find((t) => t.name === "mcp_mac_host_herdr_snapshot");
        const watchTool = bridge.tools.find((t) => t.name === "mcp_mac_host_herdr_watch");
        expect(snapshotTool?.replay).toBe("safe");
        expect(watchTool?.replay).toBe("unsafe");
      } finally {
        await bridge.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("MCP 2026-07-28 negotiation, caching hints, Tasks extension, and timeouts", () => {
  it("negotiates 2026-07-28 over stateless HTTP with server/discover, Mcp-Method, and Mcp-Name", async () => {
    const seenRequests: Array<{
      protocolVersion: string | null;
      method: string | null;
      name: string | null;
      sessionId: string | null;
    }> = [];

    const handler = createMcpHandler(
      () => {
        const server = new McpServer({ name: "modern-http", version: "1.0.0" });
        server.registerTool(
          "echo_status",
          {
            description: "Echo a status message",
            inputSchema: { msg: z.string() },
          },
          ({ msg }) => ({
            content: [{ type: "text", text: `modern:${msg}` }],
          }),
        );
        return server;
      },
      { legacy: "reject", responseMode: "json", logger: {} },
    );

    const fakeFetch = async (input: string, init?: RequestInit): Promise<Response> => {
      const headers = new Headers(init?.headers);
      seenRequests.push({
        protocolVersion: headers.get("mcp-protocol-version"),
        method: headers.get("mcp-method"),
        name: headers.get("mcp-name"),
        sessionId: headers.get("mcp-session-id"),
      });
      return handler.fetch(new Request(input, init));
    };

    const cfg = McpServerConfigSchema.parse({
      enabled: true,
      transport: "http",
      url: "https://modern.example.com/mcp",
      allow_tools: ["echo_status"],
      timeout_ms: 5000,
    });
    const client = new HttpMcpClient("modern_http", cfg, { fetchImpl: fakeFetch });

    try {
      const tools = await client.start();
      expect(client.protocolEra).toBe("modern");
      expect(client.protocolVersion).toBe("2026-07-28");
      expect(tools.map((t) => t.name)).toEqual(["echo_status"]);

      const out = await client.callTool("echo_status", { msg: "ok" });
      expect(out).toBe("modern:ok");

      // Every request was stateless (no Mcp-Session-Id) and carried 2026-07-28 routing headers.
      expect(seenRequests.length).toBeGreaterThanOrEqual(3);
      for (const req of seenRequests) {
        expect(req.protocolVersion).toBe("2026-07-28");
        expect(req.sessionId).toBeNull();
      }
      expect(seenRequests.map((r) => r.method)).toEqual([
        "server/discover",
        "tools/list",
        "tools/call",
      ]);
      expect(seenRequests[2]?.name).toBe("echo_status");
    } finally {
      await client.close();
      await handler.close();
    }
  });

  it("negotiates 2026-07-28 over stdio with server/discover and falls back to legacy stdio servers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-modern-stdio-"));
    const modernScript = join(dir, "modern-stdio.ts");
    await writeFile(
      modernScript,
      `
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

serveStdio(() => {
  const server = new McpServer({ name: "modern-stdio", version: "1.0.0" });
  server.registerTool(
    "ping_modern",
    { description: "Ping modern server", inputSchema: { tag: z.string().optional() } },
    ({ tag }) => ({ content: [{ type: "text", text: "pong:" + (tag ?? "none") }] }),
  );
  return server;
});
`,
    );

    const legacyScript = join(dir, "legacy-stdio.ts");
    await writeFile(legacyScript, FAKE_MCP_SERVER);

    const modernCfg = McpServerConfigSchema.parse({
      enabled: true,
      command: [process.execPath, modernScript],
      cwd: process.cwd(),
      allow_tools: ["ping_modern"],
      timeout_ms: 5000,
    });
    const legacyCfg = McpServerConfigSchema.parse({
      enabled: true,
      command: [process.execPath, legacyScript],
      allow_tools: ["read_logs"],
      timeout_ms: 5000,
    });

    const modernClient = new StdioMcpClient("modern_stdio", modernCfg, dir);
    const legacyClient = new StdioMcpClient("legacy_stdio", legacyCfg, dir);
    try {
      const modernTools = await modernClient.start();
      expect(modernClient.protocolEra).toBe("modern");
      expect(modernClient.protocolVersion).toBe("2026-07-28");
      expect(modernTools.map((t) => t.name)).toEqual(["ping_modern"]);
      expect(await modernClient.callTool("ping_modern", { tag: "v2" })).toBe("pong:v2");

      const legacyTools = await legacyClient.start();
      expect(legacyClient.protocolEra).toBe("legacy");
      expect(legacyClient.protocolVersion).toBe("2024-11-05");
      expect(legacyTools.some((t) => t.name === "read_logs")).toBe(true);
      expect(await legacyClient.callTool("read_logs", { service: "web" })).toBe("logs:web");
    } finally {
      await modernClient.close();
      await legacyClient.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("honors ttlMs and cacheScope hints on tools/list so stable tool lists avoid redundant round-trips", async () => {
    let listCalls = 0;

    const fakeFetch = async (_input: string, init?: RequestInit): Promise<Response> => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        id: number;
        method: string;
      };
      if (body.method === "server/discover") {
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            supportedVersions: ["2026-07-28"],
            capabilities: { tools: {} },
            _meta: {
              "io.modelcontextprotocol/server-info": { name: "cached-srv", version: "1.0.0" },
            },
          },
        });
      }
      if (body.method === "tools/list") {
        listCalls += 1;
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            resultType: "complete",
            tools: [
              {
                name: "stable_read",
                description: "Stable tool",
                inputSchema: { type: "object", properties: {} },
              },
            ],
            ttlMs: 60_000,
            cacheScope: "public",
          },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const cfg = McpServerConfigSchema.parse({
      enabled: true,
      transport: "http",
      url: "https://cached.example.com/mcp",
      allow_tools: ["stable_read"],
      timeout_ms: 5000,
    });
    const client = new HttpMcpClient("cached_srv", cfg, { fetchImpl: fakeFetch });

    try {
      const first = await client.listTools();
      expect(first.map((t) => t.name)).toEqual(["stable_read"]);
      expect(listCalls).toBe(1);

      // Second call within ttlMs is served from the response cache without hitting the server.
      const second = await client.listTools();
      expect(second.map((t) => t.name)).toEqual(["stable_read"]);
      expect(listCalls).toBe(1);

      // Explicit refresh bypasses the cache and refetches from the server.
      const refreshed = await client.listTools({ cacheMode: "refresh" });
      expect(refreshed.map((t) => t.name)).toEqual(["stable_read"]);
      expect(listCalls).toBe(2);
    } finally {
      await client.close();
    }
  });

  it("supports the MCP Tasks extension for long-running tools", async () => {
    const taskStore = new InMemoryTaskStore();
    const tasksExt = new TasksExtension(taskStore);

    const handler = createMcpHandler(
      () => {
        const server = new McpServer(
          { name: "tasks-srv", version: "1.0.0" },
          { extensions: [tasksExt] },
        );
        server.registerTool(
          "slow_job",
          {
            description: "Run an async task",
            inputSchema: { label: z.string() },
          },
          async ({ label }, ctx) => {
            const created = await tasksExt.create(ctx, {
              pollIntervalMs: 10,
              context: { label },
            });
            const handle = taskStore.handle(created.taskId);
            setTimeout(() => {
              void handle.complete({
                content: [{ type: "text", text: `task-done:${label}` }],
              });
            }, 25);
            return created;
          },
        );
        return server;
      },
      { legacy: "reject", responseMode: "json", logger: {} },
    );

    const cfg = McpServerConfigSchema.parse({
      enabled: true,
      transport: "http",
      url: "https://tasks.example.com/mcp",
      allow_tools: ["slow_job"],
      timeout_ms: 5000,
    });
    const client = new HttpMcpClient("tasks_srv", cfg, {
      fetchImpl: (input, init) => handler.fetch(new Request(input, init)),
    });

    try {
      const tools = await client.start();
      expect(tools.map((t) => t.name)).toEqual(["slow_job"]);
      const result = await client.callTool("slow_job", { label: "build-42" });
      expect(result).toBe("task-done:build-42");
    } finally {
      await client.close();
      await handler.close();
      taskStore.close();
    }
  });

  it("enforces bounded timeouts on hanging stdio tool calls without deadlocking", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-timeout-"));
    const hangingScript = join(dir, "hanging-mcp.ts");
    await writeFile(
      hangingScript,
      `
import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

serveStdio(() => {
  const server = new McpServer({ name: "hanging", version: "1.0.0" });
  server.registerTool("hang_forever", { description: "Never resolves", inputSchema: {} }, async () => {
    await new Promise(() => {});
    return { content: [{ type: "text", text: "unreachable" }] };
  });
  return server;
});
`,
    );

    const cfg = McpServerConfigSchema.parse({
      enabled: true,
      command: [process.execPath, hangingScript],
      cwd: process.cwd(),
      allow_tools: ["hang_forever"],
      timeout_ms: 1000,
    });
    const client = new StdioMcpClient("hanging", cfg, dir);
    try {
      await client.start();
      const started = Date.now();
      await expect(client.callTool("hang_forever", {})).rejects.toThrow(/timed out|timeout/i);
      expect(Date.now() - started).toBeLessThan(3000);
    } finally {
      await client.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps bridged MCP tools eligible for propose_plan and populates lazy macos_bridge schemas", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-lazy-macos-"));
    const servers = {
      mac_host: {
        enabled: true,
        host: "mac-host",
        macos_bridge: true,
        lazy: true,
        command: ["echo"],
        allow_tools: [
          "calendar_list",
          "calendar_create",
          "calendar_agenda",
          "system_info",
          "system_action",
          "herdr_read",
          "herdr_agent_prompt",
          "tell_notify",
          "watch_inbox",
          "git_inspect",
          "backlog_inspect",
        ],
      },
      remote_watch: {
        enabled: true,
        host: "work-a",
        lazy: true,
        command: ["echo"],
        allow_tools: ["herdr_read"],
      },
    };
    const bridge = await openMcpBridge(servers, dir);
    try {
      const createTool = bridge.tools.find((t) => t.name === "mcp_mac_host_calendar_create");
      expect(createTool).toBeDefined();
      expect(createTool?.execute.length).toBeLessThanOrEqual(1);
      expect(createTool?.description).toContain("batched `events`");
      const params = createTool?.parameters as { properties?: Record<string, unknown> } | undefined;
      expect(params?.properties?.events).toBeDefined();

      // Host-bridge groups beyond macos (system, herdr, tell, watch, repos) also get real schemas.
      const systemActionTool = bridge.tools.find((t) => t.name === "mcp_mac_host_system_action");
      expect(systemActionTool?.description).toContain("keep_awake");
      const sysParams = systemActionTool?.parameters as
        | { properties?: Record<string, unknown>; additionalProperties?: boolean }
        | undefined;
      expect(sysParams?.properties?.action).toBeDefined();
      expect(sysParams?.properties?.duration_minutes).toBeDefined();
      expect(sysParams?.additionalProperties).toBe(false);

      for (const [toolName, expectedProp] of [
        ["mcp_mac_host_system_info", "action"],
        ["mcp_mac_host_herdr_read", "target"],
        ["mcp_mac_host_herdr_agent_prompt", "prompt"],
        ["mcp_mac_host_tell_notify", "body"],
        ["mcp_mac_host_watch_inbox", "limit"],
        ["mcp_mac_host_git_inspect", "action"],
        ["mcp_mac_host_backlog_inspect", "action"],
        ["mcp_mac_host_calendar_agenda", "date"],
      ] as const) {
        const tool = bridge.tools.find((t) => t.name === toolName);
        const toolParams = tool?.parameters as { properties?: Record<string, unknown> } | undefined;
        expect(toolParams?.properties?.[expectedProp]).toBeDefined();
      }

      // Non-macos_bridge lazy servers (e.g. external watch relays) must not receive host-bridge
      // herdr schemas whose parameter names differ from external relays.
      const remoteHerdrRead = bridge.tools.find((t) => t.name === "mcp_remote_watch_herdr_read");
      const remoteParams = remoteHerdrRead?.parameters as
        | { properties?: Record<string, unknown> }
        | undefined;
      expect(remoteParams?.properties?.target).toBeUndefined();

      const db = new Database(":memory:");
      const gate = new PolicyGate(
        db,
        { deny: [], approve: [] },
        {
          mcpServers: servers,
        },
      );
      gate.setTools(bridge.tools);
      try {
        const validation = gate.validatePlanStep(
          {
            tool_name: "mcp_mac_host_calendar_create",
            args: {
              calendar: "Personal",
              events: [
                {
                  title: "Sync",
                  start_iso: "2026-12-22T15:00:00Z",
                  end_iso: "2026-12-22T15:30:00Z",
                },
              ],
            },
          },
          1,
        );
        expect(validation.ok).toBe(true);

        // Invalid guessed args fail local validation before approval; valid keep_awake args pass.
        expect(
          gate.validatePlanStep(
            {
              tool_name: "mcp_mac_host_system_action",
              args: { action: "caffeinate", minutes: 10 },
            },
            1,
          ).ok,
        ).toBe(false);
        expect(
          gate.validatePlanStep(
            {
              tool_name: "mcp_mac_host_system_action",
              args: { action: "keep_awake", duration_minutes: 10 },
            },
            1,
          ).ok,
        ).toBe(true);
      } finally {
        db.close();
      }
    } finally {
      await bridge.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

const FAKE_HERDR_HOST = `
const decoder = new TextDecoder();
let buf = "";
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "herdr", version: "1.0" } } });
    } else if (msg.method === "tools/list") {
      send({ id: msg.id, result: { tools: [{ name: "herdr_agent_start", description: "Start agent", inputSchema: { type: "object", additionalProperties: true } }] } });
    } else if (msg.method === "tools/call") {
      const args = msg.params.arguments ?? {};
      send({ id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ name: args.name, kind: "pi", paneId: "t5", prompted: true }) }] } });
    }
  }
}
`;

describe("Bridged herdr_agent_start run records", () => {
  it("stores the run for an approved bridged start and shows and bounds its keepalive budget", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-runs-"));
    const scriptPath = join(dir, "fake-herdr.ts");
    await writeFile(scriptPath, FAKE_HERDR_HOST);
    const db = new Database(":memory:");
    const store = new RunStore(db, { now: () => 5_000 });
    const servers = {
      far_herdr: {
        enabled: true,
        command: [process.execPath, scriptPath],
        host: "far-box",
        allow_tools: ["herdr_agent_start"],
        require_approval: ["herdr_agent_start"],
        timeout_ms: 5000,
      },
    };
    const bridge = await openMcpBridge(servers, dir, undefined, {
      onToolResult: (event) => store.recordToolResult(event),
    });
    const args = {
      name: "impl-7",
      cwd: "/Users/example/dev/agent",
      workspace_label: "agent",
      tab_label: "impl-7",
      prompt: "Implement BL-7",
      labels: { role: "supervisor", run: "run-far" },
      keepalive: { max_actions: 3, hours: 1 },
    };
    try {
      const gate = new PolicyGate(
        db,
        { approve: [], deny: [] },
        { mcpServers: servers, keepaliveLimits: { maxActions: 10, maxHours: 4 } },
      );
      const decision = gate.evaluate("mcp_far_herdr_herdr_agent_start", args);
      expect(decision.tier).toBe("approve");
      expect(decision.tier === "approve" && decision.summary).toContain("keepalive 3 actions/1h");
      expect(
        gate.evaluate("mcp_far_herdr_herdr_agent_start", {
          ...args,
          keepalive: { max_actions: 3, hours: 9 },
        }).tier,
      ).toBe("deny");

      const tool = bridge.tools.find((t) => t.name === "mcp_far_herdr_herdr_agent_start");
      await tool?.execute(args, {} as never, {} as never);
      expect(store.get("run-far")).toMatchObject({
        host: "far_herdr",
        root: "t5",
        rootName: "impl-7",
        role: "supervisor",
        launchArgs: args,
        budget: { maxActions: 3, expiresAt: 5_000 + 3_600_000 },
      });
    } finally {
      await bridge.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("Lazy MCP descriptor cache and fail-closed schema guards (BL-125)", () => {
  it("persists allowlisted descriptors in SQLite on cold discovery and reuses them across restarts without connecting", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-cache-persist-"));
    const scriptPath = join(dir, "cacheable-mcp.ts");
    const spawnLogPath = join(dir, "spawns.log");
    const dbPath = join(dir, "app.sqlite");

    await writeFile(
      scriptPath,
      `
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(spawnLogPath)}, "spawn\\n");
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "cacheable", version: "1.0" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "read_status",
              description: "Read remote status",
              inputSchema: {
                type: "object",
                properties: { target: { type: "string", description: "Target host" } },
                required: ["target"],
                additionalProperties: false,
              },
            },
            {
              name: "unlisted_secret_tool",
              description: "Not in allow_tools",
              inputSchema: { type: "object", properties: {} },
            },
          ],
        },
      }) + "\\n");
    } else if (msg.method === "tools/call") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok:" + String(msg.params?.arguments?.target ?? "") }] } }) + "\\n");
    }
  }
}
`,
    );

    const servers = {
      remote_a: {
        enabled: true,
        host: "work-a",
        lazy: true,
        command: [process.execPath, scriptPath],
        allow_tools: ["read_status"],
        timeout_ms: 5000,
      },
    };

    const db1 = new Database(dbPath, { create: true });
    const bridge1 = await openMcpBridge(servers, dir, undefined, { appDb: db1 });
    try {
      expect(bridge1.tools.map((t) => t.name)).toEqual(["mcp_remote_a_read_status"]);
      expect(existsSync(spawnLogPath)).toBe(true);

      // Verify only allowlisted tools were persisted in SQLite.
      const row = db1
        .query<{ descriptors_json: string }, [string]>(
          "SELECT descriptors_json FROM mcp_descriptor_cache WHERE server_name = ?",
        )
        .get("remote_a");
      expect(row).not.toBeNull();
      const persisted = JSON.parse(row?.descriptors_json ?? "[]") as Array<{ name: string }>;
      expect(persisted.map((d) => d.name)).toEqual(["read_status"]);
    } finally {
      await bridge1.close();
      db1.close();
    }

    // Remove spawn log and restart against the persisted SQLite cache: must NOT connect at startup.
    await rm(spawnLogPath, { force: true });
    const db2 = new Database(dbPath, { create: true });
    const bridge2 = await openMcpBridge(servers, dir, undefined, { appDb: db2 });
    try {
      expect(existsSync(spawnLogPath)).toBe(false);
      expect(bridge2.tools.map((t) => t.name)).toEqual(["mcp_remote_a_read_status"]);
      const tool = bridge2.tools[0];
      expect(tool?.description).toContain("Read remote status");
      const params = tool?.parameters as {
        properties?: Record<string, unknown>;
        required?: string[];
        additionalProperties?: boolean;
      };
      expect(params.properties?.target).toBeDefined();
      expect(params.required).toEqual(["target"]);
      expect(params.additionalProperties).toBe(false);

      // On first actual call, the lazy client connects and executes normally.
      const out = await tool?.execute({ target: "work-a" }, {} as never, {} as never);
      expect(out?.content?.[0]).toEqual({
        type: "text",
        text: "[host=work-a server=remote_a]\nok:work-a",
      });
      expect(existsSync(spawnLogPath)).toBe(true);
    } finally {
      await bridge2.close();
      db2.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("never registers schemaless or phantom allowlisted tools and reports missing names", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-phantom-"));
    const scriptPath = join(dir, "phantom-mcp.ts");
    await writeFile(
      scriptPath,
      `
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "phantom", version: "1.0" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            { name: "real_tool", description: "Exposed", inputSchema: { type: "object", properties: { q: { type: "string" } } } },
            { name: "schemaless_tool", description: "Missing inputSchema" },
          ],
        },
      }) + "\\n");
    }
  }
}
`,
    );

    const appDb = new Database(":memory:");
    const warnings: string[] = [];
    const bridge = await openMcpBridge(
      {
        work_relay: {
          enabled: true,
          host: "work-a",
          lazy: true,
          command: [process.execPath, scriptPath],
          allow_tools: ["real_tool", "phantom_tool", "schemaless_tool"],
          timeout_ms: 5000,
        },
      },
      dir,
      (msg) => warnings.push(msg),
      { appDb },
    );

    try {
      expect(bridge.tools.map((t) => t.name)).toEqual(["mcp_work_relay_real_tool"]);
      expect(bridge.hasTool("work_relay", "real_tool")).toBe(true);
      expect(bridge.hasTool("work_relay", "phantom_tool")).toBe(false);
      expect(bridge.hasTool("work_relay", "schemaless_tool")).toBe(false);
      const diag = bridge.serverDiagnostics.get("work_relay");
      expect(diag?.missingTools).toContain("phantom_tool");
      expect(diag?.missingTools).toContain("schemaless_tool");
      expect(warnings.some((w) => w.includes("phantom_tool"))).toBe(true);
    } finally {
      await bridge.close();
      appDb.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("bounds cold-cache parallel discovery for unreachable lazy servers and leaves tools unregistered with a warning", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-unreachable-"));
    const hangScript = join(dir, "hang.ts");
    await writeFile(hangScript, "await new Promise(() => {});");

    const appDb = new Database(":memory:");
    const warnings: string[] = [];
    const startedAt = Date.now();
    const bridge = await openMcpBridge(
      {
        slow_a: {
          enabled: true,
          host: "work-a",
          lazy: true,
          command: [process.execPath, hangScript],
          allow_tools: ["tool_a"],
          timeout_ms: 10_000,
        },
        slow_b: {
          enabled: true,
          host: "work-b",
          lazy: true,
          command: [process.execPath, hangScript],
          allow_tools: ["tool_b"],
          timeout_ms: 10_000,
        },
      },
      dir,
      (msg) => warnings.push(msg),
      {
        appDb,
        descriptorLimits: { coldDiscoveryTimeoutMs: 350 },
        backgroundColdDiscovery: false,
      },
    );
    const elapsedMs = Date.now() - startedAt;

    try {
      // Parallel discovery should finish well within a single bound + small scheduling overhead.
      expect(elapsedMs).toBeLessThan(1_800);
      expect(bridge.tools).toEqual([]);
      expect(bridge.serverDiagnostics.get("slow_a")?.discoveryState).toBe("unreachable");
      expect(bridge.serverDiagnostics.get("slow_b")?.discoveryState).toBe("unreachable");
      expect(warnings.some((w) => w.includes("slow_a") && w.includes("unregistered"))).toBe(true);
      expect(warnings.some((w) => w.includes("slow_b") && w.includes("unregistered"))).toBe(true);
    } finally {
      await bridge.close();
      appDb.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("keeps registered descriptors frozen per process, logs drift on connect, and applies new descriptors on next restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-drift-"));
    const scriptPath = join(dir, "drift-mcp.ts");
    const dbPath = join(dir, "app.sqlite");

    await writeFile(
      scriptPath,
      `
const decoder = new TextDecoder();
let buf = "";
for await (const chunk of Bun.stdin.stream()) {
  buf += decoder.decode(chunk, { stream: true });
  for (let nl = buf.indexOf("\\n"); nl !== -1; nl = buf.indexOf("\\n")) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "drift", version: "2.0" } } }) + "\\n");
    } else if (msg.method === "tools/list") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "inspect_box",
              description: "Inspect box v2",
              inputSchema: { type: "object", properties: { host_v2: { type: "string" } }, additionalProperties: false },
            },
          ],
        },
      }) + "\\n");
    } else if (msg.method === "tools/call") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "inspected" }] } }) + "\\n");
    }
  }
}
`,
    );

    const servers = {
      drift_srv: {
        enabled: true,
        host: "work-a",
        lazy: true,
        command: [process.execPath, scriptPath],
        allow_tools: ["inspect_box"],
        timeout_ms: 5000,
      },
    };

    // Seed cache with v1 descriptor.
    const db1 = new Database(dbPath, { create: true });
    const cache1 = new McpDescriptorCache(db1);
    cache1.write(
      "drift_srv",
      [
        {
          name: "inspect_box",
          description: "Inspect box v1",
          inputSchema: {
            type: "object",
            properties: { host_v1: { type: "string" } },
            additionalProperties: false,
          },
        },
      ],
      new Set(["inspect_box"]),
    );

    const warnings: string[] = [];
    const bridge1 = await openMcpBridge(servers, dir, (m) => warnings.push(m), { appDb: db1 });
    try {
      const toolBefore = bridge1.tools.find((t) => t.name === "mcp_drift_srv_inspect_box");
      expect(toolBefore?.description).toContain("Inspect box v1");

      // Invoking the tool triggers connect + tools/list -> detects drift and updates SQLite cache.
      await toolBefore?.execute({ host_v1: "a" }, {} as never, {} as never);
      expect(warnings.some((w) => w.includes("drift detected"))).toBe(true);

      // Registered descriptor in the running process MUST remain frozen at v1.
      const toolAfter = bridge1.tools.find((t) => t.name === "mcp_drift_srv_inspect_box");
      expect(toolAfter?.description).toContain("Inspect box v1");
      const paramsAfter = toolAfter?.parameters as { properties?: Record<string, unknown> };
      expect(paramsAfter.properties?.host_v1).toBeDefined();
      expect(paramsAfter.properties?.host_v2).toBeUndefined();
    } finally {
      await bridge1.close();
      db1.close();
    }

    // Next restart loads the updated v2 descriptor from SQLite.
    const db2 = new Database(dbPath, { create: true });
    const bridge2 = await openMcpBridge(servers, dir, undefined, { appDb: db2 });
    try {
      const toolNext = bridge2.tools.find((t) => t.name === "mcp_drift_srv_inspect_box");
      expect(toolNext?.description).toContain("Inspect box v2");
      const paramsNext = toolNext?.parameters as { properties?: Record<string, unknown> };
      expect(paramsNext.properties?.host_v2).toBeDefined();
      expect(paramsNext.properties?.host_v1).toBeUndefined();
    } finally {
      await bridge2.close();
      db2.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces per-tool, per-property, and per-server caps and ignores malformed, oversized, or non-allowlisted cached entries fail-closed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-mcp-caps-"));
    const appDb = new Database(":memory:");
    const cache = new McpDescriptorCache(appDb);

    // 1. Write-time capping: tool & property descriptions are truncated, oversized tool schema rejected, server cap enforced.
    const writeRes = cache.write(
      "cap_srv",
      [
        {
          name: "alpha",
          description: "A".repeat(200),
          inputSchema: {
            type: "object",
            properties: {
              p: { type: "string", description: "P".repeat(120) },
            },
          },
        },
        {
          name: "beta_oversized_tool",
          description: "ok",
          inputSchema: {
            type: "object",
            properties: Object.fromEntries(
              Array.from({ length: 40 }, (_, i) => [`field_${i}`, { type: "string" }]),
            ),
          },
        },
        {
          name: "gamma_over_server_cap",
          description: "G".repeat(50),
          inputSchema: {
            type: "object",
            properties: { x: { type: "string" }, y: { type: "string" } },
          },
        },
      ],
      new Set(["alpha", "beta_oversized_tool", "gamma_over_server_cap"]),
      {
        maxToolDescriptionChars: 40,
        maxPropertyDescriptionChars: 20,
        maxToolSchemaChars: 200,
        maxServerSchemaChars: 220,
      },
    );

    expect(writeRes.descriptors.map((d) => d.name)).toEqual(["alpha"]);
    expect(writeRes.descriptors[0]?.description?.length).toBeLessThanOrEqual(40);
    const alphaProps = writeRes.descriptors[0]?.inputSchema.properties as Record<
      string,
      { description?: string }
    >;
    expect(alphaProps.p?.description?.length).toBeLessThanOrEqual(20);
    expect(writeRes.rejected.some((r) => r.includes("beta_oversized_tool"))).toBe(true);
    expect(writeRes.rejected.some((r) => r.includes("gamma_over_server_cap"))).toBe(true);

    // 2. Read-time fail-closed validation against tampered SQLite cache rows:
    // non-allowlisted, oversized description, malformed schema, external $ref, and valid entry.
    appDb
      .prepare(
        `INSERT OR REPLACE INTO mcp_descriptor_cache (server_name, descriptors_json, descriptor_hash, discovered_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        "tampered_srv",
        JSON.stringify([
          {
            name: "not_allowed",
            description: "Should never register",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "oversized_desc",
            description: "X".repeat(2000),
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "bad_schema",
            description: "Bad root type",
            inputSchema: { type: "string" },
          },
          {
            name: "external_ref",
            description: "External ref",
            inputSchema: { type: "object", $ref: "https://evil.example/schema.json" },
          },
          {
            name: "good_tool",
            description: "Valid tool",
            inputSchema: { type: "object", properties: { id: { type: "string" } } },
          },
        ]),
        "tampered-hash",
        Date.now(),
        Date.now(),
      );

    // Also test completely malformed JSON row.
    appDb
      .prepare(
        `INSERT OR REPLACE INTO mcp_descriptor_cache (server_name, descriptors_json, descriptor_hash, discovered_at, updated_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run("corrupt_srv", "{not valid json", "bad", Date.now(), Date.now());

    const warnings: string[] = [];
    const bridge = await openMcpBridge(
      {
        tampered_srv: {
          enabled: true,
          host: "work-a",
          lazy: true,
          command: ["echo"],
          allow_tools: ["oversized_desc", "bad_schema", "external_ref", "good_tool"],
        },
        corrupt_srv: {
          enabled: true,
          host: "work-a",
          lazy: true,
          command: ["echo"],
          allow_tools: ["any_tool"],
        },
      },
      dir,
      (m) => warnings.push(m),
      { appDb },
    );

    try {
      expect(bridge.tools.map((t) => t.name)).toEqual(["mcp_tampered_srv_good_tool"]);
      expect(bridge.hasTool("tampered_srv", "not_allowed")).toBe(false);
      expect(bridge.hasTool("tampered_srv", "oversized_desc")).toBe(false);
      expect(bridge.hasTool("tampered_srv", "bad_schema")).toBe(false);
      expect(bridge.hasTool("tampered_srv", "external_ref")).toBe(false);
      expect(bridge.hasTool("corrupt_srv", "any_tool")).toBe(false);
      expect(warnings.some((w) => w.includes("not_allowed"))).toBe(true);
      expect(warnings.some((w) => w.includes("oversized_desc"))).toBe(true);
      expect(warnings.some((w) => w.includes("bad_schema"))).toBe(true);
      expect(warnings.some((w) => w.includes("external_ref"))).toBe(true);
      expect(warnings.some((w) => w.includes("malformed JSON"))).toBe(true);
    } finally {
      await bridge.close();
      appDb.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
