#!/usr/bin/env bun
/**
 * Standalone, fail-closed MCP server exposing ONLY explicitly allowlisted
 * host tool groups (`macos`, `herdr`, `watch`, `tell`, `repos`, `system`) so a containerized
 * Linux agent can invoke host-native integrations outward over SSH
 * (`mlkem768x25519-sha256` KEX) while enforcing all local containment invariants
 * (`allowed_roots`, `restricted_read_roots`, `ignore_focused`, `O_NOFOLLOW`
 * vault confinement, `policy.deny`, and argv-only subprocess invocation).
 *
 * Supports three modes:
 * - Default stdio JSON-RPC 2.0 server (or `--profile <name>` for a scoped macOS profile)
 * - `--listen-socket <path>`: Aqua LaunchAgent owner-only (0600) Unix-socket daemon
 *   (also opens `host-mcp-bridge-<profile>.sock` for any `extensions.macos.bridge_profiles`)
 * - `--connect-socket <path>`: stdio-to-socket JSON-RPC 2.0 proxy for SSH forced commands
 */
import { loadConfig } from "../src/config.ts";
import { getExtensionConfig } from "../src/extensions/registry.ts";
import { macosExtension } from "../src/macos/extension.ts";
import {
  createHostMcpBridge,
  HOST_BRIDGE_TOOL_GROUPS,
  type HostMcpSocketServer,
  parseHostBridgeCliArgs,
  proxyStdioToSocket,
  resolveBridgeProfileSocketPath,
  serveHostMcpBridge,
  startHostMcpBridgeSocket,
} from "../src/mcp/host-bridge.ts";

