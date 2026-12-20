import { createInterface } from "node:readline/promises";
import { loadConfig, resolveLocalPath } from "../config.ts";
import {
  inspectMcpAuthStore,
  isOAuthCredentialExpiring,
  loginOAuthMcpServer,
  openMcpAuthStore,
} from "./auth.ts";
import { getMcpRemoteServers } from "./config.ts";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,128}$/;
const FORBIDDEN_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "mcp-session-id",
  "mcp-protocol-version",
]);

function printUsage(): void {
  process.stdout.write(
    `${[
      "Usage:",
      "  task mcp:login -- <server> [--open] [--header <Name> ...] [--env <KEY> ...]",
      "  task mcp:logout -- <server>",
      "  task mcp:status",
    ].join("\n")}\n`,
  );
}

function requireTty(): void {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error("Interactive Terminal required");
  }
}

/** Reads a secret from TTY without echoing characters. */
async function promptSecret(label: string): Promise<string> {
  requireTty();
  process.stdout.write(`${label}: `);
  const stdin = process.stdin;
  const wasRaw = stdin.isRaw;
  stdin.setRawMode(true);
  stdin.resume();

  return await new Promise<string>((resolve, reject) => {
    let value = "";
    const cleanup = () => {
      stdin.off("data", onData);
      try {
        stdin.setRawMode(Boolean(wasRaw));
      } catch {
        // Ignore raw mode restore errors on closed TTY
      }
      stdin.pause();
    };
    const onData = (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      for (const ch of text) {
        if (ch === "\u0003") {
          cleanup();
          process.stdout.write("\n");
          reject(new Error("Cancelled"));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          process.stdout.write("\n");
          resolve(value.trim());
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          if (value.length > 0) value = value.slice(0, -1);
          continue;
        }
        if (ch >= " ") {
          value += ch;
        }
      }
    };
    stdin.on("data", onData);
  });
}

async function promptLine(label: string): Promise<string> {
  requireTty();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(`${label}: `)).trim();
  } finally {
    rl.close();
  }
}

interface ParsedArgs {
  subcommand: string;
  serverName?: string;
  openBrowser: boolean;
  headers: string[];
  envs: string[];
}

function parseCliArgs(argv: string[]): ParsedArgs {
  const [subcommand = "", ...rest] = argv;
  let serverName: string | undefined;
  let openBrowser = false;
  const headers: string[] = [];
  const envs: string[] = [];

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i] ?? "";
    if (arg === "--open") {
      openBrowser = true;
    } else if (arg === "--header" && rest[i + 1]) {
      headers.push(rest[++i] ?? "");
    } else if (arg === "--env" && rest[i + 1]) {
      envs.push(rest[++i] ?? "");
    } else if (!arg.startsWith("-") && !serverName) {
      serverName = arg;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { subcommand, serverName, openBrowser, headers, envs };
}

function resolveStateDir(rootDir: string): string {
  return resolveLocalPath(rootDir, process.env.AGENT_STATE_DIR || ".state") ?? `${rootDir}/.state`;
}

