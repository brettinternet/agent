import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { SessionEventBus } from "../events/bus.ts";
import { DEFAULT_SESSION_ID } from "../events/types.ts";
import type { DeskPresenceTracker } from "../inbox/presence.ts";
import {
  buildHerdrFocusUrl,
  computeHerdrGroupKey,
  expandHerdrGroupKeyAliases,
  redactInboxText,
} from "../inbox/store.ts";
import {
  MAX_QUESTION_PROMPT_CHARS,
  type QuestionOption,
  type QuestionRecord,
  type QuestionStore,
} from "../questions/store.ts";
import type { AutopilotApprovals } from "./approval-rules.ts";

export const DEFAULT_BROKER_EXPIRES_IN_SECONDS = 900;
export const DEFAULT_DESK_DWELL_SECONDS = 60;

const MAX_TIMEOUT_MS = 2_147_483_647;

export const PiBrokerQuestionOptionSchema = z
  .object({
    label: z.string().trim().min(1).max(120),
    description: z.string().trim().max(400).optional(),
    preview: z.string().max(1500).optional(),
  })
  .strict();

export type PiBrokerQuestionOption = z.infer<typeof PiBrokerQuestionOptionSchema>;

export const PiBrokerQuestionItemSchema = z
  .object({
    header: z.string().trim().min(1).max(48),
    question: z.string().trim().min(1).max(1200),
    options: z.array(PiBrokerQuestionOptionSchema).max(6).default([]),
    multiSelect: z.boolean().default(false),
    allowText: z.boolean().default(true),
  })
  .strict()
  .refine((item) => item.options.length > 0 || item.allowText, {
    message: "At least one option is required when allowText is false",
  });

export type PiBrokerQuestionItemInput = z.input<typeof PiBrokerQuestionItemSchema>;
export type PiBrokerQuestionItem = z.infer<typeof PiBrokerQuestionItemSchema>;

export const MAX_BROKER_APPROVAL_COMMAND_CHARS = 4000;

/** Structured command approval a single-question request may carry for autopilot rules. */
export const PiBrokerApprovalSchema = z
  .object({
    kind: z.literal("command"),
    command: z.string().min(1).max(MAX_BROKER_APPROVAL_COMMAND_CHARS),
    cwd: z.string().trim().min(1).max(512),
    rule_id: z.string().trim().min(1).max(128).optional(),
    allow_option: z.string().trim().min(1).max(120),
    deny_option: z.string().trim().min(1).max(120),
  })
  .strict()
  .refine((approval) => approval.allow_option !== approval.deny_option, {
    message: "allow_option and deny_option must differ",
    path: ["deny_option"],
  });

export type PiBrokerApproval = z.infer<typeof PiBrokerApprovalSchema>;

export const PiBrokerQuestionRequestSchema = z
  .object({
    request_id: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[A-Za-z0-9._:-]+$/, "request_id contains unsupported characters")
      .optional(),
    session_id: z.string().trim().min(1).max(64).optional(),
    machine: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/, "machine contains unsupported characters")
      .optional(),
    agent: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/, "agent contains unsupported characters")
      .optional(),
    pane_id: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .regex(
        /^(?:[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}\/)?t[a-zA-Z0-9]{1,16}$/,
        "pane_id must match [machine/]t<id>",
      )
      .optional(),
    questions: z.array(PiBrokerQuestionItemSchema).min(1).max(4),
    expires_in_seconds: z
      .number()
      .int()
      .min(60)
      .max(3600)
      .default(DEFAULT_BROKER_EXPIRES_IN_SECONDS),
    desk_dwell_seconds: z.number().int().min(0).max(3600).optional(),
    approval: PiBrokerApprovalSchema.optional(),
  })
  .strict()
  .superRefine((request, ctx) => {
    const first = request.questions[0];
    if (!request.approval || request.questions.length !== 1 || !first) return;
    for (const field of ["allow_option", "deny_option"] as const) {
      if (!first.options.some((opt) => opt.label === request.approval?.[field])) {
        ctx.addIssue({
          code: "custom",
          path: ["approval", field],
          message: `${field} must name an option of the question`,
        });
      }
    }
  });

export type PiBrokerQuestionRequestInput = z.input<typeof PiBrokerQuestionRequestSchema>;
export type PiBrokerQuestionRequest = z.infer<typeof PiBrokerQuestionRequestSchema>;

export type PiBrokerState = "deferred" | "open" | "answered" | "cancelled" | "expired";

export interface PiBrokerQuestionAnswer {
  readonly index: number;
  readonly header: string;
  readonly question: string;
  readonly selectedOptions: readonly string[];
  readonly customText: string | null;
  readonly rawText: string | null;
  readonly resolvedBy: string | null;
  readonly answeredAt: number;
}

export interface PiBrokerAnsweredResult {
  readonly status: "answered";
  readonly requestId: string;
  readonly answers: readonly PiBrokerQuestionAnswer[];
  readonly cancelled: false;
  readonly resolvedAt: number;
}

export interface PiBrokerCancelledResult {
  readonly status: "cancelled";
  readonly requestId: string;
  readonly cancelled: true;
  readonly reason?: string;
  readonly resolvedAt: number;
}

export interface PiBrokerExpiredResult {
  readonly status: "expired";
  readonly requestId: string;
  readonly cancelled: true;
  readonly resolvedAt: number;
}

export type PiBrokerTerminalResult =
  | PiBrokerAnsweredResult
  | PiBrokerCancelledResult
  | PiBrokerExpiredResult;

export interface PiBrokerPendingResult {
  readonly status: "pending" | "deferred";
  readonly requestId: string;
  readonly currentIndex: number;
  readonly totalQuestions: number;
  readonly activeQuestionId: string | null;
  readonly dueAt: number | null;
  readonly expiresAt: number;
}

export type PiBrokerWaitResult = PiBrokerTerminalResult | PiBrokerPendingResult;

export interface PiBrokerRecord {
  readonly requestId: string;
  readonly client: string;
  readonly sessionId: string;
  readonly machine: string | null;
  readonly agent: string | null;
  readonly paneId: string | null;
  readonly herdrGroupKey: string | null;
  readonly questions: readonly PiBrokerQuestionItem[];
  readonly answers: readonly PiBrokerQuestionAnswer[];
  readonly currentIndex: number;
  readonly activeQuestionId: string | null;
  readonly state: PiBrokerState;
  readonly dueAt: number | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly resolvedAt: number | null;
  readonly dismissedAt: number | null;
  readonly cancelReason: string | null;
  readonly result: PiBrokerTerminalResult | null;
}

export interface PiBrokerSubmitResult {
  readonly requestId: string;
  readonly status: PiBrokerState;
  readonly activeQuestionId: string | null;
  readonly herdrGroupKey: string | null;
  readonly dueAt: number | null;
  readonly expiresAt: number;
  readonly deduplicated: boolean;
  readonly record: PiBrokerRecord;
}

