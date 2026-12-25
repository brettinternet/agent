import {
  arch,
  cpus,
  freemem,
  loadavg,
  platform as osPlatform,
  uptime as osUptime,
  release,
  totalmem,
} from "node:os";
import { basename } from "node:path";
import { StringEnum, Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import type { TrustProfile } from "../config-primitives.ts";
import { runDoctorChecks } from "../doctor.ts";
import { extractFirstSafeUrl, redactInboxText } from "../inbox/store.ts";
import { redactLogText } from "../logs.ts";
import { brokeredCommandRunner, type CommandRunner, runJxa } from "../macos/runner.ts";
import type { ToolSchemaSizeReport } from "../tool-groups.ts";
import type { SystemConfig } from "./extension.ts";

const DEFAULT_TIMEOUT_MS = 8_000;
const SLOW_TIMEOUT_MS = 15_000;
const MAX_CAPTURE_BYTES = 512 * 1024;
const MAX_OUTPUT_CHARS = 8_000;
const MAX_CACHE_ENTRIES = 64;

const SHORT_CACHE_TTL_MS = 60_000;
const LONG_CACHE_TTL_MS = 5 * 60_000;

export const SYSTEM_INFO_ACTIONS = [
  "system_pressure",
  "battery",
  "battery_health",
  "uptime",
  "os_version",
  "cpu_summary",
  "memory_summary",
  "memory_pressure",
  "thermal_pressure",
  "disk_space",
  "power_settings",
  "power_assertions",
  "display_summary",
  "bluetooth_battery",
  "audio_status",
  "top_processes",
  "network_status",
  "listening_ports",
  "runtime_versions",
  "developer_tools",
  "outdated_packages",
  "launchd_services",
  "service_health",
  "service_config",
  "inbox_recent",
] as const;

export type SystemInfoAction = (typeof SYSTEM_INFO_ACTIONS)[number];

export const SYSTEM_MUTATION_ACTIONS = [
  "keep_awake",
  "cancel_keep_awake",
  "sleep_display",
  "service_restart",
  "audio_set",
] as const;

export type SystemMutationAction = (typeof SYSTEM_MUTATION_ACTIONS)[number];

export interface SystemInfoInput {
  action: SystemInfoAction;
  sort_by?: "cpu" | "memory";
  limit?: number;
}

export interface SystemActionInput {
  action: SystemMutationAction;
  duration_minutes?: number;
  label?: string;
  volume?: number;
  muted?: boolean;
}

export interface KeepAwakeHandle {
  readonly pid: number | null;
  readonly startedAt: number;
  readonly expiresAt: number;
  stop(): void;
}

export interface ServiceConfigSummary {
  version?: { gitSha: string | null };
  model: { provider: string; modelId: string; thinking: string };
  deepModel: { provider: string; modelId: string; thinking: string };
  tools: {
    coreTools: readonly string[];
    groups: readonly string[];
    groupTools?: Readonly<Record<string, readonly string[]>>;
    schemaReport?: ToolSchemaSizeReport;
  };
  context: { maxTokens: number; keepRecentTokens: number; idleResetHours: number };
  memory: { coreFiles: readonly string[]; maxCoreChars: number };
  policy: {
    deny: readonly string[];
    approve: readonly string[];
    allowReminderLists?: readonly string[];
    allowCalendars?: readonly string[];
  };
  hostTrustProfiles?: ReadonlyArray<{
    host: string;
    trustProfile: TrustProfile;
    sources?: readonly string[];
  }>;
  channels: {
    telegram: boolean;
    telegramVoice: boolean;
    telegramMedia: boolean;
    tell: boolean;
    unharness?: boolean;
  };
  integrations: {
    macos: {
      calendar: boolean;
      reminders: boolean;
      contacts: boolean;
      notes: boolean;
      mail: boolean;
      imessageRead: boolean;
      imessageSend: boolean;
      notesVault: boolean;
    };
    reminders?: { allowLists: readonly string[] };
    notes?: {
      vaultConfigured: boolean;
      readFolders: readonly string[];
      writeFolders: readonly string[];
      defaultFolder: string;
    };
    calendar?: { allowCalendars: readonly string[] };
    watch: {
      localEnabled: boolean;
      ingestEnabled: boolean;
      pullSourceCount: number;
      retentionDays: number;
      restrictedRetentionDays?: number;
    };
    herdr: {
      enabled: boolean;
      defaultKind: string;
      defaultWorktree: boolean;
      ignoreFocused: boolean;
      allowedKinds: readonly string[];
      allowedMachineCount: number;
      restrictedReadRootCount?: number;
    };
    repos: {
      enabled: boolean;
      allowedRootCount: number;
      selfRepoPath: string | null;
    };
    web: { searchEnabled: boolean; fetchEnabled: boolean };
    mealie?: { enabled: boolean; allowMutations: boolean; configured: boolean };
    sparkyfitness?: { enabled: boolean; allowMutations: boolean; configured: boolean };
    github?: {
      enabled: boolean;
      allowMutations: boolean;
      allowedOwnerCount: number;
      allowedRepoCount: number;
    };
    inbox: {
      enabled: boolean;
      retentionDays: number;
      triageEnabled?: boolean;
      digest?: { enabled: boolean; schedule: string };
      budget?: {
        maxPerSourcePerHour: number;
        maxTotalPerDay: number;
        failOpenHighUrgency: boolean;
      };
      sources?: ReadonlyArray<{
        client: string;
        mode: string;
        minUrgency?: string;
        cooldownSeconds?: number;
        flapDebounceSeconds?: number;
        deskDwellSeconds?: number;
        quietHours?: string;
      }>;
    };
    system: {
      enabled: boolean;
      allowActions: boolean;
      outdatedPackages: boolean;
      allowedLaunchdLabels: readonly string[];
    };
    homeAssistant?: {
      enabled: boolean;
      allowedDomainsCount: number;
      allowServicesCount: number;
    };
    homelab?: {
      enabled: boolean;
      enabledSubsystems: readonly string[];
    };
    mcpServers: ReadonlyArray<{
      name: string;
      host?: string;
      trustProfile?: TrustProfile;
      delegation?: string;
      macosBridge?: boolean;
      lazy?: boolean;
      transport?: "stdio" | "http";
      authType?: string;
      allowTools: readonly string[];
      missingTools?: readonly string[];
      approveTools?: readonly string[];
      autoAllowTools?: readonly string[];
      requireApproval: readonly string[];
    }>;
  };
}

export interface InboxRecentEventSummary {
  id: string;
  client: string;
  kind: string;
  urgency: string;
  status: string;
  createdAt: number;
  summary: string;
  details: string | null;
  decisionNote: string | null;
}

export interface InboxRecentFeedbackSummary {
  messageId: string;
  rating: "up" | "down";
  note: string | null;
  inboxClient: string | null;
  messageExcerpt: string | null;
  updatedAt: number;
}

export interface InboxRecentSnapshot {
  events: readonly InboxRecentEventSummary[];
  feedback: readonly InboxRecentFeedbackSummary[];
}

export interface SystemToolsOptions {
  config: SystemConfig;
  rootDir: string;
  runner?: CommandRunner;
  platform?: NodeJS.Platform;
  which?: (name: string) => string | null;
  now?: () => number;
  getServiceMeta?: () => Promise<{
    pendingApprovals: number;
    activeDeepJobs: number;
    activeSchedules?: number;
  }>;
  getServiceConfig?: () => ServiceConfigSummary;
  getInboxRecent?: (limit: number) => InboxRecentSnapshot;
  spawnKeepAwake?: (durationSeconds: number, onExit: () => void) => KeepAwakeHandle;
}

const JXA_AUDIO_STATUS = `
function run() {
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  const s = app.getVolumeSettings();
  return JSON.stringify({
    output_volume: s.outputVolume,
    output_muted: Boolean(s.outputMuted),
    alert_volume: s.alertVolume,
    input_volume: s.inputVolume,
  });
}
`;

const JXA_AUDIO_SET = `
function run(argv) {
  const req = JSON.parse(argv[0]);
  const app = Application.currentApplication();
  app.includeStandardAdditions = true;
  const opts = {};
  if (typeof req.volume === "number") opts.outputVolume = req.volume;
  if (typeof req.muted === "boolean") opts.outputMuted = req.muted;
  app.setVolume(null, opts);
  const s = app.getVolumeSettings();
  return JSON.stringify({
    output_volume: s.outputVolume,
    output_muted: Boolean(s.outputMuted),
  });
}
`;

const CACHE_TTL_BY_ACTION: Partial<Record<SystemInfoAction, number>> = {
  battery_health: SHORT_CACHE_TTL_MS,
  display_summary: SHORT_CACHE_TTL_MS,
  bluetooth_battery: SHORT_CACHE_TTL_MS,
  power_settings: SHORT_CACHE_TTL_MS,
  os_version: LONG_CACHE_TTL_MS,
  cpu_summary: LONG_CACHE_TTL_MS,
  developer_tools: LONG_CACHE_TTL_MS,
  runtime_versions: LONG_CACHE_TTL_MS,
  outdated_packages: LONG_CACHE_TTL_MS,
};

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "unknown";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

function truncateSystemOutput(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  const redacted = redactLogText(text.trimEnd());
  if (!redacted) return "(no output)";
  if (redacted.length <= maxChars) return redacted;
  const sliced = redacted.slice(0, maxChars);
  const lastNl = sliced.lastIndexOf("\n");
  const head = lastNl > maxChars * 0.6 ? sliced.slice(0, lastNl) : sliced;
  return `${head}\n\n[Truncated to ${head.length} of ${redacted.length} chars]`;
}

function asObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseJsonObject(output: string, action: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(output);
    const obj = asObject(parsed);
    if (obj) return obj;
  } catch {
    // Handled below.
  }
  throw new Error(`${action} returned malformed JSON`);
}

