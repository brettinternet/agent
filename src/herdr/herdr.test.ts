import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunner } from "../macos/runner.ts";
import {
  assertAllowedCwd,
  assertSafePositional,
  assertValidAgentName,
  HerdrClient,
} from "./client.ts";
import { HerdrWatcher, type WatchAlertEvent } from "./watcher.ts";

function baseHerdrConfig(allowedRoots: string[]) {
  return {
    enabled: true,
    session: "default",
    allowed_machines: ["dev-box"],
    allowed_roots: allowedRoots,
    allowed_kinds: ["pi", "claude"] as ("pi" | "claude" | "codex")[],
    default_kind: "pi" as const,
    default_worktree: true,
    ignore_focused: true,
  };
}

describe("HerdrClient security boundaries and supervision flows", () => {
  it("enforces allowed_roots, rejects traversal/symlinks, and blocks CLI flag injection", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-herdr-roots-"));
    const allowed = join(root, "dev");
    const repo = join(allowed, "watch");
    const outside = join(root, "secrets");
    try {
      await mkdir(repo, { recursive: true });
      await mkdir(outside, { recursive: true });
      await symlink(outside, join(allowed, "escape"));

      await expect(assertAllowedCwd(repo, [])).rejects.toThrow(/empty/);
      expect(await assertAllowedCwd(repo, [allowed])).toContain("/dev/watch");
      await expect(assertAllowedCwd(outside, [allowed])).rejects.toThrow(/outside/);
      await expect(assertAllowedCwd(join(allowed, "escape"), [allowed])).rejects.toThrow(/outside/);

      expect(assertValidAgentName("auth-review_1")).toBe("auth-review_1");
      expect(() => assertValidAgentName("--session")).toThrow(/Invalid/);
      expect(() => assertValidAgentName("BadName")).toThrow(/Invalid/);
      expect(() => assertSafePositional("--session=other", "label")).toThrow(/reserved/);
      expect(() => assertSafePositional("-f", "label")).toThrow(/must not start/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("defaults to an isolated git worktree on startAgent and enforces blocked/focused guards", async () => {
    const root = await mkdtemp(join(tmpdir(), "agent-herdr-repo-"));
    const repo = join(root, "watch");
    await mkdir(join(repo, ".git"), { recursive: true });

    const calls: string[][] = [];
    const runner: CommandRunner = {
      async exec(argv) {
        calls.push([...argv]);
        const joined = argv.join(" ");
        if (joined.includes("worktree create")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                type: "worktree_created",
                workspace: { workspace_id: "w2" },
                tab: { tab_id: "w2:t1" },
                root_pane: { pane_id: "w2:p1" },
                worktree: { path: `${repo}/.worktrees/agent-bl-29` },
              },
            }),
            stderr: "",
          };
        }
        if (joined.includes("agent start")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ result: { type: "agent_started", agent: { name: "bl-29" } } }),
            stderr: "",
          };
        }
        if (joined.includes("agent prompt")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ result: { type: "agent_prompted" } }),
            stderr: "",
          };
        }
        if (joined.includes("agent get blocked-one")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                type: "agent_info",
                agent: {
                  name: "blocked-one",
                  agent_status: "blocked",
                  pane_id: "w1:p2",
                  tab_id: "w1:t1",
                  workspace_id: "w1",
                  focused: false,
                },
              },
            }),
            stderr: "",
          };
        }
        if (joined.includes("api snapshot")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                type: "session_snapshot",
                snapshot: {
                  workspaces: [],
                  tabs: [],
                  panes: [
                    {
                      pane_id: "w1:p1",
                      tab_id: "w1:t1",
                      workspace_id: "w1",
                      focused: true,
                    },
                  ],
                  agents: [],
                },
              },
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: JSON.stringify({ result: {} }), stderr: "" };
      },
    };

    try {
      const client = new HerdrClient(baseHerdrConfig([root]), runner);

      // Disallowed kind rejected.
      await expect(client.startAgent({ name: "c1", kind: "codex", cwd: repo })).rejects.toThrow(
        /not allowlisted/,
      );

      // Disallowed machine rejected.
      await expect(client.snapshot("evil-host")).rejects.toThrow(/not allowlisted/);

      // Start Pi agent on a git repo -> creates worktree branch agent/bl-29 with --no-focus.
      const started = await client.startAgent({
        name: "bl-29",
        kind: "pi",
        cwd: repo,
        prompt: "Investigate flaky test",
      });
      expect(started.paneId).toBe("w2:p1");
      expect(started.prompted).toBe(true);
      expect(calls[0]).toContain("worktree");
      expect(calls[0]).toContain("--branch");
      expect(calls[0]).toContain("agent/bl-29");
      expect(calls[0]).toContain("--no-focus");
      expect(
        calls.some((c) => c.includes("agent") && c.includes("start") && c.includes("bl-29")),
      ).toBe(true);

      // Refuses prompting a blocked agent.
      await expect(client.promptAgent({ target: "blocked-one", prompt: "yes" })).rejects.toThrow(
        /blocked/,
      );

      // Refuses closing a user-focused pane.
      await expect(client.closePane({ target: "w1:p1" })).rejects.toThrow(/focused/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("HerdrWatcher socket supervision", () => {
  it("subscribes over Unix socket, skips focused panes, alerts on blocked/done, and deduplicates", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-herdr-sock-"));
    const sockPath = join(dir, "herdr.sock");
    const db = new Database(":memory:");

    let currentAgents = [
      {
        name: "worker-a",
        agent: "pi",
        agent_status: "working" as const,
        pane_id: "w1:p2",
        tab_id: "w1:t1",
        workspace_id: "w1",
        focused: false,
        state_change_seq: 1,
      },
      {
        name: "worker-b",
        agent: "claude",
        agent_status: "blocked" as const,
        pane_id: "w1:p3",
        tab_id: "w1:t1",
        workspace_id: "w1",
        focused: true, // User is watching it -> must skip!
        state_change_seq: 2,
      },
    ];

    const runner: CommandRunner = {
      async exec(argv) {
        const joined = argv.join(" ");
        if (joined.includes("agent list")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({ result: { type: "agent_list", agents: currentAgents } }),
            stderr: "",
          };
        }
        if (joined.includes("pane read")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                type: "pane_read",
                read: { pane_id: "w1:p2", text: "Tests passed (12/12).", truncated: false },
              },
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: JSON.stringify({ result: {} }), stderr: "" };
      },
    };

    const clients: net.Socket[] = [];
    const receivedSubscriptions: unknown[] = [];
    const server = net.createServer((socket) => {
      clients.push(socket);
      socket.on("data", (buf) => {
        const line = buf.toString("utf8").trim();
        if (!line) return;
        const req = JSON.parse(line) as {
          id: string;
          params?: { subscriptions?: unknown[] };
        };
        if (req.params?.subscriptions) {
          receivedSubscriptions.push(...req.params.subscriptions);
        }
        socket.write(
          `${JSON.stringify({ id: req.id, result: { type: "subscription_started" } })}\n`,
        );
      });
    });

    await new Promise<void>((resolve) => server.listen(sockPath, resolve));
    const alerts: WatchAlertEvent[] = [];
    const client = new HerdrClient(baseHerdrConfig([dir]), runner);
    const watcher = new HerdrWatcher(db, client, {
      ignoreFocused: true,
      socketPath: sockPath,
      onAlert: (ev) => {
        alerts.push(ev);
      },
    });

    try {
      watcher.watch(["worker-a", "worker-b"]);
      await watcher.start();
      await new Promise((r) => setTimeout(r, 80));
      // Verify socket subscribed specifically to pane.agent_status_changed for watched panes.
      expect(receivedSubscriptions).toContainEqual({
        type: "pane.agent_status_changed",
        pane_id: "w1:p2",
      });
      // worker-a is still working, worker-b is focused -> 0 alerts so far.
      expect(alerts.length).toBe(0);

      // Transition worker-a to done and push a socket event.
      const first = currentAgents[0];
      const second = currentAgents[1];
      if (!first || !second) return;
      currentAgents = [{ ...first, agent_status: "done", state_change_seq: 3 } as never, second];
      for (const s of clients) {
        s.write(
          `${JSON.stringify({ event: "pane.agent_status_changed", data: { pane_id: "w1:p2" } })}\n`,
        );
      }
      await new Promise((r) => setTimeout(r, 120));

      expect(alerts.length).toBe(1);
      expect(alerts[0]?.name).toBe("worker-a");
      expect(alerts[0]?.status).toBe("done");
      expect(alerts[0]?.tail).toContain("Tests passed");
      // One-shot watch for worker-a cleared after done; worker-b still watched.
      expect(watcher.list().map((w) => w.name)).toEqual(["worker-b"]);
    } finally {
      watcher.stop();
      for (const s of clients) s.destroy();
      server.close();
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
