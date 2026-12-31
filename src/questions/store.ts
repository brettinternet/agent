import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { DEFAULT_SESSION_ID } from "../events/types.ts";
import { expandHerdrGroupKeyAliases } from "../inbox/store.ts";

export const MAX_QUESTION_OPTIONS = 6;
export const MAX_QUESTION_PROMPT_CHARS = 2_000;
export const MAX_QUESTION_OPTION_ID_CHARS = 64;
export const MAX_QUESTION_OPTION_LABEL_CHARS = 120;
export const MAX_QUESTION_OPTION_DESCRIPTION_CHARS = 400;

export interface QuestionOption {
  readonly id: string;
  readonly label: string;
  readonly description?: string;
}

/** Finds the option a typed token names: its displayed 1-based number, id, or label. */
function matchQuestionOption(
  token: string,
  options: readonly QuestionOption[],
): QuestionOption | null {
  const lower = token.toLowerCase();
  const byNumber = /^\d+$/.test(token) ? options[Number.parseInt(token, 10) - 1] : undefined;
  return (
    byNumber ??
    options.find((opt) => opt.id.toLowerCase() === lower) ??
    options.find((opt) => opt.label.toLowerCase() === lower) ??
    null
  );
}

/**
 * Splits a typed reply such as `1, Tests, skip the slow ones` into selected option ids
 * and the remaining free-form note.
 */
export function parseOptionReply(
  text: string,
  options: readonly QuestionOption[],
): { optionIds: string[]; note: string } {
  // A label may itself contain a separator, so try the whole reply first.
  const whole = matchQuestionOption(text.trim(), options);
  if (whole) return { optionIds: [whole.id], note: "" };
  const optionIds = new Set<string>();
  const rest: string[] = [];
  for (const token of text.split(/[,;\n]+/).map((part) => part.trim())) {
    if (!token) continue;
    const matched = matchQuestionOption(token, options);
    if (matched) optionIds.add(matched.id);
    else rest.push(token);
  }
  return { optionIds: [...optionIds], note: rest.join(", ") };
}

/** Model-facing text for an answered question. */
export function formatQuestionAnswer(
  questionId: string,
  matchedOptions: readonly QuestionOption[],
  answerText: string,
): string {
  const ids = matchedOptions.map((opt) => opt.id).join(", ");
  const selected = ids ? ` (${matchedOptions.length > 1 ? "options" : "option"}: ${ids})` : "";
  return `[Answer to question ${questionId}${selected}]: ${answerText}`;
}

export type QuestionState = "open" | "answered" | "expired" | "withdrawn";

export interface QuestionRecord {
  readonly id: string;
  readonly sessionId: string;
  readonly prompt: string;
  readonly options: readonly QuestionOption[];
  readonly multiSelect: boolean;
  readonly allowText: boolean;
  readonly runId: string | null;
  readonly herdrGroupKey?: string | null;
  readonly state: QuestionState;
  readonly createdAt: number;
  readonly expiresAt: number | null;
  readonly answerMessageId: string | null;
  readonly answerOptionIds: readonly string[];
  readonly answerText: string | null;
  readonly resolvedBy: string | null;
  readonly resolvedAt: number | null;
}

export interface CreateQuestionInput {
  readonly id?: string;
  readonly sessionId?: string;
  readonly prompt: string;
  readonly options?: readonly QuestionOption[];
  readonly multiSelect?: boolean;
  readonly allowText?: boolean;
  readonly expiresAt?: number | null;
  readonly runId?: string | null;
  readonly herdrGroupKey?: string | null;
  readonly now?: number;
}

export interface AnswerQuestionInput {
  readonly sessionId?: string;
  readonly optionIds?: readonly string[];
  /** The user's own free-form addition; ignored when the question does not allow text. */
  readonly text?: string;
  readonly hasAttachments?: boolean;
  readonly answerMessageId: string;
  readonly resolvedBy?: string;
  readonly now?: number;
}

