#!/usr/bin/env bun
/**
 * Manage a reboot-safe macOS launchd LaunchAgent for `agent`.
 * Usage: bun scripts/service.ts <install|start|stop|restart|status|logs|uninstall>
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export const SERVICE_LABEL = "com.local.agent";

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
}): string {
  const label = options.label ?? SERVICE_LABEL;
  const stdoutLog = join(options.logDir, "agent.log");
  const stderrLog = join(options.logDir, "agent.err.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${escapeXml(label)}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${escapeXml(options.miseBin)}</string>
    <string>exec</string>
    <string>--</string>
    <string>task</string>
    <string>start</string>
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

function main() {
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
      });
      writeFileSync(plist, content, { mode: 0o600 });
      // Reload if already bootstrapped so edits take effect immediately.
      runLaunchctl(["bootout", serviceTarget]);
      const res = runLaunchctl(["bootstrap", domain, plist]);
      if (res.code !== 0) {
        process.stderr.write(`launchctl bootstrap failed: ${res.stderr.trim()}\n`);
        process.exit(1);
      }
      process.stdout.write(`Installed and started ${SERVICE_LABEL} (${plist})\n`);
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
      const kick = runLaunchctl(["kickstart", "-k", serviceTarget]);
      if (kick.code !== 0) {
        process.stderr.write(`Restart failed (is it installed?): ${kick.stderr.trim()}\n`);
        process.exit(1);
      }
      process.stdout.write(`Restarted ${SERVICE_LABEL}\n`);
      break;
    }
    case "status": {
      const installed = existsSync(plist);
      const print = runLaunchctl(["print", serviceTarget]);
      const running = print.code === 0 && /state = running/.test(print.stdout);
      const pidMatch = /pid = (\d+)/.exec(print.stdout);
      const lastExit = /last exit code = ([^\n]+)/.exec(print.stdout);
      process.stdout.write(
        `${JSON.stringify(
          {
            label: SERVICE_LABEL,
            installed,
            loaded: print.code === 0,
            running,
            pid: pidMatch ? Number(pidMatch[1]) : null,
            lastExitCode: lastExit ? lastExit[1]?.trim() : null,
            plist,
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
  main();
}
