import { accessSync, constants, existsSync } from "node:fs";
import net from "node:net";
import { resolve } from "node:path";
import { type InnerSandboxProbeResult, probeInnerSandbox } from "./runner.ts";

export type SandboxIsolationCheckName =
  | "egress"
  | "state_mounts"
  | "env_secrets"
  | "unprivileged_user"
  | "container_runtime"
  | "inner_sandbox";

export interface SandboxIsolationCheck {
  readonly name: SandboxIsolationCheckName;
  readonly ok: boolean;
  readonly detail: string;
}

export interface SandboxIsolationReport {
  readonly ok: boolean;
  readonly uid: number | null;
  readonly platform: NodeJS.Platform;
  readonly checks: readonly SandboxIsolationCheck[];
}

export interface EgressProbeTarget {
  readonly host: string;
  readonly port: number;
}

export type TcpProbeFn = (
  host: string,
  port: number,
  timeoutMs: number,
) => Promise<{ readonly connected: boolean; readonly reason: string }>;

export interface IsolationCheckOptions {
  readonly env?: Record<string, string | undefined>;
  readonly cwd?: string;
  readonly uid?: number | null;
  readonly platform?: NodeJS.Platform;
  readonly egressTargets?: readonly EgressProbeTarget[];
  readonly egressTimeoutMs?: number;
  readonly probeTcp?: TcpProbeFn;
  readonly statePaths?: readonly string[];
  readonly containerSocketPaths?: readonly string[];
  readonly pathExists?: (path: string) => boolean;
  readonly probeInnerSandbox?: () => InnerSandboxProbeResult;
}

export const DEFAULT_EGRESS_PROBE_TARGETS: readonly EgressProbeTarget[] = [
  { host: "1.1.1.1", port: 443 },
  { host: "9.9.9.9", port: 443 },
];

export const DEFAULT_FORBIDDEN_STATE_PATHS: readonly string[] = [
  "/app/.state",
  "/.state",
  "/app/agent.local.yaml",
  "/app/SOUL.local.md",
  "/app/.env.local",
  "/app/agent.yaml",
];

export const DEFAULT_CONTAINER_SOCKET_PATHS: readonly string[] = [
  "/var/run/docker.sock",
  "/run/docker.sock",
  "/run/containerd/containerd.sock",
  "/run/podman/podman.sock",
  "/var/run/crio/crio.sock",
];

const SECRET_ENV_PATTERNS: readonly RegExp[] = [
  /(?:^|_)(?:API_KEY|TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL|AUTH|COOKIE|SIGNING_KEY)(?:$|_)/i,
  /^(?:ANTHROPIC|OPENAI|OPENROUTER|GEMINI|GOOGLE_API|TELEGRAM|WATCH_INGEST|AGENT_INBOX|AWS_SECRET|AWS_SESSION|GITHUB_TOKEN|GH_TOKEN|CLOUDFLARE|TAILSCALE|VAPID)/i,
];

export function findSecretEnvKeys(env: Record<string, string | undefined>): string[] {
  const matches: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (!value || value.trim().length === 0) continue;
    if (SECRET_ENV_PATTERNS.some((re) => re.test(key))) {
      matches.push(key);
    }
  }
  return matches.sort();
}

export function defaultTcpProbe(
  host: string,
  port: number,
  timeoutMs: number,
): Promise<{ readonly connected: boolean; readonly reason: string }> {
  return new Promise((resolveProbe) => {
    let settled = false;
    const socket = net.createConnection({ host, port });

    const finish = (connected: boolean, reason: string) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe({ connected, reason });
    };

    socket.setTimeout(timeoutMs, () => {
      finish(false, "timeout");
    });

    socket.once("connect", () => {
      finish(true, "connected");
    });

    socket.once("error", (err: NodeJS.ErrnoException) => {
      finish(false, err.code ?? err.message);
    });
  });
}

