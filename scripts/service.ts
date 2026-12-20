#!/usr/bin/env bun
/**
 * Manage a reboot-safe host service for `agent`:
 * - macOS (`darwin`): launchd LaunchAgent (full daemon or Mac Host MCP Bridge)
 * - Linux (`linux`): systemd user unit (`agent-host-mcp-bridge.service`) for the Linux Host MCP Bridge
 * Usage: bun scripts/service.ts <install [--mode daemon|bridge ...]|start|stop|restart|status|logs|uninstall>
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "../src/config.ts";
import { getExtensionConfig } from "../src/extensions/registry.ts";
import { appBundlePaths, ensureMacosAppBundle } from "../src/macos/app-bundle.ts";
import { macosExtension } from "../src/macos/extension.ts";
import { type HostBridgeToolGroup, parseHostBridgeGroups } from "../src/mcp/host-bridge.ts";

export const SERVICE_LABEL = "com.local.agent";
export const SYSTEMD_BRIDGE_UNIT = "agent-host-mcp-bridge.service";
export const LAUNCHD_EXIT_TIMEOUT_SECONDS = 35;
export const DEFAULT_BRIDGE_GROUPS: readonly HostBridgeToolGroup[] = [
  "macos",
  "herdr",
  "watch",
  "tell",
];
export const DEFAULT_LINUX_BRIDGE_GROUPS: readonly HostBridgeToolGroup[] = ["herdr", "repos"];

export type ServiceMode = "daemon" | "bridge";

export interface BridgeLaunchOptions {
  socketPath: string;
  groups: readonly HostBridgeToolGroup[];
  allowTools?: readonly string[];
  stateDbPath?: string;
  inboxUrl?: string;
  watchHerdr?: boolean;
}

export interface ServiceInstallArgs {
  mode: ServiceMode;
  socketPath: string | null;
  groups: HostBridgeToolGroup[] | null;
  allowTools: string[] | null;
  stateDbPath: string | null;
  inboxUrl: string | null;
  watchHerdr: boolean;
}

export function parseServiceInstallArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): ServiceInstallArgs {
  let mode: ServiceMode = "daemon";
  let socketPath: string | null = null;
  const rawGroups: string[] = [];
  let allowTools: string[] | null = null;
  let stateDbPath: string | null = null;
  let inboxUrl: string | null = null;
  let watchHerdr = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--bridge") {
      mode = "bridge";
    } else if (arg === "--mode" && argv[i + 1] !== undefined) {
      const val = (argv[++i] ?? "").trim().toLowerCase();
      if (val !== "daemon" && val !== "bridge") {
        throw new Error(`Invalid --mode "${val}". Expected "daemon" or "bridge".`);
      }
      mode = val;
    } else if (arg?.startsWith("--mode=")) {
      const val = arg.slice("--mode=".length).trim().toLowerCase();
      if (val !== "daemon" && val !== "bridge") {
        throw new Error(`Invalid --mode "${val}". Expected "daemon" or "bridge".`);
      }
      mode = val;
    } else if (arg === "--socket" && argv[i + 1] !== undefined) {
      socketPath = (argv[++i] ?? "").trim() || null;
    } else if (arg?.startsWith("--socket=")) {
      socketPath = arg.slice("--socket=".length).trim() || null;
    } else if ((arg === "--groups" || arg === "--group") && argv[i + 1] !== undefined) {
      rawGroups.push(argv[++i] ?? "");
    } else if (arg?.startsWith("--groups=")) {
      rawGroups.push(arg.slice("--groups=".length));
    } else if (arg?.startsWith("--group=")) {
      rawGroups.push(arg.slice("--group=".length));
    } else if (arg === "--allow-tools" && argv[i + 1] !== undefined) {
      const items = (argv[++i] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      allowTools = [...(allowTools ?? []), ...items];
    } else if (arg?.startsWith("--allow-tools=")) {
      const items = arg
        .slice("--allow-tools=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      allowTools = [...(allowTools ?? []), ...items];
    } else if (arg === "--state-db" && argv[i + 1] !== undefined) {
      stateDbPath = (argv[++i] ?? "").trim() || null;
    } else if (arg?.startsWith("--state-db=")) {
      stateDbPath = arg.slice("--state-db=".length).trim() || null;
    } else if (arg === "--inbox-url" && argv[i + 1] !== undefined) {
      inboxUrl = (argv[++i] ?? "").trim() || null;
    } else if (arg?.startsWith("--inbox-url=")) {
      inboxUrl = arg.slice("--inbox-url=".length).trim() || null;
    } else if (arg === "--watch-herdr") {
      watchHerdr = true;
    } else {
      throw new Error(`Unknown install argument: ${arg}`);
    }
  }

  if (mode === "bridge") {
    if (!socketPath && env.HOST_MCP_BRIDGE_SOCKET?.trim()) {
      socketPath = env.HOST_MCP_BRIDGE_SOCKET.trim();
    }
    if (rawGroups.length === 0 && env.HOST_MCP_BRIDGE_GROUPS?.trim()) {
      rawGroups.push(env.HOST_MCP_BRIDGE_GROUPS);
    }
    if (!inboxUrl && env.HOST_MCP_BRIDGE_INBOX_URL?.trim()) {
      inboxUrl = env.HOST_MCP_BRIDGE_INBOX_URL.trim();
    }
  }

  return {
    mode,
    socketPath,
    groups: rawGroups.length > 0 ? parseHostBridgeGroups(rawGroups) : null,
    allowTools,
    stateDbPath,
    inboxUrl,
    watchHerdr,
  };
}

export function detectInstalledMode(plistContent: string): ServiceMode {
  return plistContent.includes("scripts/host-mcp-bridge.ts") ? "bridge" : "daemon";
}

export interface LaunchctlResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface LaunchctlStatus {
  loaded: boolean;
  running: boolean;
  pid: number | null;
  lastExitCode: string | null;
}

export function parseLaunchctlStatus(res: LaunchctlResult): LaunchctlStatus {
  const loaded = res.code === 0;
  const running = loaded && /state = running/.test(res.stdout);
  const pidMatch = /pid = (\d+)/.exec(res.stdout);
  const lastExit = /last exit code = ([^\n]+)/.exec(res.stdout);
  return {
    loaded,
    running,
    pid: pidMatch ? Number(pidMatch[1]) : null,
    lastExitCode: lastExit ? (lastExit[1]?.trim() ?? null) : null,
  };
}

export interface GracefulRestartOptions {
  serviceTarget: string;
  domain: string;
  plist: string;
  plistExists: boolean;
  runLaunchctl: (args: string[]) => LaunchctlResult;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  drainTimeoutMs?: number;
  startupTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface GracefulRestartResult {
  ok: boolean;
  oldPid: number | null;
  newPid: number | null;
  forced: boolean;
  error?: string;
}

/**
 * Gracefully restarts the launchd service:
 * 1. Sends SIGTERM so the daemon stops accepting new ingress, drains in-flight
 *    turns/replies, and checkpoints SQLite before releasing owner.sqlite.
 * 2. Waits for the old PID to exit (falling back to `kickstart -k` only if the
 *    drain timeout elapses).
 * 3. Kicks the service without `-k` if KeepAlive is waiting on ThrottleInterval,
 *    then waits until a new PID is running.
 */
