import type { Database } from "bun:sqlite";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Context } from "@earendil-works/chord";
import type { ToolCall } from "@earendil-works/pi-ai";
import { hook, ToolTask } from "@earendil-works/pi-durable";
import type {
  AgentConfig,
  GithubConfig,
  HomeAssistantConfig,
  McpServerConfig,
  McpServerConfigInput,
  TrustProfile,
} from "../config.ts";
import { validateGithubMutationScope } from "../github/client.ts";
import { GITHUB_MUTATING_TOOL_SET } from "../github/tools.ts";
import { validateHomeAssistantServiceCall } from "../home-assistant/tools.ts";
import { collectMcpToolPolicies, type McpResolvedToolPolicy } from "../mcp/bridge.ts";
import { MEALIE_MUTATING_TOOL_SET } from "../mealie/tools.ts";
import { SEERR_MUTATING_TOOL_SET } from "../media/tools.ts";
import { SPARKYFITNESS_MUTATING_TOOL_SET } from "../sparkyfitness/tools.ts";

export type PolicyDecision =
  | { tier: "allow" }
  | { tier: "deny"; reason: string }
  | { tier: "approve"; summary: string };

export interface PolicyEvalContext {
  sourceHost?: string;
  sourceHosts?: readonly string[];
}

export type TurnSourceHostsResolver = (
  // biome-ignore lint/suspicious/noExplicitAny: TaskRuntime generic parameters come from Pi Durable's ToolTask hook
  runtime: any,
  context: Context,
) => Promise<readonly string[]> | readonly string[];

export interface ApprovalPresentation {
  title: string;
  hostBadge: string | null;
  warnings: string[];
  previewJson: string;
}

export interface ApprovalRecord {
  id: string;
  toolName: string;
  argsJson: string;
  argsHash: string;
  actionHash: string;
  summary: string;
  title: string;
  hostBadge: string | null;
  warnings: string[];
  previewJson: string;
  status: "pending" | "approved" | "denied" | "consumed" | "expired";
  createdAt: number;
  expiresAt: number;
  resolvedAt: number | null;
}

export type ApprovalResolveError =
  | "not_found"
  | "already_resolved"
  | "expired"
  | "action_hash_mismatch";

export type ApprovalResolveResult =
  | { ok: true; approval: ApprovalRecord }
  | { ok: false; error: ApprovalResolveError };

export interface ResolveApprovalOptions {
  expectedHash?: string;
  now?: number;
}

export type ApprovalRequestHandler = (approval: ApprovalRecord) => Promise<void> | void;

const DEFAULT_APPROVAL_TTL_MS = 15 * 60_000;
const HEX_64_RE = /^[0-9a-f]{64}$/;
const PREFIXED_HASH_RE = /^sha256:[0-9a-f]{64}$/;
const MAX_PREVIEW_JSON_CHARS = 1024;
const MAX_PREVIEW_STRING_CHARS = 160;
const MAX_PREVIEW_ARRAY_ITEMS = 6;
const MAX_PREVIEW_OBJECT_KEYS = 12;
const MAX_PREVIEW_DEPTH = 4;

/**
 * Canonical deterministic JSON representation per RFC 8785 (JCS)
 * for tamper-resistant approval binding (aligned with Unharness USP `action_hash`).
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "number":
      if (!Number.isFinite(value)) {
        throw new TypeError(`Cannot canonicalize non-finite number: ${String(value)}`);
      }
      return Object.is(value, -0) ? "0" : JSON.stringify(value);
    case "string":
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
      }
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
    }
    default:
      throw new TypeError(`Unsupported value type for JCS canonicalization: ${typeof value}`);
  }
}

export function hashToolInvocation(toolName: string, args: unknown): string {
  return createHash("sha256")
    .update(toolName)
    .update("\0")
    .update(canonicalJson(args ?? {}))
    .digest("hex");
}

/** Formats a 64-char hex digest as a canonical USP `action_hash` (`sha256:<hex>`). */
export function formatActionHash(argsHash: string): string {
  return argsHash.startsWith("sha256:") ? argsHash : `sha256:${argsHash}`;
}

/** Computes the canonical USP `action_hash` (`sha256:<hex>`) for a tool invocation. */
export function hashToolAction(toolName: string, args: unknown): string {
  return `sha256:${hashToolInvocation(toolName, args)}`;
}

function constantTimeEqualUtf8(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, "utf8");
  const bBuf = Buffer.from(b, "utf8");
  if (aBuf.byteLength !== bBuf.byteLength) return false;
  return timingSafeEqual(aBuf, bBuf);
}

function matchesExpectedHash(argsHash: string, expectedHash: string): boolean {
  if (PREFIXED_HASH_RE.test(expectedHash)) {
    return constantTimeEqualUtf8(`sha256:${argsHash}`, expectedHash);
  }
  if (HEX_64_RE.test(expectedHash)) {
    return constantTimeEqualUtf8(argsHash, expectedHash);
  }
  return false;
}

const MAX_MCP_PREVIEW_CHARS = 160;

function trimBounded(raw: string, maxChars: number): string {
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

function readStringField(args: Record<string, unknown>, keys: readonly string[]): string | null {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return value.trim();
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return String(value);
    }
  }
  return null;
}

/**
 * Detects whether a `memory_save` payload (or its triggering turn's source hosts)
 * references a `restricted` host via `tenant`, `tags`, `source_ref`, or `sourceHosts`.
 */
export function findRestrictedHostInMemoryArgs(
  args: Record<string, unknown>,
  restrictedHosts: ReadonlySet<string>,
  sourceHosts?: readonly string[],
): string | null {
  if (restrictedHosts.size === 0) return null;

  const tenant = typeof args.tenant === "string" ? args.tenant.trim() : "";
  if (tenant && restrictedHosts.has(tenant.toLowerCase())) {
    return tenant;
  }

  if (Array.isArray(args.tags)) {
    for (const tag of args.tags) {
      if (typeof tag === "string") {
        const trimmed = tag.trim();
        if (trimmed && restrictedHosts.has(trimmed.toLowerCase())) {
          return trimmed;
        }
      }
    }
  }

  const sourceRef = typeof args.source_ref === "string" ? args.source_ref.trim().toLowerCase() : "";
  if (sourceRef) {
    for (const host of restrictedHosts) {
      if (
        sourceRef === host ||
        sourceRef.startsWith(`${host}:`) ||
        sourceRef.startsWith(`${host}/`) ||
        sourceRef.endsWith(`:${host}`) ||
        sourceRef.includes(`:${host}:`) ||
        sourceRef.includes(`:${host}/`) ||
        sourceRef.includes(`host=${host}`)
      ) {
        return host;
      }
    }
  }

  if (sourceHosts) {
    for (const host of sourceHosts) {
      const trimmed = host.trim();
      if (trimmed && restrictedHosts.has(trimmed.toLowerCase())) {
        return trimmed;
      }
    }
  }

  return null;
}

