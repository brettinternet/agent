import {
  type Dirent,
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { StringEnum, Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import { redactLogText } from "../logs.ts";
import { brokeredCommandRunner, type CommandRunner } from "../macos/runner.ts";
import {
  isPathInsideRoot,
  isSensitivePathInRoot,
  isSensitiveRelativePath,
} from "./sensitive-paths.ts";

const GIT = "/usr/bin/git";
const GIT_TIMEOUT_MS = 10_000;
const MAX_CAPTURE_BYTES = 512 * 1024;
const MAX_OUTPUT_CHARS = 16_000;
const MAX_BLAME_LINES = 200;
const MAX_DISCOVERED_REPOS = 50;
const DISCOVER_MAX_DEPTH = 2;

export const SKIP_DISCOVER_DIRS = new Set([
  "node_modules",
  ".worktrees",
  "dist",
  "build",
  "target",
  ".venv",
  "venv",
  "__pycache__",
  ".cache",
]);

export const GIT_INSPECT_ACTIONS = [
  "list_repos",
  "overview",
  "repo_health",
  "status",
  "branches",
  "stale_branches",
  "tags",
  "log",
  "diff",
  "list_files",
  "grep",
  "show_file",
  "blame",
  "file_history",
  "commit_details",
  "search_commits",
  "branch_divergence",
  "contributors",
  "hotspots",
  "stats",
] as const;

export type GitInspectAction = (typeof GIT_INSPECT_ACTIONS)[number];

export interface GitInspectInput {
  action: GitInspectAction;
  repository?: string;
  path?: string;
  revision?: string;
  base_revision?: string;
  head_revision?: string;
  query?: string;
  start_line?: number;
  end_line?: number;
  limit?: number;
  days?: number;
  staged?: boolean;
}

const BASE_GIT_ARGS = [
  "-c",
  "color.ui=false",
  "-c",
  "core.pager=cat",
  "-c",
  "pager.branch=false",
  "-c",
  "pager.log=false",
  "-c",
  "pager.diff=false",
  "-c",
  "diff.external=",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "credential.helper=",
  "-c",
  "mailmap.file=/dev/null",
  "-c",
  "mailmap.blob=",
] as const;

export function expandHome(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === "~") return homedir();
  if (trimmed.startsWith("~/")) return resolve(homedir(), trimmed.slice(2));
  return resolve(trimmed);
}

export function canonicalAllowedRoots(allowedRoots: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of allowedRoots) {
    const expanded = expandHome(raw);
    try {
      const canonical = realpathSync(expanded);
      if (statSync(canonical).isDirectory()) {
        out.push(canonical);
      }
    } catch {
      // Skip non-existent configured roots safely.
    }
  }
  return [...new Set(out)];
}

function truncateOutput(text: string, maxChars = MAX_OUTPUT_CHARS): string {
  const cleaned = redactLogText(text.trimEnd());
  if (!cleaned) return "(no output)";
  if (cleaned.length <= maxChars) return cleaned;
  const sliced = cleaned.slice(0, maxChars);
  const lastNewline = sliced.lastIndexOf("\n");
  const head = lastNewline > maxChars * 0.6 ? sliced.slice(0, lastNewline) : sliced;
  return `${head}\n\n[Truncated to ${head.length} of ${cleaned.length} chars]`;
}

function boundedInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  const selected = value ?? fallback;
  if (!Number.isSafeInteger(selected) || selected < min || selected > max) {
    throw new Error(`${name} must be an integer from ${min} to ${max}`);
  }
  return selected;
}

function validateRevision(value: string | undefined, fallback = "HEAD"): string {
  const selected = value?.trim() || fallback;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/@{}^~/-]{0,127}$/.test(selected) || selected.includes("..")) {
    throw new Error("revision must be a simple commit ID or ref name");
  }
  return selected;
}

function validateQuery(value: string | undefined): string {
  const selected = value?.trim();
  if (!selected) throw new Error("query is required for this git_inspect action");
  if (selected.length > 200 || /[\0\r\n]/.test(selected)) {
    throw new Error("query must be a single line of at most 200 characters");
  }
  return selected;
}

