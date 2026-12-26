import type { Database } from "bun:sqlite";
import type { HostCapability, HostConfig, LabelOverride } from "../config-primitives.ts";
import type { McpResolvedToolPolicy } from "../mcp/bridge.ts";

export type IntegrityLabel = "trusted" | "untrusted";
export type ConfidentialityLabel = "public" | "private" | "restricted";
export type ApprovalProvenanceScope = "turn" | "session";
export type ToolSink = "egress" | "mutation";
export type PolicyLabelMode = "shadow" | "enforce";
export type PolicyRunMode = "interactive" | "background";

export interface ContentLabel {
  readonly integrity: IntegrityLabel;
  readonly confidentiality: ConfidentialityLabel;
}

export interface PolicyLabelOverrides {
  /** Per-host capability overrides from `policy.hosts.<host>.capabilities.<capability>`. Keys are lowercased. */
  readonly hostCapabilities?: Readonly<
    Record<string, Readonly<Partial<Record<HostCapability, LabelOverride>>>>
  >;
  /** Explicit per-source or per-tool overrides from `policy.labels.sources.<key>`. Keys are lowercased. */
  readonly sources?: Readonly<Record<string, LabelOverride>>;
}

export interface ToolLabel extends ContentLabel {
  /** Whether the tool is an external egress sink, a state mutation sink, or both. */
  readonly sink?: ToolSink | readonly ToolSink[];
}

export interface ContextLabelState extends ContentLabel {
  /** Provenance sources that contributed `untrusted` integrity (bounded, deduplicated). */
  readonly untrustedSources: readonly string[];
  /** Provenance sources that contributed `restricted` confidentiality (bounded, deduplicated). */
  readonly restrictedSources: readonly string[];
}

/** Structured approval provenance metadata aligned with USP `ApprovalProvenanceSchema`. */
export interface ApprovalProvenance {
  readonly integrity: IntegrityLabel;
  readonly confidentiality?: ConfidentialityLabel;
  readonly scope?: ApprovalProvenanceScope;
  readonly sources?: readonly string[];
  readonly turn_sources?: readonly string[];
  readonly untrusted_sources?: readonly string[];
  readonly restricted_sources?: readonly string[];
}

export type PolicyLabelRule =
  | "restricted_egress_deny"
  | "untrusted_egress_background_deny"
  | "untrusted_egress_interactive_approve"
  | "untrusted_mutation_approve";

export interface LabelEscalationOutcome {
  readonly rule: PolicyLabelRule;
  readonly tier: "approve" | "deny";
  readonly reason?: string;
  readonly warning?: string;
  readonly sources: readonly string[];
}

export interface InboundEventSource {
  readonly kind: "inbox" | "watch";
  /** Hub-authenticated source host or client identifier (never taken from sender payload). */
  readonly authenticatedSource: string;
}

const MAX_PROVENANCE_SOURCES = 16;

const CONFIDENTIALITY_RANK: Readonly<Record<ConfidentialityLabel, number>> = {
  public: 0,
  private: 1,
  restricted: 2,
};

export const EMPTY_CONTEXT_LABELS: ContextLabelState = Object.freeze({
  integrity: "trusted",
  confidentiality: "public",
  untrustedSources: [],
  restrictedSources: [],
});

/** Fail-closed default for any tool not present in the label table (§7.1). */
export const UNKNOWN_TOOL_LABEL: ToolLabel = Object.freeze({
  integrity: "untrusted",
  confidentiality: "private",
  sink: ["egress", "mutation"] as readonly ToolSink[],
});

export function isIntegrityLabel(value: unknown): value is IntegrityLabel {
  return value === "trusted" || value === "untrusted";
}

export function isConfidentialityLabel(value: unknown): value is ConfidentialityLabel {
  return value === "public" || value === "private" || value === "restricted";
}

export function isApprovalProvenanceScope(value: unknown): value is ApprovalProvenanceScope {
  return value === "turn" || value === "session";
}

export function joinIntegrity(a: IntegrityLabel, b: IntegrityLabel): IntegrityLabel {
  return a === "untrusted" || b === "untrusted" ? "untrusted" : "trusted";
}

export function joinConfidentiality(
  a: ConfidentialityLabel,
  b: ConfidentialityLabel,
): ConfidentialityLabel {
  return CONFIDENTIALITY_RANK[a] >= CONFIDENTIALITY_RANK[b] ? a : b;
}