export interface HandleBrokerAnswerInput {
  readonly optionId?: string | null;
  readonly text?: string | null;
  readonly resolvedBy?: string | null;
}

export type HandleBrokerAnswerResult =
  | { readonly handled: false }
  | {
      readonly handled: true;
      readonly completed: false;
      readonly requestId: string;
      readonly nextQuestionId: string;
    }
  | {
      readonly handled: true;
      readonly completed: true;
      readonly requestId: string;
      readonly result: PiBrokerAnsweredResult;
    };

export interface PiQuestionBrokerOptions {
  readonly db: Database;
  readonly questions: QuestionStore;
  readonly presence: Pick<DeskPresenceTracker, "getState">;
  readonly events?: Pick<SessionEventBus, "emitDurable">;
  readonly defaultDeskDwellSeconds?: number;
  readonly herdrFocusBaseUrl?: string;
  readonly writeDoc?: (key: string, value: unknown, machine?: string) => Promise<void>;
  readonly now?: () => number;
  readonly autoScheduleTimers?: boolean;
  /** Host-enforced autopilot rules evaluated for single-question requests carrying `approval`. */
  readonly autopilot?: Pick<AutopilotApprovals, "evaluate">;
}

interface BrokerRow {
  request_id: string;
  client: string;
  session_id: string;
  machine: string | null;
  agent: string | null;
  pane_id: string | null;
  herdr_group_key: string | null;
  questions_json: string;
  answers_json: string;
  current_index: number;
  active_question_id: string | null;
  state: PiBrokerState;
  due_at: number | null;
  created_at: number;
  expires_at: number;
  resolved_at: number | null;
  dismissed_at?: number | null;
  cancel_reason: string | null;
  result_json: string | null;
}

function parseJsonArray<T>(raw: string | null | undefined): T[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as T[]) : [];
  } catch {
    return [];
  }
}

function parseJsonObject<T>(raw: string | null | undefined): T | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as T) : null;
  } catch {
    return null;
  }
}

function rowToRecord(row: BrokerRow): PiBrokerRecord {
  return {
    requestId: row.request_id,
    client: row.client,
    sessionId: row.session_id,
    machine: row.machine,
    agent: row.agent,
    paneId: row.pane_id,
    herdrGroupKey: row.herdr_group_key,
    questions: parseJsonArray<PiBrokerQuestionItem>(row.questions_json),
    answers: parseJsonArray<PiBrokerQuestionAnswer>(row.answers_json),
    currentIndex: row.current_index,
    activeQuestionId: row.active_question_id,
    state: row.state,
    dueAt: row.due_at,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    resolvedAt: row.resolved_at,
    dismissedAt: row.dismissed_at ?? null,
    cancelReason: row.cancel_reason,
    result: parseJsonObject<PiBrokerTerminalResult>(row.result_json),
  };
}

function redactQuestionItems(items: readonly PiBrokerQuestionItem[]): PiBrokerQuestionItem[] {
  return items.map((item) => {
    const header = redactInboxText(item.header).trim().slice(0, 48) || "Question";
    const question = redactInboxText(item.question).trim().slice(0, 1200) || "[REDACTED]";
    const options: PiBrokerQuestionOption[] = item.options.map((opt, idx) => {
      const label = redactInboxText(opt.label).trim().slice(0, 120) || `Option ${idx + 1}`;
      const description =
        opt.description !== undefined
          ? redactInboxText(opt.description).trim().slice(0, 400)
          : undefined;
      const preview =
        opt.preview !== undefined ? redactInboxText(opt.preview).slice(0, 1500) : undefined;
      return {
        label,
        ...(description ? { description } : {}),
        ...(preview !== undefined && preview.length > 0 ? { preview } : {}),
      };
    });
    return {
      header,
      question,
      options,
      multiSelect: item.multiSelect,
      allowText: item.allowText,
    };
  });
}

function buildQuestionStoreOptions(item: PiBrokerQuestionItem): QuestionOption[] {
  return item.options.map((opt, idx) => ({
    id: `opt_${idx + 1}`,
    label: opt.label,
  }));
}