function summarizeMcpCall(meta: McpResolvedToolPolicy, args: Record<string, unknown>): string {
  const hostBadge =
    meta.trustProfile === "restricted"
      ? `[host: ${meta.host} | restricted]`
      : `[host: ${meta.host}]`;
  const parts: string[] = [`${hostBadge} ${meta.rawToolName}`];

  const itemKey = readStringField(args, ["item_key"]);
  const draftId = readStringField(args, ["draft_id"]);
  const target = readStringField(args, ["target"]);
  const emoji = readStringField(args, ["emoji"]);
  const fallbackId =
    !itemKey && !draftId && !target
      ? readStringField(args, ["id", "service", "job", "channel", "title"])
      : null;

  if (itemKey) parts.push(`item=${trimBounded(itemKey, 96)}`);
  if (draftId) parts.push(`draft=${trimBounded(draftId, 64)}`);
  if (target) parts.push(`target=${trimBounded(target, 64)}`);
  if (emoji) parts.push(`emoji=${trimBounded(emoji, 32)}`);
  if (fallbackId) parts.push(`target=${trimBounded(fallbackId, 64)}`);

  const body = readStringField(args, ["text", "body", "message"]);
  if (body) {
    parts.push(`"${trimBounded(body, MAX_MCP_PREVIEW_CHARS)}"`);
  }

  if (parts.length === 1 && Object.keys(args).length > 0) {
    parts.push(trimBounded(JSON.stringify(args), MAX_MCP_PREVIEW_CHARS));
  }

  return parts.join(" · ");
}

