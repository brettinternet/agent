import type { Database } from "bun:sqlite";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import type { Context } from "@earendil-works/chord";
import { type ToolCall, validateToolArguments } from "@earendil-works/pi-ai";
import { hook, type ToolRegistration, ToolTask } from "@earendil-works/pi-durable";
import { extractArtifactHandleUris, parseArtifactHandleUri } from "../artifacts/handles.ts";
import type { ArtifactStore } from "../artifacts/store.ts";
import type { AgentConfig, TrustProfile } from "../config.ts";
import {
  AGENT_EXTENSIONS,
  collectExtensionLabels,
  formatExtensionApproval,
  getExtensionConfigKey,
  getExtensionForMutatingTool,
  getExtensionForTool,
  getExtensionMutatingToolNames,
  isExtensionMutationAutoAllowed,
} from "../extensions/registry.ts";
import type { AgentExtension } from "../extensions/types.ts";
import type { GithubConfig } from "../github/config.ts";
import { assertHerdrLayoutLabels } from "../herdr/backend.ts";
import { assignRunId, checkKeepalive, type KeepaliveLimits, START_TOOL } from "../herdr/runs.ts";
import type { HomeAssistantConfig } from "../home-assistant/integration.ts";
import { expandHerdrGroupKeyAliases } from "../inbox/store.ts";
import type { CommandRunner } from "../macos/runner.ts";
import { collectMcpToolPolicies, type McpResolvedToolPolicy } from "../mcp/bridge.ts";
import type { McpServerConfig, McpServerConfigInput } from "../mcp/config.ts";
import { findRestrictedHostInMemoryArgs } from "../memory/extension.ts";
import {
  AGENT_ATTRS,
  GEN_AI_ATTRS,
  OTEL_GENAI_CONVENTION_VERSION,
  sanitizeSpanAttributes,
} from "../telemetry/conventions.ts";
import type { SqliteTelemetryContext, TraceSpanParentRef } from "../telemetry/sqlite-adapter.ts";
import {
  type ApprovalProvenance,
  accumulateContextLabel,
  applyLabelOverrides,
  buildApprovalProvenance,
  buildPolicyLabelOverrides,
  type ContentLabel,
  type ContextLabelState,
  ContextLabelStore,
  EMPTY_CONTEXT_LABELS,
  evaluateLabelRules,
  type InboundEventSource,
  isApprovalProvenanceScope,
  isConfidentialityLabel,
  isIntegrityLabel,
  joinContentLabel,
  type LabelEscalationOutcome,
  labelForInboundEvent,
  mergeApprovalProvenance,
  type PolicyLabelMode,
  type PolicyLabelOverrides,
  type PolicyRunMode,
  resolveApprovalRisk,
  resolveToolLabel,
  type ToolLabel,
} from "./labels.ts";

export type {
  ApprovalProvenance,
  ApprovalProvenanceScope,
  ConfidentialityLabel,
  ContentLabel,
  ContextLabelState,
  InboundEventSource,
  IntegrityLabel,
  LabelEscalationOutcome,
  PolicyLabelMode,
  PolicyLabelOverrides,
  PolicyLabelRule,
  PolicyRunMode,
  ToolLabel,
  ToolSink,
} from "./labels.ts";
export { buildApprovalProvenance, buildPolicyLabelOverrides, resolveApprovalRisk };

export type PolicyDecision =
  | { tier: "allow" }
  | { tier: "deny"; reason: string }
  | { tier: "approve"; summary: string };

/** A tool call derived from a run record for keepalive. */
export interface RunActionCall {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
}

export interface PolicyEvalContext {
  sourceHost?: string;
  sourceHosts?: readonly string[];
  contextLabels?: ContextLabelState;
  /** Untrusted sources touched in the current turn (when turn provenance tracking is active). */
  turnUntrustedSources?: readonly string[];
  runMode?: PolicyRunMode;
  operatorInputText?: string;
  operatorSuppliedDestinations?: readonly string[];
  conversationId?: string;
}

export interface TurnProvenanceInfo {
  readonly turnKey: string;
  readonly inboundSources?: readonly InboundEventSource[];
}

export type TurnProvenanceResolver = (
  // biome-ignore lint/suspicious/noExplicitAny: TaskRuntime generic parameters come from Pi Durable's ToolTask hook
  runtime: any,
  context: Context,
) => Promise<TurnProvenanceInfo | undefined> | TurnProvenanceInfo | undefined;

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
  provenance?: ApprovalProvenance;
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
  provenance?: ApprovalProvenance;
  previewJson: string;
  herdrGroupKey?: string | null;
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