export type AnswerQuestionResult =
  | {
      readonly ok: true;
      readonly question: QuestionRecord;
      readonly matchedOptions: readonly QuestionOption[];
      /** Selected labels, then the free-form note. */
      readonly answerText: string;
      readonly note: string;
    }
  | { readonly ok: false; readonly error: "not_found" }
  | {
      readonly ok: false;
      readonly error: "already_closed";
      readonly state: Exclude<QuestionState, "open">;
    }
  | { readonly ok: false; readonly error: "expired"; readonly question: QuestionRecord }
  | { readonly ok: false; readonly error: "invalid_option" }
  | { readonly ok: false; readonly error: "option_required" }
  | { readonly ok: false; readonly error: "empty_answer" };

export interface DismissQuestionInput {
  readonly sessionId?: string;
  readonly resolvedBy?: string;
  readonly now?: number;
}

export type DismissQuestionResult =
  | {
      readonly ok: true;
      readonly alreadyWithdrawn: boolean;
      readonly question: QuestionRecord;
    }
  | { readonly ok: false; readonly error: "not_found" }
  | {
      readonly ok: false;
      readonly error: "already_closed";
      readonly state: Exclude<QuestionState, "open" | "withdrawn">;
    }
  | { readonly ok: false; readonly error: "expired"; readonly question: QuestionRecord };

export type QuestionRequestHandler = (question: QuestionRecord) => Promise<void> | void;

interface QuestionRow {
  question_id: string;
  session_id: string;
  prompt: string;
  options_json: string;
  multi_select: number;
  allow_text: number;
  run_id: string | null;
  herdr_group_key?: string | null;
  state: QuestionState;
  created_at: number;
  expires_at: number | null;
  answer_message_id: string | null;
  answer_option_ids_json: string | null;
  answer_text: string | null;
  resolved_by: string | null;
  resolved_at: number | null;
}