function summarizeCall(
  toolName: string,
  args: Record<string, unknown>,
  mcpMeta?: McpResolvedToolPolicy,
): string {
  if (mcpMeta) {
    return summarizeMcpCall(mcpMeta, args);
  }
  switch (toolName) {
    case "imessage_send":
      return `Send iMessage to ${String(args.to ?? "?")} : "${String(args.text ?? "").slice(0, 160)}"`;
    case "calendar_create": {
      const topCal = typeof args.calendar === "string" ? args.calendar.trim() : "";
      if (Array.isArray(args.events) && args.events.length > 0) {
        const items = args.events.filter(
          (item): item is Record<string, unknown> =>
            typeof item === "object" && item !== null && !Array.isArray(item),
        );
        const calendars = new Set(
          items
            .map((item) =>
              typeof item.calendar === "string" && item.calendar.trim()
                ? item.calendar.trim()
                : topCal,
            )
            .filter(Boolean),
        );
        const calLabel =
          calendars.size === 1
            ? ` in "${[...calendars][0]}"`
            : calendars.size > 1
              ? ` across ${calendars.size} calendars`
              : "";
        const preview = items
          .slice(0, 4)
          .map(
            (item) =>
              `"${String(item.title ?? "?").slice(0, 48)}" (${String(item.start_iso ?? "?")})`,
          )
          .join(", ");
        const extra = items.length > 4 ? ` (+${items.length - 4} more)` : "";
        return `Create ${items.length} calendar event${items.length === 1 ? "" : "s"}${calLabel}: ${preview}${extra}`;
      }
      const calSuffix = topCal ? ` in "${topCal}"` : "";
      return `Create calendar event "${String(args.title ?? "?")}"${calSuffix} (${String(args.start_iso ?? "?")} → ${String(args.end_iso ?? "?")})`;
    }
    case "calendar_update": {
      const label =
        typeof args.title === "string" && args.title.trim()
          ? `"${args.title.trim().slice(0, 60)}"`
          : `event ${String(args.id ?? "?").slice(0, 36)}`;
      const cal =
        typeof args.calendar === "string" && args.calendar.trim() ? args.calendar.trim() : "";
      const targetCal =
        typeof args.target_calendar === "string" && args.target_calendar.trim()
          ? args.target_calendar.trim()
          : "";
      const calInfo =
        cal && targetCal && cal.toLowerCase() !== targetCal.toLowerCase()
          ? ` (${cal} → ${targetCal})`
          : targetCal
            ? ` (→ ${targetCal})`
            : cal
              ? ` in "${cal}"`
              : "";
      const timeInfo =
        args.start_iso || args.end_iso
          ? ` [${String(args.start_iso ?? "…")} → ${String(args.end_iso ?? "…")}]`
          : "";
      const spanInfo = args.span === "future" ? " (this & future)" : "";
      return `Update calendar ${label}${calInfo}${timeInfo}${spanInfo}`;
    }
    case "calendar_delete": {
      const label =
        typeof args.title === "string" && args.title.trim()
          ? `"${args.title.trim().slice(0, 60)}"`
          : `event ${String(args.id ?? "?").slice(0, 36)}`;
      const cal =
        typeof args.calendar === "string" && args.calendar.trim()
          ? ` from "${args.calendar.trim()}"`
          : "";
      const spanInfo = args.span === "future" ? " (this & future)" : "";
      return `Delete calendar ${label}${cal}${spanInfo}`;
    }
    case "reminders_add":
      return `Add reminder in "${String(args.list ?? "default")}": ${String(args.title ?? "?")}`;
    case "reminders_complete":
      return `Complete reminder ${String(args.id ?? "?")} in "${String(args.list ?? "default")}"`;
    case "notes_append":
      return `Append to Apple Note "${String(args.title ?? "?")}" in folder "${String(args.folder ?? "Notes")}"`;
    case "herdr_agent_start": {
      const wt =
        args.use_primary_checkout === true
          ? "primary checkout"
          : `worktree ${String(args.worktree_branch ?? `agent/${String(args.name ?? "?")}`)}`;
      const promptPreview = args.prompt ? ` — "${String(args.prompt).slice(0, 140)}"` : "";
      return `Start Herdr ${String(args.kind ?? "pi")} agent "${String(args.name ?? "?")}" in ${String(args.cwd ?? "?")} (${wt})${promptPreview}`;
    }
    case "herdr_agent_prompt":
      return `Prompt Herdr agent "${String(args.target ?? "?")}": "${String(args.prompt ?? "").slice(0, 160)}"`;
    case "herdr_pane_close":
      return `Close Herdr pane/agent "${String(args.target ?? "?")}"`;
    case "system_action": {
      const action = String(args.action ?? "?");
      switch (action) {
        case "keep_awake":
          return `Keep host awake for ${String(args.duration_minutes ?? 60)} min (caffeinate)`;
        case "cancel_keep_awake":
          return "Cancel active agent keep-awake (caffeinate)";
        case "sleep_display":
          return "Put host display to sleep now";
        case "service_restart":
          return `Restart launchd service "${String(args.label ?? "?")}"`;
        case "audio_set": {
          const parts: string[] = [];
          if (typeof args.volume === "number") parts.push(`volume=${args.volume}%`);
          if (typeof args.muted === "boolean") parts.push(args.muted ? "muted" : "unmuted");
          return `Set host audio (${parts.join(", ") || "no change"})`;
        }
        default:
          return `Run system_action(${action})`;
      }
    }
    case "ha_call_service": {
      const domain = typeof args.domain === "string" ? args.domain.trim() : "?";
      const service = typeof args.service === "string" ? args.service.trim() : "?";
      const targets: string[] = [];
      if (typeof args.entity_id === "string" && args.entity_id.trim()) {
        targets.push(args.entity_id.trim());
      } else if (Array.isArray(args.entity_id)) {
        for (const item of args.entity_id) {
          if (typeof item === "string" && item.trim()) targets.push(item.trim());
        }
      }
      if (typeof args.area_id === "string" && args.area_id.trim()) {
        targets.push(`area:${args.area_id.trim()}`);
      }
      const targetStr =
        targets.length > 0
          ? ` on ${targets.slice(0, 4).join(", ")}${targets.length > 4 ? ` (+${targets.length - 4} more)` : ""}`
          : "";
      return `Call Home Assistant service ${domain}.${service}${targetStr}`;
    }
    case "schedule_create": {
      const label = String(args.label ?? "?");
      const cadence =
        typeof args.cron === "string" && args.cron.trim()
          ? `cron "${args.cron.trim()}"${typeof args.timezone === "string" && args.timezone.trim() ? ` (${args.timezone.trim()})` : ""}`
          : typeof args.every_minutes === "number"
            ? `every ${args.every_minutes}m`
            : "?";
      const modelSuffix = args.model === "deep" ? " [deep]" : "";
      const goalPreview = args.goal ? ` — "${String(args.goal).slice(0, 140)}"` : "";
      return `Create recurring schedule "${label}" (${cadence})${modelSuffix}${goalPreview}`;
    }
    case "schedule_update": {
      const id = String(args.id ?? "?");
      const fields: string[] = [];
      if (args.label !== undefined) fields.push(`label="${String(args.label)}"`);
      if (typeof args.cron === "string") fields.push(`cron="${args.cron}"`);
      if (typeof args.timezone === "string") fields.push(`tz=${args.timezone}`);
      if (typeof args.every_minutes === "number") fields.push(`every ${args.every_minutes}m`);
      if (args.model !== undefined) fields.push(`model=${String(args.model)}`);
      if (args.goal !== undefined) fields.push(`goal="${String(args.goal).slice(0, 100)}"`);
      return `Update recurring schedule ${id}${fields.length > 0 ? ` (${fields.join(", ")})` : ""}`;
    }
    case "mealie_mealplan_add": {
      const date = String(args.date ?? "?");
      const entryType = String(args.entry_type ?? "?");
      const target =
        typeof args.title === "string" && args.title.trim()
          ? `"${trimBounded(args.title, 80)}"`
          : args.recipe_id
            ? `recipe ${trimBounded(String(args.recipe_id), 64)}`
            : "?";
      return `Add Mealie ${entryType} meal plan on ${date}: ${target}`;
    }
    case "mealie_shopping_item_add": {
      const qty = typeof args.quantity === "number" ? `${args.quantity}x ` : "";
      return `Add Mealie shopping item ${qty}"${trimBounded(String(args.note ?? "?"), 100)}" to list ${trimBounded(String(args.list_id ?? "?"), 64)}`;
    }
    case "sparkyfitness_log_entry": {
      const type = trimBounded(String(args.type ?? "?"), 32);
      const val = String(args.value ?? "?");
      const date = typeof args.date === "string" && args.date.trim() ? ` on ${args.date}` : "";
      return `Log SparkyFitness ${type} entry (${val})${date}`;
    }
    case "sparkyfitness_log_workout": {
      const activity = trimBounded(String(args.activity_type ?? "?"), 80);
      const mins = String(args.duration_minutes ?? "?");
      const date = typeof args.date === "string" && args.date.trim() ? ` on ${args.date}` : "";
      return `Log SparkyFitness workout "${activity}" (${mins}m)${date}`;
    }
    case "github_comment_create": {
      const repo = trimBounded(String(args.repo ?? "?"), 96);
      const num = String(args.issue_number ?? "?");
      const body = trimBounded(String(args.body ?? ""), 140);
      return `Comment on GitHub ${repo}#${num}: "${body}"`;
    }
    case "github_issue_create": {
      const repo = trimBounded(String(args.repo ?? "?"), 96);
      const title = trimBounded(String(args.title ?? "?"), 100);
      return `Create GitHub issue in ${repo}: "${title}"`;
    }
    case "github_issue_edit": {
      const repo = trimBounded(String(args.repo ?? "?"), 96);
      const num = String(args.issue_number ?? "?");
      const fields: string[] = [];
      if (typeof args.title === "string") fields.push(`title="${trimBounded(args.title, 60)}"`);
      if (typeof args.state === "string") fields.push(`state=${args.state}`);
      if (Array.isArray(args.labels)) fields.push(`labels=${args.labels.length}`);
      return `Edit GitHub issue ${repo}#${num}${fields.length > 0 ? ` (${fields.join(", ")})` : ""}`;
    }
    case "github_pr_create": {
      const repo = trimBounded(String(args.repo ?? "?"), 96);
      const title = trimBounded(String(args.title ?? "?"), 100);
      const head = trimBounded(String(args.head ?? "?"), 48);
      const base = trimBounded(String(args.base ?? "?"), 48);
      return `Create GitHub PR in ${repo} (${head} -> ${base}): "${title}"`;
    }
    case "github_pr_edit": {
      const repo = trimBounded(String(args.repo ?? "?"), 96);
      const num = String(args.pull_number ?? "?");
      const fields: string[] = [];
      if (typeof args.title === "string") fields.push(`title="${trimBounded(args.title, 60)}"`);
      if (typeof args.state === "string") fields.push(`state=${args.state}`);
      if (typeof args.base === "string") fields.push(`base=${trimBounded(args.base, 48)}`);
      return `Edit GitHub PR ${repo}#${num}${fields.length > 0 ? ` (${fields.join(", ")})` : ""}`;
    }
    case "github_labels_add": {
      const repo = trimBounded(String(args.repo ?? "?"), 96);
      const num = String(args.issue_number ?? "?");
      const labels = Array.isArray(args.labels)
        ? args.labels.map((l) => trimBounded(String(l), 32)).join(", ")
        : "?";
      return `Add GitHub labels [${labels}] to ${repo}#${num}`;
    }
    case "github_reaction_add": {
      const repo = trimBounded(String(args.repo ?? "?"), 96);
      const target =
        args.comment_id !== undefined
          ? `comment ${String(args.comment_id)}`
          : `#${String(args.issue_number ?? "?")}`;
      return `Add GitHub reaction ${String(args.content ?? "?")} on ${repo} ${target}`;
    }
    case "seerr_request_create": {
      const mediaType = String(args.media_type ?? "media");
      const mediaId = String(args.media_id ?? "?");
      const title =
        typeof args.title === "string" && args.title.trim()
          ? `"${trimBounded(args.title, 80)}" `
          : "";
      const quality = args.is_4k ? " [4K]" : "";
      const seasons =
        args.seasons === "all"
          ? " (all seasons)"
          : Array.isArray(args.seasons) && args.seasons.length > 0
            ? ` (seasons ${args.seasons.slice(0, 8).join(",")})`
            : "";
      return `Request ${mediaType} in Seerr: ${title}(TMDB ${mediaId})${seasons}${quality}`;
    }
    case "seerr_request_modify": {
      const action = String(args.action ?? "modify");
      const requestId = String(args.request_id ?? "?");
      return `${action.charAt(0).toUpperCase() + action.slice(1)} Seerr request #${requestId}`;
    }
    default:
      return `Run ${toolName}(${JSON.stringify(args).slice(0, 160)})`;
  }
}