export function buildKeepAwakeArgv(durationSeconds: number): string[] {
  // Keep system, idle, and disk awake (-ims) without -d/-u so displays stay dark and sleep normally.
  return ["/usr/bin/caffeinate", "-ims", "-t", String(durationSeconds)];
}

function defaultSpawnKeepAwake(durationSeconds: number, onExit: () => void): KeepAwakeHandle {
  const startedAt = Date.now();
  const expiresAt = startedAt + durationSeconds * 1000;
  const proc = Bun.spawn(buildKeepAwakeArgv(durationSeconds), {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: { PATH: "/usr/bin:/bin", HOME: "/var/empty" },
  });
  void proc.exited.then(() => onExit());
  return {
    pid: proc.pid ?? null,
    startedAt,
    expiresAt,
    stop() {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Already exited.
      }
    },
  };
}

/** Owns daemon-scoped system state (active keep-awake process and short TTL probe cache). */
export class SystemController {
  private keepAwake: KeepAwakeHandle | null = null;
  private readonly cache = new Map<string, { value: string; expiresAt: number }>();

  getKeepAwakeStatus(now = Date.now()): { active: boolean; remainingMinutes: number } {
    if (!this.keepAwake || this.keepAwake.expiresAt <= now) {
      this.keepAwake = null;
      return { active: false, remainingMinutes: 0 };
    }
    return {
      active: true,
      remainingMinutes: Math.max(1, Math.ceil((this.keepAwake.expiresAt - now) / 60_000)),
    };
  }

  startKeepAwake(
    durationMinutes: number,
    spawnImpl: (
      durationSeconds: number,
      onExit: () => void,
    ) => KeepAwakeHandle = defaultSpawnKeepAwake,
  ): { durationMinutes: number; expiresIso: string } {
    this.stopKeepAwake();
    const durationSeconds = durationMinutes * 60;
    const handle = spawnImpl(durationSeconds, () => {
      if (this.keepAwake === handle) this.keepAwake = null;
    });
    this.keepAwake = handle;
    return { durationMinutes, expiresIso: new Date(handle.expiresAt).toISOString() };
  }

  stopKeepAwake(): boolean {
    if (!this.keepAwake) return false;
    const prev = this.keepAwake;
    this.keepAwake = null;
    prev.stop();
    return true;
  }

  getCached(key: string, now: number): string | null {
    const hit = this.cache.get(key);
    if (!hit) return null;
    if (hit.expiresAt <= now) {
      this.cache.delete(key);
      return null;
    }
    return hit.value;
  }

  setCached(key: string, value: string, ttlMs: number, now: number): void {
    if (ttlMs <= 0) return;
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(key, { value, expiresAt: now + ttlMs });
  }

  clearCache(): void {
    this.cache.clear();
  }

  dispose(): void {
    this.stopKeepAwake();
    this.cache.clear();
  }
}

async function execFixed(
  runner: CommandRunner,
  argv: readonly string[],
  action: string,
  options: { timeoutMs?: number; preserveUserEnv?: boolean } = {},
): Promise<string> {
  const result = await runner.exec(argv, {
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    maxOutputBytes: MAX_CAPTURE_BYTES,
    sanitizedEnv: true,
    preserveUserEnv: options.preserveUserEnv,
  });
  if (result.exitCode !== 0) {
    const detail =
      result.stderr.trim() ||
      result.stdout.trim() ||
      `${action} exited with code ${result.exitCode}`;
    throw new Error(detail.slice(0, 300));
  }
  return result.stdout;
}

export function formatBatteryHealth(output: string): string {
  const entries = parseJsonObject(output, "battery_health").SPPowerDataType;
  if (!Array.isArray(entries)) throw new Error("battery_health data is unavailable");
  const battery = entries
    .map(asObject)
    .find((entry) => asObject(entry?.sppower_battery_health_info));
  const health = asObject(battery?.sppower_battery_health_info);
  const charge = asObject(battery?.sppower_battery_charge_info);
  if (!health) throw new Error("No internal battery reported");
  return [
    `Condition: ${String(health.sppower_battery_health ?? "unknown")}`,
    `Maximum capacity: ${String(health.sppower_battery_health_maximum_capacity ?? "unknown")}`,
    `Cycle count: ${String(health.sppower_battery_cycle_count ?? "unknown")}`,
    `Charge: ${String(charge?.sppower_battery_state_of_charge ?? "unknown")}%`,
    `Charging: ${charge?.sppower_battery_is_charging === "TRUE" ? "yes" : "no"}`,
  ].join("\n");
}

export function formatMemorySummary(vmOutput: string, memoryBytes: number, swap: string): string {
  const pageSize = Number(/page size of (\d+) bytes/.exec(vmOutput)?.[1] ?? 4096);
  const pages = (name: string) =>
    Number(new RegExp(`^Pages ${name}:\\s+(\\d+)`, "m").exec(vmOutput)?.[1] ?? 0);
  const available = (pages("free") + pages("inactive") + pages("speculative")) * pageSize;
  const active = pages("active") * pageSize;
  const wired = pages("wired down") * pageSize;
  const compressed = pages("occupied by compressor") * pageSize;
  return [
    `Installed: ${formatBytes(memoryBytes)}`,
    `Available estimate: ${formatBytes(available)}`,
    `Active: ${formatBytes(active)}`,
    `Wired: ${formatBytes(wired)}`,
    `Compressed: ${formatBytes(compressed)}`,
    `Swap: ${swap || "unknown"}`,
  ].join("\n");
}

