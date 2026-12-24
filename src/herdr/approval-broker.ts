import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { SessionEventBus } from "../events/bus.ts";
import { DEFAULT_SESSION_ID } from "../events/types.ts";
import type { DeskPresenceTracker } from "../inbox/presence.ts";
import {
  computeHerdrGroupKey,
  expandHerdrGroupKeyAliases,
  redactInboxText,
} from "../inbox/store.ts";
import {
  type ApprovalProvenance,
  type ApprovalRecord,
  type ApprovalResolveError,
  type PolicyGate,
  resolveApprovalRisk,
} from "../policy/gate.ts";
import type { QuestionStore } from "../questions/store.ts";
import type { ApprovalGrant, GrantOffer } from "./approval-grants.ts";
import {
  type AutopilotApprovals,
  decidedBy,
  deriveGrantOffer,
  redactToolInput,
} from "./approval-rules.ts";

export const CLAUDE_PERMISSION_TOOL_NAME = "claude_permission_request";
export const CODEX_PERMISSION_TOOL_NAME = "codex_permission_request";

/** Harness that raised a brokered `PermissionRequest` hook. */
export type PermissionRequestSource = "claude" | "codex";

const SOURCE_PROFILES: Record<
  PermissionRequestSource,
  { readonly toolName: string; readonly label: string; readonly requestIdPrefix: string }
> = {
  claude: { toolName: CLAUDE_PERMISSION_TOOL_NAME, label: "Claude", requestIdPrefix: "cpr" },
  codex: { toolName: CODEX_PERMISSION_TOOL_NAME, label: "Codex", requestIdPrefix: "xpr" },
};
export const DEFAULT_BROKER_EXPIRES_IN_SECONDS = 300;
export const MIN_BROKER_EXPIRES_IN_SECONDS = 15;
export const MAX_BROKER_EXPIRES_IN_SECONDS = 900;

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]+$/;

const MAX_SUMMARY_CHARS = 240;
const MAX_TITLE_CHARS = 120;
const MAX_TIMEOUT_MS = 2_147_483_647;

export const ClaudePermissionRequestSchema = z.object({
  request_id: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(REQUEST_ID_RE, "request_id contains unsupported characters")
    .optional(),
  source: z.enum(["claude", "codex"]).default("claude"),
  session_id: z.string().trim().min(1).max(128).optional(),
  tool_name: z.string().trim().min(1).max(128),
  tool_input: z.record(z.string(), z.unknown()).default({}),
  cwd: z.string().trim().max(512).optional(),
  machine: z.string().trim().min(1).max(64).optional(),
  agent: z.string().trim().min(1).max(64).optional(),
  pane_id: z.string().trim().min(1).max(80).optional(),
  /** The requesting agent's Herdr `run` label; scopes a `/grant` to the run. */
  run: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9._-]{1,64}$/, "run contains unsupported characters")
    .optional(),
  expires_in_seconds: z
    .number()
    .int()
    .min(MIN_BROKER_EXPIRES_IN_SECONDS)
    .max(MAX_BROKER_EXPIRES_IN_SECONDS)
    .default(DEFAULT_BROKER_EXPIRES_IN_SECONDS),
});

export type ClaudePermissionRequestInput = z.input<typeof ClaudePermissionRequestSchema>;
export type ClaudePermissionRequest = z.infer<typeof ClaudePermissionRequestSchema>;

export type ClaudeHookDecision =
  | { readonly behavior: "allow" }
  | { readonly behavior: "deny"; readonly message: string };

export type BrokerRowStatus = "pending" | "approved" | "denied" | "expired" | "cancelled";

export type BrokerSubmitResult =
  | {
      readonly status: "passthrough";
      readonly requestId: string;
      readonly decision: null;
      readonly reason: "operator_active";
    }
  | {
      readonly status: "pending";
      readonly requestId: string;
      readonly approvalId: string;
      readonly actionHash: string;
      readonly expiresAt: number;
    }
  | {
      /** Resolved by an autopilot rule or operator grant without a `PolicyGate` approval. */
      readonly status: "resolved";
      readonly requestId: string;
      readonly ruleId: string | null;
      readonly grantId: string | null;
      readonly outcome: BrokerTerminalOutcome;
    };

/** Result of `/grant <approval-id>`: the approval outcome and the stored grant, if any. */
export type BrokerGrantResult =
  | { readonly ok: false; readonly message: string }
  | {
      readonly ok: true;
      readonly outcome: BrokerTerminalOutcome;
      readonly grant: ApprovalGrant | null;
      /** Why no grant was stored when `grant` is null. */
      readonly reason: string | null;
    };