export function joinContentLabel(a: ContentLabel, b: ContentLabel): ContentLabel {
  return {
    integrity: joinIntegrity(a.integrity, b.integrity),
    confidentiality: joinConfidentiality(a.confidentiality, b.confidentiality),
  };
}

export function hasEgressSink(label: ToolLabel): boolean {
  if (!label.sink) return false;
  return Array.isArray(label.sink) ? label.sink.includes("egress") : label.sink === "egress";
}

export function hasMutationSink(label: ToolLabel): boolean {
  if (!label.sink) return false;
  return Array.isArray(label.sink) ? label.sink.includes("mutation") : label.sink === "mutation";
}

/** Inserts or promotes `item` to index 0 (most-recent-first), evicting the oldest entry past the cap. */
function prependBoundedUnique(list: readonly string[], item: string | undefined): string[] {
  const trimmed = item?.trim();
  if (!trimmed) return [...list];
  const out = [trimmed, ...list.filter((existing) => existing !== trimmed)];
  return out.length > MAX_PROVENANCE_SOURCES ? out.slice(0, MAX_PROVENANCE_SOURCES) : out;
}

/** Concatenates prioritized lists in order, deduplicating while keeping earliest occurrence, up to the cap. */
function mergeBoundedUniqueLists(...lists: readonly (readonly string[] | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      const trimmed = raw.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      out.push(trimmed);
      if (out.length >= MAX_PROVENANCE_SOURCES) return out;
    }
  }
  return out;
}

export function accumulateContextLabel(
  current: ContextLabelState,
  addition: ContentLabel,
  source?: string,
): ContextLabelState {
  const integrity = joinIntegrity(current.integrity, addition.integrity);
  const confidentiality = joinConfidentiality(current.confidentiality, addition.confidentiality);
  const untrustedSources =
    addition.integrity === "untrusted"
      ? prependBoundedUnique(current.untrustedSources, source)
      : [...current.untrustedSources];
  const restrictedSources =
    addition.confidentiality === "restricted"
      ? prependBoundedUnique(current.restrictedSources, source)
      : [...current.restrictedSources];
  return {
    integrity,
    confidentiality,
    untrustedSources,
    restrictedSources,
  };
}

export function mergeContextLabelStates(
  base: ContextLabelState,
  incoming: ContextLabelState,
): ContextLabelState {
  return {
    integrity: joinIntegrity(base.integrity, incoming.integrity),
    confidentiality: joinConfidentiality(base.confidentiality, incoming.confidentiality),
    untrustedSources: mergeBoundedUniqueLists(incoming.untrustedSources, base.untrustedSources),
    restrictedSources: mergeBoundedUniqueLists(incoming.restrictedSources, base.restrictedSources),
  };
}

export function formatProvenanceWarning(sources: readonly string[]): string {
  const unique = [...new Set(sources.map((s) => s.trim()).filter(Boolean))];
  if (unique.length === 0) {
    return "PROVENANCE WARNING: untrusted content in context";
  }
  return `PROVENANCE WARNING: untrusted content in context (sources: ${unique.join(", ")})`;
}

/** Builds normalized hub-config label overrides from `policy.hosts` and `policy.labels.sources`. */
export function buildPolicyLabelOverrides(
  policy:
    | {
        readonly hosts?: Readonly<Record<string, HostConfig>>;
        readonly labels?: {
          readonly sources?: Readonly<Record<string, LabelOverride>>;
        };
      }
    | undefined,
): PolicyLabelOverrides | undefined {
  if (!policy) return undefined;
  const hostCapabilities: Record<string, Partial<Record<HostCapability, LabelOverride>>> = {};
  for (const [host, cfg] of Object.entries(policy.hosts ?? {})) {
    const caps = cfg.capabilities;
    if (!caps) continue;
    const hostKey = host.trim().toLowerCase();
    if (!hostKey) continue;
    const entries = Object.entries(caps).filter(
      (entry): entry is [HostCapability, LabelOverride] => entry[1] !== undefined,
    );
    if (entries.length === 0) continue;
    hostCapabilities[hostKey] = Object.fromEntries(entries);
  }
  const sources: Record<string, LabelOverride> = {};
  for (const [sourceKey, override] of Object.entries(policy.labels?.sources ?? {})) {
    const normalized = sourceKey.trim().toLowerCase();
    if (!normalized) continue;
    sources[normalized] = override;
  }
  const hasHostCaps = Object.keys(hostCapabilities).length > 0;
  const hasSources = Object.keys(sources).length > 0;
  if (!hasHostCaps && !hasSources) return undefined;
  return {
    ...(hasHostCaps ? { hostCapabilities } : {}),
    ...(hasSources ? { sources } : {}),
  };
}

