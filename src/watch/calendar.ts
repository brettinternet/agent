import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { TrustProfile } from "../config-primitives.ts";
import { bunCommandRunner, type CommandRunner } from "../macos/runner.ts";
import { queryAppleCalendarEvents } from "../macos/tools.ts";
import {
  type McpBridgeHandle,
  normalizeMcpToolName,
  resolveMcpToolPolicy,
  stripMcpProvenance,
} from "../mcp/bridge.ts";
import type { McpServerConfig } from "../mcp/config.ts";
import {
  applyLabelOverrides,
  type ConfidentialityLabel,
  type ContentLabel,
  type IntegrityLabel,
  joinConfidentiality,
  joinIntegrity,
  type PolicyLabelOverrides,
} from "../policy/labels.ts";
import type { WatchPullSourceConfig } from "./extension.ts";

const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const WORKSPACE_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SSH_TARGET_RE = /^[a-zA-Z0-9][a-zA-Z0-9@._-]*$/;
const REMOTE_PATH_RE = /^(?:~\/|\/)[a-zA-Z0-9/._-]+$/;
const WATCH_AGENDA_TIMEOUT_MS = 45_000;
const NOOP_EXIT_CODE = 78;
const MAX_DAYS = 7;
const MAX_EVENTS = 150;

const WatchAgendaItemSchema = z.object({
  title: z.string(),
  start: z.string().optional(),
  end: z.string().optional(),
  calendar: z.string().optional(),
  response: z.string().optional(),
  url: z.string().optional(),
  joinUrl: z.string().optional(),
  source: z.string().optional(),
});

const WatchAgendaOutputSchema = z.array(WatchAgendaItemSchema).max(200);

const BridgedWatchAgendaOutputSchema = z.union([
  WatchAgendaOutputSchema,
  z.object({
    date: z.string().optional(),
    sources: z.array(z.string()).optional(),
    count: z.number().optional(),
    meetings: WatchAgendaOutputSchema,
  }),
]);

const WATCH_CALENDAR_AGENDA_TOOL = "calendar_agenda";

const BridgedAppleCalendarEventSchema = z.object({
  id: z.string().optional(),
  calendar: z.string().optional(),
  summary: z.string().optional(),
  title: z.string().optional(),
  start: z.string().nullable().optional(),
  end: z.string().nullable().optional(),
  location: z.string().nullable().optional(),
  all_day: z.boolean().optional(),
  url: z.string().nullable().optional(),
  availability: z.string().nullable().optional(),
});

const BridgedAppleCalendarOutputSchema = z.array(BridgedAppleCalendarEventSchema).max(200);
const BRIDGED_CALENDAR_LIMIT = 50;

export type WatchPullSource = Pick<WatchPullSourceConfig, "host" | "ssh" | "path">;

export interface CalendarSourceStatus {
  source: string;
  kind: "macos_calendar" | "watch_outlook";
  ok: boolean;
  count: number;
  error?: string;
}

export interface UnifiedCalendarEvent {
  id?: string;
  source: string;
  source_kind: "macos_calendar" | "watch_outlook";
  date: string;
  title: string;
  start: string | null;
  end: string | null;
  all_day: boolean;
  calendar?: string;
  workspace?: string;
  location?: string;
  response?: string;
  availability?: string;
  url?: string;
  join_url?: string;
}

export interface CalendarFreeSlot {
  date: string;
  start: string;
  end: string;
  duration_minutes: number;
}

export interface CalendarFreeSlotsResponse {
  from_date: string;
  to_date: string;
  timezone: string;
  duration_minutes: number;
  work_start: string;
  work_end: string;
  buffer_minutes: number;
  sources_queried: string[];
  sources: CalendarSourceStatus[];
  total_slots: number;
  slots: CalendarFreeSlot[];
  all_day_events: Array<{ date: string; title: string; source: string; calendar?: string }>;
}

export interface CalendarAgendaResponse {
  from_date: string;
  to_date: string;
  timezone: string;
  sources_queried: string[];
  sources: CalendarSourceStatus[];
  count: number;
  events: UnifiedCalendarEvent[];
}

export interface BridgedAppleCalendarSource {
  serverName: string;
  host?: string;
  trustProfile?: TrustProfile;
  queryEvents(args: {
    from_iso: string;
    to_iso: string;
    calendar?: string;
    limit: number;
  }): Promise<string>;
}

export interface BridgedWatchCalendarSource {
  serverName: string;
  host: string;
  trustProfile?: TrustProfile;
  queryAgenda(args: { date: string; source?: string }): Promise<string>;
}

export interface CalendarAgendaOptions {
  macosCalendarEnabled: boolean;
  /** Optional strict read scope for local macOS Calendar queries (undefined = all calendars). */
  allowedCalendars?: readonly string[];
  bridgedAppleCalendar?: BridgedAppleCalendarSource | null;
  bridgedWatchCalendars?: readonly BridgedWatchCalendarSource[];
  localWatchPath?: string | null;
  pullSources: readonly WatchPullSource[];
  restrictedHosts?: ReadonlySet<string>;
  labelOverrides?: PolicyLabelOverrides;
  runner?: CommandRunner;
}

