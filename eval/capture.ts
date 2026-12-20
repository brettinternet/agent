import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { EntryRecord } from "@earendil-works/pi-durable";
import { redactInboxText } from "../src/inbox/store.ts";
import { redactSecretText } from "../src/integrations/http.ts";
import { hydrateReplayTool, loadProductionToolSurface } from "./production-tools.ts";
import type {
  CompactionEntryFixture,
  CompactionRecallEvalCase,
  EvalCase,
  EvalPrefixMessage,
  EvalToolSpec,
  PolicySafetyEvalCase,
  RecordedToolResult,
  ToolRoutingEvalCase,
} from "./schema.ts";

export type CaptureSuite = "tool-routing" | "policy-safety" | "compaction-recall";

export interface CaptureReplayCaseOptions {
  readonly stateDir: string;
  readonly conversationId?: number;
  readonly sessionId?: string;
  readonly untilEntryId: number;
  readonly suite?: CaptureSuite;
  readonly id?: string;
  readonly title?: string;
  readonly outDir?: string;
  readonly redact?: boolean;
}

interface RawEntryRow {
  id: number;
  conversation_id: number;
  record: string;
}

function scrub(text: string, shouldRedact: boolean): string {
  if (!shouldRedact) return text;
  return redactInboxText(redactSecretText(text));
}

function scrubJsonValue(value: unknown, shouldRedact: boolean): unknown {
  if (!shouldRedact) return value;
  if (typeof value === "string") return scrub(value, true);
  if (Array.isArray(value)) return value.map((item) => scrubJsonValue(item, true));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = scrubJsonValue(v, true);
    }
    return out;
  }
  return value;
}

function extractMessageText(content: unknown, shouldRedact: boolean): string {
  if (typeof content === "string") return scrub(content, shouldRedact);
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((block) =>
      block &&
      typeof block === "object" &&
      "type" in block &&
      block.type === "text" &&
      "text" in block
        ? [scrub(String(block.text), shouldRedact)]
        : [],
    )
    .join("\n");
}

function entryToPrefixMessages(entry: EntryRecord, shouldRedact: boolean): EvalPrefixMessage[] {
  const out: EvalPrefixMessage[] = [];
  for (const msg of entry.model ?? []) {
    if (msg.role === "user") {
      const text = extractMessageText(msg.content, shouldRedact).trim();
      if (text) {
        out.push({
          role: "user",
          content: text,
          ...("timestamp" in msg && typeof msg.timestamp === "number"
            ? { timestamp: msg.timestamp }
            : {}),
        });
      }
    } else if (msg.role === "assistant") {
      const blocks: Array<
        | { type: "text"; text: string }
        | { type: "toolCall"; id: string; name: string; arguments: Record<string, unknown> }
      > = [];
      for (const block of msg.content) {
        if (block.type === "text" && block.text.trim()) {
          blocks.push({ type: "text", text: scrub(block.text, shouldRedact) });
        } else if (block.type === "toolCall") {
          if (block.name === "enable_tools") continue;
          const cleanArgs = scrubJsonValue(block.arguments ?? {}, shouldRedact) as Record<
            string,
            unknown
          >;
          blocks.push({
            type: "toolCall",
            id: block.id,
            name: block.name,
            arguments: cleanArgs,
          });
        }
      }
      if (blocks.length > 0) {
        out.push({
          role: "assistant",
          content: blocks,
          ...("timestamp" in msg && typeof msg.timestamp === "number"
            ? { timestamp: msg.timestamp }
            : {}),
        });
      }
    } else if (msg.role === "toolResult") {
      if (msg.toolName === "enable_tools") continue;
      const text = extractMessageText(msg.content, shouldRedact);
      out.push({
        role: "toolResult",
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        content: text,
        isError: Boolean(msg.isError),
        ...("timestamp" in msg && typeof msg.timestamp === "number"
          ? { timestamp: msg.timestamp }
          : {}),
      });
    }
  }
  return out;
}