async function rawGit(
  runner: CommandRunner,
  repository: string,
  args: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const canonical = realpathSync(repository);
  return runner.exec(
    [GIT, ...BASE_GIT_ARGS, "-c", `safe.directory=${canonical}`, "-C", canonical, ...args],
    {
      cwd: canonical,
      timeoutMs: GIT_TIMEOUT_MS,
      maxOutputBytes: MAX_CAPTURE_BYTES,
      sanitizedEnv: true,
    },
  );
}

async function runGit(
  runner: CommandRunner,
  repository: string,
  args: readonly string[],
): Promise<string> {
  const result = await rawGit(runner, repository, args);
  if (result.exitCode !== 0) {
    const detail =
      result.stderr.trim() || result.stdout.trim() || `git exited with code ${result.exitCode}`;
    throw new Error(detail);
  }
  return result.stdout;
}

/**
 * Resolves `repository` inside `allowedRoots` (fail-closed) and verifies it is an exact
 * Git repository root so enclosing repositories are never inspected accidentally.
 */
export async function resolveAllowedRepoRoot(
  repositoryInput: string | undefined,
  allowedRoots: readonly string[],
  runner: CommandRunner = brokeredCommandRunner,
): Promise<{ repo: string; root: string }> {
  const roots = canonicalAllowedRoots(allowedRoots);
  if (roots.length === 0) {
    throw new Error("git_inspect is disabled: no existing allowed_roots are configured");
  }
  const raw = repositoryInput?.trim();
  if (!raw) {
    throw new Error(
      "repository is required (pass a path under allowed_roots or call action='list_repos' first)",
    );
  }

  let candidate: string | null = null;
  let matchedRoot: string | null = null;

  if (raw.startsWith("~/") || raw === "~" || isAbsolute(raw)) {
    const expanded = expandHome(raw);
    for (const root of roots) {
      if (isPathInsideRoot(expanded, root)) {
        candidate = expanded;
        matchedRoot = root;
        break;
      }
    }
    if (!candidate || !matchedRoot) {
      throw new Error(`repository "${raw}" is outside configured allowed_roots`);
    }
  } else {
    for (const root of roots) {
      const joined = resolve(root, raw);
      if (isPathInsideRoot(joined, root) && existsSync(joined)) {
        candidate = joined;
        matchedRoot = root;
        break;
      }
    }
    if (!candidate || !matchedRoot) {
      throw new Error(`repository "${raw}" was not found inside configured allowed_roots`);
    }
  }

  if (isSensitivePathInRoot(candidate, matchedRoot)) {
    throw new Error("access to sensitive workspace paths is blocked");
  }
  if (!statSync(candidate, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error("repository must identify an existing directory");
  }

  const canonicalRepo = realpathSync(candidate);
  const topLevel = (await runGit(runner, canonicalRepo, ["rev-parse", "--show-toplevel"])).trim();
  if (!topLevel || realpathSync(topLevel) !== canonicalRepo) {
    throw new Error(
      "repository must identify a Git repository root; refusing to inspect an enclosing repository",
    );
  }
  return { repo: canonicalRepo, root: matchedRoot };
}

function resolveRepoFilePath(filePath: string | undefined, repo: string, root: string): string {
  if (!filePath?.trim()) throw new Error("path is required for this git_inspect action");
  const cleaned = filePath.trim().replace(/^@/, "");
  if (isAbsolute(cleaned)) throw new Error("path must be relative to the selected repository");
  const normalized = relative(repo, resolve(repo, cleaned));
  if (!normalized || normalized.startsWith("..") || isAbsolute(normalized)) {
    throw new Error("path must identify a file inside the selected repository");
  }
  const absolute = resolve(repo, normalized);
  if (!isPathInsideRoot(absolute, repo)) {
    throw new Error("path resolves outside the selected repository");
  }
  if (isSensitivePathInRoot(absolute, repo) || isSensitivePathInRoot(absolute, root)) {
    throw new Error("access to sensitive repository paths is blocked");
  }
  return normalized.replaceAll("\\", "/");
}

function resolveOptionalRepoPath(
  filePath: string | undefined,
  repo: string,
  root: string,
): string | null {
  const trimmed = filePath?.trim().replace(/\/+$/, "");
  if (!trimmed || trimmed === ".") return null;
  return resolveRepoFilePath(trimmed, repo, root);
}

function isSensitiveGitPath(filePath: string, repo: string, root: string): boolean {
  if (isSensitiveRelativePath(filePath)) return true;
  const abs = resolve(repo, filePath);
  return isSensitivePathInRoot(abs, repo) || isSensitivePathInRoot(abs, root);
}

function literalPathspec(filePath: string): string {
  return `:(top,literal)${filePath}`;
}

/** Discovers Git repositories up to depth 2 under configured allowed_roots (skipping symlinks/sensitive dirs). */
export function discoverRepos(allowedRoots: readonly string[]): string[] {
  const roots = canonicalAllowedRoots(allowedRoots);
  if (roots.length === 0) return [];
  const found = new Set<string>();

  const visit = (dir: string, depth: number, root: string) => {
    if (found.size >= MAX_DISCOVERED_REPOS) return;
    if (existsSync(join(dir, ".git"))) {
      found.add(dir);
      return;
    }
    if (depth >= DISCOVER_MAX_DEPTH) return;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (found.size >= MAX_DISCOVERED_REPOS) break;
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (entry.name.startsWith(".") || SKIP_DISCOVER_DIRS.has(entry.name)) continue;
      const next = join(dir, entry.name);
      if (isSensitivePathInRoot(next, root)) continue;
      visit(next, depth + 1, root);
    }
  };

  for (const root of roots) {
    visit(root, 0, root);
  }
  return [...found].sort();
}

