import { spawn, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type SandboxRuntime = "python" | "sh";

export type SandboxLimitExceeded = "cpu" | "memory" | "processes" | "time" | "scratch";

export interface SandboxLimits {
  /** Max CPU seconds (POSIX RLIMIT_CPU). */
  readonly cpuSeconds: number;
  /** Max memory in MiB (POSIX RLIMIT_AS on Linux + process-group RSS watchdog). */
  readonly memoryMb: number;
  /** Max concurrent processes in the request's process group (RLIMIT_NPROC on Linux + PGID watchdog). */
  readonly maxProcesses: number;
  /** Max wall-clock execution time in milliseconds. */
  readonly timeoutMs: number;
  /** Max total scratch bytes in the per-request working directory (RLIMIT_FSIZE + directory quota). */
  readonly scratchBytes: number;
  /** Max number of output files collected from outputs/. */
  readonly maxOutputFiles: number;
  /** Max total bytes across all collected output files. */
  readonly maxOutputBytes: number;
  /** Max bytes retained for stdout and stderr each. */
  readonly maxLogBytes: number;
}

export const DEFAULT_SANDBOX_LIMITS: SandboxLimits = {
  cpuSeconds: 15,
  memoryMb: 512,
  maxProcesses: 32,
  timeoutMs: 30_000,
  scratchBytes: 64 * 1024 * 1024,
  maxOutputFiles: 16,
  maxOutputBytes: 16 * 1024 * 1024,
  maxLogBytes: 16_384,
};

export interface SandboxInputFile {
  readonly filename: string;
  readonly mimeType: string;
  readonly data: Uint8Array;
}

export interface SandboxOutputFile {
  readonly filename: string;
  readonly mimeType: string;
  readonly data: Uint8Array;
}

export interface SandboxRunRequest {
  readonly runtime: SandboxRuntime;
  readonly script: string;
  readonly inputs: readonly SandboxInputFile[];
  readonly limits?: Partial<SandboxLimits>;
}

export interface SandboxRunOptions {
  /** Root directory under which per-request working directories are created. */
  readonly scratchRoot?: string;
  /** Override detected UID (for testing unprivileged user enforcement). */
  readonly uid?: number | null;
  /** Override platform (for testing). */
  readonly platform?: NodeJS.Platform;
  /** Python executable path (defaults to resolved python3). */
  readonly pythonBin?: string;
  /** POSIX shell executable path (defaults to /bin/sh). */
  readonly shBin?: string;
  /** Watchdog polling interval in milliseconds (default: 30). */
  readonly watchdogIntervalMs?: number;
  /**
   * Require and run the per-request Linux inner sandbox (bubblewrap or Landlock LSM).
   * Defaults to true (fail-closed: refuses to run if no inner sandbox can start).
   * Set to false only in unit tests exercising rlimits/watchdogs on non-Linux hosts.
   */
  readonly enableBwrap?: boolean;
  /** Optional override for probing the per-request inner sandbox (for testing). */
  readonly probeInnerSandbox?: () => InnerSandboxProbeResult;
}

export type InnerSandboxKind = "bwrap" | "landlock" | "none";

export interface InnerSandboxProbeResult {
  readonly ok: boolean;
  readonly kind: InnerSandboxKind;
  readonly detail: string;
  readonly bin?: string;
  readonly helperPath?: string;
}

export interface SandboxRunResult {
  readonly ok: boolean;
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly limitExceeded: SandboxLimitExceeded | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly outputs: readonly SandboxOutputFile[];
  readonly durationMs: number;
  readonly workDirName: string;
}

const SAFE_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".html": "text/html",
  ".htm": "text/html",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
};

export function validateSafeFilename(filename: string): string {
  if (
    !filename ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("..") ||
    filename.includes("\0") ||
    !SAFE_FILENAME_RE.test(filename)
  ) {
    throw new Error(
      `Invalid sandbox filename "${filename}": must be a safe relative filename matching ${SAFE_FILENAME_RE.source}`,
    );
  }
  return filename;
}