function parseJsonList(json: string | null): unknown[] {
  try {
    const parsed = JSON.parse(json ?? "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function rowToRecord(row: QuestionRow): QuestionRecord {
  const options = parseJsonList(row.options_json).filter(
    (item): item is QuestionOption =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as { id?: unknown }).id === "string" &&
      typeof (item as { label?: unknown }).label === "string",
  );
  return {
    id: row.question_id,
    sessionId: row.session_id,
    prompt: row.prompt,
    options,
    multiSelect: row.multi_select === 1,
    allowText: row.allow_text === 1,
    runId: row.run_id,
    herdrGroupKey: row.herdr_group_key ?? null,
    state: row.state,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    answerMessageId: row.answer_message_id,
    answerOptionIds: parseJsonList(row.answer_option_ids_json).filter(
      (id): id is string => typeof id === "string",
    ),
    answerText: row.answer_text,
    resolvedBy: row.resolved_by,
    resolvedAt: row.resolved_at,
  };
}

export function validateQuestionInput(input: {
  prompt: string;
  options?: readonly QuestionOption[];
  allowText?: boolean;
}): { prompt: string; options: QuestionOption[]; allowText: boolean } {
  const prompt = input.prompt.trim();
  if (!prompt) {
    throw new Error("Question prompt must be non-empty");
  }
  if (prompt.length > MAX_QUESTION_PROMPT_CHARS) {
    throw new Error(`Question prompt exceeds ${MAX_QUESTION_PROMPT_CHARS} characters`);
  }

  const rawOptions = input.options ?? [];
  if (rawOptions.length > MAX_QUESTION_OPTIONS) {
    throw new Error(`Question options are limited to at most ${MAX_QUESTION_OPTIONS} items`);
  }

  const seenIds = new Set<string>();
  const options: QuestionOption[] = [];
  for (const opt of rawOptions) {
    const id = opt.id.trim();
    const label = opt.label.trim();
    if (!id || id.length > MAX_QUESTION_OPTION_ID_CHARS) {
      throw new Error(`Option id must be 1..${MAX_QUESTION_OPTION_ID_CHARS} characters`);
    }
    if (!label || label.length > MAX_QUESTION_OPTION_LABEL_CHARS) {
      throw new Error(`Option label must be 1..${MAX_QUESTION_OPTION_LABEL_CHARS} characters`);
    }
    if (seenIds.has(id)) {
      throw new Error(`Duplicate option id "${id}"`);
    }
    const description = opt.description?.trim();
    if (description && description.length > MAX_QUESTION_OPTION_DESCRIPTION_CHARS) {
      throw new Error(
        `Option description must be at most ${MAX_QUESTION_OPTION_DESCRIPTION_CHARS} characters`,
      );
    }
    seenIds.add(id);
    options.push({ id, label, ...(description ? { description } : {}) });
  }

  const allowText = input.allowText ?? true;
  if (!allowText && options.length === 0) {
    throw new Error("At least one option is required when allow_text is false");
  }

  return { prompt, options, allowText };
}

export class QuestionStore {
  private readonly db: Database;
  private readonly now: () => number;

  constructor(db: Database, options: { now?: () => number } = {}) {
    this.db = db;
    this.now = options.now ?? Date.now;
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS questions (
        question_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        prompt TEXT NOT NULL,
        options_json TEXT NOT NULL,
        multi_select INTEGER NOT NULL DEFAULT 0,
        allow_text INTEGER NOT NULL,
        run_id TEXT,
        state TEXT NOT NULL CHECK (state IN ('open', 'answered', 'expired', 'withdrawn')),
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        answer_message_id TEXT,
        answer_option_ids_json TEXT,
        answer_text TEXT,
        resolved_by TEXT,
        resolved_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_questions_session_state
        ON questions (session_id, state);
    `);

    const columns = new Set(
      (
        this.db.prepare("PRAGMA table_info(questions)").all() as Array<{
          name: string;
        }>
      ).map((col) => col.name),
    );
    if (!columns.has("herdr_group_key")) {
      this.db.exec("ALTER TABLE questions ADD COLUMN herdr_group_key TEXT");
    }
    if (!columns.has("multi_select")) {
      this.db.exec("ALTER TABLE questions ADD COLUMN multi_select INTEGER NOT NULL DEFAULT 0");
    }
    if (columns.has("answer_option_id")) {
      this.db.transaction(() => {
        this.db.exec(`
          ALTER TABLE questions ADD COLUMN answer_option_ids_json TEXT;
          UPDATE questions SET answer_option_ids_json = json_array(answer_option_id)
            WHERE answer_option_id IS NOT NULL;
          ALTER TABLE questions DROP COLUMN answer_option_id;
        `);
      })();
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_questions_herdr_group_state ON questions (herdr_group_key, state)",
    );
  }

  create(input: CreateQuestionInput): QuestionRecord {
    const validated = validateQuestionInput(input);
    const nowMs = input.now ?? this.now();
    const id = input.id?.trim() || `q_${randomBytes(6).toString("hex")}`;
    const sessionId = input.sessionId?.trim() || DEFAULT_SESSION_ID;
    const expiresAt =
      input.expiresAt !== undefined && input.expiresAt !== null && Number.isFinite(input.expiresAt)
        ? Math.floor(input.expiresAt)
        : null;
    const runId = input.runId?.trim() || null;
    const herdrGroupKey = input.herdrGroupKey?.trim().toLowerCase() || null;
    const multiSelect = input.multiSelect === true && validated.options.length > 0;

    this.db
      .prepare(
        `INSERT INTO questions (
           question_id, session_id, prompt, options_json, multi_select, allow_text, run_id,
           herdr_group_key, state, created_at, expires_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(
        id,
        sessionId,
        validated.prompt,
        JSON.stringify(validated.options),
        multiSelect ? 1 : 0,
        validated.allowText ? 1 : 0,
        runId,
        herdrGroupKey,
        nowMs,
        expiresAt,
      );

    return {
      id,
      sessionId,
      prompt: validated.prompt,
      options: validated.options,
      multiSelect,
      allowText: validated.allowText,
      runId,
      herdrGroupKey,
      state: "open",
      createdAt: nowMs,
      expiresAt,
      answerMessageId: null,
      answerOptionIds: [],
      answerText: null,
      resolvedBy: null,
      resolvedAt: null,
    };
  }

  get(questionId: string): QuestionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM questions WHERE question_id = ?")
      .get(questionId) as QuestionRow | null;
    return row ? rowToRecord(row) : null;
  }

  /** Lists currently open (and not yet expired) questions for a session in creation order. */
  listOpen(sessionId = DEFAULT_SESSION_ID, nowMs = this.now()): QuestionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM questions
         WHERE session_id = ? AND state = 'open'
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY created_at ASC, question_id ASC`,
      )
      .all(sessionId, nowMs) as QuestionRow[];
    return rows.map(rowToRecord);
  }

  /**
   * Atomically answers an open question in a single SQLite transaction.
   *
   * - If the question has already expired, transitions it to `expired` and returns `{ ok: false, error: "expired", question }`.
   * - Validation errors (`invalid_option`, `option_required`, `empty_answer`) leave the question open.
   * - First valid answer wins; concurrent or later attempts receive `{ ok: false, error: "already_closed" }`.
   */
  answer(questionId: string, input: AnswerQuestionInput): AnswerQuestionResult {
    const sessionId = input.sessionId?.trim() || DEFAULT_SESSION_ID;
    const nowMs = input.now ?? this.now();

    const tx = this.db.transaction((): AnswerQuestionResult => {
      const row = this.db
        .prepare("SELECT * FROM questions WHERE question_id = ?")
        .get(questionId) as QuestionRow | null;
      if (!row || row.session_id !== sessionId) {
        return { ok: false, error: "not_found" };
      }

      const record = rowToRecord(row);
      if (record.state !== "open") {
        return { ok: false, error: "already_closed", state: record.state };
      }

      if (record.expiresAt !== null && nowMs >= record.expiresAt) {
        this.db
          .prepare(
            `UPDATE questions
             SET state = 'expired', resolved_at = ?
             WHERE question_id = ? AND state = 'open'`,
          )
          .run(nowMs, questionId);
        return {
          ok: false,
          error: "expired",
          question: { ...record, state: "expired", resolvedAt: nowMs },
        };
      }

      const optionIds = [...(input.optionIds ?? [])];
      const matchedOptions = optionIds.flatMap(
        (id) => record.options.find((opt) => opt.id === id) ?? [],
      );
      if (
        matchedOptions.length !== optionIds.length ||
        new Set(optionIds).size !== optionIds.length ||
        (optionIds.length > 1 && !record.multiSelect)
      ) {
        return { ok: false, error: "invalid_option" };
      }
      if (optionIds.length === 0 && !record.allowText) {
        return { ok: false, error: "option_required" };
      }

      const labels = matchedOptions.map((opt) => opt.label).join(", ");
      const typed = record.allowText ? (input.text ?? "") : "";
      // A reply that only repeats the selected labels adds nothing to them.
      const note = typed === labels ? "" : typed;
      const answerText = [labels, note].filter((part) => part.length > 0).join("\n");
      if (answerText.length === 0 && !input.hasAttachments) {
        return { ok: false, error: "empty_answer" };
      }

      const resolvedBy = input.resolvedBy ?? null;
      const result = this.db
        .prepare(
          `UPDATE questions
           SET state = 'answered',
               answer_message_id = ?,
               answer_option_ids_json = ?,
               answer_text = ?,
               resolved_by = ?,
               resolved_at = ?
           WHERE question_id = ? AND state = 'open'`,
        )
        .run(
          input.answerMessageId,
          optionIds.length > 0 ? JSON.stringify(optionIds) : null,
          answerText,
          resolvedBy,
          nowMs,
          questionId,
        );

      if (result.changes !== 1) {
        return { ok: false, error: "already_closed", state: "answered" };
      }

      return {
        ok: true,
        matchedOptions,
        answerText,
        note,
        question: {
          ...record,
          state: "answered",
          answerMessageId: input.answerMessageId,
          answerOptionIds: optionIds,
          answerText,
          resolvedBy,
          resolvedAt: nowMs,
        },
      };
    });

    return tx();
  }

  /**
   * Atomically dismisses (withdraws) an open question by ID for a session.
   *
   * - Idempotent when the question is already `withdrawn` (`alreadyWithdrawn: true`).
   * - Transitions overdue open questions to `expired` and returns `{ ok: false, error: "expired" }`.
   * - Returns `{ ok: false, error: "already_closed" }` for `answered` or `expired` questions.
   */
  dismiss(questionId: string, input: DismissQuestionInput = {}): DismissQuestionResult {
    const sessionId = input.sessionId?.trim() || DEFAULT_SESSION_ID;
    const nowMs = input.now ?? this.now();

    const tx = this.db.transaction((): DismissQuestionResult => {
      const row = this.db
        .prepare("SELECT * FROM questions WHERE question_id = ?")
        .get(questionId) as QuestionRow | null;
      if (!row || row.session_id !== sessionId) {
        return { ok: false, error: "not_found" };
      }

      const record = rowToRecord(row);
      if (record.state === "withdrawn") {
        return { ok: true, alreadyWithdrawn: true, question: record };
      }
      if (record.state !== "open") {
        return { ok: false, error: "already_closed", state: record.state };
      }

      if (record.expiresAt !== null && nowMs >= record.expiresAt) {
        this.db
          .prepare(
            `UPDATE questions
             SET state = 'expired', resolved_at = ?
             WHERE question_id = ? AND state = 'open'`,
          )
          .run(nowMs, questionId);
        return {
          ok: false,
          error: "expired",
          question: { ...record, state: "expired", resolvedAt: nowMs },
        };
      }

      const resolvedBy = input.resolvedBy?.trim() || null;
      const result = this.db
        .prepare(
          `UPDATE questions
           SET state = 'withdrawn',
               resolved_by = ?,
               resolved_at = ?
           WHERE question_id = ? AND state = 'open'`,
        )
        .run(resolvedBy, nowMs, questionId);

      if (result.changes !== 1) {
        const refreshed = this.get(questionId);
        if (refreshed?.state === "withdrawn") {
          return { ok: true, alreadyWithdrawn: true, question: refreshed };
        }
        return {
          ok: false,
          error: "already_closed",
          state: refreshed?.state === "expired" ? "expired" : "answered",
        };
      }

      return {
        ok: true,
        alreadyWithdrawn: false,
        question: {
          ...record,
          state: "withdrawn",
          resolvedBy,
          resolvedAt: nowMs,
        },
      };
    });

    return tx();
  }

  /** Atomically expires all open questions whose `expires_at <= nowMs` and returns them. */
  expireDue(sessionId?: string, nowMs = this.now()): QuestionRecord[] {
    const tx = this.db.transaction((): QuestionRecord[] => {
      const rows = (
        sessionId !== undefined
          ? this.db
              .prepare(
                `SELECT * FROM questions
                 WHERE session_id = ? AND state = 'open'
                   AND expires_at IS NOT NULL AND expires_at <= ?
                 ORDER BY created_at ASC, question_id ASC`,
              )
              .all(sessionId, nowMs)
          : this.db
              .prepare(
                `SELECT * FROM questions
                 WHERE state = 'open'
                   AND expires_at IS NOT NULL AND expires_at <= ?
                 ORDER BY created_at ASC, question_id ASC`,
              )
              .all(nowMs)
      ) as QuestionRow[];

      if (rows.length === 0) return [];

      const update = this.db.prepare(
        `UPDATE questions
         SET state = 'expired', resolved_at = ?
         WHERE question_id = ? AND state = 'open'`,
      );
      const expired: QuestionRecord[] = [];
      for (const row of rows) {
        const res = update.run(nowMs, row.question_id);
        if (res.changes === 1) {
          expired.push({ ...rowToRecord(row), state: "expired", resolvedAt: nowMs });
        }
      }
      return expired;
    });

    return tx();
  }

  /** Atomically withdraws all open questions for a session (e.g., on context reset) and returns them. */
  withdrawOpen(sessionId = DEFAULT_SESSION_ID, nowMs = this.now()): QuestionRecord[] {
    const tx = this.db.transaction((): QuestionRecord[] => {
      const rows = this.db
        .prepare(
          `SELECT * FROM questions
           WHERE session_id = ? AND state = 'open'
           ORDER BY created_at ASC, question_id ASC`,
        )
        .all(sessionId) as QuestionRow[];

      if (rows.length === 0) return [];

      const update = this.db.prepare(
        `UPDATE questions
         SET state = 'withdrawn', resolved_at = ?
         WHERE question_id = ? AND state = 'open'`,
      );
      const withdrawn: QuestionRecord[] = [];
      for (const row of rows) {
        const res = update.run(nowMs, row.question_id);
        if (res.changes === 1) {
          withdrawn.push({ ...rowToRecord(row), state: "withdrawn", resolvedAt: nowMs });
        }
      }
      return withdrawn;
    });

    return tx();
  }

  /** Atomically withdraws a single open question by ID and returns it (or null if not open). */
  withdrawById(questionId: string, nowMs = this.now()): QuestionRecord | null {
    const tx = this.db.transaction((): QuestionRecord | null => {
      const row = this.db
        .prepare("SELECT * FROM questions WHERE question_id = ? AND state = 'open'")
        .get(questionId) as QuestionRow | null;
      if (!row) return null;
      const res = this.db
        .prepare(
          `UPDATE questions
           SET state = 'withdrawn', resolved_at = ?
           WHERE question_id = ? AND state = 'open'`,
        )
        .run(nowMs, questionId);
      if (res.changes !== 1) return null;
      return { ...rowToRecord(row), state: "withdrawn", resolvedAt: nowMs };
    });
    return tx();
  }

  /**
   * Atomically withdraws all open questions correlated to a Herdr target group key
   * (e.g. `herdr:local:t7`) and returns the withdrawn records.
   */
  withdrawByHerdrGroupKey(
    groupKey: string,
    nowMs = this.now(),
    excludeIds?: ReadonlySet<string>,
  ): QuestionRecord[] {
    const keys = expandHerdrGroupKeyAliases(groupKey);
    if (keys.length === 0) return [];
    const placeholders = keys.map(() => "?").join(", ");
    const tx = this.db.transaction((): QuestionRecord[] => {
      const rows = this.db
        .prepare(
          `SELECT * FROM questions
           WHERE herdr_group_key IN (${placeholders}) AND state = 'open'
           ORDER BY created_at ASC, question_id ASC`,
        )
        .all(...keys) as QuestionRow[];

      if (rows.length === 0) return [];

      const update = this.db.prepare(
        `UPDATE questions
         SET state = 'withdrawn', resolved_at = ?
         WHERE question_id = ? AND state = 'open'`,
      );
      const withdrawn: QuestionRecord[] = [];
      for (const row of rows) {
        if (excludeIds?.has(row.question_id)) continue;
        const res = update.run(nowMs, row.question_id);
        if (res.changes === 1) {
          withdrawn.push({ ...rowToRecord(row), state: "withdrawn", resolvedAt: nowMs });
        }
      }
      return withdrawn;
    });

    return tx();
  }
}
