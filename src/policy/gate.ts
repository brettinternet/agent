import type { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord";
import type { ToolCall } from "@earendil-works/pi-ai";
import { hook, ToolTask } from "@earendil-works/pi-durable";
import type {
  AgentConfig,
  McpServerConfig,
  McpServerConfigInput,
  TrustProfile,
} from "../config.ts";
import { collectMcpToolPolicies, type McpResolvedToolPolicy } from "../mcp/bridge.ts";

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

export interface ApprovalRecord {
  id: string;
  toolName: string;
  argsJson: string;
  argsHash: string;
  summary: string;
  status: "pending" | "approved" | "denied" | "consumed" | "expired";
  createdAt: number;
  expiresAt: number;
  resolvedAt: number | null;
}

export type ApprovalRequestHandler = (approval: ApprovalRecord) => Promise<void> | void;

const DEFAULT_APPROVAL_TTL_MS = 15 * 60_000;

/** Canonical deterministic JSON representation for tamper-resistant approval binding. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function hashToolInvocation(toolName: string, args: unknown): string {
  return createHash("sha256")
    .update(toolName)
    .update("\0")
    .update(canonicalJson(args ?? {}))
    .digest("hex");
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
    default:
      return `Run ${toolName}(${JSON.stringify(args).slice(0, 160)})`;
  }
}

interface ApprovalRow {
  id: string;
  tool_name: string;
  args_json: string;
  args_hash: string;
  summary: string;
  status: ApprovalRecord["status"];
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
}

function rowToApproval(row: ApprovalRow): ApprovalRecord {
  return {
    id: row.id,
    toolName: row.tool_name,
    argsJson: row.args_json,
    argsHash: row.args_hash,
    summary: row.summary,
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
  private readonly allowReminderLists: ReadonlySet<string>;
  private readonly allowNoteFolders: ReadonlySet<string>;
  private readonly allowCalendars: ReadonlySet<string>;
  private readonly ttlMs: number;
  private onRequest?: ApprovalRequestHandler;

  constructor(
    db: Database,
    policy: AgentConfig["policy"],
    options: {
      ttlMs?: number;
      onApprovalRequested?: ApprovalRequestHandler;
      mcpServers?: Record<string, McpServerConfig | McpServerConfigInput>;
      hostTrustProfiles?: ReadonlyMap<string, TrustProfile>;
      herdrRestrictedReadRoots?: Readonly<Record<string, readonly string[]>>;
    } = {},
  ) {
    this.db = db;
    this.denySet = new Set(policy.deny);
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
    this.approveSet = new Set([...policy.approve, ...mcpApprovals]);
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

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY,
        tool_name TEXT NOT NULL,
        args_json TEXT NOT NULL,
        args_hash TEXT NOT NULL,
        summary TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS approvals_lookup_idx
        ON approvals (tool_name, args_hash, status);
    `);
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
    if (mcpMeta?.isMutating) {
      const sourceHosts: string[] = [];
      if (evalContext?.sourceHost?.trim()) sourceHosts.push(evalContext.sourceHost.trim());
      if (evalContext?.sourceHosts) {
        for (const host of evalContext.sourceHosts) {
          if (host.trim()) sourceHosts.push(host.trim());
        }
      }
      const targetLower = mcpMeta.host.trim().toLowerCase();
      const mismatchSource = sourceHosts.find((src) => src.toLowerCase() !== targetLower);
      if (mismatchSource) {
        const banner = `CROSS-HOST WARNING (source: ${mismatchSource} -> target: ${mcpMeta.host})`;
        return {
          tier: "approve",
          summary: `${banner}\n${summarizeCall(toolName, rawArgs, mcpMeta)}`,
        };
      }
    }

    if (!this.approveSet.has(toolName)) {
      return { tier: "allow" };
    }
    // Conditional Tier-1 auto-allow for explicitly allowlisted personal workspaces.
    if (toolName === "reminders_add" || toolName === "reminders_complete") {
      const list = typeof rawArgs.list === "string" ? rawArgs.list.trim().toLowerCase() : "";
      if (list && this.allowReminderLists.has(list)) {
        return { tier: "allow" };
      }
    }
    if (toolName === "notes_append") {
      const folder = typeof rawArgs.folder === "string" ? rawArgs.folder.trim().toLowerCase() : "";
      if (folder && this.allowNoteFolders.has(folder)) {
        return { tier: "allow" };
      }
    }
    if (toolName === "calendar_create" && this.allowCalendars.size > 0) {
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
    if (toolName === "calendar_update" && this.allowCalendars.size > 0) {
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
  ): ApprovalRecord {
    this.expireStale(now);
    const argsHash = hashToolInvocation(toolName, args);
    const existing = this.db
      .prepare(
        `SELECT * FROM approvals
         WHERE tool_name = ? AND args_hash = ? AND status = 'pending' AND expires_at > ?
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(toolName, argsHash, now) as ApprovalRow | null;
    if (existing) {
      if (
        summary.startsWith("CROSS-HOST WARNING") &&
        !existing.summary.startsWith("CROSS-HOST WARNING")
      ) {
        this.db.prepare("UPDATE approvals SET summary = ? WHERE id = ?").run(summary, existing.id);
        return { ...rowToApproval(existing), summary };
      }
      return rowToApproval(existing);
    }

    const record: ApprovalRecord = {
      id: `appr_${randomUUID().slice(0, 10)}`,
      toolName,
      argsJson: canonicalJson(args),
      argsHash,
      summary,
      status: "pending",
      createdAt: now,
      expiresAt: now + this.ttlMs,
      resolvedAt: null,
    };
    this.db
      .prepare(
        `INSERT INTO approvals (id, tool_name, args_json, args_hash, summary, status, created_at, expires_at, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        record.id,
        record.toolName,
        record.argsJson,
        record.argsHash,
        record.summary,
        record.status,
        record.createdAt,
        record.expiresAt,
      );
    return record;
  }

  resolve(id: string, decision: "approved" | "denied", now = Date.now()): ApprovalRecord | null {
    this.expireStale(now);
    const res = this.db
      .prepare(
        `UPDATE approvals SET status = ?, resolved_at = ?
         WHERE id = ? AND status = 'pending' AND expires_at > ?`,
      )
      .run(decision, now, id, now);
    if (res.changes !== 1) return null;
    return this.get(id);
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

    const pending = this.requestApproval(call.name, args, decision.summary);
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