function markdownFenceFor(content: string): string {
  let maxRun = 0;
  for (const match of content.matchAll(/`+/g)) {
    if (match[0].length > maxRun) maxRun = match[0].length;
  }
  return "`".repeat(Math.max(3, maxRun + 1));
}

const TRAILING_NOTE_RE = /^Destructive-command checks remain enabled\.?$/i;
const RULE_ID_LINE_RE = /^\[([a-z0-9._-]+:[a-z0-9._-]+)\]$/i;

function formatPreamble(rawBefore: string): string {
  const paragraphs = rawBefore
    .split(/\n{2,}/)
    .map((para) =>
      para
        .split("\n")
        .map((line) => {
          const ruleMatch = RULE_ID_LINE_RE.exec(line.trim());
          return ruleMatch?.[1] ? `\`${ruleMatch[1]}\`` : line;
        })
        .join("\n")
        .trim(),
    )
    .filter((para) => para.length > 0);

  if (paragraphs.length === 0) return "";
  if (paragraphs.length === 1) return paragraphs[0] ?? "";

  const lead = paragraphs[0] ?? "";
  const rest = paragraphs.slice(1);
  const restText = rest.join("\n\n");
  if (restText.length >= 180) {
    return `${lead}\n\n<details><summary>Details</summary>\n\n${restText}\n\n</details>`;
  }
  return [lead, ...rest].join("\n\n");
}

function formatQuestionBody(question: string): string {
  const lines = question.split("\n");
  const cmdLineIndex = lines.findIndex((line) => /^Command:\s*/.test(line));
  if (cmdLineIndex === -1) return formatPreamble(question);

  const before = formatPreamble(lines.slice(0, cmdLineIndex).join("\n").trim());
  const cmdLine = lines[cmdLineIndex] ?? "";
  const inlineCommand = cmdLine.replace(/^Command:\s*/, "");

  // Collect trailing footer notes from the end so internal blank lines inside
  // multiline commands (e.g. `python3 -c '...'` or heredocs) stay inside one code block.
  let cmdEndIndex = lines.length;
  const trailingNotes: string[] = [];
  while (cmdEndIndex > cmdLineIndex + 1) {
    const tailLine = (lines[cmdEndIndex - 1] ?? "").trim();
    if (tailLine === "") {
      cmdEndIndex -= 1;
      continue;
    }
    if (TRAILING_NOTE_RE.test(tailLine)) {
      trailingNotes.unshift(`*${tailLine}*`);
      cmdEndIndex -= 1;
      continue;
    }
    break;
  }

  const commandParts: string[] = [];
  if (inlineCommand.trim().length > 0) {
    commandParts.push(inlineCommand);
  }
  if (cmdEndIndex > cmdLineIndex + 1) {
    commandParts.push(...lines.slice(cmdLineIndex + 1, cmdEndIndex));
  }
  const commandText = commandParts.join("\n").trim();

  const sections: string[] = [];
  if (before) sections.push(before);
  if (commandText) {
    const fence = markdownFenceFor(commandText);
    sections.push(`${fence}sh\n${commandText}\n${fence}`);
  }
  if (trailingNotes.length > 0) sections.push(trailingNotes.join("\n"));
  return sections.join("\n\n");
}

function formatSurfacePrompt(
  item: PiBrokerQuestionItem,
  index: number,
  total: number,
  meta: {
    machine: string | null;
    agent: string | null;
    paneId: string | null;
    herdrFocusBaseUrl?: string;
  },
): string {
  const lines: string[] = [];
  const stepPrefix = total > 1 ? `[${index + 1}/${total}] ` : "";
  const originParts = [meta.agent, meta.machine, meta.paneId].filter((part): part is string =>
    Boolean(part),
  );
  const focusUrl = buildHerdrFocusUrl(
    {
      ...(meta.machine ? { machine: meta.machine } : {}),
      ...(meta.paneId ? { pane_id: meta.paneId } : {}),
    },
    meta.herdrFocusBaseUrl,
  );
  const headerSegments = [`**${stepPrefix}${item.header}**`];
  if (originParts.length > 0) headerSegments.push(`\`${originParts.join(" · ")}\``);
  lines.push(headerSegments.join(" · "));
  lines.push("");
  lines.push(formatQuestionBody(item.question));

  const hasDescriptionsOrPreviews = item.options.some(
    (opt) => Boolean(opt.description) || Boolean(opt.preview),
  );
  if (hasDescriptionsOrPreviews) {
    lines.push("");
    for (let idx = 0; idx < item.options.length; idx += 1) {
      const opt = item.options[idx];
      if (!opt) continue;
      const desc = opt.description ? ` — ${opt.description}` : "";
      lines.push(`${idx + 1}. ${opt.label}${desc}`);
      if (opt.preview) {
        const compactPreview =
          opt.preview.length > 300 ? `${opt.preview.slice(0, 299).trimEnd()}…` : opt.preview;
        lines.push(`   ${compactPreview.replaceAll("\n", "\n   ")}`);
      }
    }
  }

  if (item.multiSelect && item.options.length > 0) {
    lines.push("");
    lines.push('Multi-select: reply with comma-separated numbers or labels (e.g. "1, 3").');
  }

  if (focusUrl) {
    lines.push("");
    lines.push(`[Focus in Herdr](${focusUrl})`);
  }

  const combined = lines.join("\n").trim();
  if (combined.length <= MAX_QUESTION_PROMPT_CHARS) return combined;
  return `${combined.slice(0, MAX_QUESTION_PROMPT_CHARS - 1).trimEnd()}…`;
}

function matchOptionToken(
  token: string,
  options: readonly PiBrokerQuestionOption[],
): PiBrokerQuestionOption | null {
  const trimmed = token.trim();
  if (!trimmed) return null;

  const optIdMatch = /^opt_(\d+)$/i.exec(trimmed);
  if (optIdMatch?.[1]) {
    const idx = Number.parseInt(optIdMatch[1], 10) - 1;
    if (idx >= 0 && idx < options.length) {
      return options[idx] ?? null;
    }
  }

  if (/^\d+$/.test(trimmed)) {
    const idx = Number.parseInt(trimmed, 10) - 1;
    if (idx >= 0 && idx < options.length) {
      return options[idx] ?? null;
    }
  }

  const lower = trimmed.toLowerCase();
  for (const opt of options) {
    if (opt.label.toLowerCase() === lower) {
      return opt;
    }
  }

  return null;
}

function parseBrokerAnswer(
  item: PiBrokerQuestionItem,
  index: number,
  answer: HandleBrokerAnswerInput,
  answeredAt: number,
): PiBrokerQuestionAnswer {
  const rawOptionId = answer.optionId?.trim() || null;
  const rawText = answer.text?.trim() || null;
  const matchedById = rawOptionId ? matchOptionToken(rawOptionId, item.options) : null;

  const selectedOptions: string[] = [];
  const addSelected = (label: string): void => {
    if (!selectedOptions.includes(label)) {
      selectedOptions.push(label);
    }
  };

  if (matchedById) {
    addSelected(matchedById.label);
  }

  let customText: string | null = null;

  if (item.multiSelect) {
    const customParts: string[] = [];
    if (rawText) {
      const sameAsIdLabel =
        matchedById !== null && rawText.toLowerCase() === matchedById.label.toLowerCase();
      if (!sameAsIdLabel) {
        const tokens = rawText
          .split(/[,;\n]+/)
          .map((part) => part.trim())
          .filter((part) => part.length > 0);
        for (const token of tokens) {
          const matched = matchOptionToken(token, item.options);
          if (matched) {
            addSelected(matched.label);
          } else {
            customParts.push(token);
          }
        }
      }
    }
    if (customParts.length > 0) {
      customText = customParts.join(", ");
    }
  } else if (rawText) {
    if (matchedById) {
      if (rawText.toLowerCase() !== matchedById.label.toLowerCase()) {
        customText = rawText;
      }
    } else {
      const matchedByText = matchOptionToken(rawText, item.options);
      if (matchedByText) {
        addSelected(matchedByText.label);
      } else {
        customText = rawText;
      }
    }
  }

  return {
    index,
    header: item.header,
    question: item.question,
    selectedOptions,
    customText,
    rawText,
    resolvedBy: answer.resolvedBy ?? null,
    answeredAt,
  };
}

/**
 * Broker for remote Pi structured `ask_user` prompts.
 *
 * Persists multi-question requests in `pi_question_broker`, defers mobile surfacing
 * while the user is active at their desk for the configured dwell window, promotes
 * immediately on desk `active -> away` transitions, steps multi-question sequences
 * through `QuestionStore` + `SessionEventBus`, and writes terminal results best-effort
 * to federated `herdr-core` documents (`agent.broker.question.<requestId>`).
 */
export class PiQuestionBroker {
  private readonly db: Database;
  private readonly questions: QuestionStore;
  private readonly presence: Pick<DeskPresenceTracker, "getState">;
  private readonly events?: Pick<SessionEventBus, "emitDurable">;
  private readonly defaultDeskDwellSeconds: number;
  private readonly herdrFocusBaseUrl?: string;
  private readonly writeDoc?: (key: string, value: unknown, machine?: string) => Promise<void>;
  private readonly now: () => number;
  private readonly autoScheduleTimers: boolean;
  private readonly autopilot?: Pick<AutopilotApprovals, "evaluate">;

  private readonly dwellTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly waiters = new Map<string, Set<(result: PiBrokerTerminalResult) => void>>();

  constructor(options: PiQuestionBrokerOptions) {
    this.db = options.db;
    this.questions = options.questions;
    this.presence = options.presence;
    this.events = options.events;
    this.defaultDeskDwellSeconds = Math.max(
      0,
      Math.floor(options.defaultDeskDwellSeconds ?? DEFAULT_DESK_DWELL_SECONDS),
    );
    this.herdrFocusBaseUrl = options.herdrFocusBaseUrl;
    this.writeDoc = options.writeDoc;
    this.now = options.now ?? (() => Date.now());
    this.autoScheduleTimers = options.autoScheduleTimers ?? true;
    this.autopilot = options.autopilot;
    this.initSchema();
    this.restoreDwellTimers();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS pi_question_broker (
        request_id TEXT PRIMARY KEY,
        client TEXT NOT NULL,
        session_id TEXT NOT NULL,
        machine TEXT,
        agent TEXT,
        pane_id TEXT,
        herdr_group_key TEXT,
        questions_json TEXT NOT NULL,
        answers_json TEXT NOT NULL,
        current_index INTEGER NOT NULL DEFAULT 0,
        active_question_id TEXT,
        state TEXT NOT NULL CHECK (state IN ('deferred', 'open', 'answered', 'cancelled', 'expired')),
        due_at INTEGER,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        resolved_at INTEGER,
        cancel_reason TEXT,
        result_json TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_pi_question_broker_state_due
        ON pi_question_broker (state, due_at);
      CREATE INDEX IF NOT EXISTS idx_pi_question_broker_active_q
        ON pi_question_broker (active_question_id)
        WHERE active_question_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_pi_question_broker_group_state
        ON pi_question_broker (herdr_group_key, state);
      CREATE INDEX IF NOT EXISTS idx_pi_question_broker_state_expires
        ON pi_question_broker (state, expires_at);
    `);

    const columns = new Set(
      (
        this.db.prepare("PRAGMA table_info(pi_question_broker)").all() as Array<{
          name: string;
        }>
      ).map((col) => col.name),
    );
    if (!columns.has("dismissed_at")) {
      this.db.exec("ALTER TABLE pi_question_broker ADD COLUMN dismissed_at INTEGER");
    }
  }

  private restoreDwellTimers(): void {
    if (!this.autoScheduleTimers) return;
    const rows = this.db
      .prepare(
        `SELECT request_id, due_at FROM pi_question_broker
         WHERE state = 'deferred' AND due_at IS NOT NULL`,
      )
      .all() as Array<{ request_id: string; due_at: number }>;
    for (const row of rows) {
      this.armDwellTimer(row.request_id, row.due_at);
    }
  }

  private clearDwellTimer(requestId: string): void {
    const existing = this.dwellTimers.get(requestId);
    if (existing) {
      clearTimeout(existing);
      this.dwellTimers.delete(requestId);
    }
  }

  private armDwellTimer(requestId: string, dueAt: number): void {
    this.clearDwellTimer(requestId);
    if (!this.autoScheduleTimers) return;
    const delayMs = Math.max(1, Math.min(dueAt - this.now(), MAX_TIMEOUT_MS));
    const timer = setTimeout(() => {
      this.dwellTimers.delete(requestId);
      const nowMs = this.now();
      this.expireDue(nowMs);
      this.promoteRequest(requestId, nowMs);
    }, delayMs);
    timer.unref?.();
    this.dwellTimers.set(requestId, timer);
  }

  private emitQuestionRequested(record: QuestionRecord): void {
    this.events?.emitDurable(
      {
        type: "question.requested",
        sessionId: record.sessionId,
        questionId: record.id,
        prompt: record.prompt,
        options: record.options.map((opt) => ({ id: opt.id, label: opt.label })),
        allowText: record.allowText,
        ...(record.expiresAt !== null ? { expiresAt: record.expiresAt } : {}),
        ...(record.runId ? { runId: record.runId } : {}),
      },
      record.sessionId,
    );
  }

  private emitQuestionResolved(
    record: QuestionRecord,
    status: "expired" | "withdrawn",
    resolvedBy?: string,
  ): void {
    this.events?.emitDurable(
      {
        type: "question.resolved",
        sessionId: record.sessionId,
        questionId: record.id,
        status,
        ...(resolvedBy ? { resolvedBy } : {}),
      },
      record.sessionId,
    );
  }

  private resolveWaiters(requestId: string, result: PiBrokerTerminalResult): void {
    const listeners = this.waiters.get(requestId);
    if (!listeners) return;
    this.waiters.delete(requestId);
    for (const listener of listeners) {
      try {
        listener(result);
      } catch {
        // Isolate waiter listener errors.
      }
    }
  }

  private async writeBrokerDoc(
    requestId: string,
    result: PiBrokerTerminalResult,
    machine: string | null,
  ): Promise<void> {
    if (!this.writeDoc) return;
    try {
      await this.writeDoc(`agent.broker.question.${requestId}`, result, machine ?? undefined);
    } catch {
      // Federated doc writes are best-effort and must never fail broker transitions.
    }
  }

  private withdrawSupersededNonBrokerQuestionsInTx(
    herdrGroupKey: string | null,
    nowMs: number,
  ): QuestionRecord[] {
    if (!herdrGroupKey) return [];
    const activeRows = this.db
      .prepare(
        "SELECT active_question_id FROM pi_question_broker WHERE active_question_id IS NOT NULL AND state = 'open'",
      )
      .all() as Array<{ active_question_id: string }>;
    const excludeIds = new Set(activeRows.map((row) => row.active_question_id));
    return this.questions.withdrawByHerdrGroupKey(herdrGroupKey, nowMs, excludeIds);
  }

  private createSurfacedQuestionInTx(
    row: {
      sessionId: string;
      machine: string | null;
      agent: string | null;
      paneId: string | null;
      herdrGroupKey: string | null;
      expiresAt: number;
    },
    questions: readonly PiBrokerQuestionItem[],
    index: number,
    nowMs: number,
  ): QuestionRecord {
    const item = questions[index];
    if (!item) {
      throw new Error(`Missing question at index ${index}`);
    }
    const prompt = formatSurfacePrompt(item, index, questions.length, {
      machine: row.machine,
      agent: row.agent,
      paneId: row.paneId,
      herdrFocusBaseUrl: this.herdrFocusBaseUrl,
    });
    const options = buildQuestionStoreOptions(item);
    return this.questions.create({
      sessionId: row.sessionId,
      prompt,
      options,
      allowText: item.allowText || item.multiSelect,
      expiresAt: row.expiresAt,
      herdrGroupKey: row.herdrGroupKey,
      now: nowMs,
    });
  }

  private promoteRequest(requestId: string, nowMs: number): PiBrokerRecord | null {
    this.clearDwellTimer(requestId);
    let surfaced: QuestionRecord | null = null;
    let superseded: QuestionRecord[] = [];
    let promoted: PiBrokerRecord | null = null;

    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare("SELECT * FROM pi_question_broker WHERE request_id = ? AND state = 'deferred'")
        .get(requestId) as BrokerRow | null;
      if (!row) return;
      if (row.expires_at <= nowMs) return;

      const record = rowToRecord(row);
      superseded = this.withdrawSupersededNonBrokerQuestionsInTx(record.herdrGroupKey, nowMs);
      const created = this.createSurfacedQuestionInTx(
        {
          sessionId: record.sessionId,
          machine: record.machine,
          agent: record.agent,
          paneId: record.paneId,
          herdrGroupKey: record.herdrGroupKey,
          expiresAt: record.expiresAt,
        },
        record.questions,
        record.currentIndex,
        nowMs,
      );

      const updated = this.db
        .prepare(
          `UPDATE pi_question_broker
           SET state = 'open', active_question_id = ?, due_at = NULL
           WHERE request_id = ? AND state = 'deferred'`,
        )
        .run(created.id, requestId);

      if (updated.changes !== 1) return;

      surfaced = created;
      promoted = {
        ...record,
        state: "open",
        activeQuestionId: created.id,
        dueAt: null,
      };
    });

    tx();
    for (const old of superseded) {
      this.emitQuestionResolved(old, "withdrawn", "broker:superseded");
    }
    if (surfaced) {
      this.emitQuestionRequested(surfaced);
    }
    return promoted;
  }

  /**
   * Validates, redacts, and persists a remote Pi structured question request.
   * Immediately surfaces question #0 when desk presence is `away` or effective dwell is `0`;
   * otherwise defers surfacing until the dwell timer elapses or desk transitions to `away`.
   */
  submit(client: string, rawInput: unknown): PiBrokerSubmitResult {
    const parsed = PiBrokerQuestionRequestSchema.parse(rawInput);
    const nowMs = this.now();
    const requestId = parsed.request_id ?? `piq_${randomBytes(8).toString("hex")}`;

    const existingRow = this.db
      .prepare("SELECT * FROM pi_question_broker WHERE request_id = ?")
      .get(requestId) as BrokerRow | null;
    if (existingRow) {
      if (existingRow.client !== client) {
        throw new Error(`request_id "${requestId}" is already owned by another client`);
      }
      const existing = rowToRecord(existingRow);
      return {
        requestId: existing.requestId,
        status: existing.state,
        activeQuestionId: existing.activeQuestionId,
        herdrGroupKey: existing.herdrGroupKey,
        dueAt: existing.dueAt,
        expiresAt: existing.expiresAt,
        deduplicated: true,
        record: existing,
      };
    }

    const sessionId = parsed.session_id ?? DEFAULT_SESSION_ID;
    const machine = parsed.machine ?? null;
    const agent = parsed.agent ?? null;
    const paneId = parsed.pane_id ?? null;
    const herdrGroupKey =
      machine || agent || paneId
        ? computeHerdrGroupKey({
            ...(machine ? { machine } : {}),
            ...(agent ? { agent } : {}),
            ...(paneId ? { pane_id: paneId } : {}),
          })
        : null;

    const rawQuestions =
      rawInput &&
      typeof rawInput === "object" &&
      Array.isArray((rawInput as { questions?: unknown }).questions)
        ? ((rawInput as { questions: unknown[] }).questions as Array<{ allowText?: unknown }>)
        : [];
    const normalizedQuestions = parsed.questions.map((item, idx) => {
      const rawAllowText = rawQuestions[idx]?.allowText;
      if (
        parsed.approval &&
        rawAllowText === undefined &&
        item.options.length > 0 &&
        !item.multiSelect
      ) {
        return { ...item, allowText: false };
      }
      return item;
    });
    const redactedQuestions = redactQuestionItems(normalizedQuestions);
    const expiresAt = nowMs + parsed.expires_in_seconds * 1000;

    if (parsed.approval && parsed.questions.length === 1 && this.autopilot) {
      const approval = parsed.approval;
      const ruled = this.autopilot.evaluate({
        source: "pi",
        tool: "bash",
        toolInput: { command: approval.command },
        cwd: approval.cwd,
        machine: machine ?? client,
        client,
        agent,
        terminal: paneId,
      });
      if (ruled.effect !== "ask" && ruled.ruleId) {
        const label = ruled.effect === "allow" ? approval.allow_option : approval.deny_option;
        const optionIndex = parsed.questions[0]?.options.findIndex((opt) => opt.label === label);
        const item = redactedQuestions[0];
        const selected = optionIndex === undefined ? undefined : item?.options[optionIndex];
        if (item && selected) {
          const result: PiBrokerAnsweredResult = {
            status: "answered",
            requestId,
            answers: [
              {
                index: 0,
                header: item.header,
                question: item.question,
                selectedOptions: [selected.label],
                customText: null,
                rawText: null,
                resolvedBy: `rule:${ruled.ruleId}`,
                answeredAt: nowMs,
              },
            ],
            cancelled: false,
            resolvedAt: nowMs,
          };
          this.db
            .prepare(
              `INSERT INTO pi_question_broker (
                 request_id, client, session_id, machine, agent, pane_id, herdr_group_key,
                 questions_json, answers_json, current_index, active_question_id,
                 state, due_at, created_at, expires_at, resolved_at, result_json
               ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, 'answered', NULL, ?, ?, ?, ?)`,
            )
            .run(
              requestId,
              client,
              sessionId,
              machine,
              agent,
              paneId,
              herdrGroupKey,
              JSON.stringify(redactedQuestions),
              JSON.stringify(result.answers),
              nowMs,
              expiresAt,
              nowMs,
              JSON.stringify(result),
            );
          void this.writeBrokerDoc(requestId, result, machine);
          const record = this.get(requestId);
          if (!record) throw new Error(`Failed to persist broker request "${requestId}"`);
          return {
            requestId,
            status: record.state,
            activeQuestionId: null,
            herdrGroupKey,
            dueAt: null,
            expiresAt,
            deduplicated: false,
            record,
          };
        }
      }
    }
    const effectiveDwellSeconds = parsed.desk_dwell_seconds ?? this.defaultDeskDwellSeconds;
    const presenceState = this.presence.getState();
    const shouldDefer = presenceState === "active" && effectiveDwellSeconds > 0;
    const dueAt = shouldDefer ? nowMs + effectiveDwellSeconds * 1000 : null;

    let surfaced: QuestionRecord | null = null;
    let superseded: QuestionRecord[] = [];
    let persistedRecord: PiBrokerRecord | null = null;

    const tx = this.db.transaction(() => {
      if (shouldDefer) {
        this.db
          .prepare(
            `INSERT INTO pi_question_broker (
               request_id, client, session_id, machine, agent, pane_id, herdr_group_key,
               questions_json, answers_json, current_index, active_question_id,
               state, due_at, created_at, expires_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, NULL, 'deferred', ?, ?, ?)`,
          )
          .run(
            requestId,
            client,
            sessionId,
            machine,
            agent,
            paneId,
            herdrGroupKey,
            JSON.stringify(redactedQuestions),
            dueAt,
            nowMs,
            expiresAt,
          );

        persistedRecord = {
          requestId,
          client,
          sessionId,
          machine,
          agent,
          paneId,
          herdrGroupKey,
          questions: redactedQuestions,
          answers: [],
          currentIndex: 0,
          activeQuestionId: null,
          state: "deferred",
          dueAt,
          createdAt: nowMs,
          expiresAt,
          resolvedAt: null,
          dismissedAt: null,
          cancelReason: null,
          result: null,
        };
        return;
      }

      superseded = this.withdrawSupersededNonBrokerQuestionsInTx(herdrGroupKey, nowMs);
      const created = this.createSurfacedQuestionInTx(
        {
          sessionId,
          machine,
          agent,
          paneId,
          herdrGroupKey,
          expiresAt,
        },
        redactedQuestions,
        0,
        nowMs,
      );

      this.db
        .prepare(
          `INSERT INTO pi_question_broker (
             request_id, client, session_id, machine, agent, pane_id, herdr_group_key,
             questions_json, answers_json, current_index, active_question_id,
             state, due_at, created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, ?, 'open', NULL, ?, ?)`,
        )
        .run(
          requestId,
          client,
          sessionId,
          machine,
          agent,
          paneId,
          herdrGroupKey,
          JSON.stringify(redactedQuestions),
          created.id,
          nowMs,
          expiresAt,
        );

      surfaced = created;
      persistedRecord = {
        requestId,
        client,
        sessionId,
        machine,
        agent,
        paneId,
        herdrGroupKey,
        questions: redactedQuestions,
        answers: [],
        currentIndex: 0,
        activeQuestionId: created.id,
        state: "open",
        dueAt: null,
        createdAt: nowMs,
        expiresAt,
        resolvedAt: null,
        dismissedAt: null,
        cancelReason: null,
        result: null,
      };
    });

    tx();

    if (!persistedRecord) {
      throw new Error(`Failed to persist broker request "${requestId}"`);
    }
    const finalRecord: PiBrokerRecord = persistedRecord;

    for (const old of superseded) {
      this.emitQuestionResolved(old, "withdrawn", "broker:superseded");
    }

    if (shouldDefer && dueAt !== null) {
      this.armDwellTimer(requestId, dueAt);
    } else if (surfaced) {
      this.emitQuestionRequested(surfaced);
    }

    return {
      requestId: finalRecord.requestId,
      status: finalRecord.state,
      activeQuestionId: finalRecord.activeQuestionId,
      herdrGroupKey: finalRecord.herdrGroupKey,
      dueAt: finalRecord.dueAt,
      expiresAt: finalRecord.expiresAt,
      deduplicated: false,
      record: finalRecord,
    };
  }

  /**
   * Immediately promotes all non-expired `deferred` broker requests (called on `active -> away`).
   */
  promoteForAway(nowMs = this.now()): PiBrokerRecord[] {
    this.expireDue(nowMs);
    const rows = this.db
      .prepare(
        `SELECT request_id FROM pi_question_broker
         WHERE state = 'deferred' AND expires_at > ?
         ORDER BY created_at ASC, request_id ASC`,
      )
      .all(nowMs) as Array<{ request_id: string }>;

    const promoted: PiBrokerRecord[] = [];
    for (const row of rows) {
      const record = this.promoteRequest(row.request_id, nowMs);
      if (record) {
        promoted.push(record);
      }
    }
    return promoted;
  }

  /**
   * Promotes any non-expired `deferred` broker requests whose `due_at <= nowMs`.
   */
  flushDeferredDue(nowMs = this.now()): PiBrokerRecord[] {
    this.expireDue(nowMs);
    const rows = this.db
      .prepare(
        `SELECT request_id FROM pi_question_broker
         WHERE state = 'deferred'
           AND due_at IS NOT NULL
           AND due_at <= ?
           AND expires_at > ?
         ORDER BY due_at ASC, request_id ASC`,
      )
      .all(nowMs, nowMs) as Array<{ request_id: string }>;

    const promoted: PiBrokerRecord[] = [];
    for (const row of rows) {
      const record = this.promoteRequest(row.request_id, nowMs);
      if (record) {
        promoted.push(record);
      }
    }
    return promoted;
  }

  /**
   * Records a user's answer to an active broker-owned question.
   * Advances to the next question in multi-question requests, or finalizes the request,
   * wakes waiters, and writes the terminal result to the federated doc best-effort.
   */
  ownsQuestion(questionId: string): boolean {
    const row = this.db
      .prepare(
        `SELECT 1 FROM pi_question_broker
          WHERE active_question_id = ? AND state = 'open'
          LIMIT 1`,
      )
      .get(questionId);
    return row !== null;
  }

  /**
   * Detaches the surfaced mobile/Unharness prompt for an open broker request without cancelling
   * the remote Pi prompt (does not write a terminal broker doc or wake waiters).
   *
   * Stops escalations and removes the card from `listOpen()` / `listActiveHerdrGroupKeys()`,
   * while keeping `hasActiveForHerdrGroupKey()` active until the remote pane resolves or expires
   * so Herdr does not re-relay duplicate prompts while the user handles it at the machine.
   */
  dismissByQuestionId(questionId: string, nowMs = this.now()): boolean {
    const updated = this.db
      .prepare(
        `UPDATE pi_question_broker
         SET active_question_id = NULL,
             dismissed_at = ?
         WHERE active_question_id = ? AND state = 'open'`,
      )
      .run(nowMs, questionId);
    return updated.changes === 1;
  }

  async handleQuestionAnswered(
    questionId: string,
    answer: HandleBrokerAnswerInput,
  ): Promise<HandleBrokerAnswerResult> {
    const nowMs = this.now();
    let nextSurfaced: QuestionRecord | null = null;
    let completedResult: PiBrokerAnsweredResult | null = null;
    let completedMachine: string | null = null;
    let handledRequestId: string | null = null;

    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT * FROM pi_question_broker
           WHERE active_question_id = ? AND state = 'open'`,
        )
        .get(questionId) as BrokerRow | null;
      if (!row) return;

      const record = rowToRecord(row);
      const currentItem = record.questions[record.currentIndex];
      if (!currentItem) return;

      const parsedAnswer = parseBrokerAnswer(currentItem, record.currentIndex, answer, nowMs);
      const updatedAnswers = [...record.answers, parsedAnswer];
      const nextIndex = record.currentIndex + 1;

      if (nextIndex < record.questions.length) {
        const nextQuestion = this.createSurfacedQuestionInTx(
          {
            sessionId: record.sessionId,
            machine: record.machine,
            agent: record.agent,
            paneId: record.paneId,
            herdrGroupKey: record.herdrGroupKey,
            expiresAt: record.expiresAt,
          },
          record.questions,
          nextIndex,
          nowMs,
        );

        const updated = this.db
          .prepare(
            `UPDATE pi_question_broker
             SET answers_json = ?, current_index = ?, active_question_id = ?
             WHERE request_id = ? AND state = 'open' AND active_question_id = ?`,
          )
          .run(
            JSON.stringify(updatedAnswers),
            nextIndex,
            nextQuestion.id,
            record.requestId,
            questionId,
          );
        if (updated.changes !== 1) return;

        nextSurfaced = nextQuestion;
        handledRequestId = record.requestId;
        return;
      }

      const result: PiBrokerAnsweredResult = {
        status: "answered",
        requestId: record.requestId,
        answers: updatedAnswers,
        cancelled: false,
        resolvedAt: nowMs,
      };

      const updated = this.db
        .prepare(
          `UPDATE pi_question_broker
           SET state = 'answered',
               answers_json = ?,
               active_question_id = NULL,
               resolved_at = ?,
               result_json = ?
           WHERE request_id = ? AND state = 'open' AND active_question_id = ?`,
        )
        .run(
          JSON.stringify(updatedAnswers),
          nowMs,
          JSON.stringify(result),
          record.requestId,
          questionId,
        );
      if (updated.changes !== 1) return;

      completedResult = result;
      completedMachine = record.machine;
      handledRequestId = record.requestId;
    });

    tx();

    if (!handledRequestId) {
      return { handled: false };
    }

    if (nextSurfaced) {
      const surfacedQuestion: QuestionRecord = nextSurfaced;
      this.emitQuestionRequested(surfacedQuestion);
      return {
        handled: true,
        completed: false,
        requestId: handledRequestId,
        nextQuestionId: surfacedQuestion.id,
      };
    }

    if (completedResult) {
      const finalResult: PiBrokerAnsweredResult = completedResult;
      this.clearDwellTimer(handledRequestId);
      this.resolveWaiters(handledRequestId, finalResult);
      await this.writeBrokerDoc(handledRequestId, finalResult, completedMachine);
      return {
        handled: true,
        completed: true,
        requestId: handledRequestId,
        result: finalResult,
      };
    }

    return { handled: false };
  }

  /**
   * Atomically cancels a `deferred` or `open` broker request, withdraws any active
   * QuestionStore prompt, emits durable `question.resolved` (`withdrawn`), wakes waiters,
   * and writes the terminal doc best-effort.
   */
  async cancel(requestId: string, reason?: string): Promise<PiBrokerCancelledResult | null> {
    const nowMs = this.now();
    const cleanReason = reason?.trim() || undefined;
    let cancelledResult: PiBrokerCancelledResult | null = null;
    let withdrawnQuestion: QuestionRecord | null = null;
    let machine: string | null = null;

    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare(
          `SELECT * FROM pi_question_broker
           WHERE request_id = ? AND state IN ('deferred', 'open')`,
        )
        .get(requestId) as BrokerRow | null;
      if (!row) return;

      const result: PiBrokerCancelledResult = {
        status: "cancelled",
        requestId,
        cancelled: true,
        ...(cleanReason ? { reason: cleanReason } : {}),
        resolvedAt: nowMs,
      };

      const updated = this.db
        .prepare(
          `UPDATE pi_question_broker
           SET state = 'cancelled',
               active_question_id = NULL,
               due_at = NULL,
               resolved_at = ?,
               cancel_reason = ?,
               result_json = ?
           WHERE request_id = ? AND state IN ('deferred', 'open')`,
        )
        .run(nowMs, cleanReason ?? null, JSON.stringify(result), requestId);

      if (updated.changes !== 1) return;

      if (row.active_question_id) {
        withdrawnQuestion = this.questions.withdrawById(row.active_question_id, nowMs);
      }
      cancelledResult = result;
      machine = row.machine;
    });

    tx();

    if (!cancelledResult) return null;
    const finalResult: PiBrokerCancelledResult = cancelledResult;

    this.clearDwellTimer(requestId);
    if (withdrawnQuestion) {
      this.emitQuestionResolved(
        withdrawnQuestion,
        "withdrawn",
        cleanReason ? `broker:${cleanReason}` : "broker:cancelled",
      );
    }
    this.resolveWaiters(requestId, finalResult);
    await this.writeBrokerDoc(requestId, finalResult, machine);
    return finalResult;
  }

  /** Herdr group keys of every non-expired active request (for `fleet_status`). */
  listActiveHerdrGroupKeys(nowMs = this.now()): string[] {
    this.expireDue(nowMs);
    const rows = this.db
      .prepare(
        `SELECT DISTINCT herdr_group_key FROM pi_question_broker
         WHERE herdr_group_key IS NOT NULL
           AND state IN ('deferred', 'open')
           AND dismissed_at IS NULL`,
      )
      .all() as Array<{ herdr_group_key: string }>;
    return rows.map((row) => row.herdr_group_key);
  }

  /** Surfaced (`open`), non-expired, non-dismissed requests, oldest first. */
  listOpen(nowMs = this.now()): PiBrokerRecord[] {
    this.expireDue(nowMs);
    const rows = this.db
      .prepare(
        `SELECT * FROM pi_question_broker
         WHERE state = 'open' AND active_question_id IS NOT NULL AND dismissed_at IS NULL
         ORDER BY created_at ASC, request_id ASC`,
      )
      .all() as BrokerRow[];
    return rows.map(rowToRecord);
  }

  /**
   * Returns true if a non-expired `deferred` or `open` broker request already owns this Herdr target.
   */
  hasActiveForHerdrGroupKey(groupKey: string, nowMs = this.now()): boolean {
    const keys = expandHerdrGroupKeyAliases(groupKey);
    if (keys.length === 0) return false;
    this.expireDue(nowMs);
    const placeholders = keys.map(() => "?").join(", ");
    const row = this.db
      .prepare(
        `SELECT 1 AS ok FROM pi_question_broker
         WHERE herdr_group_key IN (${placeholders}) AND state IN ('deferred', 'open')
         LIMIT 1`,
      )
      .get(...keys) as { ok: number } | null;
    return row !== null;
  }

  /**
   * Cancels all `deferred` and `open` broker requests correlated to a Herdr group key.
   */
  async cancelByHerdrGroupKey(
    groupKey: string,
    reason?: string,
  ): Promise<PiBrokerCancelledResult[]> {
    const keys = expandHerdrGroupKeyAliases(groupKey);
    if (keys.length === 0) return [];
    const placeholders = keys.map(() => "?").join(", ");

    const rows = this.db
      .prepare(
        `SELECT request_id FROM pi_question_broker
         WHERE herdr_group_key IN (${placeholders}) AND state IN ('deferred', 'open')
         ORDER BY created_at ASC, request_id ASC`,
      )
      .all(...keys) as Array<{ request_id: string }>;

    const results: PiBrokerCancelledResult[] = [];
    for (const row of rows) {
      const res = await this.cancel(row.request_id, reason);
      if (res) {
        results.push(res);
      }
    }
    return results;
  }

  /**
   * Atomically expires all overdue `deferred` and `open` broker requests fail-closed,
   * withdraws any active QuestionStore prompts, emits durable `question.resolved` (`expired`),
   * and resolves waiters with `{ status: "expired" }`.
   */
  expireDue(nowMs = this.now()): PiBrokerExpiredResult[] {
    const expiredItems: Array<{
      result: PiBrokerExpiredResult;
      withdrawn: QuestionRecord | null;
      machine: string | null;
    }> = [];

    const tx = this.db.transaction(() => {
      const rows = this.db
        .prepare(
          `SELECT * FROM pi_question_broker
           WHERE state IN ('deferred', 'open') AND expires_at <= ?
           ORDER BY created_at ASC, request_id ASC`,
        )
        .all(nowMs) as BrokerRow[];

      const updateStmt = this.db.prepare(
        `UPDATE pi_question_broker
         SET state = 'expired',
             active_question_id = NULL,
             due_at = NULL,
             resolved_at = ?,
             result_json = ?
         WHERE request_id = ? AND state IN ('deferred', 'open')`,
      );

      for (const row of rows) {
        const result: PiBrokerExpiredResult = {
          status: "expired",
          requestId: row.request_id,
          cancelled: true,
          resolvedAt: nowMs,
        };
        const updated = updateStmt.run(nowMs, JSON.stringify(result), row.request_id);
        if (updated.changes !== 1) continue;

        const withdrawn = row.active_question_id
          ? this.questions.withdrawById(row.active_question_id, nowMs)
          : null;
        expiredItems.push({ result, withdrawn, machine: row.machine });
      }
    });

    tx();

    for (const item of expiredItems) {
      this.clearDwellTimer(item.result.requestId);
      if (item.withdrawn) {
        this.emitQuestionResolved(item.withdrawn, "expired", "broker:expired");
      }
      this.resolveWaiters(item.result.requestId, item.result);
      void this.writeBrokerDoc(item.result.requestId, item.result, item.machine);
    }

    return expiredItems.map((item) => item.result);
  }

  /** Returns the current broker record (expiring it first if overdue), or `null` if unknown. */
  get(requestId: string): PiBrokerRecord | null {
    const row = this.db
      .prepare("SELECT * FROM pi_question_broker WHERE request_id = ?")
      .get(requestId) as BrokerRow | null;
    if (!row) return null;

    if ((row.state === "deferred" || row.state === "open") && row.expires_at <= this.now()) {
      this.expireDue(this.now());
      const refreshed = this.db
        .prepare("SELECT * FROM pi_question_broker WHERE request_id = ?")
        .get(requestId) as BrokerRow | null;
      return refreshed ? rowToRecord(refreshed) : null;
    }

    return rowToRecord(row);
  }

  private toPendingResult(record: PiBrokerRecord): PiBrokerPendingResult {
    return {
      status: record.state === "deferred" ? "deferred" : "pending",
      requestId: record.requestId,
      currentIndex: record.currentIndex,
      totalQuestions: record.questions.length,
      activeQuestionId: record.activeQuestionId,
      dueAt: record.dueAt,
      expiresAt: record.expiresAt,
    };
  }

  /**
   * Waits up to `timeoutMs` for a broker request to reach a terminal state (`answered`,
   * `cancelled`, or `expired`). Never auto-answers; returns `{ status: "pending" | "deferred", ... }`
   * on timeout or abort, or `null` if the request does not exist.
   */
  async waitForResult(
    requestId: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<PiBrokerWaitResult | null> {
    const initial = this.get(requestId);
    if (!initial) return null;
    if (initial.result) return initial.result;

    const clampedTimeoutMs = Math.max(0, Math.min(Math.floor(timeoutMs), MAX_TIMEOUT_MS));
    if (clampedTimeoutMs === 0 || signal?.aborted) {
      return this.toPendingResult(initial);
    }

    return new Promise<PiBrokerWaitResult | null>((resolve) => {
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let expiryHandle: ReturnType<typeof setTimeout> | null = null;

      const cleanup = () => {
        if (timeoutHandle) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        if (expiryHandle) {
          clearTimeout(expiryHandle);
          expiryHandle = null;
        }
        const set = this.waiters.get(requestId);
        if (set) {
          set.delete(onResolved);
          if (set.size === 0) {
            this.waiters.delete(requestId);
          }
        }
        if (signal) {
          signal.removeEventListener("abort", onAbortOrTimeout);
        }
      };

      const finish = (value: PiBrokerWaitResult | null) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      };

      const onResolved = (result: PiBrokerTerminalResult) => {
        finish(result);
      };

      const onAbortOrTimeout = () => {
        const latest = this.get(requestId);
        if (!latest) {
          finish(null);
          return;
        }
        if (latest.result) {
          finish(latest.result);
          return;
        }
        finish(this.toPendingResult(latest));
      };

      let set = this.waiters.get(requestId);
      if (!set) {
        set = new Set();
        this.waiters.set(requestId, set);
      }
      set.add(onResolved);

      // Re-check immediately after registering to avoid missing a synchronous resolution.
      const rechecked = this.get(requestId);
      if (!rechecked) {
        finish(null);
        return;
      }
      if (rechecked.result) {
        finish(rechecked.result);
        return;
      }

      if (signal) {
        signal.addEventListener("abort", onAbortOrTimeout, { once: true });
      }

      timeoutHandle = setTimeout(onAbortOrTimeout, clampedTimeoutMs);
      timeoutHandle.unref?.();

      const msUntilExpiry = rechecked.expiresAt - this.now();
      if (msUntilExpiry > 0 && msUntilExpiry < clampedTimeoutMs) {
        expiryHandle = setTimeout(
          () => {
            this.expireDue(this.now());
            onAbortOrTimeout();
          },
          Math.min(msUntilExpiry + 1, MAX_TIMEOUT_MS),
        );
        expiryHandle.unref?.();
      }
    });
  }

  /** Clears all pending dwell timers cleanly. */
  stop(): void {
    for (const timer of this.dwellTimers.values()) {
      clearTimeout(timer);
    }
    this.dwellTimers.clear();
  }
}
