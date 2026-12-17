import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMcpAuthStore } from "./auth.ts";
import { classifyMcpTool, collectMcpToolPolicies, openMcpBridge } from "./bridge.ts";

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
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "get_pid" }, { name: "drop_now" }] } }) + "\\n");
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
                { name: "get_accounts", description: "List accounts" },
                { name: "update_transaction", description: "Mutate transaction" },
                { name: "delete_account", description: "Should be filtered out" },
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
          result: { tools: [{ name: "ping" }] },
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
      "notes_append",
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