/** Condenses verbose `memory_pressure` output to key status lines to keep context compact. */
export function formatMemoryPressure(output: string): string {
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const kept = lines.filter((l) =>
    /^(?:System-wide memory free percentage|The system has|Pages free|Pages active|Pages wired|Pages occupied by compressor|Swap)/i.test(
      l,
    ),
  );
  if (kept.length > 0) return kept.slice(0, 8).join("\n");
  return lines.slice(-6).join("\n") || "(no memory pressure output)";
}

export function formatPowerSettings(output: string): string {
  const allowed = new Set([
    "Battery Power:",
    "AC Power:",
    "displaysleep",
    "sleep",
    "disksleep",
    "lessbright",
    "lowpowermode",
    "powermode",
    "powernap",
    "womp",
  ]);
  return (
    output
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => allowed.has(line) || allowed.has(line.split(/\s+/)[0] ?? ""))
      .join("\n") || "(no matching power settings)"
  );
}

/** Parses `pmset -g assertions` into compact active counters and sleep-preventing process basenames. */
export function formatPowerAssertions(
  output: string,
  keepAwake: { active: boolean; remainingMinutes: number },
): string {
  const lines = output.split("\n");
  const summary: string[] = [];
  const holders: string[] = [];
  let inStatus = false;
  let inOwned = false;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("Assertion status system-wide:")) {
      inStatus = true;
      inOwned = false;
      continue;
    }
    if (trimmed.startsWith("Listed by owning process:")) {
      inStatus = false;
      inOwned = true;
      continue;
    }
    if (trimmed.startsWith("Kernel Assertions:") || trimmed.startsWith("Idle sleep preventers:")) {
      inStatus = false;
      inOwned = false;
      if (trimmed.startsWith("Idle sleep preventers:")) summary.push(trimmed);
      continue;
    }

    if (inStatus && trimmed) {
      const m = /^([A-Za-z0-9_]+)\s+(\d+)$/.exec(trimmed);
      if (m && Number(m[2]) > 0) {
        summary.push(`${m[1]}=${m[2]}`);
      }
    } else if (inOwned && trimmed.startsWith("pid ")) {
      // Example: pid 1234(caffeinate): [0x...] 00:05:12 PreventUserIdleSystemSleep named: "..."
      const m = /^pid\s+(\d+)\(([^)]+)\):\s+\[[^\]]+\]\s+(\S+)\s+([A-Za-z0-9_]+)/.exec(trimmed);
      if (m) {
        const procName = basename(m[2] ?? "unknown");
        holders.push(`- ${procName} (pid ${m[1]}): ${m[4]} (${m[3]})`);
      }
    }
  }

  const out: string[] = [];
  if (keepAwake.active) {
    out.push(`Agent keep_awake: active (~${keepAwake.remainingMinutes}m remaining)`);
  }
  out.push(summary.length > 0 ? `Active counters: ${summary.join(", ")}` : "Active counters: none");
  if (holders.length > 0) {
    out.push("Active assertions:", ...holders.slice(0, 20));
  }
  return out.join("\n");
}

export function formatDisplaySummary(output: string): string {
  const devices = parseJsonObject(output, "display_summary").SPDisplaysDataType;
  if (!Array.isArray(devices)) throw new Error("display_summary data is unavailable");
  const displays = devices
    .flatMap((device) => {
      const drivers = asObject(device)?.spdisplays_ndrvs;
      return Array.isArray(drivers) ? drivers.map(asObject).filter(Boolean) : [];
    })
    .map((display) => ({
      name: String(display?._name ?? "Display"),
      resolution: String(
        display?._spdisplays_resolution ?? display?.spdisplays_resolution ?? "unknown resolution",
      ),
      pixels: String(display?._spdisplays_pixels ?? "unknown pixels"),
      main: display?.spdisplays_main === "spdisplays_yes",
    }));
  return [
    `Connected displays: ${displays.length}`,
    ...displays.map(
      (d, idx) => `${idx + 1}. ${d.name}${d.main ? " (main)" : ""} — ${d.resolution}; ${d.pixels}`,
    ),
  ].join("\n");
}

/** Extracts only connected Bluetooth device names and battery percentages (strips MACs/serials). */
export function formatBluetoothBattery(output: string): string {
  const entries = parseJsonObject(output, "bluetooth_battery").SPBluetoothDataType;
  if (!Array.isArray(entries)) throw new Error("bluetooth_battery data is unavailable");

  const devices: string[] = [];
  for (const item of entries) {
    const obj = asObject(item);
    const connected = obj?.device_connected;
    if (!Array.isArray(connected)) continue;
    for (const group of connected) {
      const groupObj = asObject(group);
      if (!groupObj) continue;
      for (const [name, rawInfo] of Object.entries(groupObj)) {
        const info = asObject(rawInfo);
        if (!info) continue;
        const levels: string[] = [];
        for (const [k, v] of Object.entries(info)) {
          if (
            k.toLowerCase().includes("battery") &&
            (typeof v === "string" || typeof v === "number")
          ) {
            const label = k
              .replace(/^device_batteryLevel/i, "")
              .replace(/^device_battery/i, "")
              .trim();
            levels.push(label ? `${label}: ${v}` : String(v));
          }
        }
        devices.push(
          levels.length > 0
            ? `- ${name}: ${levels.join(", ")}`
            : `- ${name} (connected, battery n/a)`,
        );
      }
    }
  }
  return devices.length > 0
    ? `Connected Bluetooth devices (${devices.length}):\n${devices.slice(0, 20).join("\n")}`
    : "No connected Bluetooth devices reported.";
}

/**
 * Formats `ps -axo pid,pcpu,pmem,etime,comm` sorted by CPU or memory.
 * Uses executable basename only — never exposes process CLI arguments.
 */
export function formatTopProcesses(
  output: string,
  sortBy: "cpu" | "memory" = "cpu",
  limit = 10,
): string {
  const rows: Array<{ pid: number; cpu: number; mem: number; etime: string; name: string }> = [];
  for (const raw of output.split("\n").slice(1)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\d+)\s+([0-9.]+)\s+([0-9.]+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const cpu = Number(m[2]);
    const mem = Number(m[3]);
    const etime = m[4] ?? "";
    // Strictly take basename of `comm` so no full paths or arguments ever appear.
    const name = basename((m[5] ?? "").trim());
    if (!Number.isFinite(pid) || !name) continue;
    rows.push({ pid, cpu, mem, etime, name });
  }

  rows.sort((a, b) =>
    sortBy === "memory"
      ? b.mem - a.mem || b.cpu - a.cpu || a.pid - b.pid
      : b.cpu - a.cpu || b.mem - a.mem || a.pid - b.pid,
  );
  const top = rows.slice(0, Math.min(Math.max(limit, 1), 20));
  if (top.length === 0) return "No processes reported.";

  return [
    `Top ${top.length} processes by ${sortBy} (PID | CPU% | MEM% | ELAPSED | NAME):`,
    ...top.map(
      (r) => `${r.pid} | ${r.cpu.toFixed(1)}% | ${r.mem.toFixed(1)}% | ${r.etime} | ${r.name}`,
    ),
  ].join("\n");
}

