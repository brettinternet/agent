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
 * - Default stdio JSON-RPC 2.0 server
 * - `--listen-socket <path>`: Aqua LaunchAgent owner-only (0600) Unix-socket daemon
 * - `--connect-socket <path>`: stdio-to-socket JSON-RPC 2.0 proxy for SSH forced commands
 */
import {
  createHostMcpBridge,
  HOST_BRIDGE_TOOL_GROUPS,
  parseHostBridgeCliArgs,
  proxyStdioToSocket,
  serveHostMcpBridge,
  startHostMcpBridgeSocket,
} from "../src/mcp/host-bridge.ts";

function printUsage(): void {
  process.stderr.write(
    [
      "Usage: bun scripts/host-mcp-bridge.ts --groups <list> [options]",
      "       bun scripts/host-mcp-bridge.ts --listen-socket <path> --groups <list> [options]",
      "       bun scripts/host-mcp-bridge.ts --connect-socket <path>",
      "",
      "Fail-closed JSON-RPC 2.0 MCP bridge for explicitly allowlisted host tool groups.",
      "Exposes zero tools unless --groups (or HOST_MCP_BRIDGE_GROUPS) is provided.",
      "",
      "Options:",
      `  --groups <list>          Comma-separated allowlisted groups: ${HOST_BRIDGE_TOOL_GROUPS.join(",")}`,
      "  --group <name>           Add a single allowlisted group (repeatable)",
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

  const bridge = createHostMcpBridge({
    groups: cli.groups,
    allowTools: cli.allowTools,
    rootDir: cli.rootDir,
    stateDbPath: cli.stateDbPath,
    herdrInbox:
      cli.inboxUrl && cli.inboxToken ? { url: cli.inboxUrl, token: cli.inboxToken } : null,
    startHerdrWatcher: cli.watchHerdr,
    env: process.env,
  });

  if (cli.listenSocket) {
    let server: Awaited<ReturnType<typeof startHostMcpBridgeSocket>>;
    try {
      server = await startHostMcpBridgeSocket(bridge, {
        socketPath: cli.listenSocket,
        signal: controller.signal,
      });
    } catch (error) {
      bridge.close();
      process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
      process.exit(1);
    }

    let shuttingDown = false;
    const handleSignal = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      controller.abort();
      void server.close().finally(() => {
        process.exit(0);
      });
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
