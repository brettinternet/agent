import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  formatDeviceDisplayName,
  SqliteDeviceStore,
  type StoredDeviceDetails,
  sanitizeDeviceLabel,
  summarizeUserAgent,
} from "../src/channels/unharness.ts";

export type DevicesCommand = "list" | "revoke" | "rename";

export interface DevicesCliArgs {
  command: DevicesCommand;
  all: boolean;
  json: boolean;
  clear: boolean;
  id?: string;
  name?: string;
  stateDir: string;
  help: boolean;
}

export function parseDevicesCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): DevicesCliArgs {
  let command: DevicesCommand = "list";
  let all = false;
  let json = false;
  let clear = false;
  let stateDir = env.AGENT_STATE_DIR || ".state";
  let help = false;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--all" || arg === "-a") {
      all = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--clear") {
      clear = true;
    } else if (arg === "--state-dir" && argv[i + 1]) {
      stateDir = argv[++i] ?? stateDir;
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown argument: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  let idx = 0;
  const first = positional[0];
  if (first === "list" || first === "ls") {
    command = "list";
    idx = 1;
  } else if (first === "revoke") {
    command = "revoke";
    idx = 1;
  } else if (first === "rename") {
    command = "rename";
    idx = 1;
  } else if (first !== undefined) {
    throw new Error(`Unknown subcommand: ${first}`);
  }

  const rest = positional.slice(idx);
  let id: string | undefined;
  let name: string | undefined;

  if (command === "list") {
    if (rest.length > 0 && !help) {
      throw new Error(`Unexpected argument: ${rest[0]}`);
    }
  } else if (command === "revoke") {
    id = rest[0];
    if (!help && (!id || rest.length > 1)) {
      throw new Error("Usage: agent devices revoke <device-id-or-prefix>");
    }
  } else if (command === "rename") {
    id = rest[0];
    if (!help) {
      if (!id) {
        throw new Error("Usage: agent devices rename <device-id-or-prefix> <name>");
      }
      if (clear) {
        if (rest.length > 1) {
          throw new Error("Cannot combine --clear with a new device name");
        }
      } else {
        const rawName = rest.slice(1).join(" ");
        if (!rawName) {
          throw new Error("Usage: agent devices rename <device-id-or-prefix> <name>");
        }
        name = sanitizeDeviceLabel(rawName);
      }
    }
  }

  return { command, all, json, clear, id, name, stateDir, help };
}

function formatUsage(): string {
  return [
    "Usage: agent devices [subcommand] [options]",
    "",
    "Inspect, rename, or revoke paired Unharness devices stored in app.sqlite.",
    "",
    "Subcommands:",
    "  list [--all] [--json]               List active paired devices (default)",
    "  rename <id> <name> | --clear        Set or clear an operator label on a device",
    "  revoke <id>                         Revoke a paired device (exact ID or unique prefix)",
    "",
    "Options:",
    "  --all, -a            Include revoked devices when listing",
    "  --json               Print structured JSON output",
    "  --state-dir <path>   State directory containing app.sqlite (default: .state)",
    "  -h, --help           Show this help message",
    "",
  ].join("\n");
}

function formatNetworkSummary(device: StoredDeviceDetails): string {
  const currentIp = device.last_seen_ip ?? device.paired_ip;
  const currentCountry = device.last_seen_country ?? device.paired_country;
  if (!currentIp && !currentCountry) return "unknown";
  const current = [currentIp ?? "unknown", currentCountry ? `[${currentCountry}]` : ""]
    .filter(Boolean)
    .join(" ");
  if (device.paired_ip && device.last_seen_ip && device.paired_ip !== device.last_seen_ip) {
    const pairedTag = device.paired_country
      ? `${device.paired_ip} [${device.paired_country}]`
      : device.paired_ip;
    return `${current} (paired from ${pairedTag})`;
  }
  return current;
}

export function formatDevicesTable(devices: readonly StoredDeviceDetails[]): string {
  if (devices.length === 0) {
    return "No paired devices found.\n";
  }

  const lines: string[] = [];
  for (const device of devices) {
    const status = device.revoked_at ? `revoked (${device.revoked_at})` : "active";
    const shortId = device.device_id.slice(0, 12);
    const display = formatDeviceDisplayName(device);
    const ua = summarizeUserAgent(device.last_seen_ua ?? device.paired_ua);
    const net = formatNetworkSummary(device);
    const seen = device.last_seen_at ?? "never";
    lines.push(
      `${shortId}  ${display}  [${status}]`,
      `              scopes=${device.scopes.join(",")}  cred=${device.credential}  client=${ua}`,
      `              net=${net}  paired=${device.created_at}  last_seen=${seen}`,
    );
    if (device.paired_origin) {
      lines.push(`              origin=${device.paired_origin}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function runDevicesCli(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): { stdout: string; stderr: string; exitCode: number } {
  const args = parseDevicesCliArgs(argv, env);
  if (args.help) {
    return { stdout: formatUsage(), stderr: "", exitCode: 0 };
  }

  const dbPath = join(resolve(args.stateDir), "app.sqlite");
  if (!existsSync(dbPath)) {
    if (args.command === "list") {
      return {
        stdout: args.json ? "[]\n" : "No paired devices found.\n",
        stderr: "",
        exitCode: 0,
      };
    }
    throw new Error(`State database not found: ${dbPath}`);
  }

  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    const store = new SqliteDeviceStore(db);

    if (args.command === "list") {
      const devices = store.listDetailed(args.all);
      if (args.json) {
        const enriched = devices.map((device) => ({
          ...device,
          display_name: formatDeviceDisplayName(device),
          ua_summary: summarizeUserAgent(device.last_seen_ua ?? device.paired_ua),
        }));
        return { stdout: `${JSON.stringify(enriched, null, 2)}\n`, stderr: "", exitCode: 0 };
      }
      return { stdout: formatDevicesTable(devices), stderr: "", exitCode: 0 };
    }

    const resolved = store.resolveDevice(args.id ?? "", true);
    if (!resolved.ok) {
      if (resolved.reason === "ambiguous") {
        const ids = resolved.matches
          .map((d) => `${d.device_id.slice(0, 12)} (${formatDeviceDisplayName(d)})`)
          .join(", ");
        throw new Error(`Ambiguous device prefix "${args.id}": matches ${ids}`);
      }
      throw new Error(`Device not found: ${args.id}`);
    }
    const target = resolved.device;

    if (args.command === "revoke") {
      if (target.revoked_at) {
        return {
          stdout: `Device ${target.device_id} (${formatDeviceDisplayName(target)}) was already revoked at ${target.revoked_at}.\n`,
          stderr: "",
          exitCode: 0,
        };
      }
      const revokedAt = new Date().toISOString();
      store.revoke(target.device_id, revokedAt);
      return {
        stdout: `Revoked ${target.device_id} (${formatDeviceDisplayName(target)}) at ${revokedAt}.\n`,
        stderr: "",
        exitCode: 0,
      };
    }

    const nextLabel = args.clear ? null : (args.name ?? null);
    store.setLabel(target.device_id, nextLabel);
    const updated = store.getDetailed(target.device_id) ?? target;
    return {
      stdout: nextLabel
        ? `Renamed ${updated.device_id} to ${formatDeviceDisplayName(updated)}.\n`
        : `Cleared label on ${updated.device_id} (now ${formatDeviceDisplayName(updated)}).\n`,
      stderr: "",
      exitCode: 0,
    };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    const res = runDevicesCli(process.argv.slice(2), process.env);
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    process.exitCode = res.exitCode;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Devices command failed: ${message}\n`);
    process.exitCode = 1;
  }
}