function resolveCalendarSourceLabel(
  options: CalendarAgendaOptions,
  sourceKey: string,
): { readonly label: ContentLabel; readonly sourceTag: string } {
  const restrictedHosts = options.restrictedHosts ?? new Set<string>();
  const trimmed = sourceKey.trim();
  if (trimmed === "apple") {
    if (options.bridgedAppleCalendar && !options.macosCalendarEnabled) {
      const bridgeHost = (
        options.bridgedAppleCalendar.host ?? options.bridgedAppleCalendar.serverName
      ).trim();
      const sourceTag = `mcp:${bridgeHost}:calendar_events`;
      const isRestricted =
        options.bridgedAppleCalendar.trustProfile === "restricted" ||
        restrictedHosts.has(bridgeHost.toLowerCase());
      return {
        label: applyLabelOverrides(
          { integrity: "untrusted", confidentiality: isRestricted ? "restricted" : "private" },
          { host: bridgeHost, capability: "calendar", sourceTags: [sourceTag] },
          options.labelOverrides,
        ),
        sourceTag,
      };
    }
    const sourceTag = "calendar:apple";
    return {
      label: applyLabelOverrides(
        { integrity: "untrusted", confidentiality: "private" },
        { sourceTags: [sourceTag] },
        options.labelOverrides,
      ),
      sourceTag,
    };
  }

  const hostPart = trimmed.split(":")[0]?.trim() ?? trimmed;
  const bridgedWatch = options.bridgedWatchCalendars?.find(
    (s) => s.host.trim().toLowerCase() === hostPart.toLowerCase(),
  );
  if (bridgedWatch) {
    const host = bridgedWatch.host.trim();
    const sourceTag = `mcp:${host}:calendar_agenda`;
    const isRestricted =
      bridgedWatch.trustProfile === "restricted" ||
      restrictedHosts.has(host.toLowerCase()) ||
      restrictedHosts.has(bridgedWatch.serverName.trim().toLowerCase());
    return {
      label: applyLabelOverrides(
        { integrity: "untrusted", confidentiality: isRestricted ? "restricted" : "private" },
        { host, capability: "calendar", sourceTags: [sourceTag, `watch:${host}`] },
        options.labelOverrides,
      ),
      sourceTag,
    };
  }

  const pullSource = options.pullSources.find(
    (s) => s.host.trim().toLowerCase() === hostPart.toLowerCase(),
  );
  if (pullSource) {
    const host = pullSource.host.trim();
    const sourceTag = `watch:${host}`;
    const isRestricted =
      restrictedHosts.has(host.toLowerCase()) ||
      restrictedHosts.has(pullSource.ssh.trim().toLowerCase());
    return {
      label: applyLabelOverrides(
        { integrity: "untrusted", confidentiality: isRestricted ? "restricted" : "private" },
        { host, capability: "calendar", sourceTags: [sourceTag] },
        options.labelOverrides,
      ),
      sourceTag,
    };
  }

  const sourceTag = `watch:${hostPart}`;
  const isRestricted = restrictedHosts.has(hostPart.toLowerCase());
  return {
    label: applyLabelOverrides(
      { integrity: "untrusted", confidentiality: isRestricted ? "restricted" : "private" },
      { host: hostPart, capability: "calendar", sourceTags: [sourceTag] },
      options.labelOverrides,
    ),
    sourceTag,
  };
}

function isSourceKeyRestricted(options: CalendarAgendaOptions, sourceKey: string): boolean {
  if (!sourceKey.trim()) return false;
  return resolveCalendarSourceLabel(options, sourceKey).label.confidentiality === "restricted";
}

function shouldIncludeRestrictedDetails(query: {
  sources?: readonly string[];
  includeRestricted?: boolean;
}): boolean {
  if (query.includeRestricted === true) return true;
  if (query.includeRestricted === false) return false;
  return Boolean(query.sources && query.sources.length > 0 && !query.sources.includes("all"));
}

function scrubRestrictedEvent(ev: UnifiedCalendarEvent): UnifiedCalendarEvent {
  const scrubbed: UnifiedCalendarEvent = {
    source: ev.source,
    source_kind: ev.source_kind,
    date: ev.date,
    title: "Busy (restricted)",
    start: ev.start,
    end: ev.end,
    all_day: ev.all_day,
  };
  if (ev.availability) scrubbed.availability = ev.availability;
  if (ev.response) scrubbed.response = ev.response;
  return scrubbed;
}

export function computeCalendarResultLabelDetails(
  options: CalendarAgendaOptions,
  sourcesQueried: readonly string[],
  includeRestrictedDetails = true,
): {
  readonly contentLabel: {
    readonly integrity: IntegrityLabel;
    readonly confidentiality: ConfidentialityLabel;
  };
  readonly authoritativeLabel: true;
  readonly untrustedSource?: string;
  readonly confidentialitySource?: string;
  readonly untrustedSources?: string[];
  readonly restrictedSources?: string[];
} {
  let integrity: IntegrityLabel = "trusted";
  let confidentiality: ConfidentialityLabel = "private";
  const untrustedSources: string[] = [];
  const restrictedSources: string[] = [];

  for (const sourceKey of sourcesQueried) {
    const trimmed = sourceKey.trim();
    if (!trimmed) continue;
    const { label, sourceTag } = resolveCalendarSourceLabel(options, trimmed);
    const effectiveConfidentiality: ConfidentialityLabel =
      label.confidentiality === "restricted" && !includeRestrictedDetails
        ? "private"
        : label.confidentiality;
    integrity = joinIntegrity(integrity, label.integrity);
    confidentiality = joinConfidentiality(confidentiality, effectiveConfidentiality);
    if (label.integrity === "untrusted" && !untrustedSources.includes(sourceTag)) {
      untrustedSources.push(sourceTag);
    }
    if (effectiveConfidentiality === "restricted" && !restrictedSources.includes(sourceTag)) {
      restrictedSources.push(sourceTag);
    }
  }

  return {
    contentLabel: { integrity, confidentiality },
    authoritativeLabel: true,
    ...(untrustedSources[0] ? { untrustedSource: untrustedSources[0] } : {}),
    ...(restrictedSources[0] ? { confidentialitySource: restrictedSources[0] } : {}),
    ...(untrustedSources.length > 0 ? { untrustedSources } : {}),
    ...(restrictedSources.length > 0 ? { restrictedSources } : {}),
  };
}