export async function gracefulRestart(
  options: GracefulRestartOptions,
): Promise<GracefulRestartResult> {
  if (!options.plistExists) {
    return {
      ok: false,
      oldPid: null,
      newPid: null,
      forced: false,
      error: "Service not installed; run `task service:install` first.",
    };
  }

  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = options.now ?? Date.now;
  const drainTimeoutMs = options.drainTimeoutMs ?? LAUNCHD_EXIT_TIMEOUT_SECONDS * 1000;
  const startupTimeoutMs = options.startupTimeoutMs ?? 10_000;
  const pollIntervalMs = options.pollIntervalMs ?? 250;

  let status = parseLaunchctlStatus(options.runLaunchctl(["print", options.serviceTarget]));
  if (!status.loaded) {
    const boot = options.runLaunchctl(["bootstrap", options.domain, options.plist]);
    if (boot.code !== 0) {
      return {
        ok: false,
        oldPid: null,
        newPid: null,
        forced: false,
        error: `Failed to start ${SERVICE_LABEL}: ${boot.stderr.trim()}`,
      };
    }
  }

  const oldPid = status.running ? status.pid : null;
  let forced = false;

  if (oldPid !== null) {
    const term = options.runLaunchctl(["kill", "SIGTERM", options.serviceTarget]);
    if (term.code !== 0) {
      return {
        ok: false,
        oldPid,
        newPid: null,
        forced: false,
        error: `Failed to signal ${SERVICE_LABEL}: ${term.stderr.trim()}`,
      };
    }

    const drainDeadline = now() + drainTimeoutMs;
    while (now() < drainDeadline) {
      await sleep(pollIntervalMs);
      status = parseLaunchctlStatus(options.runLaunchctl(["print", options.serviceTarget]));
      if (!status.running || status.pid !== oldPid) break;
    }

    if (status.running && status.pid === oldPid) {
      const kick = options.runLaunchctl(["kickstart", "-k", options.serviceTarget]);
      if (kick.code !== 0) {
        return {
          ok: false,
          oldPid,
          newPid: null,
          forced: true,
          error: `Forced restart failed: ${kick.stderr.trim()}`,
        };
      }
      forced = true;
      status = parseLaunchctlStatus(options.runLaunchctl(["print", options.serviceTarget]));
    }
  }

  if (!status.running || status.pid === null || status.pid === oldPid) {
    const kick = options.runLaunchctl(["kickstart", options.serviceTarget]);
    if (kick.code !== 0) {
      return {
        ok: false,
        oldPid,
        newPid: null,
        forced,
        error: `Failed to start ${SERVICE_LABEL} after drain: ${kick.stderr.trim()}`,
      };
    }
  }

  const startDeadline = now() + startupTimeoutMs;
  for (;;) {
    status = parseLaunchctlStatus(options.runLaunchctl(["print", options.serviceTarget]));
    if (status.running && status.pid !== null && status.pid !== oldPid) {
      return { ok: true, oldPid, newPid: status.pid, forced };
    }
    if (now() >= startDeadline) {
      return {
        ok: false,
        oldPid,
        newPid: status.pid,
        forced,
        error: `Timed out waiting for ${SERVICE_LABEL} to start after restart.`,
      };
    }
    await sleep(pollIntervalMs);
  }
}

