import { Database } from "bun:sqlite";
import { accessSync, constants, existsSync, lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseAllowedUsers } from "./channels/telegram.ts";
import {
  type AgentConfig,
  collectHostTrustProfiles,
  isLoopbackHost,
  listHostTrustProfiles,
  loadConfig,
  resolveHostTrustProfile,
  resolveLocalPath,
  resolveNotesVaultDir,
} from "./config.ts";
import { parseInboxTokens } from "./inbox/server.ts";
import { inspectMcpAuthStore } from "./mcp/auth.ts";
import { resolveMcpToolPolicy } from "./mcp/bridge.ts";
import {
  resolveCompactionModelSelection,
  resolveDeepModelSelection,
  resolveModelSelection,
  resolveTriageModelSelection,
} from "./models.ts";
import { resolveWatchIngestCredentials } from "./watch/ingest.ts";

export type CheckStatus = "pass" | "warn" | "fail" | "info";

export interface DoctorCheck {
  name: string;
  status: CheckStatus;
  detail: string;
}

export interface DoctorOptions {
  rootDir?: string;
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  offline?: boolean;
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
}

const PROVIDER_ENV_KEY: Record<string, string> = {
  anthropic: "ANTHROPIC_API_KEY",
  openai: "OPENAI_API_KEY",
  openrouter: "OPENROUTER_API_KEY",
  google: "GEMINI_API_KEY",
};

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

function checkLaunchdService(platform: NodeJS.Platform): DoctorCheck {
  if (platform !== "darwin") {
    return { name: "service", status: "info", detail: `non-macOS (${platform})` };
  }
  const plistPath = join(homedir(), "Library", "LaunchAgents", "com.local.agent.plist");
  if (!existsSync(plistPath)) {
    return {
      name: "service",
      status: "info",
      detail: "launchd service not installed (run `task service:install`)",
    };
  }
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const res = Bun.spawnSync(["launchctl", "print", `gui/${uid}/com.local.agent`], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    return { name: "service", status: "warn", detail: "plist installed but not loaded" };
  }
  const text = res.stdout.toString();
  const running = /state = running/.test(text);
  const pidMatch = text.match(/\bpid = (\d+)/);
  if (running) {
    return {
      name: "service",
      status: "pass",
      detail: `launchd running (pid ${pidMatch?.[1] ?? "?"})`,
    };
  }
  return { name: "service", status: "warn", detail: "launchd loaded but not running" };
}