function formatStatus(output: string, repo: string, root: string): string {
  const records = output.split("\0").filter(Boolean);
  const visible: string[] = [];
  for (let i = 0; i < records.length; i += 1) {
    const record = records[i];
    if (!record) continue;
    if (record.startsWith("## ")) {
      visible.push(record);
      continue;
    }
    const status = record.slice(0, 2);
    const filePath = record.slice(3);
    const renamed = status.includes("R") || status.includes("C") ? records[++i] : undefined;
    if (
      isSensitiveGitPath(filePath, repo, root) ||
      (renamed && isSensitiveGitPath(renamed, repo, root))
    ) {
      continue;
    }
    visible.push(`${status} ${renamed ? `${renamed} -> ${filePath}` : filePath}`);
  }
  return visible.join("\n") || "Working tree clean (sensitive paths omitted).";
}

function formatChangedFiles(output: string, repo: string, root: string): string {
  const records = output.split("\0").filter(Boolean);
  const visible: string[] = [];
  for (let i = 0; i < records.length; ) {
    const status = records[i++] ?? "?";
    const first = records[i++];
    const second = status.startsWith("R") || status.startsWith("C") ? records[i++] : undefined;
    if (
      !first ||
      isSensitiveGitPath(first, repo, root) ||
      (second && isSensitiveGitPath(second, repo, root))
    ) {
      continue;
    }
    visible.push(`${status}\t${second ? `${first} -> ${second}` : first}`);
  }
  return visible.join("\n") || "(no visible changed files)";
}

function formatStats(output: string, repo: string, root: string): string {
  const files = output.split("\0").filter((p) => p && !isSensitiveGitPath(p, repo, root));
  const counts = new Map<string, number>();
  for (const filePath of files) {
    const name = filePath.split("/").at(-1) ?? filePath;
    const match = /(?:^|\.)([^.]+)$/.exec(name);
    const ext = name.includes(".") && match?.[1] ? `.${match[1].toLowerCase()}` : "(no extension)";
    counts.set(ext, (counts.get(ext) ?? 0) + 1);
  }
  const top = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 12)
    .map(([ext, count]) => `- ${ext}: ${count}`);
  return [`Tracked files: ${files.length}`, "Top file types:", ...top].join("\n");
}

function formatHotspots(
  output: string,
  repo: string,
  root: string,
  limit: number,
  days: number,
): string {
  const counts = new Map<string, number>();
  for (const filePath of output.split("\n")) {
    if (!filePath || isSensitiveGitPath(filePath, repo, root)) continue;
    counts.set(filePath, (counts.get(filePath) ?? 0) + 1);
  }
  const rows = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([p, c], idx) => `${idx + 1}. ${p} — ${c} commit${c === 1 ? "" : "s"}`);
  return rows.length > 0
    ? `Most frequently changed files in the last ${days} days:\n${rows.join("\n")}`
    : `No visible file changes in the last ${days} days.`;
}