export function plistPath(home = homedir()): string {
  return join(home, "Library", "LaunchAgents", `${SERVICE_LABEL}.plist`);
}

function escapeXml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function buildBridgeTargetArgs(repoRoot: string, bridge: BridgeLaunchOptions): string[] {
  if (!bridge.socketPath.trim()) {
    throw new Error("Bridge mode requires bridge.socketPath");
  }
  const groups = parseHostBridgeGroups(bridge.groups);
  if (groups.length === 0) {
    throw new Error("Bridge mode requires at least one allowlisted tool group");
  }
  const bunTargetArgs = [
    "scripts/host-mcp-bridge.ts",
    "--listen-socket",
    bridge.socketPath,
    "--groups",
    groups.join(","),
    "--root",
    repoRoot,
  ];
  if (bridge.stateDbPath?.trim()) {
    bunTargetArgs.push("--state-db", bridge.stateDbPath.trim());
  }
  if (bridge.allowTools && bridge.allowTools.length > 0) {
    bunTargetArgs.push("--allow-tools", bridge.allowTools.join(","));
  }
  if (bridge.inboxUrl?.trim()) {
    bunTargetArgs.push("--inbox-url", bridge.inboxUrl.trim());
  }
  if (bridge.watchHerdr) {
    bunTargetArgs.push("--watch-herdr");
  }
  return bunTargetArgs;
}