function sanitizePreviewValue(value: unknown, maxStrChars: number, depth = 0): unknown {
  if (value === null) return null;
  switch (typeof value) {
    case "boolean":
      return value;
    case "number":
      if (!Number.isFinite(value)) return String(value);
      return Object.is(value, -0) ? 0 : value;
    case "string":
      return trimBounded(value, maxStrChars);
    case "object": {
      if (Array.isArray(value)) {
        if (depth >= MAX_PREVIEW_DEPTH) {
          return `[${value.length} items]`;
        }
        const sliced = value
          .slice(0, MAX_PREVIEW_ARRAY_ITEMS)
          .map((item) =>
            item === undefined ? null : sanitizePreviewValue(item, maxStrChars, depth + 1),
          );
        if (value.length > MAX_PREVIEW_ARRAY_ITEMS) {
          sliced.push(`… (+${value.length - MAX_PREVIEW_ARRAY_ITEMS} more)`);
        }
        return sliced;
      }
      if (depth >= MAX_PREVIEW_DEPTH) {
        return { _truncated: true };
      }
      const entries = Object.entries(value as Record<string, unknown>).filter(
        ([, v]) => v !== undefined,
      );
      const out: Record<string, unknown> = {};
      for (const [k, v] of entries.slice(0, MAX_PREVIEW_OBJECT_KEYS)) {
        out[k] = sanitizePreviewValue(v, maxStrChars, depth + 1);
      }
      if (entries.length > MAX_PREVIEW_OBJECT_KEYS) {
        out._more_keys = entries.length - MAX_PREVIEW_OBJECT_KEYS;
      }
      return out;
    }
    default:
      return String(value);
  }
}

function buildBoundedPreview(raw: Record<string, unknown>): string {
  for (const strLimit of [MAX_PREVIEW_STRING_CHARS, 64, 24]) {
    const candidate = canonicalJson(sanitizePreviewValue(raw, strLimit));
    if (candidate.length <= MAX_PREVIEW_JSON_CHARS) {
      return candidate;
    }
  }
  const keys = Object.keys(raw)
    .slice(0, MAX_PREVIEW_OBJECT_KEYS)
    .map((k) => trimBounded(k, 48));
  return canonicalJson({ _truncated: true, keys });
}

function detectCrossHostSourceForTarget(
  targetHost: string,
  evalContext?: PolicyEvalContext,
): string | null {
  const sourceHosts: string[] = [];
  if (evalContext?.sourceHost?.trim()) sourceHosts.push(evalContext.sourceHost.trim());
  if (evalContext?.sourceHosts) {
    for (const host of evalContext.sourceHosts) {
      if (host.trim()) sourceHosts.push(host.trim());
    }
  }
  const targetLower = targetHost.trim().toLowerCase();
  return sourceHosts.find((src) => src.toLowerCase() !== targetLower) ?? null;
}

function detectCrossHostSource(
  mcpMeta: McpResolvedToolPolicy | undefined,
  evalContext?: PolicyEvalContext,
): string | null {
  if (!mcpMeta?.isMutating) return null;
  return detectCrossHostSourceForTarget(mcpMeta.host, evalContext);
}

