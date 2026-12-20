import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface ResolveAgentVersionOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly appRoot?: string;
}

const FULL_GIT_SHA_RE = /^[0-9a-f]{40}$/i;

function normalizeVersion(raw: string): string {
  return FULL_GIT_SHA_RE.test(raw) ? raw.slice(0, 7) : raw;
}

function parseVersionFile(raw: string): string | null {
  const line = raw.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (!line) return null;
  const stripped = line.replace(/^agent\s+/i, "").trim();
  return stripped || null;
}

export function resolveAgentVersion(options: ResolveAgentVersionOptions = {}): string {
  const env = options.env ?? process.env;
  const fromEnv = env.AGENT_VERSION?.trim() || env.AGENT_GIT_SHA?.trim();
  if (fromEnv) {
    return normalizeVersion(fromEnv);
  }

  const appRoot = options.appRoot ?? resolve(import.meta.dir, "..");
  const versionPath = resolve(appRoot, ".version");
  if (existsSync(versionPath)) {
    try {
      const parsed = parseVersionFile(readFileSync(versionPath, "utf8"));
      if (parsed) {
        return normalizeVersion(parsed);
      }
    } catch {
      // Fall through to git / dev fallback.
    }
  }

  try {
    const proc = Bun.spawnSync(["git", "-C", appRoot, "rev-parse", "--short", "HEAD"], {
      stdout: "pipe",
      stderr: "ignore",
    });
    if (proc.exitCode === 0) {
      const sha = new TextDecoder().decode(proc.stdout).trim();
      if (sha) {
        return sha;
      }
    }
  } catch {
    // Fall through to dev fallback.
  }

  return "dev";
}