/**
 * Applies hub-configured per-host capability overrides and per-source overrides to a base label.
 * Integrity and confidentiality are overridden independently; unconfigured axes retain `base`.
 */
export function applyLabelOverrides(
  base: ContentLabel,
  target: {
    readonly host?: string;
    readonly capability?: HostCapability;
    readonly sourceTags?: readonly string[];
  },
  overrides: PolicyLabelOverrides | undefined,
): ContentLabel {
  if (!overrides) return base;
  let integrity = base.integrity;
  let confidentiality = base.confidentiality;

  const hostKey = target.host?.trim().toLowerCase();
  if (hostKey && target.capability) {
    const capOverride = overrides.hostCapabilities?.[hostKey]?.[target.capability];
    if (capOverride) {
      if (capOverride.integrity !== undefined) integrity = capOverride.integrity;
      if (capOverride.confidentiality !== undefined) {
        confidentiality = capOverride.confidentiality;
      }
    }
  }

  if (overrides.sources && target.sourceTags) {
    for (const rawTag of target.sourceTags) {
      const key = rawTag.trim().toLowerCase();
      if (!key) continue;
      const srcOverride = overrides.sources[key];
      if (!srcOverride) continue;
      if (srcOverride.integrity !== undefined) integrity = srcOverride.integrity;
      if (srcOverride.confidentiality !== undefined) {
        confidentiality = srcOverride.confidentiality;
      }
    }
  }

  if (integrity === base.integrity && confidentiality === base.confidentiality) {
    return base;
  }
  return { integrity, confidentiality };
}

/** Derives structured approval provenance from a run's accumulated context labels. */
export function buildApprovalProvenance(
  contextLabels: ContextLabelState | undefined,
  options?: { readonly turnUntrustedSources?: readonly string[] },
): ApprovalProvenance | undefined {
  if (!contextLabels) return undefined;
  const untrusted_sources = [...contextLabels.untrustedSources];
  const restricted_sources = [...contextLabels.restrictedSources];
  const turn_sources =
    contextLabels.integrity === "untrusted" && options?.turnUntrustedSources !== undefined
      ? mergeBoundedUniqueLists(options.turnUntrustedSources)
      : undefined;
  const scope: ApprovalProvenanceScope | undefined =
    turn_sources !== undefined ? (turn_sources.length > 0 ? "turn" : "session") : undefined;
  const sources = mergeBoundedUniqueLists(turn_sources, untrusted_sources, restricted_sources);
  return {
    integrity: contextLabels.integrity,
    confidentiality: contextLabels.confidentiality,
    ...(scope ? { scope } : {}),
    sources,
    ...(turn_sources && turn_sources.length > 0 ? { turn_sources } : {}),
    untrusted_sources,
    restricted_sources,
  };
}

/** Joins two approval provenance records, preserving the highest risk/taint across both. */
export function mergeApprovalProvenance(
  existing: ApprovalProvenance | undefined,
  incoming: ApprovalProvenance | undefined,
): ApprovalProvenance | undefined {
  if (!existing) return incoming;
  if (!incoming) return existing;
  const confidentiality =
    existing.confidentiality && incoming.confidentiality
      ? joinConfidentiality(existing.confidentiality, incoming.confidentiality)
      : (existing.confidentiality ?? incoming.confidentiality);
  const scope: ApprovalProvenanceScope | undefined =
    existing.scope === "turn" || incoming.scope === "turn"
      ? "turn"
      : (existing.scope ?? incoming.scope);
  const hasTurnSources =
    (existing.turn_sources?.length ?? 0) > 0 || (incoming.turn_sources?.length ?? 0) > 0;
  const turn_sources = hasTurnSources
    ? mergeBoundedUniqueLists(incoming.turn_sources, existing.turn_sources)
    : undefined;
  const sources = mergeBoundedUniqueLists(turn_sources, incoming.sources, existing.sources);
  const hasUntrusted =
    existing.untrusted_sources !== undefined || incoming.untrusted_sources !== undefined;
  const untrusted_sources = hasUntrusted
    ? mergeBoundedUniqueLists(incoming.untrusted_sources, existing.untrusted_sources)
    : undefined;
  const hasRestricted =
    existing.restricted_sources !== undefined || incoming.restricted_sources !== undefined;
  const restricted_sources = hasRestricted
    ? mergeBoundedUniqueLists(incoming.restricted_sources, existing.restricted_sources)
    : undefined;
  return {
    integrity: joinIntegrity(existing.integrity, incoming.integrity),
    ...(confidentiality ? { confidentiality } : {}),
    ...(scope ? { scope } : {}),
    sources,
    ...(turn_sources && turn_sources.length > 0 ? { turn_sources } : {}),
    ...(untrusted_sources !== undefined ? { untrusted_sources } : {}),
    ...(restricted_sources !== undefined ? { restricted_sources } : {}),
  };
}

