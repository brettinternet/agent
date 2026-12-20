import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import { resolveHostTrustProfile } from "../config.ts";
import { resolveLocalPath } from "../config-primitives.ts";
import type { AgentExtension, DoctorCheck } from "../extensions/types.ts";
import { getMcpRemoteServers } from "../mcp/config.ts";
import { resolveWatchIngestCredentials } from "./ingest.ts";
import { createStandupTool, resolveStandupSources } from "./standup.ts";
import { WatchStore } from "./store.ts";
import { createWatchTools } from "./tools.ts";

export type { WatchStore };

export const WatchPullSourceSchema = z.object({
  host: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/),
  ssh: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9@._-]*$/),
  path: z
    .string()
    .min(1)
    .max(256)
    .regex(/^(?:~\/|\/)[a-zA-Z0-9/._-]+$/)
    .refine((p) => !p.includes(".."), "path must not contain '..'"),
  lease_ttl_seconds: z.number().int().min(0).max(86_400).default(0),
  passthrough_priority: z.enum(["none", "low", "normal", "high", "emergency"]).default("emergency"),
  bun_bin: z
    .string()
    .min(1)
    .max(256)
    .regex(/^(?:~\/|\/)?[a-zA-Z0-9][a-zA-Z0-9/._-]*$/, "invalid bun_bin path")
    .refine((p) => !p.includes(".."), "bun_bin must not contain '..'")
    .optional(),
  kex_algorithms: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[a-zA-Z0-9][a-zA-Z0-9._@+,-]{0,255}$/, "invalid SSH KexAlgorithms value")
    .optional(),
  trust_profile: z.enum(["standard", "restricted"]).optional(),
});

export type WatchPullSourceConfig = z.infer<typeof WatchPullSourceSchema>;

export const WatchConfigSchema = z.object({
  local_path: z.string().default(""),
  ingest_enabled: z.boolean().default(false),
  ingest_bind: z.string().min(1).default("127.0.0.1"),
  ingest_port: z.number().int().min(1).max(65535).default(8765),
  retention_days: z.number().int().min(1).max(365).default(14),
  restricted_retention_days: z.number().int().min(1).max(365).default(2),
  proactive_triage: z.boolean().default(false),
  proactive_min_priority: z.enum(["none", "low", "normal", "high", "emergency"]).default("normal"),
  pull_interval_seconds: z.number().int().min(0).max(86_400).default(0),
  pull_sources: z.array(WatchPullSourceSchema).default([]),
});

export type WatchConfig = z.infer<typeof WatchConfigSchema>;

