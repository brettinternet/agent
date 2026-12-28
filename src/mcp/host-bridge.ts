import { Database } from "bun:sqlite";
import { chmod, lstat, mkdir, realpath, unlink } from "node:fs/promises";
import net from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { defineTool } from "@earendil-works/pi-durable";
import { createTellTools, TellNotifier } from "../channels/tell.ts";
import {
  type AgentConfig,
  collectHostTrustProfiles,
  collectRestrictedHosts,
  loadConfig,
  resolveLocalPath,
} from "../config.ts";
import { getExtensionConfig } from "../extensions/registry.ts";
import { HerdrClient } from "../herdr/client.ts";
import { herdrExtension } from "../herdr/extension.ts";
import { createHerdrTools } from "../herdr/tools.ts";
import {
  HerdrWatcher,
  mapHerdrWatchAlertToInboxEvent,
  type WatchAlertHandler,
} from "../herdr/watcher.ts";
import {
  BRIDGE_PROFILE_NAME_RE,
  type MacosBridgeProfileConfig,
  type MacosConfig,
  macosExtension,
} from "../macos/extension.ts";
import { notesExtension, resolveNotesVaultDir } from "../macos/notes-extension.ts";
import { NOTES_INDEX_FILE, NotesIndex } from "../macos/notes-index.ts";
import { bunCommandRunner, type CommandRunner } from "../macos/runner.ts";
import { createMacosTools } from "../macos/tools.ts";
import { buildPolicyLabelOverrides } from "../policy/labels.ts";
import { remindersExtension } from "../reminders-extension.ts";
import { createBacklogInspectTools } from "../repos/backlog-inspect.ts";
import { reposExtension } from "../repos/extension.ts";
import { createGitInspectTools } from "../repos/git-inspect.ts";
import { systemExtension } from "../system/extension.ts";
import { createSystemTools, type KeepAwakeHandle, type SystemController } from "../system/tools.ts";
import { createCalendarAgendaTool } from "../watch/calendar.ts";
import { calendarExtension } from "../watch/calendar-extension.ts";
import { watchExtension } from "../watch/extension.ts";
import { WatchStore } from "../watch/store.ts";
import { createWatchTools } from "../watch/tools.ts";

export const HOST_BRIDGE_TOOL_GROUPS = [
  "macos",
  "herdr",
  "watch",
  "tell",
  "repos",
  "system",
] as const;
export type HostBridgeToolGroup = (typeof HOST_BRIDGE_TOOL_GROUPS)[number];

const HOST_BRIDGE_GROUP_SET = new Set<string>(HOST_BRIDGE_TOOL_GROUPS);
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2024-11-05", "2025-03-26"]);
const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
const MAX_RPC_LINE_BYTES = 1024 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 64 * 1024;
const MAX_UNIX_SOCKET_PATH_BYTES = 103;
const DEFAULT_INBOX_TIMEOUT_MS = 10_000;
const DEFAULT_PRESENCE_INTERVAL_MS = 60_000;
const DEFAULT_PRESENCE_IDLE_SECONDS = 300;
const DEFAULT_PRESENCE_TTL_SECONDS = 180;
const IOREG_PROBE_TIMEOUT_MS = 3_000;

// biome-ignore lint/suspicious/noExplicitAny: heterogeneous pi-durable tool registrations
type AnyHostTool = ReturnType<typeof defineTool<any, any>>;

export interface JsonRpcErrorObject {
  code: number;
  message: string;
}

export interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface HerdrInboxForwarderOptions {
  /** Agent Inbox base URL or full `/v1/events` endpoint URL (http:// or https://). */
  url: string;
  /** Bearer token configured in `AGENT_INBOX_TOKENS` on the target Agent Inbox server. */
  token: string;
  /** Optional fetch implementation override for tests. */
  fetch?: typeof fetch;
  /** HTTP request timeout in milliseconds (default: 10000). */
  timeoutMs?: number;
  /** Optional clock override for idempotency keys. */
  now?: () => number;
  /** Optional concise error logger (never receives bearer tokens). */
  onError?: (message: string) => void;
}

export interface HostBridgeOptions {
  /** Explicitly allowlisted tool groups. Empty array fails closed (exposes 0 tools). */
  groups: readonly HostBridgeToolGroup[];
  /** Optional per-tool allowlist intersection within the enabled groups. */
  allowTools?: readonly string[] | null;
  /** Preloaded AgentConfig; when omitted, loads agent.yaml + agent.local.yaml from rootDir. */
  config?: AgentConfig;
  /** Workspace/config root directory (defaults to process.cwd()). */
  rootDir?: string;
  /** Environment variables used when loading config (defaults to process.env). */
  env?: Record<string, string | undefined>;
  /** Target platform override for macOS tool gating (defaults to process.platform). */
  platform?: NodeJS.Platform;
  /** Argv-only command runner override (defaults to bunCommandRunner). */
  runner?: CommandRunner;
  /** Optional `caffeinate` spawner override for `system_action` keep_awake (tests). */
  spawnKeepAwake?: (durationSeconds: number, onExit: () => void) => KeepAwakeHandle;
  /** Optional pre-opened SQLite database for WatchStore / HerdrWatcher. */
  db?: Database;
  /** Optional SQLite file path for WatchStore / HerdrWatcher (defaults to in-memory). */
  stateDbPath?: string | null;
  /** Optional override for macOS Messages chat.db path. */
  chatDbPath?: string;
  /** Optional Agent Inbox forwarder for persistent HerdrWatcher transitions. */
  herdrInbox?: HerdrInboxForwarderOptions | null;
  /** Optional herdr-core Unix socket override for HerdrClient / HerdrWatcher. */
  herdrSocketPath?: string;
  /** Optional remote Herdr polling interval override in milliseconds. */
  herdrRemotePollIntervalMs?: number;
  /** Start persistent HerdrWatcher on `bridge.start()` (defaults to true when `herdrInbox` is set). */
  startHerdrWatcher?: boolean;
  /** Periodically report macOS desk presence to `POST /v1/presence` (defaults to true on darwin when `herdrInbox` is set). */
  reportPresence?: boolean;
  /** Presence heartbeat interval in milliseconds (default: 60000). */
  presenceIntervalMs?: number;
  /** macOS HID idle seconds threshold before reporting `away` (default: 300). */
  presenceIdleSeconds?: number;
  /** Presence heartbeat TTL in seconds sent to `/v1/presence` (default: 180). */
  presenceTtlSeconds?: number;
  /** MCP serverInfo.name (default: "agent-host-mcp-bridge"). */
  serverName?: string;
  /** MCP serverInfo.version (default: "0.1.0"). */
  serverVersion?: string;
  /** Optional strict scoped macOS profile (exposes only scoped macOS tools, never personal/host groups). */
  macosProfile?: { readonly name: string; readonly config: MacosBridgeProfileConfig } | null;
}