/** Computes approval risk level; untrusted provenance always elevates risk to `"high"`. */
export function resolveApprovalRisk(input: {
  readonly warnings?: readonly string[];
  readonly summary?: string;
  readonly provenance?: ApprovalProvenance;
}): "normal" | "high" {
  if (
    (input.warnings && input.warnings.length > 0) ||
    input.summary?.startsWith("CROSS-HOST WARNING") ||
    input.provenance?.integrity === "untrusted"
  ) {
    return "high";
  }
  return "normal";
}

/**
 * Assigns information-flow labels for an inbound event strictly from the
 * hub-authenticated source identifier, host trust profile config, and
 * hub-configured label overrides.
 * Any trust/label claims inside the sender's payload are ignored.
 */
export function labelForInboundEvent(
  source: InboundEventSource,
  restrictedHosts: ReadonlySet<string>,
  labelOverrides?: PolicyLabelOverrides,
): { readonly label: ContentLabel; readonly sourceTag: string } {
  const authSource = source.authenticatedSource.trim() || "unknown";
  const normalized = authSource.toLowerCase();
  const bareHost = normalized.startsWith("watch:") ? normalized.slice("watch:".length) : normalized;
  const isRestricted = restrictedHosts.has(normalized) || restrictedHosts.has(bareHost);
  const sourceTag = `${source.kind}:${authSource}`;
  const base: ContentLabel = {
    integrity: "untrusted",
    confidentiality: isRestricted ? "restricted" : "private",
  };
  const label = applyLabelOverrides(
    base,
    {
      host: bareHost,
      capability: source.kind,
      sourceTags: normalized !== bareHost ? [normalized, sourceTag] : [sourceTag],
    },
    labelOverrides,
  );
  return { label, sourceTag };
}

/**
 * Static tool label table for kernel primitive tools (and external browser sidecar tools
 * when referenced directly). Every built-in domain and remote MCP server owns its labels
 * on `AgentExtension.labels`.
 */
export const STATIC_TOOL_LABELS: Readonly<Record<string, ToolLabel>> = {
  // Browser sidecar tools (§10.3)
  browser_navigate: { integrity: "untrusted", confidentiality: "public", sink: "egress" },
  browser_snapshot: { integrity: "untrusted", confidentiality: "public", sink: "egress" },
  browser_take_screenshot: { integrity: "untrusted", confidentiality: "public", sink: "egress" },
  browser_wait_for: { integrity: "untrusted", confidentiality: "public", sink: "egress" },

  // Kernel primitives (tool loading, questions, drafts, handoffs, deep worker, batch plans)
  query_tools: { integrity: "untrusted", confidentiality: "private" },
  ask_user: { integrity: "trusted", confidentiality: "private" },
  create_draft: { integrity: "trusted", confidentiality: "private" },
  create_handoff: { integrity: "trusted", confidentiality: "private" },
  deep_task_status: { integrity: "trusted", confidentiality: "private" },
  run_deep_task: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  propose_plan: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
};

export interface ResolveToolLabelOptions {
  readonly mcpMeta?: McpResolvedToolPolicy;
  readonly restrictedHosts?: ReadonlySet<string>;
  readonly resultText?: string;
  readonly extensionLabels?: Readonly<Record<string, ToolLabel>>;
  readonly labelOverrides?: PolicyLabelOverrides;
}

function mcpCapabilityForTool(rawToolName: string): HostCapability {
  const lower = rawToolName.toLowerCase();
  if (lower.startsWith("calendar_")) return "calendar";
  if (lower.includes("standup")) return "standup";
  if (lower.includes("followup")) return "followups";
  if (lower.includes("inbox")) return "inbox";
  return "mcp";
}

