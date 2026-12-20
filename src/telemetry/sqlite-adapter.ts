import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
  type AttributeValue,
  NOOP_TELEMETRY_CONTEXT,
  type RecordedTelemetryEvent,
  type RecordedTelemetrySpan,
  type SpanAttributes,
  type SpanOptions,
  type SpanStatus,
  type TelemetryContext,
  type TelemetrySpan,
} from "@earendil-works/pi-telemetry";
import { AGENT_ATTRS, computeCacheHitRatio, GEN_AI_ATTRS, utcDayKey } from "./conventions.ts";

export interface StoredTraceSpan {
  readonly id: number;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly parentId: number | null;
  readonly name: string;
  readonly kind: string;
  readonly caller: string | null;
  readonly sessionId: string | null;
  readonly runId: string | null;
  readonly operation: string | null;
  readonly provider: string | null;
  readonly model: string | null;
  readonly toolName: string | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly durationMs: number | null;
  readonly endSequence: number | null;
  readonly settled: boolean;
  readonly status: SpanStatus;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly costUsd: number;
  readonly cacheMissReason: string | null;
  readonly attributes: Record<string, AttributeValue>;
  readonly events: RecordedTelemetryEvent[];
  readonly utcDay: string;
}

export interface TraceSpanParentRef {
  readonly id: number;
  readonly traceId: string;
  readonly spanId: string;
}

export interface OpenSpanHandle {
  readonly id: number;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentId: number | null;
  readonly parentSpanId: string | null;
  readonly startedAt: number;
  setAttributes(attributes: SpanAttributes): void;
  addEvent(name: string, attributes?: SpanAttributes): void;
  setStatus(status: SpanStatus): void;
  end(statusOverride?: SpanStatus): void;
  isSettled(): boolean;
  asParentRef(): TraceSpanParentRef;
  asTelemetryContext(): TelemetryContext;
}

export interface SpendLedgerEntryInput {
  readonly caller: string;
  readonly provider?: string;
  readonly model?: string;
  readonly requests?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly cacheReadTokens?: number;
  readonly cacheWriteTokens?: number;
  readonly reasoningTokens?: number;
  readonly costUsd?: number;
  readonly durationSeconds?: number;
  readonly nowMs?: number;
}

export interface SpendLedgerBucketSummary {
  readonly key: string;
  readonly requests: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly reasoningTokens: number;
  readonly costUsd: number;
  readonly durationSeconds: number;
  readonly cacheHitRatio: number | null;
}

export interface SpendLedgerSummary {
  readonly todayUtcDay: string;
  readonly todayCostUsd: number;
  readonly totalCostUsd: number;
  readonly todayTokens: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly reasoning: number;
    readonly cacheHitRatio: number | null;
  };
  readonly totalTokens: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
    readonly reasoning: number;
    readonly cacheHitRatio: number | null;
  };
  readonly byCaller: readonly SpendLedgerBucketSummary[];
  readonly byModel: readonly SpendLedgerBucketSummary[];
}

export interface TelemetryRetentionPolicy {
  readonly retention_days: number;
  readonly max_spans: number;
  readonly max_ledger_rows: number;
}

export interface TraceQueryFilter {
  readonly last?: number;
  readonly runId?: string;
  readonly sessionId?: string;
  readonly day?: string;
  readonly fromDay?: string;
  readonly toDay?: string;
}

interface InternalSpanState {
  readonly id: number;
  readonly traceId: string;
  readonly spanId: string;
  readonly parentId: number | null;
  readonly parentSpanId: string | null;
  readonly name: string;
  readonly startedAt: number;
  attributes: Record<string, AttributeValue>;
  events: RecordedTelemetryEvent[];
  status: SpanStatus;
  explicitStatus: boolean;
  settled: boolean;
  endSequence?: number;
}

function generateTraceId(): string {
  return randomBytes(16).toString("hex");
}

function generateSpanId(): string {
  return randomBytes(8).toString("hex");
}

function copyAttributeValue(value: AttributeValue): AttributeValue {
  if (Array.isArray(value)) {
    return [...value] as AttributeValue;
  }
  return value;
}

function copyAttributes(attributes: SpanAttributes | undefined): Record<string, AttributeValue> {
  const copy: Record<string, AttributeValue> = {};
  if (!attributes) return copy;
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined) {
      copy[name] = copyAttributeValue(value);
    }
  }
  return copy;
}

function mergeAttributes(
  current: Record<string, AttributeValue>,
  attributes: SpanAttributes,
): Record<string, AttributeValue> {
  const merged = copyAttributes(current);
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined) {
      merged[name] = copyAttributeValue(value);
    }
  }
  return merged;
}

function copyStatus(status: SpanStatus): SpanStatus {
  if (status.status === "ok") {
    return { status: "ok" };
  }
  if (status.status === "error") {
    if (status.error !== undefined) {
      const name = String(status.error.name);
      const message = String(status.error.message);
      return { status: "error", error: { name, message } };
    }
    return { status: "error" };
  }
  throw new TypeError("Invalid span status");
}

function automaticErrorStatus(error: unknown): SpanStatus {
  try {
    if (error instanceof Error) {
      return {
        status: "error",
        error: { name: String(error.name), message: String(error.message) },
      };
    }
  } catch {
    // Error inspection is passive; fall through to an error status without details.
  }
  return { status: "error" };
}

