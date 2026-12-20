import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openMcpBridge, StdioMcpClient } from "./bridge.ts";
import { McpServerConfigSchema } from "./config.ts";

function findSiblingWatchDir(): string | null {
  const candidates = [
    resolve(import.meta.dir, "../../../watch"),
    resolve(import.meta.dir, "../../../../../watch"),
  ];
  for (const candidate of candidates) {
    if (
      existsSync(join(candidate, "src/triage/watch-mcp.ts")) &&
      existsSync(join(candidate, "src/relay-server.ts"))
    ) {
      return candidate;
    }
  }
  return null;
}

/**
 * Exercises the exact legacy 2024-11-05 stdio JSON-RPC handshake (`initialize` ->
 * `notifications/initialized` -> `tools/list` -> `tools/call`) directly against
 * a spawned stdio MCP server to verify backwards compatibility.
 */
async function exerciseLegacyStdioHandshake(
  command: string[],
  cwd: string,
): Promise<{ protocolVersion: string; tools: string[]; statusOutput: Record<string, unknown> }> {
  const proc = Bun.spawn(command, {
    cwd,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
  });

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  const readJsonLine = async (): Promise<Record<string, unknown>> => {
    while (true) {
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) return JSON.parse(line) as Record<string, unknown>;
      }
      const { done, value } = await reader.read();
      if (done) throw new Error("Unexpected EOF from stdio server");
      buf += decoder.decode(value, { stream: true });
    }
  };

  try {
    proc.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "agent", version: "0.1.0" },
        },
      })}\n`,
    );
    const initResp = (await readJsonLine()) as {
      id: number;
      result?: { protocolVersion?: string };
    };
    expect(initResp.id).toBe(1);
    const protocolVersion = initResp.result?.protocolVersion ?? "";

    proc.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized", params: {} })}\n`,
    );

    proc.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`,
    );
    const listResp = (await readJsonLine()) as {
      id: number;
      result?: { tools?: Array<{ name: string }> };
    };
    expect(listResp.id).toBe(2);
    const tools = (listResp.result?.tools ?? []).map((t) => t.name);

    proc.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "status", arguments: {} },
      })}\n`,
    );
    const callResp = (await readJsonLine()) as {
      id: number;
      result?: { content?: Array<{ type: string; text?: string }> };
    };
    expect(callResp.id).toBe(3);
    const text = callResp.result?.content?.[0]?.text ?? "{}";
    const statusOutput = JSON.parse(text) as Record<string, unknown>;

    return { protocolVersion, tools, statusOutput };
  } finally {
    reader.releaseLock();
    try {
      proc.stdin.end();
    } catch {
      // Ignore already-closed stdin.
    }
    try {
      proc.kill();
    } catch {
      // Ignore already-exited child.
    }
    await Promise.race([proc.exited, Bun.sleep(1_000)]);
  }
}

const WATCH_DIR = findSiblingWatchDir();

describe.skipIf(!WATCH_DIR)("../watch stdio MCP server interoperability", () => {
  const watchDir = WATCH_DIR ?? "";

  it("negotiates MCP 2026-07-28 against ../watch watch-mcp.ts over stdio and calls status", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-watch-interop-"));
    try {
      const watchMcpEntry = join(watchDir, "src/triage/watch-mcp.ts");
      const cfg = McpServerConfigSchema.parse({
        enabled: true,
        command: [process.execPath, watchMcpEntry, dir, "--read-only", "--no-slack"],
        cwd: watchDir,
        allow_tools: ["status", "inbox_recent"],
        timeout_ms: 10_000,
      });

      const client = new StdioMcpClient("watch", cfg, dir);
      try {
        const tools = await client.start();
        expect(client.protocolEra).toBe("modern");
        expect(client.protocolVersion).toBe("2026-07-28");
        expect(tools.some((t) => t.name === "status")).toBe(true);
        const statusOut = await client.callTool("status", {});
        const parsed = JSON.parse(statusOut) as Record<string, unknown>;
        expect(typeof parsed).toBe("object");
        expect(parsed).not.toBeNull();
      } finally {
        await client.close();
      }

      // Also verify openMcpBridge end-to-end tool registration and invocation.
      const bridge = await openMcpBridge({ watch: cfg }, dir);
      try {
        expect(bridge.tools.map((t) => t.name).sort()).toEqual([
          "mcp_watch_inbox_recent",
          "mcp_watch_status",
        ]);
        const out = await bridge.callTool("watch", "status", {});
        expect(typeof JSON.parse(out)).toBe("object");
      } finally {
        await bridge.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("negotiates MCP 2026-07-28 against ../watch relay-server.ts over stdio and calls status", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-relay-interop-"));
    try {
      await writeFile(join(dir, "relay.yaml"), "schema_version: 2\n");
      const relayServerEntry = join(watchDir, "src/relay-server.ts");
      const cfg = McpServerConfigSchema.parse({
        enabled: true,
        command: [process.execPath, relayServerEntry, dir, "--read-only", "--no-slack"],
        cwd: watchDir,
        allow_tools: ["status"],
        timeout_ms: 10_000,
      });

      const client = new StdioMcpClient("relay", cfg, dir);
      try {
        const tools = await client.start();
        expect(client.protocolEra).toBe("modern");
        expect(client.protocolVersion).toBe("2026-07-28");
        expect(tools.some((t) => t.name === "status")).toBe(true);
        const statusOut = await client.callTool("status", {});
        const parsed = JSON.parse(statusOut) as Record<string, unknown>;
        expect(typeof parsed).toBe("object");
        expect(parsed).not.toBeNull();
      } finally {
        await client.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("continues to interoperate when sending the legacy 2024-11-05 stdio handshake to ../watch servers", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-watch-legacy-interop-"));
    try {
      await writeFile(join(dir, "relay.yaml"), "schema_version: 2\n");

      const watchRes = await exerciseLegacyStdioHandshake(
        [
          process.execPath,
          join(watchDir, "src/triage/watch-mcp.ts"),
          dir,
          "--read-only",
          "--no-slack",
        ],
        watchDir,
      );
      expect(watchRes.protocolVersion).toBe("2024-11-05");
      expect(watchRes.tools).toContain("status");
      expect(typeof watchRes.statusOutput).toBe("object");

      const relayRes = await exerciseLegacyStdioHandshake(
        [process.execPath, join(watchDir, "src/relay-server.ts"), dir, "--read-only", "--no-slack"],
        watchDir,
      );
      expect(relayRes.protocolVersion).toBe("2024-11-05");
      expect(relayRes.tools).toContain("status");
      expect(typeof relayRes.statusOutput).toBe("object");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