export function renderLaunchAgentPlist(options: {
  repoRoot: string;
  logDir: string;
  miseBin: string;
  pathEnv: string;
  label?: string;
  appExecutable?: string;
  bundleId?: string;
  mode?: ServiceMode;
  bridge?: BridgeLaunchOptions;
}): string {
  const label = options.label ?? SERVICE_LABEL;
  const bundleId = options.bundleId ?? label;
  const mode: ServiceMode = options.mode ?? "daemon";
  const stdoutLog = join(options.logDir, "agent.log");
  const stderrLog = join(options.logDir, "agent.err.log");
  const envSchema = join(options.repoRoot, ".env.schema");
  const envLocal = join(options.repoRoot, ".env.local");

  let bunTargetArgs: string[];
  if (mode === "bridge") {
    if (!options.bridge) {
      throw new Error("Bridge mode requires bridge options");
    }
    bunTargetArgs = buildBridgeTargetArgs(options.repoRoot, options.bridge);
  } else {
    bunTargetArgs = ["src/main.ts"];
  }

  const programArgs = [
    ...(options.appExecutable ? [options.appExecutable] : []),
    options.miseBin,
    "exec",
    "varlock",
    "--",
    "varlock",
    "run",
    "-p",
    envSchema,
    "-p",
    envLocal,
    "--",
    options.miseBin,
    "exec",
    "--",
    "bun",
    ...bunTargetArgs,
  ];
  const argLines = programArgs.map((arg) => `    <string>${escapeXml(arg)}</string>`).join("\n");
  const associatedBundleBlock = options.appExecutable
    ? `  <key>AssociatedBundleIdentifiers</key>\n  <string>${escapeXml(bundleId)}</string>\n`
    : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
${associatedBundleBlock}  <key>ProgramArguments</key>
  <array>
${argLines}
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(options.repoRoot)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(options.pathEnv)}</string>
    <key>HOME</key>
    <string>${escapeXml(homedir())}</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ExitTimeOut</key>
  <integer>${LAUNCHD_EXIT_TIMEOUT_SECONDS}</integer>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>Umask</key>
  <integer>63</integer>
  <key>StandardOutPath</key>
  <string>${escapeXml(stdoutLog)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(stderrLog)}</string>
</dict>
</plist>
`;
}

export function systemdUnitPath(home = homedir(), xdgConfigHome?: string): string {
  const configRoot = xdgConfigHome?.trim() ? resolve(xdgConfigHome.trim()) : join(home, ".config");
  return join(configRoot, "systemd", "user", SYSTEMD_BRIDGE_UNIT);
}

function assertSafeSystemdString(value: string, fieldName: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Invalid ${fieldName}: control characters are not allowed in systemd units`);
  }
}

function escapeSystemdSpecifier(value: string, fieldName: string): string {
  assertSafeSystemdString(value, fieldName);
  return value.replaceAll("%", "%%");
}

function escapeSystemdValue(value: string, fieldName: string): string {
  assertSafeSystemdString(value, fieldName);
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
}

