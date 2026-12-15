import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Scope } from "@unharness/protocol";
import {
  ALL_SCOPES,
  DEFAULT_PAIRING_CODE_TTL_MS,
  DeviceRegistry,
  formatPairingUrl,
} from "@unharness/protocol/server";
import { SqlitePairingCodeStore } from "../src/channels/unharness.ts";
import { loadConfig } from "../src/config.ts";

interface PairCliArgs {
  url?: string;
  scopes: Scope[];
  ttlSeconds: number;
  stateDir: string;
  help: boolean;
}

function parseCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined>,
): PairCliArgs {
  let url: string | undefined;
  let scopes: Scope[] = [...ALL_SCOPES];
  let ttlSeconds = Math.round(DEFAULT_PAIRING_CODE_TTL_MS / 1000);
  let stateDir = env.AGENT_STATE_DIR || ".state";
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if (arg === "--url" && argv[i + 1]) {
      url = argv[++i];
    } else if (arg === "--scopes" && argv[i + 1]) {
      const raw = argv[++i] ?? "";
      scopes = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean) as Scope[];
    } else if (arg === "--send-only") {
      scopes = ["send"];
    } else if (arg === "--read-only") {
      scopes = ["read"];
    } else if (arg === "--ttl" && argv[i + 1]) {
      const parsed = Number(argv[++i]);
      if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 600) {
        throw new Error("--ttl must be between 1 and 600 seconds");
      }
      ttlSeconds = Math.round(parsed);
    } else if (arg === "--state-dir" && argv[i + 1]) {
      stateDir = argv[++i] ?? stateDir;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { url, scopes, ttlSeconds, stateDir, help };
}

function printUsage(): void {
  process.stdout.write(
    [
      "Usage: bun scripts/pair.ts [options]",
      "",
      "Mints a single-use expiring 256-bit USP pairing link (#pair=<code>).",
      "",
      "Options:",
      "  --url <origin>       Base URL for the pairing link (e.g. https://agent.example.ts.net)",
      "  --scopes <list>      Comma-separated scopes: read,send,approve (default: read,send,approve)",
      "  --send-only          Shorthand for --scopes send (e.g. iOS Shortcuts)",
      "  --read-only          Shorthand for --scopes read",
      "  --ttl <seconds>      Code lifetime in seconds (default: 90, max: 600)",
      "  --state-dir <path>   State directory containing app.sqlite (default: .state)",
      "  -h, --help           Show this help message",
      "",
    ].join("\n"),
  );
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2), process.env);
  if (args.help) {
    printUsage();
    return;
  }

  const config = loadConfig(process.cwd(), process.env);
  const baseUrl =
    args.url?.trim() ||
    config.channels.unharness.public_origin.trim() ||
    `http://${config.channels.unharness.bind}:${config.channels.unharness.port}`;

  const dir = resolve(args.stateDir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dbPath = join(dir, "app.sqlite");
  const db = new Database(dbPath, { create: true });
  try {
    db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
    const registry = new DeviceRegistry({ pairingStore: new SqlitePairingCodeStore(db) });
    const minted = await registry.mintPairingCode({
      scopes: args.scopes,
      ttlMs: args.ttlSeconds * 1000,
    });
    const pairUrl = formatPairingUrl(baseUrl, minted.code);
    process.stdout.write(`${pairUrl}\n`);
    process.stderr.write(
      `Scopes: ${minted.scopes.join(", ")} · Single-use · Expires: ${minted.expires_at}\n`,
    );
  } finally {
    db.close();
  }
}

main().catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`Pairing failed: ${message}\n`);
  process.exitCode = 1;
});