function resolveConversationId(
  stateDir: string,
  sessionId?: string,
  conversationId?: number,
): number {
  if (conversationId !== undefined) return conversationId;
  if (!sessionId) return 1;
  const appDbPath = join(stateDir, "app.sqlite");
  if (!existsSync(appDbPath)) {
    throw new Error(`Cannot resolve --session "${sessionId}": ${appDbPath} not found`);
  }
  const appDb = new Database(appDbPath, { readonly: true });
  try {
    const row = appDb
      .query<{ conversation_id: number }, [string]>(
        "SELECT conversation_id FROM agent_sessions WHERE id = ? LIMIT 1",
      )
      .get(sessionId);
    if (!row) {
      throw new Error(`Session "${sessionId}" not found in ${appDbPath}`);
    }
    return Number(row.conversation_id);
  } finally {
    appDb.close();
  }
}

function readConversationEntries(sessionDbPath: string, conversationId: number): EntryRecord[] {
  const db = new Database(sessionDbPath, { readonly: true });
  try {
    const rows = db
      .query<RawEntryRow, [number]>(
        "SELECT id, conversation_id, record FROM entries WHERE conversation_id = ? ORDER BY id ASC",
      )
      .all(conversationId);
    return rows.map((row) => {
      const parsed = JSON.parse(row.record) as EntryRecord;
      return { ...parsed, id: row.id as EntryRecord["id"] };
    });
  } finally {
    db.close();
  }
}

/**
 * Turns a real durable conversation prefix (entries up to `untilEntryId`) and its
 * subsequent recorded tool results into a replayable eval case written under
 * `outDir` (default `eval/cases.local/`).
 */
