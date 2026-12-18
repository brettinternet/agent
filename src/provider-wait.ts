import type { Database } from "bun:sqlite";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  Context,
  Model,
  Models,
  SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import type { ProviderWaitConfig } from "./config.ts";
import type { SessionEventBus } from "./events/bus.ts";
import {
  DEFAULT_SESSION_ID,
  type RunTrigger,
  type RunWaitKind,
  type RunWaitState,
  type SessionEvent,
} from "./events/types.ts";

const MAX_TIMER_DELAY_MS = 2_147_483_647;
const MAX_REASON_CHARS = 500;

const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  "openai-codex": "OpenAI Codex",
  openrouter: "OpenRouter",
  google: "Google",
  faux: "Faux",
};

const NON_WAITABLE_AUTH_PATTERN =
  /\b(401|403|unauthorized|invalid[_\s-]?api[_\s-]?key|authentication[_\s-]?(?:error|failed|required)|permission[_\s-]?denied|invalid[_\s-]?auth|signed out|not authenticated)\b/i;

const QUOTA_RESET_PATTERN =
  /(subscription_sharing_usage_limit_exceeded|GoUsageLimitError|FreeUsageLimitError|insufficient_quota|quota[\s_-]*exceeded|quota[\s_-]*limit|usage[\s_-]*limit|monthly[\s_-]*usage[\s_-]*limit|weekly[\s_-]*limit|daily[\s_-]*limit|plan[\s_-]*limit|spend[\s_-]*limit|out of budget|billing[\s_-]*limit|subscription.*limit|5-hour.*limit|session[\s_-]*limit.*reset)/i;

const RATE_LIMIT_PATTERN =
  /(\b429\b|rate[\s_-]*limit|too many requests|requests? per (?:minute|second|hour)|tokens? per (?:minute|second|hour)|ResourceExhausted|throttl)/i;

const NON_WAITABLE_CLIENT_PATTERN =
  /\b(400|404|422|invalid_request_error|model_not_found|bad request)\b/i;

export interface ClassifiedProviderWait {
  readonly kind: RunWaitKind;
  readonly provider: string;
  readonly pool?: string;
  readonly reason: string;
  readonly resetAtMs?: number;
  readonly retryNow: boolean;
}

export interface ProviderWaitNotifyEvent {
  readonly wait: RunWaitState;
  readonly runId?: string;
  readonly trigger: RunTrigger;
  readonly message: string;
  readonly wakeAtMs: number;
}

export interface ActiveRunLookup {
  readonly sessionId: string;
  readonly runId: string;
  readonly trigger: RunTrigger;
}

export interface ProviderWaitControllerOptions {
  readonly db: Database;
  readonly bus: SessionEventBus;
  readonly config: ProviderWaitConfig;
  readonly sessionId?: string;
  readonly now?: () => number;
  readonly isClosing?: () => boolean;
  readonly getActiveRun?: () => ActiveRunLookup | undefined;
  readonly onWaitNotify?: (event: ProviderWaitNotifyEvent) => void | Promise<void>;
}

interface PersistedWaitRow {
  wait_key: string;
  session_id: string;
  model_key: string;
  kind: string;
  provider: string;
  pool: string | null;
  reason: string;
  reset_at: string | null;
  wake_at_ms: number;
  attempt: number;
  max_attempts: number | null;
  retry_now: number;
  run_id: string | null;
  trigger: string | null;
  notified: number;
  started_at: number;
  updated_at: number;
}

interface ActiveWaitEntry {
  waitKey: string;
  sessionId: string;
  modelKey: string;
  runId?: string;
  trigger: RunTrigger;
  wait: RunWaitState;
  wakeAtMs: number;
  episodeStartedAtMs: number;
  notified: boolean;
  wake: (action: "retry" | "timer" | "abort") => void;
}

export function formatProviderLabel(provider: string): string {
  const normalized = provider.trim().toLowerCase();
  return PROVIDER_LABELS[normalized] ?? provider.trim();
}

function sanitizeReason(raw: string): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= MAX_REASON_CHARS) return collapsed;
  return `${collapsed.slice(0, MAX_REASON_CHARS - 1).trimEnd()}…`;
}