function watchCapabilityForTool(toolName: string): HostCapability {
  switch (toolName) {
    case "watch_sources":
      return "sources";
    case "watch_inbox":
      return "inbox";
    case "watch_followups":
      return "followups";
    case "watch_standup":
      return "standup";
    default:
      return "watch";
  }
}

function applyToolLabelOverrides(
  base: ToolLabel,
  target: {
    readonly host?: string;
    readonly capability?: HostCapability;
    readonly sourceTags?: readonly string[];
  },
  overrides: PolicyLabelOverrides | undefined,
): ToolLabel {
  const overridden = applyLabelOverrides(base, target, overrides);
  if (overridden === base) return base;
  return {
    integrity: overridden.integrity,
    confidentiality: overridden.confidentiality,
    ...(base.sink !== undefined ? { sink: base.sink } : {}),
  };
}

/** Computes the static information-flow label for an MCP tool from its resolved host policy. */
export function computeMcpToolLabel(mcpMeta: McpResolvedToolPolicy): ToolLabel {
  if (mcpMeta.sandbox) {
    // Ephemeral, network-less compute sidecar: introduces no external data or sinks.
    // Output artifacts inherit the exact lattice join of their input artifact handles.
    return {
      integrity: "trusted",
      confidentiality: "public",
    };
  }
  if (mcpMeta.browser) {
    // Isolated Playwright MCP browser sidecar (§10.3): every result is untrusted and
    // public, and every browser call is an egress sink under BL-67.
    return {
      integrity: "untrusted",
      confidentiality: "public",
      sink: "egress",
    };
  }
  const isRestricted = mcpMeta.trustProfile === "restricted";
  const isRemoteHost = mcpMeta.host.trim().toLowerCase() !== "local";
  const isBrowserTool = mcpMeta.rawToolName.toLowerCase().startsWith("browser_");
  const sinks: ToolSink[] = [];
  if (isRemoteHost || isBrowserTool) sinks.push("egress");
  if (mcpMeta.isMutating) sinks.push("mutation");

  const sink: ToolLabel["sink"] =
    sinks.length === 0 ? undefined : sinks.length === 1 ? sinks[0] : sinks;

  return {
    integrity: "untrusted",
    confidentiality: isRestricted ? "restricted" : isBrowserTool ? "public" : "private",
    ...(sink ? { sink } : {}),
  };
}

function findMentionedRestrictedHost(
  text: string | undefined,
  restrictedHosts: ReadonlySet<string> | undefined,
): string | null {
  if (!text || !restrictedHosts || restrictedHosts.size === 0) return null;
  const lower = text.toLowerCase();
  for (const host of restrictedHosts) {
    if (!host) continue;
    const escaped = host.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`(^|[^a-z0-9_-])${escaped}([^a-z0-9_-]|$)`, "i");
    if (re.test(lower)) return host;
  }
  return null;
}

/**
 * Resolves the effective information-flow label and provenance source tag for a tool call.
 * Unknown tools fail closed as untrusted, private, egress-capable, and mutating.
 */
