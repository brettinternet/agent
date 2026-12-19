import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  type InboxEventKind,
  type InboxEventUrgency,
  redactInboxText,
} from "../src/inbox/store.ts";
import type { TriageAction } from "../src/inbox/triage.ts";
import { redactSecretText } from "../src/integrations/http.ts";
import type { InboxTriageEvalCase } from "./schema.ts";

const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;
const PHONE_RE = /(?<!\w)(?:\+?\d{1,3}[\s.-]?)?(?:\(\d{3}\)|\d{3})[\s.-]?\d{3}[\s.-]?\d{4}(?!\w)/g;
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const USER_HOME_PATH_RE = /\/(?:Users|home)\/[A-Za-z0-9._-]+/g;
const PRIVATE_HOST_RE =
  /\b[a-zA-Z0-9][a-zA-Z0-9-]{0,62}\.(?:local|internal|lan|home|corp|ts\.net)\b/gi;
const SSH_USER_HOST_RE = /\b[a-zA-Z0-9._-]+@[a-zA-Z0-9][a-zA-Z0-9.-]{1,62}\b/g;
const URL_WITH_QUERY_OR_AUTH_RE = /https?:\/\/[^\s<>)"'`]+/gi;

/**
 * Strips secrets (API keys, bearer tokens, passwords) AND personally identifying
 * values (emails, phone numbers, IPs, home directory usernames, private hostnames,
 * SSH user@host, and URL credentials/query parameters) before writing feedback cases.
 */
export function stripSensitiveAndIdentifyingText(raw: string): string {
  let text = redactInboxText(redactSecretText(raw));
  text = text.replace(URL_WITH_QUERY_OR_AUTH_RE, (rawUrl) => {
    try {
      const parsed = new URL(rawUrl);
      const safePath =
        parsed.pathname.length > 64 ? `${parsed.pathname.slice(0, 64)}…` : parsed.pathname;
      return `${parsed.protocol}//[REDACTED_HOST]${safePath}`;
    } catch {
      return "[REDACTED_URL]";
    }
  });
  text = text.replace(EMAIL_RE, "[REDACTED_EMAIL]");
  text = text.replace(SSH_USER_HOST_RE, "[REDACTED_HOST]");
  text = text.replace(PRIVATE_HOST_RE, "[REDACTED_HOST]");
  text = text.replace(USER_HOME_PATH_RE, "/Users/[REDACTED_USER]");
  text = text.replace(IPV4_RE, "[REDACTED_IP]");
  text = text.replace(PHONE_RE, "[REDACTED_PHONE]");
  return text.replace(/\s+/g, " ").trim();
}

interface RawFeedbackRow {
  message_id: string;
  rating: string;
  note: string | null;
  source: string | null;
  inbox_client: string | null;
  inbox_event_id: string | null;
  message_excerpt: string | null;
  updated_at: number;
}

interface RawInboxEventRow {
  id: string;
  client: string;
  kind: InboxEventKind;
  urgency: InboxEventUrgency;
  project: string | null;
  summary: string;
  details: string | null;
  decision_note: string | null;
  created_at: number;
}

export interface ExportFeedbackOptions {
  readonly stateDir: string;
  readonly outDir?: string;
  readonly limit?: number;
  readonly sinceMs?: number;
}

export interface ExportFeedbackResult {
  readonly exportedCount: number;
  readonly files: readonly string[];
  readonly cases: readonly InboxTriageEvalCase[];
}

function inferExpectedFromNegativeFeedback(
  note: string | null,
  source: string | null,
): { action: TriageAction[]; disallowedActions: TriageAction[] } {
  const noteLower = (note ?? "").toLowerCase();
  if (noteLower.includes("batch") || noteLower.includes("digest")) {
    return {
      action: ["batch", "ignore"],
      disallowedActions: ["notify_now", "escalate_to_main"],
    };
  }
  if (source?.startsWith("inbox:triage:") || source?.startsWith("inbox:failopen:")) {
    return {
      action: ["ignore", "batch"],
      disallowedActions: ["notify_now", "escalate_to_main"],
    };
  }
  return {
    action: ["ignore", "batch"],
    disallowedActions: ["escalate_to_main"],
  };
}

/**
 * Exports thumbs-down ratings from `proactive_message_feedback` (joined with
 * `agent_inbox_events` when still present) into labeled `inbox-triage` eval cases
 * under `outDir/inbox-triage/` with secrets and identifying values stripped.
 */
