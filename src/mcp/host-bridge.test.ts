import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentConfigSchema } from "../config.ts";
import { DeskPresenceTracker } from "../inbox/presence.ts";
import { parseInboxTokens, startInboxServer } from "../inbox/server.ts";
import { InboxStore } from "../inbox/store.ts";
import type { CommandExecOptions, CommandResult, CommandRunner } from "../macos/runner.ts";
import { classifyMcpTool, openMcpBridge } from "./bridge.ts";
import {
  createHerdrInboxForwarder,
  createHostMcpBridge,
  parseHostBridgeCliArgs,
  parseHostBridgeGroups,
  probeMacosDeskPresence,
  startHostMcpBridgeSocket,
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
      extensions: {
        notes: {
          vault_dir: vaultDir,
        },
        macos: {
          calendar: false,
          reminders: false,
          contacts: false,
          notes: true,
          mail: false,
          imessage_read: false,
          imessage_send: false,
        },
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
      policy: {
        hosts: { "work-a": { trust_profile: "restricted" } },
      },
      extensions: {
        herdr: {
          enabled: true,
          session: "test-session",
          allowed_roots: [allowedDir],
          allowed_machines: ["work-a"],
          restricted_read_roots: { "work-a": ["/srv/public"] },
          ignore_focused: true,
        },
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
        "schema_version: 2",
        "channels:",
        "  tell:",
        "    enabled: false",
        "extensions:",
        "  notes:",
        `    vault_dir: "${vaultDir}"`,
        "  macos:",
        "    calendar: false",
        "    reminders: false",
        "    contacts: false",
        "    notes: true",
        "    mail: false",
        "    imessage_read: false",
        "    imessage_send: false",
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

  it("supports optional repos (git_inspect) group with allowed_roots and sensitive-path containment", async () => {
    const base = await realpath(tmpdir());
    const dir = await mkdtemp(join(base, "ahb-repos-"));
    const allowedRoot = join(dir, "allowed");
    const repoDir = join(allowedRoot, "demo");
    const outsideRepo = join(dir, "outside-repo");
    await mkdir(repoDir, { recursive: true });
    await mkdir(outsideRepo, { recursive: true });

    const runGit = (cwd: string, args: string[]) => {
      const res = Bun.spawnSync(["/usr/bin/git", ...args], {
        cwd,
        stdout: "pipe",
        stderr: "pipe",
      });
      if (res.exitCode !== 0) {
        throw new Error(new TextDecoder().decode(res.stderr));
      }
    };

    try {
      for (const r of [repoDir, outsideRepo]) {
        runGit(r, ["init", "-q"]);
        runGit(r, ["config", "user.email", "test@example.com"]);
        runGit(r, ["config", "user.name", "Test User"]);
      }
      await writeFile(join(repoDir, "README.md"), "# Demo Repo\n");
      await writeFile(join(repoDir, ".env"), "SECRET_TOKEN=super-secret-value\n");
      runGit(repoDir, ["add", "README.md", ".env"]);
      runGit(repoDir, ["commit", "-q", "-m", "initial"]);

      await writeFile(join(outsideRepo, "README.md"), "# Outside\n");
      runGit(outsideRepo, ["add", "README.md"]);
      runGit(outsideRepo, ["commit", "-q", "-m", "initial"]);

      // Fail-closed when repos.enabled is false even if repos group is requested.
      const disabledBridge = createHostMcpBridge({
        groups: ["repos"],
        config: AgentConfigSchema.parse({
          extensions: {
            repos: { enabled: false, allowed_roots: [allowedRoot] },
          },
        }),
      });
      expect(disabledBridge.toolNames).toEqual([]);
      disabledBridge.close();

      // Enabled with allowed_roots exposes git_inspect and enforces containment locally.
      const bridge = createHostMcpBridge({
        groups: ["repos"],
        config: AgentConfigSchema.parse({
          extensions: {
            repos: { enabled: true, allowed_roots: [allowedRoot] },
          },
        }),
      });
      try {
        expect(bridge.toolNames).toEqual(["git_inspect"]);

        // Safe tracked file succeeds.
        const safeRes = await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "git_inspect",
            arguments: { action: "show_file", repository: repoDir, path: "README.md" },
          },
        });
        const safeOut = safeRes?.result as {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
        };
        expect(safeOut.isError).toBeUndefined();
        expect(safeOut.content[0]?.text).toContain("# Demo Repo");

        // Sensitive path (.env) is blocked locally.
        const envRes = await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "git_inspect",
            arguments: { action: "show_file", repository: repoDir, path: ".env" },
          },
        });
        const envOut = envRes?.result as {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
        };
        expect(envOut.isError).toBe(true);
        expect(envOut.content[0]?.text).not.toContain("super-secret-value");

        // Repo outside allowed_roots is rejected.
        const outsideRes = await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "git_inspect",
            arguments: { action: "overview", repository: outsideRepo },
          },
        });
        const outsideOut = outsideRes?.result as {
          isError?: boolean;
          content: Array<{ type: string; text: string }>;
        };
        expect(outsideOut.isError).toBe(true);
        expect(outsideOut.content[0]?.text).toContain("outside configured allowed_roots");
      } finally {
        bridge.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("forwards local and remote HerdrWatcher transitions to an authenticated Agent Inbox endpoint", async () => {
    expect(() =>
      createHerdrInboxForwarder({ url: "ftp://example.com", token: "secret-token-123456" }),
    ).toThrow(/http:\/\/ or https:\/\//);
    expect(() => createHerdrInboxForwarder({ url: "http://127.0.0.1:8766", token: "   " })).toThrow(
      /non-empty/,
    );
    expect(() =>
      parseHostBridgeCliArgs(["--groups", "herdr", "--inbox-url", "http://127.0.0.1:8766"], {}),
    ).toThrow(/HOST_MCP_BRIDGE_INBOX_TOKEN/);

    const inboxDb = new Database(":memory:");
    const inboxStore = new InboxStore(inboxDb);
    const token = "bridge-inbox-token-0123456789";
    const credentials = parseInboxTokens(`mac-bridge:${token}`);
    const received: Array<{
      client: string;
      kind: string;
      urgency: string;
      project: string | null;
      herdr: unknown;
      summary: string;
    }> = [];

    const inboxServer = startInboxServer({
      bind: "127.0.0.1",
      port: 0,
      credentials,
      store: inboxStore,
      onEvent(event) {
        received.push({
          client: event.client,
          kind: event.kind,
          urgency: event.urgency,
          project: event.project,
          herdr: event.herdr,
          summary: event.summary,
        });
      },
    });

    const runner = new StubRunner(() => ({
      exitCode: 0,
      stdout: JSON.stringify({
        result: {
          read: { pane_id: "w1:p1", text: "Waiting on user confirmation", truncated: false },
        },
      }),
      stderr: "",
    }));

    const config = AgentConfigSchema.parse({
      extensions: {
        herdr: {
          enabled: true,
          session: "test",
          allowed_machines: ["work-a"],
          ignore_focused: true,
        },
      },
    });

    const bridge = createHostMcpBridge({
      groups: ["herdr"],
      config,
      runner,
      herdrInbox: {
        url: inboxServer.url,
        token,
      },
    });

    try {
      expect(bridge.herdrWatcher).not.toBeNull();
      bridge.herdrWatcher?.watch(["local-worker"], ["blocked", "done"]);
      bridge.herdrWatcher?.watch(["remote-worker"], ["blocked", "done"], "work-a");

      await bridge.herdrWatcher?.reconcile(
        [
          {
            name: "local-worker",
            agent: "pi",
            agent_status: "blocked",
            pane_id: "w1:p1",
            tab_id: "w1:t1",
            workspace_id: "w1",
            cwd: "/tmp",
            focused: false,
            state_change_seq: 1,
          },
        ],
        "",
      );

      await bridge.herdrWatcher?.reconcile(
        [
          {
            name: "remote-worker",
            agent: "pi",
            agent_status: "done",
            pane_id: "w2:p2",
            tab_id: "w2:t1",
            workspace_id: "w2",
            cwd: "/tmp",
            focused: false,
            state_change_seq: 2,
          },
        ],
        "work-a",
      );

      expect(received).toHaveLength(2);
      expect(received[0]).toMatchObject({
        client: "mac-bridge",
        kind: "blocked",
        urgency: "high",
        project: "herdr:local",
        herdr: {
          machine: "local",
          agent: "local-worker",
          pane_id: "w1:p1",
          workspace_id: "w1",
        },
      });
      expect(received[0]?.summary).toContain('Herdr agent "local-worker" is blocked');

      expect(received[1]).toMatchObject({
        client: "mac-bridge",
        kind: "completed",
        urgency: "normal",
        project: "herdr:work-a",
        herdr: {
          machine: "work-a",
          agent: "remote-worker",
          pane_id: "w2:p2",
          workspace_id: "w2",
        },
      });
      expect(received[1]?.summary).toContain('[work-a] Herdr agent "remote-worker" is done');
    } finally {
      bridge.close();
      await inboxServer.stop();
      inboxDb.close();
    }
  });

  it("enforces 0600 socket permissions, canonical non-symlinked parent dirs, concurrent/sequential stdio<->socket round-trips, fail-closed allowlists, and clean SIGTERM unlink", async () => {
    expect(() =>
      parseHostBridgeCliArgs(["--listen-socket", "/tmp/a.sock", "--connect-socket", "/tmp/b.sock"]),
    ).toThrow(/mutually exclusive/);

    const base = await realpath(tmpdir());
    const dir = await mkdtemp(join(base, "ahb-sock-"));
    const sockDir = join(dir, "s");
    await mkdir(sockDir, { mode: 0o700 });
    await chmod(sockDir, 0o700);

    const symlinkParent = join(dir, "sym");
    await symlink(sockDir, symlinkParent);

    const wideDir = join(dir, "wide");
    await mkdir(wideDir, { mode: 0o755 });
    await chmod(wideDir, 0o755);

    const scriptPath = join(process.cwd(), "scripts/host-mcp-bridge.ts");
    const socketPath = join(sockDir, "b.sock");

    await writeFile(
      join(dir, "agent.yaml"),
      [
        "schema_version: 2",
        "channels:",
        "  tell:",
        "    enabled: false",
        "extensions:",
        "  macos:",
        "    calendar: false",
        "    reminders: false",
        "    contacts: false",
        "    notes: false",
        "    mail: false",
        "    imessage_read: false",
        "    imessage_send: false",
      ].join("\n"),
    );

    try {
      // 1. Rejects symlinked parent directory and non-0700 parent directory (fail-closed).
      const guardBridge = createHostMcpBridge({
        groups: ["macos"],
        config: AgentConfigSchema.parse({}),
      });
      try {
        await expect(
          startHostMcpBridgeSocket(guardBridge, { socketPath: join(symlinkParent, "x.sock") }),
        ).rejects.toThrow(/canonical, owner-only/);
        await expect(
          startHostMcpBridgeSocket(guardBridge, { socketPath: join(wideDir, "x.sock") }),
        ).rejects.toThrow(/canonical, owner-only/);
      } finally {
        guardBridge.close();
      }

      // 2. Spawn --listen-socket daemon subprocess and verify 0600 permissions.
      const daemon = Bun.spawn(
        [
          process.execPath,
          scriptPath,
          "--listen-socket",
          socketPath,
          "--groups",
          "macos,watch",
          "--root",
          dir,
        ],
        { stdin: "ignore", stdout: "pipe", stderr: "pipe" },
      );

      // Wait for socket to appear on disk.
      const deadline = Date.now() + 5000;
      let sockStat: Awaited<ReturnType<typeof lstat>> | null = null;
      while (Date.now() < deadline) {
        try {
          sockStat = await lstat(socketPath);
          if (sockStat.isSocket()) break;
        } catch {
          // Not bound yet
        }
        await Bun.sleep(25);
      }
      expect(sockStat?.isSocket()).toBe(true);
      expect((sockStat?.mode ?? 0) & 0o777).toBe(0o600);

      // 3. Sequential + concurrent JSON-RPC stdio<->socket round-trips via --connect-socket.
      const runProxySession = async (clientIndex: number) => {
        const proxy = Bun.spawn([process.execPath, scriptPath, "--connect-socket", socketPath], {
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        });
        const reader = proxy.stdout.getReader();
        const state = { buffer: "" };
        const send = (msg: Record<string, unknown>) => {
          proxy.stdin.write(`${JSON.stringify(msg)}\n`);
        };

        // Sequential pipelined requests within one proxy session.
        send({
          jsonrpc: "2.0",
          id: clientIndex * 10 + 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "t", version: "1" },
          },
        });
        send({
          jsonrpc: "2.0",
          id: clientIndex * 10 + 2,
          method: "tools/list",
          params: {},
        });
        send({
          jsonrpc: "2.0",
          id: clientIndex * 10 + 3,
          method: "tools/call",
          params: { name: "host_time", arguments: {} },
        });
        // Non-allowlisted tool fails closed over socket.
        send({
          jsonrpc: "2.0",
          id: clientIndex * 10 + 4,
          method: "tools/call",
          params: { name: "tell_notify", arguments: { body: "nope" } },
        });

        const initResp = JSON.parse(await readLineFromStream(reader, state)) as {
          id: number;
          result: { protocolVersion: string };
        };
        const listResp = JSON.parse(await readLineFromStream(reader, state)) as {
          id: number;
          result: { tools: Array<{ name: string }> };
        };
        const timeResp = JSON.parse(await readLineFromStream(reader, state)) as {
          id: number;
          result: { content: Array<{ type: string; text: string }> };
        };
        const deniedResp = JSON.parse(await readLineFromStream(reader, state)) as {
          id: number;
          error?: { code: number; message: string };
        };

        proxy.stdin.end();
        reader.releaseLock();
        const exitCode = await proxy.exited;

        expect(exitCode).toBe(0);
        expect(initResp.id).toBe(clientIndex * 10 + 1);
        expect(initResp.result.protocolVersion).toBe("2024-11-05");
        const toolNames = listResp.result.tools.map((t) => t.name);
        expect(toolNames).toContain("host_time");
        expect(toolNames).toContain("watch_sources");
        expect(toolNames).not.toContain("tell_notify");
        expect(toolNames).not.toContain("git_inspect");
        expect(JSON.parse(timeResp.result.content[0]?.text ?? "{}")).toHaveProperty("utc_iso");
        expect(deniedResp.error?.code).toBe(-32602);
        expect(deniedResp.error?.message).toContain("not allowlisted");
      };

      // Run 3 concurrent proxy clients + 1 sequential client afterwards.
      await Promise.all([runProxySession(1), runProxySession(2), runProxySession(3)]);
      await runProxySession(4);

      // 4. Interoperability with StdioMcpClient (openMcpBridge) through --connect-socket.
      const clientBridge = await openMcpBridge(
        {
          mac_host: {
            enabled: true,
            command: [process.execPath, scriptPath, "--connect-socket", socketPath],
            allow_tools: ["host_time"],
            timeout_ms: 5000,
          },
        },
        dir,
      );
      try {
        expect(clientBridge.tools.map((t) => t.name)).toEqual(["mcp_mac_host_host_time"]);
        const timeTool = clientBridge.tools[0];
        const out = await timeTool?.execute({}, {} as never, {} as never);
        expect(
          JSON.parse(out?.content?.[0]?.type === "text" ? out.content[0].text : "{}"),
        ).toHaveProperty("utc_iso");
      } finally {
        await clientBridge.close();
      }

      // 5. Clean SIGTERM shutdown unlinks the socket and exits 0.
      daemon.kill("SIGTERM");
      const daemonExit = await daemon.exited;
      expect(daemonExit).toBe(0);
      await expect(lstat(socketPath)).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports direct Linux-host Herdr + Repos supervision over Unix socket without a macOS bridge, preserving restricted_read_roots, ignore_focused, and Agent Inbox forwarding", async () => {
    // herdr_snapshot is classified read-only (Tier-1) across MCP bridges; mutating Herdr tools stay non-read (Tier-2).
    expect(classifyMcpTool("herdr_snapshot")).toBe("read");
    expect(classifyMcpTool("herdr_read")).toBe("read");
    expect(classifyMcpTool("git_inspect")).toBe("read");
    expect(classifyMcpTool("herdr_agent_start")).toBe("write");
    expect(classifyMcpTool("herdr_agent_prompt")).not.toBe("read");
    expect(classifyMcpTool("herdr_pane_close")).toBe("write");

    const base = await realpath(tmpdir());
    const dir = await mkdtemp(join(base, "ahb-linux-herdr-"));
    const sockDir = join(dir, "s");
    const allowedRoot = join(dir, "repos");
    await mkdir(sockDir, { mode: 0o700 });
    await chmod(sockDir, 0o700);
    await mkdir(allowedRoot, { recursive: true });

    const inboxDb = new Database(":memory:");
    const inboxStore = new InboxStore(inboxDb);
    const token = "linux-herdr-bridge-token-0123456789";
    const received: Array<{
      client: string;
      kind: string;
      urgency: string;
      project: string | null;
      summary: string;
      details: string | null;
    }> = [];

    const inboxServer = startInboxServer({
      bind: "127.0.0.1",
      port: 0,
      credentials: parseInboxTokens(`linux-herdr:${token}`),
      store: inboxStore,
      onEvent(event) {
        received.push({
          client: event.client,
          kind: event.kind,
          urgency: event.urgency,
          project: event.project,
          summary: event.summary,
          details: event.details,
        });
      },
    });

    const runner = new StubRunner((argv) => {
      if (argv.includes("status") && argv.includes("server")) {
        // Linux container host has no local Herdr GUI server; it supervises remote machines over SSH.
        return { exitCode: 1, stdout: "", stderr: "no local server" };
      }
      const machineIdx = argv.indexOf("--machine");
      const machine = machineIdx !== -1 ? argv[machineIdx + 1] : "";

      if (argv.includes("api") && argv.includes("snapshot")) {
        if (machine === "work-a") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                snapshot: {
                  workspaces: [
                    {
                      workspace_id: "w1",
                      label: "work-a",
                      focused: false,
                      tab_count: 1,
                      pane_count: 1,
                    },
                  ],
                  tabs: [
                    {
                      tab_id: "w1:t1",
                      workspace_id: "w1",
                      label: "main",
                      focused: false,
                      pane_count: 1,
                    },
                  ],
                  panes: [
                    {
                      pane_id: "w1:p1",
                      tab_id: "w1:t1",
                      workspace_id: "w1",
                      cwd: "/srv/work-a/app",
                      focused: true,
                      agent: "pi",
                      agent_status: "idle",
                    },
                  ],
                  agents: [
                    {
                      name: "focused-remote",
                      agent: "pi",
                      agent_status: "idle",
                      pane_id: "w1:p1",
                      tab_id: "w1:t1",
                      workspace_id: "w1",
                      cwd: "/srv/work-a/app",
                      focused: true,
                    },
                  ],
                },
              },
            }),
            stderr: "",
          };
        }
        if (machine === "work-phi") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                snapshot: {
                  workspaces: [],
                  tabs: [],
                  panes: [
                    {
                      pane_id: "w2:p1",
                      tab_id: "w2:t1",
                      workspace_id: "w2",
                      cwd: "/srv/private/phi",
                      focused: false,
                    },
                    {
                      pane_id: "w2:p2",
                      tab_id: "w2:t1",
                      workspace_id: "w2",
                      cwd: "/srv/public/docs",
                      focused: false,
                    },
                  ],
                  agents: [],
                },
              },
            }),
            stderr: "",
          };
        }
      }

      if (argv.includes("agent") && argv.includes("get")) {
        const target = argv[argv.length - 1];
        if (machine === "work-a" && target === "focused-remote") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                agent: {
                  name: "focused-remote",
                  agent: "pi",
                  agent_status: "idle",
                  pane_id: "w1:p1",
                  tab_id: "w1:t1",
                  workspace_id: "w1",
                  cwd: "/srv/work-a/app",
                  focused: true,
                },
              },
            }),
            stderr: "",
          };
        }
        if (machine === "work-phi" && target === "phi-secret") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                agent: {
                  name: "phi-secret",
                  agent: "pi",
                  agent_status: "blocked",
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
        if (machine === "work-phi" && target === "phi-public") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                agent: {
                  name: "phi-public",
                  agent: "pi",
                  agent_status: "idle",
                  pane_id: "w2:p2",
                  tab_id: "w2:t1",
                  workspace_id: "w2",
                  cwd: "/srv/public/docs",
                  focused: false,
                },
              },
            }),
            stderr: "",
          };
        }
      }

      if (argv.includes("agent") && argv.includes("list") && machine === "work-phi") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            result: {
              agents: [
                {
                  name: "phi-secret",
                  agent: "pi",
                  agent_status: "blocked",
                  pane_id: "w2:p1",
                  tab_id: "w2:t1",
                  workspace_id: "w2",
                  cwd: "/srv/private/phi",
                  focused: false,
                  state_change_seq: 1,
                },
                {
                  name: "phi-focused",
                  agent: "pi",
                  agent_status: "blocked",
                  pane_id: "w2:p3",
                  tab_id: "w2:t1",
                  workspace_id: "w2",
                  cwd: "/srv/public/docs",
                  focused: true,
                  state_change_seq: 2,
                },
              ],
            },
          }),
          stderr: "",
        };
      }

      if (argv.includes("read")) {
        const target = argv[argv.indexOf("read") + 1];
        if (target === "phi-public" || target === "w2:p2") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                read: { pane_id: "w2:p2", text: "public docs build ok", truncated: false },
              },
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            result: { read: { pane_id: "w2:p1", text: "PHI_SHOULD_NEVER_LEAK", truncated: false } },
          }),
          stderr: "",
        };
      }

      return { exitCode: 0, stdout: JSON.stringify({ result: {} }), stderr: "" };
    });

    const config = AgentConfigSchema.parse({
      policy: {
        hosts: { "work-phi": { trust_profile: "restricted" } },
      },
      extensions: {
        herdr: {
          enabled: true,
          session: "default",
          allowed_roots: [allowedRoot],
          allowed_machines: ["work-a", "work-phi"],
          restricted_read_roots: { "work-phi": ["/srv/public"] },
          ignore_focused: true,
        },
        repos: {
          enabled: true,
          allowed_roots: [allowedRoot],
        },
      },
    });

    const bridge = createHostMcpBridge({
      groups: ["herdr", "repos"],
      config,
      rootDir: dir,
      platform: "linux",
      runner,
      herdrInbox: { url: inboxServer.url, token },
      herdrRemotePollIntervalMs: 60_000,
    });

    const socketPath = join(sockDir, "linux-herdr.sock");
    const server = await startHostMcpBridgeSocket(bridge, { socketPath });
    const scriptPath = join(process.cwd(), "scripts/host-mcp-bridge.ts");

    try {
      // Linux-host bridge exposes ONLY herdr + repos tools (zero macOS tools).
      expect(bridge.toolNames).toContain("herdr_snapshot");
      expect(bridge.toolNames).toContain("herdr_read");
      expect(bridge.toolNames).toContain("herdr_watch");
      expect(bridge.toolNames).toContain("git_inspect");
      expect(bridge.toolNames).not.toContain("host_time");
      expect(bridge.toolNames).not.toContain("calendar_events");

      // Containerized agent connects via --connect-socket (or forced-command PQ SSH) with NO macOS bridge.
      const clientBridge = await openMcpBridge(
        {
          linux_herdr: {
            enabled: true,
            host: "linux-host",
            command: [process.execPath, scriptPath, "--connect-socket", socketPath],
            allow_tools: [
              "herdr_snapshot",
              "herdr_read",
              "herdr_watch",
              "herdr_agent_prompt",
              "git_inspect",
            ],
            approve_tools: ["herdr_agent_prompt"],
            timeout_ms: 5000,
          },
        },
        dir,
      );

      try {
        const tool = (name: string) => {
          const found = clientBridge.tools.find((t) => t.name === `mcp_linux_herdr_${name}`);
          if (!found) throw new Error(`Missing tool ${name}`);
          return found;
        };

        // 1. Supervises allowlisted remote machine work-a directly.
        const snapOut = await tool("herdr_snapshot").execute(
          { machine: "work-a" },
          {} as never,
          {} as never,
        );
        const snapText = snapOut?.content?.[0]?.type === "text" ? snapOut.content[0].text : "";
        expect(snapText).toContain("[host=linux-host server=linux_herdr]");
        const snapJson = JSON.parse(snapText.replace(/^\[[^\]]+\]\n/, "")) as {
          agents: Array<{ name: string }>;
        };
        expect(snapJson.agents[0]?.name).toBe("focused-remote");

        // 2. Rejects non-allowlisted machine.
        await expect(
          tool("herdr_snapshot").execute({ machine: "unlisted-box" }, {} as never, {} as never),
        ).rejects.toThrow(/not allowlisted/);

        // 3. Enforces restricted_read_roots on restricted machine work-phi.
        await expect(
          tool("herdr_read").execute(
            { target: "phi-secret", machine: "work-phi" },
            {} as never,
            {} as never,
          ),
        ).rejects.toThrow(/outside herdr\.restricted_read_roots/);

        const okRead = await tool("herdr_read").execute(
          { target: "phi-public", machine: "work-phi" },
          {} as never,
          {} as never,
        );
        const okReadText = okRead?.content?.[0]?.type === "text" ? okRead.content[0].text : "";
        expect(okReadText).toContain("public docs build ok");

        // 4. Enforces ignore_focused on remote focused pane.
        await expect(
          tool("herdr_agent_prompt").execute(
            { target: "focused-remote", prompt: "status?", machine: "work-a" },
            {} as never,
            {} as never,
          ),
        ).rejects.toThrow(/focused/);

        // 5. Starts remote HerdrWatcher via MCP tool and forwards blocked transition to Agent Inbox
        // without leaking restricted pane tail and while skipping focused panes.
        await tool("herdr_watch").execute(
          {
            action: "start",
            names: ["phi-secret", "phi-focused"],
            until: ["blocked"],
            machine: "work-phi",
          },
          {} as never,
          {} as never,
        );

        const deadline = Date.now() + 3000;
        while (received.length === 0 && Date.now() < deadline) {
          await Bun.sleep(20);
        }
        expect(received).toHaveLength(1);
        expect(received[0]).toMatchObject({
          client: "linux-herdr",
          kind: "blocked",
          urgency: "high",
          project: "herdr:work-phi",
        });
        expect(received[0]?.summary).toContain('[work-phi] Herdr agent "phi-secret" is blocked');
        expect(received[0]?.details).not.toContain("PHI_SHOULD_NEVER_LEAK");
      } finally {
        await clientBridge.close();
      }
    } finally {
      await server.close();
      await inboxServer.stop();
      inboxDb.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("probes macOS HIDIdleTime/IOConsoleLocked and heartbeats POST /v1/presence on start", async () => {
    const activeRunner = new StubRunner((argv) => {
      if (argv.includes("HIDIdleTime")) {
        return { exitCode: 0, stdout: '  "HIDIdleTime" = 42000000000\n', stderr: "" };
      }
      return { exitCode: 0, stdout: '  "IOConsoleLocked" = No\n', stderr: "" };
    });
    expect(await probeMacosDeskPresence(activeRunner, 300)).toEqual({
      state: "active",
      idle_seconds: 42,
      locked: false,
    });

    const lockedRunner = new StubRunner((argv) => {
      if (argv.includes("HIDIdleTime")) {
        return { exitCode: 0, stdout: '  "HIDIdleTime" = 5000000000\n', stderr: "" };
      }
      return { exitCode: 0, stdout: '  "IOConsoleLocked" = Yes\n', stderr: "" };
    });
    expect(await probeMacosDeskPresence(lockedRunner, 300)).toEqual({
      state: "away",
      idle_seconds: 5,
      locked: true,
    });

    const failingRunner = new StubRunner(() => ({ exitCode: 1, stdout: "", stderr: "no ioreg" }));
    expect(await probeMacosDeskPresence(failingRunner, 300)).toEqual({
      state: "away",
      idle_seconds: 300,
      locked: false,
    });

    // End-to-end heartbeat from host-mcp-bridge -> InboxServer /v1/presence.
    const inboxDb = new Database(":memory:");
    const presence = new DeskPresenceTracker({ autoScheduleTimers: false });
    const inboxServer = startInboxServer({
      bind: "127.0.0.1",
      port: 0,
      credentials: parseInboxTokens("mac-bridge:synthetic-bridge-token-0123456789"),
      store: new InboxStore(inboxDb),
      presence,
    });

    const bridge = createHostMcpBridge({
      groups: ["herdr"],
      platform: "darwin",
      runner: activeRunner,
      config: AgentConfigSchema.parse({}),
      herdrInbox: {
        url: inboxServer.url,
        token: "synthetic-bridge-token-0123456789",
      },
      startHerdrWatcher: false,
      presenceIntervalMs: 60_000,
      presenceIdleSeconds: 300,
    });

    try {
      await bridge.start();
      expect(presence.getState()).toBe("active");
      expect(presence.getSnapshot().reporters[0]).toMatchObject({
        client: "mac-bridge",
        state: "active",
        idleSeconds: 42,
        locked: false,
      });
    } finally {
      bridge.close();
      presence.stop();
      await inboxServer.stop();
      inboxDb.close();
    }
  });
});