function printUsage(): void {
  process.stderr.write(
    [
      "Usage: bun scripts/host-mcp-bridge.ts --groups <list> [options]",
      "       bun scripts/host-mcp-bridge.ts --profile <name> [options]",
      "       bun scripts/host-mcp-bridge.ts --listen-socket <path> --groups <list> [options]",
      "       bun scripts/host-mcp-bridge.ts --connect-socket <path>",
      "",
      "Fail-closed JSON-RPC 2.0 MCP bridge for explicitly allowlisted host tool groups.",
      "Exposes zero tools unless --groups (or HOST_MCP_BRIDGE_GROUPS) or --profile is provided.",
      "",
      "Options:",
      `  --groups <list>          Comma-separated allowlisted groups: ${HOST_BRIDGE_TOOL_GROUPS.join(",")}`,
      "  --group <name>           Add a single allowlisted group (repeatable)",
      "  --profile <name>         Serve a single scoped profile from extensions.macos.bridge_profiles",
      "  --allow-tools <list>     Optional comma-separated per-tool allowlist intersection",
      "  --root <dir>             Agent config root containing agent.yaml / agent.local.yaml (default: cwd)",
      "  --state-db <path>        Optional SQLite DB path for WatchStore/HerdrWatcher (default: :memory:)",
      "  --listen-socket <path>   Run persistent daemon on an owner-only (0600) Unix domain socket",
      "  --connect-socket <path>  Proxy stdio JSON-RPC 2.0 to an existing owner-only Unix domain socket",
      "  --inbox-url <url>        Forward HerdrWatcher transitions to Agent Inbox POST /v1/events",
      "  --inbox-token <token>    Bearer token for --inbox-url (prefer HOST_MCP_BRIDGE_INBOX_TOKEN env)",
      "  --watch-herdr            Start persistent HerdrWatcher (auto-enabled with --inbox-url)",
      "  -h, --help               Show this help message",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  let cli: ReturnType<typeof parseHostBridgeCliArgs>;
  try {
    cli = parseHostBridgeCliArgs(process.argv.slice(2), process.env);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    printUsage();
    process.exit(1);
  }

  if (cli.help) {
    printUsage();
    process.exit(0);
  }

  const controller = new AbortController();

  if (cli.connectSocket) {
    let shuttingDown = false;
    const handleSignal = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      controller.abort();
      setTimeout(() => process.exit(0), 250).unref();
    };
    process.on("SIGTERM", handleSignal);
    process.on("SIGINT", handleSignal);
    try {
      await proxyStdioToSocket({
        socketPath: cli.connectSocket,
        signal: controller.signal,
      });
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    } finally {
      process.off("SIGTERM", handleSignal);
      process.off("SIGINT", handleSignal);
    }
    return;
  }

  const config = loadConfig(cli.rootDir, process.env);
  const macosConfig = getExtensionConfig(config.extensions, macosExtension);
  const bridgeProfiles = macosConfig.bridge_profiles ?? {};

  if (cli.profile) {
    const profileConfig = bridgeProfiles[cli.profile];
    if (!profileConfig) {
      const known = Object.keys(bridgeProfiles);
      process.stderr.write(
        `Unknown bridge profile "${cli.profile}". Configured profiles: ${known.join(", ") || "(none)"}\n`,
      );
      process.exit(1);
    }
    const profileBridge = createHostMcpBridge({
      groups: ["macos"],
      allowTools: cli.allowTools,
      config,
      rootDir: cli.rootDir,
      stateDbPath: cli.stateDbPath,
      macosProfile: { name: cli.profile, config: profileConfig },
      env: process.env,
    });
    if (cli.listenSocket) {
      const server = await startHostMcpBridgeSocket(profileBridge, {
        socketPath: cli.listenSocket,
        signal: controller.signal,
      });
      let shuttingDown = false;
      const handleSignal = () => {
        if (shuttingDown) return;
        shuttingDown = true;
        controller.abort();
        void server.close().finally(() => process.exit(0));
      };
      process.on("SIGTERM", handleSignal);
      process.on("SIGINT", handleSignal);
      try {
        await server.closed;
      } finally {
        process.off("SIGTERM", handleSignal);
        process.off("SIGINT", handleSignal);
        await server.close();
      }
      return;
    }
    let shuttingDown = false;
    const handleSignal = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      controller.abort();
      profileBridge.close();
      process.exit(0);
    };
    process.on("SIGTERM", handleSignal);
    process.on("SIGINT", handleSignal);
    try {
      await serveHostMcpBridge(profileBridge, { signal: controller.signal });
    } finally {
      process.off("SIGTERM", handleSignal);
      process.off("SIGINT", handleSignal);
      profileBridge.close();
    }
    return;
  }

  const bridge = createHostMcpBridge({
    groups: cli.groups,
    allowTools: cli.allowTools,
    config,
    rootDir: cli.rootDir,
    stateDbPath: cli.stateDbPath,
    herdrInbox:
      cli.inboxUrl && cli.inboxToken ? { url: cli.inboxUrl, token: cli.inboxToken } : null,
    startHerdrWatcher: cli.watchHerdr,
    env: process.env,
  });

  if (cli.listenSocket) {
    const servers: HostMcpSocketServer[] = [];
    const closeAll = async () => {
      await Promise.allSettled(servers.map((srv) => srv.close()));
    };

    try {
      servers.push(
        await startHostMcpBridgeSocket(bridge, {
          socketPath: cli.listenSocket,
          signal: controller.signal,
        }),
      );

      // Open additional scoped Unix sockets for any configured macOS bridge profiles
      // inside the same signed Aqua LaunchAgent process (preserving macOS TCC grants).
      if (cli.groups.includes("macos")) {
        for (const [profileName, profileConfig] of Object.entries(bridgeProfiles)) {
          const profileSocketPath = resolveBridgeProfileSocketPath(cli.listenSocket, profileName);
          const profileBridge = createHostMcpBridge({
            groups: ["macos"],
            config,
            rootDir: cli.rootDir,
            stateDbPath: cli.stateDbPath,
            macosProfile: { name: profileName, config: profileConfig },
            env: process.env,
          });
          try {
            servers.push(
              await startHostMcpBridgeSocket(profileBridge, {
                socketPath: profileSocketPath,
                signal: controller.signal,
              }),
            );
          } catch (error) {
            profileBridge.close();
            throw error;
          }
        }
      }
    } catch (error) {
      await closeAll();
      bridge.close();
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }

    let shuttingDown = false;
    const handleSignal = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      controller.abort();
      void closeAll().finally(() => {
        process.exit(0);
      });
    };

    process.on("SIGTERM", handleSignal);
    process.on("SIGINT", handleSignal);
    try {
      await Promise.all(servers.map((srv) => srv.closed));
    } finally {
      process.off("SIGTERM", handleSignal);
      process.off("SIGINT", handleSignal);
      await closeAll();
    }
    return;
  }

  let shuttingDown = false;
  const handleSignal = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    controller.abort();
    bridge.close();
    process.exit(0);
  };

  process.on("SIGTERM", handleSignal);
  process.on("SIGINT", handleSignal);

  try {
    await serveHostMcpBridge(bridge, { signal: controller.signal });
  } finally {
    process.off("SIGTERM", handleSignal);
    process.off("SIGINT", handleSignal);
    bridge.close();
  }
}

await main();