function readStringAttr(attrs: Record<string, AttributeValue>, key: string): string | null {
  const val = attrs[key];
  return typeof val === "string" && val.length > 0 ? val : null;
}

function readNumberAttr(attrs: Record<string, AttributeValue>, key: string): number {
  const val = attrs[key];
  return typeof val === "number" && Number.isFinite(val) ? val : 0;
}

function extractIndexedColumns(attrs: Record<string, AttributeValue>) {
  return {
    caller: readStringAttr(attrs, AGENT_ATTRS.CALLER),
    sessionId: readStringAttr(attrs, AGENT_ATTRS.SESSION_ID),
    runId: readStringAttr(attrs, AGENT_ATTRS.RUN_ID),
    operation: readStringAttr(attrs, GEN_AI_ATTRS.OPERATION_NAME),
    provider: readStringAttr(attrs, GEN_AI_ATTRS.SYSTEM),
    model:
      readStringAttr(attrs, GEN_AI_ATTRS.RESPONSE_MODEL) ??
      readStringAttr(attrs, GEN_AI_ATTRS.REQUEST_MODEL),
    toolName: readStringAttr(attrs, GEN_AI_ATTRS.TOOL_NAME),
    inputTokens: Math.max(0, Math.trunc(readNumberAttr(attrs, GEN_AI_ATTRS.USAGE_INPUT_TOKENS))),
    outputTokens: Math.max(0, Math.trunc(readNumberAttr(attrs, GEN_AI_ATTRS.USAGE_OUTPUT_TOKENS))),
    cacheReadTokens: Math.max(
      0,
      Math.trunc(readNumberAttr(attrs, GEN_AI_ATTRS.USAGE_CACHE_READ_TOKENS)),
    ),
    cacheWriteTokens: Math.max(
      0,
      Math.trunc(readNumberAttr(attrs, GEN_AI_ATTRS.USAGE_CACHE_WRITE_TOKENS)),
    ),
    reasoningTokens: Math.max(
      0,
      Math.trunc(readNumberAttr(attrs, GEN_AI_ATTRS.USAGE_REASONING_TOKENS)),
    ),
    costUsd: Math.max(0, readNumberAttr(attrs, AGENT_ATTRS.COST_USD)),
    cacheMissReason: readStringAttr(attrs, AGENT_ATTRS.CACHE_MISS_REASON),
  };
}

interface RawTraceSpanRow {
  id: number;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  parent_id: number | null;
  name: string;
  kind: string;
  caller: string | null;
  session_id: string | null;
  run_id: string | null;
  operation: string | null;
  provider: string | null;
  model: string | null;
  tool_name: string | null;
  started_at: number;
  ended_at: number | null;
  duration_ms: number | null;
  end_sequence: number | null;
  settled: number;
  status: string;
  error_name: string | null;
  error_message: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  reasoning_tokens: number;
  cost_usd: number;
  cache_miss_reason: string | null;
  attributes_json: string;
  events_json: string;
  utc_day: string;
}

function hydrateRow(row: RawTraceSpanRow): StoredTraceSpan {
  let attributes: Record<string, AttributeValue> = {};
  try {
    const parsed = JSON.parse(row.attributes_json);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      attributes = copyAttributes(parsed as SpanAttributes);
    }
  } catch {
    attributes = {};
  }

  let events: RecordedTelemetryEvent[] = [];
  try {
    const parsed = JSON.parse(row.events_json);
    if (Array.isArray(parsed)) {
      events = parsed.map((ev) => ({
        name: String(ev.name ?? ""),
        attributes: copyAttributes(ev.attributes as SpanAttributes),
      }));
    }
  } catch {
    events = [];
  }

  const status: SpanStatus =
    row.status === "error"
      ? row.error_name !== null || row.error_message !== null
        ? {
            status: "error",
            error: {
              name: row.error_name ?? "Error",
              message: row.error_message ?? "",
            },
          }
        : { status: "error" }
      : { status: "ok" };

  return {
    id: row.id,
    traceId: row.trace_id,
    spanId: row.span_id,
    parentSpanId: row.parent_span_id,
    parentId: row.parent_id,
    name: row.name,
    kind: row.kind,
    caller: row.caller,
    sessionId: row.session_id,
    runId: row.run_id,
    operation: row.operation,
    provider: row.provider,
    model: row.model,
    toolName: row.tool_name,
    startedAt: row.started_at,
    endedAt: row.ended_at,
    durationMs: row.duration_ms,
    endSequence: row.end_sequence,
    settled: row.settled !== 0,
    status,
    inputTokens: Number(row.input_tokens ?? 0),
    outputTokens: Number(row.output_tokens ?? 0),
    cacheReadTokens: Number(row.cache_read_tokens ?? 0),
    cacheWriteTokens: Number(row.cache_write_tokens ?? 0),
    reasoningTokens: Number(row.reasoning_tokens ?? 0),
    costUsd: Number(row.cost_usd ?? 0),
    cacheMissReason: row.cache_miss_reason,
    attributes,
    events,
    utcDay: row.utc_day,
  };
}

/**
 * SQLite-backed `TelemetryContext` adapter writing `trace_spans` and `spend_ledger`
 * in `.state/app.sqlite`. Passes `@earendil-works/pi-telemetry/testing` conformance
 * and survives abrupt restart / SIGKILL via SQLite WAL durability.
 */