async function handleStatus(rootDir: string, stateDir: string): Promise<void> {
  const config = loadConfig(rootDir, process.env);
  const inspected = await inspectMcpAuthStore(stateDir);
  if (!inspected.ok) {
    throw new Error(`MCP auth store error: ${inspected.error}`);
  }

  const servers = Object.entries(getMcpRemoteServers(config.extensions));
  if (servers.length === 0 && inspected.summaries.size === 0) {
    process.stdout.write("No MCP servers configured.\n");
    return;
  }

  const seen = new Set<string>();
  for (const [name, srv] of servers) {
    seen.add(name);
    const stored = inspected.summaries.get(name);
    const state = srv.enabled ? "enabled" : "disabled";
    let authDetail: string = srv.auth.type;
    if (srv.transport === "http") {
      if (srv.auth.type === "oauth") {
        if (stored?.type !== "oauth") {
          authDetail = "oauth (not logged in)";
        } else if (stored.expiresAt !== undefined && stored.expiresAt <= Date.now()) {
          authDetail = stored.hasRefreshToken
            ? "oauth (expired; refresh token present)"
            : "oauth (expired; re-login required)";
        } else {
          const mins =
            stored.expiresAt !== undefined
              ? Math.max(0, Math.round((stored.expiresAt - Date.now()) / 60_000))
              : null;
          authDetail = mins !== null ? `oauth (valid, ~${mins}m left)` : "oauth (present)";
        }
      } else if (srv.auth.type === "bearer") {
        const hasEnv = Boolean(srv.auth.token_env && process.env[srv.auth.token_env]?.trim());
        const hasStored = stored?.type === "bearer";
        authDetail = hasEnv
          ? `bearer (env ${srv.auth.token_env})`
          : hasStored
            ? "bearer (stored in .state/mcp-auth.json)"
            : "bearer (missing)";
      } else if (srv.auth.type === "headers") {
        const count = Object.keys(srv.auth.header_envs).length + (stored?.headerNames?.length ?? 0);
        authDetail = count > 0 ? `headers (${count} configured)` : "headers (missing)";
      }
    } else if (stored?.type === "env") {
      authDetail = `stdio env (${stored.envNames?.length ?? 0} stored secret var(s))`;
    }
    process.stdout.write(
      `${name.padEnd(18)} ${state.padEnd(9)} ${srv.transport.padEnd(6)} ${authDetail}\n`,
    );
  }

  for (const [name, summary] of inspected.summaries) {
    if (seen.has(name)) continue;
    process.stdout.write(
      `${name.padEnd(18)} unconfigured    stored ${summary.type} credential (run \`task mcp:logout -- ${name}\` to remove)\n`,
    );
  }
}

async function handleLogout(stateDir: string, serverName: string): Promise<void> {
  const store = openMcpAuthStore(stateDir);
  try {
    await store.delete(serverName);
    process.stdout.write(`Removed stored MCP credentials for "${serverName}".\n`);
  } finally {
    await store.close();
  }
}