export function inferMimeTypeFromFilename(filename: string): string {
  const ext = extname(filename).toLowerCase();
  return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

function clampLimits(overrides?: Partial<SandboxLimits>): SandboxLimits {
  return {
    cpuSeconds: Math.max(1, Math.floor(overrides?.cpuSeconds ?? DEFAULT_SANDBOX_LIMITS.cpuSeconds)),
    memoryMb: Math.max(4, Math.floor(overrides?.memoryMb ?? DEFAULT_SANDBOX_LIMITS.memoryMb)),
    maxProcesses: Math.max(
      1,
      Math.floor(overrides?.maxProcesses ?? DEFAULT_SANDBOX_LIMITS.maxProcesses),
    ),
    timeoutMs: Math.max(100, Math.floor(overrides?.timeoutMs ?? DEFAULT_SANDBOX_LIMITS.timeoutMs)),
    scratchBytes: Math.max(
      1024,
      Math.floor(overrides?.scratchBytes ?? DEFAULT_SANDBOX_LIMITS.scratchBytes),
    ),
    maxOutputFiles: Math.max(
      1,
      Math.floor(overrides?.maxOutputFiles ?? DEFAULT_SANDBOX_LIMITS.maxOutputFiles),
    ),
    maxOutputBytes: Math.max(
      1024,
      Math.floor(overrides?.maxOutputBytes ?? DEFAULT_SANDBOX_LIMITS.maxOutputBytes),
    ),
    maxLogBytes: Math.max(
      256,
      Math.floor(overrides?.maxLogBytes ?? DEFAULT_SANDBOX_LIMITS.maxLogBytes),
    ),
  };
}

function buildSanitizedPath(pythonBin: string): string {
  const dirs = new Set<string>(["/usr/local/bin", "/usr/bin", "/bin"]);
  const lastSlash = pythonBin.lastIndexOf("/");
  if (lastSlash > 0) {
    dirs.add(pythonBin.slice(0, lastSlash));
  }
  return [...dirs].join(":");
}

async function computeDirectoryBytes(dir: string): Promise<number> {
  let total = 0;
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch {
    return 0;
  }
  for (const name of entries) {
    const full = join(dir, name);
    try {
      const st = await lstat(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        total += await computeDirectoryBytes(full);
      } else if (st.isFile()) {
        total += st.size;
      }
    } catch {
      // File may have been deleted concurrently by the child script.
    }
  }
  return total;
}

interface ProcessGroupStats {
  readonly count: number;
  readonly rssKb: number;
}

function readProcessGroupStats(pgid: number): ProcessGroupStats | null {
  const res = spawnSync("ps", ["-e", "-o", "pid=,pgid=,rss="], {
    encoding: "utf8",
    timeout: 500,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (res.status !== 0 || typeof res.stdout !== "string") return null;
  let count = 0;
  let rssKb = 0;
  for (const line of res.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    if (parts.length < 3) continue;
    const rowPgid = Number.parseInt(parts[1] ?? "", 10);
    if (rowPgid !== pgid) continue;
    count += 1;
    const rowRss = Number.parseInt(parts[2] ?? "", 10);
    if (Number.isFinite(rowRss) && rowRss > 0) {
      rssKb += rowRss;
    }
  }
  return { count, rssKb };
}

function killProcessGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
}

const DEFAULT_LANDLOCK_HELPER = join(dirname(fileURLToPath(import.meta.url)), "landlock-exec.py");

export interface ProbeInnerSandboxOptions {
  readonly platform?: NodeJS.Platform;
  readonly pythonBin?: string;
  readonly landlockHelperPath?: string;
}

/**
 * Probes whether a kernel-enforced per-request inner sandbox can start on this host:
 * 1. Linux bubblewrap (`bwrap`) with mount/PID/network namespace isolation
 * 2. Linux Landlock LSM (`landlock-exec.py`) for hardened `cap_drop: ALL` /
 *    `no-new-privileges: true` containers where unprivileged user namespaces are restricted
 *
 * Returns `{ ok: false, kind: "none", detail }` when neither can start so callers
 * fail closed rather than silently falling back to an unsandboxed shell.
 */
export function probeInnerSandbox(options: ProbeInnerSandboxOptions = {}): InnerSandboxProbeResult {
  const platform = options.platform ?? process.platform;
  if (platform !== "linux") {
    return {
      ok: false,
      kind: "none",
      detail: `per-request inner sandbox requires Linux (current platform: ${platform})`,
    };
  }

  let bwrapReason = "bwrap not found in PATH";
  const bwrap = Bun.which("bwrap");
  if (bwrap) {
    const probe = spawnSync(
      bwrap,
      [
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--unshare-net",
        "--unshare-pid",
        "--die-with-parent",
        "/bin/true",
      ],
      { timeout: 1_500, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    if (probe.status === 0) {
      return {
        ok: true,
        kind: "bwrap",
        detail: "bubblewrap (bwrap) per-request sandbox active",
        bin: bwrap,
      };
    }
    const errText = (probe.stderr || probe.error?.message || `exit ${probe.status}`).trim();
    bwrapReason = errText.split("\n")[0] ?? `exit ${probe.status}`;
  }

  const pythonBin = options.pythonBin ?? Bun.which("python3") ?? "python3";
  const helperPath = options.landlockHelperPath ?? DEFAULT_LANDLOCK_HELPER;
  let landlockReason = `helper not found at ${helperPath}`;
  if (existsSync(helperPath)) {
    const probe = spawnSync(pythonBin, ["-I", helperPath, "--probe"], {
      timeout: 1_500,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (probe.status === 0) {
      const abi = (probe.stdout || "").trim() || "landlock";
      return {
        ok: true,
        kind: "landlock",
        detail: `Linux Landlock LSM per-request sandbox active (${abi})`,
        bin: pythonBin,
        helperPath,
      };
    }
    const errText = (probe.stderr || probe.error?.message || `exit ${probe.status}`).trim();
    landlockReason = errText.split("\n")[0] ?? `exit ${probe.status}`;
  }

  return {
    ok: false,
    kind: "none",
    detail: `per-request sandbox cannot start (bwrap: ${bwrapReason}; landlock: ${landlockReason})`,
  };
}

function buildRlimitShellCommand(limits: SandboxLimits, platform: NodeJS.Platform): string {
  // 512-byte blocks for POSIX `ulimit -f`; add 1 block minimum so small scripts still work.
  const fsizeBlocks = Math.max(1, Math.ceil(limits.scratchBytes / 512));
  // Set RLIMIT_CPU soft limit strictly below hard limit so Linux delivers SIGXCPU
  // at `cpuSeconds` (under dash, `ulimit -t N` sets soft == hard, causing Linux to
  // send SIGKILL instead of SIGXCPU), while still hard-killing 1 CPU second later
  // if a script traps or ignores SIGXCPU.
  const cmds: string[] = [
    `ulimit -S -t ${limits.cpuSeconds}`,
    `{ ulimit -H -t ${limits.cpuSeconds + 1} 2>/dev/null || true; }`,
    `ulimit -f ${fsizeBlocks}`,
  ];
  if (platform === "linux") {
    const memoryKb = limits.memoryMb * 1024;
    cmds.push(`ulimit -v ${memoryKb}`);
    cmds.push(`{ ulimit -u ${limits.maxProcesses} 2>/dev/null || true; }`);
  }
  cmds.push('exec "$@"');
  return cmds.join("; ");
}

function classifyLimitFromExit(
  exitCode: number | null,
  signal: string | null,
  stderr: string,
): SandboxLimitExceeded | null {
  if (signal === "SIGXCPU" || exitCode === 152) return "cpu";
  if (signal === "SIGXFSZ" || exitCode === 153) return "scratch";
  if (
    exitCode !== 0 &&
    /(?:MemoryError|Cannot allocate memory|std::bad_alloc|Out of memory)/i.test(stderr)
  ) {
    return "memory";
  }
  if (
    exitCode !== 0 &&
    /(?:File too large|EFBIG|No space left on device|Filesize limit exceeded)/i.test(stderr)
  ) {
    return "scratch";
  }
  if (
    exitCode !== 0 &&
    /(?:Resource temporarily unavailable|can't start new thread|fork: retry)/i.test(stderr)
  ) {
    return "processes";
  }
  return null;
}

/**
 * Executes a Python or POSIX shell script inside a fresh, per-request working directory
 * as an unprivileged user with CPU, memory, process, wall-time, and scratch limits.
 */
export async function runSandboxedScript(
  request: SandboxRunRequest,
  options: SandboxRunOptions = {},
): Promise<SandboxRunResult> {
  const startedAt = Date.now();
  const platform = options.platform ?? process.platform;
  const uid =
    options.uid !== undefined
      ? options.uid
      : typeof process.getuid === "function"
        ? process.getuid()
        : null;

  if (uid === 0) {
    throw new Error("Compute sandbox refuses to run as root (uid 0)");
  }

  const pythonBin = options.pythonBin ?? Bun.which("python3") ?? "python3";
  const shBin = options.shBin ?? "/bin/sh";
  const requireInnerSandbox = options.enableBwrap ?? true;
  let innerSandbox: InnerSandboxProbeResult | null = null;
  if (requireInnerSandbox) {
    innerSandbox = options.probeInnerSandbox
      ? options.probeInnerSandbox()
      : probeInnerSandbox({ platform, pythonBin });
    if (!innerSandbox.ok || innerSandbox.kind === "none") {
      throw new Error(`Compute sandbox refuses to run: ${innerSandbox.detail}`);
    }
  }

  const limits = clampLimits(request.limits);
  const scratchRoot = options.scratchRoot ?? tmpdir();
  await mkdir(scratchRoot, { recursive: true, mode: 0o700 });

  const workDir = await mkdtemp(join(scratchRoot, "sandbox-req-"));
  const workDirName = basename(workDir);
  const inputDir = join(workDir, "inputs");
  const outputDir = join(workDir, "outputs");
  const tmpDir = join(workDir, "tmp");

  try {
    await chmod(workDir, 0o700);
    await mkdir(inputDir, { mode: 0o700 });
    await mkdir(outputDir, { mode: 0o700 });
    await mkdir(tmpDir, { mode: 0o700 });

    // Validate and stage inputs (bounded by scratchBytes).
    let stagedBytes = Buffer.byteLength(request.script, "utf8");
    const seenInputs = new Set<string>();
    for (const input of request.inputs) {
      const safeName = validateSafeFilename(input.filename);
      if (seenInputs.has(safeName)) {
        throw new Error(`Duplicate sandbox input filename "${safeName}"`);
      }
      seenInputs.add(safeName);
      stagedBytes += input.data.byteLength;
      if (stagedBytes > limits.scratchBytes) {
        return {
          ok: false,
          exitCode: null,
          signal: null,
          limitExceeded: "scratch",
          stdout: "",
          stderr: `Staged inputs exceed scratch quota (${limits.scratchBytes} bytes)`,
          outputs: [],
          durationMs: Date.now() - startedAt,
          workDirName,
        };
      }
      await writeFile(join(inputDir, safeName), input.data, { mode: 0o600 });
    }

    const scriptFilename = request.runtime === "python" ? "script.py" : "script.sh";
    const scriptPath = join(workDir, scriptFilename);
    await writeFile(scriptPath, request.script, { mode: 0o600 });

    const execCmd =
      request.runtime === "python" ? [pythonBin, "-I", scriptPath] : [shBin, scriptPath];

    const rlimitCmd = buildRlimitShellCommand(limits, platform);

    let spawnBin: string;
    let spawnArgs: string[];
    if (innerSandbox?.kind === "bwrap") {
      spawnBin = innerSandbox.bin ?? Bun.which("bwrap") ?? "bwrap";
      spawnArgs = [
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--bind",
        workDir,
        workDir,
        "--chdir",
        workDir,
        "--unshare-net",
        "--unshare-pid",
        "--die-with-parent",
        shBin,
        "-c",
        rlimitCmd,
        "--",
        ...execCmd,
      ];
    } else if (innerSandbox?.kind === "landlock") {
      spawnBin = innerSandbox.bin ?? pythonBin;
      const helperPath = innerSandbox.helperPath ?? DEFAULT_LANDLOCK_HELPER;
      spawnArgs = [
        "-I",
        helperPath,
        "--workdir",
        workDir,
        "--",
        shBin,
        "-c",
        rlimitCmd,
        "--",
        ...execCmd,
      ];
    } else {
      spawnBin = shBin;
      spawnArgs = ["-c", rlimitCmd, "--", ...execCmd];
    }

    const childEnv: Record<string, string> = {
      PATH: buildSanitizedPath(pythonBin),
      HOME: workDir,
      TMPDIR: tmpDir,
      SANDBOX_WORK_DIR: workDir,
      SANDBOX_INPUT_DIR: inputDir,
      SANDBOX_OUTPUT_DIR: outputDir,
      MPLCONFIGDIR: tmpDir,
      PYTHONNOUSERSITE: "1",
      PYTHONDONTWRITEBYTECODE: "1",
      LC_ALL: "C.UTF-8",
    };

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    const stderrChunks: Buffer[] = [];
    let stderrBytes = 0;
    let watchdogLimit: SandboxLimitExceeded | null = null;

    const { exitCode, signal } = await new Promise<{
      exitCode: number | null;
      signal: string | null;
    }>((resolveRun, rejectRun) => {
      const child = spawn(spawnBin, spawnArgs, {
        cwd: workDir,
        env: childEnv,
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const childPid = child.pid;
      let finished = false;
      let polling = false;

      const triggerLimit = (kind: SandboxLimitExceeded) => {
        if (watchdogLimit !== null || finished) return;
        watchdogLimit = kind;
        if (childPid) killProcessGroup(childPid);
      };

      const wallTimer = setTimeout(() => {
        triggerLimit("time");
      }, limits.timeoutMs);

      const watchdogMs = Math.max(15, options.watchdogIntervalMs ?? 30);
      const watchdog = setInterval(() => {
        if (finished || polling || watchdogLimit !== null) return;
        polling = true;
        void (async () => {
          try {
            if (childPid) {
              const pgStats = readProcessGroupStats(childPid);
              if (pgStats) {
                if (pgStats.count > limits.maxProcesses) {
                  triggerLimit("processes");
                  return;
                }
                if (pgStats.rssKb > limits.memoryMb * 1024) {
                  triggerLimit("memory");
                  return;
                }
              }
            }
            const usedBytes = await computeDirectoryBytes(workDir);
            if (usedBytes > limits.scratchBytes) {
              triggerLimit("scratch");
            }
          } finally {
            polling = false;
          }
        })();
      }, watchdogMs);

      child.stdout?.on("data", (chunk: Buffer) => {
        if (stdoutBytes >= limits.maxLogBytes) return;
        const remaining = limits.maxLogBytes - stdoutBytes;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        stdoutChunks.push(slice);
        stdoutBytes += slice.byteLength;
      });

      child.stderr?.on("data", (chunk: Buffer) => {
        if (stderrBytes >= limits.maxLogBytes) return;
        const remaining = limits.maxLogBytes - stderrBytes;
        const slice = chunk.byteLength > remaining ? chunk.subarray(0, remaining) : chunk;
        stderrChunks.push(slice);
        stderrBytes += slice.byteLength;
      });

      const cleanupTimers = () => {
        finished = true;
        clearTimeout(wallTimer);
        clearInterval(watchdog);
        if (childPid) killProcessGroup(childPid);
      };

      child.once("error", (err) => {
        cleanupTimers();
        rejectRun(err);
      });

      child.once("close", (code, sig) => {
        cleanupTimers();
        resolveRun({ exitCode: code, signal: sig });
      });
    });

    const stdout = Buffer.concat(stdoutChunks).toString("utf8");
    const stderr = Buffer.concat(stderrChunks).toString("utf8");

    // Post-exit scratch quota verification (catches fast bursts that finish between polls).
    const finalScratchBytes = await computeDirectoryBytes(workDir);
    const limitExceeded: SandboxLimitExceeded | null =
      watchdogLimit ??
      (finalScratchBytes > limits.scratchBytes
        ? "scratch"
        : classifyLimitFromExit(exitCode, signal, stderr));

    if (limitExceeded !== null || exitCode !== 0) {
      return {
        ok: false,
        exitCode,
        signal,
        limitExceeded,
        stdout,
        stderr,
        outputs: [],
        durationMs: Date.now() - startedAt,
        workDirName,
      };
    }

    // Collect regular output files from outputs/ (reject symlinks, enforce count and byte caps).
    const outputNames = (await readdir(outputDir)).sort();
    const outputs: SandboxOutputFile[] = [];
    let totalOutputBytes = 0;

    for (const name of outputNames) {
      if (outputs.length >= limits.maxOutputFiles) {
        throw new Error(`Sandbox produced more than ${limits.maxOutputFiles} output files`);
      }
      const safeName = validateSafeFilename(name);
      const fullPath = join(outputDir, safeName);
      const st = await lstat(fullPath);
      if (st.isSymbolicLink() || !st.isFile()) continue;
      totalOutputBytes += st.size;
      if (totalOutputBytes > limits.maxOutputBytes) {
        throw new Error(
          `Sandbox outputs exceed maximum total size (${limits.maxOutputBytes} bytes)`,
        );
      }
      const data = new Uint8Array(await readFile(fullPath));
      outputs.push({
        filename: safeName,
        mimeType: inferMimeTypeFromFilename(safeName),
        data,
      });
    }

    return {
      ok: true,
      exitCode: 0,
      signal: null,
      limitExceeded: null,
      stdout,
      stderr,
      outputs,
      durationMs: Date.now() - startedAt,
      workDirName,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