export interface HostBridgeCliArgs {
  groups: HostBridgeToolGroup[];
  allowTools: string[] | null;
  profile: string | null;
  rootDir: string;
  stateDbPath: string | null;
  listenSocket: string | null;
  connectSocket: string | null;
  inboxUrl: string | null;
  inboxToken: string | null;
  watchHerdr: boolean;
  help: boolean;
}

export function resolveBridgeProfileSocketPath(
  primarySocketPath: string,
  profileName: string,
): string {
  if (!BRIDGE_PROFILE_NAME_RE.test(profileName)) {
    throw new Error(`Invalid bridge profile name: "${profileName}"`);
  }
  return join(dirname(resolve(primarySocketPath)), `host-mcp-bridge-${profileName}.sock`);
}

export interface HostMcpBridge {
  readonly groups: readonly HostBridgeToolGroup[];
  readonly toolNames: readonly string[];
  readonly herdrWatcher: HerdrWatcher | null;
  start(): Promise<void>;
  handleLine(line: string): Promise<JsonRpcResponse | null>;
  handleMessage(message: unknown): Promise<JsonRpcResponse | null>;
  close(): void;
}

export function parseHostBridgeGroups(input: string | readonly string[]): HostBridgeToolGroup[] {
  const rawTokens = Array.isArray(input) ? input : [input];
  const result: HostBridgeToolGroup[] = [];
  const seen = new Set<HostBridgeToolGroup>();

  for (const raw of rawTokens) {
    for (const part of raw.split(",")) {
      const normalized = part.trim().toLowerCase();
      if (!normalized) continue;
      if (!HOST_BRIDGE_GROUP_SET.has(normalized)) {
        throw new Error(
          `Unknown host MCP bridge tool group "${part.trim()}". Allowed groups: ${HOST_BRIDGE_TOOL_GROUPS.join(", ")}`,
        );
      }
      const group = normalized as HostBridgeToolGroup;
      if (!seen.has(group)) {
        seen.add(group);
        result.push(group);
      }
    }
  }
  return result;
}

export function parseHostBridgeCliArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): HostBridgeCliArgs {
  const rawGroups: string[] = [];
  let allowTools: string[] | null = null;
  let profile: string | null = null;
  let rootDir = process.cwd();
  let stateDbPath: string | null = null;
  let listenSocket: string | null = null;
  let connectSocket: string | null = null;
  let inboxUrl: string | null = null;
  let inboxToken: string | null = null;
  let watchHerdr = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      help = true;
    } else if ((arg === "--groups" || arg === "--group") && argv[i + 1] !== undefined) {
      rawGroups.push(argv[++i] ?? "");
    } else if (arg?.startsWith("--groups=")) {
      rawGroups.push(arg.slice("--groups=".length));
    } else if (arg?.startsWith("--group=")) {
      rawGroups.push(arg.slice("--group=".length));
    } else if (arg === "--allow-tools" && argv[i + 1] !== undefined) {
      const items = (argv[++i] ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      allowTools = [...(allowTools ?? []), ...items];
    } else if (arg?.startsWith("--allow-tools=")) {
      const items = arg
        .slice("--allow-tools=".length)
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      allowTools = [...(allowTools ?? []), ...items];
    } else if (arg === "--profile" && argv[i + 1] !== undefined) {
      profile = (argv[++i] ?? "").trim() || null;
    } else if (arg?.startsWith("--profile=")) {
      profile = arg.slice("--profile=".length).trim() || null;
    } else if (arg === "--root" && argv[i + 1] !== undefined) {
      rootDir = argv[++i] ?? rootDir;
    } else if (arg?.startsWith("--root=")) {
      rootDir = arg.slice("--root=".length);
    } else if (arg === "--state-db" && argv[i + 1] !== undefined) {
      stateDbPath = argv[++i] ?? null;
    } else if (arg?.startsWith("--state-db=")) {
      stateDbPath = arg.slice("--state-db=".length) || null;
    } else if (arg === "--listen-socket" && argv[i + 1] !== undefined) {
      listenSocket = (argv[++i] ?? "").trim() || null;
    } else if (arg?.startsWith("--listen-socket=")) {
      listenSocket = arg.slice("--listen-socket=".length).trim() || null;
    } else if (arg === "--connect-socket" && argv[i + 1] !== undefined) {
      connectSocket = (argv[++i] ?? "").trim() || null;
    } else if (arg?.startsWith("--connect-socket=")) {
      connectSocket = arg.slice("--connect-socket=".length).trim() || null;
    } else if (arg === "--inbox-url" && argv[i + 1] !== undefined) {
      inboxUrl = (argv[++i] ?? "").trim() || null;
    } else if (arg?.startsWith("--inbox-url=")) {
      inboxUrl = arg.slice("--inbox-url=".length).trim() || null;
    } else if (arg === "--inbox-token" && argv[i + 1] !== undefined) {
      inboxToken = (argv[++i] ?? "").trim() || null;
    } else if (arg?.startsWith("--inbox-token=")) {
      inboxToken = arg.slice("--inbox-token=".length).trim() || null;
    } else if (arg === "--watch-herdr") {
      watchHerdr = true;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (listenSocket && connectSocket) {
    throw new Error("--listen-socket and --connect-socket are mutually exclusive");
  }

  if (!listenSocket && !connectSocket && env.HOST_MCP_BRIDGE_SOCKET?.trim()) {
    listenSocket = env.HOST_MCP_BRIDGE_SOCKET.trim();
  }

  if (rawGroups.length === 0 && !connectSocket && env.HOST_MCP_BRIDGE_GROUPS?.trim()) {
    rawGroups.push(env.HOST_MCP_BRIDGE_GROUPS);
  }

  if (!inboxUrl && !connectSocket && env.HOST_MCP_BRIDGE_INBOX_URL?.trim()) {
    inboxUrl = env.HOST_MCP_BRIDGE_INBOX_URL.trim();
  }

  if (!inboxToken && !connectSocket && env.HOST_MCP_BRIDGE_INBOX_TOKEN?.trim()) {
    inboxToken = env.HOST_MCP_BRIDGE_INBOX_TOKEN.trim();
  }

  if (inboxUrl && !inboxToken && !help) {
    throw new Error(
      "HOST_MCP_BRIDGE_INBOX_TOKEN (or --inbox-token) is required when --inbox-url is configured",
    );
  }

  return {
    groups: connectSocket || profile ? [] : parseHostBridgeGroups(rawGroups),
    allowTools,
    profile,
    rootDir,
    stateDbPath,
    listenSocket,
    connectSocket,
    inboxUrl,
    inboxToken,
    watchHerdr: watchHerdr || Boolean(inboxUrl),
    help,
  };
}

function normalizeInboxEventsUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Agent Inbox URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Agent Inbox URL must use http:// or https:// (got ${parsed.protocol})`);
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  parsed.pathname = cleanPath.endsWith("/v1/events") ? cleanPath : `${cleanPath}/v1/events`;
  return parsed.toString();
}

