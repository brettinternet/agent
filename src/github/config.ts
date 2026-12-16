import { z } from "zod";
import { ENV_NAME_RE } from "../integrations/helpers.ts";

const GITHUB_OWNER_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;
const GITHUB_REPO_NAME_RE = /^[a-zA-Z0-9._-]{1,100}$/;

export function validateGithubOwner(rawOwner: string): string | null {
  const trimmed = rawOwner.trim();
  if (!trimmed || !GITHUB_OWNER_RE.test(trimmed)) {
    return `Invalid GitHub owner "${rawOwner}"`;
  }
  return null;
}

export function validateGithubRepoRef(rawRepo: string): string | null {
  const trimmed = rawRepo.trim();
  const parts = trimmed.split("/");
  if (parts.length !== 2) {
    return `Invalid GitHub repo "${rawRepo}" (expected "owner/repo")`;
  }
  const [owner, name] = parts;
  if (!owner || !GITHUB_OWNER_RE.test(owner)) {
    return `Invalid GitHub repo owner in "${rawRepo}"`;
  }
  if (!name || !GITHUB_REPO_NAME_RE.test(name) || name === "." || name === "..") {
    return `Invalid GitHub repo name in "${rawRepo}"`;
  }
  return null;
}

export function validateGithubApiBaseUrl(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return `GitHub api_base_url is not a valid URL: "${rawUrl}"`;
  }
  if (parsed.protocol !== "https:") {
    return `GitHub api_base_url must use https:// (got ${parsed.protocol})`;
  }
  if (parsed.username || parsed.password) {
    return "GitHub api_base_url must not contain embedded credentials";
  }
  if (parsed.search || parsed.hash) {
    return "GitHub api_base_url must not contain query parameters or fragments";
  }
  return null;
}

export const GithubConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    api_base_url: z.string().max(2048).default("https://api.github.com"),
    allowed_owners: z.array(z.string().min(1).max(100)).max(64).default([]),
    allowed_repos: z.array(z.string().min(3).max(200)).max(256).default([]),
    allow_mutations: z.boolean().default(false),
    token_env: z.string().regex(ENV_NAME_RE, "invalid env variable name").default("GITHUB_TOKEN"),
    timeout_ms: z.number().int().min(1000).max(60_000).default(15_000),
    max_output_chars: z.number().int().min(500).max(24_000).default(12_000),
  })
  .superRefine((val, ctx) => {
    const trimmedUrl = val.api_base_url.trim();
    const urlErr = validateGithubApiBaseUrl(trimmedUrl);
    if (urlErr) {
      ctx.addIssue({ code: "custom", path: ["api_base_url"], message: urlErr });
    }
    for (let i = 0; i < val.allowed_owners.length; i++) {
      const err = validateGithubOwner(val.allowed_owners[i] ?? "");
      if (err) {
        ctx.addIssue({ code: "custom", path: ["allowed_owners", i], message: err });
      }
    }
    for (let i = 0; i < val.allowed_repos.length; i++) {
      const err = validateGithubRepoRef(val.allowed_repos[i] ?? "");
      if (err) {
        ctx.addIssue({ code: "custom", path: ["allowed_repos", i], message: err });
      }
    }
    if (val.enabled && val.allowed_owners.length === 0 && val.allowed_repos.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["allowed_owners"],
        message:
          "github.enabled requires at least one entry in github.allowed_owners or github.allowed_repos (fail-closed)",
      });
    }
  });

export type GithubConfig = z.infer<typeof GithubConfigSchema>;
