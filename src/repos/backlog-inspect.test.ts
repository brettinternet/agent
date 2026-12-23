import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandExecOptions, CommandResult, CommandRunner } from "../macos/runner.ts";
import {
  discoverBacklogProjects,
  resolveAllowedBacklogProject,
  runBacklogInspect,
} from "./backlog-inspect.ts";

function makeFakeRunner(
  handler: (argv: readonly string[], options?: CommandExecOptions) => CommandResult,
): {
  runner: CommandRunner;
  calls: Array<{ argv: readonly string[]; options?: CommandExecOptions }>;
} {
  const calls: Array<{ argv: readonly string[]; options?: CommandExecOptions }> = [];
  const runner: CommandRunner = {
    async exec(argv, options) {
      calls.push({ argv, options });
      return handler(argv, options);
    },
  };
  return { runner, calls };
}

describe("backlog_inspect brokered security and read-only inspection", () => {
  it("discovers backlog projects inside allowed_roots while skipping symlinks and non-backlog dirs", async () => {
    const base = await realpath(tmpdir());
    const root = await mkdtemp(join(base, "bl-inspect-"));
    try {
      const allowedRoot = join(root, "dev");
      const outside = join(root, "outside");
      const projA = join(allowedRoot, "alpha");
      const projB = join(allowedRoot, "org", "beta");
      const plainRepo = join(allowedRoot, "no-backlog");

      await mkdir(join(projA, ".git"), { recursive: true });
      await writeFile(join(projA, "backlog.yaml"), "version: 1\n", "utf8");
      await mkdir(join(projB, ".git"), { recursive: true });
      await writeFile(join(projB, "backlog.local.yaml"), "version: 1\n", "utf8");
      await mkdir(join(plainRepo, ".git"), { recursive: true });
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, "backlog.yaml"), "version: 1\n", "utf8");
      await symlink(outside, join(allowedRoot, "linked-outside"));

      const discovered = discoverBacklogProjects([allowedRoot]);
      expect(discovered).toEqual([projA, projB]);

      const listed = await runBacklogInspect({ action: "list_projects" }, [allowedRoot]);
      expect(listed).toContain("alpha");
      expect(listed).toContain("beta");
      expect(listed).not.toContain("no-backlog");
      expect(listed).not.toContain("outside");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("enforces allowed_roots, symlink containment, and backlog config presence fail-closed", async () => {
    const base = await realpath(tmpdir());
    const root = await mkdtemp(join(base, "bl-contain-"));
    try {
      const allowedRoot = join(root, "dev");
      const outside = join(root, "outside");
      const proj = join(allowedRoot, "org", "demo");
      const plain = join(allowedRoot, "plain");
      const secretDir = join(allowedRoot, ".ssh");

      await mkdir(proj, { recursive: true });
      await writeFile(join(proj, "backlog.yaml"), "version: 1\n", "utf8");
      await mkdir(plain, { recursive: true });
      await mkdir(secretDir, { recursive: true });
      await writeFile(join(secretDir, "backlog.yaml"), "version: 1\n", "utf8");
      await mkdir(outside, { recursive: true });
      await writeFile(join(outside, "backlog.yaml"), "version: 1\n", "utf8");
      await symlink(outside, join(allowedRoot, "escape-link"));

      // Fails closed when allowed_roots is empty.
      expect(() => resolveAllowedBacklogProject("demo", [])).toThrow("disabled");

      // Outside path and symlink escape are rejected.
      expect(() => resolveAllowedBacklogProject(outside, [allowedRoot])).toThrow("outside");
      expect(() =>
        resolveAllowedBacklogProject(join(allowedRoot, "escape-link"), [allowedRoot]),
      ).toThrow("outside");

      // Sensitive directory and directory without backlog.yaml are rejected.
      expect(() => resolveAllowedBacklogProject(secretDir, [allowedRoot])).toThrow("sensitive");
      expect(() => resolveAllowedBacklogProject(plain, [allowedRoot])).toThrow("backlog.yaml");

      // Unambiguous bare project name resolves to the canonical project path.
      expect(resolveAllowedBacklogProject("demo", [allowedRoot]).repo).toBe(proj);

      // Ambiguous bare project name fails with a clear error.
      const dup = join(allowedRoot, "other", "demo");
      await mkdir(dup, { recursive: true });
      await writeFile(join(dup, "backlog.yaml"), "version: 1\n", "utf8");
      expect(() => resolveAllowedBacklogProject("demo", [allowedRoot])).toThrow("multiple");
      expect(resolveAllowedBacklogProject("org/demo", [allowedRoot]).repo).toBe(proj);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects flag injection in id, query, sort, and view before invoking bl", async () => {
    const base = await realpath(tmpdir());
    const root = await mkdtemp(join(base, "bl-validate-"));
    try {
      const proj = join(root, "app");
      await mkdir(proj, { recursive: true });
      await writeFile(join(proj, "backlog.yaml"), "version: 1\n", "utf8");

      const { runner, calls } = makeFakeRunner(() => ({ exitCode: 0, stdout: "{}", stderr: "" }));
      const opts = { blBin: "/bin/sh" }; // existsSync check only; runner is mocked

      await expect(
        runBacklogInspect(
          { action: "show", repository: "app", id: "--help" },
          [root],
          runner,
          opts,
        ),
      ).rejects.toThrow("id");
      await expect(
        runBacklogInspect(
          { action: "list", repository: "app", query: "--claim" },
          [root],
          runner,
          opts,
        ),
      ).rejects.toThrow("query");
      await expect(
        runBacklogInspect(
          { action: "list", repository: "app", sort: "--exec" },
          [root],
          runner,
          opts,
        ),
      ).rejects.toThrow("sort");
      await expect(
        runBacklogInspect(
          { action: "list", repository: "app", view: "../bad" },
          [root],
          runner,
          opts,
        ),
      ).rejects.toThrow("view");
      expect(calls).toHaveLength(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("runs read-only overview, list, next, show, changes, and history with argv-only sanitized execution", async () => {
    const base = await realpath(tmpdir());
    const root = await mkdtemp(join(base, "bl-exec-"));
    try {
      const proj = join(root, "acme");
      await mkdir(proj, { recursive: true });
      await writeFile(join(proj, "backlog.yaml"), "version: 1\n", "utf8");

      const { runner, calls } = makeFakeRunner((argv) => {
        const sub = argv[3];
        if (sub === "ls") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              schemaVersion: 1,
              ok: true,
              command: "ls",
              data: {
                groups: [
                  {
                    value: "",
                    items: [
                      {
                        id: "BL-10",
                        title: "Active task",
                        status: "in-progress",
                        category: "active",
                        priority: "high",
                      },
                      {
                        id: "BL-11",
                        title: "Ready task",
                        status: "todo",
                        category: "todo",
                        priority: "medium",
                      },
                    ],
                  },
                ],
              },
            }),
          };
        }
        if (sub === "next") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              schemaVersion: 1,
              ok: true,
              command: "next",
              data: {
                items: [
                  {
                    id: "BL-11",
                    title: "Ready task",
                    status: "todo",
                    category: "todo",
                    priority: "medium",
                  },
                ],
                explanations: [
                  {
                    ref: { id: "BL-1" },
                    readiness: "ineligible",
                    reasons: [{ code: "status", values: ["done"] }],
                    included: false,
                  },
                  {
                    ref: { id: "BL-12" },
                    readiness: "blocked",
                    reasons: [{ code: "blocked_by", values: ["BL-10"] }],
                    included: false,
                  },
                ],
              },
            }),
          };
        }
        if (sub === "show") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              schemaVersion: 1,
              ok: true,
              command: "show",
              data: {
                item: {
                  id: "BL-10",
                  title: "Active task",
                  status: "in-progress",
                  priority: "high",
                },
                metadata: { labels: ["core"], blockedBy: ["BL-9"] },
                claim: { holder: "pi-session-1" },
                sections: { description: "Ship it.", criteria: "- [x] Verified" },
              },
            }),
          };
        }
        if (sub === "history") {
          return {
            exitCode: 0,
            stderr: "",
            stdout: JSON.stringify({
              schemaVersion: 1,
              ok: true,
              command: "history",
              data: {
                entries: [
                  {
                    time: "2026-01-01T10:00:00Z",
                    kind: "item.created",
                    actor: "pi",
                    summary: "created",
                  },
                ],
              },
            }),
          };
        }
        return {
          exitCode: 0,
          stderr: "",
          stdout: JSON.stringify({
            schemaVersion: 1,
            ok: true,
            command: "changes",
            data: { changes: [{ branch: "feat/x" }] },
          }),
        };
      });

      const opts = { blBin: "/bin/sh" };

      const overview = await runBacklogInspect(
        { action: "overview", repository: "acme" },
        [root],
        runner,
        opts,
      );
      expect(overview).toContain("Open items: 2");
      expect(overview).toContain("in-progress=1");
      expect(overview).toContain("BL-10");
      expect(overview).toContain("Ready next (1)");
      expect(overview).toContain("BL-11");

      const nextExplain = await runBacklogInspect(
        { action: "next", repository: "acme", explain: true },
        [root],
        runner,
        opts,
      );
      expect(nextExplain).toContain("BL-11");
      expect(nextExplain).toContain("BL-12: blocked");
      // Done items are filtered out of explain noise.
      expect(nextExplain).not.toContain("BL-1:");

      const shown = await runBacklogInspect(
        { action: "show", repository: "acme", id: "BL-10" },
        [root],
        runner,
        opts,
      );
      expect(shown).toContain("BL-10: Active task");
      expect(shown).toContain("Claim: pi-session-1");
      expect(shown).toContain("## criteria");

      const hist = await runBacklogInspect(
        { action: "history", repository: "acme", id: "BL-10", limit: 5 },
        [root],
        runner,
        opts,
      );
      expect(hist).toContain("item.created");

      const chg = await runBacklogInspect(
        { action: "changes", repository: "acme", id: "BL-10", detail: true },
        [root],
        runner,
        opts,
      );
      expect(chg).toContain("feat/x");

      // Every call used sanitizedEnv + preserveUserEnv and -C <canonicalRepo>.
      for (const call of calls) {
        expect(call.argv[1]).toBe("-C");
        expect(call.argv[2]).toBe(proj);
        expect(call.options?.sanitizedEnv).toBe(true);
        expect(call.options?.preserveUserEnv).toBe(true);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