export function normalizeInboxPresenceUrl(rawUrl: string): string {
  const eventsUrl = normalizeInboxEventsUrl(rawUrl);
  const parsed = new URL(eventsUrl);
  parsed.pathname = parsed.pathname.replace(/\/v1\/events$/, "/v1/presence");
  return parsed.toString();
}

export interface MacosDeskPresenceSample {
  readonly state: "active" | "away";
  readonly idle_seconds: number;
  readonly locked: boolean;
}

/**
 * Probes macOS desk presence using argv-only `ioreg` calls (`HIDIdleTime` + `IOConsoleLocked`).
 * Fails open to `away` if `ioreg` cannot be queried so away notifications are never suppressed.
 */
export async function probeMacosDeskPresence(
  runner: CommandRunner,
  idleThresholdSeconds = DEFAULT_PRESENCE_IDLE_SECONDS,
): Promise<MacosDeskPresenceSample> {
  const [hidRes, lockRes] = await Promise.all([
    runner
      .exec(["ioreg", "-r", "-c", "IOHIDSystem", "-d", "4", "-k", "HIDIdleTime"], {
        timeoutMs: IOREG_PROBE_TIMEOUT_MS,
        sanitizedEnv: true,
      })
      .catch(() => ({ exitCode: 1, stdout: "", stderr: "" })),
    runner
      .exec(["ioreg", "-n", "Root", "-d1", "-k", "IOConsoleLocked"], {
        timeoutMs: IOREG_PROBE_TIMEOUT_MS,
        sanitizedEnv: true,
      })
      .catch(() => ({ exitCode: 1, stdout: "", stderr: "" })),
  ]);

  const lockedMatch = /"IOConsoleLocked"\s*=\s*(Yes|No)/i.exec(lockRes.stdout);
  const locked = lockedMatch ? lockedMatch[1]?.toLowerCase() === "yes" : false;

  const hidMatch = /"HIDIdleTime"\s*=\s*(\d+)/.exec(hidRes.stdout);
  if (!hidMatch) {
    return { state: "away", idle_seconds: idleThresholdSeconds, locked };
  }
  const idleSeconds = Math.max(0, Math.floor(Number(hidMatch[1]) / 1_000_000_000));
  const state = locked || idleSeconds >= idleThresholdSeconds ? "away" : "active";
  return { state, idle_seconds: idleSeconds, locked };
}

/**
 * Creates a fail-closed alert handler that forwards HerdrWatcher state transitions
 * to an authenticated Agent Inbox endpoint (`POST /v1/events`).
 */
