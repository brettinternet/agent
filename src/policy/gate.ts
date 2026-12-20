import type { Database } from "bun:sqlite";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Context } from "@earendil-works/chord";
import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import { hook, type ToolRegistration, ToolTask } from "@earendil-works/pi-durable";
import { extractArtifactHandleUris, parseArtifactHandleUri } from "../artifacts/handles.ts";
import type { ArtifactStore } from "../artifacts/store.ts";
import type {
  AgentConfig,
  GithubConfig,
  HomeAssistantConfig,
  McpServerConfig,
  McpServerConfigInput,
  TrustProfile,
} from "../config.ts";
import {
  AGENT_EXTENSIONS,
  collectExtensionLabels,
  formatExtensionApproval,
  getExtensionConfigKey,
  getExtensionForMutatingTool,
  getExtensionForTool,
  getExtensionMutatingToolNames,
} from "../extensions/registry.ts";
import type { AgentExtension } from "../extensions/types.ts";
import { collectMcpToolPolicies, type McpResolvedToolPolicy } from "../mcp/bridge.ts";
import { findRestrictedHostInMemoryArgs } from "../memory/extension.ts";
import {
  AGENT_ATTRS,
  GEN_AI_ATTRS,
  OTEL_GENAI_CONVENTION_VERSION,
  sanitizeSpanAttributes,
} from "../telemetry/conventions.ts";
import type { SqliteTelemetryContext, TraceSpanParentRef } from "../telemetry/sqlite-adapter.ts";
import {
  accumulateContextLabel,
  type ContentLabel,
  type ContextLabelState,
  ContextLabelStore,
  EMPTY_CONTEXT_LABELS,
  evaluateLabelRules,
  hasMutationSink,
  type InboundEventSource,
  type LabelEscalationOutcome,
  labelForInboundEvent,
  type PolicyLabelMode,
  type PolicyRunMode,
  resolveToolLabel,
  type ToolLabel,
} from "./labels.ts";

export type {
  ConfidentialityLabel,
  ContentLabel,
  ContextLabelState,
  InboundEventSource,
  IntegrityLabel,
  LabelEscalationOutcome,
  PolicyLabelMode,
  PolicyLabelRule,
  PolicyRunMode,
  ToolLabel,
  ToolSink,
} from "./labels.ts";

export type PolicyDecision =
  | { tier: "allow" }
  | { tier: "deny"; reason: string }
  | { tier: "approve"; summary: string };

export interface PolicyEvalContext {
  sourceHost?: string;
  sourceHosts?: readonly string[];
  contextLabels?: ContextLabelState;
  runMode?: PolicyRunMode;
  operatorInputText?: string;
  operatorSuppliedDestinations?: readonly string[];
  conversationId?: string;
}

export type TurnSourceHostsResolver = (
  // biome-ignore lint/suspicious/noExplicitAny: TaskRuntime generic parameters come from Pi Durable's ToolTask hook
  runtime: any,
  context: Context,
) => Promise<readonly string[]> | readonly string[];

export type TurnSessionIdResolver = (
  // biome-ignore lint/suspicious/noExplicitAny: TaskRuntime generic parameters come from Pi Durable's ToolTask hook
  runtime: any,
  context: Context,
) => Promise<string> | string;

export type TurnRunModeResolver = (
  // biome-ignore lint/suspicious/noExplicitAny: TaskRuntime generic parameters come from Pi Durable's ToolTask hook
  runtime: any,
  context: Context,
) => Promise<PolicyRunMode> | PolicyRunMode;

export type TurnOperatorInputResolver = (
  // biome-ignore lint/suspicious/noExplicitAny: TaskRuntime generic parameters come from Pi Durable's ToolTask hook
  runtime: any,
  context: Context,
) => Promise<string | undefined> | string | undefined;

export interface ApprovalPresentation {
  title: string;
  hostBadge: string | null;
  warnings: string[];
  previewJson: string;
}