function inferWaitPool(raw: string): string | undefined {
  if (/tokens?\s+per\s+minute|\btpm\b/i.test(raw)) return "tokens_per_minute";
  if (/requests?\s+per\s+minute|\brpm\b/i.test(raw)) return "requests_per_minute";
  if (/requests?\s+per\s+day|\brpd\b|daily/i.test(raw)) return "daily_quota";
  if (/weekly/i.test(raw)) return "weekly_quota";
  if (/monthly/i.test(raw)) return "monthly_quota";
  return undefined;
}

function parseDurationTokensMs(fragment: string): number | undefined {
  const tokenRe =
    /(\d+(?:\.\d+)?)\s*(milliseconds?|millis?|ms|seconds?|secs?|sec|s|minutes?|mins?|min|m|hours?|hrs?|hr|h|days?|d)\b/gi;
  let totalMs = 0;
  let matched = false;
  for (const match of fragment.matchAll(tokenRe)) {
    const value = Number(match[1]);
    const unit = (match[2] ?? "").toLowerCase();
    if (!Number.isFinite(value) || value < 0) continue;
    matched = true;
    if (unit === "ms" || unit.startsWith("milli")) {
      totalMs += value;
    } else if (unit === "s" || unit.startsWith("sec")) {
      totalMs += value * 1_000;
    } else if (unit === "m" || unit.startsWith("min")) {
      totalMs += value * 60_000;
    } else if (unit === "h" || unit.startsWith("hr") || unit.startsWith("hour")) {
      totalMs += value * 3_600_000;
    } else if (unit === "d" || unit.startsWith("day")) {
      totalMs += value * 86_400_000;
    }
  }
  return matched && totalMs > 0 ? Math.round(totalMs) : undefined;
}

/**
 * Extracts a future reset timestamp (epoch ms) from a provider error message when reported.
 * Returns `undefined` when no valid future reset time is present.
 */
export function parseResetAtMs(
  errorMessage: string,
  nowMs: number,
  maxWaitMs = 7 * 24 * 3_600_000,
): number | undefined {
  const accept = (candidateMs: number): number | undefined => {
    if (!Number.isFinite(candidateMs)) return undefined;
    const delta = candidateMs - nowMs;
    if (delta <= 0 || delta > maxWaitMs) return undefined;
    return Math.round(candidateMs);
  };

  // 1. ISO-8601 timestamp (e.g. "resets at 2026-12-18T00:00:00Z")
  const isoMatch = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2}))\b/.exec(
    errorMessage,
  );
  if (isoMatch?.[1]) {
    const parsed = Date.parse(isoMatch[1]);
    const accepted = accept(parsed);
    if (accepted !== undefined) return accepted;
  }

  // 2. Retry-After HTTP-date (e.g. "Retry-After: Thu, 18 Dec 2026 00:00:00 GMT")
  const httpDateMatch =
    /retry[-_\s]?after\s*[:=]\s*([A-Za-z]{3},\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT)/i.exec(
      errorMessage,
    );
  if (httpDateMatch?.[1]) {
    const parsed = Date.parse(httpDateMatch[1]);
    const accepted = accept(parsed);
    if (accepted !== undefined) return accepted;
  }

  // 3. Explicit millisecond retry field (e.g. "retry_after_ms: 500")
  const retryAfterMsMatch = /retry[-_\s]?after[-_\s]?ms\s*[:=]\s*(\d+(?:\.\d+)?)\b/i.exec(
    errorMessage,
  );
  if (retryAfterMsMatch?.[1]) {
    const ms = Number(retryAfterMsMatch[1]);
    const accepted = accept(nowMs + ms);
    if (accepted !== undefined) return accepted;
  }

  // 4. Retry-After numeric seconds (e.g. "Retry-After: 45")
  const retryAfterSecMatch =
    /retry[-_\s]?after\s*[:=]\s*(\d+(?:\.\d+)?)\b(?!\s*(?:ms|milli|m(?:in)?|h(?:our|r)?|d(?:ay)?))/i.exec(
      errorMessage,
    );
  if (retryAfterSecMatch?.[1]) {
    const seconds = Number(retryAfterSecMatch[1]);
    const accepted = accept(nowMs + seconds * 1_000);
    if (accepted !== undefined) return accepted;
  }

  // 5. Unix epoch seconds or milliseconds in rate-limit reset fields
  const epochMatch =
    /(?:x-ratelimit-reset(?:-(?:requests|tokens))?|resets?_at|reset_time|ratelimit-reset)\s*[:=]\s*(\d{10,13})\b/i.exec(
      errorMessage,
    );
  if (epochMatch?.[1]) {
    const rawEpoch = Number(epochMatch[1]);
    const epochMs = epochMatch[1].length >= 13 ? rawEpoch : rawEpoch * 1_000;
    const accepted = accept(epochMs);
    if (accepted !== undefined) return accepted;
  }

  // 6. Relative duration after cue ("resets in 2h 15m", "retry in 30s", "try again in 1m 30s", "wait 500ms")
  const cueRe =
    /(?:resets?\s+in|retry\s+(?:again\s+)?(?:in|after)|try\s+again\s+(?:in|after)|available\s+in|wait(?:\s+for)?|retry[-_\s]?after\s*[:=]?)\s+([^.;,\n]{1,64})/gi;
  for (const match of errorMessage.matchAll(cueRe)) {
    const fragment = match[1];
    if (!fragment) continue;
    const durationMs = parseDurationTokensMs(fragment);
    if (durationMs !== undefined) {
      const accepted = accept(nowMs + durationMs);
      if (accepted !== undefined) return accepted;
    }
  }

  return undefined;
}