export function createHerdrInboxForwarder(options: HerdrInboxForwarderOptions): WatchAlertHandler {
  const endpoint = normalizeInboxEventsUrl(options.url);
  const token = options.token.trim();
  if (!token) {
    throw new Error("Agent Inbox bearer token must be non-empty");
  }
  const fetchImpl = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_INBOX_TIMEOUT_MS;
  const now = options.now ?? Date.now;
  const onError =
    options.onError ?? ((msg: string) => process.stderr.write(`[host-mcp-bridge] ${msg}\n`));

  return async (event) => {
    const { input: payload } = mapHerdrWatchAlertToInboxEvent(event, now());
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) {
        onError(`Herdr inbox forward rejected with HTTP ${response.status}`);
      }
    } catch (error) {
      onError(
        `Herdr inbox forward failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeRpcId(id: unknown): string | number | null {
  if (typeof id === "string" || typeof id === "number") return id;
  return null;
}

function formatError(id: string | number | null, code: number, message: string): JsonRpcResponse {
  return {
    jsonrpc: "2.0",
    id,
    error: { code, message },
  };
}

function boundToolContent(
  content: ReadonlyArray<{ type: string; text?: string }> | undefined,
): Array<{ type: "text"; text: string }> {
  const blocks: Array<{ type: "text"; text: string }> = [];
  let remaining = MAX_TOOL_OUTPUT_CHARS;

  for (const part of content ?? []) {
    if (part.type !== "text" || typeof part.text !== "string") continue;
    if (remaining <= 0) break;
    const text = part.text.length > remaining ? part.text.slice(0, remaining) : part.text;
    remaining -= text.length;
    blocks.push({ type: "text", text });
  }

  if (blocks.length === 0) {
    blocks.push({ type: "text", text: "{}" });
  }
  return blocks;
}

/**
 * Builds a narrow, fail-closed Host MCP Bridge exposing ONLY explicitly allowlisted
 * tool groups (`macos`, `herdr`, `watch`, `tell`, `repos`, `system`) while enforcing all
 * host containment invariants locally inside the bridge process.
 */
export function createHostMcpBridge(options: HostBridgeOptions): HostMcpBridge {
  const macosProfile = options.macosProfile ?? null;
  if (macosProfile && !BRIDGE_PROFILE_NAME_RE.test(macosProfile.name)) {
    throw new Error(`Invalid bridge profile name: "${macosProfile.name}"`);
  }
  const groups: HostBridgeToolGroup[] = macosProfile
    ? ["macos"]
    : parseHostBridgeGroups(options.groups);
  const selectedGroups = new Set<HostBridgeToolGroup>(groups);
  const rootDir = options.rootDir ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const isDarwin = platform === "darwin";
  const runner = options.runner ?? bunCommandRunner;
  const config = options.config ?? loadConfig(rootDir, options.env ?? process.env, { platform });

  const watchConfig = getExtensionConfig(config.extensions, watchExtension);
  const herdrConfig = getExtensionConfig(config.extensions, herdrExtension);
  const macosConfig = getExtensionConfig(config.extensions, macosExtension);
  const reposConfig = getExtensionConfig(config.extensions, reposExtension);
  const hostTrustProfiles = collectHostTrustProfiles(config);
  const restrictedHosts = collectRestrictedHosts(config);
  const localWatchPath = resolveLocalPath(rootDir, watchConfig.local_path);
  const deniedTools = new Set(config.policy.deny);
  const profileAllowTools = macosProfile?.config.allow_tools
    ? new Set(macosProfile.config.allow_tools.map((t) => t.trim()).filter(Boolean))
    : null;
  const explicitAllowTools =
    options.allowTools !== undefined && options.allowTools !== null
      ? new Set(options.allowTools.map((t) => t.trim()).filter(Boolean))
      : null;
  const allowToolsFilter =
    profileAllowTools && explicitAllowTools
      ? new Set([...profileAllowTools].filter((t) => explicitAllowTools.has(t)))
      : (profileAllowTools ?? explicitAllowTools);

  const herdrInboxHandler =
    !macosProfile && options.herdrInbox ? createHerdrInboxForwarder(options.herdrInbox) : undefined;
  const wantHerdrWatcher =
    !macosProfile &&
    herdrConfig.enabled &&
    (selectedGroups.has("herdr") ||
      Boolean(herdrInboxHandler) ||
      Boolean(options.startHerdrWatcher));
  const shouldStartHerdrWatcher =
    wantHerdrWatcher && (options.startHerdrWatcher ?? Boolean(herdrInboxHandler));

  const needsDb = selectedGroups.has("watch") || wantHerdrWatcher;
  let ownedDb: Database | null = null;
  let db: Database | null = options.db ?? null;
  if (needsDb && !db) {
    const dbPath = options.stateDbPath?.trim() || ":memory:";
    ownedDb = new Database(dbPath, { create: true });
    if (dbPath !== ":memory:") {
      ownedDb.exec(
        "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL",
      );
    }
    db = ownedDb;
  }

  // Shares the agent's owner-only Notes index file when the bridge state DB lives in the state dir;
  // scoped profiles use their own isolated Notes index file so personal and scoped notes never mix.
  const bridgeStateDbPath = options.stateDbPath?.trim();
  const notesIndexFile = macosProfile
    ? `notes-index-${macosProfile.name}.sqlite`
    : NOTES_INDEX_FILE;
  const notesIndex =
    bridgeStateDbPath && bridgeStateDbPath !== ":memory:"
      ? new NotesIndex(join(dirname(bridgeStateDbPath), notesIndexFile))
      : undefined;

  const candidateTools: AnyHostTool[] = [];

  if (selectedGroups.has("macos")) {
    if (macosProfile) {
      const profileCfg = macosProfile.config;
      const scopedMacosConfig: MacosConfig = {
        ...macosConfig,
        calendar: macosConfig.calendar && profileCfg.calendars.length > 0,
        reminders: macosConfig.reminders && profileCfg.reminder_lists.length > 0,
        notes:
          macosConfig.notes &&
          (profileCfg.notes_read_folders.length > 0 || profileCfg.notes_write_folders.length > 0),
        contacts: false,
        mail: false,
        imessage_read: false,
        imessage_send: false,
      };
      candidateTools.push(
        ...createMacosTools({
          config: scopedMacosConfig,
          platform,
          allowReminderLists: profileCfg.reminder_lists,
          allowCalendars: profileCfg.write_calendars,
          scopeCalendars: profileCfg.calendars,
          scopeWriteCalendars: profileCfg.write_calendars,
          scopeReminderLists: profileCfg.reminder_lists,
          notesVaultDir: null,
          notesReadFolders: profileCfg.notes_read_folders,
          notesWriteFolders: profileCfg.notes_write_folders,
          notesDefaultFolder: profileCfg.notes_default_folder,
          notesIndex,
          runner,
        }),
      );
      if (isDarwin && scopedMacosConfig.calendar) {
        candidateTools.push(
          ...createCalendarAgendaTool({
            macosCalendarEnabled: true,
            allowedCalendars: profileCfg.calendars,
            localWatchPath: null,
            pullSources: [],
            restrictedHosts,
            labelOverrides: buildPolicyLabelOverrides(config.policy),
            runner,
          }),
        );
      }
    } else {
      const notesVaultDir = resolveNotesVaultDir(rootDir, config.extensions);
      const notesCfg = getExtensionConfig(config.extensions, notesExtension);
      const remindersCfg = getExtensionConfig(config.extensions, remindersExtension);
      const calendarCfg = getExtensionConfig(config.extensions, calendarExtension);
      candidateTools.push(
        ...createMacosTools({
          config: macosConfig,
          platform,
          allowReminderLists: remindersCfg.allow_lists,
          allowCalendars: calendarCfg.allow_calendars,
          notesVaultDir,
          notesReadFolders: notesCfg.read_folders,
          notesWriteFolders: notesCfg.write_folders,
          notesDefaultFolder: notesCfg.default_folder,
          notesIndex,
          chatDbPath: options.chatDbPath,
          runner,
        }),
      );
    }
  }

  if (!macosProfile && (selectedGroups.has("macos") || selectedGroups.has("watch"))) {
    candidateTools.push(
      ...createCalendarAgendaTool({
        macosCalendarEnabled: selectedGroups.has("macos") && isDarwin && macosConfig.calendar,
        localWatchPath: selectedGroups.has("watch") ? localWatchPath : null,
        pullSources: selectedGroups.has("watch") ? watchConfig.pull_sources : [],
        restrictedHosts,
        labelOverrides: buildPolicyLabelOverrides(config.policy),
        runner,
      }),
    );
  }

  if (selectedGroups.has("watch") && db) {
    const watchStore = new WatchStore(db, {
      retentionDays: watchConfig.retention_days,
      restrictedRetentionDays: watchConfig.restricted_retention_days,
      restrictedHosts,
      localWatchPath,
    });
    candidateTools.push(...createWatchTools(watchStore));
  }

  let herdrWatcher: HerdrWatcher | null = null;
  if (wantHerdrWatcher && db) {
    const client = new HerdrClient(herdrConfig, runner, {
      hostTrustProfiles,
      socketPath: options.herdrSocketPath,
    });
    herdrWatcher = new HerdrWatcher(db, client, {
      ignoreFocused: herdrConfig.ignore_focused,
      autoWatchBlocked: herdrConfig.auto_watch_blocked,
      autoWatchDone: herdrConfig.auto_watch_done,
      autoWatchDwellMs: herdrConfig.auto_watch_dwell_seconds * 1000,
      autoWatchDoneMinWorkingMs: herdrConfig.auto_watch_done_min_working_seconds * 1000,
      onAlert: herdrInboxHandler,
      remotePollIntervalMs: options.herdrRemotePollIntervalMs,
    });
    if (selectedGroups.has("herdr")) {
      candidateTools.push(...createHerdrTools(client, herdrWatcher));
    }
  }

  if (selectedGroups.has("tell") && config.channels.tell.enabled) {
    const tell = new TellNotifier(config.channels.tell, runner);
    candidateTools.push(...createTellTools(tell));
  }

  if (selectedGroups.has("repos") && reposConfig.enabled) {
    const repoAllowedRoots =
      reposConfig.allowed_roots.length > 0 ? reposConfig.allowed_roots : herdrConfig.allowed_roots;
    candidateTools.push(
      ...createGitInspectTools(repoAllowedRoots, runner),
      ...createBacklogInspectTools(repoAllowedRoots, runner, {
        blBin: reposConfig.backlog_bin,
      }),
    );
  }

  // `system` serves system_info when extensions.system.enabled, plus system_action only when
  // allow_actions is also set. keep_awake runs `caffeinate -t <seconds>`, so the assertion stays
  // bounded even if the bridge exits; close() also stops it.
  let systemController: SystemController | null = null;
  const systemConfig = getExtensionConfig(config.extensions, systemExtension);
  if (selectedGroups.has("system") && systemConfig.enabled) {
    const systemTools = createSystemTools({
      config: systemConfig,
      rootDir,
      runner,
      platform,
      spawnKeepAwake: options.spawnKeepAwake,
    });
    systemController = systemTools.controller;
    candidateTools.push(...systemTools.tools);
  }

  const toolMap = new Map<string, AnyHostTool>();
  for (const tool of candidateTools) {
    if (deniedTools.has(tool.name)) continue;
    if (allowToolsFilter && !allowToolsFilter.has(tool.name)) continue;
    if (!toolMap.has(tool.name)) {
      toolMap.set(tool.name, tool);
    }
  }

  const serverName = options.serverName ?? "agent-host-mcp-bridge";
  const serverVersion = options.serverVersion ?? "0.1.0";
  let closed = false;

  async function handleMessage(message: unknown): Promise<JsonRpcResponse | null> {
    if (!isPlainObject(message)) {
      return formatError(null, -32600, "Invalid Request");
    }

    const hasId = Object.hasOwn(message, "id") && message.id !== undefined;
    const id = hasId ? normalizeRpcId(message.id) : null;

    if (message.jsonrpc !== "2.0" || typeof message.method !== "string" || !message.method) {
      return hasId ? formatError(id, -32600, "Invalid Request") : null;
    }

    const method = message.method;
    const params = message.params;

    // Notifications (no id) never receive a JSON-RPC response.
    if (!hasId) {
      return null;
    }

    if (closed) {
      return formatError(id, -32000, "Host MCP bridge is closed");
    }

    if (method === "initialize") {
      const requestedVersion =
        isPlainObject(params) && typeof params.protocolVersion === "string"
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion)
        ? requestedVersion
        : DEFAULT_PROTOCOL_VERSION;
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: {},
          },
          serverInfo: {
            name: serverName,
            version: serverVersion,
          },
        },
      };
    }

    if (method === "ping") {
      return { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      const tools = [...toolMap.values()].map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.parameters,
      }));
      return { jsonrpc: "2.0", id, result: { tools } };
    }

    if (method === "tools/call") {
      if (!isPlainObject(params) || typeof params.name !== "string" || !params.name.trim()) {
        return formatError(id, -32602, "Invalid params: tools/call requires a tool name");
      }
      const toolName = params.name.trim();
      const tool = toolMap.get(toolName);
      if (!tool) {
        return formatError(id, -32602, `Tool not found or not allowlisted: ${toolName}`);
      }

      const rawArgs = params.arguments === undefined ? {} : params.arguments;
      if (!isPlainObject(rawArgs)) {
        return formatError(
          id,
          -32602,
          `Invalid params: arguments for tool "${toolName}" must be an object`,
        );
      }

      let validatedArgs: unknown;
      try {
        validatedArgs = validateToolArguments(tool, {
          type: "toolCall",
          id: String(id ?? "0"),
          name: tool.name,
          arguments: rawArgs as never,
        });
      } catch (error) {
        return formatError(
          id,
          -32602,
          `Invalid arguments for tool "${toolName}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      try {
        const result = await tool.execute(validatedArgs, {} as never, {} as never);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: boundToolContent(result?.content),
            ...(result?.isError ? { isError: true } : {}),
          },
        };
      } catch (error) {
        const messageText = (error instanceof Error ? error.message : String(error)).slice(
          0,
          MAX_TOOL_OUTPUT_CHARS,
        );
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: messageText }],
            isError: true,
          },
        };
      }
    }

    return formatError(id, -32601, `Method not found: ${method}`);
  }

  async function handleLine(line: string): Promise<JsonRpcResponse | null> {
    const trimmed = line.trim();
    if (!trimmed) return null;
    if (Buffer.byteLength(trimmed, "utf8") > MAX_RPC_LINE_BYTES) {
      return formatError(null, -32600, `Request exceeds ${MAX_RPC_LINE_BYTES} byte limit`);
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return formatError(null, -32700, "Parse error");
    }
    return await handleMessage(parsed);
  }

  const shouldReportPresence =
    !macosProfile && Boolean(options.herdrInbox) && (options.reportPresence ?? isDarwin);
  const presenceEndpoint =
    shouldReportPresence && options.herdrInbox
      ? normalizeInboxPresenceUrl(options.herdrInbox.url)
      : null;
  const presenceToken = options.herdrInbox?.token.trim() ?? "";
  const presenceFetch = options.herdrInbox?.fetch ?? fetch;
  const presenceTimeoutMs = options.herdrInbox?.timeoutMs ?? DEFAULT_INBOX_TIMEOUT_MS;
  const presenceIntervalMs = Math.max(
    1_000,
    options.presenceIntervalMs ?? DEFAULT_PRESENCE_INTERVAL_MS,
  );
  const presenceIdleSeconds = Math.max(
    1,
    options.presenceIdleSeconds ?? DEFAULT_PRESENCE_IDLE_SECONDS,
  );
  const presenceTtlSeconds = Math.max(
    10,
    options.presenceTtlSeconds ?? DEFAULT_PRESENCE_TTL_SECONDS,
  );
  const presenceOnError =
    options.herdrInbox?.onError ??
    ((msg: string) => process.stderr.write(`[host-mcp-bridge] ${msg}\n`));
  let presenceTimer: ReturnType<typeof setInterval> | null = null;

  const sendPresenceHeartbeat = async (): Promise<void> => {
    if (closed || !presenceEndpoint || !presenceToken) return;
    try {
      const sample = await probeMacosDeskPresence(runner, presenceIdleSeconds);
      if (closed) return;
      const response = await presenceFetch(presenceEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${presenceToken}`,
        },
        body: JSON.stringify({
          state: sample.state,
          idle_seconds: sample.idle_seconds,
          locked: sample.locked,
          ttl_seconds: presenceTtlSeconds,
        }),
        signal: AbortSignal.timeout(presenceTimeoutMs),
      });
      if (!response.ok) {
        presenceOnError(`Presence heartbeat rejected with HTTP ${response.status}`);
      }
    } catch (error) {
      presenceOnError(
        `Presence heartbeat failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  };

  return {
    groups,
    toolNames: [...toolMap.keys()],
    herdrWatcher,
    async start() {
      if (closed) return;
      if (shouldStartHerdrWatcher && herdrWatcher) {
        await herdrWatcher.start();
      }
      if (shouldReportPresence && presenceEndpoint && !presenceTimer) {
        await sendPresenceHeartbeat();
        if (!closed) {
          presenceTimer = setInterval(() => {
            void sendPresenceHeartbeat();
          }, presenceIntervalMs);
          presenceTimer.unref?.();
        }
      }
    },
    handleLine,
    handleMessage,
    close() {
      if (closed) return;
      closed = true;
      if (presenceTimer) {
        clearInterval(presenceTimer);
        presenceTimer = null;
      }
      systemController?.dispose();
      notesIndex?.close();
      if (herdrWatcher) {
        try {
          herdrWatcher.stop();
        } catch {
          // Ignore watcher shutdown errors
        }
      }
      if (ownedDb) {
        try {
          ownedDb.close();
        } catch {
          // Ignore already-closed DB
        }
        ownedDb = null;
      }
    },
  };
}

export interface ServeStdioOptions {
  input?: ReadableStream<Uint8Array>;
  write?: (chunk: string) => void;
  signal?: AbortSignal;
}

/**
 * Runs the newline-delimited JSON-RPC 2.0 stdio loop until EOF or abort signal.
 * Closes the bridge cleanly on exit.
 */
export async function serveHostMcpBridge(
  bridge: HostMcpBridge,
  options: ServeStdioOptions = {},
): Promise<void> {
  const input = options.input ?? Bun.stdin.stream();
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));
  const reader = input.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let aborted = false;

  const onAbort = () => {
    aborted = true;
    void reader.cancel().catch(() => {});
  };

  if (options.signal) {
    if (options.signal.aborted) {
      onAbort();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  const processLine = async (line: string) => {
    const response = await bridge.handleLine(line);
    if (response && !aborted) {
      write(`${JSON.stringify(response)}\n`);
    }
  };

  try {
    await bridge.start();
    while (!aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      buffer += decoder.decode(value, { stream: true });

      // Prevent unbounded memory growth on a single newline-free chunk.
      if (buffer.indexOf("\n") === -1 && Buffer.byteLength(buffer, "utf8") > MAX_RPC_LINE_BYTES) {
        write(
          `${JSON.stringify(formatError(null, -32600, `Request exceeds ${MAX_RPC_LINE_BYTES} byte limit`))}\n`,
        );
        buffer = "";
        continue;
      }

      for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        await processLine(line);
        if (aborted) break;
      }
    }

    if (!aborted) {
      buffer += decoder.decode();
      if (buffer.trim().length > 0) {
        await processLine(buffer);
      }
    }
  } finally {
    if (options.signal) {
      options.signal.removeEventListener("abort", onAbort);
    }
    reader.releaseLock();
    bridge.close();
  }
}

