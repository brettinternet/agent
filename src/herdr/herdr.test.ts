import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentConfigSchema } from "../config.ts";
import { DeskPresenceTracker } from "../inbox/presence.ts";
import { InboxRouter } from "../inbox/router.ts";
import { InboxStore } from "../inbox/store.ts";
import type { CommandRunner } from "../macos/runner.ts";
import {
  assertAllowedCwd,
  assertSafePositional,
  assertValidAgentName,
  assertValidHerdrId,
  HerdrClient,
} from "./client.ts";
import {
  createHerdrInboxRouterHandler,
  HerdrWatcher,
  mapHerdrWatchAlertToInboxEvent,
  type WatchAlertEvent,
} from "./watcher.ts";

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

  it("hard-denies herdr_read on restricted machines unless pane cwd resolves inside restricted_read_roots", async () => {
    const calls: string[][] = [];
    const runner: CommandRunner = {
      async exec(argv) {
        calls.push([...argv]);
        const joined = argv.join(" ");
        if (joined.includes("api snapshot")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                snapshot: {
                  workspaces: [],
                  tabs: [],
                  panes: [
                    {
                      pane_id: "w1:p1",
                      tab_id: "w1:t1",
                      workspace_id: "w1",
                      cwd: "/srv/public/docs",
                      focused: false,
                    },
                    {
                      pane_id: "w1:p2",
                      tab_id: "w1:t1",
                      workspace_id: "w1",
                      cwd: "/srv/phi/records",
                      focused: false,
                    },
                    {
                      pane_id: "w1:p3",
                      tab_id: "w1:t1",
                      workspace_id: "w1",
                      cwd: "/srv/public",
                      foreground_cwd: "/srv/phi/secret",
                      focused: false,
                    },
                  ],
                  agents: [],
                },
              },
            }),
            stderr: "",
          };
        }
        if (joined.includes("agent get safe-worker")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                agent: {
                  name: "safe-worker",
                  agent_status: "idle",
                  pane_id: "w1:p1",
                  tab_id: "w1:t1",
                  workspace_id: "w1",
                  cwd: "/srv/public/app",
                  focused: false,
                },
              },
            }),
            stderr: "",
          };
        }
        if (joined.includes("agent get sensitive-worker")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                agent: {
                  name: "sensitive-worker",
                  agent_status: "idle",
                  pane_id: "w1:p2",
                  tab_id: "w1:t1",
                  workspace_id: "w1",
                  cwd: "/srv/phi/intake",
                  focused: false,
                },
              },
            }),
            stderr: "",
          };
        }
        if (joined.includes("pane read") || joined.includes("agent read")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: { read: { pane_id: "w1:p1", text: "ok", truncated: false } },
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: JSON.stringify({ result: {} }), stderr: "" };
      },
    };

    // 1. Restricted machine with empty restricted_read_roots hard-denies without invoking Herdr CLI.
    const denyAllClient = new HerdrClient(
      {
        ...baseHerdrConfig([]),
        allowed_machines: ["work-phi"],
        machine_trust_profiles: { "work-phi": "restricted" },
      },
      runner,
    );
    await expect(denyAllClient.readTarget("w1:p1", { machine: "work-phi" })).rejects.toThrow(
      /hard-denied on restricted machine/,
    );
    expect(calls.length).toBe(0);

    // 2. Restricted machine with explicit restricted_read_roots allows only panes inside the allowlist.
    const scopedClient = new HerdrClient(
      {
        ...baseHerdrConfig([]),
        allowed_machines: ["work-phi"],
        restricted_read_roots: { "work-phi": ["/srv/public"] },
      },
      runner,
      { hostTrustProfiles: new Map([["work-phi", "restricted"]]) },
    );

    const allowedPane = await scopedClient.readTarget("w1:p1", { machine: "work-phi" });
    expect(allowedPane.text).toBe("ok");

    const allowedAgent = await scopedClient.readTarget("safe-worker", { machine: "work-phi" });
    expect(allowedAgent.text).toBe("ok");

    // Outside allowlist -> denied before pane read.
    await expect(scopedClient.readTarget("w1:p2", { machine: "work-phi" })).rejects.toThrow(
      /outside herdr\.restricted_read_roots/,
    );
    // foreground_cwd outside allowlist -> denied even though initial cwd was inside.
    await expect(scopedClient.readTarget("w1:p3", { machine: "work-phi" })).rejects.toThrow(
      /outside herdr\.restricted_read_roots/,
    );
    // Agent outside allowlist -> denied before agent read.
    await expect(
      scopedClient.readTarget("sensitive-worker", { machine: "work-phi" }),
    ).rejects.toThrow(/outside herdr\.restricted_read_roots/);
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

  it("migrates legacy herdr_watches schema to (machine, name), validates allowed_machines, and supervises remote hosts with offline backoff", async () => {
    const db = new Database(":memory:");
    // Simulate a pre-BL-4 database with the legacy single-column primary key.
    db.exec(`
      CREATE TABLE herdr_watches (
        name TEXT PRIMARY KEY,
        until_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        last_notified_seq INTEGER
      );
      INSERT INTO herdr_watches (name, until_json, created_at, last_notified_seq)
        VALUES ('worker-a', '["blocked","done","absent"]', 1000, NULL);
    `);

    const pollTimestamps: number[] = [];
    let pollAttempt = 0;
    const runner: CommandRunner = {
      async exec(argv) {
        const joined = argv.join(" ");
        if (joined.includes("--machine home-server agent list")) {
          pollAttempt += 1;
          pollTimestamps.push(Date.now());
          // First 2 polls simulate host asleep / SSH unreachable -> must back off without alerts.
          if (pollAttempt <= 2) {
            return { exitCode: 255, stdout: "", stderr: "ssh: connect to host timed out" };
          }
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                type: "agent_list",
                agents: [
                  {
                    name: "worker-a",
                    agent: "pi",
                    agent_status: "blocked",
                    pane_id: "w3:p1",
                    tab_id: "w3:t1",
                    workspace_id: "w3",
                    focused: false,
                    state_change_seq: 7,
                  },
                ],
              },
            }),
            stderr: "",
          };
        }
        if (joined.includes("--machine home-server pane read w3:p1")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                type: "pane_read",
                read: { pane_id: "w3:p1", text: "Waiting on approval", truncated: false },
              },
            }),
            stderr: "",
          };
        }
        if (joined.includes("status server")) {
          return { exitCode: 1, stdout: "", stderr: "" };
        }
        return { exitCode: 0, stdout: JSON.stringify({ result: {} }), stderr: "" };
      },
    };

    const alerts: WatchAlertEvent[] = [];
    const cfg = {
      ...baseHerdrConfig([]),
      allowed_machines: ["home-server"],
    };
    const client = new HerdrClient(cfg, runner);
    const watcher = new HerdrWatcher(db, client, {
      ignoreFocused: true,
      remotePollIntervalMs: 30,
      remoteBackoffMs: [40, 90],
      onAlert: (ev) => {
        alerts.push(ev);
      },
    });

    try {
      // Legacy local row survived migration with machine = "".
      expect(watcher.list("")).toHaveLength(1);
      expect(watcher.list("")[0]?.name).toBe("worker-a");
      expect(watcher.list("")[0]?.machine).toBe("");

      // Non-allowlisted machine rejected fail-closed.
      expect(() => watcher.watch(["worker-a"], undefined, "unknown-box")).toThrow(
        /not allowlisted/,
      );

      // Watching the same agent name on an allowlisted remote machine coexists cleanly.
      watcher.watch(["worker-a"], ["blocked", "done"], "home-server");
      expect(watcher.list()).toHaveLength(2);
      expect(watcher.list("home-server").map((w) => [w.machine, w.name])).toEqual([
        ["home-server", "worker-a"],
      ]);

      await watcher.start();
      // Wait for initial poll (fail #1) + 40ms backoff (fail #2) + 90ms backoff (success #3).
      await new Promise((r) => setTimeout(r, 260));

      expect(pollAttempt).toBeGreaterThanOrEqual(3);
      // Verify exponential backoff between failure #1->#2 (~40ms) and failure #2->#3 (~90ms).
      const gap1 = (pollTimestamps[1] ?? 0) - (pollTimestamps[0] ?? 0);
      const gap2 = (pollTimestamps[2] ?? 0) - (pollTimestamps[1] ?? 0);
      expect(gap2).toBeGreaterThan(gap1);

      // No error/absent spam during offline polls; exactly one blocked alert with machine identity.
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        machine: "home-server",
        name: "worker-a",
        status: "blocked",
        paneId: "w3:p1",
        tail: "Waiting on approval",
      });

      // Unwatching remote machine leaves local watch intact.
      expect(watcher.unwatch(["worker-a"], "home-server")).toBe(1);
      expect(watcher.list().map((w) => [w.machine, w.name])).toEqual([["", "worker-a"]]);
    } finally {
      watcher.stop();
      db.close();
    }
  });

  it("supports alphanumeric Herdr IDs without colliding with live agent names", async () => {
    expect(assertValidHerdrId("wZP")).toBe("wZP");
    expect(assertValidHerdrId("wZP:t6")).toBe("wZP:t6");
    expect(assertValidHerdrId("wZP:p2P")).toBe("wZP:p2P");
    expect(() => assertValidHerdrId("bad:id")).toThrow(/Invalid Herdr ID/);

    const calls: Array<readonly string[]> = [];
    const runner: CommandRunner = {
      async exec(argv) {
        calls.push(argv);
        const joined = argv.join(" ");
        if (joined.includes("pane read wZP:p2P")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: { read: { pane_id: "wZP:p2P", text: "pane tail", truncated: false } },
            }),
            stderr: "",
          };
        }
        if (joined.includes("agent read worker1")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: { read: { pane_id: "wZP:p2P", text: "agent tail", truncated: false } },
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "{}", stderr: "" };
      },
    };

    const client = new HerdrClient(baseHerdrConfig([]), runner);
    const paneRead = await client.readTarget("wZP:p2P");
    expect(paneRead.text).toBe("pane tail");
    const agentRead = await client.readTarget("worker1");
    expect(agentRead.text).toBe("agent tail");
    expect(calls[0]).toContain("pane");
    expect(calls[1]).toContain("agent");
  });

  it("routes Herdr watch alerts through the unified InboxStore + InboxRouter pipeline with Herdr coordinates", async () => {
    const db = new Database(":memory:");
    const store = new InboxStore(db, { now: () => 1_700_000_000_000 });
    const submitted: Array<{ requestId: string; prompt: string; sourceHost?: string }> = [];
    const telegramMessages: string[] = [];

    const router = new InboxRouter({
      store,
      config: AgentConfigSchema.parse({}).inbox,
      autoScheduleTimers: false,
      now: () => 1_700_000_000_000,
      resolveTrustProfile: (host) => (host === "work-a" ? "restricted" : "standard"),
      submitAndWait: async (requestId, prompt, sourceHost) => {
        submitted.push({ requestId, prompt, sourceHost });
        return { text: "Checked pane and summarized blocker.", answerId: 42 };
      },
      deliverToTelegram: async (text) => {
        telegramMessages.push(text);
        return true;
      },
    });

    try {
      const mapped = mapHerdrWatchAlertToInboxEvent(
        {
          machine: "work-a",
          name: "worker-a",
          status: "blocked",
          paneId: "wZP:p2P",
          workspaceId: "wZP",
          tail: "Needs operator choice",
        },
        1_700_000_000_000,
      );
      expect(mapped.client).toBe("herdr:work-a");
      expect(mapped.input).toMatchObject({
        kind: "blocked",
        urgency: "high",
        project: "herdr:work-a",
        herdr: {
          machine: "work-a",
          agent: "worker-a",
          pane_id: "wZP:p2P",
          workspace_id: "wZP",
        },
      });

      const handler = createHerdrInboxRouterHandler({
        store,
        router,
        now: () => 1_700_000_000_000,
      });

      await handler({
        machine: "work-a",
        name: "worker-a",
        status: "blocked",
        paneId: "wZP:p2P",
        workspaceId: "wZP",
        tail: "Needs operator choice",
      });

      // Duplicate within the same second bucket deduplicates before waking InboxRouter again.
      await handler({
        machine: "work-a",
        name: "worker-a",
        status: "blocked",
        paneId: "wZP:p2P",
        workspaceId: "wZP",
        tail: "Needs operator choice",
      });

      expect(submitted).toHaveLength(1);
      expect(submitted[0]?.sourceHost).toBe("work-a");
      expect(submitted[0]?.prompt).toContain('herdr_machine="work-a"');
      expect(submitted[0]?.prompt).toContain('herdr_agent="worker-a"');
      expect(submitted[0]?.prompt).toContain('herdr_pane_id="wZP:p2P"');
      expect(submitted[0]?.prompt).toContain('herdr_workspace_id="wZP"');
      expect(submitted[0]?.prompt).toContain("herdr_read");
      expect(telegramMessages).toEqual(["Checked pane and summarized blocker."]);
    } finally {
      await router.stop();
      db.close();
    }
  });

  it("autoWatchBlocked applies local dwell, cancels before dwell on focus, and emits resolved after emit", async () => {
    const db = new Database(":memory:");
    const alerts: WatchAlertEvent[] = [];
    const runner: CommandRunner = {
      async exec(argv) {
        if (argv.includes("read")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                type: "pane_read",
                read: {
                  pane_id: "w1:p2",
                  text: "Waiting on user confirmation\n",
                  truncated: false,
                },
              },
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "[]", stderr: "" };
      },
    };

    const client = new HerdrClient(baseHerdrConfig([]), runner);
    const watcher = new HerdrWatcher(db, client, {
      ignoreFocused: true,
      autoWatchBlocked: true,
      autoWatchDwellMs: 40,
      onAlert: (ev) => {
        alerts.push(ev);
      },
    });
    // Mark started without needing a real socket (we drive reconcile directly).
    (watcher as unknown as { stopped: boolean }).stopped = false;

    try {
      // 1. Unfocused blocked agent that gets focused before dwell elapses -> 0 alerts emitted.
      await watcher.reconcile([
        {
          name: "quick-pane",
          pane_id: "w1:p1",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "blocked",
          focused: false,
          state_change_seq: 1,
        },
      ]);
      await Bun.sleep(10);
      await watcher.reconcile([
        {
          name: "quick-pane",
          pane_id: "w1:p1",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "blocked",
          focused: true,
          state_change_seq: 1,
        },
      ]);
      await Bun.sleep(50);
      expect(alerts).toHaveLength(0);

      // 2. Unfocused blocked agent that stays blocked past dwell -> emits blocked, then resolved on resume.
      await watcher.reconcile([
        {
          name: "stuck-pane",
          pane_id: "w1:p2",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "blocked",
          focused: false,
          state_change_seq: 2,
        },
      ]);
      await Bun.sleep(70);
      expect(alerts).toHaveLength(1);
      expect(alerts[0]).toMatchObject({
        name: "stuck-pane",
        status: "blocked",
        paneId: "w1:p2",
        tail: "Waiting on user confirmation",
      });

      await watcher.reconcile([
        {
          name: "stuck-pane",
          pane_id: "w1:p2",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "working",
          focused: false,
          state_change_seq: 3,
        },
      ]);
      expect(alerts).toHaveLength(2);
      expect(alerts[1]).toMatchObject({
        name: "stuck-pane",
        status: "resolved",
        paneId: "w1:p2",
      });
    } finally {
      watcher.stop();
      db.close();
    }
  });

  it("autoWatchDone tracks continuous working duration, filters short turns, applies unfocused dwell, and suppresses completions at Layer 0 while desk is active", async () => {
    const db = new Database(":memory:");
    const alerts: WatchAlertEvent[] = [];
    let currentTime = 1_000_000;
    const runner: CommandRunner = {
      async exec(argv) {
        if (argv.includes("read")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              result: {
                type: "pane_read",
                read: {
                  pane_id: "w1:p3",
                  text: "All 42 tests passed.\n",
                  truncated: false,
                },
              },
            }),
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "[]", stderr: "" };
      },
    };

    const client = new HerdrClient(baseHerdrConfig([]), runner);
    const watcher = new HerdrWatcher(db, client, {
      ignoreFocused: true,
      autoWatchDone: true,
      autoWatchDwellMs: 35,
      autoWatchDoneMinWorkingMs: 300_000, // 5m
      now: () => currentTime,
      onAlert: (ev) => {
        alerts.push(ev);
      },
    });
    (watcher as unknown as { stopped: boolean }).stopped = false;

    try {
      // 1. Agent already done on startup (never observed working) -> never emits.
      await watcher.reconcile([
        {
          name: "stale-done",
          pane_id: "w1:p0",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "done",
          focused: false,
          state_change_seq: 1,
        },
      ]);
      await Bun.sleep(50);
      expect(alerts).toHaveLength(0);

      // 2. Short interactive turn (30s < 5m) -> never emits completion.
      await watcher.reconcile([
        {
          name: "short-turn",
          pane_id: "w1:p1",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "working",
          focused: false,
          state_change_seq: 1,
        },
      ]);
      currentTime += 30_000;
      await watcher.reconcile([
        {
          name: "short-turn",
          pane_id: "w1:p1",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "done",
          focused: false,
          state_change_seq: 2,
        },
      ]);
      await Bun.sleep(50);
      expect(alerts).toHaveLength(0);

      // 3. Interrupted working (4m working -> blocked -> 2m working -> done) resets continuous duration -> 0 alerts.
      await watcher.reconcile([
        {
          name: "interrupted",
          pane_id: "w1:p2",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "working",
          focused: false,
          state_change_seq: 1,
        },
      ]);
      currentTime += 240_000;
      await watcher.reconcile([
        {
          name: "interrupted",
          pane_id: "w1:p2",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "blocked",
          focused: false,
          state_change_seq: 2,
        },
      ]);
      currentTime += 10_000;
      await watcher.reconcile([
        {
          name: "interrupted",
          pane_id: "w1:p2",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "working",
          focused: false,
          state_change_seq: 3,
        },
      ]);
      currentTime += 120_000;
      await watcher.reconcile([
        {
          name: "interrupted",
          pane_id: "w1:p2",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "done",
          focused: false,
          state_change_seq: 4,
        },
      ]);
      await Bun.sleep(50);
      expect(alerts).toHaveLength(0);

      // 4. Long-running turn (>= 5m) focused before dwell elapses -> cancelled and does not re-emit on later unfocus.
      await watcher.reconcile([
        {
          name: "focused-early",
          pane_id: "w1:p4",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "working",
          focused: false,
          state_change_seq: 1,
        },
      ]);
      currentTime += 320_000;
      await watcher.reconcile([
        {
          name: "focused-early",
          pane_id: "w1:p4",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "done",
          focused: false,
          state_change_seq: 2,
        },
      ]);
      await Bun.sleep(10);
      await watcher.reconcile([
        {
          name: "focused-early",
          pane_id: "w1:p4",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "done",
          focused: true,
          state_change_seq: 2,
        },
      ]);
      await Bun.sleep(50);
      await watcher.reconcile([
        {
          name: "focused-early",
          pane_id: "w1:p4",
          tab_id: "w1:t1",
          workspace_id: "w1",
          agent_status: "done",
          focused: false,
          state_change_seq: 2,
        },
      ]);
      await Bun.sleep(50);
      expect(alerts).toHaveLength(0);

      // 5. Long-running turn (>= 5m) stays unfocused past dwell -> emits done with cwd & workingDurationSeconds.
      await watcher.reconcile([
        {
          name: "long-worker",
          pane_id: "w1:p3",
          tab_id: "w1:t1",
          workspace_id: "w1",
          cwd: "/Users/example/dev/acme-app",
          agent_status: "working",
          focused: false,
          state_change_seq: 1,
        },
      ]);
      currentTime += 180_000;
      // Intermediate reconcile while still working preserves original workingSince.
      await watcher.reconcile([
        {
          name: "long-worker",
          pane_id: "w1:p3",
          tab_id: "w1:t1",
          workspace_id: "w1",
          cwd: "/Users/example/dev/acme-app",
          agent_status: "working",
          focused: false,
          state_change_seq: 1,
        },
      ]);
      currentTime += 135_000; // total 315s >= 300s
      await watcher.reconcile([
        {
          name: "long-worker",
          pane_id: "w1:p3",
          tab_id: "w1:t1",
          workspace_id: "w1",
          cwd: "/Users/example/dev/acme-app",
          agent_status: "done",
          focused: false,
          state_change_seq: 2,
        },
      ]);
      await Bun.sleep(60);
      expect(alerts).toHaveLength(1);
      const completedAlert = alerts[0];
      if (!completedAlert) throw new Error("expected completed alert");
      expect(completedAlert).toMatchObject({
        name: "long-worker",
        status: "done",
        paneId: "w1:p3",
        cwd: "/Users/example/dev/acme-app",
        workingDurationSeconds: 315,
        tail: "All 42 tests passed.",
      });

      const mapped = mapHerdrWatchAlertToInboxEvent(completedAlert, currentTime);
      expect(mapped.client).toBe("herdr:local");
      expect(mapped.input.kind).toBe("completed");
      expect(mapped.input.details).toContain("cwd: /Users/example/dev/acme-app");
      expect(mapped.input.details).toContain("working_seconds: 315");

      // 6. Layer-0 desk_suppress_kinds drops completed while active with 0 model calls, and routes while away.
      const inboxStore = new InboxStore(db, { now: () => currentTime });
      const presence = new DeskPresenceTracker({
        now: () => currentTime,
        autoScheduleTimers: false,
      });
      let llmCalls = 0;
      const router = new InboxRouter({
        store: inboxStore,
        config: {
          budget: {
            max_per_source_per_hour: 10,
            max_total_per_day: 50,
            fail_open_high_urgency: false,
          },
          digest: {
            enabled: false,
            schedule: "0 8 * * *",
            max_events_per_digest: 50,
            include_self_resolved: true,
          },
          sources: {
            "herdr:local": {
              mode: "immediate",
              min_urgency: "low",
              cooldown_seconds: 0,
              flap_debounce_seconds: 0,
              batch_window_seconds: 60,
              desk_suppress_kinds: ["completed"],
            },
          },
        },
        presence,
        autoScheduleTimers: false,
        now: () => currentTime,
        submitAndWait: async () => {
          llmCalls += 1;
          return { text: "Reviewed completion." };
        },
      });

      const handler = createHerdrInboxRouterHandler({
        store: inboxStore,
        router,
        now: () => currentTime,
      });

      // Active desk -> suppressed at Layer 0, 0 model calls.
      presence.report("desktop-1", { state: "active", ttl_seconds: 180 });
      expect(presence.getState()).toBe("active");
      await handler(completedAlert);
      expect(llmCalls).toBe(0);
      const recentActive = inboxStore.listRecent(5);
      expect(recentActive[0]?.status).toBe("suppressed");
      expect(recentActive[0]?.decisionNote).toBe("desk_suppressed");

      // Away desk -> routed normally.
      currentTime += 10 * 60_000;
      expect(presence.getState()).toBe("away");
      await handler(completedAlert);
      expect(llmCalls).toBe(1);
      await router.stop();
    } finally {
      watcher.stop();
      db.close();
    }
  });
});