async function handleLogin(rootDir: string, stateDir: string, args: ParsedArgs): Promise<void> {
  requireTty();
  if (!args.serverName) {
    printUsage();
    throw new Error("Missing MCP server name");
  }

  const config = loadConfig(rootDir, process.env);
  const mcpServers = getMcpRemoteServers(config.extensions);
  const serverCfg = mcpServers[args.serverName];
  if (!serverCfg) {
    const known = Object.keys(mcpServers);
    throw new Error(
      `MCP server "${args.serverName}" not found in agent.yaml / agent.local.yaml` +
        (known.length > 0 ? ` (configured: ${known.join(", ")})` : ""),
    );
  }

  const store = openMcpAuthStore(stateDir);
  const abort = new AbortController();
  const onSignal = () => abort.abort();
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    if (
      serverCfg.transport === "http" &&
      serverCfg.auth.type === "oauth" &&
      args.envs.length === 0
    ) {
      const cred = await loginOAuthMcpServer(args.serverName, serverCfg, store, {
        env: process.env,
        signal: abort.signal,
        onAuthorizeUrl(authorizeUrl) {
          process.stdout.write(
            `\nOpen this URL in your browser to authorize MCP server "${args.serverName}":\n  ${authorizeUrl}\n\nWaiting for loopback callback...\n`,
          );
          if (args.openBrowser && process.platform === "darwin") {
            try {
              Bun.spawn(["open", authorizeUrl], { stdout: "ignore", stderr: "ignore" });
            } catch {
              // User can still open the printed URL manually
            }
          }
        },
      });
      const expiryNote = cred.expiresAt
        ? isOAuthCredentialExpiring(cred)
          ? " (short-lived token)"
          : ` (expires ${new Date(cred.expiresAt).toISOString()})`
        : "";
      process.stdout.write(
        `OAuth credentials saved privately in .state/mcp-auth.json for "${args.serverName}"${expiryNote}.\n` +
          "If the daemon is already running and this server was not connected at startup, run `task service:restart`.\n",
      );
      return;
    }

    if (serverCfg.transport === "http" && serverCfg.auth.type === "bearer") {
      const token = await promptSecret(`Enter bearer token for "${args.serverName}"`);
      if (!token) throw new Error("Token must not be empty");
      await store.set(args.serverName, {
        type: "bearer",
        token,
        updatedAt: Date.now(),
      });
      process.stdout.write(
        `Bearer token saved privately in .state/mcp-auth.json for "${args.serverName}".\n` +
          "Run `task service:restart` if the daemon is running.\n",
      );
      return;
    }

    if (serverCfg.transport === "http" && serverCfg.auth.type === "headers") {
      const targetHeaders = [...args.headers];
      const collected: Record<string, string> = {};
      if (targetHeaders.length > 0) {
        for (const headerName of targetHeaders) {
          if (!HEADER_NAME_RE.test(headerName) || FORBIDDEN_HEADERS.has(headerName.toLowerCase())) {
            throw new Error(`Invalid or forbidden header name: ${headerName}`);
          }
          const value = await promptSecret(`Enter value for header "${headerName}"`);
          if (!value) throw new Error(`Value for header "${headerName}" must not be empty`);
          collected[headerName] = value;
        }
      } else {
        process.stdout.write("Enter HTTP auth headers (leave header name empty to finish):\n");
        while (true) {
          const headerName = await promptLine("Header name");
          if (!headerName) break;
          if (!HEADER_NAME_RE.test(headerName) || FORBIDDEN_HEADERS.has(headerName.toLowerCase())) {
            throw new Error(`Invalid or forbidden header name: ${headerName}`);
          }
          const value = await promptSecret(`Value for "${headerName}"`);
          if (!value) throw new Error(`Value for header "${headerName}" must not be empty`);
          collected[headerName] = value;
        }
      }
      if (Object.keys(collected).length === 0) {
        throw new Error("No headers provided");
      }
      await store.modify(args.serverName, (current) => ({
        type: "headers",
        headers: {
          ...(current?.type === "headers" ? current.headers : {}),
          ...collected,
        },
        updatedAt: Date.now(),
      }));
      process.stdout.write(
        `Saved ${Object.keys(collected).length} auth header(s) in .state/mcp-auth.json for "${args.serverName}".\n` +
          "Run `task service:restart` if the daemon is running.\n",
      );
      return;
    }

    if (serverCfg.transport === "stdio") {
      const targetVars = [...args.envs];
      const collected: Record<string, string> = {};
      if (targetVars.length > 0) {
        for (const key of targetVars) {
          if (!ENV_NAME_RE.test(key)) {
            throw new Error(`Invalid environment variable name: ${key}`);
          }
          const value = await promptSecret(`Enter secret value for ${key}`);
          if (!value) throw new Error(`Value for ${key} must not be empty`);
          collected[key] = value;
        }
      } else {
        process.stdout.write(
          `Enter secret env vars for stdio MCP "${args.serverName}" (leave name empty to finish):\n`,
        );
        while (true) {
          const key = await promptLine("Env variable name");
          if (!key) break;
          if (!ENV_NAME_RE.test(key)) {
            throw new Error(`Invalid environment variable name: ${key}`);
          }
          const value = await promptSecret(`Secret value for ${key}`);
          if (!value) throw new Error(`Value for ${key} must not be empty`);
          collected[key] = value;
        }
      }
      if (Object.keys(collected).length === 0) {
        throw new Error("No environment variables provided");
      }
      await store.modify(args.serverName, (current) => ({
        type: "env",
        env: {
          ...(current?.type === "env" ? current.env : {}),
          ...collected,
        },
        updatedAt: Date.now(),
      }));
      process.stdout.write(
        `Saved ${Object.keys(collected).length} secret env var(s) in .state/mcp-auth.json for "${args.serverName}".\n` +
          "Run `task service:restart` if the daemon is running.\n",
      );
      return;
    }

    throw new Error(
      `MCP server "${args.serverName}" has auth.type="${serverCfg.auth.type}"; set auth.type to oauth, bearer, or headers to store credentials`,
    );
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await store.close();
  }
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  const rootDir = process.cwd();
  const stateDir = resolveStateDir(rootDir);

  if (args.subcommand === "status" || args.subcommand === "list") {
    await handleStatus(rootDir, stateDir);
    return;
  }
  if (args.subcommand === "logout") {
    if (!args.serverName) {
      printUsage();
      throw new Error("Missing MCP server name");
    }
    await handleLogout(stateDir, args.serverName);
    return;
  }
  if (args.subcommand === "login") {
    await handleLogin(rootDir, stateDir, args);
    return;
  }
  printUsage();
  process.exitCode = 1;
}

if (import.meta.main) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