async function assertCanonicalSocketParent(
  socketPath: string,
  createIfMissing: boolean,
): Promise<string> {
  const trimmed = socketPath.trim();
  if (!trimmed) {
    throw new Error("Socket path must be non-empty");
  }
  const resolvedSocket = resolve(trimmed);
  const name = basename(resolvedSocket);
  if (!name || name === "." || name === "..") {
    throw new Error(`Invalid socket path: "${socketPath}"`);
  }
  if (Buffer.byteLength(resolvedSocket, "utf8") > MAX_UNIX_SOCKET_PATH_BYTES) {
    throw new Error(
      `Socket path exceeds ${MAX_UNIX_SOCKET_PATH_BYTES}-byte Unix domain socket limit: "${resolvedSocket}"`,
    );
  }

  const parentDir = dirname(resolvedSocket);
  if (createIfMissing) {
    await mkdir(parentDir, { recursive: true, mode: 0o700 });
  }
  const parentInfo = await lstat(parentDir);
  const uid = process.getuid?.();
  if (
    !parentInfo.isDirectory() ||
    parentInfo.isSymbolicLink() ||
    (uid !== undefined && parentInfo.uid !== uid) ||
    (parentInfo.mode & 0o077) !== 0 ||
    (await realpath(parentDir)) !== parentDir
  ) {
    throw new Error(
      "Socket parent directory must be canonical, owner-only (0700), and not a symlink",
    );
  }
  return resolvedSocket;
}