/**
 * Classifies an errored `AssistantMessage` into a UNH-69 provider wait state, or returns
 * `null` when the error should fail fast (or be handled by overflow compaction).
 */
export function classifyProviderWaitError(
  message: AssistantMessage,
  nowMs: number,
  maxWaitMs = 24 * 3_600_000,
): ClassifiedProviderWait | null {
  if (message.stopReason !== "error") return null;
  if (isContextOverflow(message)) return null;

  const raw = (message.errorMessage ?? "").trim();
  if (!raw) return null;
  if (NON_WAITABLE_AUTH_PATTERN.test(raw)) return null;

  const provider = formatProviderLabel(message.provider);
  const resetAtMs = parseResetAtMs(raw, nowMs, maxWaitMs);
  const pool = inferWaitPool(raw);

  if (QUOTA_RESET_PATTERN.test(raw)) {
    return {
      kind: "quota_reset",
      provider,
      ...(pool ? { pool } : {}),
      reason: sanitizeReason(raw),
      ...(resetAtMs !== undefined ? { resetAtMs } : {}),
      retryNow: resetAtMs === undefined,
    };
  }

  if (RATE_LIMIT_PATTERN.test(raw)) {
    return {
      kind: "rate_limit",
      provider,
      ...(pool ? { pool } : {}),
      reason: sanitizeReason(raw),
      ...(resetAtMs !== undefined ? { resetAtMs } : {}),
      retryNow: true,
    };
  }

  if (NON_WAITABLE_CLIENT_PATTERN.test(raw)) return null;

  if (isRetryableAssistantError(message)) {
    return {
      kind: "retry_backoff",
      provider,
      ...(pool ? { pool } : {}),
      reason: sanitizeReason(raw),
      ...(resetAtMs !== undefined ? { resetAtMs } : {}),
      retryNow: true,
    };
  }

  return null;
}

function waitKindLabel(kind: RunWaitKind): string {
  switch (kind) {
    case "rate_limit":
      return "rate limit";
    case "quota_reset":
      return "quota reset";
    case "retry_backoff":
      return "transient provider error";
  }
}

function formatDurationShort(ms: number): string {
  if (ms <= 0) return "now";
  if (ms < 60_000) return `${Math.max(1, Math.ceil(ms / 1_000))}s`;
  if (ms < 3_600_000) return `${Math.ceil(ms / 60_000)}m`;
  const hours = Math.floor(ms / 3_600_000);
  const mins = Math.ceil((ms % 3_600_000) / 60_000);
  return mins > 0 && mins < 60 ? `${hours}h ${mins}m` : `${hours + (mins >= 60 ? 1 : 0)}h`;
}

export function formatProviderWaitNotification(wait: RunWaitState, nowMs = Date.now()): string {
  const provider = wait.provider ?? "Provider";
  const label = waitKindLabel(wait.kind);
  if (wait.resetAt) {
    const resetMs = Date.parse(wait.resetAt);
    const remaining = Number.isFinite(resetMs)
      ? ` (in ${formatDurationShort(resetMs - nowMs)})`
      : "";
    return `Waiting on ${provider} ${label} — resumes at ${wait.resetAt}${remaining}. Use /stop to cancel.`;
  }
  return `Waiting on ${provider} ${label} — retrying automatically. Use /stop to cancel.`;
}