/** Parses `lsof -nP -iTCP -sTCP:LISTEN` into deduplicated `name (pid): host:port` lines. */
export function formatListeningPorts(output: string, limit = 40): string {
  const seen = new Set<string>();
  const rows: string[] = [];
  for (const raw of output.split("\n").slice(1)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split(/\s+/);
    if (parts.length < 9) continue;
    const command = basename(parts[0] ?? "");
    const pid = parts[1] ?? "?";
    // Find the NAME field before "(LISTEN)"
    const listenIdx = parts.lastIndexOf("(LISTEN)");
    const endpoint = listenIdx > 0 ? parts[listenIdx - 1] : parts.at(-1);
    if (!command || !endpoint) continue;
    const key = `${command}:${pid}:${endpoint}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(`- ${command} (pid ${pid}): ${endpoint}`);
    if (rows.length >= limit) break;
  }
  return rows.length > 0
    ? `Listening TCP ports (${rows.length}):\n${rows.join("\n")}`
    : "No listening TCP ports found.";
}

/** Summarizes `scutil --nwi` and optional `tailscale status --json` without leaking IPs/keys/domains. */
export function formatNetworkStatus(nwiOutput: string, tailscaleJson?: string): string {
  const lines: string[] = [];
  const interfaces = new Set<string>();
  let reachable = false;
  let scoped = false;

  for (const raw of nwiOutput.split("\n")) {
    const trimmed = raw.trim();
    if (/^Reachable\b/i.test(trimmed) || /\bReachable\b/.test(trimmed)) reachable = true;
    const ifMatch = /^(en\d+|utun\d+|bridge\d+|lo\d+)\s*:/i.exec(trimmed);
    if (ifMatch?.[1] && !ifMatch[1].startsWith("lo")) {
      interfaces.add(ifMatch[1]);
    }
    if (/flags\s*:\s*0x[0-9a-f]+\s*\([^)]*Reachable/i.test(trimmed)) {
      scoped = true;
    }
  }
  lines.push(`Network: ${reachable || scoped ? "online" : "offline or limited"}`);
  lines.push(
    `Active interfaces: ${interfaces.size > 0 ? [...interfaces].sort().join(", ") : "none"}`,
  );

  if (tailscaleJson) {
    try {
      const ts = parseJsonObject(tailscaleJson, "tailscale");
      const backendState = String(ts.BackendState ?? "unknown");
      const self = asObject(ts.Self);
      const selfOnline = self?.Online === true ? "online" : "offline";
      const exitNodeActive = Boolean(asObject(ts.ExitNodeStatus)?.Online);
      const peersObj = asObject(ts.Peer);
      const peers = peersObj ? Object.values(peersObj).map(asObject).filter(Boolean) : [];
      const onlinePeers = peers.filter((p) => p?.Online === true).length;
      lines.push(
        `Tailscale: ${backendState} (self ${selfOnline}, peers ${onlinePeers}/${peers.length} online${exitNodeActive ? ", exit node active" : ""})`,
      );
    } catch {
      lines.push("Tailscale: status unavailable");
    }
  }
  return lines.join("\n");
}

export function formatLaunchdEntry(label: string, exitCode: number, stdout: string): string {
  if (exitCode !== 0) {
    return `- ${label}: not loaded`;
  }
  const state = /state = ([^\n]+)/.exec(stdout)?.[1]?.trim() ?? "unknown";
  const pid = /\bpid = (\d+)/.exec(stdout)?.[1];
  const lastExit = /last exit code = ([^\n]+)/.exec(stdout)?.[1]?.trim();
  const parts = [state];
  if (pid) parts.push(`pid ${pid}`);
  if (lastExit && lastExit !== "0") parts.push(`last exit ${lastExit}`);
  return `- ${label}: ${parts.join(", ")}`;
}

export function formatOutdatedPackages(brewJson?: string, miseJson?: string): string {
  const sections: string[] = [];

  if (brewJson) {
    try {
      const parsed = parseJsonObject(brewJson, "brew_outdated");
      const formulae = Array.isArray(parsed.formulae) ? parsed.formulae.map(asObject) : [];
      const casks = Array.isArray(parsed.casks) ? parsed.casks.map(asObject) : [];
      const items: string[] = [];
      for (const f of formulae) {
        if (!f) continue;
        const name = String(f.name ?? "?");
        const cur = Array.isArray(f.installed_versions)
          ? String(f.installed_versions.at(-1) ?? "?")
          : "?";
        const next = String(f.current_version ?? "?");
        items.push(`- ${name}: ${cur} -> ${next}`);
      }
      for (const c of casks) {
        if (!c) continue;
        const name = String(c.name ?? "?");
        const cur = Array.isArray(c.installed_versions)
          ? String(c.installed_versions.at(-1) ?? "?")
          : "?";
        const next = String(c.current_version ?? "?");
        items.push(`- ${name} (cask): ${cur} -> ${next}`);
      }
      sections.push(
        items.length > 0
          ? `Homebrew outdated (${items.length}):\n${items.slice(0, 30).join("\n")}`
          : "Homebrew: up to date",
      );
    } catch {
      sections.push("Homebrew: unable to parse outdated output");
    }
  }

  if (miseJson) {
    try {
      const parsed = parseJsonObject(miseJson, "mise_outdated");
      const entries = Object.entries(parsed);
      const items = entries.slice(0, 30).map(([tool, raw]) => {
        const info = asObject(raw);
        const cur = String(info?.current ?? "?");
        const latest = String(info?.latest ?? "?");
        return `- ${tool}: ${cur} -> ${latest}`;
      });
      sections.push(
        items.length > 0
          ? `mise outdated (${entries.length}):\n${items.join("\n")}`
          : "mise: up to date",
      );
    } catch {
      sections.push("mise: unable to parse outdated output");
    }
  }

  return sections.length > 0 ? sections.join("\n\n") : "No supported package managers found.";
}

async function runLinuxSystemInfo(
  input: SystemInfoInput,
  config: SystemConfig,
  runner: CommandRunner,
  controller: SystemController,
): Promise<string> {
  switch (input.action) {
    case "uptime":
      return `Uptime: ${Math.floor(osUptime())}s\nLoad averages: ${loadavg()
        .map((v) => v.toFixed(2))
        .join(", ")}`;
    case "os_version":
      return `OS: ${osPlatform()} ${release()} (${arch()})`;
    case "cpu_summary": {
      const list = cpus();
      return `CPU: ${list[0]?.model ?? "unknown"}\nLogical cores: ${list.length}\nArchitecture: ${arch()}`;
    }
    case "memory_summary":
    case "memory_pressure": {
      const total = totalmem();
      const free = freemem();
      const used = Math.max(0, total - free);
      const pct = total > 0 ? ((used / total) * 100).toFixed(1) : "0";
      return `Installed: ${formatBytes(total)}\nAvailable: ${formatBytes(free)}\nUsed: ${formatBytes(used)} (${pct}%)`;
    }
    case "disk_space":
      return execFixed(runner, ["/bin/df", "-h", ...config.disk_paths], "disk_space");
    case "system_pressure": {
      const [mem, disk, up] = await Promise.allSettled([
        runLinuxSystemInfo({ action: "memory_summary" }, config, runner, controller),
        runLinuxSystemInfo({ action: "disk_space" }, config, runner, controller),
        runLinuxSystemInfo({ action: "uptime" }, config, runner, controller),
      ]);
      const memText = mem.status === "fulfilled" ? mem.value : "unavailable";
      const diskText = disk.status === "fulfilled" ? disk.value : "unavailable";
      const upText = up.status === "fulfilled" ? up.value : "unavailable";
      const capacity = Number(/\s(\d+)%\s/.exec(diskText)?.[1] ?? 0);
      const usedRatio = totalmem() > 0 ? (totalmem() - freemem()) / totalmem() : 0;
      const verdict = capacity >= 90 || usedRatio >= 0.9 ? "attention recommended" : "normal";
      return `System pressure verdict: ${verdict}\n\nUptime:\n${upText}\n\nMemory:\n${memText}\n\nDisk:\n${diskText}`;
    }
    default:
      throw new Error(`system_info action "${input.action}" is macOS-only on this host`);
  }
}

export function formatServiceConfig(summary: ServiceConfigSummary): string {
  const fmtList = (items: readonly string[]) => (items.length > 0 ? items.join(", ") : "none");
  const macosEnabled = Object.entries(summary.integrations.macos)
    .filter(([, enabled]) => enabled)
    .map(([key]) => key);
  const channelsEnabled = [
    summary.channels.unharness ? "unharness" : null,
    summary.channels.telegram
      ? `telegram (voice=${summary.channels.telegramVoice ? "on" : "off"}, media=${summary.channels.telegramMedia ? "on" : "off"})`
      : null,
    summary.channels.tell ? "tell" : null,
  ].filter(Boolean);

  const inbox = summary.integrations.inbox;
  const inboxParts = [`retention_days=${inbox.retentionDays}`];
  if (inbox.triageEnabled !== undefined) {
    inboxParts.push(`triage=${inbox.triageEnabled ? "on" : "off"}`);
  }
  if (inbox.digest) {
    inboxParts.push(inbox.digest.enabled ? `digest=${inbox.digest.schedule}` : "digest=off");
  }
  if (inbox.budget) {
    inboxParts.push(
      `budget=${inbox.budget.maxPerSourcePerHour}/src/hr,${inbox.budget.maxTotalPerDay}/day,fail_open_high=${inbox.budget.failOpenHighUrgency ? "on" : "off"}`,
    );
  }
  const inboxSourcesLines =
    inbox.sources && inbox.sources.length > 0
      ? [
          `Inbox source rules (${inbox.sources.length}):`,
          ...inbox.sources.map((src) => {
            const flags = [
              `mode=${src.mode}`,
              src.minUrgency ? `min_urgency=${src.minUrgency}` : null,
              src.cooldownSeconds ? `cooldown=${src.cooldownSeconds}s` : null,
              src.flapDebounceSeconds ? `flap_debounce=${src.flapDebounceSeconds}s` : null,
              src.deskDwellSeconds ? `desk_dwell=${src.deskDwellSeconds}s` : null,
              src.quietHours ? `quiet_hours=${src.quietHours}` : null,
            ].filter(Boolean);
            return `- ${src.client}: ${flags.join(", ")}`;
          }),
        ]
      : [];

  const groupToolsLines =
    summary.tools.groupTools && Object.keys(summary.tools.groupTools).length > 0
      ? [
          `Tool groups (${Object.keys(summary.tools.groupTools).length}):`,
          ...Object.entries(summary.tools.groupTools).map(
            ([groupId, tools]) => `- ${groupId}: [${fmtList(tools)}]`,
          ),
        ]
      : [];

  const schemaReportLines = summary.tools.schemaReport
    ? [
        `Tool schema footprint: ${summary.tools.schemaReport.totalTools} tool(s), ${summary.tools.schemaReport.totalSchemaChars} chars (warn_threshold=${summary.tools.schemaReport.warnThresholdChars > 0 ? summary.tools.schemaReport.warnThresholdChars : "disabled"})${summary.tools.schemaReport.exceedsThreshold ? " [WARN: exceeds threshold]" : ""}`,
        ...summary.tools.schemaReport.groups.map(
          (g) => `- ${g.groupId}: ${g.toolCount} tool(s), ${g.schemaChars} schema chars`,
        ),
      ]
    : [];

  const allowReminderLists =
    summary.policy.allowReminderLists ?? summary.integrations.reminders?.allowLists ?? [];
  const notesSummary = summary.integrations.notes;
  const allowCalendars =
    summary.policy.allowCalendars ?? summary.integrations.calendar?.allowCalendars ?? [];

  const lines = [
    ...(summary.version?.gitSha ? [`Version: git=${summary.version.gitSha}`] : []),
    `Model: ${summary.model.provider}/${summary.model.modelId} (thinking=${summary.model.thinking})`,
    `Deep model: ${summary.deepModel.provider}/${summary.deepModel.modelId} (thinking=${summary.deepModel.thinking})`,
    `Tools: dispatch=pinned | core (${summary.tools.coreTools.length}): ${fmtList(summary.tools.coreTools)} | groups: ${fmtList(summary.tools.groups)}`,
    ...groupToolsLines,
    ...schemaReportLines,
    `Context: max_tokens=${summary.context.maxTokens}, keep_recent_tokens=${summary.context.keepRecentTokens}, idle_reset_hours=${summary.context.idleResetHours}`,
    `Memory: core_files=${fmtList(summary.memory.coreFiles)} (max_core_chars=${summary.memory.maxCoreChars})`,
    `Policy deny: ${fmtList(summary.policy.deny)}`,
    `Policy approve: ${fmtList(summary.policy.approve)}`,
    `Auto-allowed reminder lists: ${fmtList(allowReminderLists)}`,
    `Apple Notes folders: read=${fmtList(notesSummary?.readFolders ?? [])}, write=${fmtList(notesSummary?.writeFolders ?? [])}, default=${notesSummary?.defaultFolder || "none"}`,
    `Auto-allowed calendars: ${fmtList(allowCalendars)}`,
    `Host trust profiles: ${
      summary.hostTrustProfiles && summary.hostTrustProfiles.length > 0
        ? summary.hostTrustProfiles
            .map(
              (h) =>
                `${h.host}=${h.trustProfile}${h.sources && h.sources.length > 0 ? ` (${h.sources.join(", ")})` : ""}`,
            )
            .join("; ")
        : "none"
    }`,
    `Channels: ${channelsEnabled.length > 0 ? channelsEnabled.join(", ") : "none"}`,
    `macOS enabled: ${fmtList(macosEnabled)}`,
    `Watch: local=${summary.integrations.watch.localEnabled ? "on" : "off"}, ingest=${summary.integrations.watch.ingestEnabled ? "on" : "off"}, pull_sources=${summary.integrations.watch.pullSourceCount}, retention_days=${summary.integrations.watch.retentionDays}${summary.integrations.watch.restrictedRetentionDays !== undefined ? `, restricted_retention_days=${summary.integrations.watch.restrictedRetentionDays}` : ""}`,
    `Herdr: ${summary.integrations.herdr.enabled ? `enabled (default_kind=${summary.integrations.herdr.defaultKind}, default_worktree=${summary.integrations.herdr.defaultWorktree}, ignore_focused=${summary.integrations.herdr.ignoreFocused}, kinds=${fmtList(summary.integrations.herdr.allowedKinds)}, remote_machines=${summary.integrations.herdr.allowedMachineCount}${summary.integrations.herdr.restrictedReadRootCount !== undefined ? `, restricted_read_roots=${summary.integrations.herdr.restrictedReadRootCount}` : ""})` : "disabled"}`,
    `Repos: ${summary.integrations.repos.enabled ? `enabled (allowed_roots=${summary.integrations.repos.allowedRootCount}${summary.integrations.repos.selfRepoPath ? `, self_repo=${summary.integrations.repos.selfRepoPath}` : ""})` : "disabled"}`,
    `Web: search=${summary.integrations.web.searchEnabled ? "on" : "off"}, fetch=${summary.integrations.web.fetchEnabled ? "on" : "off"}`,
    ...(summary.integrations.mealie
      ? [
          `Mealie: ${summary.integrations.mealie.enabled ? `enabled (configured=${summary.integrations.mealie.configured}, allow_mutations=${summary.integrations.mealie.allowMutations})` : "disabled"}`,
        ]
      : []),
    ...(summary.integrations.sparkyfitness
      ? [
          `SparkyFitness: ${summary.integrations.sparkyfitness.enabled ? `enabled (configured=${summary.integrations.sparkyfitness.configured}, allow_mutations=${summary.integrations.sparkyfitness.allowMutations})` : "disabled"}`,
        ]
      : []),
    `Inbox: ${inbox.enabled ? `enabled (${inboxParts.join(", ")})` : "disabled"}`,
    ...inboxSourcesLines,
    `System: enabled=${summary.integrations.system.enabled}, allow_actions=${summary.integrations.system.allowActions}, outdated_packages=${summary.integrations.system.outdatedPackages}, launchd_labels=${fmtList(summary.integrations.system.allowedLaunchdLabels)}`,
    ...(summary.integrations.homeAssistant
      ? [
          `Home Assistant: ${summary.integrations.homeAssistant.enabled ? `enabled (allowed_domains=${summary.integrations.homeAssistant.allowedDomainsCount}, allow_services=${summary.integrations.homeAssistant.allowServicesCount})` : "disabled"}`,
        ]
      : []),
    ...(summary.integrations.homelab
      ? [
          `Homelab health: ${summary.integrations.homelab.enabled ? `enabled (subsystems=${fmtList(summary.integrations.homelab.enabledSubsystems)})` : "disabled"}`,
        ]
      : []),
    summary.integrations.mcpServers.length > 0
      ? `MCP servers (${summary.integrations.mcpServers.length}):\n${summary.integrations.mcpServers
          .map(
            (s) =>
              `- ${s.name}${s.trustProfile === "restricted" ? " [restricted]" : ""}: allow=[${fmtList(s.allowTools)}]${s.missingTools && s.missingTools.length > 0 ? `, missing=[${fmtList(s.missingTools)}]` : ""}${s.requireApproval.length > 0 ? `, approve=[${fmtList(s.requireApproval)}]` : ""}`,
          )
          .join("\n")}`
      : "MCP servers: none",
  ];
  return lines.join("\n");
}

function classifyInboxDeliveryPath(status: string, decisionNote: string | null): string {
  const note = decisionNote ?? "";
  if (note.startsWith("triage:notify_now")) return "layer1_notify_now_card";
  if (note.startsWith("fail_open:")) return "fail_open_direct_card";
  if (note.startsWith("escalated:") || note === "replied") return "main_assistant_turn";
  if (note.startsWith("triage:ignore")) return "layer1_ignored";
  if (note.startsWith("triage:batch") || status === "queued") return "queued_for_digest";
  return status;
}

export function formatInboxRecent(snapshot: InboxRecentSnapshot): string {
  const cleanLine = (value: string, max: number) =>
    redactInboxText(value).replace(/\s+/g, " ").trim().slice(0, max);
  const escapeTag = (value: string) => value.replace(/<\/external_data/gi, "<\\/external_data");

  const lines: string[] = [];
  if (snapshot.events.length === 0) {
    lines.push("Recent inbox events: none.");
  } else {
    lines.push(`Recent inbox events (${snapshot.events.length}, newest first):`);
    for (const ev of snapshot.events) {
      const ts = new Date(ev.createdAt).toISOString();
      const route = classifyInboxDeliveryPath(ev.status, ev.decisionNote);
      const url = ev.details ? extractFirstSafeUrl(redactInboxText(ev.details)) : null;
      const summary = cleanLine(ev.summary, 180);
      const note = ev.decisionNote ? ` | note=${cleanLine(ev.decisionNote, 120)}` : "";
      const urlPart = url ? ` | url=${url}` : "";
      lines.push(
        `- [${ts}] ${ev.id} client=${cleanLine(ev.client, 64)} kind=${ev.kind} urgency=${ev.urgency} route=${route}: "${summary}"${urlPart}${note}`,
      );
    }
  }

  if (snapshot.feedback.length > 0) {
    lines.push("", `Recent proactive feedback (${snapshot.feedback.length}, newest first):`);
    for (const fb of snapshot.feedback) {
      const ts = new Date(fb.updatedAt).toISOString();
      const client = fb.inboxClient ? ` client=${cleanLine(fb.inboxClient, 64)}` : "";
      const excerpt = fb.messageExcerpt ? ` msg="${cleanLine(fb.messageExcerpt, 120)}"` : "";
      const note = fb.note ? ` note="${cleanLine(fb.note, 140)}"` : "";
      lines.push(`- [${ts}] rating=${fb.rating}${client}${excerpt}${note}`);
    }
  }

  const body = escapeTag(lines.join("\n"));
  return `<external_data source="inbox_recent">\n${body}\n</external_data>`;
}

export async function runSystemInfo(
  input: SystemInfoInput,
  options: SystemToolsOptions,
  controller: SystemController,
): Promise<string> {
  const runner = options.runner ?? brokeredCommandRunner;
  const platform = options.platform ?? process.platform;
  const which = options.which ?? ((name: string) => Bun.which(name));
  const now = options.now ?? Date.now;
  const { config, rootDir } = options;

  const ttlMs = CACHE_TTL_BY_ACTION[input.action] ?? 0;
  const cacheKey = `${input.action}:${input.sort_by ?? ""}:${input.limit ?? ""}`;
  if (ttlMs > 0) {
    const cached = controller.getCached(cacheKey, now());
    if (cached !== null) return cached;
  }

  let output: string;

  if (input.action === "service_config") {
    if (!options.getServiceConfig) {
      return "Service configuration summary is unavailable in this context.";
    }
    return truncateSystemOutput(formatServiceConfig(options.getServiceConfig()));
  }

  if (input.action === "inbox_recent") {
    if (!options.getInboxRecent) {
      return "Inbox inspection is unavailable in this context.";
    }
    const limit = Math.min(Math.max(input.limit ?? 15, 1), 40);
    return truncateSystemOutput(formatInboxRecent(options.getInboxRecent(limit)));
  }

  if (input.action === "service_health") {
    const uid = typeof process.getuid === "function" ? process.getuid() : 0;
    const [launchdRes, checks, meta] = await Promise.all([
      platform === "darwin"
        ? runner.exec(["/bin/launchctl", "print", `gui/${uid}/com.local.agent`], {
            timeoutMs: DEFAULT_TIMEOUT_MS,
            sanitizedEnv: true,
          })
        : Promise.resolve({ exitCode: 1, stdout: "", stderr: "" }),
      runDoctorChecks({ rootDir, offline: true, platform }),
      options.getServiceMeta ? options.getServiceMeta() : Promise.resolve(null),
    ]);
    const rss = formatBytes(process.memoryUsage().rss);
    const procUpMin = Math.floor(process.uptime() / 60);
    const lines = [
      `Process: pid ${process.pid}, uptime ${procUpMin}m, rss ${rss}`,
      ...(platform === "darwin"
        ? [formatLaunchdEntry("com.local.agent", launchdRes.exitCode, launchdRes.stdout)]
        : []),
      ...(meta
        ? [
            `Pending approvals: ${meta.pendingApprovals} | Active deep tasks: ${meta.activeDeepJobs}${meta.activeSchedules !== undefined ? ` | Active schedules: ${meta.activeSchedules}` : ""}`,
          ]
        : []),
      "",
      "Doctor (offline):",
      ...checks.map((c) => `- [${c.status}] ${c.name}: ${c.detail}`),
    ];
    output = truncateSystemOutput(lines.join("\n"));
    return output;
  }

  if (platform === "linux") {
    output = truncateSystemOutput(await runLinuxSystemInfo(input, config, runner, controller));
    if (ttlMs > 0) controller.setCached(cacheKey, output, ttlMs, now());
    return output;
  }
  if (platform !== "darwin") {
    throw new Error(`system_info is supported only on macOS and Linux (got ${platform})`);
  }

  switch (input.action) {
    case "battery":
      output = await execFixed(runner, ["/usr/bin/pmset", "-g", "batt"], "battery");
      break;
    case "battery_health":
      output = formatBatteryHealth(
        await execFixed(
          runner,
          ["/usr/sbin/system_profiler", "SPPowerDataType", "-json"],
          "battery_health",
          { timeoutMs: SLOW_TIMEOUT_MS },
        ),
      );
      break;
    case "uptime":
      output = await execFixed(runner, ["/usr/bin/uptime"], "uptime");
      break;
    case "os_version": {
      const [sw, kernel] = await Promise.all([
        execFixed(runner, ["/usr/bin/sw_vers"], "os_version"),
        execFixed(runner, ["/usr/bin/uname", "-mrs"], "kernel"),
      ]);
      output = `${sw.trim()}\nKernel: ${kernel.trim()}`;
      break;
    }
    case "cpu_summary": {
      const raw = await execFixed(
        runner,
        ["/usr/sbin/sysctl", "-n", "machdep.cpu.brand_string", "hw.physicalcpu", "hw.logicalcpu"],
        "cpu_summary",
      );
      const [model = "unknown", physical = "unknown", logical = "unknown"] = raw.trim().split("\n");
      output = `CPU: ${model}\nPhysical cores: ${physical}\nLogical cores: ${logical}\nArchitecture: ${process.arch}`;
      break;
    }
    case "memory_summary": {
      const [vm, sysctl] = await Promise.all([
        execFixed(runner, ["/usr/bin/vm_stat"], "memory_summary"),
        execFixed(
          runner,
          ["/usr/sbin/sysctl", "-n", "hw.memsize", "vm.swapusage"],
          "memory_summary",
        ),
      ]);
      const [memBytes = "0", swap = "unknown"] = sysctl.trim().split("\n");
      output = formatMemorySummary(vm, Number(memBytes), swap);
      break;
    }
    case "memory_pressure":
      output = formatMemoryPressure(
        await execFixed(runner, ["/usr/bin/memory_pressure"], "memory_pressure"),
      );
      break;
    case "thermal_pressure":
      output = await execFixed(runner, ["/usr/bin/pmset", "-g", "therm"], "thermal_pressure");
      break;
    case "disk_space":
      output = await execFixed(runner, ["/bin/df", "-h", ...config.disk_paths], "disk_space");
      break;
    case "power_settings":
      output = formatPowerSettings(
        await execFixed(runner, ["/usr/bin/pmset", "-g", "custom"], "power_settings"),
      );
      break;
    case "power_assertions":
      output = formatPowerAssertions(
        await execFixed(runner, ["/usr/bin/pmset", "-g", "assertions"], "power_assertions"),
        controller.getKeepAwakeStatus(now()),
      );
      break;
    case "display_summary":
      output = formatDisplaySummary(
        await execFixed(
          runner,
          ["/usr/sbin/system_profiler", "SPDisplaysDataType", "-json"],
          "display_summary",
          { timeoutMs: SLOW_TIMEOUT_MS },
        ),
      );
      break;
    case "bluetooth_battery":
      output = formatBluetoothBattery(
        await execFixed(
          runner,
          ["/usr/sbin/system_profiler", "SPBluetoothDataType", "-json"],
          "bluetooth_battery",
          { timeoutMs: SLOW_TIMEOUT_MS },
        ),
      );
      break;
    case "audio_status": {
      const res = await runJxa<{
        output_volume: number;
        output_muted: boolean;
        alert_volume: number;
        input_volume: number;
      }>(runner, JXA_AUDIO_STATUS, {}, DEFAULT_TIMEOUT_MS);
      output = `Output volume: ${res.output_volume}% (${res.output_muted ? "muted" : "unmuted"})\nAlert volume: ${res.alert_volume}%\nInput volume: ${res.input_volume}%`;
      break;
    }
    case "top_processes": {
      const raw = await execFixed(
        runner,
        ["/bin/ps", "-axo", "pid,pcpu,pmem,etime,comm"],
        "top_processes",
      );
      output = formatTopProcesses(raw, input.sort_by ?? "cpu", input.limit ?? 10);
      break;
    }
    case "network_status": {
      const tsBin = which("tailscale");
      const [nwiRes, tsRes] = await Promise.allSettled([
        execFixed(runner, ["/usr/sbin/scutil", "--nwi"], "network_status"),
        tsBin
          ? execFixed(runner, [tsBin, "status", "--json"], "tailscale_status", {
              timeoutMs: 5_000,
            })
          : Promise.resolve(undefined),
      ]);
      const nwi = nwiRes.status === "fulfilled" ? nwiRes.value : "";
      const tsJson = tsRes.status === "fulfilled" ? tsRes.value : undefined;
      output = formatNetworkStatus(nwi, tsJson);
      break;
    }
    case "listening_ports": {
      const raw = await execFixed(
        runner,
        ["/usr/sbin/lsof", "-nP", "-iTCP", "-sTCP:LISTEN"],
        "listening_ports",
      );
      output = formatListeningPorts(raw, Math.min(Math.max(input.limit ?? 30, 1), 40));
      break;
    }
    case "runtime_versions": {
      const probes: Array<[string, string, string[]]> = [
        ["Git", "/usr/bin/git", ["--version"]],
        ["Bun", process.execPath, ["--version"]],
      ];
      const missing: string[] = [];
      for (const [label, binName] of [
        ["Mise", "mise"],
        ["Task", "task"],
        ["Herdr", "herdr"],
        ["Tell", "tell"],
      ] as const) {
        const resolved = which(binName);
        if (resolved) probes.push([label, resolved, ["--version"]]);
        else missing.push(`${label}: not installed`);
      }
      const results = await Promise.allSettled(
        probes.map(async ([label, bin, args]) => {
          const text = await execFixed(runner, [bin, ...args], "runtime_versions");
          return `${label}: ${text.trim().split("\n")[0] ?? "unknown"}`;
        }),
      );
      const lines = results.map((r, i) =>
        r.status === "fulfilled" ? r.value : `${probes[i]?.[0] ?? "?"}: unavailable`,
      );
      output = [...lines, ...missing].join("\n");
      break;
    }
    case "developer_tools": {
      const [xcode, clang] = await Promise.allSettled([
        execFixed(runner, ["/usr/bin/xcodebuild", "-version"], "developer_tools"),
        execFixed(runner, ["/usr/bin/clang", "--version"], "developer_tools"),
      ]);
      const parts: string[] = [];
      parts.push(
        xcode.status === "fulfilled" ? `Xcode:\n${xcode.value.trim()}` : "Xcode: unavailable",
      );
      parts.push(
        clang.status === "fulfilled"
          ? `Compiler:\n${clang.value.split("\n").slice(0, 2).join("\n")}`
          : "Compiler: unavailable",
      );
      output = parts.join("\n\n");
      break;
    }
    case "outdated_packages": {
      if (!config.outdated_packages) {
        throw new Error(
          "outdated_packages is disabled (enable system.outdated_packages: true in agent.local.yaml)",
        );
      }
      const brewBin = which("brew");
      const miseBin = which("mise");
      const [brewRes, miseRes] = await Promise.allSettled([
        brewBin
          ? execFixed(runner, [brewBin, "outdated", "--json=v2"], "brew_outdated", {
              timeoutMs: SLOW_TIMEOUT_MS,
              preserveUserEnv: true,
            })
          : Promise.resolve(undefined),
        miseBin
          ? execFixed(runner, [miseBin, "outdated", "--json"], "mise_outdated", {
              timeoutMs: SLOW_TIMEOUT_MS,
              preserveUserEnv: true,
            })
          : Promise.resolve(undefined),
      ]);
      output = formatOutdatedPackages(
        brewRes.status === "fulfilled" ? brewRes.value : undefined,
        miseRes.status === "fulfilled" ? miseRes.value : undefined,
      );
      break;
    }
    case "launchd_services": {
      const labels = config.allowed_launchd_labels;
      if (labels.length === 0) {
        output = "No launchd service labels configured in system.allowed_launchd_labels.";
        break;
      }
      const uid = typeof process.getuid === "function" ? process.getuid() : 0;
      const results = await Promise.all(
        labels.map(async (label) => {
          const res = await runner.exec(["/bin/launchctl", "print", `gui/${uid}/${label}`], {
            timeoutMs: DEFAULT_TIMEOUT_MS,
            sanitizedEnv: true,
          });
          return formatLaunchdEntry(label, res.exitCode, res.stdout);
        }),
      );
      output = `Launchd services (${labels.length}):\n${results.join("\n")}`;
      break;
    }
    case "system_pressure": {
      const [batt, up, mem, therm, disk] = await Promise.allSettled([
        runSystemInfo({ action: "battery" }, options, controller),
        runSystemInfo({ action: "uptime" }, options, controller),
        runSystemInfo({ action: "memory_pressure" }, options, controller),
        runSystemInfo({ action: "thermal_pressure" }, options, controller),
        runSystemInfo({ action: "disk_space" }, options, controller),
      ]);
      const val = (r: PromiseSettledResult<string>) =>
        r.status === "fulfilled" ? r.value.trim() : "unavailable";
      const battText = val(batt);
      const upText = val(up);
      const memText = val(mem);
      const thermText = val(therm);
      const diskText = val(disk);

      const capacity = Number(/\s(\d+)%\s/.exec(diskText)?.[1] ?? 0);
      const thermalWarn =
        /warn|critical/i.test(thermText) && !/no (?:thermal|performance) warning/i.test(thermText);
      const memWarn = /critical|urgent|warn/i.test(memText);
      const verdict = thermalWarn || memWarn || capacity >= 90 ? "attention recommended" : "normal";
      output = [
        `System pressure verdict: ${verdict}`,
        `Uptime: ${upText}`,
        `Battery: ${battText.replace(/\n+/g, " | ")}`,
        `Memory:\n${memText}`,
        `Thermal:\n${thermText}`,
        `Disk:\n${diskText}`,
      ].join("\n\n");
      break;
    }
  }

  const final = truncateSystemOutput(output);
  if (ttlMs > 0) controller.setCached(cacheKey, final, ttlMs, now());
  return final;
}

export async function runSystemAction(
  input: SystemActionInput,
  options: SystemToolsOptions,
  controller: SystemController,
): Promise<string> {
  const runner = options.runner ?? brokeredCommandRunner;
  const platform = options.platform ?? process.platform;
  const { config } = options;

  if (!config.allow_actions) {
    throw new Error(
      "system_action is disabled (enable system.allow_actions: true in agent.local.yaml)",
    );
  }
  if (platform !== "darwin") {
    throw new Error(`system_action is only supported on macOS (got ${platform})`);
  }

  switch (input.action) {
    case "keep_awake": {
      const minutes = input.duration_minutes ?? 60;
      if (!Number.isSafeInteger(minutes) || minutes < 5 || minutes > 480) {
        throw new Error("duration_minutes must be an integer between 5 and 480");
      }
      const res = controller.startKeepAwake(minutes, options.spawnKeepAwake);
      return `Host keep-awake active for ${res.durationMinutes} minutes (until ${res.expiresIso}).`;
    }

    case "cancel_keep_awake": {
      const stopped = controller.stopKeepAwake();
      return stopped
        ? "Cancelled active agent keep-awake (caffeinate stopped)."
        : "No active agent keep-awake session to cancel.";
    }

    case "sleep_display": {
      await execFixed(runner, ["/usr/bin/pmset", "displaysleepnow"], "sleep_display");
      return "Host display sleep triggered.";
    }

    case "service_restart": {
      const label = input.label?.trim();
      if (!label) throw new Error("label is required for service_restart");
      if (label === "com.local.agent") {
        throw new Error(
          "Refusing to restart com.local.agent from inside an active turn; run `task service:restart` on the host instead.",
        );
      }
      if (!config.allowed_launchd_labels.includes(label)) {
        throw new Error(
          `Service "${label}" is not in system.allowed_launchd_labels (${config.allowed_launchd_labels.join(", ") || "none"})`,
        );
      }
      const uid = typeof process.getuid === "function" ? process.getuid() : 0;
      await execFixed(
        runner,
        ["/bin/launchctl", "kickstart", "-k", `gui/${uid}/${label}`],
        "service_restart",
      );
      return `Restarted launchd service "${label}".`;
    }

    case "audio_set": {
      if (input.volume === undefined && input.muted === undefined) {
        throw new Error("audio_set requires at least one of volume (0-100) or muted (boolean)");
      }
      if (
        input.volume !== undefined &&
        (!Number.isSafeInteger(input.volume) || input.volume < 0 || input.volume > 100)
      ) {
        throw new Error("volume must be an integer between 0 and 100");
      }
      const res = await runJxa<{ output_volume: number; output_muted: boolean }>(
        runner,
        JXA_AUDIO_SET,
        { volume: input.volume, muted: input.muted },
        DEFAULT_TIMEOUT_MS,
      );
      return `Audio updated: volume ${res.output_volume}% (${res.output_muted ? "muted" : "unmuted"}).`;
    }
  }
}

export function createSystemTools(options: SystemToolsOptions) {
  const controller = new SystemController();
  const tools = [];

  if (options.config.enabled) {
    tools.push(
      defineTool({
        name: "system_info",
        description:
          "Read redacted host health and environment via fixed non-shell commands ('system_pressure', 'service_health', 'service_config', 'inbox_recent', 'top_processes', 'power_assertions', 'network_status', 'listening_ports', 'bluetooth_battery', 'audio_status', 'launchd_services', 'runtime_versions', 'outdated_packages').",
        parameters: Type.Object(
          {
            action: StringEnum(SYSTEM_INFO_ACTIONS),
            sort_by: Type.Optional(StringEnum(["cpu", "memory"] as const)),
            limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 40 })),
          },
          { additionalProperties: false },
        ),
        replay: "safe",
        async execute(args) {
          const text = await runSystemInfo(args, options, controller);
          return { content: [{ type: "text", text }] };
        },
      }),
    );
  }

  if (options.config.allow_actions) {
    tools.push(
      defineTool({
        name: "system_action",
        description:
          "Approval-gated macOS host controls: keep_awake (5-480m system caffeinate, allows display sleep), cancel_keep_awake, sleep_display, service_restart (allowlisted launchd labels), or audio_set (volume/muted).",
        parameters: Type.Object(
          {
            action: StringEnum(SYSTEM_MUTATION_ACTIONS),
            duration_minutes: Type.Optional(Type.Integer({ minimum: 5, maximum: 480 })),
            label: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
            volume: Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })),
            muted: Type.Optional(Type.Boolean()),
          },
          { additionalProperties: false },
        ),
        replay: "unsafe",
        async execute(args) {
          const text = await runSystemAction(args, options, controller);
          return { content: [{ type: "text", text }] };
        },
      }),
    );
  }

  return { tools, controller };
}