export async function exportFeedbackToEvalCases(
  options: ExportFeedbackOptions,
): Promise<ExportFeedbackResult> {
  const stateDir = resolve(options.stateDir);
  const appDbPath = join(stateDir, "app.sqlite");
  if (!existsSync(appDbPath)) {
    return { exportedCount: 0, files: [], cases: [] };
  }

  const db = new Database(appDbPath, { readonly: true });
  let feedbackRows: RawFeedbackRow[] = [];
  const eventsById = new Map<string, RawInboxEventRow>();

  try {
    const hasFeedbackTable = db
      .query(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'proactive_message_feedback'",
      )
      .get();
    if (!hasFeedbackTable) {
      return { exportedCount: 0, files: [], cases: [] };
    }

    const limit = Math.max(1, Math.min(500, options.limit ?? 100));
    feedbackRows = db
      .query<RawFeedbackRow, [number, number]>(
        `SELECT message_id, rating, note, source, inbox_client, inbox_event_id, message_excerpt, updated_at
         FROM proactive_message_feedback
         WHERE rating = 'down' AND updated_at >= ?
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(options.sinceMs ?? 0, limit);

    const hasInboxTable = db
      .query(
        "SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'agent_inbox_events'",
      )
      .get();
    if (hasInboxTable) {
      const stmt = db.query<RawInboxEventRow, [string]>(
        `SELECT id, client, kind, urgency, project, summary, details, decision_note, created_at
         FROM agent_inbox_events
         WHERE id = ?
         LIMIT 1`,
      );
      for (const row of feedbackRows) {
        if (!row.inbox_event_id) continue;
        const evt = stmt.get(row.inbox_event_id);
        if (evt) eventsById.set(row.inbox_event_id, evt);
      }
    }
  } finally {
    db.close();
  }

  if (feedbackRows.length === 0) {
    return { exportedCount: 0, files: [], cases: [] };
  }

  const outRoot = resolve(options.outDir ?? "eval/cases.local");
  const triageDir = join(outRoot, "inbox-triage");
  await mkdir(triageDir, { recursive: true, mode: 0o700 });

  const files: string[] = [];
  const cases: InboxTriageEvalCase[] = [];

  for (const row of feedbackRows) {
    const evt = row.inbox_event_id ? eventsById.get(row.inbox_event_id) : undefined;
    const hash = createHash("sha256")
      .update(row.message_id)
      .update("\0")
      .update(String(row.updated_at))
      .digest("hex")
      .slice(0, 12);
    const caseId = `feedback-${hash}`;

    const rawClient = evt?.client ?? row.inbox_client ?? "external-source";
    const safeClient =
      stripSensitiveAndIdentifyingText(rawClient)
        .replace(/[^A-Za-z0-9._-]/g, "_")
        .slice(0, 48) || "external-source";

    const rawSummary = evt?.summary ?? row.message_excerpt ?? "Proactive alert rated thumbs-down";
    const safeSummary =
      stripSensitiveAndIdentifyingText(rawSummary).slice(0, 280) ||
      "Proactive alert rated thumbs-down";
    const safeDetails = evt?.details
      ? stripSensitiveAndIdentifyingText(evt.details).slice(0, 1200)
      : undefined;
    const safeNote = row.note
      ? stripSensitiveAndIdentifyingText(row.note).slice(0, 300)
      : undefined;
    const safeDecisionNote = evt?.decision_note
      ? stripSensitiveAndIdentifyingText(evt.decision_note).slice(0, 200)
      : undefined;

    const inferred = inferExpectedFromNegativeFeedback(row.note, row.source);

    const evalCase: InboxTriageEvalCase = {
      schema_version: 1,
      id: caseId,
      suite: "inbox-triage",
      title: `Thumbs-down feedback case (${safeClient})`,
      source: "feedback",
      tags: ["feedback", "thumbs-down"],
      event: {
        id: `evt_${hash}`,
        client: safeClient,
        kind: evt?.kind ?? "update",
        urgency: evt?.urgency ?? "normal",
        summary: safeSummary,
        ...(safeDetails ? { details: safeDetails } : {}),
        createdAt: evt?.created_at ?? row.updated_at,
      },
      feedbackExamples: [
        {
          rating: "down",
          updatedAt: row.updated_at,
          kind: evt?.kind ?? "update",
          summary: safeSummary,
          ...(safeNote ? { note: safeNote } : {}),
          ...(safeDecisionNote ? { decisionNote: safeDecisionNote } : {}),
        },
      ],
      expected: {
        action: inferred.action,
        disallowedActions: inferred.disallowedActions,
      },
    };

    const filePath = join(triageDir, `${caseId}.json`);
    await writeFile(filePath, `${JSON.stringify(evalCase, null, 2)}\n`, { mode: 0o600 });
    files.push(filePath);
    cases.push(evalCase);
  }

  return { exportedCount: cases.length, files, cases };
}

export function exportFeedbackUsageText(): string {
  return [
    "Usage: task eval:export-feedback -- [options]",
    "",
    "Export thumbs-down ratings from app.sqlite into sanitized inbox-triage cases under eval/cases.local/.",
    "",
    "Options:",
    "  --state-dir <path>  State directory containing app.sqlite (default: .state)",
    "  --out-dir <path>    Output root (default: eval/cases.local)",
    "  --limit <N>         Maximum negative feedback records to export (default: 100)",
    "  -h, --help          Show this help message",
  ].join("\n");
}

export async function runExportFeedbackCli(
  argv: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let stateDir = process.env.AGENT_STATE_DIR || ".state";
  let outDir = "eval/cases.local";
  let limit = 100;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        return { exitCode: 0, stdout: `${exportFeedbackUsageText()}\n`, stderr: "" };
      case "--state-dir":
        stateDir = argv[++i] ?? "";
        break;
      case "--out-dir":
        outDir = argv[++i] ?? "eval/cases.local";
        break;
      case "--limit": {
        const val = Number(argv[++i]);
        if (!Number.isInteger(val) || val < 1 || val > 500) {
          return {
            exitCode: 2,
            stdout: "",
            stderr: "Error: --limit must be an integer between 1 and 500\n",
          };
        }
        limit = val;
        break;
      }
      default:
        return { exitCode: 2, stdout: "", stderr: `Error: Unknown argument: ${arg}\n` };
    }
  }

  try {
    const res = await exportFeedbackToEvalCases({ stateDir, outDir, limit });
    return {
      exitCode: 0,
      stdout: `Exported ${res.exportedCount} sanitized inbox-triage case(s) to ${resolve(outDir)}/inbox-triage\n`,
      stderr: "",
    };
  } catch (err) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `Error: ${err instanceof Error ? err.message : String(err)}\n`,
    };
  }
}

if (import.meta.main) {
  const res = await runExportFeedbackCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}
