#!/usr/bin/env bun
/**
 * Noon watchdog for the `com.local.agent` launchd LaunchAgent.
 * Exit 78 (Noon noop) when healthy or not installed; exit 1 + alert via `tell notify` when down.
 */
import { existsSync } from "node:fs";
import { plistPath, SERVICE_LABEL } from "./service.ts";

function notifyDown(reason: string): void {
  const tell = Bun.which("tell");
  if (!tell) return;
  Bun.spawnSync([tell, "notify", "--level", "high", "--title", "Agent service down", "-"], {
    stdin: new TextEncoder().encode(reason),
  });
}

function main() {
  if (process.platform !== "darwin") process.exit(78);
  if (!existsSync(plistPath())) {
    // LaunchAgent not installed on this machine; treat as Noon noop.
    process.exit(78);
  }
  const uid = process.getuid?.();
  if (uid === undefined) process.exit(78);

  const check = Bun.spawnSync(["/bin/launchctl", "print", `gui/${uid}/${SERVICE_LABEL}`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new TextDecoder().decode(check.stdout);
  if (check.exitCode === 0 && /state = running/.test(stdout)) {
    process.exit(78);
  }

  const reason = `LaunchAgent ${SERVICE_LABEL} is not running. Inspect .local/logs/agent.err.log or run \`task service:status\`.`;
  notifyDown(reason);
  process.stderr.write(`${reason}\n`);
  process.exit(1);
}

main();