export type BrokerTerminalOutcome =
  | {
      readonly status: "approved";
      readonly requestId: string;
      readonly approvalId: string;
      readonly decision: { readonly behavior: "allow" };
    }
  | {
      readonly status: "denied" | "expired" | "cancelled";
      readonly requestId: string;
      readonly approvalId: string;
      readonly decision: { readonly behavior: "deny"; readonly message: string };
    };

export type BrokerWaitOutcome =
  | BrokerTerminalOutcome
  | {
      readonly status: "timeout" | "aborted";
      readonly requestId: string;
      readonly approvalId?: string;
      readonly decision: { readonly behavior: "deny"; readonly message: string };
    };

export type BrokerOutcome =
  | {
      readonly status: "passthrough";
      readonly requestId: string;
      readonly decision: null;
      readonly reason: "operator_active";
    }
  | BrokerWaitOutcome;

/**
 * `PermissionRequest` hook stdout. Claude Code and Codex CLI share this wire shape;
 * it never sets Codex's reserved `interrupt`, `updatedInput`, or `updatedPermissions`.
 */
export type PermissionHookOutput =
  | Record<string, never>
  | {
      readonly hookSpecificOutput: {
        readonly hookEventName: "PermissionRequest";
        readonly decision:
          | { readonly behavior: "allow" }
          | { readonly behavior: "deny"; readonly message?: string };
      };
    };

export interface BrokerRecord {
  readonly requestId: string;
  readonly approvalId: string;
  readonly actionHash: string;
  readonly sessionId: string;
  readonly client: string;
  readonly source: PermissionRequestSource;
  readonly machine: string | null;
  readonly agent: string | null;
  readonly paneId: string | null;
  readonly herdrGroupKey: string | null;
  readonly toolName: string;
  readonly status: BrokerRowStatus;
  readonly decision: ClaudeHookDecision | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly resolvedAt: number | null;
}

export interface ClaudeApprovalBrokerOptions {
  readonly db: Database;
  readonly policy: PolicyGate;
  readonly questions?: QuestionStore;
  readonly presence: Pick<DeskPresenceTracker, "getState">;
  readonly events?: Pick<SessionEventBus, "emitDurable">;
  readonly restrictedHosts?: ReadonlySet<string>;
  readonly resolveTrustProfile?: (host: string) => "standard" | "restricted";
  readonly writeDoc?: (key: string, value: unknown, machine?: string) => Promise<void>;
  readonly now?: () => number;
  readonly defaultSessionId?: string;
  /**
   * Emits durable `approval.requested` directly via `events` when `true`.
   * Defaults to `false` because `service.ts` registers a `PolicyGate` approval
   * listener that already emits `approval.requested` during `notifyApprovalRequested()`.
   */
  readonly emitApprovalRequested?: boolean;
  readonly onApprovalCreated?: (approval: ApprovalRecord) => Promise<void> | void;
  /** Host-enforced autopilot rules and operator grants evaluated for every relayed request. */
  readonly autopilot?: Pick<AutopilotApprovals, "evaluate" | "createGrant">;
}

interface RawBrokerRow {
  request_id: string;
  approval_id: string;
  action_hash: string;
  session_id: string;
  client: string;
  source: PermissionRequestSource;
  machine: string | null;
  agent: string | null;
  pane_id: string | null;
  herdr_group_key: string | null;
  tool_name: string;
  status: BrokerRowStatus;
  decision_json: string | null;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
  grant_offer: string | null;
}

const GRANT_HINT = " · /grant allows similar for 1h";

function parseGrantOffer(raw: string | null): GrantOffer {
  if (!raw) return { kind: "none", reason: "the request predates grants" };
  try {
    return JSON.parse(raw) as GrantOffer;
  } catch {
    return { kind: "none", reason: "the stored grant offer is unreadable" };
  }
}