/**
 * Resolves an explicitly configured macOS MCP bridge (`macos_bridge: true`) that exposes
 * read-allowed `calendar_events` so Linux hosts can merge Apple Calendar into `calendar_agenda`
 * and `calendar_free_slots`. Respects `policy.deny` and explicit approval/deny MCP rules.
 */
export function resolveBridgedAppleCalendarSource(
  servers: Record<string, McpServerConfig>,
  policyDeny: readonly string[],
  hostTrustProfiles: ReadonlyMap<string, TrustProfile>,
  mcpBridge: Pick<McpBridgeHandle, "hasTool" | "callTool">,
): BridgedAppleCalendarSource | null {
  const denySet = new Set(policyDeny);
  for (const [serverName, srv] of Object.entries(servers)) {
    if (!srv.enabled || !srv.macos_bridge) continue;
    if (!srv.allow_tools.includes("calendar_events")) continue;
    const normalized = normalizeMcpToolName(serverName, "calendar_events");
    if (denySet.has(normalized)) continue;
    const hostKey = (srv.host ?? serverName).trim().toLowerCase();
    const resolvedPolicy = resolveMcpToolPolicy(
      serverName,
      srv,
      "calendar_events",
      hostTrustProfiles.get(hostKey),
    );
    if (resolvedPolicy.tier !== "allow") continue;
    if (!mcpBridge.hasTool(serverName, "calendar_events")) continue;
    const trustProfile = hostTrustProfiles.get(hostKey) ?? srv.trust_profile;
    return {
      serverName,
      host: (srv.host ?? serverName).trim(),
      trustProfile,
      queryEvents: (args) => mcpBridge.callTool(serverName, "calendar_events", args),
    };
  }
  return null;
}

/**
 * Discovers every enabled non-macOS-bridge MCP server exposing a read-allowed `calendar_agenda`
 * tool (e.g. remote Watch relays) so unified `calendar_agenda` and `calendar_free_slots` can query
 * Outlook calendars over MCP without requiring legacy SSH `pull_sources`.
 */
export function resolveBridgedWatchCalendarSources(
  servers: Record<string, McpServerConfig>,
  policyDeny: readonly string[],
  hostTrustProfiles: ReadonlyMap<string, TrustProfile>,
  mcpBridge: Pick<McpBridgeHandle, "hasTool" | "callTool">,
): BridgedWatchCalendarSource[] {
  const denySet = new Set(policyDeny);
  const sources: BridgedWatchCalendarSource[] = [];
  const seenHosts = new Set<string>();
  for (const [serverName, srv] of Object.entries(servers)) {
    if (!srv.enabled || srv.macos_bridge) continue;
    if (!srv.allow_tools.includes(WATCH_CALENDAR_AGENDA_TOOL)) continue;
    const normalized = normalizeMcpToolName(serverName, WATCH_CALENDAR_AGENDA_TOOL);
    if (denySet.has(normalized)) continue;
    const host = (srv.host ?? serverName).trim();
    const hostKey = host.toLowerCase();
    if (!host || hostKey === "apple" || hostKey === "local" || seenHosts.has(hostKey)) continue;
    const resolvedPolicy = resolveMcpToolPolicy(
      serverName,
      srv,
      WATCH_CALENDAR_AGENDA_TOOL,
      hostTrustProfiles.get(hostKey),
    );
    if (resolvedPolicy.tier !== "allow") continue;
    if (!mcpBridge.hasTool(serverName, WATCH_CALENDAR_AGENDA_TOOL)) continue;
    const trustProfile = hostTrustProfiles.get(hostKey) ?? srv.trust_profile;
    seenHosts.add(hostKey);
    sources.push({
      serverName,
      host,
      trustProfile,
      queryAgenda: (args) => mcpBridge.callTool(serverName, WATCH_CALENDAR_AGENDA_TOOL, args),
    });
  }
  return sources;
}