function probeSocketActive(socketPath: string, timeoutMs = 500): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (active: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolvePromise(active);
    };
    const sock = net.createConnection({ path: socketPath });
    const timer = setTimeout(() => finish(false), timeoutMs);
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

async function safeUnlinkOwnedSocket(socketPath: string): Promise<void> {
  try {
    const st = await lstat(socketPath);
    const uid = process.getuid?.();
    if (!st.isSymbolicLink() && st.isSocket() && (uid === undefined || st.uid === uid)) {
      await unlink(socketPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }
}

export async function validateListenSocketPath(socketPath: string): Promise<string> {
  const canonicalSocket = await assertCanonicalSocketParent(socketPath, true);
  const uid = process.getuid?.();
  try {
    const st = await lstat(canonicalSocket);
    if (st.isSymbolicLink()) {
      throw new Error("Socket path must not be a symlink");
    }
    if (!st.isSocket()) {
      throw new Error("Socket path already exists and is not a Unix domain socket");
    }
    if (uid !== undefined && st.uid !== uid) {
      throw new Error("Existing socket is not owned by the current user");
    }
    if (await probeSocketActive(canonicalSocket)) {
      throw new Error(`Socket is already in use: ${canonicalSocket}`);
    }
    await unlink(canonicalSocket);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }
  return canonicalSocket;
}

export async function validateConnectSocketPath(socketPath: string): Promise<string> {
  const canonicalSocket = await assertCanonicalSocketParent(socketPath, false);
  const st = await lstat(canonicalSocket);
  const uid = process.getuid?.();
  if (st.isSymbolicLink()) {
    throw new Error("Socket path must not be a symlink");
  }
  if (!st.isSocket()) {
    throw new Error("Target path is not a Unix domain socket");
  }
  if (uid !== undefined && st.uid !== uid) {
    throw new Error("Socket is not owned by the current user");
  }
  if ((st.mode & 0o077) !== 0) {
    throw new Error("Socket must be owner-only (0600)");
  }
  return canonicalSocket;
}

export interface ServeSocketOptions {
  socketPath: string;
  signal?: AbortSignal;
}

export interface HostMcpSocketServer {
  readonly socketPath: string;
  readonly closed: Promise<void>;
  close(): Promise<void>;
}

/**
 * Serves a HostMcpBridge over an owner-only (0600) Unix domain socket in a canonical,
 * non-symlinked owner-only (0700) parent directory. Supports concurrent and sequential
 * JSON-RPC 2.0 clients and unlinks the socket cleanly on shutdown.
 */
export async function startHostMcpBridgeSocket(
  bridge: HostMcpBridge,
  options: ServeSocketOptions,
): Promise<HostMcpSocketServer> {
  const canonicalSocket = await validateListenSocketPath(options.socketPath);
  const activeSockets = new Set<net.Socket>();

  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    const decoder = new TextDecoder();
    let buffer = "";
    let chain = Promise.resolve();

    const enqueueLine = (line: string) => {
      chain = chain
        .then(async () => {
          if (socket.destroyed) return;
          const response = await bridge.handleLine(line);
          if (response && !socket.destroyed && socket.writable) {
            socket.write(`${JSON.stringify(response)}\n`);
          }
        })
        .catch(() => {
          if (!socket.destroyed) socket.destroy();
        });
    };

    socket.on("data", (chunk) => {
      buffer += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
      if (buffer.indexOf("\n") === -1 && Buffer.byteLength(buffer, "utf8") > MAX_RPC_LINE_BYTES) {
        if (!socket.destroyed && socket.writable) {
          socket.write(
            `${JSON.stringify(formatError(null, -32600, `Request exceeds ${MAX_RPC_LINE_BYTES} byte limit`))}\n`,
          );
        }
        buffer = "";
        return;
      }
      for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        enqueueLine(line);
      }
    });

    socket.on("end", () => {
      buffer += decoder.decode();
      if (buffer.trim().length > 0) {
        enqueueLine(buffer);
        buffer = "";
      }
      void chain.finally(() => {
        if (!socket.destroyed) socket.end();
      });
    });

    socket.on("error", () => {
      activeSockets.delete(socket);
    });

    socket.on("close", () => {
      activeSockets.delete(socket);
    });
  });

  const prevUmask = process.umask(0o177);
  try {
    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolveListen();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(canonicalSocket);
    });
  } finally {
    process.umask(prevUmask);
  }

  try {
    await chmod(canonicalSocket, 0o600);
    await bridge.start();
  } catch (error) {
    server.close();
    bridge.close();
    await safeUnlinkOwnedSocket(canonicalSocket).catch(() => {});
    throw error;
  }

  let resolveClosed!: () => void;
  const closed = new Promise<void>((resolvePromise) => {
    resolveClosed = resolvePromise;
  });

  let closingPromise: Promise<void> | null = null;
  const onAbort = () => {
    void close();
  };

  const close = (): Promise<void> => {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      if (options.signal) {
        options.signal.removeEventListener("abort", onAbort);
      }
      for (const sock of activeSockets) {
        sock.destroy();
      }
      activeSockets.clear();
      await new Promise<void>((resolveServerClose) => {
        server.close(() => resolveServerClose());
      });
      bridge.close();
      await safeUnlinkOwnedSocket(canonicalSocket).catch(() => {});
      resolveClosed();
    })();
    return closingPromise;
  };

  if (options.signal) {
    if (options.signal.aborted) {
      await close();
    } else {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }
  }

  return {
    socketPath: canonicalSocket,
    closed,
    close,
  };
}