function escapeSystemdExecArg(arg: string): string {
  const escaped = escapeSystemdValue(arg, "ExecStart argument");
  if (/[\s"'\\]/.test(arg) || arg.length === 0) {
    return `"${escaped}"`;
  }
  return escaped;
}

export function renderSystemdBridgeUnit(options: {
  repoRoot: string;
  miseBin: string;
  pathEnv: string;
  homeDir?: string;
  bridge: BridgeLaunchOptions;
  description?: string;
}): string {
  const description = options.description ?? "Agent Host MCP Bridge";
  assertSafeSystemdString(description, "Description");
  const homeDir = options.homeDir ?? homedir();
  const envSchema = join(options.repoRoot, ".env.schema");
  const envLocal = join(options.repoRoot, ".env.local");
  const bunTargetArgs = buildBridgeTargetArgs(options.repoRoot, options.bridge);

  const execArgv = [
    options.miseBin,
    "exec",
    "varlock",
    "--",
    "varlock",
    "run",
    "-p",
    envSchema,
    "-p",
    envLocal,
    "--",
    options.miseBin,
    "exec",
    "--",
    "bun",
    ...bunTargetArgs,
  ];
  const execStart = execArgv.map(escapeSystemdExecArg).join(" ");

  return `[Unit]
Description=${description}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=${escapeSystemdSpecifier(options.repoRoot, "WorkingDirectory")}
Environment="PATH=${escapeSystemdValue(options.pathEnv, "PATH")}"
Environment="HOME=${escapeSystemdValue(homeDir, "HOME")}"
UMask=0077
ExecStart=${execStart}
Restart=on-failure
RestartSec=5
TimeoutStopSec=${LAUNCHD_EXIT_TIMEOUT_SECONDS}
KillSignal=SIGTERM
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=default.target
`;
}

export interface SystemctlStatus {
  loaded: boolean;
  active: boolean;
  running: boolean;
  pid: number | null;
  result: string | null;
}

export function parseSystemctlShowStatus(res: LaunchctlResult): SystemctlStatus {
  if (res.code !== 0) {
    return { loaded: false, active: false, running: false, pid: null, result: null };
  }
  const fields = new Map<string, string>();
  for (const line of res.stdout.split("\n")) {
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    fields.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  const loadState = fields.get("LoadState") ?? "";
  const activeState = fields.get("ActiveState") ?? "";
  const subState = fields.get("SubState") ?? "";
  const pidRaw = Number(fields.get("MainPID") ?? "0");
  const result = fields.get("Result") || null;
  const loaded = loadState === "loaded";
  const active = activeState === "active";
  const running = active && subState === "running";
  return {
    loaded,
    active,
    running,
    pid: Number.isInteger(pidRaw) && pidRaw > 0 ? pidRaw : null,
    result,
  };
}

function runSystemctlUser(args: string[]): LaunchctlResult {
  const proc = Bun.spawnSync(["systemctl", "--user", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function runLaunchctl(args: string[]): { code: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync(["/bin/launchctl", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function uidTarget(): string {
  const uid = process.getuid?.();
  if (uid === undefined) throw new Error("launchd service requires POSIX uid");
  return `gui/${uid}`;
}

function findMiseBin(): string {
  const found = Bun.which("mise");
  if (found) return found;
  const fallback = join(homedir(), ".local", "bin", "mise");
  if (existsSync(fallback)) return fallback;
  throw new Error("mise binary not found on PATH");
}

async function mainLinux(command: string, repoRoot: string, stateDir: string): Promise<void> {
  const unitFile = systemdUnitPath(homedir(), process.env.XDG_CONFIG_HOME);

  switch (command) {
    case "install": {
      let installArgs: ServiceInstallArgs;
      try {
        installArgs = parseServiceInstallArgs(process.argv.slice(3), process.env);
      } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(2);
      }
      if (installArgs.mode !== "bridge") {
        process.stderr.write(
          "Linux systemd user service supports --mode bridge only (run the agent daemon in a container or pass `task service:bridge:install -- --groups herdr,repos`).\n",
        );
        process.exit(2);
      }
      mkdirSync(dirname(unitFile), { recursive: true, mode: 0o700 });
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      chmodSync(stateDir, 0o700);
      const miseBin = findMiseBin();
      const pathParts = [
        ...new Set([
          dirname(miseBin),
          join(homedir(), ".local", "share", "mise", "shims"),
          join(homedir(), ".local", "bin"),
          "/usr/local/bin",
          "/usr/bin",
          "/bin",
        ]),
      ];
      const canonicalStateDir = realpathSync(stateDir);
      const bridgeConfig: BridgeLaunchOptions = {
        socketPath: installArgs.socketPath ?? join(canonicalStateDir, "host-mcp-bridge.sock"),
        groups: installArgs.groups ?? DEFAULT_LINUX_BRIDGE_GROUPS,
        allowTools: installArgs.allowTools ?? undefined,
        stateDbPath: installArgs.stateDbPath ?? join(canonicalStateDir, "host-mcp-bridge.sqlite"),
        inboxUrl: installArgs.inboxUrl ?? undefined,
        watchHerdr: installArgs.watchHerdr,
      };
      const content = renderSystemdBridgeUnit({
        repoRoot,
        miseBin,
        pathEnv: pathParts.join(":"),
        homeDir: homedir(),
        bridge: bridgeConfig,
      });
      writeFileSync(unitFile, content, { mode: 0o600 });
      const reload = runSystemctlUser(["daemon-reload"]);
      if (reload.code !== 0) {
        process.stderr.write(`systemctl --user daemon-reload failed: ${reload.stderr.trim()}\n`);
        process.exit(1);
      }
      const enable = runSystemctlUser(["enable", SYSTEMD_BRIDGE_UNIT]);
      if (enable.code !== 0) {
        process.stderr.write(
          `systemctl --user enable ${SYSTEMD_BRIDGE_UNIT} failed: ${enable.stderr.trim()}\n`,
        );
        process.exit(1);
      }
      const restart = runSystemctlUser(["restart", SYSTEMD_BRIDGE_UNIT]);
      if (restart.code !== 0) {
        process.stderr.write(
          `systemctl --user restart ${SYSTEMD_BRIDGE_UNIT} failed: ${restart.stderr.trim()}\n`,
        );
        process.exit(1);
      }
      process.stdout.write(
        `Installed and started ${SYSTEMD_BRIDGE_UNIT} (${unitFile})\nBridge socket: ${bridgeConfig.socketPath}\nNote: run \`loginctl enable-linger "$USER"\` once so the user unit starts at boot and persists without an active login session.\n`,
      );
      break;
    }
    case "start": {
      if (!existsSync(unitFile)) {
        process.stderr.write(
          "Bridge unit not installed; run `task service:bridge:install -- --groups herdr,repos` first.\n",
        );
        process.exit(1);
      }
      const res = runSystemctlUser(["start", SYSTEMD_BRIDGE_UNIT]);
      if (res.code !== 0) {
        process.stderr.write(`Failed to start ${SYSTEMD_BRIDGE_UNIT}: ${res.stderr.trim()}\n`);
        process.exit(1);
      }
      process.stdout.write(`Started ${SYSTEMD_BRIDGE_UNIT}\n`);
      break;
    }
    case "stop": {
      const res = runSystemctlUser(["stop", SYSTEMD_BRIDGE_UNIT]);
      if (res.code !== 0) {
        process.stderr.write(`Failed to stop ${SYSTEMD_BRIDGE_UNIT}: ${res.stderr.trim()}\n`);
        process.exit(1);
      }
      process.stdout.write(`Stopped ${SYSTEMD_BRIDGE_UNIT}\n`);
      break;
    }
    case "restart": {
      if (!existsSync(unitFile)) {
        process.stderr.write(
          "Bridge unit not installed; run `task service:bridge:install -- --groups herdr,repos` first.\n",
        );
        process.exit(1);
      }
      const res = runSystemctlUser(["restart", SYSTEMD_BRIDGE_UNIT]);
      if (res.code !== 0) {
        process.stderr.write(`Failed to restart ${SYSTEMD_BRIDGE_UNIT}: ${res.stderr.trim()}\n`);
        process.exit(1);
      }
      process.stdout.write(`Restarted ${SYSTEMD_BRIDGE_UNIT}\n`);
      break;
    }
    case "status": {
      const installed = existsSync(unitFile);
      const parsed = parseSystemctlShowStatus(
        runSystemctlUser([
          "show",
          SYSTEMD_BRIDGE_UNIT,
          "-p",
          "LoadState",
          "-p",
          "ActiveState",
          "-p",
          "SubState",
          "-p",
          "MainPID",
          "-p",
          "Result",
        ]),
      );
      process.stdout.write(
        `${JSON.stringify(
          {
            unit: SYSTEMD_BRIDGE_UNIT,
            installed,
            mode: installed ? "bridge" : null,
            loaded: parsed.loaded,
            active: parsed.active,
            running: parsed.running,
            pid: parsed.pid,
            result: parsed.result,
            unitPath: unitFile,
          },
          null,
          2,
        )}\n`,
      );
      break;
    }
    case "logs": {
      const proc = Bun.spawnSync(
        ["journalctl", "--user", "-u", SYSTEMD_BRIDGE_UNIT, "-n", "40", "--no-pager"],
        { stdout: "pipe", stderr: "pipe" },
      );
      const out = new TextDecoder().decode(proc.stdout);
      const err = new TextDecoder().decode(proc.stderr);
      if (out) process.stdout.write(out);
      if (proc.exitCode !== 0 && err) {
        process.stderr.write(err);
        process.exit(proc.exitCode);
      }
      break;
    }
    case "uninstall": {
      runSystemctlUser(["disable", "--now", SYSTEMD_BRIDGE_UNIT]);
      if (existsSync(unitFile)) unlinkSync(unitFile);
      runSystemctlUser(["daemon-reload"]);
      process.stdout.write(`Uninstalled ${SYSTEMD_BRIDGE_UNIT}\n`);
      break;
    }
    default:
      process.stderr.write(
        "Usage: bun scripts/service.ts <install --mode bridge|start|stop|restart|status|logs|uninstall>\n",
      );
      process.exit(2);
  }
}

async function main() {
  const command = process.argv[2] ?? "status";
  const repoRoot = resolve(process.cwd());
  const stateDir = resolve(repoRoot, process.env.AGENT_STATE_DIR || ".state");

  if (process.platform === "linux") {
    await mainLinux(command, repoRoot, stateDir);
    return;
  }
  if (process.platform !== "darwin") {
    process.stderr.write("Service manager supports macOS (launchd) and Linux (systemd --user).\n");
    process.exit(1);
  }
  const logDir = resolve(repoRoot, ".local", "logs");
  const plist = plistPath();
  const domain = uidTarget();
  const serviceTarget = `${domain}/${SERVICE_LABEL}`;

  switch (command) {
    case "install": {
      let installArgs: ServiceInstallArgs;
      try {
        installArgs = parseServiceInstallArgs(process.argv.slice(3), process.env);
      } catch (error) {
        process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
        process.exit(2);
      }
      mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      mkdirSync(logDir, { recursive: true, mode: 0o700 });
      for (const logFile of [join(logDir, "agent.log"), join(logDir, "agent.err.log")]) {
        if (!existsSync(logFile)) writeFileSync(logFile, "", { mode: 0o600 });
        chmodSync(logFile, 0o600);
      }
      const config = loadConfig(repoRoot);
      const macosConfig = getExtensionConfig(config.extensions, macosExtension);
      const bundle = ensureMacosAppBundle({
        appName: macosConfig.app_name,
        bundleId: SERVICE_LABEL,
      });
      const miseBin = findMiseBin();
      const pathParts = [
        ...new Set([
          dirname(miseBin),
          join(homedir(), ".local", "share", "mise", "shims"),
          join(homedir(), ".local", "bin"),
          "/opt/homebrew/bin",
          "/usr/local/bin",
          "/usr/bin",
          "/bin",
          "/usr/sbin",
          "/sbin",
        ]),
      ];
      const canonicalStateDir = realpathSync(stateDir);
      const bridgeConfig: BridgeLaunchOptions | undefined =
        installArgs.mode === "bridge"
          ? {
              socketPath: installArgs.socketPath ?? join(canonicalStateDir, "host-mcp-bridge.sock"),
              groups: installArgs.groups ?? DEFAULT_BRIDGE_GROUPS,
              allowTools: installArgs.allowTools ?? undefined,
              stateDbPath:
                installArgs.stateDbPath ?? join(canonicalStateDir, "host-mcp-bridge.sqlite"),
              inboxUrl: installArgs.inboxUrl ?? undefined,
              watchHerdr: installArgs.watchHerdr,
            }
          : undefined;
      const content = renderLaunchAgentPlist({
        repoRoot,
        logDir,
        miseBin,
        pathEnv: pathParts.join(":"),
        appExecutable: bundle.executablePath,
        bundleId: SERVICE_LABEL,
        mode: installArgs.mode,
        bridge: bridgeConfig,
      });
      writeFileSync(plist, content, { mode: 0o600 });
      // Reload if already bootstrapped so edits take effect immediately.
      runLaunchctl(["bootout", serviceTarget]);
      const unloadDeadline = Date.now() + LAUNCHD_EXIT_TIMEOUT_SECONDS * 1000;
      while (Date.now() < unloadDeadline) {
        if (runLaunchctl(["print", serviceTarget]).code !== 0) break;
        await new Promise((r) => setTimeout(r, 250));
      }
      const res = runLaunchctl(["bootstrap", domain, plist]);
      if (res.code !== 0) {
        process.stderr.write(`launchctl bootstrap failed: ${res.stderr.trim()}\n`);
        process.exit(1);
      }
      const bundleState = bundle.rebuilt ? "built" : "reused";
      const socketNote = bridgeConfig ? `\nBridge socket: ${bridgeConfig.socketPath}` : "";
      process.stdout.write(
        `Installed and started ${SERVICE_LABEL} in ${installArgs.mode} mode (${plist})\nApp bundle (${bundleState}): ${bundle.appPath}${socketNote}\n`,
      );
      break;
    }
    case "start": {
      if (!existsSync(plist)) {
        process.stderr.write("Service not installed; run `task service:install` first.\n");
        process.exit(1);
      }
      const boot = runLaunchctl(["bootstrap", domain, plist]);
      if (boot.code !== 0) {
        const kick = runLaunchctl(["kickstart", "-k", serviceTarget]);
        if (kick.code !== 0) {
          process.stderr.write(`Failed to start ${SERVICE_LABEL}: ${kick.stderr.trim()}\n`);
          process.exit(1);
        }
      }
      process.stdout.write(`Started ${SERVICE_LABEL}\n`);
      break;
    }
    case "stop": {
      runLaunchctl(["bootout", serviceTarget]);
      process.stdout.write(`Stopped ${SERVICE_LABEL}\n`);
      break;
    }
    case "restart": {
      const result = await gracefulRestart({
        serviceTarget,
        domain,
        plist,
        plistExists: existsSync(plist),
        runLaunchctl,
      });
      if (!result.ok) {
        process.stderr.write(`${result.error ?? `Restart failed for ${SERVICE_LABEL}`}\n`);
        process.exit(1);
      }
      const transition =
        result.oldPid !== null
          ? ` (pid ${result.oldPid} -> ${result.newPid})`
          : ` (pid ${result.newPid})`;
      const mode = result.forced ? "Restarted (after drain timeout)" : "Gracefully restarted";
      process.stdout.write(`${mode} ${SERVICE_LABEL}${transition}\n`);
      break;
    }
    case "status": {
      const installed = existsSync(plist);
      const mode = installed ? detectInstalledMode(readFileSync(plist, "utf8")) : null;
      const parsed = parseLaunchctlStatus(runLaunchctl(["print", serviceTarget]));
      const config = loadConfig(repoRoot);
      const macosConfig = getExtensionConfig(config.extensions, macosExtension);
      const bundle = appBundlePaths({ appName: macosConfig.app_name });
      process.stdout.write(
        `${JSON.stringify(
          {
            label: SERVICE_LABEL,
            installed,
            mode,
            loaded: parsed.loaded,
            running: parsed.running,
            pid: parsed.pid,
            lastExitCode: parsed.lastExitCode,
            plist,
            appBundle: existsSync(bundle.appPath) ? bundle.appPath : null,
            logs: {
              stdout: join(logDir, "agent.log"),
              stderr: join(logDir, "agent.err.log"),
            },
          },
          null,
          2,
        )}\n`,
      );
      break;
    }
    case "logs": {
      const errPath = join(logDir, "agent.err.log");
      const outPath = join(logDir, "agent.log");
      if (existsSync(errPath)) {
        const lines = readFileSync(errPath, "utf8").trimEnd().split("\n").slice(-40);
        process.stdout.write(`=== stderr (${errPath}) ===\n${lines.join("\n")}\n`);
      }
      if (existsSync(outPath)) {
        const lines = readFileSync(outPath, "utf8").trimEnd().split("\n").slice(-40);
        process.stdout.write(`=== stdout (${outPath}) ===\n${lines.join("\n")}\n`);
      }
      break;
    }
    case "uninstall": {
      runLaunchctl(["bootout", serviceTarget]);
      if (existsSync(plist)) unlinkSync(plist);
      process.stdout.write(`Uninstalled ${SERVICE_LABEL}\n`);
      break;
    }
    default:
      process.stderr.write(
        "Usage: bun scripts/service.ts <install|start|stop|restart|status|logs|uninstall>\n",
      );
      process.exit(2);
  }
}

if (import.meta.main) {
  await main();
}