export function resolveToolLabel(
  toolName: string,
  args: Record<string, unknown> = {},
  options: ResolveToolLabelOptions = {},
): { readonly label: ToolLabel; readonly sourceTag: string } {
  const { mcpMeta, restrictedHosts, resultText, extensionLabels, labelOverrides } = options;

  if (mcpMeta) {
    const baseLabel = extensionLabels?.[toolName] ?? computeMcpToolLabel(mcpMeta);
    const sourceTag = `mcp:${mcpMeta.host}:${mcpMeta.rawToolName}`;
    return {
      label: applyToolLabelOverrides(
        baseLabel,
        {
          host: mcpMeta.host,
          capability: mcpCapabilityForTool(mcpMeta.rawToolName),
          sourceTags: [toolName, sourceTag],
        },
        labelOverrides,
      ),
      sourceTag,
    };
  }

  const staticLabel = extensionLabels?.[toolName] ?? STATIC_TOOL_LABELS[toolName];
  if (!staticLabel) {
    return {
      label: UNKNOWN_TOOL_LABEL,
      sourceTag: toolName,
    };
  }

  // Dynamic restricted-host elevation and capability overrides for Watch tools.
  if (toolName.startsWith("watch_")) {
    const capability = watchCapabilityForTool(toolName);
    const argHost = typeof args.host === "string" ? args.host.trim() : "";
    if (argHost) {
      const isRestricted = Boolean(restrictedHosts?.has(argHost.toLowerCase()));
      const baseLabel: ToolLabel = isRestricted
        ? { ...staticLabel, confidentiality: "restricted" }
        : staticLabel;
      const sourceTag = `watch:${argHost}`;
      return {
        label: applyToolLabelOverrides(
          baseLabel,
          { host: argHost, capability, sourceTags: [toolName, sourceTag] },
          labelOverrides,
        ),
        sourceTag,
      };
    }
    const resultHost = findMentionedRestrictedHost(resultText, restrictedHosts);
    if (resultHost) {
      const baseLabel: ToolLabel = { ...staticLabel, confidentiality: "restricted" };
      const sourceTag = `watch:${resultHost}`;
      return {
        label: applyToolLabelOverrides(
          baseLabel,
          { host: resultHost, capability, sourceTags: [toolName, sourceTag] },
          labelOverrides,
        ),
        sourceTag,
      };
    }
  }

  // Dynamic restricted-host & remote-egress elevation for Herdr tools.
  if (toolName.startsWith("herdr_")) {
    const explicitMachine = typeof args.machine === "string" ? args.machine.trim() : "";
    const targetRaw = typeof args.target === "string" ? args.target.trim() : "";
    const targetMachineMatch = /^([a-zA-Z0-9][a-zA-Z0-9._-]{0,63})\/t[a-zA-Z0-9]{1,16}$/.exec(
      targetRaw,
    );
    const machine = explicitMachine || targetMachineMatch?.[1] || "";
    const isRemote = Boolean(machine) && machine.toLowerCase() !== "local";
    const isRestricted = Boolean(machine && restrictedHosts?.has(machine.toLowerCase()));
    const sourceTag = machine ? `herdr:${machine}` : toolName;
    if (isRestricted || isRemote || machine) {
      const sinks: ToolSink[] = [];
      if (hasEgressSink(staticLabel) || isRemote) sinks.push("egress");
      if (hasMutationSink(staticLabel)) sinks.push("mutation");
      const sink: ToolLabel["sink"] =
        sinks.length === 0 ? undefined : sinks.length === 1 ? sinks[0] : sinks;
      const baseLabel: ToolLabel = {
        ...staticLabel,
        confidentiality: isRestricted ? "restricted" : staticLabel.confidentiality,
        ...(sink ? { sink } : {}),
      };
      return {
        label: applyToolLabelOverrides(
          baseLabel,
          { host: machine || undefined, capability: "herdr", sourceTags: [toolName, sourceTag] },
          labelOverrides,
        ),
        sourceTag,
      };
    }
  }

  return {
    label: applyToolLabelOverrides(staticLabel, { sourceTags: [toolName] }, labelOverrides),
    sourceTag: toolName,
  };
}

const URL_IN_TEXT_RE = /https?:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?)\]}'"]+$/;

/** Normalizes an http(s) URL for exact destination comparison (scheme + host + port + path + query; ignores fragment). */
export function normalizeUrlForMatch(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    parsed.hash = "";
    return parsed.href;
  } catch {
    return null;
  }
}

/** Extracts normalized http(s) URLs explicitly present in trusted operator text. */
export function extractUrlsFromText(text: string): string[] {
  const out = new Set<string>();
  for (const match of text.matchAll(URL_IN_TEXT_RE)) {
    const raw = match[0].replace(TRAILING_PUNCT_RE, "");
    const normalized = normalizeUrlForMatch(raw);
    if (normalized) out.add(normalized);
  }
  return [...out];
}

/**
 * Checks whether an egress-capable tool call's destination was explicitly supplied
 * by the operator in trusted input.
 *
 * Security property: URL matching compares full normalized scheme + host + port +
 * path + query string (never hostname alone) so injected query-string exfiltration
 * on an operator-supplied host (e.g. `https://example.com/page?leak=SECRET`) is
 * NEVER treated as operator-supplied.
 */
