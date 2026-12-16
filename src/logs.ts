import { constants } from "node:fs";
import { type FileHandle, open } from "node:fs/promises";
import { join } from "node:path";
import { StringEnum, Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";

const MAX_LOG_READ_BYTES = 32 * 1024;
const ALLOWED_LOG_FILES = {
  stderr: "agent.err.log",
  stdout: "agent.log",
} as const;

export type LogStreamName = keyof typeof ALLOWED_LOG_FILES;

const SECRET_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi,
  /\bX-API-Key\s*:\s*[^\s,;]+/gi,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{16,}\b/g,
  /\b\d{6,12}:[A-Za-z0-9_-]{20,}\b/g, // Telegram bot tokens
  /\b(xox[baprs]-[A-Za-z0-9-]{12,})\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
];

/** Redacts token-like patterns before returning log excerpts to the model. */
export function redactLogText(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

/**
 * Reads the trailing bounded slice of `.state/agent.log` or `.state/agent.err.log`
 * with `O_NOFOLLOW` and secret redaction for safe self-diagnosis.
 */
export async function readAgentLogTail(
  stateDir: string,
  stream: LogStreamName = "stderr",
  lines = 80,
): Promise<{ file: string; lines: string[]; truncated: boolean }> {
  const filename = ALLOWED_LOG_FILES[stream];
  const fullPath = join(stateDir, filename);
  const clampedLines = Math.min(Math.max(lines, 1), 200);

  let handle: FileHandle;
  try {
    handle = await open(fullPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { file: filename, lines: [], truncated: false };
    }
    throw error;
  }

  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error(`Unsafe log file: ${filename}`);
    const size = stat.size;
    const readSize = Math.min(size, MAX_LOG_READ_BYTES);
    const offset = Math.max(0, size - readSize);
    const buf = Buffer.alloc(readSize);
    if (readSize > 0) {
      await handle.read(buf, 0, readSize, offset);
    }
    const raw = redactLogText(buf.toString("utf8"));
    const split = raw.split("\n").filter((l, idx, arr) => !(idx === arr.length - 1 && l === ""));
    const truncated = offset > 0 || split.length > clampedLines;
    return {
      file: filename,
      lines: split.slice(-clampedLines),
      truncated,
    };
  } finally {
    await handle.close();
  }
}

export function createLogTools(stateDir: string) {
  const agentLogs = defineTool({
    name: "agent_logs",
    description:
      "Read the trailing redacted lines from this agent's own launchd stdout/stderr log files inside .state/ for self-diagnosis after errors or restarts.",
    parameters: Type.Object(
      {
        stream: Type.Optional(StringEnum(["stderr", "stdout"] as const)),
        lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args) {
      const result = await readAgentLogTail(stateDir, args.stream ?? "stderr", args.lines ?? 80);
      return { content: [{ type: "text", text: JSON.stringify(result) }] };
    },
  });

  return [agentLogs];
}