import { MAX_PLAN_STEPS, PROPOSE_PLAN_TOOL_NAME } from "./plan.ts";

export { MAX_PLAN_STEPS, PROPOSE_PLAN_TOOL_NAME };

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

function mcpHostBadge(meta: McpResolvedToolPolicy): string {
  return meta.trustProfile === "restricted"
    ? `[host: ${meta.host} | restricted]`
    : `[host: ${meta.host}]`;
}

function summarizeMcpCall(meta: McpResolvedToolPolicy, args: Record<string, unknown>): string {
  const parts: string[] = [`${mcpHostBadge(meta)} ${meta.rawToolName}`];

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
    // A bridged herdr_agent_start shares the in-process summary, including labels and keepalive.
    const bridged =
      mcpMeta.rawToolName === START_TOOL
        ? formatExtensionApproval(START_TOOL, args, extensions)
        : null;
    return bridged
      ? `${mcpHostBadge(mcpMeta)} ${bridged.summary}`
      : summarizeMcpCall(mcpMeta, args);
  }
  const formatted = formatExtensionApproval(toolName, args, extensions);
  if (formatted) return formatted.summary;
  return `Run ${toolName}(${JSON.stringify(args).slice(0, 160)})`;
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

function parseBoundedStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim())
    .slice(0, 16);
}

function extractResultContentLabel(result: unknown): {
  readonly label: ContentLabel;
  readonly authoritativeLabel?: boolean;
  readonly untrustedSource?: string;
  readonly confidentialitySource?: string;
  readonly untrustedSources?: readonly string[];
  readonly restrictedSources?: readonly string[];
} | null {
  if (typeof result !== "object" || result === null) return null;
  const details = (result as { details?: unknown }).details;
  if (typeof details !== "object" || details === null) return null;
  const raw = (details as { contentLabel?: unknown }).contentLabel;
  if (typeof raw !== "object" || raw === null) return null;
  const integrity = (raw as { integrity?: unknown }).integrity;
  const confidentiality = (raw as { confidentiality?: unknown }).confidentiality;
  if (!isIntegrityLabel(integrity) || !isConfidentialityLabel(confidentiality)) return null;
  const authoritativeLabel =
    (details as { authoritativeLabel?: unknown }).authoritativeLabel === true;
  const rawUntrusted = (details as { untrustedSource?: unknown }).untrustedSource;
  const rawSource = (details as { confidentialitySource?: unknown }).confidentialitySource;
  const untrustedSources = parseBoundedStringArray(
    (details as { untrustedSources?: unknown }).untrustedSources,
  );
  const restrictedSources = parseBoundedStringArray(
    (details as { restrictedSources?: unknown }).restrictedSources,
  );
  return {
    label: { integrity, confidentiality },
    ...(authoritativeLabel ? { authoritativeLabel: true } : {}),
    ...(typeof rawUntrusted === "string" && rawUntrusted.trim().length > 0
      ? { untrustedSource: rawUntrusted.trim() }
      : {}),
    ...(typeof rawSource === "string" && rawSource.trim().length > 0
      ? { confidentialitySource: rawSource.trim() }
      : {}),
    ...(untrustedSources && untrustedSources.length > 0 ? { untrustedSources } : {}),
    ...(restrictedSources && restrictedSources.length > 0 ? { restrictedSources } : {}),
  };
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

  const extApproval = formatExtensionApproval(toolName, args, extensions, { restrictedHosts });
  if (extApproval) {
    if (extApproval.warnings) {
      warnings.push(...extApproval.warnings);
    }
    return {
      title: extApproval.title ?? extApproval.summary,
      hostBadge: extApproval.hostBadge,
      warnings: dedupeWarnings(warnings),
      previewJson: buildBoundedPreview(extApproval.previewArgs ?? args),
      ...(extApproval.provenance ? { provenance: extApproval.provenance } : {}),
    };
  }

  return {
    title: `Run ${toolName}`,
    hostBadge: null,
    warnings: dedupeWarnings(warnings),
    previewJson: buildBoundedPreview(args),
  };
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
  provenance_json?: string | null;
  preview_json: string;
  herdr_group_key?: string | null;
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

function parseProvenanceJson(raw: string | null | undefined): ApprovalProvenance | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!isPlainRecord(parsed) || !isIntegrityLabel(parsed.integrity)) {
      return undefined;
    }
    const confidentiality = isConfidentialityLabel(parsed.confidentiality)
      ? parsed.confidentiality
      : undefined;
    const scope = isApprovalProvenanceScope(parsed.scope) ? parsed.scope : undefined;
    const sources = parseBoundedStringArray(parsed.sources);
    const turn_sources = parseBoundedStringArray(parsed.turn_sources);
    const untrusted_sources = parseBoundedStringArray(parsed.untrusted_sources);
    const restricted_sources = parseBoundedStringArray(parsed.restricted_sources);
    return {
      integrity: parsed.integrity,
      ...(confidentiality ? { confidentiality } : {}),
      ...(scope ? { scope } : {}),
      ...(sources !== undefined ? { sources } : {}),
      ...(turn_sources && turn_sources.length > 0 ? { turn_sources } : {}),
      ...(untrusted_sources !== undefined ? { untrusted_sources } : {}),
      ...(restricted_sources !== undefined ? { restricted_sources } : {}),
    };
  } catch {
    return undefined;
  }
}