export function formatRepoDisplayPath(repoPath: string): string {
  const home = homedir();
  if (repoPath === home) return "~";
  if (repoPath.startsWith(`${home}/`)) return `~/${repoPath.slice(home.length + 1)}`;
  return repoPath;
}

/** Returns the display path for `rootDir` when it is a Git repository inside `allowedRoots`. */
export function resolveSelfRepoDisplayPath(
  rootDir: string,
  allowedRoots: readonly string[],
): string | null {
  const roots = canonicalAllowedRoots(allowedRoots);
  if (roots.length === 0) return null;
  let canonical: string;
  try {
    canonical = realpathSync(rootDir);
  } catch {
    return null;
  }
  if (!existsSync(join(canonical, ".git"))) return null;
  const matched = roots.some((root) => isPathInsideRoot(canonical, root));
  return matched ? formatRepoDisplayPath(canonical) : null;
}

function formatGrepMatches(
  output: string,
  rev: string,
  repo: string,
  root: string,
  limit: number,
): string {
  const prefix = `${rev}:`;
  const lines = output.split("\n").filter(Boolean);
  const matches: string[] = [];
  let totalVisible = 0;

  for (const line of lines) {
    const firstSep = line.indexOf("\0");
    if (firstSep < 0) continue;
    const secondSep = line.indexOf("\0", firstSep + 1);
    if (secondSep < 0) continue;
    const rawFile = line.slice(0, firstSep);
    const filePath = rawFile.startsWith(prefix) ? rawFile.slice(prefix.length) : rawFile;
    if (!filePath || isSensitiveGitPath(filePath, repo, root)) continue;
    totalVisible += 1;
    if (matches.length < limit) {
      const lineNum = line.slice(firstSep + 1, secondSep);
      const text = line.slice(secondSep + 1).trimEnd();
      const snippet = text.length > 240 ? `${text.slice(0, 240)}...` : text;
      matches.push(`${filePath}:${lineNum}: ${snippet}`);
    }
  }

  if (totalVisible === 0) return "";
  const header =
    totalVisible > matches.length
      ? `Matches (showing ${matches.length} of ${totalVisible}):`
      : `Matches (${totalVisible}):`;
  return `${header}\n${matches.join("\n")}`;
}

