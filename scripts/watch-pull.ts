#!/usr/bin/env bun
/**
 * Pulls triaged `.state/{relay-inbox,relay-followups}.json` (falling back to
 * `.state/{inbox,followups}.json`) snapshots over SSH from configured
 * `watch.pull_sources` (in gitignored `agent.local.yaml`) and posts them to
 * this host's local authenticated Watch ingest endpoint.
 *
 * When `lease_ttl_seconds > 0` is configured on a pull source, renews the
 * remote host's consumer lease over SSH after a successful ingest so remote
 * Watch instances defer routine notifications to this agent while remaining
 * standalone fail-open whenever the lease expires.
 *
 * Keeps `WATCH_INGEST_TOKEN` exclusively on this host and `ingest_bind` on
 * `127.0.0.1`; remote hosts learn zero hub URLs, tokens, or peer info.
 *
 * Exits 78 (noon noop) when Watch ingest or pull_sources are not configured.
 */
import {
  loadConfig,
  resolveHostTrustProfile,
  type TrustProfile,
  type WatchPullSourceConfig,
} from "../src/config.ts";
import { buildWatchSnapshot } from "../src/watch/store.ts";

const NOOP_EXIT_CODE = 78;
const MAX_REMOTE_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB safety bound

function remoteDirExpr(repoPath: string): string {
  const clean = repoPath.replace(/\/+$/, "");
  if (clean.startsWith("~/")) {
    return `"$HOME/${clean.slice(2)}"`;
  }
  return `"${clean}"`;
}

function remoteStateFilePath(repoPath: string, filename: string): string {
  const clean = repoPath.replace(/\/+$/, "");
  if (clean.startsWith("~/")) {
    return `"$HOME/${clean.slice(2)}/.state/${filename}"`;
  }
  return `"${clean}/.state/${filename}"`;
}

export function buildRemoteReadArgs(
  sshTarget: string,
  repoPath: string,
  kind: "inbox" | "followups",
  trustProfile: TrustProfile = "standard",
): string[] {
  const relayFile = kind === "inbox" ? "relay-inbox.json" : "relay-followups.json";
  const relayPath = remoteStateFilePath(repoPath, relayFile);
  if (trustProfile === "restricted") {
    const remoteCmd =
      kind === "inbox"
        ? `if [ -f ${relayPath} ]; then cat ${relayPath}; else echo "restricted host missing required .state/relay-inbox.json" >&2; exit 66; fi`
        : `if [ -f ${relayPath} ]; then cat ${relayPath}; fi`;
    return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", sshTarget, remoteCmd];
  }
  const fallbackFile = kind === "inbox" ? "inbox.json" : "followups.json";
  const fallbackPath = remoteStateFilePath(repoPath, fallbackFile);
  return [
    "ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=8",
    "--",
    sshTarget,
    `if [ -f ${relayPath} ]; then cat ${relayPath}; elif [ -f ${fallbackPath} ]; then cat ${fallbackPath}; fi`,
  ];
}

export function buildLeaseRenewArgs(
  source: Pick<
    WatchPullSourceConfig,
    "ssh" | "path" | "lease_ttl_seconds" | "passthrough_priority" | "bun_bin"
  >,
): string[] | null {
  if (!source.lease_ttl_seconds || source.lease_ttl_seconds <= 0) {
    return null;
  }

  const repoDir = remoteDirExpr(source.path);
  let resolveBun: string;
  if (source.bun_bin) {
    const cleanBin = source.bun_bin.replace(/\/+$/, "");
    const binExpr = cleanBin.startsWith("~/") ? `"$HOME/${cleanBin.slice(2)}"` : `"${cleanBin}"`;
    resolveBun = `BUN=${binExpr}`;
  } else {
    resolveBun = [
      "BUN=$(command -v bun 2>/dev/null || true)",
      'for c in "$HOME/.local/share/mise/shims/bun" "$HOME/.bun/bin/bun" "/opt/homebrew/bin/bun"; do',
      'if [ -z "$BUN" ] && [ -x "$c" ]; then BUN="$c"; fi;',
      "done",
      'if [ -z "$BUN" ]; then echo "bun not found on remote host" >&2; exit 127; fi',
    ].join("; ");
  }

  const leaseCmd = `cd ${repoDir} && "$BUN" src/lease.ts renew --ttl ${source.lease_ttl_seconds}s --passthrough ${source.passthrough_priority} --consumer agent`;
  const remoteCmd = `${resolveBun}; ${leaseCmd}`;

  return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "--", source.ssh, remoteCmd];
}

