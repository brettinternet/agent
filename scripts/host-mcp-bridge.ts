#!/usr/bin/env bun
/**
 * Standalone, fail-closed stdio MCP server exposing ONLY explicitly allowlisted
 * host tool groups (`macos`, `herdr`, `watch`, `tell`) so a containerized Linux
 * agent can invoke host-native integrations outward over SSH
 * (`mlkem768x25519-sha256` KEX) while enforcing all local containment invariants
 * (`allowed_roots`, `restricted_read_roots`, `ignore_focused`, `O_NOFOLLOW`
 * vault confinement, `policy.deny`, and argv-only subprocess invocation).
 */
import {
  createHostMcpBridge,
  HOST_BRIDGE_TOOL_GROUPS,
  parseHostBridgeCliArgs,
  serveHostMcpBridge,
} from "../src/mcp/host-bridge.ts";

function printUsage(): void {
  process.stderr.write(
    [
      "Usage: bun scripts/host-mcp-bridge.ts --groups <list> [options]",
      "",
      "Fail-closed stdio JSON-RPC 2.0 MCP server for explicitly allowlisted host tool groups.",
      "Exposes zero tools unless --groups (or HOST_MCP_BRIDGE_GROUPS) is provided.",
      "",
      "Options:",
      `  --groups <list>       Comma-separated allowlisted groups: ${HOST_BRIDGE_TOOL_GROUPS.join(",")}`,
      "  --group <name>        Add a single allowlisted group (repeatable)",
      "  --allow-tools <list>  Optional comma-separated per-tool allowlist intersection",
      "  --root <dir>          Agent config root containing agent.yaml / agent.local.yaml (default: cwd)",
      "  --state-db <path>     Optional SQLite DB path for WatchStore/HerdrWatcher (default: :memory:)",
      "  -h, --help            Show this help message",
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

  const bridge = createHostMcpBridge({
    groups: cli.groups,
    allowTools: cli.allowTools,
    rootDir: cli.rootDir,
    stateDbPath: cli.stateDbPath,
    env: process.env,
  });

  const controller = new AbortController();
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