function readWatchHostsSummary(appDbPath: string): string | null {
  if (!existsSync(appDbPath)) return null;
  let db: Database | null = null;
  try {
    db = new Database(appDbPath, { readonly: true });
    const rows = db
      .prepare("SELECT host, last_seen_at FROM watch_hosts ORDER BY last_seen_at DESC")
      .all() as Array<{ host: string; last_seen_at: number }>;
    if (rows.length === 0) return "no ingested hosts yet";
    const now = Date.now();
    return rows
      .map((r) => {
        const ageMin = Math.max(0, Math.round((now - r.last_seen_at) / 60_000));
        return `${r.host} (${ageMin}m ago)`;
      })
      .join(", ");
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

export const watchExtension: AgentExtension<WatchConfig> = {
  id: "watch",
  kind: "builtin",
  configKey: "watch",
  configSchema: WatchConfigSchema,
  applyEnvOverrides(config, env) {
    if (env.WATCH_INGEST_BIND) config.ingest_bind = env.WATCH_INGEST_BIND;
    if (env.WATCH_INGEST_PORT) {
      const port = Number(env.WATCH_INGEST_PORT);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error("Invalid WATCH_INGEST_PORT");
      }
      config.ingest_port = port;
    }
  },
  hostTrustEntries(config) {
    return config.pull_sources.map((src) => ({
      host: src.host,
      trustProfile: src.trust_profile,
      source: "watch:pull",
    }));
  },
  extension(ctx) {
    const tools = [];
    if (ctx.watch) {
      tools.push(...createWatchTools(ctx.watch));
    }
    if (ctx.fullConfig && ctx.mcpBridge) {
      const standupSources = resolveStandupSources(
        getMcpRemoteServers(ctx.fullConfig.extensions),
        ctx.fullConfig.policy.deny,
        ctx.hostTrustProfiles ?? new Map(),
        ctx.mcpBridge,
      );
      tools.push(...createStandupTool(standupSources));
    }
    return defineExtension({
      name: "watch",
      tools,
    });
  },
  labels: {
    watch_sources: { integrity: "untrusted", confidentiality: "private" },
    watch_inbox: { integrity: "untrusted", confidentiality: "private" },
    watch_followups: { integrity: "untrusted", confidentiality: "private" },
    watch_standup: { integrity: "untrusted", confidentiality: "private" },
  },
  toolGroups: [
    {
      id: "watch",
      summary: "Inspect local Watch sources, inbox items, and open follow-ups",
      tools: ["watch_sources", "watch_inbox", "watch_followups", "watch_standup"],
    },
  ],
  async doctorChecks({ config, fullConfig, env, rootDir, stateDir, offline, fetchImpl }) {
    const checks: DoctorCheck[] = [];
    const localWatch = resolveLocalPath(rootDir, config.local_path);
    if (localWatch) {
      const hasState = existsSync(join(localWatch, ".state"));
      checks.push({
        name: "watch:local",
        status: hasState ? "pass" : "warn",
        detail: hasState
          ? `${config.local_path} (.state present)`
          : `${config.local_path} missing .state directory`,
      });
    }

    if (config.ingest_enabled) {
      const bind = config.ingest_bind;
      const port = config.ingest_port;
      let credentialsError: string | null = null;
      try {
        resolveWatchIngestCredentials(env);
      } catch (error) {
        credentialsError = error instanceof Error ? error.message : String(error);
      }
      if (credentialsError) {
        checks.push({
          name: "watch:ingest",
          status: "fail",
          detail: `ingest_enabled=true: ${credentialsError}`,
        });
      } else if (bind === "0.0.0.0" || bind === "::") {
        checks.push({
          name: "watch:ingest",
          status: "warn",
          detail: `bound to ${bind}:${port} — bind to 127.0.0.1 or a private interface instead`,
        });
      } else {
        let health = "offline";
        if (!offline) {
          try {
            const res = await (fetchImpl ?? fetch)(`http://${bind}:${port}/healthz`, {
              signal: AbortSignal.timeout(2_000),
            });
            health = res.ok ? "listening" : `HTTP ${res.status}`;
          } catch {
            health = "not listening";
          }
        }
        const hostsSummary = stateDir ? readWatchHostsSummary(join(stateDir, "app.sqlite")) : null;
        checks.push({
          name: "watch:ingest",
          status: "pass",
          detail: `${bind}:${port} (${health}; token set${hostsSummary ? `; hosts: ${hostsSummary}` : ""})`,
        });
      }
    } else {
      checks.push({ name: "watch:ingest", status: "info", detail: "disabled" });
    }

    if (config.pull_sources.length > 0) {
      const labels = config.pull_sources
        .map((s) =>
          fullConfig && resolveHostTrustProfile(fullConfig, s.host) === "restricted"
            ? `${s.host} [restricted]`
            : s.host,
        )
        .join(", ");
      const periodic = config.pull_interval_seconds > 0;
      const active = config.ingest_enabled || periodic;
      const scheduleNote = periodic ? ` (every ${config.pull_interval_seconds}s)` : "";
      checks.push({
        name: "watch:pull",
        status: active ? "pass" : "warn",
        detail: active
          ? `${config.pull_sources.length} SSH pull source(s)${scheduleNote}: ${labels}`
          : `${config.pull_sources.length} pull source(s) configured but ingest_enabled=false and pull_interval_seconds=0`,
      });
    }

    return checks;
  },
  statusSummary(config, ctx) {
    const localWatchPath = resolveLocalPath(ctx?.rootDir ?? process.cwd(), config.local_path);
    return {
      localEnabled: Boolean(localWatchPath),
      ingestEnabled: config.ingest_enabled,
      pullSourceCount: config.pull_sources.length,
      retentionDays: config.retention_days,
      restrictedRetentionDays: config.restricted_retention_days,
    };
  },
};

export interface WatchRuntime {
  readonly watch: WatchStore;
  readonly localWatchPath: string | null;
}

export function createWatchRuntime(
  extensionsConfig: Record<string, unknown>,
  options: {
    readonly appDb: Database;
    readonly rootDir: string;
    readonly restrictedHosts: ReadonlySet<string>;
  },
): WatchRuntime {
  const config = (extensionsConfig.watch as WatchConfig | undefined) ?? WatchConfigSchema.parse({});
  const localWatchPath = resolveLocalPath(options.rootDir, config.local_path);
  const watch = new WatchStore(options.appDb, {
    retentionDays: config.retention_days,
    restrictedRetentionDays: config.restricted_retention_days,
    restrictedHosts: options.restrictedHosts,
    localWatchPath,
  });
  return { watch, localWatchPath };
}