export class SqliteTelemetryContext implements TelemetryContext {
  private nextEndSequence: number;

  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    this.initSchema();
    const seqRow = this.db
      .query("SELECT COALESCE(MAX(end_sequence), 0) AS max_seq FROM trace_spans")
      .get() as { max_seq: number } | null;
    this.nextEndSequence = Number(seqRow?.max_seq ?? 0) + 1;
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS trace_spans (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        trace_id TEXT NOT NULL,
        span_id TEXT NOT NULL UNIQUE,
        parent_span_id TEXT,
        parent_id INTEGER,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'internal',
        caller TEXT,
        session_id TEXT,
        run_id TEXT,
        operation TEXT,
        provider TEXT,
        model TEXT,
        tool_name TEXT,
        started_at INTEGER NOT NULL,
        ended_at INTEGER,
        duration_ms INTEGER,
        end_sequence INTEGER,
        settled INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'ok',
        error_name TEXT,
        error_message TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        cache_miss_reason TEXT,
        attributes_json TEXT NOT NULL DEFAULT '{}',
        events_json TEXT NOT NULL DEFAULT '[]',
        utc_day TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_trace_spans_started_at ON trace_spans (started_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_trace_spans_run_id ON trace_spans (run_id, id);
      CREATE INDEX IF NOT EXISTS idx_trace_spans_session_id ON trace_spans (session_id, id);
      CREATE INDEX IF NOT EXISTS idx_trace_spans_utc_day ON trace_spans (utc_day, id);
      CREATE INDEX IF NOT EXISTS idx_trace_spans_trace_id ON trace_spans (trace_id, id);
      CREATE INDEX IF NOT EXISTS idx_trace_spans_parent_id ON trace_spans (parent_id);

      CREATE TABLE IF NOT EXISTS spend_ledger (
        utc_day TEXT NOT NULL,
        caller TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        requests INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cache_read_tokens INTEGER NOT NULL DEFAULT 0,
        cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        reasoning_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        duration_seconds REAL NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (utc_day, caller, provider, model)
      );

      CREATE INDEX IF NOT EXISTS idx_spend_ledger_day ON spend_ledger (utc_day DESC);
    `);
  }

  private insertSpanRow(
    name: string,
    attributes: Record<string, AttributeValue>,
    parent?: TraceSpanParentRef,
  ): InternalSpanState {
    const startedAt = this.now();
    const utcDay = utcDayKey(startedAt);
    const traceId = parent?.traceId ?? generateTraceId();
    const spanId = generateSpanId();
    const parentId = parent?.id ?? null;
    const parentSpanId = parent?.spanId ?? null;
    const idx = extractIndexedColumns(attributes);
    const kind = idx.operation === "chat" ? "client" : "internal";

    const result = this.db
      .query(
        `INSERT INTO trace_spans (
          trace_id, span_id, parent_span_id, parent_id, name, kind,
          caller, session_id, run_id, operation, provider, model, tool_name,
          started_at, settled, status,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, reasoning_tokens,
          cost_usd, cache_miss_reason, attributes_json, events_json, utc_day
        ) VALUES (
          ?1, ?2, ?3, ?4, ?5, ?6,
          ?7, ?8, ?9, ?10, ?11, ?12, ?13,
          ?14, 0, 'ok',
          ?15, ?16, ?17, ?18, ?19,
          ?20, ?21, ?22, '[]', ?23
        )`,
      )
      .run(
        traceId,
        spanId,
        parentSpanId,
        parentId,
        name,
        kind,
        idx.caller,
        idx.sessionId,
        idx.runId,
        idx.operation,
        idx.provider,
        idx.model,
        idx.toolName,
        startedAt,
        idx.inputTokens,
        idx.outputTokens,
        idx.cacheReadTokens,
        idx.cacheWriteTokens,
        idx.reasoningTokens,
        idx.costUsd,
        idx.cacheMissReason,
        JSON.stringify(attributes),
        utcDay,
      );

    return {
      id: Number(result.lastInsertRowid),
      traceId,
      spanId,
      parentId,
      parentSpanId,
      name,
      startedAt,
      attributes,
      events: [],
      status: { status: "ok" },
      explicitStatus: false,
      settled: false,
    };
  }

  private persistSpanState(state: InternalSpanState, endedAt?: number): void {
    const idx = extractIndexedColumns(state.attributes);
    const errorName =
      state.status.status === "error" && state.status.error ? state.status.error.name : null;
    const errorMessage =
      state.status.status === "error" && state.status.error ? state.status.error.message : null;
    const durationMs = endedAt !== undefined ? Math.max(0, endedAt - state.startedAt) : null;

    this.db
      .query(
        `UPDATE trace_spans SET
          caller = ?1,
          session_id = ?2,
          run_id = ?3,
          operation = ?4,
          provider = ?5,
          model = ?6,
          tool_name = ?7,
          ended_at = COALESCE(?8, ended_at),
          duration_ms = COALESCE(?9, duration_ms),
          end_sequence = COALESCE(?10, end_sequence),
          settled = ?11,
          status = ?12,
          error_name = ?13,
          error_message = ?14,
          input_tokens = ?15,
          output_tokens = ?16,
          cache_read_tokens = ?17,
          cache_write_tokens = ?18,
          reasoning_tokens = ?19,
          cost_usd = ?20,
          cache_miss_reason = ?21,
          attributes_json = ?22,
          events_json = ?23
        WHERE id = ?24`,
      )
      .run(
        idx.caller,
        idx.sessionId,
        idx.runId,
        idx.operation,
        idx.provider,
        idx.model,
        idx.toolName,
        endedAt ?? null,
        durationMs,
        state.endSequence ?? null,
        state.settled ? 1 : 0,
        state.status.status,
        errorName,
        errorMessage,
        idx.inputTokens,
        idx.outputTokens,
        idx.cacheReadTokens,
        idx.cacheWriteTokens,
        idx.reasoningTokens,
        idx.costUsd,
        idx.cacheMissReason,
        JSON.stringify(state.attributes),
        JSON.stringify(state.events),
        state.id,
      );
  }

  private settleInternalSpan(state: InternalSpanState, failed: boolean, error?: unknown): void {
    if (state.settled) return;
    if (failed && !state.explicitStatus) {
      state.status = automaticErrorStatus(error);
    }
    state.settled = true;
    state.endSequence = this.nextEndSequence++;
    const endedAt = this.now();
    try {
      this.persistSpanState(state, endedAt);
    } catch {
      // Telemetry recording is passive and must never break caller execution.
    }
  }

  private startInternalSpan<T>(
    parent: InternalSpanState | TraceSpanParentRef | undefined,
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
  ): Promise<T> {
    if (parent && "settled" in parent && parent.settled) {
      return NOOP_TELEMETRY_CONTEXT.startSpan(options, callback);
    }

    let state: InternalSpanState;
    try {
      const name = options.name;
      if (typeof name !== "string") {
        throw new TypeError("Span name must be a string");
      }
      const attributes = copyAttributes(options.attributes);
      const parentRef: TraceSpanParentRef | undefined = parent
        ? { id: parent.id, traceId: parent.traceId, spanId: parent.spanId }
        : undefined;
      state = this.insertSpanRow(name, attributes, parentRef);
    } catch {
      return NOOP_TELEMETRY_CONTEXT.startSpan(options, callback);
    }

    const span: TelemetrySpan = {
      startSpan: <U>(
        childOptions: SpanOptions,
        childCallback: (child: TelemetrySpan) => U | Promise<U>,
      ) => this.startInternalSpan(state, childOptions, childCallback),
      addEvent: (eventName: string, eventAttributes?: SpanAttributes) => {
        if (state.settled) return;
        try {
          const safeName = String(eventName);
          const safeAttrs = copyAttributes(eventAttributes);
          state.events.push({ name: safeName, attributes: safeAttrs });
          this.persistSpanState(state);
        } catch {
          // Passive: ignore unreadable/malformed event payloads atomically.
        }
      },
      setAttributes: (attributes: SpanAttributes) => {
        if (state.settled) return;
        try {
          const merged = mergeAttributes(state.attributes, attributes);
          state.attributes = merged;
          this.persistSpanState(state);
        } catch {
          // Passive: ignore unreadable/malformed attributes atomically.
        }
      },
      setStatus: (status: SpanStatus) => {
        if (state.settled) return;
        try {
          const copied = copyStatus(status);
          state.status = copied;
          state.explicitStatus = true;
          this.persistSpanState(state);
        } catch {
          // Passive: ignore unreadable/malformed status atomically.
        }
      },
    };

    let result: T | Promise<T>;
    try {
      result = callback(span);
    } catch (error) {
      this.settleInternalSpan(state, true, error);
      return Promise.reject(error);
    }

    return Promise.resolve(result).then(
      (value) => {
        this.settleInternalSpan(state, false);
        return value;
      },
      (error) => {
        this.settleInternalSpan(state, true, error);
        throw error;
      },
    );
  }

  /** Standard `@earendil-works/pi-telemetry` callback API. */
  startSpan<T>(
    options: SpanOptions,
    callback: (span: TelemetrySpan) => T | Promise<T>,
  ): Promise<T> {
    return this.startInternalSpan(undefined, options, callback);
  }

  /** Creates a child `TelemetryContext` bound to an existing parent span reference. */
  createChildContext(parent: TraceSpanParentRef): TelemetryContext {
    return {
      startSpan: <T>(options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>) =>
        this.startInternalSpan(parent, options, callback),
    };
  }

  /**
   * Opens an imperative span handle for lifecycle hooks (`GenerationTask`, `ToolTask`)
   * where start and end occur across separate hook invocations.
   */
  openSpan(options: SpanOptions, parent?: TraceSpanParentRef): OpenSpanHandle {
    const attributes = copyAttributes(options.attributes);
    const state = this.insertSpanRow(options.name, attributes, parent);
    const parentRef: TraceSpanParentRef = {
      id: state.id,
      traceId: state.traceId,
      spanId: state.spanId,
    };

    return {
      id: state.id,
      traceId: state.traceId,
      spanId: state.spanId,
      parentId: state.parentId,
      parentSpanId: state.parentSpanId,
      startedAt: state.startedAt,
      setAttributes: (attrs: SpanAttributes) => {
        if (state.settled) return;
        try {
          state.attributes = mergeAttributes(state.attributes, attrs);
          this.persistSpanState(state);
        } catch {
          // Passive.
        }
      },
      addEvent: (eventName: string, eventAttrs?: SpanAttributes) => {
        if (state.settled) return;
        try {
          state.events.push({ name: String(eventName), attributes: copyAttributes(eventAttrs) });
          this.persistSpanState(state);
        } catch {
          // Passive.
        }
      },
      setStatus: (status: SpanStatus) => {
        if (state.settled) return;
        try {
          state.status = copyStatus(status);
          state.explicitStatus = true;
          this.persistSpanState(state);
        } catch {
          // Passive.
        }
      },
      end: (statusOverride?: SpanStatus) => {
        if (state.settled) return;
        if (statusOverride) {
          try {
            state.status = copyStatus(statusOverride);
            state.explicitStatus = true;
          } catch {
            // Passive.
          }
        }
        this.settleInternalSpan(state, false);
      },
      isSettled: () => state.settled,
      asParentRef: () => parentRef,
      asTelemetryContext: () => ({
        startSpan: <T>(childOpts: SpanOptions, cb: (span: TelemetrySpan) => T | Promise<T>) =>
          this.startInternalSpan(state, childOpts, cb),
      }),
    };
  }

  /**
   * Returns detached `RecordedTelemetrySpan` snapshots in span-start (`id ASC`) order
   * directly from SQLite (satisfies `@earendil-works/pi-telemetry/testing` conformance).
   */
  getSpans(): RecordedTelemetrySpan[] {
    const rows = this.db
      .query("SELECT * FROM trace_spans ORDER BY id ASC")
      .all() as RawTraceSpanRow[];
    return rows.map((row) => {
      const hydrated = hydrateRow(row);
      return {
        id: hydrated.id,
        parentId: hydrated.parentId,
        name: hydrated.name,
        attributes: hydrated.attributes,
        events: hydrated.events,
        status: hydrated.status,
        settled: hydrated.settled,
        ...(hydrated.endSequence !== null ? { endSequence: hydrated.endSequence } : {}),
      };
    });
  }

  /** Queries stored trace spans by run, session, UTC day, or latest N root traces. */
  querySpans(filter: TraceQueryFilter = {}): StoredTraceSpan[] {
    if (filter.runId) {
      const traceRows = this.db
        .query("SELECT DISTINCT trace_id FROM trace_spans WHERE run_id = ?1")
        .all(filter.runId) as Array<{ trace_id: string }>;
      if (traceRows.length === 0) return [];
      const placeholders = traceRows.map((_, i) => `?${i + 1}`).join(", ");
      const rows = this.db
        .query(`SELECT * FROM trace_spans WHERE trace_id IN (${placeholders}) ORDER BY id ASC`)
        .all(...traceRows.map((r) => r.trace_id)) as RawTraceSpanRow[];
      return rows.map(hydrateRow);
    }

    if (filter.sessionId) {
      const traceRows = this.db
        .query(
          "SELECT DISTINCT trace_id FROM trace_spans WHERE session_id = ?1 ORDER BY started_at DESC, id DESC LIMIT ?2",
        )
        .all(filter.sessionId, Math.max(1, filter.last ?? 50)) as Array<{ trace_id: string }>;
      if (traceRows.length === 0) return [];
      const placeholders = traceRows.map((_, i) => `?${i + 1}`).join(", ");
      const rows = this.db
        .query(`SELECT * FROM trace_spans WHERE trace_id IN (${placeholders}) ORDER BY id ASC`)
        .all(...traceRows.map((r) => r.trace_id)) as RawTraceSpanRow[];
      return rows.map(hydrateRow);
    }

    if (filter.day) {
      const rows = this.db
        .query("SELECT * FROM trace_spans WHERE utc_day = ?1 ORDER BY id ASC")
        .all(filter.day) as RawTraceSpanRow[];
      return rows.map(hydrateRow);
    }

    if (filter.fromDay || filter.toDay) {
      const clauses: string[] = [];
      const params: string[] = [];
      if (filter.fromDay) {
        clauses.push(`utc_day >= ?${params.length + 1}`);
        params.push(filter.fromDay);
      }
      if (filter.toDay) {
        clauses.push(`utc_day <= ?${params.length + 1}`);
        params.push(filter.toDay);
      }
      const rows = this.db
        .query(`SELECT * FROM trace_spans WHERE ${clauses.join(" AND ")} ORDER BY id ASC`)
        .all(...params) as RawTraceSpanRow[];
      return rows.map(hydrateRow);
    }

    const limit = Math.max(1, Math.min(500, filter.last ?? 10));
    const rootTraces = this.db
      .query(
        `SELECT trace_id, MAX(started_at) AS latest_at, MAX(id) AS latest_id
         FROM trace_spans
         GROUP BY trace_id
         ORDER BY latest_at DESC, latest_id DESC
         LIMIT ?1`,
      )
      .all(limit) as Array<{ trace_id: string }>;
    if (rootTraces.length === 0) return [];
    const placeholders = rootTraces.map((_, i) => `?${i + 1}`).join(", ");
    const rows = this.db
      .query(`SELECT * FROM trace_spans WHERE trace_id IN (${placeholders}) ORDER BY id ASC`)
      .all(...rootTraces.map((r) => r.trace_id)) as RawTraceSpanRow[];
    return rows.map(hydrateRow);
  }

  /**
   * Queries spans by exact span name (e.g. `policy.label.shadow`) with optional
   * UTC day / date-range and session filters.
   */
  querySpansByName(
    name: string,
    filter: {
      readonly day?: string;
      readonly fromDay?: string;
      readonly toDay?: string;
      readonly sessionId?: string;
    } = {},
  ): StoredTraceSpan[] {
    const clauses: string[] = ["name = ?1"];
    const params: string[] = [name];
    if (filter.sessionId) {
      clauses.push(`session_id = ?${params.length + 1}`);
      params.push(filter.sessionId);
    }
    if (filter.day) {
      clauses.push(`utc_day = ?${params.length + 1}`);
      params.push(filter.day);
    } else {
      if (filter.fromDay) {
        clauses.push(`utc_day >= ?${params.length + 1}`);
        params.push(filter.fromDay);
      }
      if (filter.toDay) {
        clauses.push(`utc_day <= ?${params.length + 1}`);
        params.push(filter.toDay);
      }
    }
    const rows = this.db
      .query(`SELECT * FROM trace_spans WHERE ${clauses.join(" AND ")} ORDER BY id ASC`)
      .all(...params) as RawTraceSpanRow[];
    return rows.map(hydrateRow);
  }

  /**
   * Backfills `run_id` onto spans in `traceId` that were opened before `run_start`
   * assigned a `runId` (such as `agent.live_voice.delegate` or early `beforeRequest` spans).
   */
  backfillRunIdForTrace(traceId: string, runId: string): void {
    const rows = this.db
      .query("SELECT id, attributes_json FROM trace_spans WHERE trace_id = ?1 AND run_id IS NULL")
      .all(traceId) as Array<{ id: number; attributes_json: string }>;
    if (rows.length === 0) return;
    const stmt = this.db.query(
      "UPDATE trace_spans SET run_id = ?1, attributes_json = ?2 WHERE id = ?3",
    );
    for (const row of rows) {
      let attrs: Record<string, AttributeValue> = {};
      try {
        attrs = JSON.parse(row.attributes_json) as Record<string, AttributeValue>;
      } catch {
        attrs = {};
      }
      attrs[AGENT_ATTRS.RUN_ID] = runId;
      stmt.run(runId, JSON.stringify(attrs), row.id);
    }
  }

  /**
   * Queries spans scoped strictly to `(sessionId, runId)`, including any untagged
   * (`run_id IS NULL`) ancestors/descendants in the same trace (such as Live Voice
   * delegation or compaction spans) while excluding spans belonging to other runs
   * (such as a parent main turn or child deep-worker run).
   */
  queryRunSpans(sessionId: string, runId: string): StoredTraceSpan[] {
    const directRows = this.db
      .query("SELECT * FROM trace_spans WHERE run_id = ?1 AND session_id = ?2 ORDER BY id ASC")
      .all(runId, sessionId) as RawTraceSpanRow[];
    if (directRows.length === 0) return [];

    const directSpans = directRows.map(hydrateRow);
    const traceIds = [...new Set(directSpans.map((s) => s.traceId))];
    const placeholders = traceIds.map((_, i) => `?${i + 1}`).join(", ");
    const allRows = this.db
      .query(`SELECT * FROM trace_spans WHERE trace_id IN (${placeholders}) ORDER BY id ASC`)
      .all(...traceIds) as RawTraceSpanRow[];
    const allSpans = allRows.map(hydrateRow);

    const bySpanId = new Map<string, StoredTraceSpan>();
    const childrenByParent = new Map<string, StoredTraceSpan[]>();
    for (const span of allSpans) {
      bySpanId.set(span.spanId, span);
      if (span.parentSpanId) {
        const list = childrenByParent.get(span.parentSpanId) ?? [];
        list.push(span);
        childrenByParent.set(span.parentSpanId, list);
      }
    }

    const includedIds = new Set<string>();
    const queue: StoredTraceSpan[] = [];
    for (const span of directSpans) {
      includedIds.add(span.spanId);
      queue.push(span);
    }

    // Walk up untagged ancestors in the same session (e.g. agent.live_voice.delegate).
    for (const span of directSpans) {
      let parentId = span.parentSpanId;
      while (parentId) {
        if (includedIds.has(parentId)) break;
        const parent = bySpanId.get(parentId);
        if (!parent) break;
        if (parent.runId !== null) break;
        if (parent.sessionId !== null && parent.sessionId !== sessionId) break;
        includedIds.add(parent.spanId);
        parentId = parent.parentSpanId;
      }
    }

    // Walk down untagged descendants in the same session (e.g. agent.compaction).
    while (queue.length > 0) {
      const current = queue.shift();
      if (!current) break;
      const children = childrenByParent.get(current.spanId);
      if (!children) continue;
      for (const child of children) {
        if (includedIds.has(child.spanId)) continue;
        if (child.runId !== null) continue;
        if (child.sessionId !== null && child.sessionId !== sessionId) continue;
        includedIds.add(child.spanId);
        queue.push(child);
      }
    }

    return allSpans.filter((span) => includedIds.has(span.spanId));
  }

  /** Returns true if any recorded span in `sessionId` touched a restricted host. */
  sessionTouchedRestrictedHost(sessionId: string): boolean {
    const row = this.db
      .query(
        `SELECT 1 AS hit FROM trace_spans
         WHERE session_id = ?1
           AND attributes_json LIKE '%"agent.restricted_host_touched":true%'
         LIMIT 1`,
      )
      .get(sessionId) as { hit: number } | null;
    return row !== null;
  }

  /** Upserts a UTC-day usage rollup into `spend_ledger`. */
  recordLedgerUsage(entry: SpendLedgerEntryInput): void {
    const nowMs = entry.nowMs ?? this.now();
    const utcDay = utcDayKey(nowMs);
    const caller = entry.caller.trim() || "main";
    const provider = entry.provider?.trim() ?? "";
    const model = entry.model?.trim() ?? "";
    const requests = Math.max(0, Math.trunc(entry.requests ?? 0));
    const inputTokens = Math.max(0, Math.trunc(entry.inputTokens ?? 0));
    const outputTokens = Math.max(0, Math.trunc(entry.outputTokens ?? 0));
    const cacheReadTokens = Math.max(0, Math.trunc(entry.cacheReadTokens ?? 0));
    const cacheWriteTokens = Math.max(0, Math.trunc(entry.cacheWriteTokens ?? 0));
    const reasoningTokens = Math.max(0, Math.trunc(entry.reasoningTokens ?? 0));
    const costUsd = Number.isFinite(entry.costUsd ?? 0) ? Math.max(0, entry.costUsd ?? 0) : 0;
    const durationSeconds = Number.isFinite(entry.durationSeconds ?? 0)
      ? Math.max(0, entry.durationSeconds ?? 0)
      : 0;

    this.db
      .query(
        `INSERT INTO spend_ledger (
          utc_day, caller, provider, model,
          requests, input_tokens, output_tokens,
          cache_read_tokens, cache_write_tokens, reasoning_tokens,
          cost_usd, duration_seconds, updated_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
        ON CONFLICT(utc_day, caller, provider, model) DO UPDATE SET
          requests = requests + excluded.requests,
          input_tokens = input_tokens + excluded.input_tokens,
          output_tokens = output_tokens + excluded.output_tokens,
          cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
          cache_write_tokens = cache_write_tokens + excluded.cache_write_tokens,
          reasoning_tokens = reasoning_tokens + excluded.reasoning_tokens,
          cost_usd = cost_usd + excluded.cost_usd,
          duration_seconds = duration_seconds + excluded.duration_seconds,
          updated_at = excluded.updated_at`,
      )
      .run(
        utcDay,
        caller,
        provider,
        model,
        requests,
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
        costUsd,
        durationSeconds,
        nowMs,
      );
  }

  /** Returns total USD recorded in `spend_ledger` for the given UTC day (default: today). */
  getDailySpendUsd(
    utcDay = utcDayKey(this.now()),
    filter?: {
      readonly caller?: string;
      readonly excludeCallers?: readonly string[];
    },
  ): number {
    if (filter?.caller) {
      const row = this.db
        .query(
          "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM spend_ledger WHERE utc_day = ?1 AND caller = ?2",
        )
        .get(utcDay, filter.caller) as { total: number } | null;
      return Number(row?.total ?? 0);
    }
    if (filter?.excludeCallers && filter.excludeCallers.length > 0) {
      const placeholders = filter.excludeCallers.map((_, i) => `?${i + 2}`).join(", ");
      const row = this.db
        .query(
          `SELECT COALESCE(SUM(cost_usd), 0) AS total FROM spend_ledger WHERE utc_day = ?1 AND caller NOT IN (${placeholders})`,
        )
        .get(utcDay, ...filter.excludeCallers) as { total: number } | null;
      return Number(row?.total ?? 0);
    }
    const row = this.db
      .query("SELECT COALESCE(SUM(cost_usd), 0) AS total FROM spend_ledger WHERE utc_day = ?1")
      .get(utcDay) as { total: number } | null;
    return Number(row?.total ?? 0);
  }

  /** Reads aggregated spend, tokens, and prompt-cache hit ratio from `spend_ledger`. */
  getSpendLedgerSummary(nowMs = this.now()): SpendLedgerSummary {
    const todayUtcDay = utcDayKey(nowMs);

    const todayRow = this.db
      .query(
        `SELECT
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens
         FROM spend_ledger
         WHERE utc_day = ?1`,
      )
      .get(todayUtcDay) as {
      cost_usd: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      reasoning_tokens: number;
    } | null;

    const totalRow = this.db
      .query(
        `SELECT
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens
         FROM spend_ledger`,
      )
      .get() as {
      cost_usd: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      reasoning_tokens: number;
    } | null;

    const callerRows = this.db
      .query(
        `SELECT
          caller AS key,
          COALESCE(SUM(requests), 0) AS requests,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          COALESCE(SUM(duration_seconds), 0) AS duration_seconds
         FROM spend_ledger
         GROUP BY caller
         ORDER BY cost_usd DESC, input_tokens DESC, key ASC`,
      )
      .all() as Array<{
      key: string;
      requests: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      reasoning_tokens: number;
      cost_usd: number;
      duration_seconds: number;
    }>;

    const modelRows = this.db
      .query(
        `SELECT
          CASE
            WHEN provider != '' AND model != '' THEN provider || '/' || model
            WHEN model != '' THEN model
            ELSE provider
          END AS key,
          COALESCE(SUM(requests), 0) AS requests,
          COALESCE(SUM(input_tokens), 0) AS input_tokens,
          COALESCE(SUM(output_tokens), 0) AS output_tokens,
          COALESCE(SUM(cache_read_tokens), 0) AS cache_read_tokens,
          COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
          COALESCE(SUM(reasoning_tokens), 0) AS reasoning_tokens,
          COALESCE(SUM(cost_usd), 0) AS cost_usd,
          COALESCE(SUM(duration_seconds), 0) AS duration_seconds
         FROM spend_ledger
         WHERE provider != '' OR model != ''
         GROUP BY key
         ORDER BY cost_usd DESC, input_tokens DESC, key ASC`,
      )
      .all() as Array<{
      key: string;
      requests: number;
      input_tokens: number;
      output_tokens: number;
      cache_read_tokens: number;
      cache_write_tokens: number;
      reasoning_tokens: number;
      cost_usd: number;
      duration_seconds: number;
    }>;

    const mapBucket = (row: (typeof callerRows)[number]): SpendLedgerBucketSummary => {
      const inputTokens = Number(row.input_tokens ?? 0);
      const outputTokens = Number(row.output_tokens ?? 0);
      const cacheReadTokens = Number(row.cache_read_tokens ?? 0);
      const cacheWriteTokens = Number(row.cache_write_tokens ?? 0);
      const reasoningTokens = Number(row.reasoning_tokens ?? 0);
      return {
        key: row.key,
        requests: Number(row.requests ?? 0),
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        reasoningTokens,
        costUsd: Number(row.cost_usd ?? 0),
        durationSeconds: Number(row.duration_seconds ?? 0),
        cacheHitRatio: computeCacheHitRatio(inputTokens, cacheReadTokens, cacheWriteTokens),
      };
    };

    const tIn = Number(todayRow?.input_tokens ?? 0);
    const tCr = Number(todayRow?.cache_read_tokens ?? 0);
    const tCw = Number(todayRow?.cache_write_tokens ?? 0);

    const aIn = Number(totalRow?.input_tokens ?? 0);
    const aCr = Number(totalRow?.cache_read_tokens ?? 0);
    const aCw = Number(totalRow?.cache_write_tokens ?? 0);

    return {
      todayUtcDay,
      todayCostUsd: Number(todayRow?.cost_usd ?? 0),
      totalCostUsd: Number(totalRow?.cost_usd ?? 0),
      todayTokens: {
        input: tIn,
        output: Number(todayRow?.output_tokens ?? 0),
        cacheRead: tCr,
        cacheWrite: tCw,
        reasoning: Number(todayRow?.reasoning_tokens ?? 0),
        cacheHitRatio: computeCacheHitRatio(tIn, tCr, tCw),
      },
      totalTokens: {
        input: aIn,
        output: Number(totalRow?.output_tokens ?? 0),
        cacheRead: aCr,
        cacheWrite: aCw,
        reasoning: Number(totalRow?.reasoning_tokens ?? 0),
        cacheHitRatio: computeCacheHitRatio(aIn, aCr, aCw),
      },
      byCaller: callerRows.map(mapBucket),
      byModel: modelRows.map(mapBucket),
    };
  }

  /**
   * Enforces configured retention bounds (days and max rows) on both `trace_spans`
   * and `spend_ledger`. Intended to run on startup and daily.
   */
  pruneRetention(
    policy: TelemetryRetentionPolicy,
    nowMs = this.now(),
  ): { deletedSpans: number; deletedLedgerRows: number } {
    const retentionDays = Math.max(1, Math.trunc(policy.retention_days));
    const maxSpans = Math.max(1, Math.trunc(policy.max_spans));
    const maxLedgerRows = Math.max(1, Math.trunc(policy.max_ledger_rows));

    const cutoffMs = nowMs - retentionDays * 86_400_000;
    const cutoffDay = utcDayKey(cutoffMs);

    let deletedSpans = 0;
    let deletedLedgerRows = 0;

    this.db.transaction(() => {
      // 1. Prune trace_spans by age
      const delSpansAge = this.db
        .query("DELETE FROM trace_spans WHERE started_at < ?1 OR utc_day < ?2")
        .run(cutoffMs, cutoffDay);
      deletedSpans += delSpansAge.changes;

      // 2. Prune trace_spans by max row cap (oldest first)
      const spanCountRow = this.db.query("SELECT COUNT(*) AS cnt FROM trace_spans").get() as {
        cnt: number;
      } | null;
      const spanCount = Number(spanCountRow?.cnt ?? 0);
      if (spanCount > maxSpans) {
        const overflow = spanCount - maxSpans;
        const delSpansCap = this.db
          .query(
            `DELETE FROM trace_spans WHERE id IN (
              SELECT id FROM trace_spans ORDER BY started_at ASC, id ASC LIMIT ?1
            )`,
          )
          .run(overflow);
        deletedSpans += delSpansCap.changes;
      }

      // 3. Prune spend_ledger by age
      const delLedgerAge = this.db
        .query("DELETE FROM spend_ledger WHERE utc_day < ?1")
        .run(cutoffDay);
      deletedLedgerRows += delLedgerAge.changes;

      // 4. Prune spend_ledger by max row cap (oldest first)
      const ledgerCountRow = this.db.query("SELECT COUNT(*) AS cnt FROM spend_ledger").get() as {
        cnt: number;
      } | null;
      const ledgerCount = Number(ledgerCountRow?.cnt ?? 0);
      if (ledgerCount > maxLedgerRows) {
        const overflow = ledgerCount - maxLedgerRows;
        const delLedgerCap = this.db
          .query(
            `DELETE FROM spend_ledger WHERE rowid IN (
              SELECT rowid FROM spend_ledger ORDER BY utc_day ASC, updated_at ASC LIMIT ?1
            )`,
          )
          .run(overflow);
        deletedLedgerRows += delLedgerCap.changes;
      }
    })();

    return { deletedSpans, deletedLedgerRows };
  }
}