export async function runGitInspection(
  input: GitInspectInput,
  allowedRoots: readonly string[],
  runner: CommandRunner = brokeredCommandRunner,
): Promise<string> {
  if (input.action === "list_repos") {
    const repos = discoverRepos(allowedRoots);
    if (repos.length === 0) {
      return "No Git repositories found inside configured allowed_roots.";
    }
    const lines = repos.map((r) => `- ${formatRepoDisplayPath(r)}`);
    return truncateOutput(`Repositories (${repos.length}):\n${lines.join("\n")}`);
  }

  const { repo, root } = await resolveAllowedRepoRoot(input.repository, allowedRoots, runner);
  const limit = boundedInt(input.limit, 15, 1, 200, "limit");

  switch (input.action) {
    case "overview": {
      const [branch, statusOut, logOut, upstream] = await Promise.all([
        runGit(runner, repo, ["branch", "--show-current"]),
        runGit(runner, repo, ["status", "--porcelain=v1", "-b", "--ignore-submodules=all", "-z"]),
        runGit(runner, repo, [
          "log",
          "-n",
          String(Math.min(limit, 10)),
          "--date=short",
          "--format=%h %ad %aN: %s",
        ]),
        rawGit(runner, repo, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
      ]);
      let divergence = "Upstream: none configured";
      if (upstream.exitCode === 0 && upstream.stdout.trim()) {
        const upName = upstream.stdout.trim();
        const counts = (
          await runGit(runner, repo, ["rev-list", "--left-right", "--count", `${upName}...HEAD`])
        )
          .trim()
          .split(/\s+/);
        divergence = `Upstream ${upName}: ${counts[0] ?? 0} behind, ${counts[1] ?? 0} ahead`;
      }
      return truncateOutput(
        [
          `Repository: ${formatRepoDisplayPath(repo)}`,
          `Branch: ${branch.trim() || "(detached)"}`,
          divergence,
          "",
          "Status:",
          formatStatus(statusOut, repo, root),
          "",
          "Recent commits:",
          logOut.trim() || "(no commits)",
        ].join("\n"),
      );
    }

    case "repo_health": {
      const [branch, statusOut, latestTs, upstream] = await Promise.all([
        runGit(runner, repo, ["branch", "--show-current"]),
        runGit(runner, repo, ["status", "--porcelain=v1", "--ignore-submodules=all", "-z"]),
        runGit(runner, repo, ["log", "-1", "--format=%ct"]),
        rawGit(runner, repo, ["rev-parse", "--abbrev-ref", "@{upstream}"]),
      ]);
      let divergence = "No upstream configured";
      if (upstream.exitCode === 0 && upstream.stdout.trim()) {
        const upName = upstream.stdout.trim();
        const counts = (
          await runGit(runner, repo, ["rev-list", "--left-right", "--count", `${upName}...HEAD`])
        )
          .trim()
          .split(/\s+/);
        divergence = `Upstream ${upName}: ${counts[0] ?? 0} behind, ${counts[1] ?? 0} ahead`;
      }
      const visible = formatStatus(statusOut, repo, root);
      const ageDays = Math.max(
        0,
        Math.floor((Date.now() / 1000 - Number(latestTs.trim())) / 86_400),
      );
      return [
        `Repository: ${formatRepoDisplayPath(repo)}`,
        `Branch: ${branch.trim() || "(detached)"}`,
        `Latest commit: ${ageDays} day(s) ago (${ageDays > 90 ? "stale" : "fresh"})`,
        divergence,
        `Working tree: ${visible.startsWith("Working tree clean") ? "clean" : "has visible changes"}`,
      ].join("\n");
    }

    case "status": {
      const out = await runGit(runner, repo, [
        "status",
        "--porcelain=v1",
        "-b",
        "--ignore-submodules=all",
        "-z",
      ]);
      return truncateOutput(formatStatus(out, repo, root));
    }

    case "branches": {
      const out = await runGit(runner, repo, [
        "for-each-ref",
        `--count=${limit}`,
        "--sort=-committerdate",
        "--format=%(if)%(HEAD)%(then)* %(else)  %(end)%(refname:short)\t%(committerdate:short)\t%(subject)",
        "refs/heads",
      ]);
      return truncateOutput(out);
    }

    case "stale_branches": {
      const days = boundedInt(input.days, 30, 1, 3650, "days");
      const cutoff = Math.floor(Date.now() / 1000) - days * 86_400;
      const out = await runGit(runner, repo, [
        "for-each-ref",
        "--sort=committerdate",
        "--format=%(committerdate:unix)\t%(committerdate:short)\t%(refname:short)\t%(subject)",
        "refs/heads",
      ]);
      const stale = out
        .split("\n")
        .filter(Boolean)
        .map((line) => line.split("\t"))
        .filter(([ts]) => Number(ts) > 0 && Number(ts) < cutoff)
        .slice(0, limit)
        .map(([, date, name, subject]) => `- ${name} (${date}): ${subject ?? ""}`);
      return stale.length > 0
        ? truncateOutput(`Local branches older than ${days} days:\n${stale.join("\n")}`)
        : `No local branches older than ${days} days.`;
    }

    case "tags": {
      const out = await runGit(runner, repo, [
        "for-each-ref",
        `--count=${limit}`,
        "--sort=-creatordate",
        "--format=%(refname:short)\t%(creatordate:short)\t%(subject)",
        "refs/tags",
      ]);
      return truncateOutput(out || "(no tags)");
    }

    case "log": {
      const rev = validateRevision(input.revision);
      const args = [
        "log",
        "-n",
        String(limit),
        ...(input.days !== undefined
          ? [`--since=${boundedInt(input.days, 30, 1, 3650, "days")}.days`]
          : []),
        "--date=short",
        "--format=%h %ad %aN: %s",
        rev,
      ];
      if (input.path) {
        const rel = resolveRepoFilePath(input.path, repo, root);
        args.push("--", literalPathspec(rel));
      }
      return truncateOutput(await runGit(runner, repo, args));
    }

    case "diff": {
      const baseArgs = [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        ...(input.staged ? ["--cached"] : []),
      ];
      if (!input.path) {
        const out = await runGit(runner, repo, [...baseArgs, "--name-status", "-z"]);
        const summary = formatChangedFiles(out, repo, root);
        return truncateOutput(
          `${input.staged ? "Staged" : "Unstaged"} changed files (pass 'path' for full file diff):\n${summary}`,
        );
      }
      const rel = resolveRepoFilePath(input.path, repo, root);
      const abs = resolve(repo, rel);
      const st = statSync(abs, { throwIfNoEntry: false });
      if (st?.isFile()) {
        if (st.size > MAX_CAPTURE_BYTES) {
          throw new Error("diff target exceeds file size limit");
        }
        const sample = readFileSync(abs).subarray(0, 8192);
        if (sample.includes(0)) {
          throw new Error("binary file diffs are not supported");
        }
      }
      const out = await runGit(runner, repo, [...baseArgs, "--", literalPathspec(rel)]);
      return truncateOutput(out || "(no diff)");
    }

    case "show_file": {
      const rev = validateRevision(input.revision);
      const rel = resolveRepoFilePath(input.path, repo, root);
      const obj = `${rev}:${rel}`;
      const check = await rawGit(runner, repo, ["cat-file", "-e", obj]);
      if (check.exitCode !== 0) {
        throw new Error(`File "${rel}" not found at revision ${rev}`);
      }
      const content = await runGit(runner, repo, ["show", "--no-ext-diff", "--no-textconv", obj]);
      if (content.includes("\0")) {
        throw new Error("binary file contents are not supported");
      }
      return truncateOutput(content);
    }

    case "blame": {
      const rev = validateRevision(input.revision);
      const rel = resolveRepoFilePath(input.path, repo, root);
      const start = boundedInt(input.start_line, 1, 1, 1_000_000, "start_line");
      const end = boundedInt(
        input.end_line,
        start + Math.min(80, MAX_BLAME_LINES) - 1,
        start,
        start + MAX_BLAME_LINES - 1,
        "end_line",
      );
      const out = await runGit(runner, repo, [
        "blame",
        "-L",
        `${start},${end}`,
        "--date=short",
        rev,
        "--",
        literalPathspec(rel),
      ]);
      return truncateOutput(out);
    }

    case "file_history": {
      const rel = resolveRepoFilePath(input.path, repo, root);
      const out = await runGit(runner, repo, [
        "log",
        "--follow",
        "-n",
        String(limit),
        "--date=short",
        "--format=%h %ad %aN: %s",
        "--",
        literalPathspec(rel),
      ]);
      return truncateOutput(out);
    }

    case "commit_details": {
      const rev = validateRevision(input.revision);
      const [meta, filesOut] = await Promise.all([
        runGit(runner, repo, [
          "show",
          "-s",
          "--date=iso-strict",
          "--format=Commit: %H%nAuthor: %aN%nDate: %ad%nSubject: %s%n%n%b",
          rev,
        ]),
        runGit(runner, repo, [
          "diff-tree",
          "--root",
          "--no-commit-id",
          "--name-status",
          "-r",
          "-z",
          rev,
        ]),
      ]);
      return truncateOutput(
        `${meta.trimEnd()}\n\nChanged files:\n${formatChangedFiles(filesOut, repo, root)}`,
      );
    }

    case "search_commits": {
      const query = validateQuery(input.query);
      const out = await runGit(runner, repo, [
        "log",
        "-n",
        String(limit),
        "--fixed-strings",
        "-i",
        `--grep=${query}`,
        "--date=short",
        "--format=%h %ad %aN: %s",
      ]);
      return truncateOutput(out || `No commits matching "${query}".`);
    }

    case "branch_divergence": {
      const baseRev = validateRevision(input.base_revision, "main");
      const headRev = validateRevision(input.head_revision, "HEAD");
      const [countsOut, filesOut] = await Promise.all([
        runGit(runner, repo, ["rev-list", "--left-right", "--count", `${baseRev}...${headRev}`]),
        runGit(runner, repo, ["diff", "--name-status", "-z", `${baseRev}...${headRev}`]),
      ]);
      const [behind = "0", ahead = "0"] = countsOut.trim().split(/\s+/);
      return truncateOutput(
        [
          `${headRev} vs ${baseRev}: ${ahead} ahead, ${behind} behind`,
          "",
          "Changed files:",
          formatChangedFiles(filesOut, repo, root),
        ].join("\n"),
      );
    }

    case "contributors": {
      const days = boundedInt(input.days, 90, 1, 3650, "days");
      const out = await runGit(runner, repo, [
        "shortlog",
        "-sn",
        "--no-merges",
        `--since=${days}.days`,
        "HEAD",
      ]);
      const lines = out.trim().split("\n").filter(Boolean).slice(0, limit);
      return lines.length > 0
        ? truncateOutput(`Contributors in the last ${days} days:\n${lines.join("\n")}`)
        : `No commits in the last ${days} days.`;
    }

    case "hotspots": {
      const days = boundedInt(input.days, 90, 1, 3650, "days");
      const out = await runGit(runner, repo, [
        "log",
        `--since=${days}.days`,
        "--name-only",
        "--no-renames",
        "--format=",
      ]);
      return truncateOutput(formatHotspots(out, repo, root, limit, days));
    }

    case "list_files": {
      const maxFiles = boundedInt(input.limit, 100, 1, 200, "limit");
      const pathPrefix = resolveOptionalRepoPath(input.path, repo, root);
      const args = input.revision
        ? ["ls-tree", "-r", "--name-only", "-z", validateRevision(input.revision)]
        : ["ls-files", "-z"];
      if (pathPrefix) args.push("--", literalPathspec(pathPrefix));
      const out = await runGit(runner, repo, args);
      const visible = out
        .split("\0")
        .filter((f) => Boolean(f) && !isSensitiveGitPath(f, repo, root));
      if (visible.length === 0) {
        return pathPrefix ? `No tracked files under "${pathPrefix}".` : "No tracked files found.";
      }
      const shown = visible.slice(0, maxFiles);
      const header =
        visible.length > shown.length
          ? `Tracked files (showing ${shown.length} of ${visible.length}):`
          : `Tracked files (${visible.length}):`;
      return truncateOutput(`${header}\n${shown.join("\n")}`);
    }

    case "grep": {
      const query = validateQuery(input.query);
      const rev = validateRevision(input.revision);
      const maxMatches = boundedInt(input.limit, 30, 1, 200, "limit");
      const pathPrefix = resolveOptionalRepoPath(input.path, repo, root);
      const args = ["grep", "-F", "-i", "-I", "-n", "-z", "--max-count=5", "-e", query, rev];
      if (pathPrefix) args.push("--", literalPathspec(pathPrefix));
      const res = await rawGit(runner, repo, args);
      if (res.exitCode === 1) {
        return `No matches for "${query}".`;
      }
      if (res.exitCode !== 0) {
        const detail =
          res.stderr.trim() || res.stdout.trim() || `git grep exited with code ${res.exitCode}`;
        throw new Error(detail);
      }
      const formatted = formatGrepMatches(res.stdout, rev, repo, root, maxMatches);
      return truncateOutput(formatted || `No matches for "${query}".`);
    }

    case "stats": {
      const out = await runGit(runner, repo, ["ls-files", "-z"]);
      return truncateOutput(formatStats(out, repo, root));
    }
  }
}

export function createGitInspectTools(
  allowedRoots: readonly string[],
  runner: CommandRunner = brokeredCommandRunner,
) {
  if (allowedRoots.length === 0) return [];

  const gitInspect = defineTool({
    name: "git_inspect",
    description:
      "Read-only brokered Git inspection inside allowed_roots (no shell/hooks; sensitive paths blocked). Use 'list_repos' to find repos; pass repository + action ('list_files', 'grep', 'show_file', 'overview', 'status', 'log', 'diff', 'blame', 'file_history', 'commit_details', 'search_commits', 'hotspots', 'stats').",
    parameters: Type.Object(
      {
        action: StringEnum(GIT_INSPECT_ACTIONS),
        repository: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        path: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        revision: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        base_revision: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        head_revision: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        query: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
        start_line: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 })),
        end_line: Type.Optional(Type.Integer({ minimum: 1, maximum: 1_000_000 })),
        limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        days: Type.Optional(Type.Integer({ minimum: 1, maximum: 3650 })),
        staged: Type.Optional(Type.Boolean()),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args) {
      const text = await runGitInspection(args, allowedRoots, runner);
      return { content: [{ type: "text", text }] };
    },
  });

  return [gitInspect];
}