export function isOperatorSuppliedDestination(
  toolName: string,
  args: Record<string, unknown>,
  options: {
    readonly operatorInputText?: string;
    readonly operatorSuppliedDestinations?: readonly string[];
    readonly mcpMeta?: McpResolvedToolPolicy;
  },
): boolean {
  const suppliedUrls = new Set<string>();
  const suppliedRaw = new Set<string>();

  if (options.operatorInputText) {
    for (const url of extractUrlsFromText(options.operatorInputText)) {
      suppliedUrls.add(url);
    }
  }
  if (options.operatorSuppliedDestinations) {
    for (const dest of options.operatorSuppliedDestinations) {
      const trimmed = dest.trim();
      if (!trimmed) continue;
      suppliedRaw.add(trimmed.toLowerCase());
      const norm = normalizeUrlForMatch(trimmed);
      if (norm) suppliedUrls.add(norm);
    }
  }

  // URL-based egress tools (web_fetch, browser_navigate, etc.).
  const targetUrl =
    typeof args.url === "string"
      ? args.url
      : typeof args.uri === "string"
        ? args.uri
        : typeof args.href === "string"
          ? args.href
          : null;
  if (targetUrl !== null) {
    const normalizedTarget = normalizeUrlForMatch(targetUrl);
    if (!normalizedTarget) return false;
    return suppliedUrls.has(normalizedTarget);
  }

  // web_search sends a query to an external provider: only allow if exact query was explicitly supplied.
  if (toolName === "web_search") {
    const query = typeof args.query === "string" ? args.query.trim().toLowerCase() : "";
    return Boolean(query) && suppliedRaw.has(query);
  }

  // Remote MCP tool on another host: require explicit destination match (`mcp:<host>` or `<host>`).
  if (options.mcpMeta) {
    const hostLower = options.mcpMeta.host.trim().toLowerCase();
    return suppliedRaw.has(`mcp:${hostLower}`) || suppliedRaw.has(hostLower);
  }

  // GitHub tools: require explicit `github:<owner>/<repo>` or `<owner>/<repo>` destination.
  if (toolName.startsWith("github_")) {
    const repo = typeof args.repo === "string" ? args.repo.trim().toLowerCase() : "";
    const owner = typeof args.owner === "string" ? args.owner.trim().toLowerCase() : "";
    const full = owner && repo ? `${owner}/${repo}` : repo;
    if (full && (suppliedRaw.has(`github:${full}`) || suppliedRaw.has(full))) {
      return true;
    }
    return false;
  }

  return false;
}

/**
 * Evaluates Rule-of-Two information-flow rules for a tool call against the
 * conversation's accumulated `ContextLabelState`.
 *
 * Returns `null` when no information-flow rule triggers.
 */
export function evaluateLabelRules(input: {
  readonly toolName: string;
  readonly args: Record<string, unknown>;
  readonly toolLabel: ToolLabel;
  readonly contextLabels: ContextLabelState | undefined;
  readonly runMode: PolicyRunMode;
  readonly operatorInputText?: string;
  readonly operatorSuppliedDestinations?: readonly string[];
  readonly mcpMeta?: McpResolvedToolPolicy;
}): LabelEscalationOutcome | null {
  const { toolName, args, toolLabel, contextLabels, runMode } = input;
  if (!contextLabels) return null;

  const isEgress = hasEgressSink(toolLabel);
  const isMutation = hasMutationSink(toolLabel);

  // Rule 3 (Confidentiality): Restricted context -> deny EVERY egress sink unconditionally.
  if (contextLabels.confidentiality === "restricted" && isEgress) {
    const sources =
      contextLabels.restrictedSources.length > 0
        ? [...contextLabels.restrictedSources]
        : ["restricted"];
    return {
      rule: "restricted_egress_deny",
      tier: "deny",
      reason: `Egress tool "${toolName}" is denied while restricted content is in context (sources: ${sources.join(", ")}). Start a fresh session (e.g. via /new) for personal calendar, web, or other external actions.`,
      sources,
    };
  }

  // Rule 2 (Integrity + Egress): Untrusted context + egress to operator-unsupplied destination.
  if (contextLabels.integrity === "untrusted" && isEgress) {
    const supplied = isOperatorSuppliedDestination(toolName, args, {
      operatorInputText: input.operatorInputText,
      operatorSuppliedDestinations: input.operatorSuppliedDestinations,
      mcpMeta: input.mcpMeta,
    });
    if (!supplied) {
      const sources =
        contextLabels.untrustedSources.length > 0
          ? [...contextLabels.untrustedSources]
          : ["untrusted"];
      if (runMode === "background") {
        return {
          rule: "untrusted_egress_background_deny",
          tier: "deny",
          reason: `Background egress tool "${toolName}" to an operator-unsupplied destination is denied while untrusted content is in context (sources: ${sources.join(", ")}).`,
          sources,
        };
      }
      return {
        rule: "untrusted_egress_interactive_approve",
        tier: "approve",
        warning: formatProvenanceWarning(sources),
        sources,
      };
    }
  }

  // Rule 1 (Integrity + Mutation): Untrusted context + mutation -> Tier-2 approval with provenance warning.
  if (contextLabels.integrity === "untrusted" && isMutation) {
    const sources =
      contextLabels.untrustedSources.length > 0
        ? [...contextLabels.untrustedSources]
        : ["untrusted"];
    return {
      rule: "untrusted_mutation_approve",
      tier: "approve",
      warning: formatProvenanceWarning(sources),
      sources,
    };
  }

  return null;
}

