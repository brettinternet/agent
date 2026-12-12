#!/usr/bin/env bun
/**
 * Pulls triaged `.state/{inbox,followups}.json` snapshots read-only over SSH from
 * configured `watch.pull_sources` (in gitignored `agent.local.yaml`) and posts
 * them to this host's local authenticated Watch ingest endpoint.
 *
 * Keeps `WATCH_INGEST_TOKEN` exclusively on this host, keeps `ingest_bind` on
 * `127.0.0.1`, and does not modify or disturb remote Watch hosts.
 *
 * Exits 78 (noon noop) when Watch ingest or pull_sources are not configured.
 */
import { loadConfig } from "../src/config.ts";
import { buildWatchSnapshot } from "../src/watch/store.ts";

const NOOP_EXIT_CODE = 78;
const MAX_REMOTE_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB safety bound

function remoteStateFilePath(repoPath: string, filename: "inbox.json" | "followups.json"): string {
  const clean = repoPath.replace(/\/+$/, "");
  if (clean.startsWith("~/")) {
    return `"$HOME/${clean.slice(2)}/.state/${filename}"`;
  }
  return `"${clean}/.state/${filename}"`;
}

async function readRemoteFile(
  sshTarget: string,
  repoPath: string,
  filename: "inbox.json" | "followups.json",
): Promise<string | null> {
  const remotePath = remoteStateFilePath(repoPath, filename);
  const proc = Bun.spawn(
    [
      "ssh",
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=8",
      "--",
      sshTarget,
      `if [ -f ${remotePath} ]; then cat ${remotePath}; fi`,
    ],
    { stdout: "pipe", stderr: "pipe" },
  );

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
    throw new Error(`remote ${filename} exceeds ${MAX_REMOTE_FILE_BYTES} bytes`);
  }
  if (stdoutBuf.byteLength === 0) return null;
  return new TextDecoder().decode(stdoutBuf);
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
      const [inboxJson, followupsJson] = await Promise.all([
        readRemoteFile(source.ssh, source.path, "inbox.json"),
        readRemoteFile(source.ssh, source.path, "followups.json"),
      ]);
      const snapshot = buildWatchSnapshot(source.host, inboxJson, followupsJson);

      if (dryRun) {
        process.stdout.write(
          `${JSON.stringify({
            host: snapshot.host,
            dry_run: true,
            sources: snapshot.sources.length,
            items: snapshot.items.length,
            followups: snapshot.followups.length,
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

      process.stdout.write(
        `${JSON.stringify({
          host: snapshot.host,
          ok: true,
          sources: snapshot.sources.length,
          items: snapshot.items.length,
          followups: snapshot.followups.length,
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

main().catch((error) => {
  process.stderr.write(
    `watch-pull failed: ${error instanceof Error ? error.message : String(error)}\n`,
  );
  process.exitCode = 1;
});
