import type { Database } from "bun:sqlite";
import { posix } from "node:path";
import type { AutopilotConfig, AutopilotRule, TrustProfile } from "../config.ts";
import type { SessionEventBus } from "../events/bus.ts";
import type { SupervisionController, SupervisionMode } from "../inbox/presence.ts";
import { redactInboxText } from "../inbox/store.ts";
import { isSensitiveRelativePath } from "../sensitive-paths.ts";
import {
  type ApprovalGrant,
  ApprovalGrantStore,
  type GrantMatcher,
  type GrantOffer,
  grantScope,
} from "./approval-grants.ts";

export type ApprovalSource = "claude" | "pi" | "codex";
export type ApprovalEffect = "allow" | "deny" | "ask";
export type ApprovalReason =
  | "mode"
  | "deny_rule"
  | "allow_rule"
  | "restricted"
  | "outside_roots"
  | "sensitive_path"
  | "secret"
  | "rate_limited"
  | "grant"
  | "no_rule";

/** Structured request fields the evaluator may read. Terminal text and model output never appear here. */
export interface ApprovalFacts {
  readonly source: ApprovalSource;
  readonly tool: string;
  readonly command: string | null;
  readonly paths: readonly string[];
  readonly cwd: string | null;
  readonly machine: string;
  readonly restricted: boolean;
  readonly secretFound: boolean;
}

export interface ApprovalContext {
  readonly mode: SupervisionMode;
  /** `supervision.autopilot.roots.<machine>` for the request's machine. */
  readonly roots: readonly string[];
  readonly autoAllowsLastHour: number;
  readonly maxAutoAllowsPerHour: number;
}

export interface ApprovalEvaluation {
  readonly effect: ApprovalEffect;
  readonly ruleId: string | null;
  readonly reason: ApprovalReason;
  /** Set only when an operator grant decided an `allow`. */
  readonly grantId?: string;
}

/** `rule:<id>` or `grant:<id>` for a rule or grant decision, else `null`. */
export function decidedBy(evaluation: ApprovalEvaluation): string | null {
  if (evaluation.effect === "ask") return null;
  if (evaluation.grantId) return `grant:${evaluation.grantId}`;
  return evaluation.ruleId ? `rule:${evaluation.ruleId}` : null;
}

const SECRET_KEY_RE =
  /^(?:.*[_-])?(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|private[_-]?key|authorization|token)$/i;
