import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMcpBridge } from "./bridge.ts";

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
});
