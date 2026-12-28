import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { chmod, lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentConfigSchema } from "../config.ts";
import { getExtensionConfig } from "../extensions/registry.ts";
import { startMockHerdrCoreServer } from "../herdr/test-mock.ts";
import { DeskPresenceTracker } from "../inbox/presence.ts";
import { parseInboxTokens, startInboxServer } from "../inbox/server.ts";
import { InboxStore } from "../inbox/store.ts";
import { macosExtension } from "../macos/extension.ts";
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

  it("serves system tools only with the system group and gates them on enabled/allow_actions", async () => {
    expect(parseHostBridgeGroups("system")).toEqual(["system"]);
    const systemConfig = (system: Record<string, unknown>) =>
      AgentConfigSchema.parse({ extensions: { system } });
    const toolNamesFor = (
      groups: Parameters<typeof createHostMcpBridge>[0]["groups"],
      system: Record<string, unknown>,
      allowTools?: string[],
    ) => {
      const bridge = createHostMcpBridge({
        groups,
        allowTools,
        config: systemConfig(system),
        platform: "darwin",
      });
      const names = [...bridge.toolNames];
      bridge.close();
      return names;
    };

    const all = { enabled: true, allow_actions: true };
    expect(toolNamesFor([], all)).toEqual([]);
    expect(toolNamesFor(["tell"], all)).not.toContain("system_action");
    expect(toolNamesFor(["system"], { enabled: true, allow_actions: false })).toEqual([
      "system_info",
    ]);
    expect(toolNamesFor(["system"], all)).toEqual(["system_info", "system_action"]);
    expect(toolNamesFor(["system"], { enabled: false, allow_actions: true })).toEqual([]);
    expect(toolNamesFor(["system"], all, ["system_info"])).toEqual(["system_info"]);

    // keep_awake starts a caffeinate assertion bounded by its duration; cancel and close stop it.
    const spawned: Array<{ durationSeconds: number; stopped: boolean }> = [];
    const bridge = createHostMcpBridge({
      groups: ["system"],
      config: systemConfig(all),
      platform: "darwin",
      runner: new StubRunner(() => ({ exitCode: 0, stdout: "", stderr: "" })),
      spawnKeepAwake: (durationSeconds) => {
        const entry = { durationSeconds, stopped: false };
        spawned.push(entry);
        return {
          pid: 4242,
          startedAt: Date.now(),
          expiresAt: Date.now() + durationSeconds * 1000,
          stop() {
            entry.stopped = true;
          },
        };
      },
    });
    const callAction = async (args: Record<string, unknown>) => {
      const res = await bridge.handleMessage({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "system_action", arguments: args },
      });
      const result = res?.result as { isError?: boolean; content: Array<{ text: string }> };
      return { isError: result.isError, text: result.content[0]?.text ?? "" };
    };
    try {
      const started = await callAction({ action: "keep_awake", duration_minutes: 10 });
      expect(started.isError).toBeUndefined();
      expect(started.text).toContain("keep-awake active for 10 minutes");
      expect(spawned).toEqual([{ durationSeconds: 600, stopped: false }]);

      const cancelled = await callAction({ action: "cancel_keep_awake" });
      expect(cancelled.text).toContain("Cancelled active agent keep-awake");
      expect(spawned[0]?.stopped).toBe(true);
      expect((await callAction({ action: "cancel_keep_awake" })).text).toContain(
        "No active agent keep-awake",
      );

      await callAction({ action: "keep_awake", duration_minutes: 5 });
      expect(spawned[1]).toEqual({ durationSeconds: 300, stopped: false });
    } finally {
      bridge.close();
    }
    expect(spawned[1]?.stopped).toBe(true);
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

    let failSends = false;
    const herdrMock = await startMockHerdrCoreServer({
      onCall: (method) => {
        if (method === "terminal.send" && failSends) throw new Error("settle timeout");
        return undefined;
      },
      terminals: [
        {
          address: "t1",
          name: "blocked_worker",
          argv: ["pi"],
          cwd: allowedDir,
          labels: { role: "worker" },
          state: "live",
          status: { state: "blocked", app: "pi", kind: "permission" },
          status_ms: 1000,
          turn: 1,
          reported: true,
        },
        {
          address: "work-a/t1",
          name: "restricted_bad",
          argv: ["pi"],
          cwd: "/srv/private/phi",
          labels: { role: "reviewer" },
          state: "live",
          status: { state: "idle", app: "pi" },
          status_ms: 1000,
          turn: 1,
          reported: true,
        },
        {
          address: "work-a/t2",
          name: "restricted_ok",
          argv: ["pi"],
          cwd: "/srv/public/app",
          labels: { role: "worker" },
          state: "live",
          status: { state: "idle", app: "pi" },
          status_ms: 1000,
          turn: 1,
          reported: true,
        },
      ],
      readTextByAddress: { "work-a/t2": "public output" },
    });

    const config = AgentConfigSchema.parse({
      policy: {
        hosts: { "work-a": { trust_profile: "restricted" } },
      },
      extensions: {
        herdr: {
          enabled: true,
          session: "test-session",
          socket: herdrMock.socketPath,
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
    });

    try {
      // 1. allowed_roots blocks outside dir and symlink escaping allowed_roots.
      for (const badCwd of [outsideDir, join(allowedDir, "escape-link")]) {
        const res = await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "herdr_open",
            arguments: { cwd: badCwd, workspace_label: "sp-test", tab_label: "tb-test" },
          },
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

      // 4. Status guard refuses prompting a blocked terminal.
      const blockedPrompt = await bridge.handleMessage({
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "herdr_agent_prompt",
          arguments: { target: "blocked_worker", prompt: "hello" },
        },
      });
      const blockedRes = blockedPrompt?.result as {
        isError?: boolean;
        content: Array<{ type: string; text: string }>;
      };
      expect(blockedRes.isError).toBe(true);
      expect(blockedRes.content[0]?.text).toContain("blocked");

      // 5. Fleet labels: snapshot filter and agent start validate identically through the bridge.
      const call = async (id: number, name: string, args: Record<string, unknown>) => {
        const res = await bridge.handleMessage({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name, arguments: args },
        });
        return res?.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
      };
      const paneIds = (res: { content: Array<{ text: string }> }) => {
        const parsed = JSON.parse(res.content[0]?.text ?? "{}") as {
          agents: Array<{ pane_id: string }>;
          panes: Array<{ pane_id: string }>;
        };
        return [parsed.agents.map((a) => a.pane_id), parsed.panes.map((p) => p.pane_id)];
      };
      const localWorkers = await call(5, "herdr_snapshot", { labels: { role: "worker" } });
      expect(localWorkers.isError).toBeUndefined();
      expect(paneIds(localWorkers)).toEqual([["t1"], ["t1"]]);
      const remoteWorkers = await call(6, "herdr_snapshot", {
        machine: "work-a",
        labels: { role: "worker" },
      });
      expect(paneIds(remoteWorkers)).toEqual([["work-a/t2"], ["work-a/t2"]]);

      let id = 7;
      const invalidArgs = async (name: string, args: Record<string, unknown>) => {
        const res = await bridge.handleMessage({
          jsonrpc: "2.0",
          id: id++,
          method: "tools/call",
          params: { name, arguments: args },
        });
        return (res as { error?: { code: number; message: string } } | null)?.error;
      };
      for (const labels of [{ owner: "me" }, { "herdr.space": "main" }, { bl: "BL 1; rm" }]) {
        expect((await invalidArgs("herdr_snapshot", { labels }))?.code).toBe(-32602);
        const startError = await invalidArgs("herdr_agent_start", {
          name: "labelled",
          cwd: allowedDir,
          workspace_label: "sp-bridge",
          tab_label: "labelled",
          use_primary_checkout: true,
          watch: false,
          labels,
        });
        expect(startError?.code).toBe(-32602);
        expect(startError?.message).toContain("labels");
      }
      // Missing workspace_label or tab_label fails schema validation before terminal.run.
      expect((await invalidArgs("herdr_open", { cwd: allowedDir }))?.code).toBe(-32602);
      expect(
        (
          await invalidArgs("herdr_agent_start", {
            name: "headless",
            cwd: allowedDir,
            use_primary_checkout: true,
          })
        )?.code,
      ).toBe(-32602);
      expect(herdrMock.calls.filter((c) => c.method === "terminal.run")).toHaveLength(0);

      const fleetLabels = { bl: "BL-1", repo: "agent", branch: "main", role: "worker", run: "r1" };
      const started = await call(id++, "herdr_agent_start", {
        name: "labelled",
        cwd: allowedDir,
        workspace_label: "sp-bridge",
        tab_label: "labelled",
        use_primary_checkout: true,
        watch: false,
        labels: fleetLabels,
      });
      expect(started.isError).toBeUndefined();
      const runCall = herdrMock.calls.find((c) => c.method === "terminal.run");
      expect(runCall?.params.keep).toBe(true);
      expect(runCall?.params.labels).toEqual({
        ...fleetLabels,
        "herdr.space": "sp-bridge",
        "herdr.tab": "labelled",
      });

      // 6. First-prompt delivery is reported with the same shape for delivered and undelivered.
      const startPrompted = async (name: string) => {
        const res = await call(id++, "herdr_agent_start", {
          name,
          cwd: allowedDir,
          workspace_label: "sp-bridge",
          tab_label: name,
          prompt: "run tests",
          use_primary_checkout: true,
          watch: false,
        });
        expect(res.isError).toBeUndefined();
        return JSON.parse(res.content[0]?.text ?? "{}") as Record<string, unknown>;
      };
      const delivered = await startPrompted("bridged-ok");
      expect(delivered).toMatchObject({ name: "bridged-ok", kind: "pi", prompted: true });
      expect(delivered.status).toBe("working");
      failSends = true;
      const undelivered = await startPrompted("bridged-lost");
      expect(undelivered).toMatchObject({ name: "bridged-lost", kind: "pi", prompted: false });
      expect(undelivered.status).toBe("idle");
      expect(String(undelivered.reason)).toContain(`herdr_read ${String(undelivered.paneId)}`);
      expect(Object.keys(undelivered).sort()).toEqual([...Object.keys(delivered), "reason"].sort());
    } finally {
      bridge.close();
      await herdrMock.close();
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
        expect(bridge.toolNames).toEqual(["git_inspect", "backlog_inspect"]);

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

    const herdrMock = await startMockHerdrCoreServer({
      terminals: [
        {
          address: "t1",
          name: "local-worker",
          argv: ["pi"],
          cwd: "/tmp",
          state: "live",
          status: { state: "blocked", app: "pi" },
          status_ms: 1000,
          turn: 1,
          reported: true,
        },
        {
          address: "work-a/t2",
          name: "remote-worker",
          argv: ["pi"],
          cwd: "/tmp",
          state: "live",
          status: { state: "done", app: "pi" },
          status_ms: 2000,
          turn: 2,
          reported: true,
        },
      ],
      readTextByAddress: { t1: "Waiting on user confirmation" },
    });

    const config = AgentConfigSchema.parse({
      extensions: {
        herdr: {
          enabled: true,
          session: "test",
          socket: herdrMock.socketPath,
          allowed_machines: ["work-a"],
          ignore_focused: true,
        },
      },
    });

    const bridge = createHostMcpBridge({
      groups: ["herdr"],
      config,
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
            pane_id: "t1",
            tab_id: "t1",
            workspace_id: "local",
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
            pane_id: "work-a/t2",
            tab_id: "work-a/t2",
            workspace_id: "work-a",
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
          pane_id: "t1",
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
          pane_id: "work-a/t2",
        },
      });
      expect(received[1]?.summary).toContain('[work-a] Herdr agent "remote-worker" is done');
    } finally {
      bridge.close();
      await herdrMock.close();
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
    expect(classifyMcpTool("backlog_inspect")).toBe("read");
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

    const herdrMock = await startMockHerdrCoreServer({
      terminals: [
        {
          address: "work-a/t1",
          name: "blocked-remote",
          argv: ["pi"],
          cwd: "/srv/work-a/app",
          state: "live",
          status: { state: "blocked", app: "pi", kind: "permission" },
          status_ms: 1000,
          turn: 1,
          reported: true,
        },
        {
          address: "work-phi/t1",
          name: "phi-secret",
          argv: ["pi"],
          cwd: "/srv/private/phi",
          state: "live",
          status: { state: "blocked", app: "pi", kind: "permission" },
          status_ms: 1000,
          turn: 1,
          reported: true,
        },
        {
          address: "work-phi/t2",
          name: "phi-public",
          argv: ["pi"],
          cwd: "/srv/public/docs",
          state: "live",
          status: { state: "idle", app: "pi" },
          status_ms: 1000,
          turn: 1,
          reported: true,
        },
      ],
      readTextByAddress: {
        "work-phi/t1": "PHI_SHOULD_NEVER_LEAK",
        "work-phi/t2": "public docs build ok",
      },
    });

    const config = AgentConfigSchema.parse({
      policy: {
        hosts: { "work-phi": { trust_profile: "restricted" } },
      },
      extensions: {
        herdr: {
          enabled: true,
          session: "default",
          socket: herdrMock.socketPath,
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
        expect(snapJson.agents[0]?.name).toBe("blocked-remote");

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

        // 4. Enforces status guard on remote blocked terminal.
        await expect(
          tool("herdr_agent_prompt").execute(
            { target: "blocked-remote", prompt: "status?", machine: "work-a" },
            {} as never,
            {} as never,
          ),
        ).rejects.toThrow(/blocked/);

        // 5. Starts remote HerdrWatcher via MCP tool and forwards blocked transition to Agent Inbox
        // without leaking restricted pane tail.
        await tool("herdr_watch").execute(
          {
            action: "start",
            names: ["phi-secret"],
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
      await herdrMock.close();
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

  it("strictly confines macos bridge profiles to scoped calendars, reminder lists, and notes while hiding personal data", async () => {
    const jxaPayloads: Array<Record<string, unknown>> = [];
    const runner: CommandRunner = {
      async exec(argv) {
        if (argv[0] === "/usr/bin/osascript") {
          const payload = JSON.parse(argv[argv.length - 1] ?? "{}") as Record<string, unknown>;
          jxaPayloads.push(payload);
          if ("writableOnly" in payload) {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                {
                  id: "c1",
                  name: "Family",
                  account: "iCloud",
                  type: "caldav",
                  writable: true,
                  is_default: true,
                },
                {
                  id: "c2",
                  name: "Personal",
                  account: "iCloud",
                  type: "caldav",
                  writable: true,
                  is_default: false,
                },
                {
                  id: "c3",
                  name: "Birthdays",
                  account: "Other",
                  type: "birthday",
                  writable: true,
                  is_default: false,
                },
              ]),
              stderr: "",
            };
          }
          if ("fromIso" in payload) {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                {
                  id: "e1",
                  calendar: "Family",
                  summary: "Soccer Practice",
                  start: "2026-04-20T17:00:00.000Z",
                  end: "2026-04-20T18:00:00.000Z",
                  location: "",
                  all_day: false,
                },
                {
                  id: "e2",
                  calendar: "Personal",
                  summary: "Private Appointment",
                  start: "2026-04-20T19:00:00.000Z",
                  end: "2026-04-20T20:00:00.000Z",
                  location: "",
                  all_day: false,
                },
              ]),
              stderr: "",
            };
          }
          if ("events" in payload) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                created_count: 1,
                skipped_count: 0,
                created: [
                  {
                    id: "e3",
                    calendar: "Family",
                    title: "Family Dinner",
                    start: "2026-04-21T18:00:00.000Z",
                    end: "2026-04-21T19:00:00.000Z",
                  },
                ],
                skipped: [],
              }),
              stderr: "",
            };
          }
          if ("includeCompleted" in payload) {
            return {
              exitCode: 0,
              stdout: JSON.stringify([
                {
                  id: "r1",
                  list: "Grocery",
                  title: "Milk",
                  completed: false,
                  due: null,
                  priority: 0,
                },
                {
                  id: "r2",
                  list: "To Do",
                  title: "Private Task",
                  completed: false,
                  due: null,
                  priority: 0,
                },
              ]),
              stderr: "",
            };
          }
          if ("list" in payload && "title" in payload) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({ id: "r3", list: payload.list, title: payload.title }),
              stderr: "",
            };
          }
        }
        return { exitCode: 0, stdout: "[]", stderr: "" };
      },
    };

    const config = AgentConfigSchema.parse({
      schema_version: 2,
      extensions: {
        macos: {
          calendar: true,
          reminders: true,
          contacts: true,
          notes: true,
          mail: true,
          imessage_read: true,
          imessage_send: true,
          bridge_profiles: {
            family: {
              calendars: ["Family", "Birthdays"],
              write_calendars: ["Family"],
              reminder_lists: ["Family Todo", "Grocery", "Costco", "Trader Joe's"],
              notes_read_folders: ["Family"],
              notes_write_folders: ["Family"],
              notes_default_folder: "Family",
            },
          },
        },
      },
    });
    const familyProfile = getExtensionConfig(config.extensions, macosExtension).bridge_profiles
      ?.family;
    expect(familyProfile).toBeDefined();
    if (!familyProfile) return;

    const bridge = createHostMcpBridge({
      groups: ["macos", "herdr", "watch", "system"],
      platform: "darwin",
      runner,
      config,
      macosProfile: { name: "family", config: familyProfile },
    });

    try {
      // Personal/developer/comms tools must never register on a scoped macOS profile.
      expect(bridge.toolNames).not.toContain("contacts_search");
      expect(bridge.toolNames).not.toContain("mail_search");
      expect(bridge.toolNames).not.toContain("imessage_recent");
      expect(bridge.toolNames).not.toContain("imessage_send");
      expect(bridge.toolNames).not.toContain("herdr_snapshot");
      expect(bridge.toolNames).not.toContain("system_info");
      expect(bridge.toolNames).toContain("calendar_list");
      expect(bridge.toolNames).toContain("reminders_list");
      expect(bridge.toolNames).toContain("notes_search");

      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const res = await bridge.handleMessage({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        });
        return res?.result as { isError?: boolean; content: Array<{ type: string; text: string }> };
      };

      // calendar_list hides Personal and marks Birthdays read-only.
      const calListRes = await call("calendar_list");
      expect(calListRes.isError).toBeUndefined();
      const cals = JSON.parse(calListRes.content[0]?.text ?? "[]") as Array<{
        name: string;
        writable: boolean;
      }>;
      expect(cals.map((c) => c.name)).toEqual(["Family", "Birthdays"]);
      expect(cals.find((c) => c.name === "Family")?.writable).toBe(true);
      expect(cals.find((c) => c.name === "Birthdays")?.writable).toBe(false);

      // calendar_events rejects Personal and filters out Personal events defensively.
      const blockedCal = await call("calendar_events", {
        from_iso: "2026-04-20T00:00:00.000Z",
        to_iso: "2026-04-21T00:00:00.000Z",
        calendar: "Personal",
      });
      expect(blockedCal.isError).toBe(true);
      expect(blockedCal.content[0]?.text).toContain("not accessible");

      const allowedCal = await call("calendar_events", {
        from_iso: "2026-04-20T00:00:00.000Z",
        to_iso: "2026-04-21T00:00:00.000Z",
      });
      expect(allowedCal.isError).toBeUndefined();
      const evs = JSON.parse(allowedCal.content[0]?.text ?? "[]") as Array<{ calendar: string }>;
      expect(evs.map((e) => e.calendar)).toEqual(["Family"]);

      // calendar_create blocks Personal and read-only Birthdays, allows Family (and defaults omitted calendar to Family).
      const blockedCreate = await call("calendar_create", {
        title: "Sneaky",
        start_iso: "2026-04-21T18:00:00.000Z",
        end_iso: "2026-04-21T19:00:00.000Z",
        calendar: "Personal",
      });
      expect(blockedCreate.isError).toBe(true);
      expect(blockedCreate.content[0]?.text).toContain("not writable");

      const blockedReadOnlyCreate = await call("calendar_create", {
        title: "Sneaky",
        start_iso: "2026-04-21T18:00:00.000Z",
        end_iso: "2026-04-21T19:00:00.000Z",
        calendar: "Birthdays",
      });
      expect(blockedReadOnlyCreate.isError).toBe(true);

      const allowedCreate = await call("calendar_create", {
        title: "Family Dinner",
        start_iso: "2026-04-21T18:00:00.000Z",
        end_iso: "2026-04-21T19:00:00.000Z",
      });
      expect(allowedCreate.isError).toBeUndefined();
      const lastCreatePayload = jxaPayloads.at(-1) as { events?: Array<{ calendar?: string }> };
      expect(lastCreatePayload.events?.[0]?.calendar).toBe("Family");

      // reminders_list and reminders_add hide/block To Do while allowing Grocery.
      const blockedRemList = await call("reminders_list", { list: "To Do" });
      expect(blockedRemList.isError).toBe(true);
      expect(blockedRemList.content[0]?.text).toContain("not accessible");

      const remList = await call("reminders_list");
      expect(remList.isError).toBeUndefined();
      const rems = JSON.parse(remList.content[0]?.text ?? "[]") as Array<{ list: string }>;
      expect(rems.map((r) => r.list)).toEqual(["Grocery"]);

      const blockedRemAdd = await call("reminders_add", { list: "To Do", title: "Private" });
      expect(blockedRemAdd.isError).toBe(true);

      const allowedRemAdd = await call("reminders_add", { list: "Costco", title: "Paper towels" });
      expect(allowedRemAdd.isError).toBeUndefined();
    } finally {
      bridge.close();
    }

    // Schema rejects write_calendars not in calendars.
    expect(() =>
      AgentConfigSchema.parse({
        schema_version: 2,
        extensions: {
          macos: {
            bridge_profiles: {
              bad: {
                calendars: ["Family"],
                write_calendars: ["Personal"],
              },
            },
          },
        },
      }),
    ).toThrow(/write_calendars/);
  });
});