export interface ProxyStdioToSocketOptions {
  socketPath: string;
  input?: ReadableStream<Uint8Array>;
  write?: (chunk: string) => void;
  signal?: AbortSignal;
}

/**
 * Proxies newline-delimited JSON-RPC 2.0 traffic bidirectionally between stdio and a
 * validated owner-only (0600) Host MCP Bridge Unix domain socket (for SSH forced commands).
 */
export async function proxyStdioToSocket(options: ProxyStdioToSocketOptions): Promise<void> {
  const canonicalSocket = await validateConnectSocketPath(options.socketPath);
  const input = options.input ?? Bun.stdin.stream();
  const write = options.write ?? ((chunk: string) => process.stdout.write(chunk));

  const socket = net.createConnection({ path: canonicalSocket });
  await new Promise<void>((resolveConnect, rejectConnect) => {
    const onError = (err: Error) => {
      socket.off("connect", onConnect);
      rejectConnect(err);
    };
    const onConnect = () => {
      socket.off("error", onError);
      resolveConnect();
    };
    socket.once("error", onError);
    socket.once("connect", onConnect);
  });

  const reader = input.getReader();
  const stdinDecoder = new TextDecoder();
  const socketDecoder = new TextDecoder();
  let stdinBuffer = "";
  let socketBuffer = "";
  let done = false;

  let resolveSocketClosed!: () => void;
  const socketClosed = new Promise<void>((resolvePromise) => {
    resolveSocketClosed = resolvePromise;
  });

  const stopAll = () => {
    if (done) return;
    done = true;
    void reader.cancel().catch(() => {});
    if (!socket.destroyed) socket.destroy();
    resolveSocketClosed();
  };

  socket.on("data", (chunk) => {
    if (done) return;
    socketBuffer +=
      typeof chunk === "string" ? chunk : socketDecoder.decode(chunk, { stream: true });
    for (let nl = socketBuffer.indexOf("\n"); nl !== -1; nl = socketBuffer.indexOf("\n")) {
      const line = socketBuffer.slice(0, nl);
      socketBuffer = socketBuffer.slice(nl + 1);
      write(`${line}\n`);
    }
  });

  socket.on("end", () => {
    socketBuffer += socketDecoder.decode();
    if (socketBuffer.length > 0 && !done) {
      write(socketBuffer.endsWith("\n") ? socketBuffer : `${socketBuffer}\n`);
      socketBuffer = "";
    }
  });

  socket.on("error", () => {
    stopAll();
  });

  socket.on("close", () => {
    done = true;
    void reader.cancel().catch(() => {});
    resolveSocketClosed();
  });

  if (options.signal) {
    if (options.signal.aborted) {
      stopAll();
    } else {
      options.signal.addEventListener("abort", stopAll, { once: true });
    }
  }

  try {
    while (!done) {
      const { done: eof, value } = await reader.read();
      if (eof) break;
      if (!value) continue;
      stdinBuffer += stdinDecoder.decode(value, { stream: true });

      if (
        stdinBuffer.indexOf("\n") === -1 &&
        Buffer.byteLength(stdinBuffer, "utf8") > MAX_RPC_LINE_BYTES
      ) {
        write(
          `${JSON.stringify(formatError(null, -32600, `Request exceeds ${MAX_RPC_LINE_BYTES} byte limit`))}\n`,
        );
        stdinBuffer = "";
        continue;
      }

      for (let nl = stdinBuffer.indexOf("\n"); nl !== -1; nl = stdinBuffer.indexOf("\n")) {
        const line = stdinBuffer.slice(0, nl);
        stdinBuffer = stdinBuffer.slice(nl + 1);
        if (!socket.destroyed && socket.writable) {
          socket.write(`${line}\n`);
        }
      }
    }

    if (!done) {
      stdinBuffer += stdinDecoder.decode();
      if (stdinBuffer.trim().length > 0 && !socket.destroyed && socket.writable) {
        socket.write(`${stdinBuffer}\n`);
      }
      if (!socket.destroyed) {
        socket.end();
      }
      await socketClosed;
    }
  } finally {
    if (options.signal) {
      options.signal.removeEventListener("abort", stopAll);
    }
    reader.releaseLock();
    if (!socket.destroyed) socket.destroy();
  }
}
