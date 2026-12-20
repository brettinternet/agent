#!/usr/bin/env bun
/**
 * Lightweight container HEALTHCHECK probe for `agent`.
 *
 * When an HTTP endpoint is enabled (Unharness, Watch ingest, or Inbox), probes
 * its `/healthz` endpoint over loopback. Otherwise verifies that the daemon
 * currently holds the `.state/owner.sqlite` exclusive lock.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { loadConfig, resolveLocalPath } from "../src/config.ts";
import { getExtensionConfig } from "../src/extensions/registry.ts";
import { watchExtension } from "../src/watch/extension.ts";

function probeHostFor(bind: string): string {
  if (bind === "0.0.0.0" || bind === "::" || bind === "[::]") {
    return "127.0.0.1";
  }
  return bind;
}

function isOwnerLockHeld(ownerDbPath: string): boolean {
  if (!existsSync(ownerDbPath)) return false;
  let db: Database | null = null;
  try {
    db = new Database(ownerDbPath, { create: false });
    db.exec("PRAGMA busy_timeout = 0;");
    db.exec("BEGIN IMMEDIATE;");
    db.exec("ROLLBACK;");
    return false;
  } catch {
    return true;
  } finally {
    db?.close();
  }
}

async function probeHttpHealth(bind: string, port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://${probeHostFor(bind)}:${port}/healthz`, {
      signal: AbortSignal.timeout(3_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function runHealthcheck(
  rootDir: string = process.cwd(),
  env: Record<string, string | undefined> = process.env,
): Promise<boolean> {
  const config = loadConfig(rootDir, env);
  const watchConfig = getExtensionConfig(config.extensions, watchExtension);

  if (config.channels.unharness.enabled) {
    return probeHttpHealth(config.channels.unharness.bind, config.channels.unharness.port);
  }
  if (watchConfig.ingest_enabled) {
    return probeHttpHealth(watchConfig.ingest_bind, watchConfig.ingest_port);
  }
  if (config.inbox.enabled) {
    return probeHttpHealth(config.inbox.bind, config.inbox.port);
  }

  const stateDir =
    resolveLocalPath(rootDir, env.AGENT_STATE_DIR || ".state") ?? join(rootDir, ".state");
  return isOwnerLockHeld(join(stateDir, "owner.sqlite"));
}

if (import.meta.main) {
  const ok = await runHealthcheck();
  process.exit(ok ? 0 : 1);
}
