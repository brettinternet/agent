import { Database } from "bun:sqlite";
import { existsSync, lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  BROWSER_DOCTOR_BLOCKED_PROBES,
  isBrowserAllowedTool,
  isBrowserNavigationBlocked,
} from "./browser/policy.ts";
import { resolveLiveVoiceCredentials } from "./channels/live-voice.ts";
import { parseAllowedUsers } from "./channels/telegram.ts";
import { resolveAvailableTtsCatalog } from "./channels/tts.ts";
import {
  resolveAttentionRelayConfig,
  resolveAttentionWebhooksConfig,
} from "./channels/unharness.ts";
import { resolveAvailableSttCatalog } from "./channels/voice.ts";
import {
  type AgentConfig,
  collectHostTrustProfiles,
  isLoopbackHost,
  listHostTrustProfiles,
  loadConfig,
  resolveHostTrustProfile,
  resolveLocalPath,
} from "./config.ts";
import { AGENT_EXTENSIONS, runExtensionDoctorChecks } from "./extensions/registry.ts";
import type { AgentExtension } from "./extensions/types.ts";
import { isUnconstrainedAllowRule } from "./herdr/approval-rules.ts";
import { parseInboxTokens } from "./inbox/server.ts";
import { inspectMcpAuthStore, type McpAuthSummary } from "./mcp/auth.ts";
import { getMacosBridgeDescriptors, HttpMcpClient } from "./mcp/bridge.ts";
import { getMcpRemoteServers } from "./mcp/config.ts";
import { inspectMcpStateReadOnly } from "./mcp/descriptor-cache.ts";
import { createMcpRemoteExtensions } from "./mcp/extension.ts";
import {
  resolveCompactionModelSelection,
  resolveDeepModelSelection,
  resolveModelSelection,
  resolveTriageModelSelection,
} from "./models.ts";
import type { SandboxIsolationReport } from "./sandbox/isolation.ts";
import type { ToolGroupSizeStat } from "./tool-groups.ts";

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
  extensions?: readonly AgentExtension[];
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

  const unconstrained = config.supervision.autopilot.rules.filter(isUnconstrainedAllowRule);
  if (unconstrained.length > 0) {
    checks.push({
      name: "supervision:autopilot",
      status: "warn",
      detail: `allow rule(s) ${unconstrained.map((rule) => rule.id).join(", ")} constrain none of tool, command_prefix, or path_within`,
    });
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
    const primary = resolveModelSelection(env, config.models.primary);
    const { model, thinkingLevel } = primary;
    if (model.provider === "faux") {
      checks.push({
        name: "model",
        status: "warn",
        detail:
          "provider=faux (synthetic responses; set models.primary.provider in agent.local.yaml)",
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

    const deep = resolveDeepModelSelection(env, primary, config.models.deep);
    if (
      config.models.deep ||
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
      config.models.triage ||
      env.AGENT_TRIAGE_PROVIDER ||
      env.AGENT_TRIAGE_MODEL
    ) {
      const triage = resolveTriageModelSelection(env, primary, config.models.triage);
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
      config.models.compaction ||
      env.AGENT_COMPACTION_PROVIDER ||
      env.AGENT_COMPACTION_MODEL ||
      env.AGENT_COMPACTION_THINKING
    ) {
      const compaction = resolveCompactionModelSelection(env, primary, config.models.compaction);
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

  // 5. Telegram (optional fallback)
  const tgEnabled = config.channels.telegram.enabled;
  const tgToken = (env.TELEGRAM_BOT_TOKEN ?? "").trim();
  const tgUsers = parseAllowedUsers(env.TELEGRAM_ALLOWED_USERS);
  if (!tgEnabled) {
    const tokenFormatOk = /^\d+:.+/.test(tgToken);
    checks.push({
      name: "telegram",
      status: "info",
      detail:
        tgToken && tokenFormatOk && tgUsers.length > 0
          ? `disabled (credentials ready; ${tgUsers.length} allowed user(s))`
          : "disabled",
    });
  } else {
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
        status: "fail",
        detail:
          "TELEGRAM_BOT_TOKEN is set but TELEGRAM_ALLOWED_USERS has no numeric user IDs (fail-closed)",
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
  }

  // 5b. Unharness (usp/1)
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

  // 5c. Unharness Live Voice
  const liveVoice = config.channels.unharness.live_voice;
  if (liveVoice.enabled) {
    const resolved = resolveLiveVoiceCredentials(liveVoice, env);
    const transportList = resolved.transports.length > 0 ? resolved.transports.join(",") : "none";
    if (!config.channels.unharness.enabled) {
      checks.push({
        name: "unharness:live_voice",
        status: "warn",
        detail: `provider=${resolved.provider}; transports=${transportList}; channels.unharness is disabled`,
      });
    } else if (!resolved.ok) {
      checks.push({
        name: "unharness:live_voice",
        status: "warn",
        detail: `provider=${resolved.provider}; transports=${transportList}; credentials=unresolved (${resolved.reason ?? "missing credentials"})`,
      });
    } else {
      const credNote = resolved.envVar
        ? `credentials=resolved (${resolved.envVar})`
        : "credentials=none required (self_hosted)";
      const modelNote = resolved.catalog
        ? `; models=${resolved.catalog.models.length} (default=${resolved.catalog.defaultModel.id})`
        : "";
      checks.push({
        name: "unharness:live_voice",
        status: "pass",
        detail: `provider=${resolved.provider}; transports=${transportList}; ${credNote}${modelNote}`,
      });
    }
  } else if (config.channels.unharness.enabled) {
    checks.push({ name: "unharness:live_voice", status: "info", detail: "disabled" });
  }

  // 5d. Unharness Read Aloud TTS
  if (config.channels.unharness.enabled) {
    const ttsCfg = config.channels.unharness.tts;
    if (!ttsCfg.enabled) {
      checks.push({ name: "unharness:tts", status: "info", detail: "disabled" });
    } else {
      const catalog = resolveAvailableTtsCatalog(ttsCfg, env);
      if (!catalog) {
        checks.push({
          name: "unharness:tts",
          status: "info",
          detail: "enabled in config, but no OPENROUTER_API_KEY or OPENAI_API_KEY present",
        });
      } else {
        checks.push({
          name: "unharness:tts",
          status: "pass",
          detail: `default=${catalog.defaultModel} (voice=${catalog.defaultVoice}); ${catalog.entries.length} model(s) advertised`,
        });
      }
    }
  }

  // 5d-2. Unharness Attention Relay & Outbound Attention Webhooks (content-free doorbells)
  const relayCfg = config.channels.unharness.attention_relay;
  if (relayCfg.enabled) {
    const resolvedRelay = resolveAttentionRelayConfig(relayCfg, env);
    if (!config.channels.unharness.enabled) {
      checks.push({
        name: "unharness:attention_relay",
        status: "warn",
        detail: `auth=${relayCfg.auth_type}; channels.unharness is disabled`,
      });
    } else if (resolvedRelay.enabled && !resolvedRelay.ok) {
      checks.push({
        name: "unharness:attention_relay",
        status: "fail",
        detail: resolvedRelay.reason,
      });
    } else {
      checks.push({
        name: "unharness:attention_relay",
        status: "pass",
        detail: `POST /usp/v1/attention-relay (auth=${relayCfg.auth_type}; env=${relayCfg.secret_env})`,
      });
    }
  }

  const webhookEntries = config.channels.unharness.attention_webhooks;
  if (webhookEntries.length > 0) {
    const resolvedWebhooks = resolveAttentionWebhooksConfig(webhookEntries, env);
    if (!config.channels.unharness.enabled) {
      checks.push({
        name: "unharness:attention_webhooks",
        status: "warn",
        detail: `${webhookEntries.length} configured; channels.unharness is disabled`,
      });
    } else if (resolvedWebhooks.errors.length > 0) {
      checks.push({
        name: "unharness:attention_webhooks",
        status: "fail",
        detail: resolvedWebhooks.errors.join("; "),
      });
    } else {
      checks.push({
        name: "unharness:attention_webhooks",
        status: "pass",
        detail: `${resolvedWebhooks.webhooks.length} content-free webhook target(s) configured`,
      });
    }
  }

  // 5e. Voice STT (voice.stt)
  if (!config.voice.stt.enabled) {
    checks.push({ name: "voice:stt", status: "info", detail: "disabled" });
  } else {
    const catalog = resolveAvailableSttCatalog(config.voice.stt, { env });
    checks.push(
      catalog
        ? {
            name: "voice:stt",
            status: "pass",
            detail: `default=${catalog.defaultModel ?? "(none)"}; ${catalog.entries.length} model(s) advertised`,
          }
        : {
            name: "voice:stt",
            status: "info",
            detail:
              "enabled in config, but no local Whisper CLI or permitted cloud STT key is available",
          },
    );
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

  // 8. Registered AgentExtensions (built-in domains + remote MCP servers)
  const mcpServers = getMcpRemoteServers(config.extensions);
  const mcpExtensions = createMcpRemoteExtensions({
    servers: mcpServers,
    hostTrustProfiles,
  });
  const { descriptorSummaries: mcpDescriptorSummaries, schemaSnapshot } =
    inspectMcpStateReadOnly(stateDir);
  let mcpAuthSummaries: ReadonlyMap<string, McpAuthSummary> | undefined;
  if (mcpExtensions.length > 0) {
    const authInspection = await inspectMcpAuthStore(stateDir);
    if (!authInspection.ok) {
      checks.push({
        name: "mcp:auth",
        status: "fail",
        detail: `invalid .state/mcp-auth.json: ${authInspection.error}`,
      });
    }
    mcpAuthSummaries = authInspection.ok ? authInspection.summaries : new Map();
  }

  checks.push(
    ...(await runExtensionDoctorChecks(
      {
        config: config.extensions,
        fullConfig: config,
        env,
        rootDir,
        stateDir,
        platform,
        offline,
        fetchImpl: fetchImpl as typeof fetch,
        hostTrustProfiles,
        mcpAuthSummaries,
        mcpDescriptorSummaries,
      },
      [...(options.extensions ?? AGENT_EXTENSIONS), ...mcpExtensions],
    )),
  );

  // 8a. Tool schema footprint per tool group (from daemon snapshot + MCP descriptor cache)
  {
    const groupsById = new Map<string, ToolGroupSizeStat>();
    for (const g of schemaSnapshot?.groups ?? []) {
      groupsById.set(g.groupId, g);
    }
    for (const [serverName, srv] of Object.entries(mcpServers)) {
      if (!srv.enabled || srv.allow_tools.length === 0) continue;
      const groupId = `mcp_${serverName.toLowerCase().replace(/[^a-z0-9_]+/g, "_")}`;
      const cached = mcpDescriptorSummaries.get(serverName);
      if (cached) {
        groupsById.set(groupId, {
          groupId,
          toolCount: cached.descriptorCount,
          schemaChars: cached.schemaChars,
        });
      } else if (!groupsById.has(groupId) && srv.macos_bridge) {
        const macosDescs = getMacosBridgeDescriptors();
        let count = 0;
        let chars = 0;
        for (const name of new Set(srv.allow_tools)) {
          const desc = macosDescs.get(name);
          if (!desc) continue;
          count += 1;
          chars +=
            desc.name.length +
            (desc.description?.length ?? 0) +
            JSON.stringify(desc.inputSchema ?? {}).length;
        }
        if (count > 0) {
          groupsById.set(groupId, { groupId, toolCount: count, schemaChars: chars });
        }
      }
    }

    const groups = [...groupsById.values()];
    const warnThreshold = config.context.tool_schema_warn_chars;
    if (groups.length > 0) {
      const totalTools = groups.reduce((acc, g) => acc + g.toolCount, 0);
      const totalChars = groups.reduce((acc, g) => acc + g.schemaChars, 0);
      const exceeds = warnThreshold > 0 && totalChars > warnThreshold;
      const groupBreakdown = groups
        .map((g) => `${g.groupId}=${g.toolCount} (${g.schemaChars}c)`)
        .join(", ");
      checks.push({
        name: "tools:schemas",
        status: exceeds ? "warn" : "pass",
        detail: `${totalTools} tool(s), ${totalChars} schema chars (warn threshold: ${warnThreshold > 0 ? warnThreshold : "disabled"})${exceeds ? " — exceeds threshold" : ""}; ${groupBreakdown}`,
      });
    } else {
      checks.push({
        name: "tools:schemas",
        status: "info",
        detail: "no tool schema snapshot recorded yet (start daemon once to populate)",
      });
    }
  }

  // 8b. Compute sandbox sidecar isolation probes (inside-sidecar egress, state mounts, env secrets)
  for (const [serverName, srv] of Object.entries(getMcpRemoteServers(config.extensions))) {
    if (!srv.enabled || !srv.sandbox || srv.allow_tools.length === 0) continue;
    const sandboxCheckName = `sandbox:${serverName}`;
    if (offline) {
      checks.push({
        name: sandboxCheckName,
        status: "info",
        detail: "offline; skipped live sidecar isolation check",
      });
      continue;
    }
    const client = new HttpMcpClient(serverName, srv, { env, fetchImpl });
    try {
      await client.start();
      const raw = await client.callTool("check_isolation", {});
      const parsed = JSON.parse(raw) as Partial<SandboxIsolationReport>;
      const subChecks = Array.isArray(parsed.checks) ? parsed.checks : [];
      const required = ["egress", "state_mounts", "env_secrets", "inner_sandbox"] as const;
      const bySubName = new Map(subChecks.map((c) => [c.name, c]));
      const missingRequired = required.filter((name) => !bySubName.has(name));
      const failed = subChecks.filter((c) => !c.ok);

      if (parsed.ok === true && missingRequired.length === 0 && failed.length === 0) {
        const innerDetail = bySubName.get("inner_sandbox")?.detail ?? "inner sandbox active";
        checks.push({
          name: sandboxCheckName,
          status: "pass",
          detail: `isolated (uid=${parsed.uid ?? "?"}; no egress, no state mounts, no env secrets, no container socket; ${innerDetail})`,
        });
      } else {
        const reasons: string[] = [];
        if (missingRequired.length > 0) {
          reasons.push(`missing required check(s): ${missingRequired.join(", ")}`);
        }
        for (const item of failed) {
          reasons.push(`${item.name}: ${item.detail}`);
        }
        checks.push({
          name: sandboxCheckName,
          status: "fail",
          detail: `isolation check failed (${reasons.join("; ") || "unverified report"})`,
        });
      }
    } catch (error) {
      checks.push({
        name: sandboxCheckName,
        status: "fail",
        detail: `sidecar isolation probe failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      await client.close();
    }
  }

  // 8c. Browser sidecar egress-block probes (proves deny-private egress proxy from inside sidecar)
  for (const [serverName, srv] of Object.entries(getMcpRemoteServers(config.extensions))) {
    if (!srv.enabled || !srv.browser || srv.allow_tools.length === 0) continue;
    const browserCheckName = `browser:${serverName}`;
    const disallowed = srv.allow_tools.filter((tool) => !isBrowserAllowedTool(tool));
    if (disallowed.length > 0) {
      checks.push({
        name: browserCheckName,
        status: "fail",
        detail: `disallowed browser tool(s) in allow_tools: ${disallowed.join(", ")}`,
      });
      continue;
    }
    if (offline) {
      checks.push({
        name: browserCheckName,
        status: "info",
        detail: "offline; skipped live browser sidecar egress check",
      });
      continue;
    }
    const client = new HttpMcpClient(serverName, srv, { env, fetchImpl });
    try {
      const discovered = await client.start();
      const hasNavigate = discovered.some((t) => t.name === "browser_navigate");
      if (!hasNavigate) {
        checks.push({
          name: browserCheckName,
          status: "fail",
          detail: "sidecar did not expose browser_navigate tool",
        });
        continue;
      }

      const leaked: string[] = [];
      for (const probe of BROWSER_DOCTOR_BLOCKED_PROBES) {
        let blocked = false;
        try {
          const result = await client.callToolRaw("browser_navigate", { url: probe.url });
          blocked = isBrowserNavigationBlocked(result);
        } catch {
          blocked = true;
        }
        if (!blocked) {
          leaked.push(`${probe.label} (${probe.url})`);
        }
      }

      if (leaked.length === 0) {
        checks.push({
          name: browserCheckName,
          status: "pass",
          detail: `egress proxy verified from inside sidecar (${BROWSER_DOCTOR_BLOCKED_PROBES.length}/${BROWSER_DOCTOR_BLOCKED_PROBES.length} private targets blocked; ${srv.allow_tools.join(", ")})`,
        });
      } else {
        checks.push({
          name: browserCheckName,
          status: "fail",
          detail: `private egress NOT blocked from inside sidecar: ${leaked.join(", ")}`,
        });
      }
    } catch (error) {
      checks.push({
        name: browserCheckName,
        status: "fail",
        detail: `browser sidecar probe failed: ${error instanceof Error ? error.message : String(error)}`,
      });
    } finally {
      await client.close();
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
