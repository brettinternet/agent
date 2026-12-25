export interface CommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CommandExecOptions {
  stdin?: string;
  cwd?: string;
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** Strip inherited credentials/SSH agent and pin a minimal non-interactive environment. */
  sanitizedEnv?: boolean;
  /** Preserve HOME/PATH when a brokered read-only tool (e.g. brew/mise) needs user config. */
  preserveUserEnv?: boolean;
}

export interface CommandRunner {
  exec(argv: readonly string[], options?: CommandExecOptions): Promise<CommandResult>;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;
const FORCE_KILL_GRACE_MS = 500;

function buildCommandEnv(options: CommandExecOptions): Record<string, string> {
  if (options.sanitizedEnv) {
    const base: Record<string, string> = {
      HOME: options.preserveUserEnv ? (process.env.HOME ?? "/var/empty") : "/var/empty",
      LANG: "C",
      LC_ALL: "C",
      PATH: options.preserveUserEnv
        ? (process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin")
        : "/usr/bin:/bin:/usr/sbin:/sbin",
      TMPDIR: "/tmp",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_NO_LAZY_FETCH: "1",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_PAGER: "cat",
      GIT_TERMINAL_PROMPT: "0",
    };
    return base;
  }

  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
    HOME: process.env.HOME ?? "",
    LANG: process.env.LANG ?? "en_US.UTF-8",
  };
  if (process.env.SSH_AUTH_SOCK) env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
  return env;
}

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

    const env = buildCommandEnv(options);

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
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGTERM");
      forceKillTimer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Process already exited.
        }
      }, FORCE_KILL_GRACE_MS);
      forceKillTimer.unref?.();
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
      if (forceKillTimer) clearTimeout(forceKillTimer);
    }
  },
};

/**
 * Sanitized brokered runner for read-only system and Git tools: strips SSH_AUTH_SOCK,
 * pins HOME=/var/empty and minimal PATH, and disables Git global config/hooks/prompts.
 */
export const brokeredCommandRunner: CommandRunner = {
  exec(argv, options = {}) {
    return bunCommandRunner.exec(argv, { ...options, sanitizedEnv: true });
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
  maxOutputBytes?: number,
): Promise<T> {
  const result = await runner.exec(
    ["/usr/bin/osascript", "-l", "JavaScript", "-e", script, "--", JSON.stringify(payload)],
    { timeoutMs, ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}) },
  );
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim().slice(0, 300) || `exit ${result.exitCode}`;
    throw new Error(`macOS automation failed: ${detail}`);
  }
  const output = result.stdout.trim();
  if (!output) return null as T;
  return JSON.parse(output) as T;
}