function deriveHerdrGroupKeyFromArgs(
  toolName: string,
  args: Record<string, unknown>,
): string | null {
  if (!toolName.startsWith("herdr_")) return null;
  const rawTarget = typeof args.target === "string" ? args.target.trim() : "";
  if (!rawTarget) return null;
  const slashIdx = rawTarget.indexOf("/");
  const explicitMachine = typeof args.machine === "string" ? args.machine.trim() : "";
  const machine =
    explicitMachine ||
    (slashIdx > 0 && /^t[a-zA-Z0-9]{1,16}$/.test(rawTarget.slice(slashIdx + 1))
      ? rawTarget.slice(0, slashIdx)
      : "local");
  return `herdr:${machine.toLowerCase()}:${rawTarget.toLowerCase()}`;
}

function rowToApproval(row: ApprovalRow): ApprovalRecord {
  const provenance = parseProvenanceJson(row.provenance_json);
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
    ...(provenance ? { provenance } : {}),
    previewJson: row.preview_json || "{}",
    herdrGroupKey: row.herdr_group_key ?? null,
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
  private readonly integrationConfigs: Readonly<Record<string, unknown>>;
  private readonly extensions: readonly AgentExtension[];
  private readonly extensionLabels: Readonly<Record<string, ToolLabel>>;
  private readonly labelMode: PolicyLabelMode;
  private readonly labelOverrides?: PolicyLabelOverrides;
  private readonly contextLabels: ContextLabelStore;
  private readonly activeTurnKeys = new Map<string, string>();
  private readonly turnUntrustedSources = new Map<string, { turnKey: string; sources: string[] }>();
  private readonly artifacts?: ArtifactStore;
  private readonly telemetry?: SqliteTelemetryContext;
  private readonly getParentSpan?: (conversationId: string) => TraceSpanParentRef | undefined;
  private readonly platform?: NodeJS.Platform;
  private readonly runner?: CommandRunner;
  private readonly ttlMs: number;
  private readonly keepaliveLimits?: KeepaliveLimits;
  private readonly tools = new Map<string, PolicyToolValidator>();
  private onRequest?: ApprovalRequestHandler;
  private readonly approvalListeners = new Set<ApprovalRequestHandler>();

  constructor(
    db: Database,
    policy: Omit<AgentConfig["policy"], "labels" | "hosts"> & {
      labels?: AgentConfig["policy"]["labels"];
      hosts?: AgentConfig["policy"]["hosts"];
    },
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
      platform?: NodeJS.Platform;
      runner?: CommandRunner;
      /** `supervision.keepalive` maximums; a larger `herdr_agent_start` keepalive is refused. */
      keepaliveLimits?: KeepaliveLimits;
    } = {},
  ) {
    this.db = db;
    this.keepaliveLimits = options.keepaliveLimits;
    this.denySet = new Set(policy.deny);
    this.labelMode = policy.labels?.mode ?? "shadow";
    this.labelOverrides = buildPolicyLabelOverrides(policy);
    this.contextLabels = new ContextLabelStore(db);
    this.artifacts = options.artifacts;
    this.telemetry = options.telemetry;
    this.getParentSpan = options.getParentSpan;
    this.platform = options.platform;
    this.runner = options.runner;
    const existingHerdr = isPlainRecord(options.integrations?.herdr)
      ? options.integrations.herdr
      : undefined;
    this.integrationConfigs = {
      ...options.integrations,
      ...(options.homeAssistant !== undefined ? { home_assistant: options.homeAssistant } : {}),
      ...(options.github !== undefined ? { github: options.github } : {}),
      ...(options.herdrRestrictedReadRoots !== undefined
        ? {
            herdr: {
              ...existingHerdr,
              restricted_read_roots: options.herdrRestrictedReadRoots,
            },
          }
        : {}),
    };
    this.extensions = options.extensions ?? AGENT_EXTENSIONS;
    this.extensionLabels = collectExtensionLabels(this.extensions);
    this.mcpToolPolicies = options.mcpServers
      ? collectMcpToolPolicies(options.mcpServers, options.hostTrustProfiles)
      : new Map();
    const restricted = new Set<string>();
    for (const [host, cfg] of Object.entries(policy.hosts ?? {})) {
      if (cfg.trust_profile === "restricted") {
        const key = host.trim().toLowerCase();
        if (key) restricted.add(key);
      }
    }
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

  getLabelOverrides(): PolicyLabelOverrides | undefined {
    return this.labelOverrides;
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
      labelOverrides: this.labelOverrides,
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
    const { label, sourceTag } = labelForInboundEvent(
      source,
      this.restrictedHosts,
      this.labelOverrides,
    );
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
    const key = String(conversationId);
    this.contextLabels.clear(key);
    this.activeTurnKeys.delete(key);
    this.turnUntrustedSources.delete(key);
  }

  private recordTurnUntrustedSource(conversationId: string, turnKey: string, source: string): void {
    const trimmed = source.trim();
    if (!trimmed) return;
    const current = this.turnUntrustedSources.get(conversationId);
    const prev = current && current.turnKey === turnKey ? current.sources : [];
    const next = [trimmed, ...prev.filter((existing) => existing !== trimmed)].slice(0, 16);
    this.turnUntrustedSources.set(conversationId, { turnKey, sources: next });
  }

  private getTurnUntrustedSources(conversationId: string, turnInfo: TurnProvenanceInfo): string[] {
    const current = this.turnUntrustedSources.get(conversationId);
    const toolSources = current && current.turnKey === turnInfo.turnKey ? current.sources : [];
    const inboundUntrusted: string[] = [];
    for (const inbound of turnInfo.inboundSources ?? []) {
      const { label, sourceTag } = labelForInboundEvent(
        inbound,
        this.restrictedHosts,
        this.labelOverrides,
      );
      if (label.integrity === "untrusted" && !inboundUntrusted.includes(sourceTag)) {
        inboundUntrusted.push(sourceTag);
      }
    }
    const seen = new Set<string>();
    const out: string[] = [];
    for (const src of [...toolSources, ...inboundUntrusted]) {
      if (!seen.has(src)) {
        seen.add(src);
        out.push(src);
      }
    }
    return out;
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
        provenance_json TEXT,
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
    if (!columns.has("provenance_json")) {
      this.db.exec("ALTER TABLE approvals ADD COLUMN provenance_json TEXT");
    }
    if (!columns.has("preview_json")) {
      this.db.exec("ALTER TABLE approvals ADD COLUMN preview_json TEXT NOT NULL DEFAULT '{}'");
    }
    if (!columns.has("herdr_group_key")) {
      this.db.exec("ALTER TABLE approvals ADD COLUMN herdr_group_key TEXT");
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS approvals_session_status_idx ON approvals (session_id, status)",
    );
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS approvals_herdr_group_status_idx ON approvals (herdr_group_key, status)",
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
    options?: {
      readonly recordShadow?: boolean;
      readonly sessionId?: string;
      readonly parentSpan?: TraceSpanParentRef;
    },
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

    const { decision } = this.evaluateDetailed(rawToolName, rawStepArgs, evalContext, options);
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

    if (this.isHerdrPaneOpenTool(toolName)) {
      try {
        assertHerdrLayoutLabels(rawArgs.workspace_label, rawArgs.tab_label);
      } catch (error) {
        return {
          tier: "deny",
          reason: error instanceof Error ? error.message : String(error),
        };
      }
    }

    if (rawArgs.keepalive !== undefined && this.isStartTool(toolName)) {
      const reason = this.keepaliveLimits
        ? checkKeepalive(rawArgs, this.keepaliveLimits)
        : "keepalive is not configured on this host (supervision.keepalive).";
      if (reason) return { tier: "deny", reason };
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
        const check = this.validatePlanStep(rawArgs.steps[i], i + 1, evalContext, {
          recordShadow: false,
        });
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
    if (ownerExt && ownerExt.kind !== "mcp_remote" && ownerExt.validateMutation) {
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
    if (
      personalTool &&
      isExtensionMutationAutoAllowed(
        personalTool,
        rawArgs,
        this.integrationConfigs,
        this.extensions,
      )
    ) {
      return { tier: "allow" };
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
    options?: {
      readonly recordShadow?: boolean;
      readonly sessionId?: string;
      readonly parentSpan?: TraceSpanParentRef;
    },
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

    if (!labelOutcome) {
      return { decision: baseDecision, baseDecision, labelOutcome };
    }

    if (this.labelMode === "shadow") {
      if (options?.recordShadow !== false) {
        this.recordShadowEscalation(
          toolName,
          baseDecision,
          labelOutcome,
          evalContext,
          options?.sessionId ?? "main",
          effectiveContextLabels,
          options?.parentSpan,
        );
      }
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
    options?: {
      readonly recordShadow?: boolean;
      readonly sessionId?: string;
      readonly parentSpan?: TraceSpanParentRef;
    },
  ): PolicyDecision {
    return this.evaluateDetailed(toolName, rawArgs, evalContext, options).decision;
  }

  private recordShadowEscalation(
    toolName: string,
    baseDecision: PolicyDecision,
    labelOutcome: LabelEscalationOutcome,
    evalContext: PolicyEvalContext | undefined,
    sessionId: string,
    effectiveContextLabels?: ContextLabelState,
    parentSpan?: TraceSpanParentRef,
  ): void {
    if (!this.telemetry) return;
    const conversationId = evalContext?.conversationId;
    const parent =
      parentSpan ?? (conversationId ? this.getParentSpan?.(conversationId) : undefined);
    const escalationKind =
      baseDecision.tier === "approve" && labelOutcome.tier === "approve"
        ? "already_approve"
        : "escalated";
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
          [AGENT_ATTRS.POLICY_ESCALATION_KIND]: escalationKind,
          [AGENT_ATTRS.POLICY_INTEGRITY]:
            effectiveContextLabels?.integrity ?? evalContext?.contextLabels?.integrity ?? "trusted",
          [AGENT_ATTRS.POLICY_CONFIDENTIALITY]:
            effectiveContextLabels?.confidentiality ??
            evalContext?.contextLabels?.confidentiality ??
            "public",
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
      provenance?: ApprovalProvenance;
      herdrGroupKey?: string | null;
    } = {},
  ): ApprovalRecord {
    this.expireStale(now);
    const sessionId = options.sessionId?.trim() || "main";
    const herdrGroupKey =
      options.herdrGroupKey !== undefined
        ? options.herdrGroupKey?.trim().toLowerCase() || null
        : deriveHerdrGroupKeyFromArgs(toolName, args);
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
    let effectiveContextLabels = options.evalContext?.contextLabels;
    let effectiveTurnUntrusted = options.evalContext?.turnUntrustedSources;
    if (this.artifacts) {
      const artifactUntrusted: string[] = [];
      for (const uri of extractArtifactHandleUris(args)) {
        const id = parseArtifactHandleUri(uri);
        if (!id) continue;
        const record = this.artifacts.get(id);
        if (!record) continue;
        const sourceTag = `artifact:${record.id}`;
        effectiveContextLabels = accumulateContextLabel(
          effectiveContextLabels ?? EMPTY_CONTEXT_LABELS,
          { integrity: record.integrity, confidentiality: record.confidentiality },
          sourceTag,
        );
        if (record.integrity === "untrusted") {
          artifactUntrusted.push(sourceTag);
        }
      }
      if (artifactUntrusted.length > 0) {
        effectiveTurnUntrusted = [...artifactUntrusted, ...(effectiveTurnUntrusted ?? [])];
      }
    }
    const provenance = mergeApprovalProvenance(
      options.provenance ??
        buildApprovalProvenance(
          effectiveContextLabels,
          effectiveTurnUntrusted !== undefined
            ? { turnUntrustedSources: effectiveTurnUntrusted }
            : undefined,
        ),
      options.presentation?.provenance ?? derived.provenance,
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
      const mergedProvenance = mergeApprovalProvenance(existingRecord.provenance, provenance);
      const provenanceChanged =
        JSON.stringify(mergedProvenance ?? null) !==
        JSON.stringify(existingRecord.provenance ?? null);
      if (upgradeSummary || warningsChanged || provenanceChanged) {
        const nextSummary = upgradeSummary ? summary : existingRecord.summary;
        this.db
          .prepare(
            "UPDATE approvals SET summary = ?, warnings_json = ?, provenance_json = ? WHERE id = ?",
          )
          .run(
            nextSummary,
            JSON.stringify(mergedWarnings),
            mergedProvenance ? JSON.stringify(mergedProvenance) : null,
            existing.id,
          );
        return {
          ...existingRecord,
          summary: nextSummary,
          warnings: mergedWarnings,
          ...(mergedProvenance ? { provenance: mergedProvenance } : {}),
        };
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
      ...(provenance ? { provenance } : {}),
      previewJson: presentation.previewJson,
      herdrGroupKey,
      status: "pending",
      createdAt: now,
      expiresAt: now + this.ttlMs,
      resolvedAt: null,
    };
    this.db
      .prepare(
        `INSERT INTO approvals (
           id, session_id, tool_name, args_json, args_hash, summary,
           title, host_badge, warnings_json, provenance_json, preview_json,
           herdr_group_key, status, created_at, expires_at, resolved_at
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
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
        record.provenance ? JSON.stringify(record.provenance) : null,
        record.previewJson,
        record.herdrGroupKey ?? null,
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

  /** Atomically withdraws a single pending approval by ID and returns it (or null if not pending). */
  withdrawById(id: string, now = Date.now()): ApprovalRecord | null {
    const run = this.db.transaction((): ApprovalRecord | null => {
      this.expireStale(now);
      const row = this.db
        .prepare("SELECT * FROM approvals WHERE id = ? AND status = 'pending'")
        .get(id) as ApprovalRow | null;
      if (!row) return null;
      const res = this.db
        .prepare(
          "UPDATE approvals SET status = 'withdrawn', resolved_at = ? WHERE id = ? AND status = 'pending'",
        )
        .run(now, id);
      if (res.changes !== 1) return null;
      return { ...rowToApproval(row), status: "withdrawn", resolvedAt: now };
    });
    return run();
  }

  /**
   * Atomically withdraws all pending approvals correlated to a Herdr target group key
   * (e.g. `herdr:local:t7`) and returns the withdrawn records.
   */
  withdrawPendingByHerdrGroupKey(groupKey: string, now = Date.now()): ApprovalRecord[] {
    const keys = expandHerdrGroupKeyAliases(groupKey);
    if (keys.length === 0) return [];
    const placeholders = keys.map(() => "?").join(", ");
    const run = this.db.transaction((): ApprovalRecord[] => {
      this.expireStale(now);
      const rows = this.db
        .prepare(
          `SELECT * FROM approvals
           WHERE herdr_group_key IN (${placeholders}) AND status = 'pending'
           ORDER BY created_at ASC`,
        )
        .all(...keys) as ApprovalRow[];
      if (rows.length === 0) return [];
      this.db
        .prepare(
          `UPDATE approvals
           SET status = 'withdrawn', resolved_at = ?
           WHERE herdr_group_key IN (${placeholders}) AND status = 'pending'`,
        )
        .run(now, ...keys);
      return rows.map((row) => ({ ...rowToApproval(row), status: "withdrawn", resolvedAt: now }));
    });
    return run();
  }

  /** `herdr_agent_start`, in process or through a host MCP bridge. */
  private isStartTool(toolName: string): boolean {
    return (
      toolName === START_TOOL || this.mcpToolPolicies.get(toolName)?.rawToolName === START_TOOL
    );
  }

  /** `herdr_open` or `herdr_agent_start`, in process or through a host MCP bridge. */
  private isHerdrPaneOpenTool(toolName: string): boolean {
    const raw = this.mcpToolPolicies.get(toolName)?.rawToolName ?? toolName;
    return raw === "herdr_open" || raw === START_TOOL;
  }

  /** Evaluates a tool call for the beforeTool hook (enforcing deny/approve/consume). */
  async checkToolCall(
    call: ToolCall,
    evalContext?: PolicyEvalContext,
    sessionId = "main",
  ): Promise<{ readonly block?: string } | undefined> {
    const callArgs = (call.arguments ?? {}) as Record<string, unknown>;
    const registeredTool =
      call.name !== PROPOSE_PLAN_TOOL_NAME ? this.tools.get(call.name) : undefined;
    if (registeredTool) {
      try {
        const prepared = registeredTool.prepareArguments
          ? registeredTool.prepareArguments({ ...callArgs })
          : callArgs;
        validateToolArguments(registeredTool, {
          ...call,
          arguments: prepared as never,
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return { block: `Invalid arguments for tool ${call.name}: ${msg}` };
      }
    }
    // Every start is a run: the approval (and so the started terminal) carries a run ID.
    const args = this.isStartTool(call.name) ? assignRunId(callArgs) : callArgs;
    const { decision } = this.evaluateDetailed(call.name, args, evalContext, { sessionId });
    if (decision.tier === "allow") return undefined;
    if (decision.tier === "deny") return { block: decision.reason };

    const granted = this.consumeApproved(call.name, callArgs, Date.now(), sessionId);
    if (granted) return undefined;

    let enrichedSummary = decision.summary;
    let enrichedPresentation: Partial<ApprovalPresentation> | undefined;
    const ownerExt = getExtensionForTool(call.name, this.extensions);
    if (ownerExt?.enrichApproval) {
      try {
        const enriched = await ownerExt.enrichApproval(call.name, args, {
          platform: this.platform,
          runner: this.runner,
          restrictedHosts: this.restrictedHosts,
        });
        if (enriched) {
          enrichedSummary = decision.summary.includes("\n")
            ? `${decision.summary.slice(0, decision.summary.lastIndexOf("\n") + 1)}${enriched.summary}`
            : enriched.summary;
          enrichedPresentation = {
            title: enriched.title ?? enriched.summary,
            hostBadge: enriched.hostBadge,
            ...(enriched.previewArgs
              ? { previewJson: buildBoundedPreview(enriched.previewArgs) }
              : {}),
            ...(enriched.provenance ? { provenance: enriched.provenance } : {}),
          };
        }
      } catch {
        // Best-effort enrichment must never block or fail approval creation.
      }
    }

    const pending = this.requestApproval(call.name, args, enrichedSummary, Date.now(), {
      sessionId,
      evalContext,
      presentation: enrichedPresentation,
    });
    await this.notifyApprovalRequested(pending);
    return {
      block: `Approval required (${pending.id}): ${pending.summary}. An interactive approval card has already been shown to the user — wait for their confirmation without retrying with altered arguments. Reply with exactly NO_REPLY unless you also have other non-approval findings, tool errors, or questions to report.`,
    };
  }

  /**
   * Requests Tier-2 approval for a host-proposed call (for example `/dispatch`) even when the
   * tool would otherwise be allowed, after the same deny checks as a model call.
   */
  async proposeApproval(
    toolName: string,
    proposedArgs: Record<string, unknown>,
    sessionId = "main",
  ): Promise<{ readonly denied: string } | { readonly approval: ApprovalRecord }> {
    const args = this.isStartTool(toolName) ? assignRunId(proposedArgs) : proposedArgs;
    const decision = this.evaluate(toolName, args, { runMode: "interactive" }, { sessionId });
    if (decision.tier === "deny") return { denied: decision.reason };
    const summary =
      decision.tier === "approve"
        ? decision.summary
        : summarizeCall(toolName, args, this.mcpToolPolicies.get(toolName), this.extensions);
    const approval = this.requestApproval(toolName, args, summary, Date.now(), { sessionId });
    await this.notifyApprovalRequested(approval);
    return { approval };
  }

  /**
   * Decision for a host-initiated keepalive call. The run record is the authorisation: a call
   * whose tool and canonical arguments equal one derived from the record is allowed without a
   * new approval, except on a restricted-trust host. Any other call keeps its normal tier, and
   * hard denies are never weakened.
   */
  evaluateRunAction(call: RunActionCall, derived: readonly RunActionCall[]): PolicyDecision {
    const decision = this.evaluate(
      call.toolName,
      call.args,
      { runMode: "background" },
      { recordShadow: false },
    );
    if (decision.tier !== "approve") return decision;
    const mcpMeta = this.mcpToolPolicies.get(call.toolName);
    const machine = typeof call.args.machine === "string" ? call.args.machine.trim() : "";
    const restricted = mcpMeta
      ? mcpMeta.trustProfile === "restricted"
      : machine !== "" && this.restrictedHosts.has(machine.toLowerCase());
    if (restricted) return decision;
    const hash = hashToolInvocation(call.toolName, call.args);
    const matches = derived.some((d) =>
      constantTimeEqualUtf8(hashToolInvocation(d.toolName, d.args), hash),
    );
    return matches ? { tier: "allow" } : decision;
  }

  /** Dispatches an already-created pending approval to registered listeners (event bus, push, Telegram). */
  async notifyApprovalRequested(pending: ApprovalRecord): Promise<void> {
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
  }

  /** Creates the Pi Durable `ToolTask` hook enforcing the 3-tier policy and accumulating tool result labels. */
  createHook(
    options: {
      resolveSourceHosts?: TurnSourceHostsResolver;
      resolveSessionId?: TurnSessionIdResolver;
      resolveRunMode?: TurnRunModeResolver;
      resolveOperatorInputText?: TurnOperatorInputResolver;
      resolveTurnProvenance?: TurnProvenanceResolver;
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
        let turnUntrustedSources: readonly string[] | undefined;
        if (conversationId && options.resolveTurnProvenance) {
          try {
            const turnInfo = await options.resolveTurnProvenance(runtime, context);
            if (turnInfo) {
              this.activeTurnKeys.set(conversationId, turnInfo.turnKey);
              turnUntrustedSources = this.getTurnUntrustedSources(conversationId, turnInfo);
            }
          } catch {
            turnUntrustedSources = undefined;
          }
        }
        const contextLabels = conversationId
          ? this.getConversationLabels(conversationId)
          : undefined;
        const evalContext: PolicyEvalContext = {
          ...(sourceHosts?.length ? { sourceHosts } : {}),
          ...(contextLabels ? { contextLabels } : {}),
          ...(turnUntrustedSources !== undefined ? { turnUntrustedSources } : {}),
          runMode,
          ...(operatorInputText ? { operatorInputText } : {}),
          ...(conversationId ? { conversationId } : {}),
        };
        return this.checkToolCall(call, evalContext, sessionId);
      },
      afterTool: async (call: ToolCall, result, runtime) => {
        if (runtime?.conversationId === undefined) return undefined;
        const conversationId = String(runtime.conversationId);
        const turnKey = this.activeTurnKeys.get(conversationId);
        const args = (call.arguments ?? {}) as Record<string, unknown>;
        const resultText = extractResultTextForLabels(result);
        if (call.name === PROPOSE_PLAN_TOOL_NAME && Array.isArray(args.steps)) {
          for (const rawStep of args.steps) {
            if (!isPlainRecord(rawStep) || typeof rawStep.tool_name !== "string") continue;
            const stepArgs = isPlainRecord(rawStep.args) ? rawStep.args : {};
            const { label, sourceTag } = this.getToolLabel(rawStep.tool_name, stepArgs, resultText);
            this.recordContextLabel(conversationId, label, sourceTag);
            if (turnKey && label.integrity === "untrusted") {
              this.recordTurnUntrustedSource(conversationId, turnKey, sourceTag);
            }
          }
          return undefined;
        }
        const { label, sourceTag } = this.getToolLabel(call.name, args, resultText);
        const resultLabelInfo = extractResultContentLabel(result);
        const effectiveLabel = resultLabelInfo
          ? resultLabelInfo.authoritativeLabel
            ? applyLabelOverrides(
                resultLabelInfo.label,
                { sourceTags: [call.name] },
                this.labelOverrides,
              )
            : joinContentLabel(label, resultLabelInfo.label)
          : label;
        const untrustedSources =
          effectiveLabel.integrity === "untrusted"
            ? resultLabelInfo?.untrustedSources && resultLabelInfo.untrustedSources.length > 0
              ? resultLabelInfo.untrustedSources
              : [resultLabelInfo?.untrustedSource ?? sourceTag]
            : [];
        const restrictedSources =
          effectiveLabel.confidentiality === "restricted"
            ? resultLabelInfo?.restrictedSources && resultLabelInfo.restrictedSources.length > 0
              ? resultLabelInfo.restrictedSources
              : [resultLabelInfo?.confidentialitySource ?? sourceTag]
            : [];
        if (untrustedSources.length > 0 || restrictedSources.length > 0) {
          this.recordContextLabel(conversationId, {
            integrity: "trusted",
            confidentiality:
              effectiveLabel.confidentiality === "restricted"
                ? "private"
                : effectiveLabel.confidentiality,
          });
          for (const src of untrustedSources) {
            this.recordContextLabel(
              conversationId,
              { integrity: "untrusted", confidentiality: "public" },
              src,
            );
            if (turnKey) {
              this.recordTurnUntrustedSource(conversationId, turnKey, src);
            }
          }
          for (const src of restrictedSources) {
            this.recordContextLabel(
              conversationId,
              { integrity: "trusted", confidentiality: "restricted" },
              src,
            );
          }
        } else {
          this.recordContextLabel(conversationId, effectiveLabel);
        }
        return undefined;
      },
    });
  }
}
