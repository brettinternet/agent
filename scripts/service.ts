#!/usr/bin/env bun
/**
 * Manage a reboot-safe macOS launchd LaunchAgent for `agent`.
 * Usage: bun scripts/service.ts <install|start|stop|restart|status|logs|uninstall>
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { loadConfig } from "../src/config.ts";
import { appBundlePaths, ensureMacosAppBundle } from "../src/macos/app-bundle.ts";

export const SERVICE_LABEL = "com.local.agent";
export const LAUNCHD_EXIT_TIMEOUT_SECONDS = 35;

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

export function renderLaunchAgentPlist(options: {
  repoRoot: string;
  logDir: string;
  miseBin: string;
  pathEnv: string;
  label?: string;
  appExecutable?: string;
  bundleId?: string;
}): string {
  const label = options.label ?? SERVICE_LABEL;
  const bundleId = options.bundleId ?? label;
  const stdoutLog = join(options.logDir, "agent.log");
  const stderrLog = join(options.logDir, "agent.err.log");
  const envSchema = join(options.repoRoot, ".env.schema");
  const envLocal = join(options.repoRoot, ".env.local");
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
    "src/main.ts",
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

async function main() {
  if (process.platform !== "darwin") {
    process.stderr.write("launchd service manager is macOS-only.\n");
    process.exit(1);
  }
  const command = process.argv[2] ?? "status";
  const repoRoot = resolve(process.cwd());
  const stateDir = resolve(repoRoot, process.env.AGENT_STATE_DIR || ".state");
  const logDir = resolve(repoRoot, ".local", "logs");
  const plist = plistPath();
  const domain = uidTarget();
  const serviceTarget = `${domain}/${SERVICE_LABEL}`;

  switch (command) {
    case "install": {
      mkdirSync(join(homedir(), "Library", "LaunchAgents"), { recursive: true });
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      mkdirSync(logDir, { recursive: true, mode: 0o700 });
      for (const logFile of [join(logDir, "agent.log"), join(logDir, "agent.err.log")]) {
        if (!existsSync(logFile)) writeFileSync(logFile, "", { mode: 0o600 });
        chmodSync(logFile, 0o600);
      }
      const config = loadConfig(repoRoot);
      const bundle = ensureMacosAppBundle({
        appName: config.macos.app_name,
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
      const content = renderLaunchAgentPlist({
        repoRoot,
        logDir,
        miseBin,
        pathEnv: pathParts.join(":"),
        appExecutable: bundle.executablePath,
        bundleId: SERVICE_LABEL,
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
      process.stdout.write(
        `Installed and started ${SERVICE_LABEL} (${plist})\nApp bundle (${bundleState}): ${bundle.appPath}\n`,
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
      const parsed = parseLaunchctlStatus(runLaunchctl(["print", serviceTarget]));
      const config = loadConfig(repoRoot);
      const bundle = appBundlePaths({ appName: config.macos.app_name });
      process.stdout.write(
        `${JSON.stringify(
          {
            label: SERVICE_LABEL,
            installed,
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
