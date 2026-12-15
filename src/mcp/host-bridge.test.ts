import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentConfigSchema } from "../config.ts";
import type { CommandExecOptions, CommandResult, CommandRunner } from "../macos/runner.ts";
import { openMcpBridge } from "./bridge.ts";
import {
  createHostMcpBridge,
  parseHostBridgeCliArgs,
  parseHostBridgeGroups,
} from "./host-bridge.ts";

class StubRunner implements CommandRunner {
  readonly calls: Array<{ argv: readonly string[]; options?: CommandExecOptions }> = [];
  constructor(
    private readonly handler: (
      argv: readonly string[],
      options?: CommandExecOptions,
    ) => CommandResult | Promise<CommandResult>,
  ) {}

  async exec(argv: readonly string[], options?: CommandExecOptions): Promise<CommandResult> {
    this.calls.push({ argv, options });
    return await this.handler(argv, options);
  }
}

async function readLineFromStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  state: { buffer: string },
): Promise<string> {
  const decoder = new TextDecoder();
  while (true) {
    const nl = state.buffer.indexOf("\n");
    if (nl !== -1) {
      const line = state.buffer.slice(0, nl);
      state.buffer = state.buffer.slice(nl + 1);
      return line;
    }
    const { done, value } = await reader.read();
    if (done) {
      throw new Error(`Unexpected EOF while waiting for line (buffer: ${state.buffer})`);
    }
    state.buffer += decoder.decode(value, { stream: true });
  }
}