function dedupeWarnings(warnings: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of warnings) {
    const trimmed = w.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function buildApprovalPresentation(
  toolName: string,
  args: Record<string, unknown>,
  summary: string,
  mcpMeta: McpResolvedToolPolicy | undefined,
  restrictedHosts: ReadonlySet<string>,
  evalContext?: PolicyEvalContext,
): ApprovalPresentation {
  const warnings: string[] = [];
  const crossHostSource = detectCrossHostSource(mcpMeta, evalContext);
  if (crossHostSource && mcpMeta) {
    warnings.push(`CROSS-HOST WARNING (source: ${crossHostSource} -> target: ${mcpMeta.host})`);
  } else if (GITHUB_MUTATING_TOOL_SET.has(toolName)) {
    const githubCrossHost = detectCrossHostSourceForTarget("github", evalContext);
    if (githubCrossHost) {
      warnings.push(`CROSS-HOST WARNING (source: ${githubCrossHost} -> target: github)`);
    }
  }
  if (warnings.length === 0 && summary.startsWith("CROSS-HOST WARNING")) {
    const firstLine = summary.split("\n", 1)[0]?.trim();
    if (firstLine) warnings.push(firstLine);
  }

  if (mcpMeta) {
    if (mcpMeta.trustProfile === "restricted") {
      warnings.push("RESTRICTED");
    }
    return {
      title: `${mcpMeta.rawToolName} on ${mcpMeta.host}`,
      hostBadge: mcpMeta.host,
      warnings: dedupeWarnings(warnings),
      previewJson: buildBoundedPreview(args),
    };
  }

  switch (toolName) {
    case "imessage_send":
      return {
        title: `Send iMessage to ${trimBounded(String(args.to ?? "?"), 64)}`,
        hostBadge: "local",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({ to: args.to, text: args.text }),
      };
    case "calendar_create": {
      const topCal = typeof args.calendar === "string" ? args.calendar.trim() : "";
      if (Array.isArray(args.events) && args.events.length > 0) {
        const items = args.events.filter(
          (item): item is Record<string, unknown> =>
            typeof item === "object" && item !== null && !Array.isArray(item),
        );
        const calendars = new Set(
          items
            .map((item) =>
              typeof item.calendar === "string" && item.calendar.trim()
                ? item.calendar.trim()
                : topCal,
            )
            .filter(Boolean),
        );
        const calLabel =
          calendars.size === 1
            ? ` in "${[...calendars][0]}"`
            : calendars.size > 1
              ? ` across ${calendars.size} calendars`
              : "";
        return {
          title: `Create ${items.length} calendar event${items.length === 1 ? "" : "s"}${calLabel}`,
          hostBadge: "local",
          warnings: dedupeWarnings(warnings),
          previewJson: buildBoundedPreview({
            calendar: topCal || undefined,
            count: items.length,
            events: items.map((item) => ({
              title: item.title,
              calendar: item.calendar,
              start_iso: item.start_iso,
              end_iso: item.end_iso,
            })),
          }),
        };
      }
      return {
        title: `Create calendar event "${trimBounded(String(args.title ?? "?"), 64)}"`,
        hostBadge: "local",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          title: args.title,
          calendar: topCal || undefined,
          start_iso: args.start_iso,
          end_iso: args.end_iso,
          location: args.location,
          notes: args.notes,
        }),
      };
    }
    case "calendar_update": {
      const label =
        typeof args.title === "string" && args.title.trim()
          ? `"${trimBounded(args.title, 60)}"`
          : `event ${trimBounded(String(args.id ?? "?"), 36)}`;
      return {
        title: `Update calendar ${label}`,
        hostBadge: "local",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          id: args.id,
          title: args.title,
          calendar: args.calendar,
          target_calendar: args.target_calendar,
          start_iso: args.start_iso,
          end_iso: args.end_iso,
          span: args.span,
        }),
      };
    }
    case "calendar_delete": {
      const label =
        typeof args.title === "string" && args.title.trim()
          ? `"${trimBounded(args.title, 60)}"`
          : `event ${trimBounded(String(args.id ?? "?"), 36)}`;
      return {
        title: `Delete calendar ${label}`,
        hostBadge: "local",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          id: args.id,
          title: args.title,
          calendar: args.calendar,
          span: args.span,
        }),
      };
    }
    case "reminders_add":
      return {
        title: `Add reminder "${trimBounded(String(args.title ?? "?"), 64)}"`,
        hostBadge: "local",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          list: args.list ?? "default",
          title: args.title,
          due_iso: args.due_iso,
          notes: args.notes,
        }),
      };
    case "reminders_complete":
      return {
        title: `Complete reminder ${trimBounded(String(args.id ?? "?"), 48)}`,
        hostBadge: "local",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          id: args.id,
          list: args.list ?? "default",
        }),
      };
    case "notes_append":
      return {
        title: `Append to Apple Note "${trimBounded(String(args.title ?? "?"), 64)}"`,
        hostBadge: "local",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          folder: args.folder ?? "Notes",
          title: args.title,
          text: args.text ?? args.body,
        }),
      };
    case "system_action":
      return {
        title: summarizeCall(toolName, args),
        hostBadge: "local",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          action: args.action,
          duration_minutes: args.duration_minutes,
          label: args.label,
          volume: args.volume,
          muted: args.muted,
        }),
      };
    case "ha_call_service":
      return {
        title: summarizeCall(toolName, args),
        hostBadge: "home_assistant",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          domain: args.domain,
          service: args.service,
          entity_id: args.entity_id,
          area_id: args.area_id,
          service_data: args.service_data,
        }),
      };
    case "herdr_agent_start": {
      const machine =
        typeof args.machine === "string" && args.machine.trim() ? args.machine.trim() : "local";
      if (machine !== "local" && restrictedHosts.has(machine.toLowerCase())) {
        warnings.push("RESTRICTED");
      }
      const worktree =
        args.use_primary_checkout === true
          ? "primary checkout"
          : String(args.worktree_branch ?? `agent/${String(args.name ?? "?")}`);
      return {
        title: `Start Herdr ${String(args.kind ?? "pi")} agent "${trimBounded(String(args.name ?? "?"), 48)}"`,
        hostBadge: machine,
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          name: args.name,
          kind: args.kind ?? "pi",
          machine: machine === "local" ? undefined : machine,
          cwd: args.cwd,
          worktree,
          prompt: args.prompt,
        }),
      };
    }
    case "herdr_agent_prompt": {
      const machine =
        typeof args.machine === "string" && args.machine.trim() ? args.machine.trim() : "local";
      if (machine !== "local" && restrictedHosts.has(machine.toLowerCase())) {
        warnings.push("RESTRICTED");
      }
      return {
        title: `Prompt Herdr agent "${trimBounded(String(args.target ?? "?"), 48)}"`,
        hostBadge: machine,
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          target: args.target,
          machine: machine === "local" ? undefined : machine,
          prompt: args.prompt,
        }),
      };
    }
    case "herdr_pane_close": {
      const machine =
        typeof args.machine === "string" && args.machine.trim() ? args.machine.trim() : "local";
      if (machine !== "local" && restrictedHosts.has(machine.toLowerCase())) {
        warnings.push("RESTRICTED");
      }
      return {
        title: `Close Herdr pane/agent "${trimBounded(String(args.target ?? "?"), 48)}"`,
        hostBadge: machine,
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          target: args.target,
          machine: machine === "local" ? undefined : machine,
        }),
      };
    }
    case "schedule_create":
      return {
        title: `Create schedule "${trimBounded(String(args.label ?? "?"), 64)}"`,
        hostBadge: "local",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          label: args.label,
          cron: args.cron,
          timezone: args.timezone,
          every_minutes: args.every_minutes,
          model: args.model,
          goal: args.goal,
        }),
      };
    case "schedule_update":
      return {
        title: `Update schedule ${trimBounded(String(args.id ?? "?"), 48)}`,
        hostBadge: "local",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          id: args.id,
          label: args.label,
          cron: args.cron,
          timezone: args.timezone,
          every_minutes: args.every_minutes,
          model: args.model,
          goal: args.goal,
        }),
      };
    case "mealie_mealplan_add":
      return {
        title: `Add Mealie ${trimBounded(String(args.entry_type ?? "meal"), 24)} on ${trimBounded(String(args.date ?? "?"), 16)}`,
        hostBadge: "mealie",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          date: args.date,
          entry_type: args.entry_type,
          recipe_id: args.recipe_id,
          title: args.title,
          text: args.text,
        }),
      };
    case "mealie_shopping_item_add":
      return {
        title: `Add Mealie shopping item "${trimBounded(String(args.note ?? "?"), 64)}"`,
        hostBadge: "mealie",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          list_id: args.list_id,
          note: args.note,
          quantity: args.quantity,
        }),
      };
    case "sparkyfitness_log_entry":
      return {
        title: `Log SparkyFitness ${trimBounded(String(args.type ?? "entry"), 24)} (${String(args.value ?? "?")})`,
        hostBadge: "sparkyfitness",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          type: args.type,
          value: args.value,
          date: args.date,
          timestamp: args.timestamp,
        }),
      };
    case "sparkyfitness_log_workout":
      return {
        title: `Log SparkyFitness workout "${trimBounded(String(args.activity_type ?? "?"), 64)}"`,
        hostBadge: "sparkyfitness",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          activity_type: args.activity_type,
          duration_minutes: args.duration_minutes,
          date: args.date,
          calories_burned: args.calories_burned,
          distance_km: args.distance_km,
          source_id: args.source_id,
        }),
      };
    case "github_comment_create":
      return {
        title: `Comment on ${trimBounded(String(args.repo ?? "?"), 64)}#${String(args.issue_number ?? "?")}`,
        hostBadge: "github",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          repo: args.repo,
          issue_number: args.issue_number,
          body: args.body,
        }),
      };
    case "github_issue_create":
      return {
        title: `Create issue in ${trimBounded(String(args.repo ?? "?"), 64)}`,
        hostBadge: "github",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          repo: args.repo,
          title: args.title,
          body: args.body,
          labels: args.labels,
          assignees: args.assignees,
        }),
      };
    case "github_issue_edit":
      return {
        title: `Edit issue ${trimBounded(String(args.repo ?? "?"), 64)}#${String(args.issue_number ?? "?")}`,
        hostBadge: "github",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          repo: args.repo,
          issue_number: args.issue_number,
          title: args.title,
          state: args.state,
          labels: args.labels,
          assignees: args.assignees,
          body: args.body,
        }),
      };
    case "github_pr_create":
      return {
        title: `Create PR in ${trimBounded(String(args.repo ?? "?"), 64)}`,
        hostBadge: "github",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          repo: args.repo,
          title: args.title,
          head: args.head,
          base: args.base,
          draft: args.draft,
          body: args.body,
        }),
      };
    case "github_pr_edit":
      return {
        title: `Edit PR ${trimBounded(String(args.repo ?? "?"), 64)}#${String(args.pull_number ?? "?")}`,
        hostBadge: "github",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          repo: args.repo,
          pull_number: args.pull_number,
          title: args.title,
          state: args.state,
          base: args.base,
          body: args.body,
        }),
      };
    case "github_labels_add":
      return {
        title: `Add labels to ${trimBounded(String(args.repo ?? "?"), 64)}#${String(args.issue_number ?? "?")}`,
        hostBadge: "github",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          repo: args.repo,
          issue_number: args.issue_number,
          labels: args.labels,
        }),
      };
    case "github_reaction_add":
      return {
        title: `Add reaction ${String(args.content ?? "?")} on ${trimBounded(String(args.repo ?? "?"), 64)}`,
        hostBadge: "github",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          repo: args.repo,
          issue_number: args.issue_number,
          comment_id: args.comment_id,
          content: args.content,
        }),
      };
    case "seerr_request_create":
      return {
        title:
          typeof args.title === "string" && args.title.trim()
            ? `Request ${trimBounded(String(args.media_type ?? "media"), 16)} "${trimBounded(args.title, 64)}" in Seerr`
            : `Request ${trimBounded(String(args.media_type ?? "media"), 16)} (TMDB ${trimBounded(String(args.media_id ?? "?"), 16)}) in Seerr`,
        hostBadge: "seerr",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          media_type: args.media_type,
          media_id: args.media_id,
          title: args.title,
          seasons: args.seasons,
          is_4k: args.is_4k,
        }),
      };
    case "seerr_request_modify": {
      const action = trimBounded(String(args.action ?? "modify"), 24);
      if (action === "delete") {
        warnings.push("Deletes an existing Seerr media request.");
      }
      return {
        title: `${action.charAt(0).toUpperCase() + action.slice(1)} Seerr request #${trimBounded(String(args.request_id ?? "?"), 16)}`,
        hostBadge: "seerr",
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview({
          request_id: args.request_id,
          action: args.action,
          media_type: args.media_type,
          seasons: args.seasons,
          is_4k: args.is_4k,
        }),
      };
    }
    default:
      return {
        title: `Run ${toolName}`,
        hostBadge: null,
        warnings: dedupeWarnings(warnings),
        previewJson: buildBoundedPreview(args),
      };
  }
}