function trimBounded(raw: string, maxChars: number): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(1, maxChars - 1))}…`;
}

function extractPrimaryPreview(toolInput: Record<string, unknown>): string | null {
  for (const key of ["command", "file_path", "path", "url", "pattern", "query"]) {
    const val = toolInput[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return `${key}=${trimBounded(val, 140)}`;
    }
  }
  const keys = Object.keys(toolInput);
  if (keys.length === 0) return null;
  try {
    return trimBounded(JSON.stringify(toolInput), 140);
  } catch {
    return null;
  }
}

function parseStoredDecision(raw: string | null): ClaudeHookDecision | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<ClaudeHookDecision>;
    if (parsed.behavior === "allow") {
      return { behavior: "allow" };
    }
    if (parsed.behavior === "deny") {
      return {
        behavior: "deny",
        message:
          typeof parsed.message === "string" && parsed.message.length > 0
            ? parsed.message
            : "Denied (fail-closed)",
      };
    }
  } catch {
    // Fall through to fail-closed null.
  }
  return null;
}

function mapRow(row: RawBrokerRow): BrokerRecord {
  return {
    requestId: row.request_id,
    approvalId: row.approval_id,
    actionHash: row.action_hash,
    sessionId: row.session_id,
    client: row.client,
    source: row.source,
    machine: row.machine,
    agent: row.agent,
    paneId: row.pane_id,
    herdrGroupKey: row.herdr_group_key,
    toolName: row.tool_name,
    status: row.status,
    decision: parseStoredDecision(row.decision_json),
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at,
  };
}

function rowToTerminalOutcome(row: RawBrokerRow): BrokerTerminalOutcome | null {
  if (row.status === "pending") return null;
  const parsed = parseStoredDecision(row.decision_json);
  if (row.status === "approved" && parsed?.behavior === "allow") {
    return {
      status: "approved",
      requestId: row.request_id,
      approvalId: row.approval_id,
      decision: { behavior: "allow" },
    };
  }
  const fallbackMessage =
    row.status === "expired"
      ? "Approval request expired (fail-closed)"
      : row.status === "cancelled"
        ? "Approval request withdrawn (fail-closed)"
        : "Denied by operator via Unharness";
  return {
    status: row.status === "approved" ? "denied" : row.status,
    requestId: row.request_id,
    approvalId: row.approval_id,
    decision: {
      behavior: "deny",
      message: parsed?.behavior === "deny" ? parsed.message : fallbackMessage,
    },
  };
}

/**
 * Formats a broker outcome into the `PermissionRequest` hook JSON stdout shape shared by
 * Claude Code and Codex CLI. Returns `{}` for `passthrough`, which both harnesses treat as
 * "no decision" and fall through to their own local approval prompt.
 */
export function formatPermissionHookOutput(outcome: BrokerOutcome): PermissionHookOutput {
  if (outcome.status === "passthrough") {
    return {};
  }
  if (outcome.decision.behavior === "allow") {
    return {
      hookSpecificOutput: {
        hookEventName: "PermissionRequest",
        decision: { behavior: "allow" },
      },
    };
  }
  return {
    hookSpecificOutput: {
      hookEventName: "PermissionRequest",
      decision: {
        behavior: "deny",
        ...(outcome.decision.message ? { message: outcome.decision.message } : {}),
      },
    },
  };
}

/**
 * Presence-gated, fail-closed approval broker for Claude Code and Codex CLI
 * `PermissionRequest` hooks.
 *
 * - When the operator is `active` at the desk, returns `passthrough` immediately
 *   without creating any `PolicyGate` approval.
 * - When `away`, creates a content-bound `PolicyGate` approval (`claude_permission_request`
 *   or `codex_permission_request`, by request `source`),
 *   persists broker state in SQLite, and resolves waiters (and optional federated Herdr docs)
 *   when the operator approves/denies via Unharness or when the request expires/cancels.
 */
export class ClaudeApprovalBroker {
  private readonly db: Database;
  private readonly policy: PolicyGate;
  private readonly questions?: QuestionStore;
  private readonly presence: Pick<DeskPresenceTracker, "getState">;
  private readonly events?: Pick<SessionEventBus, "emitDurable">;
  private readonly restrictedHosts: ReadonlySet<string>;
  private readonly resolveTrustProfile?: (host: string) => "standard" | "restricted";
  private readonly writeDoc?: (key: string, value: unknown, machine?: string) => Promise<void>;
  private readonly now: () => number;
  private readonly defaultSessionId: string;
  private readonly emitApprovalRequested: boolean;
  private readonly onApprovalCreated?: (approval: ApprovalRecord) => Promise<void> | void;
  private readonly autopilot?: Pick<AutopilotApprovals, "evaluate" | "createGrant">;
  private readonly waiters = new Map<string, Set<(outcome: BrokerWaitOutcome) => void>>();

  constructor(options: ClaudeApprovalBrokerOptions) {
    this.db = options.db;
    this.policy = options.policy;
    this.questions = options.questions;
    this.presence = options.presence;
    this.events = options.events;
    this.restrictedHosts = new Set(
      [...(options.restrictedHosts ?? [])].map((h) => h.trim().toLowerCase()).filter(Boolean),
    );
    this.resolveTrustProfile = options.resolveTrustProfile;
    this.writeDoc = options.writeDoc;
    this.now = options.now ?? (() => Date.now());
    this.defaultSessionId = options.defaultSessionId?.trim() || DEFAULT_SESSION_ID;
    this.emitApprovalRequested = options.emitApprovalRequested ?? false;
    this.onApprovalCreated = options.onApprovalCreated;
    this.autopilot = options.autopilot;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS claude_approval_broker (
        request_id TEXT PRIMARY KEY,
        approval_id TEXT NOT NULL UNIQUE,
        action_hash TEXT NOT NULL,
        session_id TEXT NOT NULL,
        client TEXT NOT NULL,
        machine TEXT,
        agent TEXT,
        pane_id TEXT,
        herdr_group_key TEXT,
        tool_name TEXT NOT NULL,
        status TEXT NOT NULL,
        decision_json TEXT,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        resolved_at INTEGER,
        source TEXT NOT NULL DEFAULT 'claude'
      );

      CREATE INDEX IF NOT EXISTS idx_claude_approval_broker_status_expires
        ON claude_approval_broker (status, expires_at);

      CREATE INDEX IF NOT EXISTS idx_claude_approval_broker_group_status
        ON claude_approval_broker (herdr_group_key, status);
    `);
    const columns = this.db.prepare("PRAGMA table_info(claude_approval_broker)").all() as Array<{
      name: string;
    }>;
    if (!columns.some((column) => column.name === "source")) {
      this.db.exec(
        "ALTER TABLE claude_approval_broker ADD COLUMN source TEXT NOT NULL DEFAULT 'claude'",
      );
    }
    if (!columns.some((column) => column.name === "grant_offer")) {
      this.db.exec("ALTER TABLE claude_approval_broker ADD COLUMN grant_offer TEXT");
    }
  }

  private isRestrictedHost(machine: string | undefined, client: string): boolean {
    const candidates = [machine, client]
      .map((val) => val?.trim().toLowerCase())
      .filter((val): val is string => Boolean(val));
    for (const candidate of candidates) {
      if (this.restrictedHosts.has(candidate)) return true;
      if (this.resolveTrustProfile?.(candidate) === "restricted") return true;
    }
    return false;
  }

  private notifyWaiters(requestId: string, outcome: BrokerWaitOutcome): void {
    const set = this.waiters.get(requestId);
    if (!set || set.size === 0) return;
    this.waiters.delete(requestId);
    for (const resolve of set) {
      try {
        resolve(outcome);
      } catch {
        // Isolate waiter callback errors.
      }
    }
  }

  private publishDecisionDoc(
    outcome: BrokerTerminalOutcome,
    machine: string | null,
    resolvedAt: number,
  ): void {
    if (!this.writeDoc) return;
    const key = `agent.broker.approval.${outcome.requestId}`;
    const payload = {
      request_id: outcome.requestId,
      approval_id: outcome.approvalId,
      status: outcome.status,
      decision: outcome.decision,
      hook_output: formatPermissionHookOutput(outcome),
      resolved_at: resolvedAt,
    };
    try {
      const promise = this.writeDoc(key, payload, machine ?? undefined);
      promise.catch(() => {
        // Best-effort doc write must never fail resolution.
      });
    } catch {
      // Best-effort doc write must never fail resolution.
    }
  }

  async submit(client: string, rawInput: unknown): Promise<BrokerSubmitResult> {
    const parsed = ClaudePermissionRequestSchema.parse(rawInput);
    const profile = SOURCE_PROFILES[parsed.source];
    const requestId =
      parsed.request_id ?? `${profile.requestIdPrefix}_${randomUUID().slice(0, 12)}`;
    const nowMs = this.now();

    if (this.presence.getState() === "active") {
      return {
        status: "passthrough",
        requestId,
        decision: null,
        reason: "operator_active",
      };
    }

    this.expireDue(nowMs);

    const existing = this.db
      .prepare("SELECT * FROM claude_approval_broker WHERE request_id = ?")
      .get(requestId) as RawBrokerRow | null;
    if (existing) {
      if (existing.source !== parsed.source) {
        throw new Error(`Approval request ${requestId} belongs to another source`);
      }
      if (existing.status === "pending" && existing.expires_at > nowMs) {
        return {
          status: "pending",
          requestId: existing.request_id,
          approvalId: existing.approval_id,
          actionHash: existing.action_hash,
          expiresAt: existing.expires_at,
        };
      }
      throw new Error(`Approval request ${requestId} already resolved (${existing.status})`);
    }

    const normalizedClient = client.trim() || "local";
    const machine = parsed.machine ?? null;
    const agent = parsed.agent ?? null;
    const paneId = parsed.pane_id ?? null;
    const host = (machine ?? normalizedClient).trim() || "local";
    const restricted = this.isRestrictedHost(parsed.machine, normalizedClient);
    const sessionId = parsed.session_id?.trim() || this.defaultSessionId;

    const herdrGroupKey = computeHerdrGroupKey(
      machine || agent || paneId
        ? {
            ...(machine ? { machine } : {}),
            ...(agent ? { agent } : {}),
            ...(paneId ? { pane_id: paneId } : {}),
          }
        : null,
    );
    const run = parsed.run ?? null;

    const ruled = this.autopilot?.evaluate({
      source: parsed.source,
      tool: parsed.tool_name,
      toolInput: parsed.tool_input,
      cwd: parsed.cwd ?? null,
      machine: host,
      client: normalizedClient,
      agent,
      terminal: paneId,
      run,
      herdrGroupKey,
    });
    const decider = ruled ? decidedBy(ruled) : null;

    if (ruled && decider) {
      const outcome: BrokerTerminalOutcome =
        ruled.effect === "allow"
          ? {
              status: "approved",
              requestId,
              approvalId: `${decider}:${requestId}`,
              decision: { behavior: "allow" },
            }
          : {
              status: "denied",
              requestId,
              approvalId: `${decider}:${requestId}`,
              decision: { behavior: "deny", message: `Denied by autopilot ${decider}` },
            };
      this.db
        .prepare(
          `INSERT INTO claude_approval_broker (
             request_id, approval_id, action_hash, session_id, client,
             machine, agent, pane_id, herdr_group_key, tool_name,
             status, decision_json, created_at, expires_at, resolved_at, source
           )
           VALUES (?, ?, '', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          requestId,
          outcome.approvalId,
          sessionId,
          normalizedClient,
          machine,
          agent,
          paneId,
          herdrGroupKey,
          parsed.tool_name,
          outcome.status,
          JSON.stringify(outcome.decision),
          nowMs,
          nowMs,
          nowMs,
          parsed.source,
        );
      this.publishDecisionDoc(outcome, machine, nowMs);
      return {
        status: "resolved",
        requestId,
        ruleId: ruled.ruleId,
        grantId: ruled.grantId ?? null,
        outcome,
      };
    }

    const grantOffer = deriveGrantOffer({
      source: parsed.source,
      tool: parsed.tool_name,
      toolInput: parsed.tool_input,
      machine: host,
      restricted,
      run,
      herdrGroupKey,
    });

    const redactedInput = redactToolInput(parsed.tool_input);
    const redactedCwd = parsed.cwd ? redactInboxText(parsed.cwd) : undefined;
    const target = paneId ?? agent ?? null;
    const sourceTag = `${parsed.source}:${host}`;

    const preview = extractPrimaryPreview(redactedInput);
    const rawSummary = preview
      ? `[${host}] ${profile.label} ${parsed.tool_name}: ${preview}`
      : `[${host}] ${profile.label} ${parsed.tool_name}`;
    const hint = grantOffer.kind === "grant" ? GRANT_HINT : "";
    const summary = `${trimBounded(redactInboxText(rawSummary), MAX_SUMMARY_CHARS - hint.length)}${hint}`;
    const title = trimBounded(
      redactInboxText(`${profile.label} ${parsed.tool_name}`),
      MAX_TITLE_CHARS,
    );

    const provenance: ApprovalProvenance = {
      integrity: "untrusted",
      confidentiality: restricted ? "restricted" : "private",
      sources: [sourceTag],
      untrusted_sources: [sourceTag],
      ...(restricted ? { restricted_sources: [sourceTag] } : {}),
    };

    const approvalArgs: Record<string, unknown> = {
      request_id: requestId,
      tool_name: parsed.tool_name,
      tool_input: redactedInput,
      ...(redactedCwd !== undefined ? { cwd: redactedCwd } : {}),
      machine: host,
      ...(target !== null ? { target } : {}),
    };

    const approval = this.policy.requestApproval(profile.toolName, approvalArgs, summary, nowMs, {
      sessionId,
      herdrGroupKey,
      presentation: {
        title,
        hostBadge: host,
        warnings: restricted ? ["RESTRICTED"] : [],
      },
      provenance,
    });

    const expiresAt = Math.min(nowMs + parsed.expires_in_seconds * 1000, approval.expiresAt);

    this.db
      .prepare(
        `INSERT INTO claude_approval_broker (
           request_id, approval_id, action_hash, session_id, client,
           machine, agent, pane_id, herdr_group_key, tool_name,
           status, decision_json, created_at, expires_at, resolved_at, source, grant_offer
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?, NULL, ?, ?)`,
      )
      .run(
        requestId,
        approval.id,
        approval.actionHash,
        sessionId,
        normalizedClient,
        machine,
        agent,
        paneId,
        herdrGroupKey,
        parsed.tool_name,
        nowMs,
        expiresAt,
        parsed.source,
        JSON.stringify(grantOffer),
      );

    if (this.questions && herdrGroupKey) {
      const withdrawn = this.questions.withdrawByHerdrGroupKey(herdrGroupKey, nowMs);
      for (const old of withdrawn) {
        this.events?.emitDurable(
          {
            type: "question.resolved",
            sessionId: old.sessionId,
            questionId: old.id,
            status: "withdrawn",
            resolvedBy: "broker:superseded",
          },
          old.sessionId,
        );
      }
    }

    await this.policy.notifyApprovalRequested(approval);

    if (this.emitApprovalRequested && this.events) {
      this.events.emitDurable(
        {
          type: "approval.requested",
          sessionId,
          approvalId: approval.id,
          toolName: approval.toolName,
          argsJson: approval.argsJson,
          actionHash: approval.actionHash,
          title: approval.title,
          risk: resolveApprovalRisk({
            warnings: approval.warnings,
            summary: approval.summary,
            provenance: approval.provenance,
          }),
          ...(approval.hostBadge ? { hostBadge: approval.hostBadge } : {}),
          ...(approval.warnings.length > 0 ? { warnings: approval.warnings } : {}),
          ...(approval.provenance ? { provenance: approval.provenance } : {}),
          expiresAt,
        },
        sessionId,
      );
    }

    if (this.onApprovalCreated) {
      try {
        await this.onApprovalCreated(approval);
      } catch {
        // Notification hook errors must not break broker submission.
      }
    }

    return {
      status: "pending",
      requestId,
      approvalId: approval.id,
      actionHash: approval.actionHash,
      expiresAt,
    };
  }

  /**
   * Resolves a brokered approval on the operator's behalf: consumes the `PolicyGate`
   * approval, emits `approval.resolved`, and settles the waiting hook.
   */
  resolveByOperator(
    approvalId: string,
    decision: "approved" | "denied",
  ):
    | { readonly ok: true; readonly outcome: BrokerTerminalOutcome }
    | { readonly ok: false; readonly error: ApprovalResolveError } {
    const nowMs = this.now();
    const resolved = this.policy.resolveWithResult(approvalId, decision, { now: nowMs });
    if (!resolved.ok) {
      if (resolved.error === "expired") this.handleApprovalResolved(approvalId, "expired");
      return { ok: false, error: resolved.error };
    }
    const sessionId = resolved.approval.sessionId || DEFAULT_SESSION_ID;
    this.events?.emitDurable(
      {
        type: "approval.resolved",
        sessionId,
        approvalId: resolved.approval.id,
        decision,
        resolvedAt: resolved.approval.resolvedAt ?? nowMs,
      },
      sessionId,
    );
    const outcome = this.handleApprovalResolved(resolved.approval.id, decision);
    return outcome ? { ok: true, outcome } : { ok: false, error: "not_found" };
  }

  /**
   * `/grant <approval-id>`: approves a pending brokered approval and stores the grant derived
   * from it at submission, or approves once and says why no grant was stored.
   */
  grant(approvalId: string, durationMs: number): BrokerGrantResult {
    this.expireDue();
    const row = this.db
      .prepare("SELECT * FROM claude_approval_broker WHERE approval_id = ? AND status = 'pending'")
      .get(approvalId) as RawBrokerRow | null;
    if (!row) {
      return { ok: false, message: `\`${approvalId}\` is not a pending brokered approval.` };
    }
    const resolved = this.resolveByOperator(approvalId, "approved");
    if (!resolved.ok) {
      return { ok: false, message: `Approval \`${approvalId}\`: ${resolved.error}.` };
    }
    const created = this.autopilot?.createGrant(
      parseGrantOffer(row.grant_offer),
      approvalId,
      durationMs,
    ) ?? { ok: false as const, reason: "autopilot approvals are not configured" };
    return created.ok
      ? { ok: true, outcome: resolved.outcome, grant: created.grant, reason: null }
      : { ok: true, outcome: resolved.outcome, grant: null, reason: created.reason };
  }

  handleApprovalResolved(
    approvalId: string,
    decision: "approved" | "denied" | "expired" | "withdrawn",
  ): BrokerTerminalOutcome | null {
    const nowMs = this.now();
    let status: Exclude<BrokerRowStatus, "pending">;
    let hookDecision: ClaudeHookDecision;

    switch (decision) {
      case "approved":
        status = "approved";
        hookDecision = { behavior: "allow" };
        break;
      case "denied":
        status = "denied";
        hookDecision = { behavior: "deny", message: "Denied by operator via Unharness" };
        break;
      case "expired":
        status = "expired";
        hookDecision = { behavior: "deny", message: "Approval request expired (fail-closed)" };
        break;
      case "withdrawn":
        status = "cancelled";
        hookDecision = { behavior: "deny", message: "Approval request withdrawn (fail-closed)" };
        break;
    }

    const decisionJson = JSON.stringify(hookDecision);

    const resolveTx = this.db.transaction((): RawBrokerRow | null => {
      const row = this.db
        .prepare(
          "SELECT * FROM claude_approval_broker WHERE approval_id = ? AND status = 'pending'",
        )
        .get(approvalId) as RawBrokerRow | null;
      if (!row) return null;

      const res = this.db
        .prepare(
          `UPDATE claude_approval_broker
           SET status = ?, decision_json = ?, resolved_at = ?
           WHERE approval_id = ? AND status = 'pending'`,
        )
        .run(status, decisionJson, nowMs, approvalId);
      if (res.changes !== 1) return null;
      return row;
    });

    const row = resolveTx();
    if (!row) return null;

    const outcome: BrokerTerminalOutcome =
      status === "approved"
        ? {
            status: "approved",
            requestId: row.request_id,
            approvalId: row.approval_id,
            decision: { behavior: "allow" },
          }
        : {
            status,
            requestId: row.request_id,
            approvalId: row.approval_id,
            decision: hookDecision as { readonly behavior: "deny"; readonly message: string },
          };

    this.notifyWaiters(row.request_id, outcome);
    this.publishDecisionDoc(outcome, row.machine, nowMs);
    return outcome;
  }

  private cancelRow(
    row: RawBrokerRow,
    message: string,
    nowMs: number,
  ): BrokerTerminalOutcome | null {
    const decision: { readonly behavior: "deny"; readonly message: string } = {
      behavior: "deny",
      message,
    };
    const decisionJson = JSON.stringify(decision);

    const updated = this.db
      .prepare(
        `UPDATE claude_approval_broker
         SET status = 'cancelled', decision_json = ?, resolved_at = ?
         WHERE request_id = ? AND status = 'pending'`,
      )
      .run(decisionJson, nowMs, row.request_id);
    if (updated.changes !== 1) return null;

    this.policy.withdrawById(row.approval_id, nowMs);

    this.events?.emitDurable(
      {
        type: "approval.resolved",
        sessionId: row.session_id,
        approvalId: row.approval_id,
        decision: "withdrawn",
        resolvedAt: nowMs,
      },
      row.session_id,
    );

    const outcome: BrokerTerminalOutcome = {
      status: "cancelled",
      requestId: row.request_id,
      approvalId: row.approval_id,
      decision,
    };

    this.notifyWaiters(row.request_id, outcome);
    this.publishDecisionDoc(outcome, row.machine, nowMs);
    return outcome;
  }

  cancel(requestId: string, reason?: string): BrokerTerminalOutcome | null {
    const nowMs = this.now();
    const row = this.db
      .prepare("SELECT * FROM claude_approval_broker WHERE request_id = ? AND status = 'pending'")
      .get(requestId) as RawBrokerRow | null;
    if (!row) return null;
    const message = reason?.trim() || "Approval request withdrawn (fail-closed)";
    return this.cancelRow(row, message, nowMs);
  }

  /**
   * Returns true if a non-expired `pending` broker approval already owns this Herdr target.
   */
  /** Herdr group keys of every non-expired active request (for `fleet_status`). */
  listActiveHerdrGroupKeys(nowMs = this.now()): string[] {
    this.expireDue(nowMs);
    const rows = this.db
      .prepare(
        `SELECT DISTINCT herdr_group_key FROM claude_approval_broker
         WHERE herdr_group_key IS NOT NULL AND status = 'pending'`,
      )
      .all() as Array<{ herdr_group_key: string }>;
    return rows.map((row) => row.herdr_group_key);
  }

  hasActiveForHerdrGroupKey(groupKey: string, nowMs = this.now()): boolean {
    const keys = expandHerdrGroupKeyAliases(groupKey);
    if (keys.length === 0) return false;
    this.expireDue(nowMs);
    const placeholders = keys.map(() => "?").join(", ");
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM claude_approval_broker
         WHERE herdr_group_key IN (${placeholders}) AND status = 'pending'
         LIMIT 1`,
      )
      .get(...keys) as { ok: number } | null;
    return row !== null;
  }

  cancelByHerdrGroupKey(groupKey: string, reason?: string): BrokerTerminalOutcome[] {
    const keys = expandHerdrGroupKeyAliases(groupKey);
    if (keys.length === 0) return [];
    const nowMs = this.now();
    const placeholders = keys.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM claude_approval_broker
         WHERE herdr_group_key IN (${placeholders}) AND status = 'pending'
         ORDER BY created_at ASC`,
      )
      .all(...keys) as RawBrokerRow[];

    const message = reason?.trim() || "Approval request withdrawn (fail-closed)";
    const outcomes: BrokerTerminalOutcome[] = [];
    for (const row of rows) {
      const outcome = this.cancelRow(row, message, nowMs);
      if (outcome) outcomes.push(outcome);
    }
    return outcomes;
  }

  expireDue(nowMs = this.now()): BrokerTerminalOutcome[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM claude_approval_broker
         WHERE status = 'pending' AND expires_at <= ?
         ORDER BY expires_at ASC`,
      )
      .all(nowMs) as RawBrokerRow[];

    if (rows.length === 0) return [];

    const decision: { readonly behavior: "deny"; readonly message: string } = {
      behavior: "deny",
      message: "Approval request expired (fail-closed)",
    };
    const decisionJson = JSON.stringify(decision);

    const outcomes: BrokerTerminalOutcome[] = [];
    for (const row of rows) {
      const updated = this.db
        .prepare(
          `UPDATE claude_approval_broker
           SET status = 'expired', decision_json = ?, resolved_at = ?
           WHERE request_id = ? AND status = 'pending'`,
        )
        .run(decisionJson, nowMs, row.request_id);
      if (updated.changes !== 1) continue;

      this.policy.withdrawById(row.approval_id, nowMs);

      this.events?.emitDurable(
        {
          type: "approval.resolved",
          sessionId: row.session_id,
          approvalId: row.approval_id,
          decision: "expired",
          resolvedAt: nowMs,
        },
        row.session_id,
      );

      const outcome: BrokerTerminalOutcome = {
        status: "expired",
        requestId: row.request_id,
        approvalId: row.approval_id,
        decision,
      };

      this.notifyWaiters(row.request_id, outcome);
      this.publishDecisionDoc(outcome, row.machine, nowMs);
      outcomes.push(outcome);
    }

    return outcomes;
  }

  waitForDecision(
    requestId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<BrokerWaitOutcome> {
    const nowMs = this.now();
    this.expireDue(nowMs);

    const row = this.db
      .prepare("SELECT * FROM claude_approval_broker WHERE request_id = ?")
      .get(requestId) as RawBrokerRow | null;
    if (!row) {
      return Promise.resolve({
        status: "cancelled",
        requestId,
        approvalId: "",
        decision: { behavior: "deny", message: "Approval request not found (fail-closed)" },
      });
    }

    const terminal = rowToTerminalOutcome(row);
    if (terminal) {
      return Promise.resolve(terminal);
    }

    if (signal?.aborted) {
      return Promise.resolve({
        status: "aborted",
        requestId,
        approvalId: row.approval_id,
        decision: { behavior: "deny", message: "Approval wait aborted (fail-closed)" },
      });
    }

    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return Promise.resolve({
        status: "timeout",
        requestId,
        approvalId: row.approval_id,
        decision: { behavior: "deny", message: "Approval wait timed out (fail-closed)" },
      });
    }

    const remainingUntilExpiry = Math.max(1, row.expires_at - nowMs);
    const effectiveWaitMs = Math.min(Math.floor(timeoutMs), remainingUntilExpiry, MAX_TIMEOUT_MS);

    return new Promise<BrokerWaitOutcome>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (signal) {
          signal.removeEventListener("abort", onAbort);
        }
        const set = this.waiters.get(requestId);
        if (set) {
          set.delete(onResolved);
          if (set.size === 0) {
            this.waiters.delete(requestId);
          }
        }
      };

      const settle = (outcome: BrokerWaitOutcome): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(outcome);
      };

      const onResolved = (outcome: BrokerWaitOutcome): void => {
        settle(outcome);
      };

      const onAbort = (): void => {
        settle({
          status: "aborted",
          requestId,
          approvalId: row.approval_id,
          decision: { behavior: "deny", message: "Approval wait aborted (fail-closed)" },
        });
      };

      let set = this.waiters.get(requestId);
      if (!set) {
        set = new Set();
        this.waiters.set(requestId, set);
      }
      set.add(onResolved);

      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }

      timer = setTimeout(() => {
        timer = null;
        this.expireDue();
        if (settled) return;
        settle({
          status: "timeout",
          requestId,
          approvalId: row.approval_id,
          decision: { behavior: "deny", message: "Approval wait timed out (fail-closed)" },
        });
      }, effectiveWaitMs);
      timer.unref?.();
    });
  }

  get(requestId: string): BrokerRecord | null {
    const row = this.db
      .prepare("SELECT * FROM claude_approval_broker WHERE request_id = ?")
      .get(requestId) as RawBrokerRow | null;
    return row ? mapRow(row) : null;
  }

  getByApprovalId(approvalId: string): BrokerRecord | null {
    const row = this.db
      .prepare("SELECT * FROM claude_approval_broker WHERE approval_id = ?")
      .get(approvalId) as RawBrokerRow | null;
    return row ? mapRow(row) : null;
  }

  listPending(): BrokerRecord[] {
    this.expireDue();
    const rows = this.db
      .prepare(
        "SELECT * FROM claude_approval_broker WHERE status = 'pending' ORDER BY created_at ASC",
      )
      .all() as RawBrokerRow[];
    return rows.map(mapRow);
  }
}
