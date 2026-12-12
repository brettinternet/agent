#!/usr/bin/env bun
/**
 * Noon lifecycle hook that pings a Healthchecks.io-compatible endpoint.
 * Reads private base URL and per-job UUIDs from Varlock-resolved env vars
 * (`.env.local`, never committed):
 *   HEALTHCHECK_BASE_URL        e.g. https://hc.example.com/ping
 *   WATCHDOG_HEALTHCHECK_UUID   per-job UUID for `watchdog`
 *   WATCH_PULL_HEALTHCHECK_UUID per-job UUID for `watch-pull`
 *
 * Exits 0 silently when no healthcheck is configured for the current NOON_JOB.
 * Never logs ping URLs or UUIDs.
 */

export interface PingPlan {
  job: string;
  status: string;
  url: string;
  failed: boolean;
}

const VALID_UUID_RE = /^[A-Za-z0-9_-]{8,128}$/;

export function envPrefixForJob(job: string): string {
  return job
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_");
}

export function resolveHealthcheckPing(env: Record<string, string | undefined>): PingPlan | null {
  const job = env.NOON_JOB?.trim();
  const status = env.NOON_STATUS?.trim() || "succeeded";
  if (!job) return null;

  const prefix = envPrefixForJob(job);
  const directUrl = env[`${prefix}_HEALTHCHECK_URL`]?.trim();
  const uuid = env[`${prefix}_HEALTHCHECK_UUID`]?.trim();
  const baseUrl = env.HEALTHCHECK_BASE_URL?.trim();

  let target = "";
  if (directUrl) {
    target = directUrl.replace(/\/+$/, "");
  } else if (baseUrl && uuid) {
    if (!VALID_UUID_RE.test(uuid)) {
      throw new Error(`Invalid healthcheck UUID format for job "${job}"`);
    }
    target = `${baseUrl.replace(/\/+$/, "")}/${uuid}`;
  } else {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    throw new Error(`Invalid healthcheck URL configured for job "${job}"`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Unsupported healthcheck URL protocol for job "${job}"`);
  }

  const failed = status === "failed" || status === "timed_out";
  return {
    job,
    status,
    url: failed ? `${target}/fail` : target,
    failed,
  };
}

export async function sendHealthcheckPing(
  env: Record<string, string | undefined>,
  fetchImpl: (url: string, init?: RequestInit) => Promise<Response> = fetch,
): Promise<boolean> {
  const plan = resolveHealthcheckPing(env);
  if (!plan) return false;

  const exitCode = env.NOON_EXIT_CODE?.trim() || "";
  const body = `job=${plan.job} status=${plan.status}${exitCode ? ` exit=${exitCode}` : ""}`;
  const response = await fetchImpl(plan.url, {
    method: "POST",
    headers: { "Content-Type": "text/plain; charset=utf-8" },
    body,
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`Healthcheck ping for "${plan.job}" returned HTTP ${response.status}`);
  }
  return true;
}

if (import.meta.main) {
  sendHealthcheckPing(process.env).catch((error) => {
    const message = error instanceof Error ? error.message : "Healthcheck ping failed";
    process.stderr.write(`${message}\n`);
    process.exit(1);
  });
}