interface ConversationLabelRow {
  conversation_id: string;
  integrity: string;
  confidentiality: string;
  untrusted_sources_json: string;
  restricted_sources_json: string;
  updated_at: number;
}

function parseSourcesJson(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
      .slice(0, MAX_PROVENANCE_SOURCES);
  } catch {
    return [];
  }
}

/**
 * Durable SQLite-backed store for per-conversation information-flow labels.
 *
 * Labels accumulate from triggering inputs and tool results, persist across
 * restarts and compaction summaries, and clear on explicit context reset.
 */
export class ContextLabelStore {
  private readonly db: Database;

  constructor(db: Database) {
    this.db = db;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_labels (
        conversation_id TEXT PRIMARY KEY,
        integrity TEXT NOT NULL DEFAULT 'trusted',
        confidentiality TEXT NOT NULL DEFAULT 'public',
        untrusted_sources_json TEXT NOT NULL DEFAULT '[]',
        restricted_sources_json TEXT NOT NULL DEFAULT '[]',
        updated_at INTEGER NOT NULL
      );
    `);
  }

  get(conversationId: string): ContextLabelState {
    const key = String(conversationId).trim();
    if (!key) return EMPTY_CONTEXT_LABELS;
    const row = this.db
      .prepare("SELECT * FROM conversation_labels WHERE conversation_id = ?")
      .get(key) as ConversationLabelRow | null;
    if (!row) return EMPTY_CONTEXT_LABELS;
    return {
      integrity: isIntegrityLabel(row.integrity) ? row.integrity : "untrusted",
      confidentiality: isConfidentialityLabel(row.confidentiality)
        ? row.confidentiality
        : "restricted",
      untrustedSources: parseSourcesJson(row.untrusted_sources_json),
      restrictedSources: parseSourcesJson(row.restricted_sources_json),
    };
  }

  accumulate(
    conversationId: string,
    addition: ContentLabel,
    source?: string,
    now = Date.now(),
  ): ContextLabelState {
    const key = String(conversationId).trim();
    if (!key) return EMPTY_CONTEXT_LABELS;
    const current = this.get(key);
    const next = accumulateContextLabel(current, addition, source);
    this.write(key, next, now);
    return next;
  }

  inherit(
    fromConversationId: string,
    toConversationId: string,
    now = Date.now(),
  ): ContextLabelState {
    const fromKey = String(fromConversationId).trim();
    const toKey = String(toConversationId).trim();
    if (!fromKey || !toKey) return EMPTY_CONTEXT_LABELS;
    const merged = mergeContextLabelStates(this.get(toKey), this.get(fromKey));
    this.write(toKey, merged, now);
    return merged;
  }

  clear(conversationId: string): void {
    const key = String(conversationId).trim();
    if (!key) return;
    this.db.prepare("DELETE FROM conversation_labels WHERE conversation_id = ?").run(key);
  }

  private write(conversationId: string, state: ContextLabelState, now: number): void {
    this.db
      .prepare(
        `INSERT INTO conversation_labels (
           conversation_id, integrity, confidentiality,
           untrusted_sources_json, restricted_sources_json, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(conversation_id) DO UPDATE SET
           integrity = excluded.integrity,
           confidentiality = excluded.confidentiality,
           untrusted_sources_json = excluded.untrusted_sources_json,
           restricted_sources_json = excluded.restricted_sources_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        conversationId,
        state.integrity,
        state.confidentiality,
        JSON.stringify(state.untrustedSources),
        JSON.stringify(state.restrictedSources),
        now,
      );
  }
}
