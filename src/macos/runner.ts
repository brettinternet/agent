export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandRunner {
  exec(
    argv: readonly string[],
    options?: { stdin?: string; cwd?: string; timeoutMs?: number; maxOutputBytes?: number },
  ): Promise<CommandResult>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;

async function readStreamBounded(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const remaining = maxBytes - total;
      if (remaining > 0) {
        chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
        total += Math.min(value.byteLength, remaining);
      }
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * Argv-only subprocess runner (never invokes a shell). Enforces hard timeouts
 * and bounded stdout/stderr collection so misbehaving macOS apps cannot hang or OOM the daemon.
 */
export const bunCommandRunner: CommandRunner = {
  async exec(argv, options = {}) {
    if (argv.length === 0) throw new Error("Empty command argv");
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;

    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
      HOME: process.env.HOME ?? "",
      LANG: process.env.LANG ?? "en_US.UTF-8",
    };
    if (process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;

    const proc = Bun.spawn([...argv], {
      cwd: options.cwd,
      stdin: options.stdin !== undefined ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env,
    });

    if (options.stdin !== undefined && proc.stdin) {
      proc.stdin.write(options.stdin);
      proc.stdin.end();
    }

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, timeoutMs);

    try {
      const [stdout, stderr, exitCode] = await Promise.all([
        readStreamBounded(proc.stdout, maxOutputBytes),
        readStreamBounded(proc.stderr, maxOutputBytes),
        proc.exited,
      ]);
      if (timedOut) {
        throw new Error(`Command timed out after ${timeoutMs}ms: ${argv[0]}`);
      }
      return { exitCode, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  },
};

/**
 * Runs a static JXA (JavaScript for Automation) script with structured JSON payload
 * passed strictly as argv[0] — never interpolated into script source.
 */
export async function runJxa<T>(
  runner: CommandRunner,
  script: string,
  payload: unknown,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<T> {
  const result = await runner.exec(
    ["/usr/bin/osascript", "-l", "JavaScript", "-e", script, "--", JSON.stringify(payload)],
    { timeoutMs },
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().slice(0, 300) || `exit ${result.exitCode}`;
    throw new Error(`macOS automation failed: ${detail}`);
  }
  const output = result.stdout.trim();
  if (!output) return null as T;
  return JSON.parse(output) as T;
}
