import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSelfRepoDisplayPath, runGitInspection } from "./git-inspect.ts";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function gitSync(cwd: string, args: string[]): void {
  const res = Bun.spawnSync(["/usr/bin/git", ...args], {
    cwd,
    env: {
      PATH: "/usr/bin:/bin",
      HOME: "/var/empty",
      GIT_AUTHOR_NAME: "Example Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Example Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString()}`);
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("git_inspect brokered security and read-only inspection", () => {
  it("discovers repos, inspects history/diffs/blame, and filters sensitive paths everywhere", async () => {
    const root = await makeTempDir("agent-repos-root-");
    const repo = join(root, "acme-app");
    const outside = await makeTempDir("agent-repos-outside-");
    await mkdir(join(repo, "src"), { recursive: true });
    await mkdir(join(outside, "secret-repo"), { recursive: true });
    gitSync(join(outside, "secret-repo"), ["init", "-q"]);

    // Initialize repo with both safe and sensitive tracked/untracked files.
    gitSync(repo, ["init", "-q", "-b", "main"]);
    await writeFile(join(repo, "src", "app.ts"), "export const version = 1;\n");
    await writeFile(join(repo, ".env"), "API_KEY=super-secret-value\n");
    await writeFile(join(repo, "private.pem"), "-----BEGIN PRIVATE KEY-----\n");
    gitSync(repo, ["add", "src/app.ts", ".env", "private.pem"]);
    gitSync(repo, ["commit", "-q", "-m", "feat: initial acme app"]);

    // Modify both safe and sensitive files in working tree.
    await writeFile(join(repo, "src", "app.ts"), "export const version = 2;\n");
    await writeFile(join(repo, ".env.local"), "TOKEN=another-secret\n");
    await writeFile(join(repo, "agent.local.yaml"), "model: { provider: faux }\n");

    // Create a symlink inside root pointing outside allowed_roots.
    await symlink(join(outside, "secret-repo"), join(root, "escaped-link"));

    const roots = [root];

    // 1. list_repos finds acme-app and skips symlinked outside repo.
    const listed = await runGitInspection({ action: "list_repos" }, roots);
    expect(listed).toContain("acme-app");
    expect(listed).not.toContain("escaped-link");
    expect(listed).not.toContain("secret-repo");

    // 2. status omits .env.local and agent.local.yaml while showing src/app.ts.
    const status = await runGitInspection({ action: "status", repository: "acme-app" }, roots);
    expect(status).toContain("src/app.ts");
    expect(status).not.toContain(".env.local");
    expect(status).not.toContain("agent.local.yaml");

    // 3. stats and commit_details exclude tracked sensitive files (.env, private.pem).
    const stats = await runGitInspection({ action: "stats", repository: "acme-app" }, roots);
    expect(stats).toContain("Tracked files: 1");
    expect(stats).toContain(".ts: 1");

    const commitDetails = await runGitInspection(
      { action: "commit_details", repository: "acme-app", revision: "HEAD" },
      roots,
    );
    expect(commitDetails).toContain("src/app.ts");
    expect(commitDetails).not.toContain(".env");
    expect(commitDetails).not.toContain("private.pem");

    // 4. Direct access to sensitive paths is hard-blocked.
    await expect(
      runGitInspection({ action: "show_file", repository: "acme-app", path: ".env" }, roots),
    ).rejects.toThrow(/sensitive/i);
    await expect(
      runGitInspection({ action: "blame", repository: "acme-app", path: "private.pem" }, roots),
    ).rejects.toThrow(/sensitive/i);
    await expect(
      runGitInspection({ action: "diff", repository: "acme-app", path: ".env.local" }, roots),
    ).rejects.toThrow(/sensitive/i);

    // 5. Safe file diff, show_file, blame, overview, and search_commits work cleanly.
    const fileDiff = await runGitInspection(
      { action: "diff", repository: "acme-app", path: "src/app.ts" },
      roots,
    );
    expect(fileDiff).toContain("-export const version = 1;");
    expect(fileDiff).toContain("+export const version = 2;");

    const shown = await runGitInspection(
      { action: "show_file", repository: "acme-app", path: "src/app.ts" },
      roots,
    );
    expect(shown).toContain("export const version = 1;");

    const overview = await runGitInspection({ action: "overview", repository: "acme-app" }, roots);
    expect(overview).toContain("Branch: main");
    expect(overview).toContain("feat: initial acme app");

    const found = await runGitInspection(
      { action: "search_commits", repository: "acme-app", query: "acme app" },
      roots,
    );
    expect(found).toContain("feat: initial acme app");

    // 5b. list_files and grep filter sensitive tracked files and block sensitive path prefixes.
    const filesAll = await runGitInspection(
      { action: "list_files", repository: "acme-app" },
      roots,
    );
    expect(filesAll).toContain("src/app.ts");
    expect(filesAll).not.toContain(".env");
    expect(filesAll).not.toContain("private.pem");

    const filesPrefix = await runGitInspection(
      { action: "list_files", repository: "acme-app", path: "src" },
      roots,
    );
    expect(filesPrefix).toContain("src/app.ts");

    await expect(
      runGitInspection({ action: "list_files", repository: "acme-app", path: ".env" }, roots),
    ).rejects.toThrow(/sensitive/i);

    const grepHit = await runGitInspection(
      { action: "grep", repository: "acme-app", query: "version" },
      roots,
    );
    expect(grepHit).toContain("src/app.ts:1: export const version = 1;");

    const grepSecret = await runGitInspection(
      { action: "grep", repository: "acme-app", query: "super-secret-value" },
      roots,
    );
    expect(grepSecret).toContain('No matches for "super-secret-value"');

    const grepMiss = await runGitInspection(
      { action: "grep", repository: "acme-app", query: "definitely-not-present" },
      roots,
    );
    expect(grepMiss).toContain('No matches for "definitely-not-present"');

    await expect(
      runGitInspection(
        { action: "grep", repository: "acme-app", query: "API_KEY", path: ".env" },
        roots,
      ),
    ).rejects.toThrow(/sensitive/i);

    expect(resolveSelfRepoDisplayPath(repo, roots)).toContain("acme-app");
    expect(resolveSelfRepoDisplayPath(join(outside, "secret-repo"), roots)).toBeNull();

    // 6. Enclosing repo refusal, symlink escape, outside root, and unsafe revisions are blocked.
    await expect(
      runGitInspection({ action: "status", repository: "acme-app/src" }, roots),
    ).rejects.toThrow(/Git repository root/);
    await expect(
      runGitInspection({ action: "status", repository: "escaped-link" }, roots),
    ).rejects.toThrow(/outside|not found/);
    await expect(
      runGitInspection({ action: "status", repository: join(outside, "secret-repo") }, roots),
    ).rejects.toThrow(/outside/);
    await expect(
      runGitInspection({ action: "log", repository: "acme-app", revision: "--exec=evil" }, roots),
    ).rejects.toThrow(/simple commit ID or ref name/);
    await expect(
      runGitInspection({ action: "log", repository: "acme-app", revision: "HEAD..main" }, roots),
    ).rejects.toThrow(/simple commit ID or ref name/);
  });

  it("fails closed when allowed_roots is empty", async () => {
    await expect(runGitInspection({ action: "status", repository: "." }, [])).rejects.toThrow(
      /disabled|allowed_roots/,
    );
  });
});