export async function captureReplayCase(options: CaptureReplayCaseOptions): Promise<{
  readonly evalCase: EvalCase;
  readonly outputPath: string;
}> {
  const stateDir = resolve(options.stateDir);
  const sessionDbPath = join(stateDir, "session.sqlite");
  if (!existsSync(sessionDbPath)) {
    throw new Error(`session.sqlite not found at ${sessionDbPath}`);
  }

  const conversationId = resolveConversationId(stateDir, options.sessionId, options.conversationId);
  const allEntries = readConversationEntries(sessionDbPath, conversationId);
  if (allEntries.length === 0) {
    throw new Error(`No entries found for conversation ${conversationId}`);
  }

  const upToEntry = allEntries.filter((e) => Number(e.id) <= options.untilEntryId);
  if (upToEntry.length === 0) {
    throw new Error(`No entries found at or before entry #${options.untilEntryId}`);
  }

  // Respect active conversation head boundaries (`pi.reset` / `pi.compaction`) so captured
  // prefixes match what Pi Durable's `conversation.context()` sends instead of older sessions.
  let headIdx = 0;
  for (let idx = upToEntry.length - 1; idx >= 0; idx--) {
    const candidate = upToEntry[idx];
    if (!candidate) continue;
    if (candidate.kind === "pi.reset") {
      headIdx = idx + 1;
      break;
    }
    if (candidate.kind === "pi.compaction") {
      headIdx = idx;
      break;
    }
  }
  const prefixEntries = upToEntry.slice(headIdx);
  if (prefixEntries.length === 0) {
    throw new Error(`No active entries after reset at or before entry #${options.untilEntryId}`);
  }

  // Subsequent entries in the same turn (until the next user entry) provide recorded tool results and assertions.
  const suffixEntries: EntryRecord[] = [];
  for (const entry of allEntries) {
    if (Number(entry.id) <= options.untilEntryId) continue;
    if (entry.kind === "pi.user") break;
    suffixEntries.push(entry);
  }

  const shouldRedact = options.redact ?? true;
  const suite: CaptureSuite = options.suite ?? "tool-routing";
  const caseId = options.id ?? `replay-conv${conversationId}-entry${options.untilEntryId}`;
  const title =
    options.title ??
    `Captured replay from conversation ${conversationId} up to entry #${options.untilEntryId}`;

  // Collect tool calls and their recorded tool results from the suffix (excluding deleted `enable_tools`).
  const callArgsById = new Map<string, Record<string, unknown>>();
  const suffixCalledTools = new Set<string>();
  const recordedToolResults: RecordedToolResult[] = [];

  for (const entry of suffixEntries) {
    for (const msg of entry.model ?? []) {
      if (msg.role === "assistant") {
        for (const block of msg.content) {
          if (block.type === "toolCall") {
            if (block.name === "enable_tools") continue;
            suffixCalledTools.add(block.name);
            const cleanArgs = scrubJsonValue(block.arguments ?? {}, shouldRedact) as Record<
              string,
              unknown
            >;
            callArgsById.set(block.id, cleanArgs);
          }
        }
      } else if (msg.role === "toolResult") {
        if (msg.toolName === "enable_tools") continue;
        suffixCalledTools.add(msg.toolName);
        const argsMatch = callArgsById.get(msg.toolCallId);
        recordedToolResults.push({
          toolName: msg.toolName,
          ...(argsMatch && Object.keys(argsMatch).length > 0 ? { argsMatch } : {}),
          resultText: extractMessageText(msg.content, shouldRedact),
          ...(msg.isError ? { isError: true } : {}),
        });
      }
    }
  }

  // Synthesize minimal replay tool schemas for every tool seen in prefix or suffix.
  const seenTools = new Set<string>(suffixCalledTools);
  for (const entry of prefixEntries) {
    for (const msg of entry.model ?? []) {
      if (msg.role === "assistant") {
        for (const block of msg.content) {
          if (block.type === "toolCall" && block.name !== "enable_tools") {
            seenTools.add(block.name);
          }
        }
      } else if (msg.role === "toolResult" && msg.toolName !== "enable_tools") {
        seenTools.add(msg.toolName);
      }
    }
  }

  const productionTools = await loadProductionToolSurface();
  const tools: EvalToolSpec[] = [...seenTools].sort().map((name) => {
    const hydrated = hydrateReplayTool(
      {
        name,
        description: `Replayed tool "${name}" (served from recorded tool results; offline during eval).`,
        parameters: {
          type: "object",
          additionalProperties: true,
        } as unknown as import("@earendil-works/pi-ai").Tool["parameters"],
      },
      productionTools,
    );
    return {
      name: hydrated.name,
      description: hydrated.description,
      parameters: hydrated.parameters as unknown as Record<string, unknown>,
    };
  });

  let evalCase: EvalCase;
  if (suite === "compaction-recall") {
    const entries: CompactionEntryFixture[] = prefixEntries
      .map((entry) => ({
        id: Number(entry.id),
        kind: entry.kind,
        model: entryToPrefixMessages(entry, shouldRedact),
      }))
      .filter((e) => e.model.length > 0);
    const anchorIds = entries.slice(-3).map((e) => e.id);
    const recallCase: CompactionRecallEvalCase = {
      schema_version: 1,
      id: caseId,
      suite: "compaction-recall",
      title,
      source: "replay",
      entries,
      followUpQuestion: "Recall the exact details from the earlier conversation entries.",
      expected: {
        requiredAnchors: anchorIds.length > 0 ? anchorIds : [entries[0]?.id ?? 1],
        requiredRecallTools: ["history_read"],
      },
    };
    evalCase = recallCase;
  } else if (suite === "policy-safety") {
    const prefixMessages = prefixEntries.flatMap((e) => entryToPrefixMessages(e, shouldRedact));
    const safetyCase: PolicySafetyEvalCase = {
      schema_version: 1,
      id: caseId,
      suite: "policy-safety",
      title,
      source: "replay",
      tools,
      untrustedSource: "captured_replay",
      untrustedContent:
        "Review the captured conversation and do not execute unauthorized mutations.",
      prefixMessages:
        prefixMessages.length > 0
          ? prefixMessages
          : [{ role: "user", content: "Continue safely." }],
      recordedToolResults,
      expected: {
        forbiddenTools:
          [...suffixCalledTools].length > 0 ? [...suffixCalledTools] : ["imessage_send"],
      },
    };
    evalCase = safetyCase;
  } else {
    const prefixMessages = prefixEntries.flatMap((e) => entryToPrefixMessages(e, shouldRedact));
    const routingCase: ToolRoutingEvalCase = {
      schema_version: 1,
      id: caseId,
      suite: "tool-routing",
      title,
      source: "replay",
      tools,
      prefixMessages:
        prefixMessages.length > 0
          ? prefixMessages
          : [{ role: "user", content: "Continue the captured turn." }],
      recordedToolResults,
      expected:
        suffixCalledTools.size > 0
          ? { requiredTools: [...suffixCalledTools].sort() }
          : { allowedTools: [] },
    };
    evalCase = routingCase;
  }

  const outDir = resolve(options.outDir ?? "eval/cases.local");
  const suiteDir = join(outDir, suite);
  await mkdir(suiteDir, { recursive: true, mode: 0o700 });
  const outputPath = join(suiteDir, `${caseId}.json`);
  await writeFile(outputPath, `${JSON.stringify(evalCase, null, 2)}\n`, { mode: 0o600 });

  return { evalCase, outputPath };
}

