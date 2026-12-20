import type { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { sanitizeErrorMessage, utcDayKey } from "../telemetry/conventions.ts";

export type ShadowRunKind = "turn" | "triage";
export type ShadowRunStatus = "completed" | "budget_exceeded" | "timeout" | "error";

export interface ShadowRunRecord {
  readonly id: string;
  readonly kind: ShadowRunKind;
  readonly createdAt: number;
  readonly utcDay: string;
  readonly sessionId: string | null;
  readonly runId: string | null;
  readonly primaryModel: string;
  readonly candidateModel: string;
  readonly status: ShadowRunStatus;
  readonly errorMessage: string | null;
  readonly primaryLatencyMs: number;
  readonly candidateLatencyMs: number;
  readonly primaryCostUsd: number;
  readonly candidateCostUsd: number;
  readonly primaryInputTokens: number;
  readonly primaryOutputTokens: number;
  readonly candidateInputTokens: number;
  readonly candidateOutputTokens: number;
  readonly primaryTools: readonly string[];
  readonly candidateTools: readonly string[];
  readonly candidateReplayedReads: number;
  readonly candidateReadMisses: number;
  readonly candidateMutations: readonly string[];
  readonly toolChoiceExactMatch: boolean | null;
  readonly toolChoiceJaccard: number | null;
  readonly primaryTriageAction: string | null;
  readonly candidateTriageAction: string | null;
  readonly primaryTriageUrgency: string | null;
  readonly candidateTriageUrgency: string | null;
  readonly triageActionMatch: boolean | null;
  readonly triageUrgencyMatch: boolean | null;
  readonly decisionMatch: boolean;
}

export interface RecordShadowRunInput {
  readonly id?: string;
  readonly kind: ShadowRunKind;
  readonly createdAt?: number;
  readonly sessionId?: string | null;
  readonly runId?: string | null;
  readonly primaryModel: string;
  readonly candidateModel: string;
  readonly status: ShadowRunStatus;
  readonly errorMessage?: string | null;
  readonly primaryLatencyMs: number;
  readonly candidateLatencyMs: number;
  readonly primaryCostUsd: number;
  readonly candidateCostUsd: number;
  readonly primaryInputTokens?: number;
  readonly primaryOutputTokens?: number;
  readonly candidateInputTokens?: number;
  readonly candidateOutputTokens?: number;
  readonly primaryTools?: readonly string[];
  readonly candidateTools?: readonly string[];
  readonly candidateReplayedReads?: number;
  readonly candidateReadMisses?: number;
  readonly candidateMutations?: readonly string[];
  readonly toolChoiceExactMatch?: boolean | null;
  readonly toolChoiceJaccard?: number | null;
  readonly primaryTriageAction?: string | null;
  readonly candidateTriageAction?: string | null;
  readonly primaryTriageUrgency?: string | null;
  readonly candidateTriageUrgency?: string | null;
  readonly triageActionMatch?: boolean | null;
  readonly triageUrgencyMatch?: boolean | null;
  readonly decisionMatch: boolean;
}

export interface ShadowRunQueryFilter {
  readonly fromMs?: number;
  readonly toMs?: number;
  readonly fromDay?: string;
  readonly toDay?: string;
  readonly kind?: ShadowRunKind;
  readonly primaryModel?: string;
  readonly candidateModel?: string;
  readonly limit?: number;
}

export interface ShadowRetentionPolicy {
  readonly retention_days: number;
  readonly max_runs: number;
}

const MAX_STORED_TOOLS = 64;

function sanitizeToolList(tools: readonly string[] | undefined): string[] {
  if (!tools || tools.length === 0) return [];
  return tools.slice(0, MAX_STORED_TOOLS).map((name) => String(name).slice(0, 128));
}

function parseToolList(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

interface ShadowRunRow {
  id: string;
  kind: ShadowRunKind;
  created_at: number;
  utc_day: string;
  session_id: string | null;
  run_id: string | null;
  primary_model: string;
  candidate_model: string;
  status: ShadowRunStatus;
  error_message: string | null;
  primary_latency_ms: number;
  candidate_latency_ms: number;
  primary_cost_usd: number;
  candidate_cost_usd: number;
  primary_input_tokens: number;
  primary_output_tokens: number;
  candidate_input_tokens: number;
  candidate_output_tokens: number;
  primary_tools_json: string;
  candidate_tools_json: string;
  candidate_replayed_reads: number;
  candidate_read_misses: number;
  candidate_mutations_json: string;
  tool_choice_exact_match: number | null;
  tool_choice_jaccard: number | null;
  primary_triage_action: string | null;
  candidate_triage_action: string | null;
  primary_triage_urgency: string | null;
  candidate_triage_urgency: string | null;
  triage_action_match: number | null;
  triage_urgency_match: number | null;
  decision_match: number;
}

function rowToRecord(row: ShadowRunRow): ShadowRunRecord {
  return {
    id: row.id,
    kind: row.kind,
    createdAt: row.created_at,
    utcDay: row.utc_day,
    sessionId: row.session_id,
    runId: row.run_id,
    primaryModel: row.primary_model,
    candidateModel: row.candidate_model,
    status: row.status,
    errorMessage: row.error_message,
    primaryLatencyMs: row.primary_latency_ms,
    candidateLatencyMs: row.candidate_latency_ms,
    primaryCostUsd: row.primary_cost_usd,
    candidateCostUsd: row.candidate_cost_usd,
    primaryInputTokens: row.primary_input_tokens,
    primaryOutputTokens: row.primary_output_tokens,
    candidateInputTokens: row.candidate_input_tokens,
    candidateOutputTokens: row.candidate_output_tokens,
    primaryTools: parseToolList(row.primary_tools_json),
    candidateTools: parseToolList(row.candidate_tools_json),
    candidateReplayedReads: row.candidate_replayed_reads,
    candidateReadMisses: row.candidate_read_misses,
    candidateMutations: parseToolList(row.candidate_mutations_json),
    toolChoiceExactMatch:
      row.tool_choice_exact_match === null ? null : row.tool_choice_exact_match === 1,
    toolChoiceJaccard: row.tool_choice_jaccard,
    primaryTriageAction: row.primary_triage_action,
    candidateTriageAction: row.candidate_triage_action,
    primaryTriageUrgency: row.primary_triage_urgency,
    candidateTriageUrgency: row.candidate_triage_urgency,
    triageActionMatch: row.triage_action_match === null ? null : row.triage_action_match === 1,
    triageUrgencyMatch: row.triage_urgency_match === null ? null : row.triage_urgency_match === 1,
    decisionMatch: row.decision_match === 1,
  };
}

/**
 * Secret-free SQLite store for shadow-run comparison records (`shadow_runs` in `app.sqlite`).
 * Stores only bounded decision metadata, tool names, cost, and latency — never prompts,
 * message contents, raw tool arguments, or raw tool outputs.
 */
export class ShadowRunStore {
  private readonly db: Database;
  private readonly now: () => number;

  constructor(db: Database, now: () => number = Date.now) {
    this.db = db;
    this.now = now;
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS shadow_runs (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        utc_day TEXT NOT NULL,
        session_id TEXT,
        run_id TEXT,
        primary_model TEXT NOT NULL,
        candidate_model TEXT NOT NULL,
        status TEXT NOT NULL,
        error_message TEXT,
        primary_latency_ms INTEGER NOT NULL,
        candidate_latency_ms INTEGER NOT NULL,
        primary_cost_usd REAL NOT NULL,
        candidate_cost_usd REAL NOT NULL,
        primary_input_tokens INTEGER NOT NULL DEFAULT 0,
        primary_output_tokens INTEGER NOT NULL DEFAULT 0,
        candidate_input_tokens INTEGER NOT NULL DEFAULT 0,
        candidate_output_tokens INTEGER NOT NULL DEFAULT 0,
        primary_tools_json TEXT NOT NULL DEFAULT '[]',
        candidate_tools_json TEXT NOT NULL DEFAULT '[]',
        candidate_replayed_reads INTEGER NOT NULL DEFAULT 0,
        candidate_read_misses INTEGER NOT NULL DEFAULT 0,
        candidate_mutations_json TEXT NOT NULL DEFAULT '[]',
        tool_choice_exact_match INTEGER,
        tool_choice_jaccard REAL,
        primary_triage_action TEXT,
        candidate_triage_action TEXT,
        primary_triage_urgency TEXT,
        candidate_triage_urgency TEXT,
        triage_action_match INTEGER,
        triage_urgency_match INTEGER,
        decision_match INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_shadow_runs_created_at ON shadow_runs (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_shadow_runs_utc_day ON shadow_runs (utc_day);
    `);
  }

  record(input: RecordShadowRunInput): ShadowRunRecord {
    const id = input.id ?? randomUUID();
    const createdAt = Math.trunc(input.createdAt ?? this.now());
    const utcDay = utcDayKey(createdAt);
    const primaryTools = sanitizeToolList(input.primaryTools);
    const candidateTools = sanitizeToolList(input.candidateTools);
    const candidateMutations = sanitizeToolList(input.candidateMutations);
    const errorMessage = input.errorMessage ? sanitizeErrorMessage(input.errorMessage) : null;

    this.db
      .query(
        `INSERT INTO shadow_runs (
          id, kind, created_at, utc_day, session_id, run_id,
          primary_model, candidate_model, status, error_message,
          primary_latency_ms, candidate_latency_ms,
          primary_cost_usd, candidate_cost_usd,
          primary_input_tokens, primary_output_tokens,
          candidate_input_tokens, candidate_output_tokens,
          primary_tools_json, candidate_tools_json,
          candidate_replayed_reads, candidate_read_misses, candidate_mutations_json,
          tool_choice_exact_match, tool_choice_jaccard,
          primary_triage_action, candidate_triage_action,
          primary_triage_urgency, candidate_triage_urgency,
          triage_action_match, triage_urgency_match,
          decision_match
        ) VALUES (
          ?1, ?2, ?3, ?4, ?5, ?6,
          ?7, ?8, ?9, ?10,
          ?11, ?12,
          ?13, ?14,
          ?15, ?16,
          ?17, ?18,
          ?19, ?20,
          ?21, ?22, ?23,
          ?24, ?25,
          ?26, ?27,
          ?28, ?29,
          ?30, ?31,
          ?32
        )`,
      )
      .run(
        id,
        input.kind,
        createdAt,
        utcDay,
        input.sessionId ?? null,
        input.runId ?? null,
        input.primaryModel,
        input.candidateModel,
        input.status,
        errorMessage,
        Math.max(0, Math.trunc(input.primaryLatencyMs)),
        Math.max(0, Math.trunc(input.candidateLatencyMs)),
        Math.max(0, Number(input.primaryCostUsd) || 0),
        Math.max(0, Number(input.candidateCostUsd) || 0),
        Math.max(0, Math.trunc(input.primaryInputTokens ?? 0)),
        Math.max(0, Math.trunc(input.primaryOutputTokens ?? 0)),
        Math.max(0, Math.trunc(input.candidateInputTokens ?? 0)),
        Math.max(0, Math.trunc(input.candidateOutputTokens ?? 0)),
        JSON.stringify(primaryTools),
        JSON.stringify(candidateTools),
        Math.max(0, Math.trunc(input.candidateReplayedReads ?? 0)),
        Math.max(0, Math.trunc(input.candidateReadMisses ?? 0)),
        JSON.stringify(candidateMutations),
        input.toolChoiceExactMatch === undefined || input.toolChoiceExactMatch === null
          ? null
          : input.toolChoiceExactMatch
            ? 1
            : 0,
        input.toolChoiceJaccard ?? null,
        input.primaryTriageAction ?? null,
        input.candidateTriageAction ?? null,
        input.primaryTriageUrgency ?? null,
        input.candidateTriageUrgency ?? null,
        input.triageActionMatch === undefined || input.triageActionMatch === null
          ? null
          : input.triageActionMatch
            ? 1
            : 0,
        input.triageUrgencyMatch === undefined || input.triageUrgencyMatch === null
          ? null
          : input.triageUrgencyMatch
            ? 1
            : 0,
        input.decisionMatch ? 1 : 0,
      );

    return {
      id,
      kind: input.kind,
      createdAt,
      utcDay,
      sessionId: input.sessionId ?? null,
      runId: input.runId ?? null,
      primaryModel: input.primaryModel,
      candidateModel: input.candidateModel,
      status: input.status,
      errorMessage,
      primaryLatencyMs: Math.max(0, Math.trunc(input.primaryLatencyMs)),
      candidateLatencyMs: Math.max(0, Math.trunc(input.candidateLatencyMs)),
      primaryCostUsd: Math.max(0, Number(input.primaryCostUsd) || 0),
      candidateCostUsd: Math.max(0, Number(input.candidateCostUsd) || 0),
      primaryInputTokens: Math.max(0, Math.trunc(input.primaryInputTokens ?? 0)),
      primaryOutputTokens: Math.max(0, Math.trunc(input.primaryOutputTokens ?? 0)),
      candidateInputTokens: Math.max(0, Math.trunc(input.candidateInputTokens ?? 0)),
      candidateOutputTokens: Math.max(0, Math.trunc(input.candidateOutputTokens ?? 0)),
      primaryTools,
      candidateTools,
      candidateReplayedReads: Math.max(0, Math.trunc(input.candidateReplayedReads ?? 0)),
      candidateReadMisses: Math.max(0, Math.trunc(input.candidateReadMisses ?? 0)),
      candidateMutations,
      toolChoiceExactMatch: input.toolChoiceExactMatch ?? null,
      toolChoiceJaccard: input.toolChoiceJaccard ?? null,
      primaryTriageAction: input.primaryTriageAction ?? null,
      candidateTriageAction: input.candidateTriageAction ?? null,
      primaryTriageUrgency: input.primaryTriageUrgency ?? null,
      candidateTriageUrgency: input.candidateTriageUrgency ?? null,
      triageActionMatch: input.triageActionMatch ?? null,
      triageUrgencyMatch: input.triageUrgencyMatch ?? null,
      decisionMatch: input.decisionMatch,
    };
  }

  list(filter: ShadowRunQueryFilter = {}): ShadowRunRecord[] {
    const clauses: string[] = [];
    const params: (string | number)[] = [];

    if (filter.fromMs !== undefined) {
      params.push(Math.trunc(filter.fromMs));
      clauses.push(`created_at >= ?${params.length}`);
    }
    if (filter.toMs !== undefined) {
      params.push(Math.trunc(filter.toMs));
      clauses.push(`created_at <= ?${params.length}`);
    }
    if (filter.fromDay) {
      params.push(filter.fromDay);
      clauses.push(`utc_day >= ?${params.length}`);
    }
    if (filter.toDay) {
      params.push(filter.toDay);
      clauses.push(`utc_day <= ?${params.length}`);
    }
    if (filter.kind) {
      params.push(filter.kind);
      clauses.push(`kind = ?${params.length}`);
    }
    if (filter.primaryModel) {
      params.push(filter.primaryModel);
      clauses.push(`primary_model = ?${params.length}`);
    }
    if (filter.candidateModel) {
      params.push(filter.candidateModel);
      clauses.push(`candidate_model = ?${params.length}`);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limitClause =
      filter.limit !== undefined && filter.limit > 0 ? `LIMIT ${Math.trunc(filter.limit)}` : "";

    const rows = this.db
      .query(`SELECT * FROM shadow_runs ${where} ORDER BY created_at DESC ${limitClause}`)
      .all(...params) as ShadowRunRow[];

    return rows.map(rowToRecord);
  }

  pruneRetention(policy: ShadowRetentionPolicy, nowMs = this.now()): number {
    const cutoffMs = nowMs - Math.max(1, policy.retention_days) * 86_400_000;
    const byAge = this.db
      .query("DELETE FROM shadow_runs WHERE created_at < ?1")
      .run(Math.trunc(cutoffMs)).changes;

    let byCount = 0;
    if (policy.max_runs > 0) {
      byCount = this.db
        .query(
          `DELETE FROM shadow_runs
           WHERE id IN (
             SELECT id FROM shadow_runs
             ORDER BY created_at DESC
             LIMIT -1 OFFSET ?1
           )`,
        )
        .run(Math.trunc(policy.max_runs)).changes;
    }

    return byAge + byCount;
  }
}