function createAbortedAssistantMessage(model: Model<string>, nowMs: number): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "aborted",
    errorMessage: "Request was aborted.",
    timestamp: nowMs,
  };
}

function rowToWaitState(row: PersistedWaitRow): RunWaitState {
  const kind: RunWaitKind =
    row.kind === "quota_reset" || row.kind === "retry_backoff" ? row.kind : "rate_limit";
  return {
    kind,
    provider: row.provider,
    ...(row.pool ? { pool: row.pool } : {}),
    reason: row.reason,
    ...(row.reset_at ? { resetAt: row.reset_at } : {}),
    attempt: row.attempt,
    ...(row.max_attempts !== null ? { maxAttempts: row.max_attempts } : {}),
    retryNow: row.retry_now === 1,
  };
}

/**
 * Durable provider-wait controller that intercepts rate-limit, quota-reset, and transient
 * provider errors on `Models.streamSimple`, persists wait state in SQLite across restarts,
 * emits non-durable UNH-69 `run.wait.updated` events on `SessionEventBus`, honors `Stop`
 * and `retry_now`, and notifies callers according to interactive vs proactive thresholds.
 */
export class ProviderWaitController {
  private readonly db: Database;
  private readonly bus: SessionEventBus;
  private readonly config: ProviderWaitConfig;
  private readonly sessionId: string;
  private readonly now: () => number;
  private readonly isClosing: () => boolean;
  private readonly getActiveRun?: () => ActiveRunLookup | undefined;
  private readonly onWaitNotify?: (event: ProviderWaitNotifyEvent) => void | Promise<void>;

  private readonly activeWaits = new Map<string, ActiveWaitEntry>();
  private readonly unsubscribeBus: () => void;