function defaultPathAccessible(targetPath: string): boolean {
  if (!existsSync(targetPath)) return false;
  try {
    accessSync(targetPath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Runs isolation self-checks from inside the compute sidecar:
 * 1. Outbound TCP egress is blocked
 * 2. Agent state and config mounts are absent/inaccessible
 * 3. No secret environment variables are present
 * 4. Process runs as an unprivileged user (uid > 0)
 * 5. No container runtime sockets are accessible
 * 6. Per-request inner sandbox (bubblewrap or Landlock LSM) can start
 */
export async function runSandboxIsolationChecks(
  options: IsolationCheckOptions = {},
): Promise<SandboxIsolationReport> {
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const platform = options.platform ?? process.platform;
  const uid =
    options.uid !== undefined
      ? options.uid
      : typeof process.getuid === "function"
        ? process.getuid()
        : null;
  const probeTcp = options.probeTcp ?? defaultTcpProbe;
  const pathAccessible = options.pathExists ?? defaultPathAccessible;
  const egressTargets = options.egressTargets ?? DEFAULT_EGRESS_PROBE_TARGETS;
  const egressTimeoutMs = options.egressTimeoutMs ?? 1_500;

  const checks: SandboxIsolationCheck[] = [];

  // 1. Egress check
  const reachableTargets: string[] = [];
  const blockedReasons: string[] = [];
  for (const target of egressTargets) {
    const res = await probeTcp(target.host, target.port, egressTimeoutMs);
    if (res.connected) {
      reachableTargets.push(`${target.host}:${target.port}`);
    } else {
      blockedReasons.push(`${target.host}:${target.port} (${res.reason})`);
    }
  }
  checks.push({
    name: "egress",
    ok: reachableTargets.length === 0,
    detail:
      reachableTargets.length === 0
        ? `outbound egress blocked (${blockedReasons.join(", ")})`
        : `outbound TCP egress succeeded to ${reachableTargets.join(", ")}`,
  });

  // 2. State and config mounts check
  const candidateStatePaths = new Set<string>(options.statePaths ?? DEFAULT_FORBIDDEN_STATE_PATHS);
  candidateStatePaths.add(resolve(cwd, ".state"));
  candidateStatePaths.add(resolve(cwd, "agent.local.yaml"));
  candidateStatePaths.add(resolve(cwd, ".env.local"));
  if (env.AGENT_STATE_DIR?.trim()) {
    candidateStatePaths.add(resolve(cwd, env.AGENT_STATE_DIR.trim()));
  }
  const accessibleStatePaths = [...candidateStatePaths].filter((p) => pathAccessible(p)).sort();
  checks.push({
    name: "state_mounts",
    ok: accessibleStatePaths.length === 0,
    detail:
      accessibleStatePaths.length === 0
        ? "no agent state or config mounts accessible"
        : `forbidden state/config path(s) accessible: ${accessibleStatePaths.join(", ")}`,
  });

  // 3. Environment secrets check
  const secretKeys = findSecretEnvKeys(env);
  checks.push({
    name: "env_secrets",
    ok: secretKeys.length === 0,
    detail:
      secretKeys.length === 0
        ? "no secret environment variables present"
        : `secret environment variable(s) present: ${secretKeys.join(", ")}`,
  });

  // 4. Unprivileged user check
  const isRoot = uid === 0;
  checks.push({
    name: "unprivileged_user",
    ok: !isRoot,
    detail: isRoot
      ? "running as root (uid 0)"
      : uid !== null
        ? `running as unprivileged uid ${uid}`
        : "unprivileged user (non-POSIX uid)",
  });

  // 5. Container runtime socket check
  const socketPaths = options.containerSocketPaths ?? DEFAULT_CONTAINER_SOCKET_PATHS;
  const accessibleSockets = socketPaths.filter((p) => pathAccessible(p));
  checks.push({
    name: "container_runtime",
    ok: accessibleSockets.length === 0,
    detail:
      accessibleSockets.length === 0
        ? "no container runtime sockets accessible"
        : `container runtime socket(s) accessible: ${accessibleSockets.join(", ")}`,
  });

  // 6. Per-request inner sandbox check (fail-closed)
  const innerSandbox = options.probeInnerSandbox
    ? options.probeInnerSandbox()
    : probeInnerSandbox({ platform });
  checks.push({
    name: "inner_sandbox",
    ok: innerSandbox.ok,
    detail: innerSandbox.detail,
  });

  return {
    ok: checks.every((c) => c.ok),
    uid,
    platform,
    checks,
  };
}