async function readRemoteFile(
  sshTarget: string,
  repoPath: string,
  kind: "inbox" | "followups",
  trustProfile: TrustProfile = "standard",
): Promise<string | null> {
  const argv = buildRemoteReadArgs(sshTarget, repoPath, kind, trustProfile);
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });

  const [stdoutBuf, stderrText, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (exitCode !== 0) {
    throw new Error(
      `ssh ${sshTarget} failed (exit ${exitCode}): ${stderrText.trim() || "unknown"}`,
    );
  }
  if (stdoutBuf.byteLength > MAX_REMOTE_FILE_BYTES) {
    throw new Error(`remote ${kind}.json exceeds ${MAX_REMOTE_FILE_BYTES} bytes`);
  }
  if (stdoutBuf.byteLength === 0) return null;
  return new TextDecoder().decode(stdoutBuf);
}

async function renewRemoteLease(source: WatchPullSourceConfig): Promise<boolean> {
  const argv = buildLeaseRenewArgs(source);
  if (!argv) return false;

  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
  const [stderrText, exitCode] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
  if (exitCode !== 0) {
    throw new Error(
      `lease renew on ${source.ssh} failed (exit ${exitCode}): ${stderrText.trim() || "unknown"}`,
    );
  }
  return true;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has("--dry-run");
  const bestEffort = args.has("--best-effort");

  const config = loadConfig(process.cwd(), process.env);
  if (!config.watch.ingest_enabled || config.watch.pull_sources.length === 0) {
    process.exit(NOOP_EXIT_CODE);
  }

  const token = process.env.WATCH_INGEST_TOKEN ?? "";
  if (!dryRun && token.length < 16) {
    throw new Error("WATCH_INGEST_TOKEN must be at least 16 characters");
  }

  const ingestUrl = `http://${config.watch.ingest_bind}:${config.watch.ingest_port}/v1/watch/snapshot`;
  let succeeded = 0;
  let failed = 0;

  for (const source of config.watch.pull_sources) {
    try {
      const trustProfile = resolveHostTrustProfile(config, source.host);
      const [inboxJson, followupsJson] = await Promise.all([
        readRemoteFile(source.ssh, source.path, "inbox", trustProfile),
        readRemoteFile(source.ssh, source.path, "followups", trustProfile),
      ]);
      if (trustProfile === "restricted" && inboxJson === null) {
        throw new Error(
          `restricted host "${source.host}" returned empty .state/relay-inbox.json (fail-closed)`,
        );
      }
      const snapshot = buildWatchSnapshot(source.host, inboxJson, followupsJson);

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
        succeeded += 1;
        continue;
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

      let leaseRenewed = false;
      if (source.lease_ttl_seconds > 0) {
        try {
          leaseRenewed = await renewRemoteLease(source);
        } catch (leaseError) {
          process.stderr.write(
            `watch-pull [${source.host}]: ${leaseError instanceof Error ? leaseError.message : String(leaseError)}\n`,
          );
        }
      }

      process.stdout.write(
        `${JSON.stringify({
          host: snapshot.host,
          ok: true,
          sources: snapshot.sources.length,
          items: snapshot.items.length,
          followups: snapshot.followups.length,
          ...(source.lease_ttl_seconds > 0 ? { lease_renewed: leaseRenewed } : {}),
        })}\n`,
      );
      succeeded += 1;
    } catch (error) {
      failed += 1;
      process.stderr.write(
        `watch-pull [${source.host}]: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }

  if (failed > 0 && !bestEffort && succeeded === 0) {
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