describe("Host MCP Bridge", () => {
  it("fails closed on empty groups, rejects unknown groups, and exposes only allowlisted groups", async () => {
    expect(() => parseHostBridgeGroups("shell")).toThrow(/Unknown host MCP bridge tool group/);
    expect(() => parseHostBridgeCliArgs(["--unknown-flag"])).toThrow(/Unknown argument/);

    const cli = parseHostBridgeCliArgs(["--groups", "macos,tell", "--allow-tools", "host_time"]);
    expect(cli.groups).toEqual(["macos", "tell"]);
    expect(cli.allowTools).toEqual(["host_time"]);

    const emptyBridge = createHostMcpBridge({
      groups: [],
      config: AgentConfigSchema.parse({}),
      platform: "darwin",
    });
    expect(emptyBridge.toolNames).toEqual([]);
    const emptyList = await emptyBridge.handleMessage({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
    });
    expect((emptyList?.result as { tools?: unknown[] } | undefined)?.tools).toEqual([]);
    emptyBridge.close();

    // Verify allowlisted groups never expose generic shell or arbitrary file tools,
    // and respect policy.deny and allowTools intersection.
    const tellRunner = new StubRunner(() => ({
      exitCode: 0,
      stdout: JSON.stringify({ outcome: "delivered", route: "desktop" }),
      stderr: "",
    }));
    const config = AgentConfigSchema.parse({
      channels: { tell: { enabled: true, default_level: "normal" } },
      policy: { deny: ["tell_cancel_alert"] },
    });
    const tellBridge = createHostMcpBridge({
      groups: ["tell"],
      config,
      runner: tellRunner,
    });
    try {
      expect(tellBridge.toolNames).toEqual(["tell_notify"]);

      // Allowed tool dispatches argv-only to tell.
      const ok = await tellBridge.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "tell_notify",
          arguments: { title: "Build", body: "Ready", level: "high" },
        },
      });
      const okResult = ok?.result as {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(okResult.isError).toBeUndefined();
      expect(JSON.parse(okResult.content[0]?.text ?? "{}")).toMatchObject({
        delivered: true,
        outcome: "delivered",
      });
      expect(tellRunner.calls[0]?.argv).toEqual([
        "tell",
        "--json",
        "notify",
        "--level",
        "high",
        "--title",
        "Build",
        "-",
      ]);

      // Denied tool, non-allowlisted group tool, and arbitrary shell tool are all rejected.
      for (const forbidden of ["tell_cancel_alert", "herdr_snapshot", "bash", "read_file"]) {
        const res = await tellBridge.handleMessage({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: forbidden, arguments: {} },
        });
        expect(res?.error?.code).toBe(-32602);
        expect(res?.error?.message).toContain("not allowlisted");
      }

      // Invalid schema arguments (extra property) are rejected before execution.
      const badArgs = await tellBridge.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "tell_notify",
          arguments: { body: "hi", unexpected_field: "nope" },
        },
      });
      expect(badArgs?.error?.code).toBe(-32602);
      expect(badArgs?.error?.message).toContain("Invalid arguments");
    } finally {
      tellBridge.close();
    }
  });

  it("enforces O_NOFOLLOW vault confinement and rejects path traversal and symlinks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-host-bridge-vault-"));
    const vaultDir = join(dir, "vault");
    await mkdir(vaultDir, { recursive: true });
    await writeFile(join(vaultDir, "safe.md"), "# Safe Note\nHello from vault.");
    await writeFile(join(dir, "outside.md"), "TOP_SECRET_OUTSIDE_VAULT");
    await symlink(join(dir, "outside.md"), join(vaultDir, "escape.md"));

    const config = AgentConfigSchema.parse({
      macos: {
        calendar: false,
        reminders: false,
        contacts: false,
        notes: true,
        mail: false,
        imessage_read: false,
        imessage_send: false,
        notes_vault_dir: vaultDir,
      },
    });
    const bridge = createHostMcpBridge({
      groups: ["macos"],
      config,
      rootDir: dir,
      platform: "darwin",
    });

    try {
      // Valid note inside vault succeeds.
      const good = await bridge.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "notes_read_vault", arguments: { path: "safe.md" } },
      });
      const goodRes = good?.result as {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(goodRes.isError).toBeUndefined();
      expect(goodRes.content[0]?.text).toContain("Hello from vault.");

      // Traversal, absolute path, and symlink escaping vault are all denied.
      for (const badPath of ["../outside.md", "/etc/passwd", "escape.md"]) {
        const res = await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "notes_read_vault", arguments: { path: badPath } },
        });
        const toolRes = res?.result as {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
        };
        expect(toolRes.isError).toBe(true);
        expect(toolRes.content[0]?.text).not.toContain("TOP_SECRET_OUTSIDE_VAULT");
      }
    } finally {
      bridge.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("enforces Herdr allowed_roots, restricted_read_roots, and ignore_focused inside the bridge", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-host-bridge-herdr-"));
    const allowedDir = join(dir, "allowed");
    const outsideDir = join(dir, "outside");
    await mkdir(allowedDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    await symlink(outsideDir, join(allowedDir, "escape-link"));

    const runner = new StubRunner((argv) => {
      if (argv.includes("agent") && argv.includes("get")) {
        const target = argv[argv.length - 1];
        if (target === "focused_worker") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                agent: {
                  name: "focused_worker",
                  agent: "pi",
                  agent_status: "idle",
                  pane_id: "w1:p1",
                  tab_id: "w1:t1",
                  workspace_id: "w1",
                  cwd: allowedDir,
                  focused: true,
                },
              },
            }),
            stderr: "",
          };
        }
        if (target === "restricted_bad") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                agent: {
                  name: "restricted_bad",
                  agent: "pi",
                  agent_status: "idle",
                  pane_id: "w2:p1",
                  tab_id: "w2:t1",
                  workspace_id: "w2",
                  cwd: "/srv/private/phi",
                  focused: false,
                },
              },
            }),
            stderr: "",
          };
        }
        if (target === "restricted_ok") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                agent: {
                  name: "restricted_ok",
                  agent: "pi",
                  agent_status: "idle",
                  pane_id: "w2:p2",
                  tab_id: "w2:t1",
                  workspace_id: "w2",
                  cwd: "/srv/public/app",
                  focused: false,
                },
              },
            }),
            stderr: "",
          };
        }
      }
      if (argv.includes("agent") && argv.includes("read")) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            result: { read: { pane_id: "w2:p2", text: "public output", truncated: false } },
          }),
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ result: {} }), stderr: "" };
    });

    const config = AgentConfigSchema.parse({
      hosts: { "work-a": { trust_profile: "restricted" } },
      herdr: {
        enabled: true,
        session: "test-session",
        allowed_roots: [allowedDir],
        allowed_machines: ["work-a"],
        restricted_read_roots: { "work-a": ["/srv/public"] },
        ignore_focused: true,
      },
    });
    const bridge = createHostMcpBridge({
      groups: ["herdr"],
      config,
      rootDir: dir,
      runner,
    });

    try {
      // 1. allowed_roots blocks outside dir and symlink escaping allowed_roots.
      for (const badCwd of [outsideDir, join(allowedDir, "escape-link")]) {
        const res = await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "herdr_open", arguments: { cwd: badCwd } },
        });
        const toolRes = res?.result as {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
        };
        expect(toolRes.isError).toBe(true);
        expect(toolRes.content[0]?.text).toContain("outside configured herdr.allowed_roots");
      }

      // 2. restricted_read_roots denies reading pane outside allowlist on restricted machine.
      const deniedRead = await bridge.handleMessage({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: "herdr_read", arguments: { target: "restricted_bad", machine: "work-a" } },
      });
      const deniedReadRes = deniedRead?.result as {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(deniedReadRes.isError).toBe(true);
      expect(deniedReadRes.content[0]?.text).toContain("outside herdr.restricted_read_roots");

      // 3. restricted_read_roots allows reading pane inside allowlist on restricted machine.
      const okRead = await bridge.handleMessage({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "herdr_read", arguments: { target: "restricted_ok", machine: "work-a" } },
      });
      const okReadRes = okRead?.result as {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(okReadRes.isError).toBeUndefined();
      expect(okReadRes.content[0]?.text).toContain("public output");

      // 4. ignore_focused refuses prompting a user-focused pane.
      const focusedPrompt = await bridge.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "herdr_agent_prompt",
          arguments: { target: "focused_worker", prompt: "hello" },
        },
      });
      const focusedRes = focusedPrompt?.result as {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(focusedRes.isError).toBe(true);
      expect(focusedRes.content[0]?.text).toContain("focused");
    } finally {
      bridge.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("handles stdio MCP lifecycle (initialize, tools/list, tools/call, EOF, and SIGTERM) and interoperates with StdioMcpClient", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-host-bridge-stdio-"));
    const vaultDir = join(dir, "vault");
    await mkdir(vaultDir, { recursive: true });
    await writeFile(join(vaultDir, "note.md"), "stdio vault note");
    await writeFile(
      join(dir, "agent.yaml"),
      [
        "macos:",
        "  calendar: false",
        "  reminders: false",
        "  contacts: false",
        "  notes: true",
        "  mail: false",
        "  imessage_read: false",
        "  imessage_send: false",
        `  notes_vault_dir: "${vaultDir}"`,
        "channels:",
        "  tell:",
        "    enabled: false",
      ].join("\n"),
    );

    const scriptPath = join(process.cwd(), "scripts/host-mcp-bridge.ts");

    try {
      // 1. Direct stdio JSON-RPC session + clean EOF shutdown.
      const proc = Bun.spawn(
        [process.execPath, scriptPath, "--groups", "macos,watch", "--root", dir],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const reader = proc.stdout.getReader();
      const state = { buffer: "" };

      const send = (msg: Record<string, unknown>) => {
        proc.stdin.write(`${JSON.stringify(msg)}\n`);
      };

      send({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0" },
        },
      });
      const initResp = JSON.parse(await readLineFromStream(reader, state)) as {
        id: number;
        result: { protocolVersion: string; serverInfo: { name: string } };
      };
      expect(initResp.id).toBe(1);
      expect(initResp.result.protocolVersion).toBe("2024-11-05");
      expect(initResp.result.serverInfo.name).toBe("agent-host-mcp-bridge");

      send({ jsonrpc: "2.0", method: "notifications/initialized", params: {} });
      send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
      const listResp = JSON.parse(await readLineFromStream(reader, state)) as {
        id: number;
        result: { tools: Array<{ name: string }> };
      };
      const names = listResp.result.tools.map((t) => t.name);
      expect(names).toContain("host_time");
      expect(names).toContain("watch_sources");
      expect(names).not.toContain("tell_notify");
      expect(names).not.toContain("herdr_snapshot");

      send({
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "host_time", arguments: {} },
      });
      const callResp = JSON.parse(await readLineFromStream(reader, state)) as {
        id: number;
        result: { content: Array<{ type: string; text: string }> };
      };
      expect(JSON.parse(callResp.result.content[0]?.text ?? "{}")).toHaveProperty("utc_iso");

      // Close stdin -> clean EOF exit 0.
      proc.stdin.end();
      reader.releaseLock();
      const eofExitCode = await proc.exited;
      expect(eofExitCode).toBe(0);

      // 2. Clean SIGTERM shutdown.
      const sigProc = Bun.spawn(
        [process.execPath, scriptPath, "--groups", "macos", "--root", dir],
        {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const sigReader = sigProc.stdout.getReader();
      const sigState = { buffer: "" };
      sigProc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`,
      );
      await readLineFromStream(sigReader, sigState);
      sigReader.releaseLock();
      sigProc.kill("SIGTERM");
      const termExitCode = await sigProc.exited;
      expect(termExitCode).toBe(0);

      // 3. Interoperability with agent's own StdioMcpClient (openMcpBridge).
      const clientBridge = await openMcpBridge(
        {
          mac_host: {
            enabled: true,
            command: [process.execPath, scriptPath, "--groups", "macos,watch", "--root", dir],
            allow_tools: ["host_time", "watch_sources"],
            timeout_ms: 5000,
          },
        },
        dir,
      );
      try {
        expect(clientBridge.tools.map((t) => t.name).sort()).toEqual([
          "mcp_mac_host_host_time",
          "mcp_mac_host_watch_sources",
        ]);
        const watchTool = clientBridge.tools.find((t) => t.name === "mcp_mac_host_watch_sources");
        const out = await watchTool?.execute({}, {} as never, {} as never);
        expect(JSON.parse(out?.content?.[0]?.type === "text" ? out.content[0].text : "{}")).toEqual(
          { hosts: [] },
        );
      } finally {
        await clientBridge.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
