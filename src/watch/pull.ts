import type { TrustProfile } from "../config-primitives.ts";
import type { WatchPullSourceConfig } from "./extension.ts";
import { buildWatchSnapshot, type WatchSnapshot } from "./store.ts";

/** Default post-quantum hybrid SSH key exchange algorithm (OpenSSH 9.9+). */
export const DEFAULT_PQ_KEX_ALGORITHMS = "mlkem768x25519-sha256";

const SSH_KEX_ALGORITHMS_RE = /^[a-zA-Z0-9][a-zA-Z0-9._@+,-]{0,255}$/;
const MAX_REMOTE_FILE_BYTES = 5 * 1024 * 1024; // 5 MiB safety bound

export interface WatchPullCommandResult {
  stdout: Uint8Array;
  stderr: string;
  exitCode: number;
}

export type WatchPullCommandRunner = (argv: string[]) => Promise<WatchPullCommandResult>;

export const defaultWatchPullRunner: WatchPullCommandRunner = async (argv) => {
  const proc = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe" });
  const [stdoutBuf, stderrText, exitCode] = await Promise.all([
    new Response(proc.stdout).arrayBuffer(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return {
    stdout: new Uint8Array(stdoutBuf),
    stderr: stderrText,
    exitCode,
  };
};

function remoteDirExpr(repoPath: string): string {
  const clean = repoPath.replace(/\/+$/, "");
  if (clean.startsWith("~/")) {
    return `"$HOME/${clean.slice(2)}"`;
  }
  return `"${clean}"`;
}

function remoteStateFilePath(repoPath: string, filename: string): string {
  const clean = repoPath.replace(/\/+$/, "");
  if (clean.startsWith("~/")) {
    return `"$HOME/${clean.slice(2)}/.state/${filename}"`;
  }
  return `"${clean}/.state/${filename}"`;
}

/**
 * Builds hardened non-interactive SSH client arguments enforcing BatchMode,
 * strict host key checking (compatible with read-only rootfs and mounted
 * known_hosts), connect timeout, and post-quantum key exchange.
 */
export function buildSshBaseArgs(kexAlgorithms?: string): string[] {
  const kex = kexAlgorithms ?? DEFAULT_PQ_KEX_ALGORITHMS;
  if (!SSH_KEX_ALGORITHMS_RE.test(kex)) {
    throw new Error(`Invalid SSH KexAlgorithms value: "${kex}"`);
  }
  return [
    "ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ConnectTimeout=8",
    "-o",
    `KexAlgorithms=${kex}`,
  ];
}

export function buildRemoteReadArgs(
  sshTarget: string,
  repoPath: string,
  kind: "inbox" | "followups",
  trustProfile: TrustProfile = "standard",
  kexAlgorithms?: string,
): string[] {
  const relayFile = kind === "inbox" ? "relay-inbox.json" : "relay-followups.json";
  const relayPath = remoteStateFilePath(repoPath, relayFile);
  if (trustProfile === "restricted") {
    const remoteCmd =
      kind === "inbox"
        ? `if [ -f ${relayPath} ]; then cat ${relayPath}; else echo "restricted host missing required .state/relay-inbox.json" >&2; exit 66; fi`
        : `if [ -f ${relayPath} ]; then cat ${relayPath}; fi`;
    return [...buildSshBaseArgs(kexAlgorithms), "--", sshTarget, remoteCmd];
  }
  const fallbackFile = kind === "inbox" ? "inbox.json" : "followups.json";
  const fallbackPath = remoteStateFilePath(repoPath, fallbackFile);
  return [
    ...buildSshBaseArgs(kexAlgorithms),
    "--",
    sshTarget,
    `if [ -f ${relayPath} ]; then cat ${relayPath}; elif [ -f ${fallbackPath} ]; then cat ${fallbackPath}; fi`,
  ];
}

export function buildLeaseRenewArgs(
  source: Pick<
    WatchPullSourceConfig,
    "ssh" | "path" | "lease_ttl_seconds" | "passthrough_priority" | "bun_bin" | "kex_algorithms"
  >,
): string[] | null {
  if (!source.lease_ttl_seconds || source.lease_ttl_seconds <= 0) {
    return null;
  }

  const repoDir = remoteDirExpr(source.path);
  let resolveBun: string;
  if (source.bun_bin) {
    const cleanBin = source.bun_bin.replace(/\/+$/, "");
    const binExpr = cleanBin.startsWith("~/") ? `"$HOME/${cleanBin.slice(2)}"` : `"${cleanBin}"`;
    resolveBun = `BUN=${binExpr}`;
  } else {
    resolveBun = [
      "BUN=$(command -v bun 2>/dev/null || true)",
      'for c in "$HOME/.local/share/mise/shims/bun" "$HOME/.bun/bin/bun" "/opt/homebrew/bin/bun"; do if [ -z "$BUN" ] && [ -x "$c" ]; then BUN="$c"; fi; done',
      'if [ -z "$BUN" ]; then echo "bun not found on remote host" >&2; exit 127; fi',
    ].join("; ");
  }

  const leaseCmd = `cd ${repoDir} && "$BUN" src/lease.ts renew --ttl ${source.lease_ttl_seconds}s --passthrough ${source.passthrough_priority} --consumer agent`;
  const remoteCmd = `${resolveBun}; ${leaseCmd}`;

  return [...buildSshBaseArgs(source.kex_algorithms), "--", source.ssh, remoteCmd];
}

export async function readRemoteWatchFile(
  sshTarget: string,
  repoPath: string,
  kind: "inbox" | "followups",
  trustProfile: TrustProfile = "standard",
  kexAlgorithms?: string,
  runner: WatchPullCommandRunner = defaultWatchPullRunner,
): Promise<string | null> {
  const argv = buildRemoteReadArgs(sshTarget, repoPath, kind, trustProfile, kexAlgorithms);
  const { stdout, stderr, exitCode } = await runner(argv);

  if (exitCode !== 0) {
    throw new Error(`ssh ${sshTarget} failed (exit ${exitCode}): ${stderr.trim() || "unknown"}`);
  }
  if (stdout.byteLength > MAX_REMOTE_FILE_BYTES) {
    throw new Error(`remote ${kind}.json exceeds ${MAX_REMOTE_FILE_BYTES} bytes`);
  }
  if (stdout.byteLength === 0) return null;
  return new TextDecoder().decode(stdout);
}

export async function renewRemoteWatchLease(
  source: WatchPullSourceConfig,
  runner: WatchPullCommandRunner = defaultWatchPullRunner,
): Promise<boolean> {
  const argv = buildLeaseRenewArgs(source);
  if (!argv) return false;

  const { stderr, exitCode } = await runner(argv);
  if (exitCode !== 0) {
    throw new Error(
      `lease renew on ${source.ssh} failed (exit ${exitCode}): ${stderr.trim() || "unknown"}`,
    );
  }
  return true;
}

export interface WatchPullSourceResult {
  host: string;
  ok: boolean;
  sources: number;
  items: number;
  followups: number;
  leaseRenewed?: boolean;
  leaseError?: string;
  error?: string;
}

export interface WatchPullCycleResult {
  succeeded: number;
  failed: number;
  results: WatchPullSourceResult[];
}

export interface WatchPullCycleOptions {
  sources: readonly WatchPullSourceConfig[];
  resolveTrustProfile: (host: string) => TrustProfile;
  deliverSnapshot: (snapshot: WatchSnapshot, source: WatchPullSourceConfig) => Promise<void> | void;
  skipLeaseRenewal?: boolean;
  runner?: WatchPullCommandRunner;
  onSourceError?: (host: string, error: Error) => void;
  onLeaseError?: (host: string, error: Error) => void;
}

export async function runWatchPullCycle(
  options: WatchPullCycleOptions,
): Promise<WatchPullCycleResult> {
  const runner = options.runner ?? defaultWatchPullRunner;
  let succeeded = 0;
  let failed = 0;
  const results: WatchPullSourceResult[] = [];

  for (const source of options.sources) {
    try {
      const trustProfile = options.resolveTrustProfile(source.host);
      const [inboxJson, followupsJson] = await Promise.all([
        readRemoteWatchFile(
          source.ssh,
          source.path,
          "inbox",
          trustProfile,
          source.kex_algorithms,
          runner,
        ),
        readRemoteWatchFile(
          source.ssh,
          source.path,
          "followups",
          trustProfile,
          source.kex_algorithms,
          runner,
        ),
      ]);
      if (trustProfile === "restricted" && inboxJson === null) {
        throw new Error(
          `restricted host "${source.host}" returned empty .state/relay-inbox.json (fail-closed)`,
        );
      }

      const snapshot = buildWatchSnapshot(source.host, inboxJson, followupsJson);
      await options.deliverSnapshot(snapshot, source);

      let leaseRenewed: boolean | undefined;
      let leaseError: string | undefined;
      if (!options.skipLeaseRenewal && source.lease_ttl_seconds > 0) {
        try {
          leaseRenewed = await renewRemoteWatchLease(source, runner);
        } catch (err) {
          leaseRenewed = false;
          const errorObj = err instanceof Error ? err : new Error(String(err));
          leaseError = errorObj.message;
          options.onLeaseError?.(source.host, errorObj);
        }
      }

      succeeded += 1;
      results.push({
        host: snapshot.host,
        ok: true,
        sources: snapshot.sources.length,
        items: snapshot.items.length,
        followups: snapshot.followups.length,
        ...(leaseRenewed !== undefined ? { leaseRenewed } : {}),
        ...(leaseError !== undefined ? { leaseError } : {}),
      });
    } catch (err) {
      failed += 1;
      const errorObj = err instanceof Error ? err : new Error(String(err));
      options.onSourceError?.(source.host, errorObj);
      results.push({
        host: source.host,
        ok: false,
        sources: 0,
        items: 0,
        followups: 0,
        error: errorObj.message,
      });
    }
  }

  return { succeeded, failed, results };
}

export interface WatchPullSchedulerOptions extends WatchPullCycleOptions {
  intervalSeconds: number;
  /** Run an immediate pull cycle when start() is called (default true). */
  runOnStart?: boolean;
  onCycleComplete?: (result: WatchPullCycleResult) => void;
}

/**
 * Overlap-safe periodic Watch pull scheduler for running SSH snapshot pulls
 * and consumer-lease renewals directly inside the agent daemon.
 */
export class WatchPullScheduler {
  private readonly options: WatchPullSchedulerOptions;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight: Promise<WatchPullCycleResult> | null = null;
  private started = false;
  private stopped = false;
  private skippedOverlaps = 0;
  private completedCycles = 0;

  constructor(options: WatchPullSchedulerOptions) {
    this.options = options;
  }

  get isRunning(): boolean {
    return this.inFlight !== null;
  }

  get skippedOverlapCount(): number {
    return this.skippedOverlaps;
  }

  get completedCycleCount(): number {
    return this.completedCycles;
  }

  start(): void {
    if (this.started || this.stopped) return;
    if (this.options.intervalSeconds <= 0 || this.options.sources.length === 0) return;

    this.started = true;
    const intervalMs = this.options.intervalSeconds * 1000;
    this.timer = setInterval(() => {
      void this.triggerNow();
    }, intervalMs);
    this.timer.unref?.();

    if (this.options.runOnStart ?? true) {
      void this.triggerNow();
    }
  }

  triggerNow(): Promise<WatchPullCycleResult | null> {
    if (this.stopped) return Promise.resolve(null);
    if (this.inFlight !== null) {
      this.skippedOverlaps += 1;
      return Promise.resolve(null);
    }

    const cycle = runWatchPullCycle(this.options)
      .then((result) => {
        this.completedCycles += 1;
        this.options.onCycleComplete?.(result);
        return result;
      })
      .finally(() => {
        if (this.inFlight === cycle) {
          this.inFlight = null;
        }
      });

    this.inFlight = cycle;
    return cycle;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inFlight !== null) {
      await this.inFlight.catch(() => {});
    }
  }
}
