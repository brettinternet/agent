#!/usr/bin/env bun
/**
 * Optional helper for local or remote `../watch` clones to push a consolidated
 * `.state/` snapshot to an `agent` Watch ingest endpoint.
 *
 * Usage:
 *   WATCH_AGENT_URL=http://127.0.0.1:8765 WATCH_INGEST_TOKEN=... \
 *     bun scripts/watch-push.ts [path-to-watch-repo]
 *
 * Designed to fail silently/non-fatally when `--best-effort` is passed so `watch`
 * remains completely independent and continues sending its own notifications.
 */
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const bestEffort = args.includes("--best-effort");
const positional = args.filter((a) => !a.startsWith("--"));
const watchDir = resolve(positional[0] ?? process.cwd());
const agentUrl = (process.env.WATCH_AGENT_URL ?? "").replace(/\/+$/, "");
const token = process.env.WATCH_INGEST_TOKEN ?? "";
const host = process.env.WATCH_HOST_NAME ?? hostname().split(".")[0] ?? "unknown";

async function main() {
  if (!agentUrl || !token) {
    throw new Error("WATCH_AGENT_URL and WATCH_INGEST_TOKEN are required");
  }
  const stateDir = join(watchDir, ".state");
  if (!existsSync(stateDir)) {
    throw new Error(`Watch state directory not found: ${stateDir}`);
  }

  const sources = new Set<string>();
  const items: unknown[] = [];
  const followups: unknown[] = [];

  const inboxPath = join(stateDir, "inbox.json");
  if (existsSync(inboxPath)) {
    const inbox = JSON.parse(readFileSync(inboxPath, "utf8")) as {
      items?: Array<{ signals?: Array<{ kind?: string; source?: string }> }>;
    };
    for (const item of inbox.items ?? []) {
      items.push(item);
      for (const sig of item.signals ?? []) {
        if (sig.kind && sig.source) sources.add(`${sig.kind}/${sig.source}`);
      }
    }
  }

  const followupsPath = join(stateDir, "followups.json");
  if (existsSync(followupsPath)) {
    const raw = JSON.parse(readFileSync(followupsPath, "utf8")) as Record<string, unknown>;
    const list = Array.isArray(raw.items) ? raw.items : Object.values(raw);
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const anchors = Array.isArray(rec.anchors)
        ? (rec.anchors as Array<{ kind?: string; source?: string }>)
        : [];
      const firstSource = anchors[0]
        ? `${anchors[0].kind ?? ""}/${anchors[0].source ?? ""}`.replace(/^\/|\/$/g, "")
        : undefined;
      if (firstSource) sources.add(firstSource);
      followups.push({
        id: String(rec.id ?? ""),
        ask: String(rec.ask ?? ""),
        priority: String(rec.priority ?? "normal"),
        status: rec.closed || rec.status === "closed" ? "closed" : "open",
        source: firstSource,
        url: typeof rec.url === "string" ? rec.url : undefined,
      });
    }
  }

  const response = await fetch(`${agentUrl}/v1/watch/snapshot`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      host,
      sent_at: new Date().toISOString(),
      sources: [...sources].sort(),
      items,
      followups,
    }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    throw new Error(`Watch ingest returned HTTP ${response.status}`);
  }
}

main().catch((error) => {
  if (!bestEffort) {
    process.stderr.write(
      `watch-push failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
  }
});