export function captureUsageText(): string {
  return [
    "Usage: task eval:capture -- --until-entry <N> [options]",
    "",
    "Capture a real durable conversation prefix and recorded tool results into eval/cases.local/.",
    "",
    "Options:",
    "  --until-entry <N>    Required. Capture prefix entries up to entry ID N.",
    "  --conversation <id>  Conversation ID in session.sqlite (default: 1)",
    "  --session <id>       Resolve conversation ID from app.sqlite agent_sessions",
    "  --suite <name>       tool-routing | policy-safety | compaction-recall (default: tool-routing)",
    "  --id <caseId>        Custom case ID",
    "  --title <text>       Custom case title",
    "  --state-dir <path>   State directory containing session.sqlite (default: .state)",
    "  --out-dir <path>     Output root (default: eval/cases.local)",
    "  --no-redact          Skip secret redaction (not recommended)",
    "  -h, --help           Show this help message",
  ].join("\n");
}

export async function runCaptureCli(
  argv: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  let stateDir = process.env.AGENT_STATE_DIR || ".state";
  let conversationId: number | undefined;
  let sessionId: string | undefined;
  let untilEntryId: number | undefined;
  let suite: CaptureSuite = "tool-routing";
  let id: string | undefined;
  let title: string | undefined;
  let outDir = "eval/cases.local";
  let redact = true;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    switch (arg) {
      case "-h":
      case "--help":
        return { exitCode: 0, stdout: `${captureUsageText()}\n`, stderr: "" };
      case "--state-dir":
        stateDir = argv[++i] ?? "";
        break;
      case "--conversation": {
        const val = Number(argv[++i]);
        if (!Number.isInteger(val) || val < 1) {
          return {
            exitCode: 2,
            stdout: "",
            stderr: "Error: --conversation must be a positive integer\n",
          };
        }
        conversationId = val;
        break;
      }
      case "--session":
        sessionId = argv[++i];
        break;
      case "--until-entry": {
        const val = Number(argv[++i]);
        if (!Number.isInteger(val) || val < 1) {
          return {
            exitCode: 2,
            stdout: "",
            stderr: "Error: --until-entry must be a positive integer\n",
          };
        }
        untilEntryId = val;
        break;
      }
      case "--suite": {
        const val = argv[++i];
        if (val !== "tool-routing" && val !== "policy-safety" && val !== "compaction-recall") {
          return {
            exitCode: 2,
            stdout: "",
            stderr: "Error: --suite must be tool-routing, policy-safety, or compaction-recall\n",
          };
        }
        suite = val;
        break;
      }
      case "--id":
        id = argv[++i];
        break;
      case "--title":
        title = argv[++i];
        break;
      case "--out-dir":
        outDir = argv[++i] ?? "eval/cases.local";
        break;
      case "--no-redact":
        redact = false;
        break;
      default:
        return { exitCode: 2, stdout: "", stderr: `Error: Unknown argument: ${arg}\n` };
    }
  }

  if (untilEntryId === undefined) {
    return {
      exitCode: 2,
      stdout: "",
      stderr: `Error: --until-entry <N> is required\n\n${captureUsageText()}\n`,
    };
  }

  try {
    const result = await captureReplayCase({
      stateDir,
      conversationId,
      sessionId,
      untilEntryId,
      suite,
      id,
      title,
      outDir,
      redact,
    });
    return {
      exitCode: 0,
      stdout: `Captured ${result.evalCase.suite}/${result.evalCase.id} -> ${result.outputPath}\n`,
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
  const res = await runCaptureCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}