const MAX_REDACT_DEPTH = 8;
const PATH_KEYS = ["file_path", "path", "notebook_path"] as const;
// Any shell control, expansion (including glob and tilde), redirection, grouping, or escape
// character disqualifies an allow match.
const UNSAFE_COMMAND_RE = /[;&|<>`$(){}*?[~\\\n\r]/;
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const HOUR_MS = 3_600_000;
const AUDIT_RETENTION_MS = 30 * 24 * HOUR_MS;
const MAX_PREVIEW_CHARS = 240;

function redactValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === "string") return redactInboxText(value);
  if (typeof value !== "object") return value;
  if (depth >= MAX_REDACT_DEPTH) {
    return Array.isArray(value) ? "[truncated]" : { _truncated: true };
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    if (val === undefined) continue;
    out[key] =
      SECRET_KEY_RE.test(key) && typeof val === "string" && val.length > 0
        ? "[REDACTED]"
        : redactValue(val, depth + 1);
  }
  return out;
}

/** Redacts secret-shaped keys and values from a structured tool input. */
export function redactToolInput(input: Record<string, unknown>): Record<string, unknown> {
  return redactValue(input, 0) as Record<string, unknown>;
}

/**
 * Splits `command` into argv only when it is one simple command: no shell control,
 * expansion, redirection, grouping, escapes, newlines, unbalanced quotes, or leading
 * environment assignment. Returns `null` otherwise.
 */
export function splitSimpleCommand(command: string): string[] | null {
  if (UNSAFE_COMMAND_RE.test(command)) return null;
  const tokens: string[] = [];
  let current = "";
  let inToken = false;
  let quote: string | null = null;
  for (const ch of command) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
    } else if (/\s/.test(ch)) {
      if (inToken) tokens.push(current);
      current = "";
      inToken = false;
    } else {
      current += ch;
      inToken = true;
    }
  }
  if (quote) return null;
  if (inToken) tokens.push(current);
  const first = tokens[0];
  if (first === undefined || ENV_ASSIGNMENT_RE.test(first)) return null;
  return tokens;
}

function startsWithArgv(argv: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length > 0 && prefix.every((token, idx) => argv[idx] === token);
}

function prefixArgvs(rule: AutopilotRule): string[][] {
  return (rule.command_prefix ?? []).map((entry) => entry.split(/\s+/).filter(Boolean));
}

/** Allow rules require one simple command whose argv starts with a prefix. */
function allowCommandMatches(command: string, rule: AutopilotRule): boolean {
  const argv = splitSimpleCommand(command);
  return argv !== null && prefixArgvs(rule).some((prefix) => startsWithArgv(argv, prefix));
}

/** Deny rules match a prefix at the start of any command segment, so chaining cannot dodge them. */
function denyCommandMatches(command: string, rule: AutopilotRule): boolean {
  const segments = command.split(/[;&|(){}`\n\r]+|\$\(/);
  return segments.some((segment) => {
    const argv = segment
      .replace(/["'\\]/g, "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    while (argv[0] && ENV_ASSIGNMENT_RE.test(argv[0])) argv.shift();
    return prefixArgvs(rule).some((prefix) => startsWithArgv(argv, prefix));
  });
}

function normalizeAbsolute(path: string): string | null {
  if (!posix.isAbsolute(path)) return null;
  const normalized = posix.normalize(path);
  return normalized.length > 1 ? normalized.replace(/\/+$/, "") : normalized;
}

function isWithin(path: string, root: string): boolean {
  return path === root || path.startsWith(root === "/" ? "/" : `${root}/`);
}

/** Lexically resolves `path` against `cwd`; symlinks are not followed. */
function resolveLexical(path: string, cwd: string): string {
  return normalizeAbsolute(posix.isAbsolute(path) ? path : posix.join(cwd, path)) ?? cwd;
}

function ruleMatches(rule: AutopilotRule, facts: ApprovalFacts, cwd: string | null): boolean {
  if (rule.source && rule.source !== facts.source) return false;
  if (rule.tool && rule.tool.toLowerCase() !== facts.tool.toLowerCase()) return false;
  if (rule.machines && !rule.machines.some((m) => m.toLowerCase() === facts.machine.toLowerCase()))
    return false;
  if (rule.repos) {
    const segments = cwd?.split("/") ?? [];
    if (!rule.repos.some((repo) => segments.includes(repo))) return false;
  }
  if (rule.command_prefix) {
    if (facts.command === null) return false;
    const matches =
      rule.effect === "allow"
        ? allowCommandMatches(facts.command, rule)
        : denyCommandMatches(facts.command, rule);
    if (!matches) return false;
  }
  if (rule.path_within === "cwd") {
    if (cwd === null || facts.paths.length === 0) return false;
    if (!facts.paths.every((path) => isWithin(resolveLexical(path, cwd), cwd))) return false;
  }
  return true;
}

function grantMatches(grant: GrantMatcher, facts: ApprovalFacts, cwd: string | null): boolean {
  if (grant.tool.toLowerCase() !== facts.tool.toLowerCase()) return false;
  if (grant.argvPrefix) {
    const argv = facts.command === null ? null : splitSimpleCommand(facts.command);
    return argv !== null && startsWithArgv(argv, grant.argvPrefix);
  }
  return (
    cwd !== null &&
    facts.paths.length > 0 &&
    facts.paths.every((path) => isWithin(resolveLexical(path, cwd), cwd))
  );
}

function touchesSensitivePath(facts: ApprovalFacts, cwd: string): boolean {
  const candidates = [cwd, ...facts.paths.map((path) => resolveLexical(path, cwd))];
  if (facts.command !== null) {
    // Unquoted argv catches `".env"` and `.en""v`; unparseable commands never match an allow rule.
    const argv = splitSimpleCommand(facts.command) ?? facts.command.split(/\s+/).filter(Boolean);
    for (const token of argv) {
      candidates.push(token);
      // `--env-file=.env.local`: every value after an `=` is a path candidate too.
      for (let idx = token.indexOf("="); idx !== -1; idx = token.indexOf("=", idx + 1)) {
        candidates.push(token.slice(idx + 1));
      }
    }
  }
  return candidates.some((candidate) => isSensitiveRelativePath(candidate));
}

/**
 * Pure autopilot rule evaluation. A matching deny rule wins, then a matching allow rule,
 * then a matching operator grant, else `ask`. In `desk` everything is `ask`; in `away`
 * only grants apply, and a matching deny rule there relays instead of denying. The guards
 * below can only downgrade an allow to `ask`, never upgrade anything.
 */
export function evaluateApprovalRules(
  facts: ApprovalFacts,
  context: ApprovalContext,
  rules: readonly AutopilotRule[],
  grants: readonly GrantMatcher[] = [],
): ApprovalEvaluation {
  const ask = (reason: ApprovalReason, ruleId: string | null = null): ApprovalEvaluation => ({
    effect: "ask",
    ruleId,
    reason,
  });
  if (context.mode === "desk") return ask("mode");
  const cwd = facts.cwd === null ? null : normalizeAbsolute(facts.cwd);
  const grant = grants.find((candidate) => grantMatches(candidate, facts, cwd));
  if (context.mode !== "autopilot" && !grant) return ask("mode");

  const deny = rules.find((rule) => rule.effect === "deny" && ruleMatches(rule, facts, cwd));
  if (deny) {
    return context.mode === "autopilot"
      ? { effect: "deny", ruleId: deny.id, reason: "deny_rule" }
      : ask("deny_rule", deny.id);
  }
  if (facts.restricted) return ask("restricted");
  const roots = context.roots.map(normalizeAbsolute).filter((root): root is string => !!root);
  if (cwd === null || !roots.some((root) => isWithin(cwd, root))) return ask("outside_roots");
  if (touchesSensitivePath(facts, cwd)) return ask("sensitive_path");
  if (facts.secretFound) return ask("secret");

  const allow =
    context.mode === "autopilot"
      ? rules.find((rule) => rule.effect === "allow" && ruleMatches(rule, facts, cwd))
      : undefined;
  if (!allow && !grant) return ask("no_rule");
  if (context.autoAllowsLastHour >= context.maxAutoAllowsPerHour) {
    return ask("rate_limited", allow?.id ?? null);
  }
  if (allow) return { effect: "allow", ruleId: allow.id, reason: "allow_rule" };
  return { effect: "allow", ruleId: null, reason: "grant", grantId: grant?.id };
}

const SECRET_FREE = (input: Record<string, unknown>): boolean =>
  JSON.stringify(redactToolInput(input)) === JSON.stringify(input);

export interface GrantOfferInput {
  readonly source: ApprovalSource;
  readonly tool: string;
  readonly toolInput: Record<string, unknown>;
  readonly machine: string;
  readonly restricted: boolean;
  readonly run?: string | null;
  readonly herdrGroupKey?: string | null;
}

/**
 * Derives the grant `/grant` would store for a relayed request by fixed rules: scope is
 * the run label, else the Herdr group key, plus source and machine; a command matches its
 * first argv token plus the second unless it starts with `-`; a file tool matches
 * `path_within: cwd`. Anything else approves once and stores no grant.
 */
export function deriveGrantOffer(input: GrantOfferInput): GrantOffer {
  const none = (reason: string): GrantOffer => ({ kind: "none", reason });
  if (input.restricted) return none("the request came from a restricted-trust machine");
  const scope = grantScope(input.run, input.herdrGroupKey);
  if (!scope) return none("the request names no run label or Herdr agent");
  if (!SECRET_FREE(input.toolInput)) return none("the request input contains a secret");
  const base = {
    kind: "grant" as const,
    source: input.source,
    machine: input.machine.trim().toLowerCase() || "local",
    scope,
    tool: input.tool,
  };
  const command = input.toolInput.command;
  if (typeof command === "string") {
    const argv = splitSimpleCommand(command);
    if (!argv) return none("the command is not one simple command");
    const second = argv[1];
    const argvPrefix =
      second !== undefined && !second.startsWith("-") ? argv.slice(0, 2) : argv.slice(0, 1);
    return { ...base, argvPrefix };
  }
  const hasPath = PATH_KEYS.some((key) => {
    const value = input.toolInput[key];
    return typeof value === "string" && value.length > 0;
  });
  if (hasPath) return { ...base, argvPrefix: null };
  return none(`${input.tool} has no command or file path to match`);
}

/** Returns true when an allow rule constrains none of `tool`, `command_prefix`, or `path_within`. */
export function isUnconstrainedAllowRule(rule: AutopilotRule): boolean {
  return (
    rule.effect === "allow" &&
    rule.tool === undefined &&
    rule.command_prefix === undefined &&
    rule.path_within === undefined
  );
}

export interface AutopilotRequest {
  readonly source: ApprovalSource;
  readonly tool: string;
  readonly toolInput: Record<string, unknown>;
  readonly cwd?: string | null;
  /** Machine the request names, else the authenticated client. */
  readonly machine: string;
  readonly client: string;
  readonly agent?: string | null;
  readonly terminal?: string | null;
  /** The requesting agent's `run` label; with `herdrGroupKey`, selects matching grants. */
  readonly run?: string | null;
  readonly herdrGroupKey?: string | null;
}

export interface AutopilotDecision extends ApprovalEvaluation {
  readonly auditId: number;
}

export interface AutopilotAuditRow {
  readonly id: number;
  readonly at: number;
  readonly mode: SupervisionMode;
  readonly source: ApprovalSource;
  readonly machine: string;
  readonly agent: string | null;
  readonly terminal: string | null;
  readonly tool: string;
  readonly inputPreview: string;
  readonly effect: ApprovalEffect;
  readonly ruleId: string | null;
  readonly grantId: string | null;
  readonly reason: ApprovalReason;
}

interface RawAuditRow {
  id: number;
  at: number;
  mode: SupervisionMode;
  source: ApprovalSource;
  machine: string;
  agent: string | null;
  terminal: string | null;
  tool: string;
  input_preview: string;
  effect: ApprovalEffect;
  rule_id: string | null;
  grant_id: string | null;
  reason: ApprovalReason;
}

export interface AutopilotApprovalsOptions {
  readonly db: Database;
  readonly config: AutopilotConfig;
  readonly supervision: Pick<SupervisionController, "getStatus">;
  /** Ends every grant when `supervision.mode_changed` reports a return to `desk`. */
  readonly events?: Pick<SessionEventBus, "subscribe">;
  readonly resolveTrustProfile?: (host: string) => TrustProfile;
  readonly now?: () => number;
}

export type GrantCreateResult =
  | { readonly ok: true; readonly grant: ApprovalGrant }
  | { readonly ok: false; readonly reason: string };

function ensureAutopilotAuditSchema(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS autopilot_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      mode TEXT NOT NULL,
      source TEXT NOT NULL,
      machine TEXT NOT NULL,
      agent TEXT,
      terminal TEXT,
      agent_key TEXT NOT NULL,
      tool TEXT NOT NULL,
      input_preview TEXT NOT NULL,
      effect TEXT NOT NULL,
      rule_id TEXT,
      reason TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_autopilot_audit_agent_effect_at
      ON autopilot_audit (agent_key, effect, at);
    CREATE INDEX IF NOT EXISTS idx_autopilot_audit_at ON autopilot_audit (at);
  `);
  const columns = db.prepare("PRAGMA table_info(autopilot_audit)").all() as Array<{
    name: string;
  }>;
  if (!columns.some((column) => column.name === "grant_id")) {
    db.exec("ALTER TABLE autopilot_audit ADD COLUMN grant_id TEXT");
  }
}

function boundedPreview(raw: string): string {
  const flat = raw.replace(/\s+/g, " ").trim();
  return flat.length <= MAX_PREVIEW_CHARS ? flat : `${flat.slice(0, MAX_PREVIEW_CHARS - 1)}…`;
}

/**
 * Host-enforced autopilot approval rules: derives structured facts from a broker request,
 * evaluates them, enforces the per-agent hourly auto-allow cap, and records every
 * evaluation in `autopilot_audit` with a redacted input preview.
 */
export class AutopilotApprovals {
  private readonly db: Database;
  private readonly config: AutopilotConfig;
  private readonly supervision: Pick<SupervisionController, "getStatus">;
  private readonly resolveTrustProfile?: (host: string) => TrustProfile;
  private readonly now: () => number;
  /** Operator grants from `/grant`; evaluated after configured rules in `away` and `autopilot`. */
  readonly grants: ApprovalGrantStore;
  /** `supervision.autopilot.grant_max_hours` in milliseconds. */
  readonly grantMaxMs: number;

  constructor(options: AutopilotApprovalsOptions) {
    this.db = options.db;
    this.config = options.config;
    this.supervision = options.supervision;
    this.resolveTrustProfile = options.resolveTrustProfile;
    this.now = options.now ?? (() => Date.now());
    this.grants = new ApprovalGrantStore(this.db);
    this.grantMaxMs = this.config.grant_max_hours * HOUR_MS;
    ensureAutopilotAuditSchema(this.db);
    options.events?.subscribe((event) => {
      if (event.type === "supervision.mode_changed" && event.data.to === "desk") {
        this.grants.revoke("all", this.now(), "desk");
      }
    });
  }

  /** Active grants, ending them all first when the mode is back at `desk`. */
  listGrants(): ApprovalGrant[] {
    const nowMs = this.now();
    if (this.supervision.getStatus().mode === "desk") this.grants.revoke("all", nowMs, "desk");
    return this.grants.listActive(nowMs);
  }

  /** `/grant revoke <id|all>`: ends matching active grants and returns their IDs. */
  revokeGrants(target: string): string[] {
    return this.grants.revoke(target, this.now());
  }

  /** Stores a grant for an approved request's offer; refused in `desk` or past the maximum. */
  createGrant(offer: GrantOffer, approvalId: string, durationMs: number): GrantCreateResult {
    if (offer.kind !== "grant") return { ok: false, reason: offer.reason };
    if (!(durationMs > 0) || durationMs > this.grantMaxMs) {
      return { ok: false, reason: `grants last at most ${this.config.grant_max_hours}h` };
    }
    if (this.supervision.getStatus().mode === "desk") {
      return { ok: false, reason: "grants end when the mode returns to desk" };
    }
    return { ok: true, grant: this.grants.create(offer, approvalId, this.now(), durationMs) };
  }

  evaluate(request: AutopilotRequest): AutopilotDecision {
    const nowMs = this.now();
    const mode = this.supervision.getStatus().mode;
    if (mode === "desk") this.grants.revoke("all", nowMs, "desk");
    const machine = request.machine.trim().toLowerCase() || "local";
    const agent = request.agent?.trim() || null;
    const terminal = request.terminal?.trim() || null;
    const agentKey = `${machine}/${agent ?? terminal ?? "-"}`;
    const command =
      typeof request.toolInput.command === "string" ? request.toolInput.command : null;
    const paths = PATH_KEYS.map((key) => request.toolInput[key]).filter(
      (val): val is string => typeof val === "string" && val.length > 0,
    );
    const redacted = redactToolInput(request.toolInput);
    const secretFound = JSON.stringify(redacted) !== JSON.stringify(request.toolInput);
    const restricted = [machine, request.client.trim().toLowerCase()].some(
      (host) => host && this.resolveTrustProfile?.(host) === "restricted",
    );
    const rootsKey = Object.keys(this.config.roots).find((key) => key.toLowerCase() === machine);
    const autoAllows = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM autopilot_audit WHERE agent_key = ? AND effect = 'allow' AND at > ?",
      )
      .get(agentKey, nowMs - HOUR_MS) as { n: number };
    const scope = grantScope(request.run, request.herdrGroupKey);
    const grants =
      mode === "desk" || scope === null
        ? []
        : this.grants.matching(request.source, machine, scope, nowMs);

    const evaluation = evaluateApprovalRules(
      {
        source: request.source,
        tool: request.tool,
        command,
        paths,
        cwd: request.cwd?.trim() || null,
        machine,
        restricted,
        secretFound,
      },
      {
        mode,
        roots: rootsKey ? (this.config.roots[rootsKey] ?? []) : [],
        autoAllowsLastHour: autoAllows.n,
        maxAutoAllowsPerHour: this.config.max_auto_allows_per_agent_per_hour,
      },
      this.config.rules,
      grants,
    );
    if (evaluation.effect === "allow" && evaluation.grantId) {
      this.grants.recordUse(evaluation.grantId);
    }

    const preview = boundedPreview(
      typeof redacted.command === "string" ? redacted.command : JSON.stringify(redacted),
    );
    this.db.prepare("DELETE FROM autopilot_audit WHERE at < ?").run(nowMs - AUDIT_RETENTION_MS);
    const inserted = this.db
      .prepare(
        `INSERT INTO autopilot_audit (
           at, mode, source, machine, agent, terminal, agent_key, tool,
           input_preview, effect, rule_id, grant_id, reason
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        nowMs,
        mode,
        request.source,
        machine,
        agent,
        terminal,
        agentKey,
        request.tool,
        preview,
        evaluation.effect,
        evaluation.ruleId,
        evaluation.grantId ?? null,
        evaluation.reason,
      );
    return { ...evaluation, auditId: Number(inserted.lastInsertRowid) };
  }
}

/** Returns the most recent autopilot evaluations, newest first (at most 100). */
export function listAutopilotAudit(db: Database, limit: number): AutopilotAuditRow[] {
  ensureAutopilotAuditSchema(db);
  const rows = db
    .prepare("SELECT * FROM autopilot_audit ORDER BY id DESC LIMIT ?")
    .all(Math.max(1, Math.min(Math.floor(limit), 100))) as RawAuditRow[];
  return rows.map((row) => ({
    id: row.id,
    at: row.at,
    mode: row.mode,
    source: row.source,
    machine: row.machine,
    agent: row.agent,
    terminal: row.terminal,
    tool: row.tool,
    inputPreview: row.input_preview,
    effect: row.effect,
    ruleId: row.rule_id,
    grantId: row.grant_id,
    reason: row.reason,
  }));
}