interface ApprovalRow {
  id: string;
  tool_name: string;
  args_json: string;
  args_hash: string;
  summary: string;
  title: string;
  host_badge: string | null;
  warnings_json: string;
  preview_json: string;
  status: ApprovalRecord["status"];
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
}

function parseWarningsJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string" && item.length > 0);
  } catch {
    return [];
  }
}

function rowToApproval(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    toolName: row.tool_name,
    argsJson: row.args_json,
    argsHash: row.args_hash,
    actionHash: formatActionHash(row.args_hash),
    summary: row.summary,
    title: row.title || row.summary,
    hostBadge: row.host_badge ?? null,
    warnings: parseWarningsJson(row.warnings_json),
    previewJson: row.preview_json || "{}",
    status: row.status,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at,
  };
}

/**
 * Host-enforced 3-tier tool policy engine (auto-allow / async-approve / hard-deny)
 * backed by durable SQLite approvals bound to exact SHA-256(toolName + args).
 */
export class PolicyGate {
  private readonly db: Database;
  private readonly denySet: ReadonlySet<string>;
  private readonly approveSet: ReadonlySet<string>;
  private readonly mcpToolPolicies: ReadonlyMap<string, McpResolvedToolPolicy>;
  private readonly restrictedHosts: ReadonlySet<string>;
  private readonly herdrRestrictedReadRoots: ReadonlyMap<string, readonly string[]>;
  private readonly homeAssistant?: HomeAssistantConfig;
  private readonly github?: GithubConfig;
  private readonly allowReminderLists: ReadonlySet<string>;
  private readonly allowNoteFolders: ReadonlySet<string>;
  private readonly allowCalendars: ReadonlySet<string>;
  private readonly ttlMs: number;
  private onRequest?: ApprovalRequestHandler;
  private readonly approvalListeners = new Set<ApprovalRequestHandler>();

  constructor(
    db: Database,
    policy: AgentConfig["policy"],
    options: {
      ttlMs?: number;
      onApprovalRequested?: ApprovalRequestHandler;
      mcpServers?: Record<string, McpServerConfig | McpServerConfigInput>;
      hostTrustProfiles?: ReadonlyMap<string, TrustProfile>;
      herdrRestrictedReadRoots?: Readonly<Record<string, readonly string[]>>;
      homeAssistant?: HomeAssistantConfig;
      github?: GithubConfig;
    } = {},
  ) {
    this.db = db;
    this.denySet = new Set(policy.deny);
    this.homeAssistant = options.homeAssistant;
    this.github = options.github;
    this.mcpToolPolicies = options.mcpServers
      ? collectMcpToolPolicies(options.mcpServers, options.hostTrustProfiles)
      : new Map();
    const restricted = new Set<string>();
    for (const [host, profile] of options.hostTrustProfiles ?? []) {
      if (profile === "restricted") {
        const key = host.trim().toLowerCase();
        if (key) restricted.add(key);
      }
    }
    for (const mcpPolicy of this.mcpToolPolicies.values()) {
      if (mcpPolicy.trustProfile === "restricted") {
        restricted.add(mcpPolicy.host.trim().toLowerCase());
      }
    }
    this.restrictedHosts = restricted;
    const readRoots = new Map<string, readonly string[]>();
    for (const [machine, roots] of Object.entries(options.herdrRestrictedReadRoots ?? {})) {
      readRoots.set(machine.trim().toLowerCase(), roots);
    }
    this.herdrRestrictedReadRoots = readRoots;
    const mcpApprovals: string[] = [];
    for (const mcpPolicy of this.mcpToolPolicies.values()) {
      if (mcpPolicy.tier === "approve") {
        mcpApprovals.push(mcpPolicy.normalizedName);
      }
    }
    this.approveSet = new Set([
      ...policy.approve,
      ...mcpApprovals,
      ...MEALIE_MUTATING_TOOL_SET,
      ...SPARKYFITNESS_MUTATING_TOOL_SET,
      ...GITHUB_MUTATING_TOOL_SET,
      ...SEERR_MUTATING_TOOL_SET,
    ]);
    this.allowReminderLists = new Set(
      policy.allow_reminder_lists.map((s) => s.trim().toLowerCase()),
    );
    this.allowNoteFolders = new Set(policy.allow_note_folders.map((s) => s.trim().toLowerCase()));
    this.allowCalendars = new Set(
      (policy.allow_calendars ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean),
    );
    this.ttlMs = options.ttlMs ?? DEFAULT_APPROVAL_TTL_MS;
    this.onRequest = options.onApprovalRequested;
    this.initSchema();
  }

  setApprovalRequestHandler(handler: ApprovalRequestHandler | undefined): void {
    this.onRequest = handler;
  }

