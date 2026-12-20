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

const AUTH_HEADER_RE =
  /\b(X-Auth-Token\s*:\s*|X-Plex-Token\s*:\s*|X-Api-Key\s*:\s*|Authorization\s*:\s*(?:(?:Token|Bearer|Basic)\s+)?)([^\s,"';]+)/gi;
const BASIC_AUTH_RE = /\bBasic\s+[A-Za-z0-9+/=]{6,}\b/gi;
const TOKEN_SCHEME_RE = /\bToken\s+[A-Za-z0-9._~+/=-]{6,}\b/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\b/g;
const URL_CREDENTIALS_RE = /\b(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi;
const SENSITIVE_QUERY_PARAM_RE =
  /([?&](?:X-Plex-Token|access_token|token|api_key|apikey|auth|password|secret)=)([^&\s"']+)/gi;
const SENSITIVE_ENV_ASSIGN_RE =
  /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH)[A-Z0-9_]*)=([^\s,"';]+)/gi;
const SENSITIVE_HOST_PATH_RE =
  /(?:\/(?:Users|home|root|etc|var\/lib|proc|sys|private\/etc|Library\/Application Support)\/[^\s"',)}\]]+|[A-Za-z]:\\(?:Users|Windows)\\[^\s"',)}\]]+)/g;

export interface RedactSecretTextOptions {
  redactHostPaths?: boolean;
}

/**
 * Redacts explicit secrets, auth headers (Bearer/Basic/Token/X-Auth-Token/X-Plex-Token/X-Api-Key),
 * JWTs, URL credentials, sensitive query parameters, secret-like env assignments,
 * common provider tokens (via `redactLogText`), and optionally sensitive host paths.
 */
export function redactSecretText(
  text: string,
  secrets: readonly (string | undefined)[] = [],
  options: RedactSecretTextOptions = {},
): string {
  let out = text;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 4) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  out = out.replace(AUTH_HEADER_RE, "$1[REDACTED]");
  out = out.replace(BASIC_AUTH_RE, "Basic [REDACTED]");
  out = out.replace(TOKEN_SCHEME_RE, "Token [REDACTED]");
  out = out.replace(JWT_RE, "[REDACTED]");
  out = out.replace(URL_CREDENTIALS_RE, "$1[REDACTED]:[REDACTED]@");
  out = out.replace(SENSITIVE_QUERY_PARAM_RE, "$1[REDACTED]");
  out = out.replace(SENSITIVE_ENV_ASSIGN_RE, "$1=[REDACTED]");
  if (options.redactHostPaths) {
    out = out.replace(SENSITIVE_HOST_PATH_RE, "[REDACTED_PATH]");
  }
  out = redactLogText(out);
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
