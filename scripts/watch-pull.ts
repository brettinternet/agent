#!/usr/bin/env bun
/**
 * Pulls triaged `.state/{relay-inbox,relay-followups}.json` (falling back to
 * `.state/{inbox,followups}.json` on standard hosts) snapshots over post-quantum
 * SSH from configured `watch.pull_sources` (in gitignored `agent.local.yaml`)
 * and posts them to this host's local authenticated Watch ingest endpoint.
 *
 * Enforces `BatchMode=yes`, `StrictHostKeyChecking=yes`, and post-quantum
 * `KexAlgorithms=mlkem768x25519-sha256` (configurable per source via
 * `kex_algorithms`). For `restricted` hosts, fails closed by reading only
 * `.state/relay-inbox.json` and `.state/relay-followups.json`.
 *
 * When `lease_ttl_seconds > 0` is configured on a pull source, renews the
 * remote host's consumer lease over SSH after a successful ingest so remote
 * Watch instances defer routine notifications to this agent while remaining
 * standalone fail-open whenever the lease expires.
 *
 * Exits 78 (noop) when Watch ingest or pull_sources are not configured.
 */
import { loadConfig, resolveHostTrustProfile } from "../src/config.ts";
import { getExtensionConfig } from "../src/extensions/registry.ts";
import { watchExtension } from "../src/watch/extension.ts";
import {
  buildLeaseRenewArgs,
  buildRemoteReadArgs,
  buildSshBaseArgs,
  DEFAULT_PQ_KEX_ALGORITHMS,
  runWatchPullCycle,
} from "../src/watch/pull.ts";

export { buildLeaseRenewArgs, buildRemoteReadArgs, buildSshBaseArgs, DEFAULT_PQ_KEX_ALGORITHMS };

const NOOP_EXIT_CODE = 78;

function printHelp(): void {
  process.stdout.write(
    [
      "Usage: agent watch-pull [--dry-run] [--best-effort] [--help]",
      "",
      "Pull Watch snapshots read-only over post-quantum SSH from watch.pull_sources",
      "and post them to the local authenticated Watch ingest endpoint.",
      "",
      "Options:",
      "  --dry-run       Fetch and validate remote snapshots without posting or renewing leases",
      "  --best-effort   Exit 0 even if all configured pull sources fail",
      "  -h, --help      Show this help message",
      "",
    ].join("\n"),
  );
}

function parseHostTokenMap(raw: string | undefined): Map<string, string> {
  const map = new Map<string, string>();
  if (!raw?.trim()) return map;
  for (const part of raw.split(",")) {
    const entry = part.trim();
    if (!entry) continue;
    const sep = entry.indexOf(":");
    if (sep <= 0) continue;
    const host = entry.slice(0, sep).trim();
    const tok = entry.slice(sep + 1).trim();
    if (host && tok.length >= 16) map.set(host, tok);
  }
  return map;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has("--help") || args.has("-h")) {
    printHelp();
    return;
  }
  const dryRun = args.has("--dry-run");
  const bestEffort = args.has("--best-effort");

  const config = loadConfig(process.cwd(), process.env);
  const watchConfig = getExtensionConfig(config.extensions, watchExtension);
  if (watchConfig.pull_sources.length === 0 || (!dryRun && !watchConfig.ingest_enabled)) {
    process.exit(NOOP_EXIT_CODE);
  }

  const hostTokens = parseHostTokenMap(process.env.WATCH_INGEST_TOKENS);
  if (!dryRun && hostTokens.size === 0) {
    throw new Error(
      "WATCH_INGEST_TOKENS (per-host host:token pairs, tokens >= 16 chars) is required for snapshot ingest",
    );
  }

  const ingestUrl = `http://${watchConfig.ingest_bind}:${watchConfig.ingest_port}/v1/watch/snapshot`;

  const cycle = await runWatchPullCycle({
    sources: watchConfig.pull_sources,
    resolveTrustProfile: (host) => resolveHostTrustProfile(config, host),
    skipLeaseRenewal: dryRun,
    deliverSnapshot: async (snapshot, source) => {
      if (dryRun) {
        process.stdout.write(
          `${JSON.stringify({
            host: snapshot.host,
            dry_run: true,
            sources: snapshot.sources.length,
            items: snapshot.items.length,
            followups: snapshot.followups.length,
            lease_ttl_seconds: source.lease_ttl_seconds,
          })}\n`,
        );
        return;
      }

      const token = hostTokens.get(snapshot.host);
      if (!token) {
        throw new Error(`Missing WATCH_INGEST_TOKENS entry for host "${snapshot.host}"`);
      }

      const response = await fetch(ingestUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(snapshot),
        signal: AbortSignal.timeout(10_000),
      });

      if (!response.ok) {
        throw new Error(`ingest returned HTTP ${response.status}`);
      }
    },
    onLeaseError: (host, error) => {
      process.stderr.write(`watch-pull [${host}]: ${error.message}\n`);
    },
    onSourceError: (host, error) => {
      process.stderr.write(`watch-pull [${host}]: ${error.message}\n`);
    },
  });

  if (!dryRun) {
    for (const item of cycle.results) {
      if (!item.ok) continue;
      process.stdout.write(
        `${JSON.stringify({
          host: item.host,
          ok: true,
          sources: item.sources,
          items: item.items,
          followups: item.followups,
          ...(item.leaseRenewed !== undefined ? { lease_renewed: item.leaseRenewed } : {}),
        })}\n`,
      );
    }
  }

  if (cycle.failed > 0 && !bestEffort && cycle.succeeded === 0) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  main().catch((error) => {
    process.stderr.write(
      `watch-pull failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  });
}