export async function runDoctorChecks(options: DoctorOptions = {}): Promise<DoctorCheck[]> {
  const rootDir = options.rootDir ?? process.cwd();
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const offline = options.offline ?? false;
  const fetchImpl = options.fetchImpl ?? fetch;
  const checks: DoctorCheck[] = [];

  // 1. Config
  let config: AgentConfig;
  try {
    config = loadConfig(rootDir, env, { platform });
    const hasLocal = existsSync(join(rootDir, "agent.local.yaml"));
    checks.push({
      name: "config",
      status: hasLocal ? "pass" : "warn",
      detail: hasLocal
        ? "agent.yaml + agent.local.yaml valid"
        : "agent.yaml valid (agent.local.yaml missing; run `task init`)",
    });
  } catch (error) {
    checks.push({
      name: "config",
      status: "fail",
      detail: `invalid config: ${error instanceof Error ? error.message : String(error)}`,
    });
    return checks;
  }

  const hostTrustProfiles = collectHostTrustProfiles(config);
  const hostProfilesList = listHostTrustProfiles(config);
  if (hostProfilesList.length > 0) {
    const summary = hostProfilesList
      .map((entry) => `${entry.host}=${entry.trustProfile} (${entry.sources.join(", ")})`)
      .join("; ");
    checks.push({
      name: "hosts:trust",
      status: "pass",
      detail: `${hostProfilesList.length} host(s): ${summary}`,
    });
  } else {
    checks.push({
      name: "hosts:trust",
      status: "info",
      detail: "no remote hosts configured",
    });
  }

  // 2. .env.local
  const envLocalPath = join(rootDir, ".env.local");
  if (!existsSync(envLocalPath)) {
    checks.push({
      name: "env",
      status: "warn",
      detail: ".env.local missing (run `task init`)",
    });
  } else {
    const mode = statSync(envLocalPath).mode & 0o777;
    if ((mode & 0o077) !== 0) {
      checks.push({
        name: "env",
        status: "fail",
        detail: `.env.local mode 0${mode.toString(8)} is group/world accessible (expected 0600)`,
      });
    } else {
      checks.push({ name: "env", status: "pass", detail: ".env.local present (0600)" });
    }
  }

  // 3. State directory & lock
  const stateDir =
    resolveLocalPath(rootDir, env.AGENT_STATE_DIR || ".state") ?? join(rootDir, ".state");
  if (!existsSync(stateDir)) {
    checks.push({
      name: "state",
      status: "info",
      detail: `${stateDir} not initialized yet (created on first run)`,
    });
  } else {
    const st = lstatSync(stateDir);
    const mode = st.mode & 0o777;
    if (st.isSymbolicLink()) {
      checks.push({ name: "state", status: "fail", detail: "state dir must not be a symlink" });
    } else if ((mode & 0o077) !== 0) {
      checks.push({
        name: "state",
        status: "fail",
        detail: `state dir mode 0${mode.toString(8)} is not owner-only (expected 0700)`,
      });
    } else {
      const locked = isOwnerLockHeld(join(stateDir, "owner.sqlite"));
      checks.push({
        name: "state",
        status: "pass",
        detail: `0700 owner-only (${locked ? "daemon lock active" : "unlocked / stopped"})`,
      });
    }
  }

  // 4. Model provider & credentials
  try {
    const primary = resolveModelSelection(env, config.model);
    const { model, thinkingLevel } = primary;
    if (model.provider === "faux") {
      checks.push({
        name: "model",
        status: "warn",
        detail: "provider=faux (synthetic responses; set model.provider in agent.local.yaml)",
      });
    } else if (model.provider === "openai-codex") {
      const credPath = join(stateDir, "credentials.json");
      const hasOAuth = existsSync(credPath);
      checks.push({
        name: "model",
        status: hasOAuth ? "pass" : "fail",
        detail: hasOAuth
          ? `${model.provider}/${model.modelId} (thinking=${thinkingLevel}, OAuth present)`
          : `${model.provider}/${model.modelId} missing OAuth credentials (run \`task login\`)`,
      });
    } else {
      const envKey = PROVIDER_ENV_KEY[model.provider];
      const hasKey = Boolean(envKey && env[envKey]?.trim());
      checks.push({
        name: "model",
        status: hasKey ? "pass" : "fail",
        detail: hasKey
          ? `${model.provider}/${model.modelId} (thinking=${thinkingLevel}, ${envKey} set)`
          : `${model.provider}/${model.modelId} missing ${envKey} in .env.local`,
      });
    }

    const deep = resolveDeepModelSelection(env, primary, config.model.deep);
    if (
      config.model.deep ||
      deep.model.provider !== model.provider ||
      deep.model.modelId !== model.modelId
    ) {
      if (deep.model.provider === "faux" || deep.model.provider === "openai-codex") {
        const hasCred =
          deep.model.provider === "faux" || existsSync(join(stateDir, "credentials.json"));
        checks.push({
          name: "deep_model",
          status: hasCred ? "pass" : "fail",
          detail: hasCred
            ? `${deep.model.provider}/${deep.model.modelId} (thinking=${deep.thinkingLevel})`
            : `${deep.model.provider}/${deep.model.modelId} missing OAuth credentials`,
        });
      } else {
        const envKey = PROVIDER_ENV_KEY[deep.model.provider];
        const hasKey = Boolean(envKey && env[envKey]?.trim());
        checks.push({
          name: "deep_model",
          status: hasKey ? "pass" : "fail",
          detail: hasKey
            ? `${deep.model.provider}/${deep.model.modelId} (thinking=${deep.thinkingLevel}, ${envKey} set)`
            : `${deep.model.provider}/${deep.model.modelId} missing ${envKey} in .env.local`,
        });
      }
    }

    if (
      config.inbox.triage.enabled ||
      config.model.triage ||
      env.AGENT_TRIAGE_PROVIDER ||
      env.AGENT_TRIAGE_MODEL
    ) {
      const triage = resolveTriageModelSelection(env, primary, config.model.triage);
      if (triage.model.provider === "faux" || triage.model.provider === "openai-codex") {
        const hasCred =
          triage.model.provider === "faux" || existsSync(join(stateDir, "credentials.json"));
        checks.push({
          name: "triage_model",
          status: hasCred ? "pass" : "fail",
          detail: hasCred
            ? `${triage.model.provider}/${triage.model.modelId} (thinking=${triage.thinkingLevel})`
            : `${triage.model.provider}/${triage.model.modelId} missing OAuth credentials`,
        });
      } else {
        const envKey = PROVIDER_ENV_KEY[triage.model.provider];
        const hasKey = Boolean(envKey && env[envKey]?.trim());
        checks.push({
          name: "triage_model",
          status: hasKey ? "pass" : "fail",
          detail: hasKey
            ? `${triage.model.provider}/${triage.model.modelId} (thinking=${triage.thinkingLevel}, ${envKey} set)`
            : `${triage.model.provider}/${triage.model.modelId} missing ${envKey} in .env.local`,
        });
      }
    }

    if (
      config.model.compaction ||
      env.AGENT_COMPACTION_PROVIDER ||
      env.AGENT_COMPACTION_MODEL ||
      env.AGENT_COMPACTION_THINKING
    ) {
      const compaction = resolveCompactionModelSelection(env, primary, config.model.compaction);
      if (compaction.model.provider === "faux" || compaction.model.provider === "openai-codex") {
        const hasCred =
          compaction.model.provider === "faux" || existsSync(join(stateDir, "credentials.json"));
        checks.push({
          name: "compaction_model",
          status: hasCred ? "pass" : "fail",
          detail: hasCred
            ? `${compaction.model.provider}/${compaction.model.modelId} (thinking=${compaction.thinkingLevel})`
            : `${compaction.model.provider}/${compaction.model.modelId} missing OAuth credentials`,
        });
      } else {
        const envKey = PROVIDER_ENV_KEY[compaction.model.provider];
        const hasKey = Boolean(envKey && env[envKey]?.trim());
        checks.push({
          name: "compaction_model",
          status: hasKey ? "pass" : "fail",
          detail: hasKey
            ? `${compaction.model.provider}/${compaction.model.modelId} (thinking=${compaction.thinkingLevel}, ${envKey} set)`
            : `${compaction.model.provider}/${compaction.model.modelId} missing ${envKey} in .env.local`,
        });
      }
    }
  } catch (error) {
    checks.push({
      name: "model",
      status: "fail",
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  // 5. Telegram
  const tgEnabled = config.channels.telegram.enabled;
  const tgToken = (env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const tgUsers = parseAllowedUsers(env.TELEGRAM_ALLOWED_USERS);
  if (tgEnabled || tgToken) {
    const tokenFormatOk = /^\d+:.+/.test(tgToken);
    if (!tgToken) {
      checks.push({
        name: "telegram",
        status: "fail",
        detail: "enabled but TELEGRAM_BOT_TOKEN is empty",
      });
    } else if (!tokenFormatOk) {
      checks.push({
        name: "telegram",
        status: "fail",
        detail: "TELEGRAM_BOT_TOKEN must be <bot_id>:<token> from @BotFather",
      });
    } else if (tgUsers.length === 0) {
      checks.push({
        name: "telegram",
        status: tgEnabled ? "fail" : "warn",
        detail:
          "TELEGRAM_BOT_TOKEN is set but TELEGRAM_ALLOWED_USERS has no numeric user IDs (fail-closed)",
      });
    } else if (!tgEnabled) {
      checks.push({
        name: "telegram",
        status: "info",
        detail: `credentials ready (${tgUsers.length} allowed user(s)) but channels.telegram.enabled=false`,
      });
    } else if (!offline) {
      try {
        const res = await fetchImpl(`https://api.telegram.org/bot${tgToken}/getMe`, {
          signal: AbortSignal.timeout(5_000),
        });
        const body = (await res.json()) as { ok?: boolean; result?: { username?: string } };
        if (res.ok && body.ok) {
          checks.push({
            name: "telegram",
            status: "pass",
            detail: `connected as @${body.result?.username ?? "bot"} (${tgUsers.length} allowed user(s))`,
          });
        } else {
          checks.push({
            name: "telegram",
            status: "fail",
            detail: `getMe rejected token (HTTP ${res.status})`,
          });
        }
      } catch (error) {
        checks.push({
          name: "telegram",
          status: "warn",
          detail: `token/users valid, getMe unreachable: ${error instanceof Error ? error.message : "network error"}`,
        });
      }
    } else {
      checks.push({
        name: "telegram",
        status: "pass",
        detail: `configured (${tgUsers.length} allowed user(s); offline check)`,
      });
    }
  } else {
    checks.push({ name: "telegram", status: "info", detail: "disabled" });
  }

  // 5b. Unharness (USP v0)
  if (config.channels.unharness.enabled) {
    const uh = config.channels.unharness;
    const staticDir = uh.static_dir ? resolveLocalPath(rootDir, uh.static_dir) : null;
    if (staticDir && !existsSync(staticDir)) {
      checks.push({
        name: "unharness",
        status: "fail",
        detail: `enabled but static_dir "${uh.static_dir}" not found (${staticDir})`,
      });
    } else {
      let health = "offline";
      if (!offline) {
        const probeHost = uh.bind === "0.0.0.0" || uh.bind === "::" ? "127.0.0.1" : uh.bind;
        try {
          const res = await fetchImpl(`http://${probeHost}:${uh.port}/healthz`, {
            signal: AbortSignal.timeout(2_000),
          });
          health = res.ok ? "listening" : `HTTP ${res.status}`;
        } catch {
          health = "not listening";
        }
      }
      const originNote = uh.public_origin ? `; origin=${uh.public_origin}` : "";
      const staticNote = staticDir ? `; pwa=${uh.static_dir}` : "";
      checks.push({
        name: "unharness",
        status: "pass",
        detail: `${uh.bind}:${uh.port} (${health}${originNote}${staticNote})`,
      });
    }
  } else {
    checks.push({ name: "unharness", status: "info", detail: "disabled" });
  }

  // 6. Watch (local + ingest + pull_sources)
  const localWatch = resolveLocalPath(rootDir, config.watch.local_path);
  if (localWatch) {
    const hasState = existsSync(join(localWatch, ".state"));
    checks.push({
      name: "watch:local",
      status: hasState ? "pass" : "warn",
      detail: hasState
        ? `${config.watch.local_path} (.state present)`
        : `${config.watch.local_path} missing .state directory`,
    });
  }

  if (config.watch.ingest_enabled) {
    const bind = config.watch.ingest_bind;
    const port = config.watch.ingest_port;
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
          const res = await fetchImpl(`http://${bind}:${port}/healthz`, {
            signal: AbortSignal.timeout(2_000),
          });
          health = res.ok ? "listening" : `HTTP ${res.status}`;
        } catch {
          health = "not listening";
        }
      }
      const hostsSummary = readWatchHostsSummary(join(stateDir, "app.sqlite"));
      checks.push({
        name: "watch:ingest",
        status: "pass",
        detail: `${bind}:${port} (${health}; token set${hostsSummary ? `; hosts: ${hostsSummary}` : ""})`,
      });
    }
  } else {
    checks.push({ name: "watch:ingest", status: "info", detail: "disabled" });
  }

  if (config.watch.pull_sources.length > 0) {
    const labels = config.watch.pull_sources
      .map((s) =>
        resolveHostTrustProfile(config, s.host) === "restricted"
          ? `${s.host} [restricted]`
          : s.host,
      )
      .join(", ");
    const periodic = config.watch.pull_interval_seconds > 0;
    const active = config.watch.ingest_enabled || periodic;
    const scheduleNote = periodic ? ` (every ${config.watch.pull_interval_seconds}s)` : "";
    checks.push({
      name: "watch:pull",
      status: active ? "pass" : "warn",
      detail: active
        ? `${config.watch.pull_sources.length} SSH pull source(s)${scheduleNote}: ${labels}`
        : `${config.watch.pull_sources.length} pull source(s) configured but ingest_enabled=false and pull_interval_seconds=0`,
    });
  }

  // 6b. Agent Inbox & notification-proxy checks
  if (config.inbox.enabled) {
    const enabledAdapters = (["gotify", "ntfy", "pushover"] as const).filter(
      (name) => config.inbox.adapters[name],
    );
    const adapterSummary =
      enabledAdapters.length > 0 ? `; adapters=${enabledAdapters.join(",")}` : "";

    let inboxCredentials: ReturnType<typeof parseInboxTokens> = [];
    let inboxCredentialsError: string | null = null;
    try {
      inboxCredentials = parseInboxTokens(env.AGENT_INBOX_TOKENS);
    } catch (error) {
      inboxCredentialsError = error instanceof Error ? error.message : String(error);
    }

    if (inboxCredentialsError) {
      checks.push({
        name: "inbox",
        status: "fail",
        detail: `enabled${enabledAdapters.length > 0 ? ` (adapters: ${enabledAdapters.join(", ")})` : ""} but AGENT_INBOX_TOKENS is invalid/missing: ${inboxCredentialsError}`,
      });
    } else {
      let health = "offline";
      if (!offline) {
        const probeHost =
          config.inbox.bind === "0.0.0.0" || config.inbox.bind === "::"
            ? "127.0.0.1"
            : config.inbox.bind;
        try {
          const res = await fetchImpl(`http://${probeHost}:${config.inbox.port}/healthz`, {
            signal: AbortSignal.timeout(2_000),
          });
          health = res.ok ? "listening" : `HTTP ${res.status}`;
        } catch {
          health = "not listening";
        }
      }
      checks.push({
        name: "inbox",
        status: "pass",
        detail: `${config.inbox.bind}:${config.inbox.port} (${health}; ${inboxCredentials.length} client(s)${adapterSummary})`,
      });
    }

    if (config.inbox.allow_query_token && !isLoopbackHost(config.inbox.bind)) {
      checks.push({
        name: "inbox:query_token",
        status: "warn",
        detail: `inbox.allow_query_token=true with non-loopback bind (${config.inbox.bind}) risks leaking ?token= secrets in proxy/access logs; prefer X-Gotify-Key header or bind to 127.0.0.1`,
      });
    }

    const hasOutboundChannel =
      config.channels.unharness.enabled ||
      config.channels.telegram.enabled ||
      config.channels.tell.enabled;
    if (config.inbox.budget.fail_open_high_urgency && !hasOutboundChannel) {
      checks.push({
        name: "inbox:fail_open",
        status: "warn",
        detail:
          "inbox.budget.fail_open_high_urgency=true but no outbound channel (unharness, telegram, or tell) is enabled to deliver fail-open alerts",
      });
    }

    if (enabledAdapters.length > 0) {
      const clientNames = new Set<string>([
        ...Object.keys(config.inbox.sources),
        ...inboxCredentials.map((c) => c.client),
      ]);
      const unrestrictedClients = [...clientNames].filter(
        (client) => resolveHostTrustProfile(config, client) !== "restricted",
      );
      if (unrestrictedClients.length > 0) {
        checks.push({
          name: "inbox:trust",
          status: "warn",
          detail: `webhook adapter(s) enabled (${enabledAdapters.join(", ")}) with non-restricted inbox client(s): ${unrestrictedClients.join(", ")} — set trust_profile: restricted for untrusted external webhook sources`,
        });
      } else if (clientNames.size > 0) {
        checks.push({
          name: "inbox:trust",
          status: "pass",
          detail: `all ${clientNames.size} webhook client(s) enforce trust_profile=restricted`,
        });
      }
    }
  } else {
    checks.push({ name: "inbox", status: "info", detail: "disabled" });
  }

  // 7. Optional integrations
  if (config.channels.tell.enabled) {
    const tellBin = Bun.which("tell");
    checks.push({
      name: "tell",
      status: tellBin ? "pass" : "warn",
      detail: tellBin
        ? "tell CLI found on PATH"
        : "channels.tell.enabled=true but `tell` not on PATH",
    });
  }

  if (config.herdr.enabled) {
    const herdrBin = Bun.which("herdr");
    const restrictedMachines = config.herdr.allowed_machines.filter(
      (m) => resolveHostTrustProfile(config, m) === "restricted",
    );
    const restrictedNote =
      restrictedMachines.length > 0 ? `, restricted=${restrictedMachines.join(",")}` : "";
    if (!herdrBin) {
      checks.push({ name: "herdr", status: "fail", detail: "enabled but `herdr` not on PATH" });
    } else if (config.herdr.allowed_roots.length === 0) {
      checks.push({
        name: "herdr",
        status: "warn",
        detail: `enabled with empty allowed_roots (write/open tools fail-closed${restrictedNote})`,
      });
    } else {
      checks.push({
        name: "herdr",
        status: "pass",
        detail: `CLI ready (session=${config.herdr.session}, ${config.herdr.allowed_roots.length} root(s)${restrictedNote})`,
      });
    }
  }

  if (platform !== "darwin") {
    checks.push({
      name: "macos",
      status: "info",
      detail: `disabled on non-macOS (${platform})`,
    });
  }

  const configuredVaultDir = config.notes.vault_dir.trim() || config.macos.notes_vault_dir.trim();
  const vaultDir = resolveNotesVaultDir(rootDir, config);
  if (vaultDir) {
    checks.push({
      name: "notes:vault",
      status: existsSync(vaultDir) ? "pass" : "warn",
      detail: existsSync(vaultDir) ? `${configuredVaultDir} exists` : `${vaultDir} not found`,
    });
  }

  if (platform === "darwin" && config.macos.imessage_read) {
    const chatDb = join(homedir(), "Library", "Messages", "chat.db");
    let readable = false;
    try {
      accessSync(chatDb, constants.R_OK);
      readable = true;
    } catch {
      readable = false;
    }
    checks.push({
      name: "macos:imessage",
      status: readable ? "pass" : "warn",
      detail: readable
        ? "chat.db readable"
        : "imessage_read=true but ~/Library/Messages/chat.db is not readable (needs Full Disk Access)",
    });
  }

  // 8. MCP servers
  const enabledMcpServers = Object.entries(config.mcp.servers).filter(([, srv]) => srv.enabled);
  if (enabledMcpServers.length > 0) {
    const authInspection = await inspectMcpAuthStore(stateDir);
    if (!authInspection.ok) {
      checks.push({
        name: "mcp:auth",
        status: "fail",
        detail: `invalid .state/mcp-auth.json: ${authInspection.error}`,
      });
    }
    const storedSummaries = authInspection.ok ? authInspection.summaries : new Map();

    for (const [serverName, srv] of enabledMcpServers) {
      const checkName = `mcp:${serverName}`;
      if (srv.allow_tools.length === 0) {
        checks.push({
          name: checkName,
          status: "warn",
          detail: `${srv.transport} enabled with empty allow_tools (fail-closed; skipped at startup)`,
        });
        continue;
      }

      const hostKey = (srv.host ?? serverName).trim().toLowerCase();
      const hostTrust = hostTrustProfiles.get(hostKey);
      const effectiveTrust =
        srv.trust_profile === "restricted" || hostTrust === "restricted"
          ? "restricted"
          : "standard";
      const approvalCount = srv.allow_tools.filter(
        (tool) => resolveMcpToolPolicy(serverName, srv, tool, hostTrust).tier === "approve",
      ).length;
      const hostTag = srv.host ? ` @ ${srv.host}` : "";
      const trustTag = effectiveTrust === "restricted" ? ", trust=restricted" : "";
      const delegationTag = srv.delegation ? `, rung=${srv.delegation}` : "";
      const lazyTag = srv.lazy ? ", lazy" : "";
      const toolsSummary = `${srv.allow_tools.length} allowed tool(s)${approvalCount > 0 ? `, ${approvalCount} approval-gated` : ""}${trustTag}${delegationTag}${lazyTag}${hostTag}`;
      const stored = storedSummaries.get(serverName);

      if (srv.transport === "stdio") {
        const bin = srv.command?.[0] ?? "";
        const binExists = bin
          ? bin.includes("/")
            ? existsSync(resolveLocalPath(rootDir, bin) ?? bin)
            : Boolean(Bun.which(bin))
          : false;
        const missingMapped = Object.entries(srv.env_map)
          .filter(([, sourceVar]) => !env[sourceVar]?.trim())
          .map(([, sourceVar]) => sourceVar);
        if (!binExists) {
          checks.push({
            name: checkName,
            status: "fail",
            detail: `stdio command "${bin}" not found (${toolsSummary})`,
          });
        } else if (missingMapped.length > 0) {
          checks.push({
            name: checkName,
            status: "warn",
            detail: `stdio ready, missing env_map var(s): ${missingMapped.join(", ")} (${toolsSummary})`,
          });
        } else {
          const envNote =
            stored?.type === "env" ? `; ${stored.envNames?.length ?? 0} stored secret var(s)` : "";
          checks.push({
            name: checkName,
            status: "pass",
            detail: `stdio ready (${toolsSummary}${envNote})`,
          });
        }
        continue;
      }

      // HTTP transport
      if (srv.auth.type === "none") {
        checks.push({
          name: checkName,
          status: "pass",
          detail: `http ready (auth=none; ${toolsSummary})`,
        });
      } else if (srv.auth.type === "bearer") {
        const hasEnv = Boolean(srv.auth.token_env && env[srv.auth.token_env]?.trim());
        const hasStored = stored?.type === "bearer";
        if (hasEnv || hasStored) {
          checks.push({
            name: checkName,
            status: "pass",
            detail: `http ready (auth=bearer via ${hasEnv ? srv.auth.token_env : ".state/mcp-auth.json"}; ${toolsSummary})`,
          });
        } else {
          const hint = srv.auth.token_env
            ? `set ${srv.auth.token_env} or run \`task mcp:login -- ${serverName}\``
            : `run \`task mcp:login -- ${serverName}\``;
          checks.push({
            name: checkName,
            status: "fail",
            detail: `http missing bearer token (${hint})`,
          });
        }
      } else if (srv.auth.type === "headers") {
        const storedHeaderSet = new Set(
          stored?.type === "headers" ? (stored.headerNames ?? []) : [],
        );
        const missing = Object.entries(srv.auth.header_envs)
          .filter(
            ([headerName, envVar]) => !env[envVar]?.trim() && !storedHeaderSet.has(headerName),
          )
          .map(([headerName, envVar]) => `${headerName} (${envVar})`);
        const totalConfigured = Object.keys(srv.auth.header_envs).length + storedHeaderSet.size;
        if (missing.length > 0) {
          checks.push({
            name: checkName,
            status: "fail",
            detail: `http missing auth header(s): ${missing.join(", ")}`,
          });
        } else if (totalConfigured === 0) {
          checks.push({
            name: checkName,
            status: "fail",
            detail: `http auth=headers has no headers configured (run \`task mcp:login -- ${serverName}\`)`,
          });
        } else {
          checks.push({
            name: checkName,
            status: "pass",
            detail: `http ready (auth=headers; ${toolsSummary})`,
          });
        }
      } else if (srv.auth.type === "oauth") {
        if (stored?.type !== "oauth") {
          checks.push({
            name: checkName,
            status: "fail",
            detail: `http OAuth not logged in (run \`task mcp:login -- ${serverName}\`)`,
          });
        } else if (stored.expiresAt !== undefined && stored.expiresAt <= Date.now()) {
          if (stored.hasRefreshToken) {
            checks.push({
              name: checkName,
              status: "warn",
              detail: `http OAuth access token expired (refresh token present; will auto-refresh; ${toolsSummary})`,
            });
          } else {
            checks.push({
              name: checkName,
              status: "fail",
              detail: `http OAuth token expired with no refresh token (run \`task mcp:login -- ${serverName}\`)`,
            });
          }
        } else {
          const mins =
            stored.expiresAt !== undefined
              ? Math.max(0, Math.round((stored.expiresAt - Date.now()) / 60_000))
              : null;
          checks.push({
            name: checkName,
            status: "pass",
            detail: `http ready (auth=oauth${mins !== null ? `, ~${mins}m left` : ""}; ${toolsSummary})`,
          });
        }
      }
    }
  }

  // 8b. Home Assistant
  if (config.home_assistant.enabled) {
    const tokenPresent = Boolean(env[config.home_assistant.token_env]?.trim());
    let origin = config.home_assistant.base_url;
    try {
      origin = new URL(config.home_assistant.base_url).origin;
    } catch {
      // Keep raw string if somehow invalid
    }
    const scopeDetail = `domains=${config.home_assistant.allowed_domains.length || "all"}, allow_services=${config.home_assistant.allow_services.length}`;
    if (!tokenPresent) {
      checks.push({
        name: "home_assistant",
        status: "fail",
        detail: `enabled (${origin}) but ${config.home_assistant.token_env} is missing in .env.local`,
      });
    } else {
      checks.push({
        name: "home_assistant",
        status: "pass",
        detail: `configured (${origin}; ${scopeDetail})`,
      });
    }
  }

  // 8c. Mealie integration (if enabled)
  if (config.mealie.enabled) {
    const baseUrl = config.mealie.base_url.trim();
    const hasToken = Boolean(env[config.mealie.token_env]?.trim());
    if (!baseUrl) {
      checks.push({
        name: "mealie",
        status: "fail",
        detail: "enabled but mealie.base_url (or MEALIE_BASE_URL) is not configured",
      });
    } else if (!hasToken) {
      checks.push({
        name: "mealie",
        status: "fail",
        detail: `enabled but ${config.mealie.token_env} is not set in .env.local`,
      });
    } else {
      checks.push({
        name: "mealie",
        status: "pass",
        detail: `ready (token via ${config.mealie.token_env}; mutations=${config.mealie.allow_mutations ? "approval-gated" : "disabled"})`,
      });
    }
  }

  // 8c2. SparkyFitness integration (if enabled)
  if (config.sparkyfitness.enabled) {
    const baseUrl = config.sparkyfitness.base_url.trim();
    const hasApiKey = Boolean(env[config.sparkyfitness.api_key_env]?.trim());
    if (!baseUrl) {
      checks.push({
        name: "sparkyfitness",
        status: "fail",
        detail: "enabled but sparkyfitness.base_url (or SPARKYFITNESS_BASE_URL) is not configured",
      });
    } else if (!hasApiKey) {
      checks.push({
        name: "sparkyfitness",
        status: "fail",
        detail: `enabled but ${config.sparkyfitness.api_key_env} is not set in .env.local`,
      });
    } else {
      checks.push({
        name: "sparkyfitness",
        status: "pass",
        detail: `ready (api key via ${config.sparkyfitness.api_key_env}; mutations=${config.sparkyfitness.allow_mutations ? "approval-gated" : "disabled"})`,
      });
    }
  }

  // 8d. Homelab infrastructure health (strictly read-only)
  if (config.homelab.enabled) {
    const enabledSubs: string[] = [];
    const warnings: string[] = [];

    for (const sub of ["docker", "scrutiny", "restic", "adguard"] as const) {
      const cfg = config.homelab[sub];
      if (!cfg.enabled) continue;
      enabledSubs.push(sub);
      if (cfg.token_env && !env[cfg.token_env]?.trim()) {
        warnings.push(`${sub}: ${cfg.token_env} not set`);
      }
    }
    if (config.homelab.adguard.enabled && !config.homelab.adguard.token_env) {
      const userEnv = config.homelab.adguard.username_env;
      const passEnv = config.homelab.adguard.password_env;
      const hasUser = Boolean(userEnv && env[userEnv]?.trim());
      const hasPass = Boolean(passEnv && env[passEnv]?.trim());
      if (hasUser !== hasPass) {
        warnings.push(`adguard: both ${userEnv} and ${passEnv} must be set for Basic Auth`);
      }
    }
    if (config.homelab.restic.enabled && config.homelab.restic.status_file.trim()) {
      if (!existsSync(config.homelab.restic.status_file.trim())) {
        warnings.push("restic: status_file does not exist yet");
      }
    }

    if (enabledSubs.length === 0) {
      checks.push({
        name: "homelab",
        status: "warn",
        detail: "enabled but no subsystems (docker, scrutiny, restic, adguard) are enabled",
      });
    } else if (warnings.length > 0) {
      checks.push({
        name: "homelab",
        status: "warn",
        detail: `subsystems=${enabledSubs.join(",")} (${warnings.join("; ")})`,
      });
    } else {
      checks.push({
        name: "homelab",
        status: "pass",
        detail: `configured (read-only; subsystems=${enabledSubs.join(",")})`,
      });
    }
  }

  // 8e. Personal GitHub integration (if enabled)
  if (config.github.enabled) {
    const hasScope =
      config.github.allowed_owners.length > 0 || config.github.allowed_repos.length > 0;
    const hasToken = Boolean(env[config.github.token_env]?.trim());
    if (!hasScope) {
      checks.push({
        name: "github",
        status: "fail",
        detail: "enabled but neither github.allowed_owners nor github.allowed_repos is configured",
      });
    } else if (!hasToken) {
      checks.push({
        name: "github",
        status: "fail",
        detail: `enabled but ${config.github.token_env} is not set in .env.local`,
      });
    } else {
      checks.push({
        name: "github",
        status: "pass",
        detail: `ready (token via ${config.github.token_env}; owners=${config.github.allowed_owners.length}, repos=${config.github.allowed_repos.length}, mutations=${config.github.allow_mutations ? "approval-gated" : "disabled"})`,
      });
    }
  }

  // 8f. Miniflux & Linkding reading-list integrations (strictly read-only)
  for (const [key, label] of [
    ["miniflux", "Miniflux"],
    ["linkding", "Linkding"],
  ] as const) {
    const cfg = config[key];
    if (!cfg.enabled) continue;
    const baseUrl = cfg.base_url.trim();
    const hasToken = Boolean(env[cfg.token_env]?.trim());
    if (!baseUrl) {
      checks.push({
        name: key,
        status: "fail",
        detail: `enabled but ${key}.base_url is not configured`,
      });
    } else if (!hasToken) {
      checks.push({
        name: key,
        status: "fail",
        detail: `enabled but ${cfg.token_env} is not set in .env.local`,
      });
    } else {
      checks.push({
        name: key,
        status: "pass",
        detail: `${label} ready (read-only; token via ${cfg.token_env})`,
      });
    }
  }

  // 8g. Media integration (Plex / Tautulli / Seerr)
  if (config.media.enabled) {
    const enabledSubs: string[] = [];
    const missingTokens: string[] = [];
    for (const sub of ["plex", "tautulli", "seerr"] as const) {
      const cfg = config.media[sub];
      if (!cfg.enabled) continue;
      enabledSubs.push(sub);
      if (!env[cfg.token_env]?.trim()) {
        missingTokens.push(`${sub}:${cfg.token_env}`);
      }
    }
    if (enabledSubs.length === 0) {
      checks.push({
        name: "media",
        status: "warn",
        detail: "enabled but no subsystems (plex, tautulli, seerr) are enabled",
      });
    } else if (missingTokens.length > 0) {
      checks.push({
        name: "media",
        status: "fail",
        detail: `enabled but missing tokens in .env.local: ${missingTokens.join(", ")}`,
      });
    } else {
      checks.push({
        name: "media",
        status: "pass",
        detail: `ready (subsystems=${enabledSubs.join(",")}; seerr_mutations=${config.media.seerr.allow_mutations ? "approval-gated" : "disabled"})`,
      });
    }
  }

  // 9. Service
  checks.push(checkLaunchdService(platform));

  return checks;
}

if (import.meta.main) {
  const args = new Set(process.argv.slice(2));
  const offline = args.has("--offline");
  const json = args.has("--json");

  const checks = await runDoctorChecks({ offline });
  const failures = checks.filter((c) => c.status === "fail").length;
  const warnings = checks.filter((c) => c.status === "warn").length;

  if (json) {
    process.stdout.write(
      `${JSON.stringify({ ok: failures === 0, failures, warnings, checks }, null, 2)}\n`,
    );
  } else {
    const pad = Math.max(...checks.map((c) => c.name.length), 10);
    for (const c of checks) {
      const badge = c.status.toUpperCase().padEnd(4);
      process.stdout.write(`${badge}  ${c.name.padEnd(pad)}  ${c.detail}\n`);
    }
    process.stdout.write(
      `\nSummary: ${failures === 0 ? "OK" : "FAIL"} (${checks.length} checks, ${failures} fail, ${warnings} warn)\n`,
    );
  }

  if (failures > 0) {
    process.exitCode = 1;
  }
}