export interface ApprovalRecord {
  id: string;
  sessionId: string;
  toolName: string;
  argsJson: string;
  argsHash: string;
  actionHash: string;
  summary: string;
  title: string;
  hostBadge: string | null;
  warnings: string[];
  previewJson: string;
  status: "pending" | "approved" | "denied" | "consumed" | "expired" | "withdrawn";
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

export const PROPOSE_PLAN_TOOL_NAME = "propose_plan";
export const MAX_PLAN_STEPS = 25;

export interface PolicyToolValidator {
  readonly name: string;
  readonly description: string;
  readonly parameters: ToolRegistration["parameters"];
  readonly prepareArguments?: ToolRegistration["prepareArguments"];
  readonly execute: ToolRegistration["execute"];
}

export interface PlanStep {
  readonly tool_name: string;
  readonly args: Record<string, unknown>;
}

export type PlanStepValidationResult =
  | {
      readonly ok: true;
      readonly step: PlanStep;
      readonly tool: PolicyToolValidator;
      readonly validatedArgs: unknown;
      readonly decision: Exclude<PolicyDecision, { tier: "deny" }>;
      readonly summary: string;
    }
  | {
      readonly ok: false;
      readonly reason: string;
    };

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

export { findRestrictedHostInMemoryArgs };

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

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function summarizeCall(
  toolName: string,
  args: Record<string, unknown>,
  mcpMeta?: McpResolvedToolPolicy,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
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
    default: {
      const formatted = formatExtensionApproval(toolName, args, extensions);
      if (formatted) return formatted.summary;
      return `Run ${toolName}(${JSON.stringify(args).slice(0, 160)})`;
    }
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

function extractBannerWarningsFromSummary(summary: string): string[] {
  const found: string[] = [];
  for (const rawLine of summary.split("\n")) {
    const line = rawLine.trim();
    if (line.startsWith("CROSS-HOST WARNING") || line.startsWith("PROVENANCE WARNING")) {
      found.push(line);
    } else if (line.length > 0) {
      break;
    }
  }
  return found;
}

function extractResultTextForLabels(result: unknown): string {
  if (typeof result === "string") return result.slice(0, 8_192);
  if (typeof result !== "object" || result === null) return "";
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const block of content) {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string"
    ) {
      out += `${(block as { text: string }).text}\n`;
      if (out.length >= 8_192) break;
    }
  }
  return out.slice(0, 8_192);
}