  addApprovalListener(listener: ApprovalRequestHandler): () => void {
    this.approvalListeners.add(listener);
    return () => {
      this.approvalListeners.delete(listener);
    };
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        tool_name TEXT NOT NULL,
        args_json TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        summary TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        host_badge TEXT,
        warnings_json TEXT NOT NULL DEFAULT '[]',
        preview_json TEXT NOT NULL DEFAULT '{}',
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS approvals_lookup_idx
        ON approvals (tool_name, args_hash, status);
    `);

    const columns = new Set(
      (
        this.db.prepare("PRAGMA table_info(approvals)").all() as Array<{
          name: string;
        }>
      ).map((col) => col.name),
    );
    if (!columns.has("title")) {
      this.db.exec("ALTER TABLE approvals ADD COLUMN title TEXT NOT NULL DEFAULT ''");
    }
    if (!columns.has("host_badge")) {
      this.db.exec("ALTER TABLE approvals ADD COLUMN host_badge TEXT");
    }
    if (!columns.has("warnings_json")) {
      this.db.exec("ALTER TABLE approvals ADD COLUMN warnings_json TEXT NOT NULL DEFAULT '[]'");
    }
    if (!columns.has("preview_json")) {
      this.db.exec("ALTER TABLE approvals ADD COLUMN preview_json TEXT NOT NULL DEFAULT '{}'");
    }
  }

  evaluate(
    toolName: string,
    rawArgs: Record<string, unknown> = {},
    evalContext?: PolicyEvalContext,
  ): PolicyDecision {
    if (this.denySet.has(toolName)) {
      return { tier: "deny", reason: `Tool ${toolName} is disabled by host policy.` };
    }

    // Restricted Herdr machine guard: hard-deny herdr_read when no non-sensitive
    // restricted_read_roots allowlist is configured for the target machine.
    if (toolName === "herdr_read") {
      const machine = typeof rawArgs.machine === "string" ? rawArgs.machine.trim() : "";
      if (machine && this.restrictedHosts.has(machine.toLowerCase())) {
        const roots = this.herdrRestrictedReadRoots.get(machine.toLowerCase()) ?? [];
        if (roots.length === 0) {
          return {
            tier: "deny",
            reason: `herdr_read is hard-denied on restricted machine "${machine}" (no herdr.restricted_read_roots allowlist configured).`,
          };
        }
      }
    }

    // Restricted memory guard: block auto-persisting external_observed memories from restricted hosts.
    if (toolName === "memory_save" && rawArgs.provenance === "external_observed") {
      const sourceHosts: string[] = [];
      if (evalContext?.sourceHost?.trim()) sourceHosts.push(evalContext.sourceHost.trim());
      if (evalContext?.sourceHosts) {
        for (const host of evalContext.sourceHosts) {
          if (host.trim()) sourceHosts.push(host.trim());
        }
      }
      const restrictedHost = findRestrictedHostInMemoryArgs(
        rawArgs,
        this.restrictedHosts,
        sourceHosts,
      );
      if (restrictedHost) {
        return {
          tier: "deny",
          reason: `Saving external_observed memory from restricted host "${restrictedHost}" is blocked by host trust policy. Only user_stated memories may be persisted for restricted hosts.`,
        };
      }
    }

    // Home Assistant mutating service calls: fail closed on allow_services / allow_entities
    // and ALWAYS require Tier-2 approval (never auto-allowed).
    if (toolName === "ha_call_service") {
      if (!this.homeAssistant) {
        return {
          tier: "deny",
          reason: "Home Assistant integration is not configured on this host.",
        };
      }
      const validation = validateHomeAssistantServiceCall(this.homeAssistant, rawArgs);
      if (!validation.ok) {
        return { tier: "deny", reason: validation.reason };
      }
      return { tier: "approve", summary: summarizeCall(toolName, rawArgs) };
    }

    // Personal GitHub mutating actions: fail closed on allow_mutations and repo allowlist,
    // ALWAYS require Tier-2 approval, and preserve cross-host mutation warnings.
    if (GITHUB_MUTATING_TOOL_SET.has(toolName)) {
      if (this.github) {
        const validation = validateGithubMutationScope(this.github, rawArgs);
        if (!validation.ok) {
          return { tier: "deny", reason: validation.reason };
        }
      }
      const baseSummary = summarizeCall(toolName, rawArgs);
      const mismatchSource = detectCrossHostSourceForTarget("github", evalContext);
      if (mismatchSource) {
        const banner = `CROSS-HOST WARNING (source: ${mismatchSource} -> target: github)`;
        return { tier: "approve", summary: `${banner}\n${baseSummary}` };
      }
      return { tier: "approve", summary: baseSummary };
    }

    const mcpMeta = this.mcpToolPolicies.get(toolName);
    if (mcpMeta?.tier === "deny") {
      return {
        tier: "deny",
        reason: mcpMeta.denyReason ?? `Tool ${toolName} is blocked by host delegation policy.`,
      };
    }

    // Cross-host mutation guard: if a turn triggered by watch/inbox events from host X
    // attempts a mutating MCP write on host Y !== X, always force Tier-2 approval with
    // an explicit CROSS-HOST WARNING banner (even if otherwise Tier-1 allowed).
    const mismatchSource = detectCrossHostSource(mcpMeta, evalContext);
    if (mismatchSource && mcpMeta) {
      const banner = `CROSS-HOST WARNING (source: ${mismatchSource} -> target: ${mcpMeta.host})`;
      return {
        tier: "approve",
        summary: `${banner}\n${summarizeCall(toolName, rawArgs, mcpMeta)}`,
      };
    }

    if (!this.approveSet.has(toolName)) {
      return { tier: "allow" };
    }
    // Conditional Tier-1 auto-allow for explicitly allowlisted personal workspaces.
    // Applies to native macOS tools and explicitly configured non-restricted macOS MCP bridges.
    const personalTool = !mcpMeta
      ? toolName
      : mcpMeta.macosBridge && mcpMeta.trustProfile !== "restricted"
        ? mcpMeta.rawToolName
        : null;
    if (personalTool === "reminders_add" || personalTool === "reminders_complete") {
      const list = typeof rawArgs.list === "string" ? rawArgs.list.trim().toLowerCase() : "";
      if (list && this.allowReminderLists.has(list)) {
        return { tier: "allow" };
      }
    }
    if (personalTool === "notes_append") {
      const folder = typeof rawArgs.folder === "string" ? rawArgs.folder.trim().toLowerCase() : "";
      if (folder && this.allowNoteFolders.has(folder)) {
        return { tier: "allow" };
      }
    }
    if (personalTool === "calendar_create" && this.allowCalendars.size > 0) {
      const topCal =
        typeof rawArgs.calendar === "string" ? rawArgs.calendar.trim().toLowerCase() : "";
      if (Array.isArray(rawArgs.events)) {
        if (
          rawArgs.events.length > 0 &&
          rawArgs.events.every((item) => {
            if (typeof item !== "object" || item === null || Array.isArray(item)) return false;
            const itemCal = (item as Record<string, unknown>).calendar;
            const resolved =
              typeof itemCal === "string" && itemCal.trim().length > 0
                ? itemCal.trim().toLowerCase()
                : topCal;
            return Boolean(resolved) && this.allowCalendars.has(resolved);
          })
        ) {
          return { tier: "allow" };
        }
      } else if (topCal && this.allowCalendars.has(topCal)) {
        return { tier: "allow" };
      }
    }
    if (personalTool === "calendar_update" && this.allowCalendars.size > 0) {
      const curCal =
        typeof rawArgs.calendar === "string" ? rawArgs.calendar.trim().toLowerCase() : "";
      const targetCal =
        typeof rawArgs.target_calendar === "string"
          ? rawArgs.target_calendar.trim().toLowerCase()
          : "";
      if (
        curCal &&
        this.allowCalendars.has(curCal) &&
        (!targetCal || this.allowCalendars.has(targetCal))
      ) {
        return { tier: "allow" };
      }
    }
    return { tier: "approve", summary: summarizeCall(toolName, rawArgs, mcpMeta) };
  }

  private expireStale(now: number): void {
    this.db
      .prepare(
        `UPDATE approvals SET status = 'expired', resolved_at = ?
         WHERE status IN ('pending', 'approved') AND expires_at <= ?`,
      )
      .run(now, now);
  }

  /** Atomically consumes an approved grant matching the exact tool + canonical arguments. */
  consumeApproved(
    toolName: string,
    args: Record<string, unknown>,
    now = Date.now(),
  ): ApprovalRecord | null {
    this.expireStale(now);
    const argsHash = hashToolInvocation(toolName, args);
    const row = this.db
      .prepare(
        `SELECT * FROM approvals
         WHERE tool_name = ? AND args_hash = ? AND status = 'approved' AND expires_at > ?
         ORDER BY created_at ASC LIMIT 1`,
      )
      .get(toolName, argsHash, now) as ApprovalRow | null;
    if (!row) return null;
    const updated = this.db
      .prepare(
        `UPDATE approvals SET status = 'consumed', resolved_at = ?
         WHERE id = ? AND status = 'approved'`,
      )
      .run(now, row.id);
    if (updated.changes !== 1) return null;
    return { ...rowToApproval(row), status: "consumed", resolvedAt: now };
  }

  requestApproval(
    toolName: string,
    args: Record<string, unknown>,
    summary: string,
    now = Date.now(),
    options: { evalContext?: PolicyEvalContext; presentation?: Partial<ApprovalPresentation> } = {},
  ): ApprovalRecord {
    this.expireStale(now);
    const argsHash = hashToolInvocation(toolName, args);
    const mcpMeta = this.mcpToolPolicies.get(toolName);
    const derived = buildApprovalPresentation(
      toolName,
      args,
      summary,
      mcpMeta,
      this.restrictedHosts,
      options.evalContext,
    );
    const presentation: ApprovalPresentation = {
      title: options.presentation?.title ?? derived.title,
      hostBadge:
        options.presentation?.hostBadge !== undefined
          ? options.presentation.hostBadge
          : derived.hostBadge,
      warnings: dedupeWarnings(options.presentation?.warnings ?? derived.warnings),
      previewJson: options.presentation?.previewJson ?? derived.previewJson,
    };

    const existing = this.db
      .prepare(
        `SELECT * FROM approvals
         WHERE tool_name = ? AND args_hash = ? AND status = 'pending' AND expires_at > ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(toolName, argsHash, now) as ApprovalRow | null;
    if (existing) {
      const existingRecord = rowToApproval(existing);
      const upgradeSummary =
        summary.startsWith("CROSS-HOST WARNING") &&
        !existing.summary.startsWith("CROSS-HOST WARNING");
      const mergedWarnings = dedupeWarnings([...existingRecord.warnings, ...presentation.warnings]);
      const warningsChanged = mergedWarnings.length !== existingRecord.warnings.length;
      if (upgradeSummary || warningsChanged) {
        const nextSummary = upgradeSummary ? summary : existingRecord.summary;
        this.db
          .prepare("UPDATE approvals SET summary = ?, warnings_json = ? WHERE id = ?")
          .run(nextSummary, JSON.stringify(mergedWarnings), existing.id);
        return { ...existingRecord, summary: nextSummary, warnings: mergedWarnings };
      }
      return existingRecord;
    }

    const record: ApprovalRecord = {
      id: `appr_${randomUUID().slice(0, 10)}`,
      toolName,
      argsJson: canonicalJson(args),
      argsHash,
      actionHash: formatActionHash(argsHash),
      summary,
      title: presentation.title,
      hostBadge: presentation.hostBadge,
      warnings: presentation.warnings,
      previewJson: presentation.previewJson,
      status: "pending",
      createdAt: now,
      expiresAt: now + this.ttlMs,
      resolvedAt: null,
    };
    this.db
      .prepare(
        `INSERT INTO approvals (
           id, tool_name, args_json, args_hash, summary,
           title, host_badge, warnings_json, preview_json,
           status, created_at, expires_at, resolved_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        record.id,
        record.toolName,
        record.argsJson,
        record.argsHash,
        record.summary,
        record.title,
        record.hostBadge,
        JSON.stringify(record.warnings),
        record.previewJson,
        record.status,
        record.createdAt,
        record.expiresAt,
      );
    return record;
  }

  /**
   * Atomically resolves a pending approval with optional `expectedHash` enforcement.
   *
   * Returns an explicit error (`not_found`, `expired`, `already_resolved`, or
   * `action_hash_mismatch`) on failure without consuming the approval.
   */
  resolveWithResult(
    id: string,
    decision: "approved" | "denied",
    options: ResolveApprovalOptions = {},
  ): ApprovalResolveResult {
    const now = options.now ?? Date.now();
    const expectedHash = options.expectedHash;

    const run = this.db.transaction((): ApprovalResolveResult => {
      this.expireStale(now);
      const row = this.db
        .prepare("SELECT * FROM approvals WHERE id = ?")
        .get(id) as ApprovalRow | null;
      if (!row) {
        return { ok: false, error: "not_found" };
      }
      if (row.status === "expired" || row.expires_at <= now) {
        return { ok: false, error: "expired" };
      }
      if (row.status !== "pending") {
        return { ok: false, error: "already_resolved" };
      }
      if (expectedHash !== undefined && !matchesExpectedHash(row.args_hash, expectedHash)) {
        return { ok: false, error: "action_hash_mismatch" };
      }

      const res = this.db
        .prepare(
          `UPDATE approvals SET status = ?, resolved_at = ?
           WHERE id = ? AND status = 'pending' AND expires_at > ? AND args_hash = ?`,
        )
        .run(decision, now, id, now, row.args_hash);
      if (res.changes !== 1) {
        const latest = this.db
          .prepare("SELECT status, expires_at FROM approvals WHERE id = ?")
          .get(id) as { status: ApprovalRecord["status"]; expires_at: number } | null;
        if (!latest) return { ok: false, error: "not_found" };
        if (latest.status === "expired" || latest.expires_at <= now) {
          return { ok: false, error: "expired" };
        }
        return { ok: false, error: "already_resolved" };
      }
      return {
        ok: true,
        approval: { ...rowToApproval(row), status: decision, resolvedAt: now },
      };
    });

    return run();
  }

  resolve(
    id: string,
    decision: "approved" | "denied",
    nowOrOptions: number | ResolveApprovalOptions = Date.now(),
  ): ApprovalRecord | null {
    const options: ResolveApprovalOptions =
      typeof nowOrOptions === "number" ? { now: nowOrOptions } : nowOrOptions;
    const result = this.resolveWithResult(id, decision, options);
    return result.ok ? result.approval : null;
  }

  get(id: string): ApprovalRecord | null {
    const row = this.db
      .prepare("SELECT * FROM approvals WHERE id = ?")
      .get(id) as ApprovalRow | null;
    return row ? rowToApproval(row) : null;
  }

  listPending(now = Date.now()): ApprovalRecord[] {
    this.expireStale(now);
    const rows = this.db
      .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC")
      .all() as ApprovalRow[];
    return rows.map(rowToApproval);
  }

  /** Evaluates a tool call for the beforeTool hook (enforcing deny/approve/consume). */
  async checkToolCall(
    call: ToolCall,
    evalContext?: PolicyEvalContext,
  ): Promise<{ readonly block?: string } | undefined> {
    const args = (call.arguments ?? {}) as Record<string, unknown>;
    const decision = this.evaluate(call.name, args, evalContext);
    if (decision.tier === "allow") return undefined;
    if (decision.tier === "deny") return { block: decision.reason };

    const granted = this.consumeApproved(call.name, args);
    if (granted) return undefined;

    const pending = this.requestApproval(call.name, args, decision.summary, Date.now(), {
      evalContext,
    });
    for (const listener of this.approvalListeners) {
      try {
        await listener(pending);
      } catch {
        // Never bypass approval if a listener fails.
      }
    }
    if (this.onRequest) {
      try {
        await this.onRequest(pending);
      } catch {
        // Never bypass approval if notification delivery fails.
      }
    }
    return {
      block: `Approval required (${pending.id}): ${pending.summary}. Tell the user an approval request was sent and wait for their confirmation before retrying with the exact same arguments.`,
    };
  }

  /** Creates the Pi Durable `ToolTask.beforeTool` hook enforcing the 3-tier policy. */
  createHook(options: { resolveSourceHosts?: TurnSourceHostsResolver } = {}) {
    return hook(ToolTask, {
      beforeTool: async (call: ToolCall, runtime, context) => {
        let sourceHosts: readonly string[] | undefined;
        if (options.resolveSourceHosts) {
          try {
            sourceHosts = await options.resolveSourceHosts(runtime, context);
          } catch {
            sourceHosts = undefined;
          }
        }
        return this.checkToolCall(call, sourceHosts?.length ? { sourceHosts } : undefined);
      },
    });
  }
}