  constructor(options: ProviderWaitControllerOptions) {
    this.db = options.db;
    this.bus = options.bus;
    this.config = options.config;
    this.sessionId = options.sessionId ?? DEFAULT_SESSION_ID;
    this.now = options.now ?? Date.now;
    this.isClosing = options.isClosing ?? (() => false);
    this.getActiveRun = options.getActiveRun;
    this.onWaitNotify = options.onWaitNotify;
    this.initSchema();

    // If a fast provider errors before `watchEvents` delivers `run_start`, bind the runId
    // and sessionId as soon as `run.started` lands on the event bus so `run.wait.updated` is never lost.
    this.unsubscribeBus = this.bus.subscribe((event: SessionEvent) => {
      if (event.kind !== "durable" || event.data.type !== "run.started") return;
      for (const entry of this.activeWaits.values()) {
        if (entry.runId === undefined) {
          entry.sessionId = event.sessionId;
          entry.runId = event.data.runId;
          entry.trigger = event.data.trigger;
          const nowNotified = this.maybeNotify(
            entry.wait,
            entry.runId,
            entry.trigger,
            entry.wakeAtMs,
            entry.episodeStartedAtMs,
            entry.notified,
          );
          entry.notified = nowNotified;
          this.db
            .prepare(
              `UPDATE provider_waits
               SET session_id = ?, run_id = ?, trigger = ?, notified = ?, updated_at = ?
               WHERE wait_key = ?`,
            )
            .run(
              entry.sessionId,
              entry.runId,
              entry.trigger,
              nowNotified ? 1 : 0,
              this.now(),
              entry.waitKey,
            );
          this.emitWaitUpdate(entry.sessionId, entry.runId, entry.wait);
          break;
        }
      }
    });
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS provider_waits (
        wait_key TEXT PRIMARY KEY,
        session_id TEXT NOT NULL DEFAULT 'main',
        model_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        provider TEXT NOT NULL,
        pool TEXT,
        reason TEXT NOT NULL,
        reset_at TEXT,
        wake_at_ms INTEGER NOT NULL,
        attempt INTEGER NOT NULL,
        max_attempts INTEGER,
        retry_now INTEGER NOT NULL,
        run_id TEXT,
        trigger TEXT,
        notified INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_provider_waits_model_key
        ON provider_waits (model_key, wake_at_ms);
    `);

    const cols = this.db.prepare("PRAGMA table_info(provider_waits)").all() as Array<{
      name: string;
    }>;
    if (!cols.some((c) => c.name === "session_id")) {
      this.db.exec("ALTER TABLE provider_waits ADD COLUMN session_id TEXT NOT NULL DEFAULT 'main'");
    }
  }

  dispose(): void {
    this.unsubscribeBus();
    for (const entry of this.activeWaits.values()) {
      entry.wake("abort");
    }
    this.activeWaits.clear();
  }

  /** Returns the currently active provider wait (optionally scoped to `sessionId`), or `null`. */
  getActiveWait(sessionId?: string): RunWaitState | null {
    for (const entry of this.activeWaits.values()) {
      if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
      if (entry.runId !== undefined) return { ...entry.wait };
    }
    for (const entry of this.activeWaits.values()) {
      if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
      return { ...entry.wait };
    }

    // Fallback to persisted unexpired wait during startup before the resumed task re-enters sleep.
    const row = (
      sessionId !== undefined
        ? this.db
            .prepare(
              `SELECT * FROM provider_waits
               WHERE session_id = ? AND wake_at_ms > ?
               ORDER BY updated_at DESC
               LIMIT 1`,
            )
            .get(sessionId, this.now())
        : this.db
            .prepare(
              `SELECT * FROM provider_waits
               WHERE wake_at_ms > ?
               ORDER BY updated_at DESC
               LIMIT 1`,
            )
            .get(this.now())
    ) as PersistedWaitRow | null;
    return row ? rowToWaitState(row) : null;
  }

  /** Returns the active provider wait for a specific `runId`, or `null`. */
  getActiveWaitForRun(runId: string): RunWaitState | null {
    for (const entry of this.activeWaits.values()) {
      if (entry.runId === runId) return { ...entry.wait };
    }
    const row = this.db
      .prepare(
        `SELECT * FROM provider_waits
         WHERE run_id = ? AND wake_at_ms > ?
         LIMIT 1`,
      )
      .get(runId, this.now()) as PersistedWaitRow | null;
    return row ? rowToWaitState(row) : null;
  }

  /** Returns all active wait entries with their `sessionId` and `runId` (used to hydrate channels on startup). */
  getActiveWaitEntries(): ReadonlyArray<{
    sessionId: string;
    runId?: string;
    wait: RunWaitState;
  }> {
    const out: Array<{ sessionId: string; runId?: string; wait: RunWaitState }> = [];
    for (const entry of this.activeWaits.values()) {
      out.push({
        sessionId: entry.sessionId,
        ...(entry.runId ? { runId: entry.runId } : {}),
        wait: { ...entry.wait },
      });
    }
    if (out.length > 0) return out;
    const rows = this.db
      .prepare("SELECT * FROM provider_waits WHERE wake_at_ms > ? ORDER BY updated_at DESC")
      .all(this.now()) as PersistedWaitRow[];
    for (const row of rows) {
      out.push({
        sessionId: row.session_id || this.sessionId,
        ...(row.run_id ? { runId: row.run_id } : {}),
        wait: rowToWaitState(row),
      });
    }
    return out;
  }

  /**
   * Triggers an immediate early retry when an active wait allows `retry_now`.
   * Returns `true` if a waiting attempt was woken, `false` otherwise.
   */
  retryNow(runId?: string, sessionId?: string): boolean {
    let target: ActiveWaitEntry | undefined;
    if (runId !== undefined) {
      for (const entry of this.activeWaits.values()) {
        if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
        if (entry.runId === runId) {
          target = entry;
          break;
        }
      }
    } else {
      for (const entry of this.activeWaits.values()) {
        if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
        if (entry.runId !== undefined) {
          target = entry;
          break;
        }
      }
      if (!target) {
        for (const entry of this.activeWaits.values()) {
          if (sessionId !== undefined && entry.sessionId !== sessionId) continue;
          target = entry;
          break;
        }
      }
    }

    if (target?.wait.retryNow !== true) {
      return false;
    }
    target.wake("retry");
    return true;
  }

  private emitWaitUpdate(
    sessionId: string,
    runId: string | undefined,
    wait: RunWaitState | null,
  ): void {
    if (!runId) return;
    this.bus.emitLive(
      {
        type: "run.wait.updated",
        runId,
        wait,
      },
      sessionId,
    );
  }

  private loadPersistedWait(waitKey: string, modelKey: string): PersistedWaitRow | null {
    const byKey = this.db
      .prepare("SELECT * FROM provider_waits WHERE wait_key = ?")
      .get(waitKey) as PersistedWaitRow | null;
    if (byKey) return byKey;

    return this.db
      .prepare(
        `SELECT * FROM provider_waits
         WHERE model_key = ?
         ORDER BY updated_at DESC
         LIMIT 1`,
      )
      .get(modelKey) as PersistedWaitRow | null;
  }

  private upsertPersistedWait(row: PersistedWaitRow): void {
    this.db
      .prepare(
        `INSERT INTO provider_waits (
          wait_key, session_id, model_key, kind, provider, pool, reason, reset_at,
          wake_at_ms, attempt, max_attempts, retry_now, run_id, trigger,
          notified, started_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(wait_key) DO UPDATE SET
          session_id = excluded.session_id,
          model_key = excluded.model_key,
          kind = excluded.kind,
          provider = excluded.provider,
          pool = excluded.pool,
          reason = excluded.reason,
          reset_at = excluded.reset_at,
          wake_at_ms = excluded.wake_at_ms,
          attempt = excluded.attempt,
          max_attempts = excluded.max_attempts,
          retry_now = excluded.retry_now,
          run_id = excluded.run_id,
          trigger = excluded.trigger,
          notified = excluded.notified,
          started_at = excluded.started_at,
          updated_at = excluded.updated_at`,
      )
      .run(
        row.wait_key,
        row.session_id,
        row.model_key,
        row.kind,
        row.provider,
        row.pool,
        row.reason,
        row.reset_at,
        row.wake_at_ms,
        row.attempt,
        row.max_attempts,
        row.retry_now,
        row.run_id,
        row.trigger,
        row.notified,
        row.started_at,
        row.updated_at,
      );
  }

  private deletePersistedWait(waitKey: string): void {
    this.db.prepare("DELETE FROM provider_waits WHERE wait_key = ?").run(waitKey);
  }

  private maybeNotify(
    wait: RunWaitState,
    runId: string | undefined,
    trigger: RunTrigger,
    wakeAtMs: number,
    episodeStartedAtMs: number,
    alreadyNotified: boolean,
  ): boolean {
    if (alreadyNotified || !this.onWaitNotify) return alreadyNotified;
    const isInteractive = trigger === "user";
    const totalWaitMs = Math.max(0, wakeAtMs - episodeStartedAtMs);
    if (!isInteractive && totalWaitMs < this.config.proactive_notify_threshold_ms) {
      return false;
    }
    const event: ProviderWaitNotifyEvent = {
      wait: { ...wait },
      ...(runId ? { runId } : {}),
      trigger,
      message: formatProviderWaitNotification(wait, this.now()),
      wakeAtMs,
    };
    void Promise.resolve(this.onWaitNotify(event)).catch(() => {});
    return true;
  }

  private sleepUntil(
    wakeAtMs: number,
    signal: AbortSignal | undefined,
    onRegisterWake: (wake: (action: "retry" | "timer" | "abort") => void) => void,
  ): Promise<"retry" | "timer" | "abort"> {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve("abort");
        return;
      }

      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;

      const finish = (action: "retry" | "timer" | "abort") => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(action);
      };

      const onAbort = () => finish("abort");
      signal?.addEventListener("abort", onAbort, { once: true });
      onRegisterWake(finish);

      const schedule = () => {
        if (settled) return;
        const remaining = wakeAtMs - this.now();
        if (remaining <= 0) {
          finish("timer");
          return;
        }
        timer = setTimeout(schedule, Math.min(remaining, MAX_TIMER_DELAY_MS));
      };

      schedule();
    });
  }

  /**
   * Wraps a `Models` instance so `streamSimple` and `completeSimple` transparently wait
   * through rate limits, quota resets, and transient provider errors.
   */
  wrapModels(inner: Models): Models {
    const wrappedStreamSimple = (
      model: Model<string>,
      context: Context,
      options?: SimpleStreamOptions,
    ): AssistantMessageEventStream => {
      if (!this.config.enabled) {
        return inner.streamSimple(model, context, options);
      }

      const outer = new AssistantMessageEventStream();
      void this.runStreamWithWait(inner, model, context, options, outer);
      return outer;
    };

    return new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "streamSimple") {
          return wrappedStreamSimple;
        }
        if (prop === "completeSimple") {
          return (model: Model<string>, context: Context, options?: SimpleStreamOptions) =>
            wrappedStreamSimple(model, context, options).result();
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }

  private async runStreamWithWait(
    inner: Models,
    model: Model<string>,
    context: Context,
    options: SimpleStreamOptions | undefined,
    outer: AssistantMessageEventStream,
  ): Promise<void> {
    const modelKey = `${model.provider}/${model.id}`;
    const activeRun = this.getActiveRun?.();
    let sessionId = activeRun?.sessionId ?? this.sessionId;
    let runId = activeRun?.runId;
    let trigger: RunTrigger = activeRun?.trigger ?? "schedule";
    let waitKey = runId ? `run:${runId}` : `model:${modelKey}`;
    let attempt = 0;
    let episodeStartedAtMs = this.now();
    let notified = false;

    try {
      // Check for a persisted unexpired wait from before a restart.
      const persisted = this.loadPersistedWait(waitKey, modelKey);
      if (persisted) {
        waitKey = persisted.wait_key;
        if (persisted.session_id) sessionId = persisted.session_id;
        if (!runId && persisted.run_id) runId = persisted.run_id;
        if (persisted.trigger === "user" || persisted.trigger === "event") {
          trigger = persisted.trigger;
        }
        attempt = persisted.attempt;
        episodeStartedAtMs = persisted.started_at;
        notified = persisted.notified === 1;

        if (persisted.wake_at_ms > this.now()) {
          const waitState = rowToWaitState(persisted);
          let wakeFn: (action: "retry" | "timer" | "abort") => void = () => {};
          const entry: ActiveWaitEntry = {
            waitKey,
            sessionId,
            modelKey,
            ...(runId ? { runId } : {}),
            trigger,
            wait: waitState,
            wakeAtMs: persisted.wake_at_ms,
            episodeStartedAtMs,
            notified,
            wake: (action) => wakeFn(action),
          };
          this.activeWaits.set(waitKey, entry);
          this.emitWaitUpdate(entry.sessionId, entry.runId, waitState);

          const outcome = await this.sleepUntil(persisted.wake_at_ms, options?.signal, (fn) => {
            wakeFn = fn;
          });

          const currentSessionId = entry.sessionId;
          const currentRunId = entry.runId ?? runId;
          this.activeWaits.delete(waitKey);

          if (outcome === "abort") {
            if (!this.isClosing()) {
              this.deletePersistedWait(waitKey);
              this.emitWaitUpdate(currentSessionId, currentRunId, null);
            }
            const aborted = createAbortedAssistantMessage(model, this.now());
            outer.push({ type: "error", reason: "aborted", error: aborted });
            outer.end(aborted);
            return;
          }

          this.deletePersistedWait(waitKey);
          this.emitWaitUpdate(currentSessionId, currentRunId, null);
        } else {
          this.deletePersistedWait(waitKey);
        }
      }

      for (;;) {
        if (options?.signal?.aborted) {
          const aborted = createAbortedAssistantMessage(model, this.now());
          outer.push({ type: "error", reason: "aborted", error: aborted });
          outer.end(aborted);
          return;
        }

        const innerStream = inner.streamSimple(model, context, options);
        let pendingStart: AssistantMessageEvent | null = null;
        let errorEvent: Extract<AssistantMessageEvent, { type: "error" }> | null = null;
        let doneForwarded = false;

        for await (const event of innerStream) {
          if (event.type === "start") {
            pendingStart = event;
            continue;
          }
          if (event.type === "error") {
            errorEvent = event;
            break;
          }
          if (pendingStart) {
            outer.push(pendingStart);
            pendingStart = null;
          }
          outer.push(event);
          if (event.type === "done") {
            doneForwarded = true;
          }
        }

        const result = await innerStream.result();

        if (doneForwarded || (errorEvent === null && result.stopReason !== "error")) {
          if (pendingStart) {
            outer.push(pendingStart);
            pendingStart = null;
          }
          outer.end(result);
          return;
        }

        const errorMessage = errorEvent?.error ?? result;

        // Aborts and non-waitable errors pass straight through.
        if (options?.signal?.aborted || errorMessage.stopReason === "aborted") {
          outer.push(errorEvent ?? { type: "error", reason: "aborted", error: errorMessage });
          outer.end(errorMessage);
          return;
        }

        const nowMs = this.now();
        const classified = classifyProviderWaitError(errorMessage, nowMs, this.config.max_wait_ms);
        if (!classified) {
          if (pendingStart) outer.push(pendingStart);
          outer.push(errorEvent ?? { type: "error", reason: "error", error: errorMessage });
          outer.end(errorMessage);
          return;
        }

        attempt += 1;
        if (attempt === 1) {
          episodeStartedAtMs = nowMs;
        }

        if (classified.kind === "retry_backoff" && attempt > this.config.max_transient_attempts) {
          if (pendingStart) outer.push(pendingStart);
          outer.push(errorEvent ?? { type: "error", reason: "error", error: errorMessage });
          outer.end(errorMessage);
          return;
        }

        const wakeAtMs =
          classified.resetAtMs !== undefined
            ? classified.resetAtMs
            : nowMs +
              Math.min(
                this.config.max_delay_ms,
                this.config.base_delay_ms * 2 ** Math.max(0, attempt - 1),
              );

        if (wakeAtMs - nowMs > this.config.max_wait_ms) {
          if (pendingStart) outer.push(pendingStart);
          outer.push(errorEvent ?? { type: "error", reason: "error", error: errorMessage });
          outer.end(errorMessage);
          return;
        }

        // Refresh active run info in case `run_start` arrived while the request was in flight.
        const latestRun = this.getActiveRun?.();
        if (latestRun) {
          sessionId = latestRun.sessionId;
          runId = latestRun.runId;
          trigger = latestRun.trigger;
          waitKey = `run:${runId}`;
        }

        const waitState: RunWaitState = {
          kind: classified.kind,
          provider: classified.provider,
          ...(classified.pool ? { pool: classified.pool } : {}),
          reason: classified.reason,
          ...(classified.resetAtMs !== undefined
            ? { resetAt: new Date(classified.resetAtMs).toISOString() }
            : {}),
          attempt,
          ...(classified.kind === "retry_backoff"
            ? { maxAttempts: this.config.max_transient_attempts }
            : {}),
          retryNow: classified.retryNow,
        };

        notified = this.maybeNotify(
          waitState,
          runId,
          trigger,
          wakeAtMs,
          episodeStartedAtMs,
          notified,
        );

        this.upsertPersistedWait({
          wait_key: waitKey,
          session_id: sessionId,
          model_key: modelKey,
          kind: waitState.kind,
          provider: waitState.provider ?? formatProviderLabel(model.provider),
          pool: waitState.pool ?? null,
          reason: waitState.reason,
          reset_at: waitState.resetAt ?? null,
          wake_at_ms: wakeAtMs,
          attempt,
          max_attempts: waitState.maxAttempts ?? null,
          retry_now: waitState.retryNow ? 1 : 0,
          run_id: runId ?? null,
          trigger,
          notified: notified ? 1 : 0,
          started_at: episodeStartedAtMs,
          updated_at: nowMs,
        });

        let wakeFn: (action: "retry" | "timer" | "abort") => void = () => {};
        const entry: ActiveWaitEntry = {
          waitKey,
          sessionId,
          modelKey,
          ...(runId ? { runId } : {}),
          trigger,
          wait: waitState,
          wakeAtMs,
          episodeStartedAtMs,
          notified,
          wake: (action) => wakeFn(action),
        };
        this.activeWaits.set(waitKey, entry);
        this.emitWaitUpdate(entry.sessionId, entry.runId, waitState);

        const outcome = await this.sleepUntil(wakeAtMs, options?.signal, (fn) => {
          wakeFn = fn;
        });

        notified = entry.notified;
        const currentSessionId = entry.sessionId;
        const currentRunId = entry.runId ?? runId;
        this.activeWaits.delete(waitKey);

        if (outcome === "abort") {
          if (!this.isClosing()) {
            this.deletePersistedWait(waitKey);
            this.emitWaitUpdate(currentSessionId, currentRunId, null);
          }
          const aborted = createAbortedAssistantMessage(model, this.now());
          outer.push({ type: "error", reason: "aborted", error: aborted });
          outer.end(aborted);
          return;
        }

        this.deletePersistedWait(waitKey);
        this.emitWaitUpdate(currentSessionId, currentRunId, null);
      }
    } catch (error) {
      const msg: AssistantMessage = {
        role: "assistant",
        content: [],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "error",
        errorMessage: error instanceof Error ? error.message : String(error),
        timestamp: this.now(),
      };
      outer.push({ type: "error", reason: "error", error: msg });
      outer.end(msg);
    }
  }
}