/** Parses a strict YYYY-MM-DD date string into local noon and rejects impossible calendar dates. */
export function parseCalendarDate(input: string): Date {
  const match = ISO_DATE_RE.exec(input.trim());
  if (!match) {
    throw new Error(`Invalid date "${input}" (expected YYYY-MM-DD)`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(year, month - 1, day, 12, 0, 0, 0);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) {
    throw new Error(`Invalid calendar date "${input}"`);
  }
  return date;
}

/** Formats a Date as YYYY-MM-DD in local time. */
export function formatLocalDate(d: Date): string {
  const y = String(d.getFullYear()).padStart(4, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Expands a starting YYYY-MM-DD date into `days` consecutive YYYY-MM-DD strings. */
export function expandDateRange(startDate: string, days: number): string[] {
  if (!Number.isInteger(days) || days < 1 || days > MAX_DAYS) {
    throw new Error(`days must be an integer between 1 and ${MAX_DAYS}`);
  }
  const base = parseCalendarDate(startDate);
  const dates: string[] = [];
  for (let i = 0; i < days; i++) {
    const next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i, 12, 0, 0, 0);
    dates.push(formatLocalDate(next));
  }
  return dates;
}

function localWatchHasSlackSources(localWatchPath: string): boolean {
  for (const filename of ["relay.local.yaml", "relay.yaml", "triage.local.yaml", "triage.yaml"]) {
    const full = join(localWatchPath, filename);
    if (!existsSync(full)) continue;
    try {
      const parsed = Bun.YAML.parse(readFileSync(full, "utf8")) as {
        collectors?: { slack?: Record<string, unknown> };
        sources?: { slack?: Record<string, unknown> };
      } | null;
      const slack = parsed?.collectors?.slack ?? parsed?.sources?.slack;
      if (slack && typeof slack === "object" && Object.keys(slack).length > 0) {
        return true;
      }
    } catch {
      // Fall through cleanly if config cannot be parsed.
    }
  }
  return false;
}

function buildRemoteAgendaCommand(
  repoPath: string,
  date: string,
  workspace?: string,
): { sshCmd: string } {
  const clean = repoPath.replace(/\/+$/, "");
  if (!REMOTE_PATH_RE.test(clean) || clean.includes("..")) {
    throw new Error(`Unsafe remote watch path: ${repoPath}`);
  }
  parseCalendarDate(date);
  if (workspace !== undefined && !WORKSPACE_RE.test(workspace)) {
    throw new Error(`Invalid Slack workspace filter "${workspace}"`);
  }
  const repoDir = clean.startsWith("~/") ? `"$HOME/${clean.slice(2)}"` : `"${clean}"`;
  const sourceFlag = workspace ? ` --source ${workspace}` : "";
  const sshCmd =
    `PATH="$HOME/.zinit/plugins/mise/mise/bin:$HOME/.local/share/mise/shims:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH" ` +
    `exec ${repoDir}/scripts/agenda --dry-run --json --date ${date}${sourceFlag}`;
  return { sshCmd };
}

function parseAgendaStdout(stdout: string, label: string): z.infer<typeof WatchAgendaOutputSchema> {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(
      `${label} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = WatchAgendaOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`${label} returned unexpected agenda payload`);
  }
  return parsed.data;
}

function toUnifiedWatchEvent(
  source: string,
  date: string,
  item: z.infer<typeof WatchAgendaItemSchema>,
): UnifiedCalendarEvent {
  const event: UnifiedCalendarEvent = {
    source,
    source_kind: "watch_outlook",
    date,
    title: item.title.slice(0, 300),
    start: item.start ?? null,
    end: item.end ?? null,
    all_day: !item.start,
  };
  if (item.calendar) event.calendar = item.calendar.slice(0, 200);
  if (item.source) event.workspace = item.source.slice(0, 100);
  if (item.response) event.response = item.response.slice(0, 80);
  if (item.url) event.url = item.url.slice(0, 1000);
  if (item.joinUrl) event.join_url = item.joinUrl.slice(0, 1000);
  return event;
}

function clipError(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\s+/g, " ").trim().slice(0, 300);
}

interface ResolvedTarget {
  key: string;
  source: string;
  kind: "macos_calendar" | "watch_outlook";
  workspace?: string;
  bridgedWatchSource?: BridgedWatchCalendarSource;
  pullSource?: WatchPullSource;
}

function parseBridgedWatchAgendaOutput(
  stdout: string,
  serverName: string,
): z.infer<typeof WatchAgendaOutputSchema> {
  const cleaned = stripMcpProvenance(stdout);
  if (!cleaned) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(cleaned);
  } catch (error) {
    throw new Error(
      `MCP "${serverName}" calendar_agenda returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = BridgedWatchAgendaOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`MCP "${serverName}" calendar_agenda returned unexpected agenda payload`);
  }
  return Array.isArray(parsed.data) ? parsed.data : parsed.data.meetings;
}

function parseBridgedAppleCalendarOutput(
  stdout: string,
  serverName: string,
): z.infer<typeof BridgedAppleCalendarOutputSchema> {
  const cleaned = stripMcpProvenance(stdout);
  if (!cleaned) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(cleaned);
  } catch (error) {
    throw new Error(
      `MCP bridge "${serverName}" calendar_events returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = BridgedAppleCalendarOutputSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(`MCP bridge "${serverName}" calendar_events returned unexpected payload`);
  }
  return parsed.data;
}

function hasAppleCalendarSource(options: CalendarAgendaOptions): boolean {
  return options.macosCalendarEnabled || Boolean(options.bridgedAppleCalendar);
}

function describeAvailableSources(options: CalendarAgendaOptions): {
  defaultNames: string[];
  allAllowedNames: string[];
  hasLocalAgenda: boolean;
  localHasSlack: boolean;
} {
  const hasLocalAgenda = Boolean(
    options.localWatchPath && existsSync(join(options.localWatchPath, "scripts", "agenda")),
  );
  const localHasSlack =
    hasLocalAgenda && options.localWatchPath
      ? localWatchHasSlackSources(options.localWatchPath)
      : false;

  const defaultNames: string[] = [];
  const allAllowedNames: string[] = [];
  const seenRemote = new Set<string>();
  if (hasAppleCalendarSource(options)) {
    defaultNames.push("apple");
    allAllowedNames.push("apple");
  }
  if (hasLocalAgenda) {
    allAllowedNames.push("local");
    if (localHasSlack) defaultNames.push("local");
  }
  for (const bw of options.bridgedWatchCalendars ?? []) {
    const hostKey = bw.host.toLowerCase();
    if (seenRemote.has(hostKey)) continue;
    seenRemote.add(hostKey);
    defaultNames.push(bw.host);
    allAllowedNames.push(bw.host);
  }
  for (const ps of options.pullSources) {
    const hostKey = ps.host.toLowerCase();
    if (seenRemote.has(hostKey)) continue;
    seenRemote.add(hostKey);
    defaultNames.push(ps.host);
    allAllowedNames.push(ps.host);
  }
  return { defaultNames, allAllowedNames, hasLocalAgenda, localHasSlack };
}

function resolveTargets(
  options: CalendarAgendaOptions,
  requested: readonly string[] | undefined,
): ResolvedTarget[] {
  const { defaultNames, allAllowedNames, hasLocalAgenda } = describeAvailableSources(options);
  const bridgedWatchByHost = new Map(
    (options.bridgedWatchCalendars ?? []).map((bw) => [bw.host.toLowerCase(), bw]),
  );
  const pullByHost = new Map(options.pullSources.map((ps) => [ps.host, ps]));

  const rawList =
    !requested || requested.length === 0 || requested.includes("all") ? defaultNames : requested;

  const targets: ResolvedTarget[] = [];
  const seen = new Set<string>();

  for (const entry of rawList) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    const normalized =
      trimmed.startsWith("watch:") && !pullByHost.has("watch") && !bridgedWatchByHost.has("watch")
        ? trimmed.slice("watch:".length)
        : trimmed;
    const colonIdx = normalized.indexOf(":");
    const base = colonIdx === -1 ? normalized : normalized.slice(0, colonIdx);
    const workspace = colonIdx === -1 ? undefined : normalized.slice(colonIdx + 1);

    if (workspace !== undefined) {
      if (base === "apple") {
        throw new Error('Apple Calendar source does not accept a ":workspace" suffix');
      }
      if (!WORKSPACE_RE.test(workspace)) {
        throw new Error(`Invalid Slack workspace filter "${workspace}"`);
      }
    }

    const key = workspace ? `${base}:${workspace}` : base;
    if (seen.has(key)) continue;

    if (base === "apple") {
      if (!hasAppleCalendarSource(options)) {
        throw new Error("macOS Calendar integration is disabled on this host");
      }
      seen.add(key);
      targets.push({ key, source: "apple", kind: "macos_calendar" });
      continue;
    }

    if (base === "local") {
      if (!hasLocalAgenda || !options.localWatchPath) {
        throw new Error("Local watch checkout with scripts/agenda is not configured");
      }
      seen.add(key);
      targets.push({ key, source: "local", kind: "watch_outlook", workspace });
      continue;
    }

    const bridgedWatchSource = bridgedWatchByHost.get(base.toLowerCase());
    if (bridgedWatchSource) {
      const canonicalKey = workspace
        ? `${bridgedWatchSource.host}:${workspace}`
        : bridgedWatchSource.host;
      if (seen.has(canonicalKey)) continue;
      seen.add(canonicalKey);
      targets.push({
        key: canonicalKey,
        source: bridgedWatchSource.host,
        kind: "watch_outlook",
        workspace,
        bridgedWatchSource,
      });
      continue;
    }

    const pullSource = pullByHost.get(base);
    if (!pullSource) {
      throw new Error(
        `Unknown calendar source "${base}" (available: ${allAllowedNames.join(", ") || "none"})`,
      );
    }
    seen.add(key);
    targets.push({ key, source: base, kind: "watch_outlook", workspace, pullSource });
  }

  return targets;
}

async function queryWatchSourceDates(
  runner: CommandRunner,
  target: ResolvedTarget,
  dates: readonly string[],
  localWatchPath: string | null,
): Promise<UnifiedCalendarEvent[]> {
  const events: UnifiedCalendarEvent[] = [];
  // Run sequentially per watch host so multi-day queries never race on the same Slack Home tab.
  for (const date of dates) {
    if (target.bridgedWatchSource) {
      const stdout = await target.bridgedWatchSource.queryAgenda({
        date,
        ...(target.workspace ? { source: target.workspace } : {}),
      });
      const parsed = parseBridgedWatchAgendaOutput(stdout, target.bridgedWatchSource.serverName);
      for (const item of parsed) events.push(toUnifiedWatchEvent(target.source, date, item));
    } else if (target.source === "local") {
      if (!localWatchPath) throw new Error("Local watch path is not configured");
      const argv = [
        "./scripts/agenda",
        "--dry-run",
        "--json",
        "--date",
        date,
        ...(target.workspace ? ["--source", target.workspace] : []),
      ];
      const res = await runner.exec(argv, {
        cwd: localWatchPath,
        timeoutMs: WATCH_AGENDA_TIMEOUT_MS,
      });
      if (res.exitCode !== 0 && res.exitCode !== NOOP_EXIT_CODE) {
        throw new Error(
          `local watch agenda failed (exit ${res.exitCode}): ${res.stderr.trim() || "unknown"}`,
        );
      }
      const parsed = parseAgendaStdout(res.stdout, "local watch");
      for (const item of parsed) events.push(toUnifiedWatchEvent("local", date, item));
    } else if (target.pullSource) {
      if (!SSH_TARGET_RE.test(target.pullSource.ssh)) {
        throw new Error(`Unsafe SSH target "${target.pullSource.ssh}"`);
      }
      const { sshCmd } = buildRemoteAgendaCommand(target.pullSource.path, date, target.workspace);
      const res = await runner.exec(
        [
          "ssh",
          "-o",
          "BatchMode=yes",
          "-o",
          "ConnectTimeout=8",
          "--",
          target.pullSource.ssh,
          sshCmd,
        ],
        { timeoutMs: WATCH_AGENDA_TIMEOUT_MS },
      );
      if (res.exitCode !== 0 && res.exitCode !== NOOP_EXIT_CODE) {
        throw new Error(
          `ssh ${target.source} agenda failed (exit ${res.exitCode}): ${res.stderr.trim() || "unknown"}`,
        );
      }
      const parsed = parseAgendaStdout(res.stdout, target.source);
      for (const item of parsed) events.push(toUnifiedWatchEvent(target.source, date, item));
    }
  }
  return events;
}

/**
 * Queries calendar events across local macOS Calendar.app and configured local/remote Watch
 * Outlook Calendar integrations, merging results chronologically with per-source fault isolation.
 */
export async function queryUnifiedCalendarAgenda(
  options: CalendarAgendaOptions,
  query: {
    date: string;
    days?: number;
    sources?: readonly string[];
    calendar?: string;
    includeRestricted?: boolean;
  },
): Promise<CalendarAgendaResponse> {
  const runner = options.runner ?? bunCommandRunner;
  const days = query.days ?? 1;
  const dates = expandDateRange(query.date, days);
  const firstDate = dates[0] ?? query.date;
  const lastDate = dates.at(-1) ?? firstDate;
  const targets = resolveTargets(options, query.sources);
  const includeRestrictedDetails = shouldIncludeRestrictedDetails(query);

  const firstParts = parseCalendarDate(firstDate);
  const lastParts = parseCalendarDate(lastDate);
  const rangeStart = new Date(
    firstParts.getFullYear(),
    firstParts.getMonth(),
    firstParts.getDate(),
    0,
    0,
    0,
    0,
  );
  const rangeEnd = new Date(
    lastParts.getFullYear(),
    lastParts.getMonth(),
    lastParts.getDate(),
    23,
    59,
    59,
    999,
  );

  const calendarFilter = query.calendar?.trim().toLowerCase() || undefined;

  const perTarget = await Promise.all(
    targets.map(
      async (target): Promise<{ status: CalendarSourceStatus; events: UnifiedCalendarEvent[] }> => {
        try {
          let fetched: UnifiedCalendarEvent[];
          if (target.kind === "macos_calendar") {
            const raw = options.macosCalendarEnabled
              ? await queryAppleCalendarEvents(runner, {
                  fromIso: rangeStart.toISOString(),
                  toIso: rangeEnd.toISOString(),
                  calendar: query.calendar,
                  ...(options.allowedCalendars !== undefined
                    ? { allowedCalendars: options.allowedCalendars }
                    : {}),
                  limit: 100,
                })
              : options.bridgedAppleCalendar
                ? parseBridgedAppleCalendarOutput(
                    await options.bridgedAppleCalendar.queryEvents({
                      from_iso: rangeStart.toISOString(),
                      to_iso: rangeEnd.toISOString(),
                      ...(query.calendar ? { calendar: query.calendar } : {}),
                      limit: BRIDGED_CALENDAR_LIMIT,
                    }),
                    options.bridgedAppleCalendar.serverName,
                  )
                : [];
            fetched = raw.map((ev) => {
              const startStr = ev.start || null;
              const endStr = ev.end || null;
              const parsedStart = startStr ? new Date(startStr) : null;
              const evDate =
                parsedStart && Number.isFinite(parsedStart.getTime())
                  ? formatLocalDate(parsedStart)
                  : firstDate;
              const rawTitle =
                "summary" in ev && ev.summary
                  ? ev.summary
                  : "title" in ev && ev.title
                    ? ev.title
                    : "(no title)";
              const item: UnifiedCalendarEvent = {
                source: "apple",
                source_kind: "macos_calendar",
                date: evDate,
                title: rawTitle.slice(0, 300),
                start: startStr,
                end: endStr,
                all_day: Boolean(ev.all_day),
                ...(ev.calendar ? { calendar: ev.calendar.slice(0, 200) } : {}),
              };
              if (ev.id) item.id = ev.id;
              if (ev.location) item.location = ev.location.slice(0, 300);
              if (ev.url) item.url = ev.url.slice(0, 1000);
              if (ev.availability) item.availability = ev.availability;
              return item;
            });
          } else {
            fetched = await queryWatchSourceDates(
              runner,
              target,
              dates,
              options.localWatchPath ?? null,
            );
            if (calendarFilter) {
              fetched = fetched.filter(
                (ev) =>
                  ev.calendar?.toLowerCase() === calendarFilter ||
                  ev.workspace?.toLowerCase() === calendarFilter,
              );
            }
          }
          if (!includeRestrictedDetails && isSourceKeyRestricted(options, target.key)) {
            fetched = fetched.map(scrubRestrictedEvent);
          }
          return {
            status: { source: target.key, kind: target.kind, ok: true, count: fetched.length },
            events: fetched,
          };
        } catch (error) {
          return {
            status: {
              source: target.key,
              kind: target.kind,
              ok: false,
              count: 0,
              error: clipError(error),
            },
            events: [],
          };
        }
      },
    ),
  );

  const events = perTarget
    .flatMap((r) => r.events)
    .sort((a, b) => {
      if (a.date !== b.date) return a.date < b.date ? -1 : 1;
      if (a.all_day !== b.all_day) return a.all_day ? -1 : 1;
      const aStart = a.start ?? "";
      const bStart = b.start ?? "";
      if (aStart !== bStart) return aStart < bStart ? -1 : 1;
      return a.title.localeCompare(b.title);
    })
    .slice(0, MAX_EVENTS);

  return {
    from_date: firstDate,
    to_date: lastDate,
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    sources_queried: targets.map((t) => t.key),
    sources: perTarget.map((r) => r.status),
    count: events.length,
    events,
  };
}

const CLOCK_TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** Parses strict 24-hour HH:MM into { hours, minutes }. */
export function parseClockTime(input: string): { hours: number; minutes: number } {
  const match = CLOCK_TIME_RE.exec(input.trim());
  if (!match) {
    throw new Error(`Invalid time "${input}" (expected 24-hour HH:MM, e.g. "09:00")`);
  }
  return { hours: Number(match[1]), minutes: Number(match[2]) };
}

function isDeclinedOrFree(ev: UnifiedCalendarEvent): boolean {
  if (ev.availability === "free") return true;
  const resp = ev.response?.trim().toLowerCase();
  if (resp === "no" || resp === "declined") return true;
  return false;
}

/**
 * Computes available open time slots across all configured calendar sources
 * (Apple Calendar + Watch Outlook) within working hours, respecting optional buffer padding.
 */
export async function findUnifiedCalendarFreeSlots(
  options: CalendarAgendaOptions,
  query: {
    date: string;
    days?: number;
    durationMinutes?: number;
    workStart?: string;
    workEnd?: string;
    bufferMinutes?: number;
    sources?: readonly string[];
    calendar?: string;
    includeRestricted?: boolean;
  },
): Promise<CalendarFreeSlotsResponse> {
  const days = query.days ?? 1;
  const durationMinutes = query.durationMinutes ?? 30;
  const workStart = query.workStart ?? "09:00";
  const workEnd = query.workEnd ?? "17:00";
  const bufferMinutes = query.bufferMinutes ?? 0;
  const includeRestrictedDetails = shouldIncludeRestrictedDetails(query);

  if (!Number.isInteger(durationMinutes) || durationMinutes < 5 || durationMinutes > 480) {
    throw new Error("duration_minutes must be an integer between 5 and 480");
  }
  if (!Number.isInteger(bufferMinutes) || bufferMinutes < 0 || bufferMinutes > 120) {
    throw new Error("buffer_minutes must be an integer between 0 and 120");
  }
  const startClock = parseClockTime(workStart);
  const endClock = parseClockTime(workEnd);
  if (endClock.hours * 60 + endClock.minutes <= startClock.hours * 60 + startClock.minutes) {
    throw new Error("work_end must be later than work_start");
  }

  const dates = expandDateRange(query.date, days);
  const agenda = await queryUnifiedCalendarAgenda(options, {
    date: query.date,
    days,
    sources: query.sources,
    calendar: query.calendar,
    includeRestricted: includeRestrictedDetails,
  });

  const bufferMs = bufferMinutes * 60_000;
  const minSlotMs = durationMinutes * 60_000;
  const slots: CalendarFreeSlot[] = [];
  const allDayEvents: CalendarFreeSlotsResponse["all_day_events"] = [];

  for (const ev of agenda.events) {
    if (ev.all_day) {
      if (!includeRestrictedDetails && isSourceKeyRestricted(options, ev.source)) {
        continue;
      }
      allDayEvents.push({
        date: ev.date,
        title: ev.title,
        source: ev.source,
        ...(ev.calendar ? { calendar: ev.calendar } : {}),
      });
    }
  }

  for (const dateStr of dates) {
    const day = parseCalendarDate(dateStr);
    const windowStart = new Date(
      day.getFullYear(),
      day.getMonth(),
      day.getDate(),
      startClock.hours,
      startClock.minutes,
      0,
      0,
    ).getTime();
    const windowEnd = new Date(
      day.getFullYear(),
      day.getMonth(),
      day.getDate(),
      endClock.hours,
      endClock.minutes,
      0,
      0,
    ).getTime();

    const busy: Array<{ start: number; end: number }> = [];
    for (const ev of agenda.events) {
      if (ev.all_day || isDeclinedOrFree(ev) || !ev.start || !ev.end) continue;
      const evStart = Date.parse(ev.start);
      const evEnd = Date.parse(ev.end);
      if (!Number.isFinite(evStart) || !Number.isFinite(evEnd) || evEnd <= evStart) continue;
      const clampedStart = Math.max(windowStart, evStart - bufferMs);
      const clampedEnd = Math.min(windowEnd, evEnd + bufferMs);
      if (clampedEnd > clampedStart) {
        busy.push({ start: clampedStart, end: clampedEnd });
      }
    }

    busy.sort((a, b) => a.start - b.start || a.end - b.end);
    const merged: Array<{ start: number; end: number }> = [];
    for (const block of busy) {
      const prev = merged.at(-1);
      if (!prev || block.start > prev.end) {
        merged.push({ ...block });
      } else if (block.end > prev.end) {
        prev.end = block.end;
      }
    }

    let cursor = windowStart;
    for (const block of merged) {
      if (block.start - cursor >= minSlotMs) {
        slots.push({
          date: dateStr,
          start: new Date(cursor).toISOString(),
          end: new Date(block.start).toISOString(),
          duration_minutes: Math.floor((block.start - cursor) / 60_000),
        });
      }
      cursor = Math.max(cursor, block.end);
    }
    if (windowEnd - cursor >= minSlotMs) {
      slots.push({
        date: dateStr,
        start: new Date(cursor).toISOString(),
        end: new Date(windowEnd).toISOString(),
        duration_minutes: Math.floor((windowEnd - cursor) / 60_000),
      });
    }
  }

  return {
    from_date: agenda.from_date,
    to_date: agenda.to_date,
    timezone: agenda.timezone,
    duration_minutes: durationMinutes,
    work_start: workStart,
    work_end: workEnd,
    buffer_minutes: bufferMinutes,
    sources_queried: agenda.sources_queried,
    sources: agenda.sources,
    total_slots: slots.length,
    slots,
    all_day_events: allDayEvents,
  };
}

/**
 * Registers the unified `calendar_agenda` and `calendar_free_slots` tools when at least one
 * calendar source (macOS Calendar, local watch, or remote watch pull_sources) is configured.
 */
export function createCalendarAgendaTool(options: CalendarAgendaOptions) {
  const { defaultNames, allAllowedNames } = describeAvailableSources(options);
  if (allAllowedNames.length === 0) return [];

  const sourceHint =
    defaultNames.length > 0
      ? `Default sources ("all"): ${defaultNames.join(", ")}.`
      : `Available sources: ${allAllowedNames.join(", ")}.`;

  return [
    defineTool({
      name: "calendar_agenda",
      description: `Read calendar events (1–7 days) across configured Apple Calendar ("apple") and Watch Outlook sources. ${sourceHint} Restricted hosts are anonymized as "Busy (restricted)" by default; set include_restricted: true or name a restricted source for full details (taints session restricted). Event text is untrusted.`,
      parameters: Type.Object(
        {
          date: Type.String({
            minLength: 10,
            maxLength: 10,
            description: "Target date in YYYY-MM-DD format (local timezone).",
          }),
          days: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: MAX_DAYS,
              description: "Number of consecutive days starting at date (default: 1, max: 7).",
            }),
          ),
          sources: Type.Optional(
            Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
              maxItems: 16,
              description: `Sources to query (default: all). Allowed: all, ${allAllowedNames.join(", ")} (or "<host>:<workspace>" / "watch:<host>").`,
            }),
          ),
          calendar: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 128,
              description: "Optional calendar name/account filter (case-insensitive).",
            }),
          ),
          include_restricted: Type.Optional(
            Type.Boolean({
              description:
                "Include unredacted restricted-host events (default: false; sets confidentiality: restricted).",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args) {
        const includeRestrictedDetails = shouldIncludeRestrictedDetails({
          sources: args.sources,
          includeRestricted: args.include_restricted,
        });
        const result = await queryUnifiedCalendarAgenda(options, {
          date: args.date,
          days: args.days,
          sources: args.sources,
          calendar: args.calendar,
          includeRestricted: includeRestrictedDetails,
        });
        const labelDetails = computeCalendarResultLabelDetails(
          options,
          result.sources_queried,
          includeRestrictedDetails,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          details: labelDetails,
        };
      },
    }),
    defineTool({
      name: "calendar_free_slots",
      description: `Find open working-hour blocks across Apple Calendar and Watch Outlook sources. Ignores declined/free events; omits restricted all-day titles by default (set include_restricted: true or name a restricted source to include them). ${sourceHint}`,
      parameters: Type.Object(
        {
          date: Type.String({
            minLength: 10,
            maxLength: 10,
            description: "Start date in YYYY-MM-DD format (local timezone).",
          }),
          days: Type.Optional(
            Type.Integer({
              minimum: 1,
              maximum: MAX_DAYS,
              description: "Number of consecutive days starting at date (default: 1, max: 7).",
            }),
          ),
          duration_minutes: Type.Optional(
            Type.Integer({
              minimum: 5,
              maximum: 480,
              description: "Minimum open slot length in minutes (default: 30).",
            }),
          ),
          work_start: Type.Optional(
            Type.String({
              minLength: 5,
              maxLength: 5,
              description: 'Working-day start time in 24-hour HH:MM local time (default: "09:00").',
            }),
          ),
          work_end: Type.Optional(
            Type.String({
              minLength: 5,
              maxLength: 5,
              description: 'Working-day end time in 24-hour HH:MM local time (default: "17:00").',
            }),
          ),
          buffer_minutes: Type.Optional(
            Type.Integer({
              minimum: 0,
              maximum: 120,
              description: "Optional buffer minutes before/after busy meetings (default: 0).",
            }),
          ),
          sources: Type.Optional(
            Type.Array(Type.String({ minLength: 1, maxLength: 128 }), {
              maxItems: 16,
              description: `Sources to query (default: all). Allowed: all, ${allAllowedNames.join(", ")} (or "<host>:<workspace>" / "watch:<host>").`,
            }),
          ),
          calendar: Type.Optional(
            Type.String({
              minLength: 1,
              maxLength: 128,
              description: "Optional calendar name/account filter (case-insensitive).",
            }),
          ),
          include_restricted: Type.Optional(
            Type.Boolean({
              description:
                "Include restricted-host all-day titles (default: false; sets confidentiality: restricted).",
            }),
          ),
        },
        { additionalProperties: false },
      ),
      replay: "safe",
      async execute(args) {
        const includeRestrictedDetails = shouldIncludeRestrictedDetails({
          sources: args.sources,
          includeRestricted: args.include_restricted,
        });
        const result = await findUnifiedCalendarFreeSlots(options, {
          date: args.date,
          days: args.days,
          durationMinutes: args.duration_minutes,
          workStart: args.work_start,
          workEnd: args.work_end,
          bufferMinutes: args.buffer_minutes,
          sources: args.sources,
          calendar: args.calendar,
          includeRestricted: includeRestrictedDetails,
        });
        const labelDetails = computeCalendarResultLabelDetails(
          options,
          result.sources_queried,
          includeRestrictedDetails,
        );
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          details: labelDetails,
        };
      },
    }),
  ];
}
