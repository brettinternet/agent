import type { Database } from "bun:sqlite";
import type { McpResolvedToolPolicy } from "../mcp/bridge.ts";

export type IntegrityLabel = "trusted" | "untrusted";
export type ConfidentialityLabel = "public" | "private" | "restricted";
export type ToolSink = "egress" | "mutation";
export type PolicyLabelMode = "shadow" | "enforce";
export type PolicyRunMode = "interactive" | "background";

export interface ContentLabel {
  readonly integrity: IntegrityLabel;
  readonly confidentiality: ConfidentialityLabel;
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

function appendBoundedUnique(list: readonly string[], item: string | undefined): string[] {
  const out = [...list];
  const trimmed = item?.trim();
  if (!trimmed || out.includes(trimmed)) return out;
  if (out.length < MAX_PROVENANCE_SOURCES) {
    out.push(trimmed);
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
      ? appendBoundedUnique(current.untrustedSources, source)
      : [...current.untrustedSources];
  const restrictedSources =
    addition.confidentiality === "restricted"
      ? appendBoundedUnique(current.restrictedSources, source)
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
  let untrustedSources = [...base.untrustedSources];
  for (const s of incoming.untrustedSources) {
    untrustedSources = appendBoundedUnique(untrustedSources, s);
  }
  let restrictedSources = [...base.restrictedSources];
  for (const s of incoming.restrictedSources) {
    restrictedSources = appendBoundedUnique(restrictedSources, s);
  }
  return {
    integrity: joinIntegrity(base.integrity, incoming.integrity),
    confidentiality: joinConfidentiality(base.confidentiality, incoming.confidentiality),
    untrustedSources,
    restrictedSources,
  };
}

export function formatProvenanceWarning(sources: readonly string[]): string {
  const unique = [...new Set(sources.map((s) => s.trim()).filter(Boolean))];
  if (unique.length === 0) {
    return "PROVENANCE WARNING: untrusted content in context";
  }
  return `PROVENANCE WARNING: untrusted content in context (sources: ${unique.join(", ")})`;
}

/**
 * Assigns information-flow labels for an inbound event strictly from the
 * hub-authenticated source identifier and host trust profile config.
 * Any trust/label claims inside the sender's payload are ignored.
 */
export function labelForInboundEvent(
  source: InboundEventSource,
  restrictedHosts: ReadonlySet<string>,
): { readonly label: ContentLabel; readonly sourceTag: string } {
  const authSource = source.authenticatedSource.trim() || "unknown";
  const isRestricted = restrictedHosts.has(authSource.toLowerCase());
  return {
    label: {
      integrity: "untrusted",
      confidentiality: isRestricted ? "restricted" : "private",
    },
    sourceTag: `${source.kind}:${authSource}`,
  };
}

/**
 * Static tool label table (lives beside PolicyGate's tool classification until BL-64
 * moves labels onto individual AgentExtension definitions).
 */
export const STATIC_TOOL_LABELS: Readonly<Record<string, ToolLabel>> = {
  // Memory & History
  memory_search: { integrity: "trusted", confidentiality: "private" },
  memory_read_core: { integrity: "trusted", confidentiality: "private" },
  memory_save: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  memory_forget: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  memory_update_core: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  history_recall: { integrity: "trusted", confidentiality: "private" },
  history_read: { integrity: "trusted", confidentiality: "private" },

  // Web (untrusted public egress)
  web_fetch: { integrity: "untrusted", confidentiality: "public", sink: "egress" },
  web_search: { integrity: "untrusted", confidentiality: "public", sink: "egress" },

  // Browser sidecar tools (§10.3)
  browser_navigate: { integrity: "untrusted", confidentiality: "public", sink: "egress" },
  browser_snapshot: { integrity: "untrusted", confidentiality: "public", sink: "egress" },
  browser_take_screenshot: { integrity: "untrusted", confidentiality: "public", sink: "egress" },

  // Comms (Apple Mail, iMessage, Contacts)
  mail_list: { integrity: "untrusted", confidentiality: "private" },
  mail_read: { integrity: "untrusted", confidentiality: "private" },
  imessage_recent: { integrity: "untrusted", confidentiality: "private" },
  imessage_send: {
    integrity: "trusted",
    confidentiality: "private",
    sink: ["egress", "mutation"],
  },
  contacts_search: { integrity: "trusted", confidentiality: "private" },

  // Apple Calendar
  calendar_list: { integrity: "trusted", confidentiality: "private" },
  calendar_events: { integrity: "trusted", confidentiality: "private" },
  calendar_search: { integrity: "trusted", confidentiality: "private" },
  calendar_free_slots: { integrity: "trusted", confidentiality: "private" },
  calendar_agenda: { integrity: "trusted", confidentiality: "private" },
  calendar_create: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  calendar_update: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  calendar_delete: { integrity: "trusted", confidentiality: "private", sink: "mutation" },

  // Reminders & Follow-ups
  reminders_list: { integrity: "trusted", confidentiality: "private" },
  reminder_list: { integrity: "trusted", confidentiality: "private" },
  reminders_add: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  reminders_complete: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  reminder_schedule: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  reminder_cancel: { integrity: "trusted", confidentiality: "private", sink: "mutation" },

  // Notes
  notes_search: { integrity: "trusted", confidentiality: "private" },
  notes_read_vault: { integrity: "trusted", confidentiality: "private" },
  notes_append: { integrity: "trusted", confidentiality: "private", sink: "mutation" },

  // Schedules
  schedule_list: { integrity: "trusted", confidentiality: "private" },
  schedule_create: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  schedule_update: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  schedule_pause: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  schedule_resume: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  schedule_delete: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  schedule_run_now: { integrity: "trusted", confidentiality: "private", sink: "mutation" },

  // Watch (external host snapshots; dynamically upgraded to restricted for restricted hosts)
  watch_sources: { integrity: "untrusted", confidentiality: "private" },
  watch_inbox: { integrity: "untrusted", confidentiality: "private" },
  watch_followups: { integrity: "untrusted", confidentiality: "private" },
  watch_standup: { integrity: "untrusted", confidentiality: "private" },

  // Herdr & Repos
  herdr_snapshot: { integrity: "untrusted", confidentiality: "private" },
  herdr_read: { integrity: "untrusted", confidentiality: "private" },
  herdr_open: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  herdr_agent_start: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  herdr_agent_prompt: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  herdr_pane_close: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  herdr_watch: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  git_inspect: { integrity: "untrusted", confidentiality: "private" },

  // System, Skills, Meta, Planning, Deep Worker
  host_time: { integrity: "trusted", confidentiality: "public" },
  system_info: { integrity: "trusted", confidentiality: "private" },
  agent_logs: { integrity: "trusted", confidentiality: "private" },
  skill_read: { integrity: "trusted", confidentiality: "private" },
  enable_tools: { integrity: "trusted", confidentiality: "public" },
  ask_user: { integrity: "trusted", confidentiality: "private" },
  send_visual: { integrity: "trusted", confidentiality: "private" },
  create_handoff: { integrity: "trusted", confidentiality: "private" },
  deep_task_status: { integrity: "trusted", confidentiality: "private" },
  run_deep_task: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  system_action: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  tell_notify: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  tell_cancel_alert: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  propose_plan: { integrity: "trusted", confidentiality: "private", sink: "mutation" },

  // GitHub integration (remote external service)
  github_repos_list: { integrity: "untrusted", confidentiality: "private", sink: "egress" },
  github_issues_list: { integrity: "untrusted", confidentiality: "private", sink: "egress" },
  github_prs_list: { integrity: "untrusted", confidentiality: "private", sink: "egress" },
  github_checks_list: { integrity: "untrusted", confidentiality: "private", sink: "egress" },
  github_notifications_list: { integrity: "untrusted", confidentiality: "private", sink: "egress" },
  github_comment_create: {
    integrity: "trusted",
    confidentiality: "private",
    sink: ["egress", "mutation"],
  },
  github_issue_create: {
    integrity: "trusted",
    confidentiality: "private",
    sink: ["egress", "mutation"],
  },
  github_issue_edit: {
    integrity: "trusted",
    confidentiality: "private",
    sink: ["egress", "mutation"],
  },
  github_pr_create: {
    integrity: "trusted",
    confidentiality: "private",
    sink: ["egress", "mutation"],
  },
  github_pr_edit: {
    integrity: "trusted",
    confidentiality: "private",
    sink: ["egress", "mutation"],
  },
  github_labels_add: {
    integrity: "trusted",
    confidentiality: "private",
    sink: ["egress", "mutation"],
  },
  github_reaction_add: {
    integrity: "trusted",
    confidentiality: "private",
    sink: ["egress", "mutation"],
  },

  // Reading (Miniflux & Linkding)
  miniflux_entries: { integrity: "untrusted", confidentiality: "public" },
  miniflux_feeds: { integrity: "untrusted", confidentiality: "public" },
  linkding_bookmarks: { integrity: "untrusted", confidentiality: "private" },
  linkding_tags: { integrity: "untrusted", confidentiality: "private" },
  linkding_bookmark_get: { integrity: "untrusted", confidentiality: "private" },
  linkding_bookmark_create: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  linkding_bookmark_update: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  linkding_bookmark_archive: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  linkding_bookmarks_batch_update: {
    integrity: "trusted",
    confidentiality: "private",
    sink: "mutation",
  },

  // Home Assistant, Homelab, Mealie, SparkyFitness, Media (local/self-hosted)
  ha_query: { integrity: "trusted", confidentiality: "private" },
  ha_call_service: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  homelab_health: { integrity: "trusted", confidentiality: "private" },
  homelab_healthcheck_detail: { integrity: "trusted", confidentiality: "private" },
  homelab_docker_logs: { integrity: "untrusted", confidentiality: "private" },
  homelab_host_logs: { integrity: "untrusted", confidentiality: "private" },
  mealie_recipes_search: { integrity: "trusted", confidentiality: "private" },
  mealie_recipe_get: { integrity: "trusted", confidentiality: "private" },
  mealie_mealplans_list: { integrity: "trusted", confidentiality: "private" },
  mealie_shopping_lists: { integrity: "trusted", confidentiality: "private" },
  mealie_mealplan_add: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  mealie_shopping_item_add: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  sparkyfitness_nutrition_summary: { integrity: "trusted", confidentiality: "private" },
  sparkyfitness_workout_summary: { integrity: "trusted", confidentiality: "private" },
  sparkyfitness_goals_summary: { integrity: "trusted", confidentiality: "private" },
  sparkyfitness_log_entry: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  sparkyfitness_log_workout: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  plex_library_search: { integrity: "trusted", confidentiality: "private" },
  plex_recently_added: { integrity: "trusted", confidentiality: "private" },
  tautulli_activity: { integrity: "trusted", confidentiality: "private" },
  seerr_requests_list: { integrity: "trusted", confidentiality: "private" },
  seerr_search: { integrity: "untrusted", confidentiality: "public" },
  seerr_request_create: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
  seerr_request_modify: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
};

export interface ResolveToolLabelOptions {
  readonly mcpMeta?: McpResolvedToolPolicy;
  readonly restrictedHosts?: ReadonlySet<string>;
  readonly resultText?: string;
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
  const { mcpMeta, restrictedHosts, resultText } = options;

  if (mcpMeta) {
    const isRestricted = mcpMeta.trustProfile === "restricted";
    const isRemoteHost = mcpMeta.host.trim().toLowerCase() !== "local";
    const isBrowserTool = mcpMeta.rawToolName.toLowerCase().startsWith("browser_");
    const sinks: ToolSink[] = [];
    if (isRemoteHost || isBrowserTool) sinks.push("egress");
    if (mcpMeta.isMutating) sinks.push("mutation");

    const sink: ToolLabel["sink"] =
      sinks.length === 0 ? undefined : sinks.length === 1 ? sinks[0] : sinks;

    return {
      label: {
        integrity: "untrusted",
        confidentiality: isRestricted ? "restricted" : isBrowserTool ? "public" : "private",
        ...(sink ? { sink } : {}),
      },
      sourceTag: `mcp:${mcpMeta.host}:${mcpMeta.rawToolName}`,
    };
  }

  const staticLabel = STATIC_TOOL_LABELS[toolName];
  if (!staticLabel) {
    return {
      label: UNKNOWN_TOOL_LABEL,
      sourceTag: toolName,
    };
  }

  // Dynamic restricted-host elevation for Watch tools.
  if (toolName.startsWith("watch_") && restrictedHosts && restrictedHosts.size > 0) {
    const argHost = typeof args.host === "string" ? args.host.trim() : "";
    if (argHost && restrictedHosts.has(argHost.toLowerCase())) {
      return {
        label: { ...staticLabel, confidentiality: "restricted" },
        sourceTag: `watch:${argHost}`,
      };
    }
    const resultHost = findMentionedRestrictedHost(resultText, restrictedHosts);
    if (resultHost) {
      return {
        label: { ...staticLabel, confidentiality: "restricted" },
        sourceTag: `watch:${resultHost}`,
      };
    }
  }

  // Dynamic restricted-host & remote-egress elevation for Herdr tools.
  if (toolName.startsWith("herdr_")) {
    const machine = typeof args.machine === "string" ? args.machine.trim() : "";
    const isRemote = Boolean(machine) && machine.toLowerCase() !== "local";
    const isRestricted = Boolean(machine && restrictedHosts?.has(machine.toLowerCase()));
    if (isRestricted || isRemote) {
      const sinks: ToolSink[] = [];
      if (hasEgressSink(staticLabel) || isRemote) sinks.push("egress");
      if (hasMutationSink(staticLabel)) sinks.push("mutation");
      const sink: ToolLabel["sink"] =
        sinks.length === 0 ? undefined : sinks.length === 1 ? sinks[0] : sinks;
      return {
        label: {
          ...staticLabel,
          confidentiality: isRestricted ? "restricted" : staticLabel.confidentiality,
          ...(sink ? { sink } : {}),
        },
        sourceTag: machine ? `herdr:${machine}` : toolName,
      };
    }
  }

  return { label: staticLabel, sourceTag: toolName };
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
      reason: `Egress tool "${toolName}" is denied while restricted content is in context (sources: ${sources.join(", ")}).`,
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