function buildApprovalPresentation(
  toolName: string,
  args: Record<string, unknown>,
  summary: string,
  mcpMeta: McpResolvedToolPolicy | undefined,
  restrictedHosts: ReadonlySet<string>,
  evalContext?: PolicyEvalContext,
  mcpToolPolicies?: ReadonlyMap<string, McpResolvedToolPolicy>,
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): ApprovalPresentation {
  if (toolName === PROPOSE_PLAN_TOOL_NAME) {
    const rawSteps = Array.isArray(args.steps) ? args.steps : [];
    const stepWarnings: string[] = [...extractBannerWarningsFromSummary(summary)];
    const distinctHosts = new Set<string>();
    for (const rawStep of rawSteps) {
      if (!isPlainRecord(rawStep)) continue;
      const stepToolName = typeof rawStep.tool_name === "string" ? rawStep.tool_name : "";
      const stepArgs = isPlainRecord(rawStep.args) ? rawStep.args : {};
      if (!stepToolName || stepToolName === PROPOSE_PLAN_TOOL_NAME) continue;
      const stepMcpMeta = mcpToolPolicies?.get(stepToolName);
      const stepSummary = summarizeCall(stepToolName, stepArgs, stepMcpMeta, extensions);
      const stepPres = buildApprovalPresentation(
        stepToolName,
        stepArgs,
        stepSummary,
        stepMcpMeta,
        restrictedHosts,
        evalContext,
        mcpToolPolicies,
        extensions,
      );
      stepWarnings.push(...stepPres.warnings);
      if (stepPres.hostBadge) {
        distinctHosts.add(stepPres.hostBadge);
      }
    }
    const count = rawSteps.length;
    return {
      title: `Approve plan (${count} step${count === 1 ? "" : "s"})`,
      hostBadge: distinctHosts.size === 1 ? ([...distinctHosts][0] ?? null) : null,
      warnings: dedupeWarnings(stepWarnings),
      previewJson: buildBoundedPreview(args),
    };
  }

  const warnings: string[] = [];
  const crossHostSource = detectCrossHostSource(mcpMeta, evalContext);
  const ext = getExtensionForMutatingTool(toolName, extensions);
  if (crossHostSource && mcpMeta) {
    warnings.push(`CROSS-HOST WARNING (source: ${crossHostSource} -> target: ${mcpMeta.host})`);
  } else if (ext?.crossHostTarget) {
    const targetCrossHost = detectCrossHostSourceForTarget(ext.crossHostTarget, evalContext);
    if (targetCrossHost) {
      warnings.push(
        `CROSS-HOST WARNING (source: ${targetCrossHost} -> target: ${ext.crossHostTarget})`,
      );
    }
  }
  for (const banner of extractBannerWarningsFromSummary(summary)) {
    warnings.push(banner);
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

  const extApproval = formatExtensionApproval(toolName, args, extensions);
  if (extApproval) {
    if (extApproval.warnings) {
      warnings.push(...extApproval.warnings);
    }
    return {
      title: extApproval.title ?? extApproval.summary,
      hostBadge: extApproval.hostBadge,
      warnings: dedupeWarnings(warnings),
      previewJson: buildBoundedPreview(extApproval.previewArgs ?? args),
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
        title: summarizeCall(toolName, args, undefined, extensions),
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
  session_id?: string | null;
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
    sessionId: row.session_id?.trim() || "main",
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
  private readonly integrationConfigs: Readonly<Record<string, unknown>>;
  private readonly extensions: readonly AgentExtension[];
  private readonly extensionLabels: Readonly<Record<string, ToolLabel>>;
  private readonly allowReminderLists: ReadonlySet<string>;
  private readonly allowNoteFolders: ReadonlySet<string>;
  private readonly allowCalendars: ReadonlySet<string>;
  private readonly labelMode: PolicyLabelMode;
  private readonly contextLabels: ContextLabelStore;
  private readonly artifacts?: ArtifactStore;
  private readonly telemetry?: SqliteTelemetryContext;
  private readonly getParentSpan?: (conversationId: string) => TraceSpanParentRef | undefined;
  private readonly ttlMs: number;
  private readonly tools = new Map<string, PolicyToolValidator>();
  private onRequest?: ApprovalRequestHandler;
  private readonly approvalListeners = new Set<ApprovalRequestHandler>();

  constructor(
    db: Database,
    policy: Omit<AgentConfig["policy"], "labels"> & { labels?: AgentConfig["policy"]["labels"] },
    options: {
      ttlMs?: number;
      onApprovalRequested?: ApprovalRequestHandler;
      mcpServers?: Record<string, McpServerConfig | McpServerConfigInput>;
      hostTrustProfiles?: ReadonlyMap<string, TrustProfile>;
      herdrRestrictedReadRoots?: Readonly<Record<string, readonly string[]>>;
      integrations?: Readonly<Record<string, unknown>>;
      extensions?: readonly AgentExtension[];
      homeAssistant?: HomeAssistantConfig;
      github?: GithubConfig;
      tools?: ReadonlyMap<string, PolicyToolValidator> | readonly PolicyToolValidator[];
      artifacts?: ArtifactStore;
      telemetry?: SqliteTelemetryContext;
      getParentSpan?: (conversationId: string) => TraceSpanParentRef | undefined;
    } = {},
  ) {
    this.db = db;
    this.denySet = new Set(policy.deny);
    this.labelMode = policy.labels?.mode ?? "shadow";
    this.contextLabels = new ContextLabelStore(db);
    this.artifacts = options.artifacts;
    this.telemetry = options.telemetry;
    this.getParentSpan = options.getParentSpan;
    this.integrationConfigs = {
      ...options.integrations,
      ...(options.homeAssistant !== undefined ? { home_assistant: options.homeAssistant } : {}),
      ...(options.github !== undefined ? { github: options.github } : {}),
    };
    this.extensions = options.extensions ?? AGENT_EXTENSIONS;
    this.extensionLabels = collectExtensionLabels(this.extensions);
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
      ...getExtensionMutatingToolNames(this.extensions),
      PROPOSE_PLAN_TOOL_NAME,
    ]);
    if (options.tools) {
      this.setTools(options.tools);
    }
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

  setTools(tools: ReadonlyMap<string, PolicyToolValidator> | readonly PolicyToolValidator[]): void {
    this.tools.clear();
    if (tools instanceof Map) {
      for (const [name, tool] of tools.entries()) {
        this.tools.set(name, tool);
      }
      return;
    }
    for (const tool of tools as readonly PolicyToolValidator[]) {
      this.tools.set(tool.name, tool);
    }
  }

  setApprovalRequestHandler(handler: ApprovalRequestHandler | undefined): void {
    this.onRequest = handler;
  }

  getLabelMode(): PolicyLabelMode {
    return this.labelMode;
  }

  getToolLabel(
    toolName: string,
    args: Record<string, unknown> = {},
    resultText?: string,
  ): { readonly label: ToolLabel; readonly sourceTag: string } {
    return resolveToolLabel(toolName, args, {
      mcpMeta: this.mcpToolPolicies.get(toolName),
      restrictedHosts: this.restrictedHosts,
      resultText,
      extensionLabels: this.extensionLabels,
    });
  }

  getConversationLabels(conversationId: string | number): ContextLabelState {
    return this.contextLabels.get(String(conversationId));
  }

  recordContextLabel(
    conversationId: string | number,
    label: ContentLabel,
    source?: string,
    now = Date.now(),
  ): ContextLabelState {
    return this.contextLabels.accumulate(String(conversationId), label, source, now);
  }

  recordInboundEvent(
    conversationId: string | number,
    source: InboundEventSource,
    now = Date.now(),
  ): ContextLabelState {
    const { label, sourceTag } = labelForInboundEvent(source, this.restrictedHosts);
    return this.contextLabels.accumulate(String(conversationId), label, sourceTag, now);
  }

  inheritConversationLabels(
    fromConversationId: string | number,
    toConversationId: string | number,
    now = Date.now(),
  ): ContextLabelState {
    return this.contextLabels.inherit(String(fromConversationId), String(toConversationId), now);
  }

  clearConversationLabels(conversationId: string | number): void {
    this.contextLabels.clear(String(conversationId));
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
        session_id TEXT NOT NULL DEFAULT 'main',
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
    if (!columns.has("session_id")) {
      this.db.exec("ALTER TABLE approvals ADD COLUMN session_id TEXT NOT NULL DEFAULT 'main'");
    }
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
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS approvals_session_status_idx ON approvals (session_id, status)",
    );
  }

  /**
   * Validates a single `propose_plan` step against structure, tool registry,
   * TypeBox argument schema, and `PolicyGate.evaluate`. Used both up front
   * before prompting the operator and at execution time before each step runs.
   */
  validatePlanStep(
    rawStep: unknown,
    stepNumber: number,
    evalContext?: PolicyEvalContext,
  ): PlanStepValidationResult {
    if (!isPlainRecord(rawStep)) {
      return {
        ok: false,
        reason: `Step ${stepNumber}: malformed step (expected object with tool_name and args).`,
      };
    }
    for (const key of Object.keys(rawStep)) {
      if (key !== "tool_name" && key !== "args") {
        return {
          ok: false,
          reason: `Step ${stepNumber}: unexpected field "${key}" (only tool_name and args are allowed).`,
        };
      }
    }
    const rawToolName = rawStep.tool_name;
    if (typeof rawToolName !== "string" || rawToolName.length === 0) {
      return {
        ok: false,
        reason: `Step ${stepNumber}: malformed tool_name (expected non-empty string).`,
      };
    }
    if (rawToolName !== rawToolName.trim()) {
      return {
        ok: false,
        reason: `Step ${stepNumber}: malformed tool_name (leading or trailing whitespace is not allowed).`,
      };
    }
    if (rawToolName === PROPOSE_PLAN_TOOL_NAME) {
      return {
        ok: false,
        reason: `Step ${stepNumber}: nested ${PROPOSE_PLAN_TOOL_NAME} steps are not allowed.`,
      };
    }
    const rawStepArgs = rawStep.args;
    if (!isPlainRecord(rawStepArgs)) {
      return {
        ok: false,
        reason: `Step ${stepNumber} (${rawToolName}): malformed args (expected JSON object).`,
      };
    }
    try {
      canonicalJson(rawStepArgs);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        reason: `Step ${stepNumber} (${rawToolName}): non-canonicalizable args (${msg}).`,
      };
    }

    const tool = this.tools.get(rawToolName);
    if (!tool) {
      return {
        ok: false,
        reason: `Step ${stepNumber}: unknown tool "${rawToolName}".`,
      };
    }
    if (tool.execute.length > 1) {
      return {
        ok: false,
        reason: `Step ${stepNumber} (${rawToolName}): tool requires interactive conversation runtime and cannot run in a batch plan.`,
      };
    }

    let validatedArgs: unknown;
    try {
      const argsCopy = { ...rawStepArgs };
      const prepared = tool.prepareArguments ? tool.prepareArguments(argsCopy) : argsCopy;
      validatedArgs = validateToolArguments(tool, {
        type: "toolCall",
        id: `plan_step_${stepNumber}`,
        name: tool.name,
        arguments: prepared as never,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        reason: `Step ${stepNumber} (${rawToolName}): invalid arguments: ${msg}`,
      };
    }

    const decision = this.evaluate(rawToolName, rawStepArgs, evalContext);
    if (decision.tier === "deny") {
      return {
        ok: false,
        reason: `Step ${stepNumber} (${rawToolName}) denied by policy: ${decision.reason}`,
      };
    }

    const summary =
      decision.tier === "approve"
        ? decision.summary
        : summarizeCall(
            rawToolName,
            rawStepArgs,
            this.mcpToolPolicies.get(rawToolName),
            this.extensions,
          );

    return {
      ok: true,
      step: { tool_name: rawToolName, args: rawStepArgs },
      tool,
      validatedArgs,
      decision,
      summary,
    };
  }

  private evaluateBase(
    toolName: string,
    rawArgs: Record<string, unknown> = {},
    evalContext?: PolicyEvalContext,
  ): PolicyDecision {
    if (this.denySet.has(toolName)) {
      return { tier: "deny", reason: `Tool ${toolName} is disabled by host policy.` };
    }

    if (toolName === PROPOSE_PLAN_TOOL_NAME) {
      if (!isPlainRecord(rawArgs)) {
        return {
          tier: "deny",
          reason: `Invalid ${PROPOSE_PLAN_TOOL_NAME} arguments: expected JSON object with steps.`,
        };
      }
      for (const key of Object.keys(rawArgs)) {
        if (key !== "steps") {
          return {
            tier: "deny",
            reason: `Invalid ${PROPOSE_PLAN_TOOL_NAME} arguments: unexpected field "${key}".`,
          };
        }
      }
      if (!Array.isArray(rawArgs.steps) || rawArgs.steps.length === 0) {
        return {
          tier: "deny",
          reason: `Invalid ${PROPOSE_PLAN_TOOL_NAME} arguments: steps must be a non-empty array.`,
        };
      }
      if (rawArgs.steps.length > MAX_PLAN_STEPS) {
        return {
          tier: "deny",
          reason: `Invalid ${PROPOSE_PLAN_TOOL_NAME} arguments: at most ${MAX_PLAN_STEPS} steps are allowed per plan.`,
        };
      }
      try {
        canonicalJson(rawArgs);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          tier: "deny",
          reason: `Invalid ${PROPOSE_PLAN_TOOL_NAME} arguments: ${msg}`,
        };
      }

      const stepLines: string[] = [];
      const banners: string[] = [];
      for (let i = 0; i < rawArgs.steps.length; i += 1) {
        const check = this.validatePlanStep(rawArgs.steps[i], i + 1, evalContext);
        if (!check.ok) {
          return { tier: "deny", reason: check.reason };
        }
        const stepBanners = extractBannerWarningsFromSummary(check.summary);
        if (stepBanners.length > 0) {
          banners.push(...stepBanners);
          const rest = check.summary.split("\n").slice(stepBanners.length).join("\n").trim();
          stepLines.push(`${i + 1}. ${rest || stepBanners[0]}`);
        } else {
          stepLines.push(`${i + 1}. ${check.summary}`);
        }
      }

      const count = rawArgs.steps.length;
      const header = `Plan (${count} step${count === 1 ? "" : "s"}):`;
      const body = [header, ...stepLines].join("\n");
      const uniqueBanners = dedupeWarnings(banners);
      return {
        tier: "approve",
        summary: uniqueBanners.length > 0 ? `${uniqueBanners.join("\n")}\n${body}` : body,
      };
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

    // Registered AgentExtension validation and mandatory Tier-2 mutating tool policy
    // (remote MCP servers continue through the MCP delegation/cross-host/allowlist path below).
    const sourceHosts: string[] = [];
    if (evalContext?.sourceHost?.trim()) sourceHosts.push(evalContext.sourceHost.trim());
    if (evalContext?.sourceHosts) {
      for (const host of evalContext.sourceHosts) {
        if (host.trim()) sourceHosts.push(host.trim());
      }
    }

    const mutatingExt = getExtensionForMutatingTool(toolName, this.extensions);
    if (mutatingExt && mutatingExt.kind !== "mcp_remote") {
      const cfgKey = getExtensionConfigKey(mutatingExt);
      const modConfig = this.integrationConfigs[cfgKey];
      if (mutatingExt.requireConfiguredForMutation && modConfig === undefined) {
        const label = mutatingExt.id === "home_assistant" ? "Home Assistant" : mutatingExt.id;
        return {
          tier: "deny",
          reason: `${label} integration is not configured on this host.`,
        };
      }
      if (mutatingExt.validateMutation) {
        const validation = mutatingExt.validateMutation(toolName, rawArgs, {
          config: modConfig,
          restrictedHosts: this.restrictedHosts,
          sourceHosts,
        });
        if (!validation.ok) {
          return { tier: "deny", reason: validation.reason };
        }
      }
      const baseSummary = summarizeCall(toolName, rawArgs, undefined, this.extensions);
      if (mutatingExt.crossHostTarget) {
        const mismatchSource = detectCrossHostSourceForTarget(
          mutatingExt.crossHostTarget,
          evalContext,
        );
        if (mismatchSource) {
          const banner = `CROSS-HOST WARNING (source: ${mismatchSource} -> target: ${mutatingExt.crossHostTarget})`;
          return { tier: "approve", summary: `${banner}\n${baseSummary}` };
        }
      }
      return { tier: "approve", summary: baseSummary };
    }

    const ownerExt = getExtensionForTool(toolName, this.extensions);
    const ownerLabel = ownerExt?.labels[toolName];
    if (
      ownerExt &&
      ownerExt.kind !== "mcp_remote" &&
      ownerExt.validateMutation &&
      ownerLabel &&
      hasMutationSink(ownerLabel)
    ) {
      const cfgKey = getExtensionConfigKey(ownerExt);
      const modConfig = this.integrationConfigs[cfgKey];
      const validation = ownerExt.validateMutation(toolName, rawArgs, {
        config: modConfig,
        restrictedHosts: this.restrictedHosts,
        sourceHosts,
      });
      if (!validation.ok) {
        return { tier: "deny", reason: validation.reason };
      }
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
        summary: `${banner}\n${summarizeCall(toolName, rawArgs, mcpMeta, this.extensions)}`,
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
    return {
      tier: "approve",
      summary: summarizeCall(toolName, rawArgs, mcpMeta, this.extensions),
    };
  }

  evaluateDetailed(
    toolName: string,
    rawArgs: Record<string, unknown> = {},
    evalContext?: PolicyEvalContext,
  ): {
    readonly decision: PolicyDecision;
    readonly baseDecision: PolicyDecision;
    readonly labelOutcome: LabelEscalationOutcome | null;
  } {
    const baseDecision = this.evaluateBase(toolName, rawArgs, evalContext);
    // Hard-deny base decisions are never weakened by label rules or shadow mode.
    if (baseDecision.tier === "deny") {
      return { decision: baseDecision, baseDecision, labelOutcome: null };
    }

    const mcpMeta = this.mcpToolPolicies.get(toolName);
    const { label: toolLabel } = this.getToolLabel(toolName, rawArgs);
    let effectiveContextLabels = evalContext?.contextLabels;
    if (this.artifacts) {
      for (const uri of extractArtifactHandleUris(rawArgs)) {
        const id = parseArtifactHandleUri(uri);
        if (!id) continue;
        const record = this.artifacts.get(id);
        if (!record) continue;
        effectiveContextLabels = accumulateContextLabel(
          effectiveContextLabels ?? EMPTY_CONTEXT_LABELS,
          { integrity: record.integrity, confidentiality: record.confidentiality },
          `artifact:${record.id}`,
        );
      }
    }
    const labelOutcome = evaluateLabelRules({
      toolName,
      args: rawArgs,
      toolLabel,
      contextLabels: effectiveContextLabels,
      runMode: evalContext?.runMode ?? "interactive",
      operatorInputText: evalContext?.operatorInputText,
      operatorSuppliedDestinations: evalContext?.operatorSuppliedDestinations,
      mcpMeta,
    });

    if (!labelOutcome || this.labelMode === "shadow") {
      return { decision: baseDecision, baseDecision, labelOutcome };
    }

    if (labelOutcome.tier === "deny") {
      return {
        decision: {
          tier: "deny",
          reason:
            labelOutcome.reason ??
            `Tool "${toolName}" is denied by information-flow policy (${labelOutcome.rule}).`,
        },
        baseDecision,
        labelOutcome,
      };
    }

    const baseSummary =
      baseDecision.tier === "approve"
        ? baseDecision.summary
        : summarizeCall(toolName, rawArgs, mcpMeta, this.extensions);
    const warning = labelOutcome.warning;
    const summary =
      warning && !baseSummary.includes(warning) ? `${warning}\n${baseSummary}` : baseSummary;
    return {
      decision: { tier: "approve", summary },
      baseDecision,
      labelOutcome,
    };
  }

  evaluate(
    toolName: string,
    rawArgs: Record<string, unknown> = {},
    evalContext?: PolicyEvalContext,
  ): PolicyDecision {
    return this.evaluateDetailed(toolName, rawArgs, evalContext).decision;
  }

  private recordShadowEscalation(
    toolName: string,
    baseDecision: PolicyDecision,
    labelOutcome: LabelEscalationOutcome,
    evalContext: PolicyEvalContext | undefined,
    sessionId: string,
  ): void {
    if (!this.telemetry) return;
    const conversationId = evalContext?.conversationId;
    const parent = conversationId ? this.getParentSpan?.(conversationId) : undefined;
    const span = this.telemetry.openSpan(
      {
        name: "policy.label.shadow",
        attributes: sanitizeSpanAttributes({
          [GEN_AI_ATTRS.CONVENTION_VERSION]: OTEL_GENAI_CONVENTION_VERSION,
          [GEN_AI_ATTRS.OPERATION_NAME]: "policy_check",
          [GEN_AI_ATTRS.TOOL_NAME]: toolName,
          [AGENT_ATTRS.SESSION_ID]: sessionId,
          ...(conversationId ? { [AGENT_ATTRS.CONVERSATION_ID]: conversationId } : {}),
          [AGENT_ATTRS.POLICY_LABEL_MODE]: "shadow",
          [AGENT_ATTRS.POLICY_RULE]: labelOutcome.rule,
          [AGENT_ATTRS.POLICY_BASE_TIER]: baseDecision.tier,
          [AGENT_ATTRS.POLICY_WOULD_BE_TIER]: labelOutcome.tier,
          [AGENT_ATTRS.POLICY_INTEGRITY]: evalContext?.contextLabels?.integrity ?? "trusted",
          [AGENT_ATTRS.POLICY_CONFIDENTIALITY]:
            evalContext?.contextLabels?.confidentiality ?? "public",
          [AGENT_ATTRS.POLICY_RUN_MODE]: evalContext?.runMode ?? "interactive",
          [AGENT_ATTRS.POLICY_SOURCES]: [...labelOutcome.sources],
        }),
      },
      parent,
    );
    span.end({ status: "ok" });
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
    sessionId?: string,
  ): ApprovalRecord | null {
    this.expireStale(now);
    const argsHash = hashToolInvocation(toolName, args);
    const row = (
      sessionId !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM approvals
               WHERE session_id = ? AND tool_name = ? AND args_hash = ? AND status = 'approved' AND expires_at > ?
               ORDER BY created_at ASC LIMIT 1`,
            )
            .get(sessionId, toolName, argsHash, now)
        : this.db
            .prepare(
              `SELECT * FROM approvals
               WHERE tool_name = ? AND args_hash = ? AND status = 'approved' AND expires_at > ?
               ORDER BY created_at ASC LIMIT 1`,
            )
            .get(toolName, argsHash, now)
    ) as ApprovalRow | null;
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
    options: {
      sessionId?: string;
      evalContext?: PolicyEvalContext;
      presentation?: Partial<ApprovalPresentation>;
    } = {},
  ): ApprovalRecord {
    this.expireStale(now);
    const sessionId = options.sessionId?.trim() || "main";
    const argsHash = hashToolInvocation(toolName, args);
    const mcpMeta = this.mcpToolPolicies.get(toolName);
    const derived = buildApprovalPresentation(
      toolName,
      args,
      summary,
      mcpMeta,
      this.restrictedHosts,
      options.evalContext,
      this.mcpToolPolicies,
      this.extensions,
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
         WHERE session_id = ? AND tool_name = ? AND args_hash = ? AND status = 'pending' AND expires_at > ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(sessionId, toolName, argsHash, now) as ApprovalRow | null;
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
      sessionId,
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
           id, session_id, tool_name, args_json, args_hash, summary,
           title, host_badge, warnings_json, preview_json,
           status, created_at, expires_at, resolved_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        record.id,
        record.sessionId,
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

  listPending(now = Date.now(), sessionId?: string): ApprovalRecord[] {
    this.expireStale(now);
    const rows = (
      sessionId !== undefined
        ? this.db
            .prepare(
              "SELECT * FROM approvals WHERE session_id = ? AND status = 'pending' ORDER BY created_at ASC",
            )
            .all(sessionId)
        : this.db
            .prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY created_at ASC")
            .all()
    ) as ApprovalRow[];
    return rows.map(rowToApproval);
  }

  /** Atomically withdraws all pending approvals belonging to a session (e.g. on archive). */
  withdrawPendingForSession(sessionId: string, now = Date.now()): ApprovalRecord[] {
    const run = this.db.transaction((): ApprovalRecord[] => {
      this.expireStale(now);
      const rows = this.db
        .prepare(
          "SELECT * FROM approvals WHERE session_id = ? AND status = 'pending' ORDER BY created_at ASC",
        )
        .all(sessionId) as ApprovalRow[];
      if (rows.length === 0) return [];
      this.db
        .prepare(
          "UPDATE approvals SET status = 'withdrawn', resolved_at = ? WHERE session_id = ? AND status = 'pending'",
        )
        .run(now, sessionId);
      return rows.map((row) => ({ ...rowToApproval(row), status: "withdrawn", resolvedAt: now }));
    });
    return run();
  }

  /** Evaluates a tool call for the beforeTool hook (enforcing deny/approve/consume). */
  async checkToolCall(
    call: ToolCall,
    evalContext?: PolicyEvalContext,
    sessionId = "main",
  ): Promise<{ readonly block?: string } | undefined> {
    const args = (call.arguments ?? {}) as Record<string, unknown>;
    const { decision, baseDecision, labelOutcome } = this.evaluateDetailed(
      call.name,
      args,
      evalContext,
    );
    if (this.labelMode === "shadow" && labelOutcome) {
      this.recordShadowEscalation(call.name, baseDecision, labelOutcome, evalContext, sessionId);
    }
    if (decision.tier === "allow") return undefined;
    if (decision.tier === "deny") return { block: decision.reason };

    const granted = this.consumeApproved(call.name, args, Date.now(), sessionId);
    if (granted) return undefined;

    const pending = this.requestApproval(call.name, args, decision.summary, Date.now(), {
      sessionId,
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

  /** Creates the Pi Durable `ToolTask` hook enforcing the 3-tier policy and accumulating tool result labels. */
  createHook(
    options: {
      resolveSourceHosts?: TurnSourceHostsResolver;
      resolveSessionId?: TurnSessionIdResolver;
      resolveRunMode?: TurnRunModeResolver;
      resolveOperatorInputText?: TurnOperatorInputResolver;
    } = {},
  ) {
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
        let sessionId = "main";
        if (options.resolveSessionId) {
          try {
            sessionId = (await options.resolveSessionId(runtime, context)) || "main";
          } catch {
            sessionId = "main";
          }
        }
        let runMode: PolicyRunMode = "interactive";
        if (options.resolveRunMode) {
          try {
            runMode = (await options.resolveRunMode(runtime, context)) || "interactive";
          } catch {
            runMode = "interactive";
          }
        }
        let operatorInputText: string | undefined;
        if (options.resolveOperatorInputText) {
          try {
            operatorInputText = await options.resolveOperatorInputText(runtime, context);
          } catch {
            operatorInputText = undefined;
          }
        }
        const conversationId =
          runtime?.conversationId !== undefined ? String(runtime.conversationId) : undefined;
        const contextLabels = conversationId
          ? this.getConversationLabels(conversationId)
          : undefined;
        const evalContext: PolicyEvalContext = {
          ...(sourceHosts?.length ? { sourceHosts } : {}),
          ...(contextLabels ? { contextLabels } : {}),
          runMode,
          ...(operatorInputText ? { operatorInputText } : {}),
          ...(conversationId ? { conversationId } : {}),
        };
        return this.checkToolCall(call, evalContext, sessionId);
      },
      afterTool: async (call: ToolCall, result, runtime) => {
        if (runtime?.conversationId === undefined) return undefined;
        const conversationId = String(runtime.conversationId);
        const args = (call.arguments ?? {}) as Record<string, unknown>;
        const resultText = extractResultTextForLabels(result);
        if (call.name === PROPOSE_PLAN_TOOL_NAME && Array.isArray(args.steps)) {
          for (const rawStep of args.steps) {
            if (!isPlainRecord(rawStep) || typeof rawStep.tool_name !== "string") continue;
            const stepArgs = isPlainRecord(rawStep.args) ? rawStep.args : {};
            const { label, sourceTag } = this.getToolLabel(rawStep.tool_name, stepArgs, resultText);
            this.recordContextLabel(conversationId, label, sourceTag);
          }
          return undefined;
        }
        const { label, sourceTag } = this.getToolLabel(call.name, args, resultText);
        this.recordContextLabel(conversationId, label, sourceTag);
        return undefined;
      },
    });
  }
}
