import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentConfigSchema } from "../config.ts";
import { SessionEventBus } from "../events/bus.ts";
import { DeskPresenceTracker } from "../inbox/presence.ts";
import { formatHerdrBlockedNotificationTag, InboxRouter } from "../inbox/router.ts";
import {
  buildHerdrFocusUrl,
  computeHerdrGroupKey,
  formatEventXml,
  InboxHerdrContextSchema,
  InboxStore,
} from "../inbox/store.ts";
import type { CommandRunner } from "../macos/runner.ts";
import { PolicyGate } from "../policy/gate.ts";
import { resolveToolLabel } from "../policy/labels.ts";
import { QuestionStore } from "../questions/store.ts";
import {
  assertAllowedCwd,
  assertSafePositional,
  assertValidAgentName,
  assertValidHerdrId,
  HerdrClient,
} from "./client.ts";
import { HerdrConfigSchema, herdrExtension } from "./extension.ts";
import {
  createHerdrInboxRouterHandler,
  HerdrWatcher,
  mapHerdrWatchAlertToInboxEvent,
  type WatchAlertEvent,
  withdrawCorrelatedHerdrAttention,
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
            stdout: "ok",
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
            stdout: "Tests passed (12/12).",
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
            stdout: "Waiting on approval",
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
            stdout: "All checks passed\npane tail",
            stderr: "",
          };
        }
        if (joined.includes("agent read worker1")) {
          return {
            exitCode: 0,
            stdout: "agent tail",
            stderr: "",
          };
        }
        return { exitCode: 0, stdout: "{}", stderr: "" };
      },
    };

    const client = new HerdrClient(baseHerdrConfig([]), runner);
    const paneRead = await client.readTarget("wZP:p2P");
    expect(paneRead).toEqual({
      pane_id: "wZP:p2P",
      text: "All checks passed\npane tail",
      truncated: false,
    });
    const agentRead = await client.readTarget("worker1");
    expect(agentRead).toEqual({
      pane_id: "worker1",
      text: "agent tail",
      truncated: false,
    });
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
            stdout: "Waiting on user confirmation\n",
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
            stdout: "All 42 tests passed.\n",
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

interface MockCoreTerminal {
  address: string;
  name?: string | null;
  argv: string[];
  cwd: string;
  foreground?: { pid: number; name: string; argv: string[]; cwd: string } | null;
  labels: Record<string, string>;
  parent?: string | null;
  state: "live" | "finished";
  status: { state: string; app?: string; kind?: string | null } | null;
  status_ms?: number | null;
  turn?: number;
  reported?: boolean;
  template?: string | null;
  title?: string;
}

async function startMockHerdrCoreServer(options: {
  terminals: MockCoreTerminal[];
  readTextByAddress?: Record<string, string>;
  onCall?: (method: string, params: Record<string, unknown>) => unknown;
}) {
  const dir = await mkdtemp(join(tmpdir(), "agent-hc-mock-"));
  const socketPath = join(dir, "default.sock");
  const subscriberSockets = new Set<net.Socket>();
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];

  const server = net.createServer((conn) => {
    let buf = "";
    conn.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      for (;;) {
        const nl = buf.indexOf("\n");
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const req = JSON.parse(line) as {
          id?: string;
          method: string;
          params?: Record<string, unknown>;
        };
        const params = req.params ?? {};
        calls.push({ method: req.method, params });

        const reply = (result: unknown) => {
          conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
        };
        const fail = (kind: string, message: string) => {
          conn.write(
            `${JSON.stringify({ jsonrpc: "2.0", id: req.id, error: { code: -32000, message, data: { kind } } })}\n`,
          );
        };

        if (options.onCall) {
          const custom = options.onCall(req.method, params);
          if (custom !== undefined) {
            reply(custom);
            continue;
          }
        }

        switch (req.method) {
          case "server.status":
            reply({ version: "0.1.23", live: options.terminals.length, finished: 0 });
            break;
          case "terminal.list":
            reply({ terminals: options.terminals, hidden_finished: 0, machines: [] });
            break;
          case "terminal.get": {
            const found = options.terminals.find((t) => t.address === params.terminal);
            if (!found) fail("not_found", "not found");
            else reply(found);
            break;
          }
          case "terminal.read": {
            const addr = String(params.terminal ?? "");
            const text = options.readTextByAddress?.[addr] ?? "terminal output";
            reply({ text, complete: true, how: "history" });
            break;
          }
          case "terminal.run": {
            const on = typeof params.on === "string" && params.on ? `${params.on}/` : "";
            const addr = `${on}t${options.terminals.length + 1}`;
            const created: MockCoreTerminal = {
              address: addr,
              name: typeof params.name === "string" ? params.name : null,
              argv: Array.isArray(params.argv) ? (params.argv as string[]) : ["zsh"],
              cwd: typeof params.cwd === "string" ? params.cwd : "/",
              labels: (params.labels as Record<string, string>) ?? {},
              state: "live",
              status: {
                state: "idle",
                app: Array.isArray(params.argv) ? String(params.argv[0]) : undefined,
              },
              status_ms: Date.now(),
              turn: 0,
              reported: true,
            };
            options.terminals.push(created);
            reply(created);
            break;
          }
          case "terminal.wait":
            reply({
              terminal: String(params.terminal ?? ""),
              ended: true,
              reason: "status",
              turn: 0,
              children: [],
            });
            break;
          case "terminal.send":
            reply({ ok: true });
            break;
          case "terminal.kill": {
            const idx = options.terminals.findIndex((t) => t.address === params.terminal);
            if (idx === -1) fail("not_found", "not found");
            else {
              const [removed] = options.terminals.splice(idx, 1);
              reply({ ...removed, state: "finished" });
            }
            break;
          }
          case "terminal.rm":
            reply({ ok: true });
            break;
          case "events.subscribe":
            subscriberSockets.add(conn);
            conn.on("close", () => subscriberSockets.delete(conn));
            reply({ seq: 1, terminals: options.terminals });
            break;
          default:
            fail("method_not_found", `unknown ${req.method}`);
        }
      }
    });
  });

  await new Promise<void>((resolveListen) => server.listen(socketPath, resolveListen));

  return {
    socketPath,
    calls,
    emitEvent(params: {
      seq: number;
      type: string;
      terminal?: string;
      data?: Record<string, unknown>;
    }) {
      const frame = `${JSON.stringify({ jsonrpc: "2.0", method: "event", params })}\n`;
      for (const sock of subscriberSockets) {
        sock.write(frame);
      }
    },
    async close() {
      for (const sock of subscriberSockets) sock.destroy();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe("herdr-core backend, dual-runtime routing, and security boundaries", () => {
  it("enforces local-vs-federated scoping, restricted_read_roots, Codex --no-daemon, and status guards over Unix socket", async () => {
    const allowedDir = await mkdtemp(join(tmpdir(), "agent-hc-root-"));
    const mock = await startMockHerdrCoreServer({
      terminals: [
        {
          address: "t7",
          name: "local-worker",
          argv: ["pi"],
          cwd: allowedDir,
          foreground: { pid: 100, name: "pi", argv: ["pi"], cwd: allowedDir },
          labels: {},
          state: "live",
          status: { state: "idle", app: "pi" },
          status_ms: 1000,
          turn: 1,
          reported: true,
        },
        {
          address: "work-phi/t9",
          name: "restricted-worker",
          argv: ["claude"],
          cwd: "/srv/private",
          foreground: { pid: 200, name: "claude", argv: ["claude"], cwd: "/srv/private" },
          labels: {},
          state: "live",
          status: { state: "done", app: "claude" },
          status_ms: 1001,
          turn: 2,
          reported: true,
        },
        {
          address: "work-phi/t10",
          name: "public-worker",
          argv: ["claude"],
          cwd: "/srv/public/app",
          foreground: { pid: 201, name: "claude", argv: ["claude"], cwd: "/srv/public/app" },
          labels: {},
          state: "live",
          status: { state: "error", app: "claude" },
          status_ms: 1002,
          turn: 3,
          reported: true,
        },
        {
          address: "unlisted-box/t1",
          name: "secret-box",
          argv: ["pi"],
          cwd: "/root",
          labels: {},
          state: "live",
          status: { state: "idle", app: "pi" },
          status_ms: 1003,
          turn: 1,
          reported: true,
        },
      ],
      readTextByAddress: {
        t7: "local output",
        "work-phi/t10": "allowed public output",
      },
    });

    try {
      const config = HerdrConfigSchema.parse({
        enabled: true,
        runtime: "herdr-core",
        allowed_roots: [allowedDir],
        allowed_machines: ["work-phi"],
        machine_trust_profiles: { "work-phi": "restricted" },
        restricted_read_roots: { "work-phi": ["/srv/public"] },
      });
      const noopRunner: CommandRunner = {
        async exec() {
          return { exitCode: 0, stdout: "", stderr: "" };
        },
      };
      const client = new HerdrClient(config, noopRunner, { coreSocketPath: mock.socketPath });

      // Local snapshot MUST hide all federated peers (both allowlisted and unlisted).
      const localSnap = await client.snapshot();
      expect(localSnap.panes.map((p) => p.pane_id)).toEqual(["t7"]);
      expect(localSnap.agents.map((a) => a.pane_id)).toEqual(["t7"]);

      // Explicit allowlisted machine returns only that machine's terminals.
      const remoteSnap = await client.snapshot("work-phi");
      expect(remoteSnap.panes.map((p) => p.pane_id)).toEqual(["work-phi/t9", "work-phi/t10"]);

      // Unallowlisted machine fails closed even via target address prefix.
      await expect(client.readTarget("unlisted-box/t1")).rejects.toThrow("not allowlisted");

      // Restricted machine hard-denies read outside restricted_read_roots and allows inside.
      await expect(client.readTarget("work-phi/t9")).rejects.toThrow(
        "outside herdr.restricted_read_roots",
      );
      const allowedRead = await client.readTarget("work-phi/t10");
      expect(allowedRead.text).toBe("allowed public output");

      // Prompt refuses errored terminal on herdr-core.
      await expect(
        client.promptAgent({ target: "work-phi/t10", prompt: "continue" }),
      ).rejects.toThrow("errored agent");

      // startAgent launches Codex with --no-daemon + outlive_parent and sends initial prompt.
      const started = await client.startAgent({
        name: "codex-job",
        kind: "codex",
        cwd: allowedDir,
        prompt: "run tests",
        usePrimaryCheckout: true,
      });
      expect(started.runtime).toBe("herdr-core");
      expect(started.prompted).toBe(true);
      const runCall = mock.calls.find((c) => c.method === "terminal.run");
      expect(runCall?.params.argv).toEqual(["codex", "--no-daemon"]);
      expect(runCall?.params.no_parent).toBe(true);
      expect(runCall?.params.outlive_parent).toBe(true);

      // closePane kills and removes terminal cleanly.
      const closed = await client.closePane({ target: "t7" });
      expect(closed.paneId).toBe("t7");
    } finally {
      await mock.close();
      await rm(allowedDir, { recursive: true, force: true });
    }
  });

  it("supports dual-runtime (both) merging, graceful offline degradation, and name collision disambiguation", async () => {
    const allowedDir = await mkdtemp(join(tmpdir(), "agent-both-root-"));
    const mock = await startMockHerdrCoreServer({
      terminals: [
        {
          address: "t5",
          name: "shared-name",
          argv: ["pi"],
          cwd: allowedDir,
          labels: {},
          state: "live",
          status: { state: "idle", app: "pi" },
          status_ms: 500,
          turn: 1,
          reported: true,
        },
      ],
      readTextByAddress: { t5: "from herdr-core" },
    });

    try {
      let legacyDown = false;
      const legacyRunner: CommandRunner = {
        async exec(argv) {
          if (legacyDown) {
            return { exitCode: 1, stdout: "", stderr: "server not running" };
          }
          if (argv.includes("snapshot")) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                result: {
                  snapshot: {
                    workspaces: [
                      {
                        workspace_id: "w1",
                        label: "main",
                        focused: true,
                        tab_count: 1,
                        pane_count: 1,
                      },
                    ],
                    tabs: [
                      {
                        tab_id: "w1:t1",
                        workspace_id: "w1",
                        label: "dev",
                        focused: true,
                        pane_count: 1,
                      },
                    ],
                    panes: [
                      {
                        pane_id: "w1:p1",
                        tab_id: "w1:t1",
                        workspace_id: "w1",
                        focused: false,
                        cwd: allowedDir,
                      },
                    ],
                    agents: [
                      {
                        name: "shared-name",
                        agent: "pi",
                        agent_status: "idle",
                        pane_id: "w1:p1",
                        tab_id: "w1:t1",
                        workspace_id: "w1",
                        focused: false,
                      },
                    ],
                  },
                },
              }),
              stderr: "",
            };
          }
          if (argv.includes("get")) {
            return {
              exitCode: 0,
              stdout: JSON.stringify({
                result: {
                  agent: {
                    name: "shared-name",
                    agent: "pi",
                    agent_status: "idle",
                    pane_id: "w1:p1",
                    tab_id: "w1:t1",
                    workspace_id: "w1",
                    focused: false,
                  },
                },
              }),
              stderr: "",
            };
          }
          if (argv.includes("read")) {
            return { exitCode: 0, stdout: "from legacy herdr", stderr: "" };
          }
          return { exitCode: 0, stdout: "{}", stderr: "" };
        },
      };

      const config = HerdrConfigSchema.parse({
        enabled: true,
        runtime: "both",
        default_runtime: "herdr",
        allowed_roots: [allowedDir],
      });
      const client = new HerdrClient(config, legacyRunner, { coreSocketPath: mock.socketPath });

      // Merges both runtimes cleanly.
      const snap = await client.snapshot();
      expect(snap.panes.map((p) => p.pane_id).sort()).toEqual(["t5", "w1:p1"]);

      // Routes unambiguously by ID.
      expect((await client.readTarget("w1:p1")).text).toBe("from legacy herdr");
      expect((await client.readTarget("t5")).text).toBe("from herdr-core");

      // Fails closed on bare-name collision unless runtime is specified.
      await expect(client.readTarget("shared-name")).rejects.toThrow("exists in both");
      expect((await client.readTarget("shared-name", { runtime: "herdr-core" })).text).toBe(
        "from herdr-core",
      );

      // Graceful degradation when one daemon is offline.
      legacyDown = true;
      const degradedSnap = await client.snapshot();
      expect(degradedSnap.panes.map((p) => p.pane_id)).toEqual(["t5"]);
    } finally {
      await mock.close();
      await rm(allowedDir, { recursive: true, force: true });
    }
  });

  it("streams herdr-core events in HerdrWatcher and enforces restricted-host policy & inbox focus URLs for terminal addresses", async () => {
    const allowedDir = await mkdtemp(join(tmpdir(), "agent-hc-watch-"));
    const terminals: MockCoreTerminal[] = [
      {
        address: "t3",
        name: null,
        argv: ["claude"],
        cwd: allowedDir,
        labels: {},
        state: "live",
        status: { state: "working", app: "claude" },
        status_ms: 100,
        turn: 1,
        reported: true,
      },
    ];
    const mock = await startMockHerdrCoreServer({
      terminals,
      readTextByAddress: { t3: "Permission required?" },
    });
    const db = new Database(":memory:");
    const alerts: WatchAlertEvent[] = [];

    const config = HerdrConfigSchema.parse({
      enabled: true,
      runtime: "herdr-core",
      allowed_roots: [allowedDir],
      auto_watch_blocked: true,
      auto_watch_dwell_seconds: 0,
    });
    const noopRunner: CommandRunner = {
      async exec() {
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const client = new HerdrClient(config, noopRunner, { coreSocketPath: mock.socketPath });
    const watcher = new HerdrWatcher(db, client, {
      autoWatchBlocked: true,
      autoWatchDwellMs: 0,
      onAlert: (ev) => {
        alerts.push(ev);
      },
    });

    try {
      await watcher.start();
      const first = terminals[0];
      if (!first) throw new Error("expected mock terminal");
      first.status = { state: "blocked", app: "claude" };
      first.status_ms = 200;
      mock.emitEvent({ seq: 2, type: "status", terminal: "t3" });

      await Bun.sleep(60);
      expect(alerts.some((a) => a.paneId === "t3" && a.status === "blocked")).toBe(true);

      // Policy label + validateMutation extract machine from target="work-phi/t7" without explicit machine arg.
      const restrictedHosts = new Set(["work-phi"]);
      const resolved = resolveToolLabel(
        "herdr_read",
        { target: "work-phi/t7" },
        {
          restrictedHosts,
          extensionLabels: {
            herdr_read: { integrity: "untrusted", confidentiality: "private" },
          },
        },
      );
      expect(resolved.label.confidentiality).toBe("restricted");
      expect(resolved.sourceTag).toBe("herdr:work-phi");

      const validation = herdrExtension.validateMutation?.(
        "herdr_read",
        { target: "work-phi/t7" },
        { restrictedHosts, config: HerdrConfigSchema.parse({ enabled: true }) },
      );
      expect(validation?.ok).toBe(false);

      // Inbox context + focus URL support herdr-core terminal addresses.
      const localCtx = InboxHerdrContextSchema.parse({ machine: "local", pane_id: "t7" });
      expect(buildHerdrFocusUrl(localCtx, "https://inbox.example.com")).toBe(
        "https://inbox.example.com/focus/herdr?terminal=t7",
      );
      const remoteCtx = InboxHerdrContextSchema.parse({ machine: "work-a", pane_id: "work-a/t7" });
      expect(buildHerdrFocusUrl(remoteCtx, "https://inbox.example.com")).toBe(
        "https://inbox.example.com/focus/herdr?machine=work-a&terminal=t7",
      );
    } finally {
      watcher.stop();
      db.close();
      await mock.close();
      await rm(allowedDir, { recursive: true, force: true });
    }
  });

  it("propagates herdr-core blocked metadata (status_kind, status_ms, turn, labels, parent) and suppresses auto-watch for working parents", async () => {
    const allowedDir = await mkdtemp(join(tmpdir(), "agent-hc-meta-"));
    const leadTerminal: MockCoreTerminal = {
      address: "t1",
      name: "lead",
      argv: ["pi"],
      cwd: allowedDir,
      state: "live",
      reported: true,
      status: { state: "working", app: "pi" },
      status_ms: 1000,
      turn: 1,
      labels: { role: "lead", bl: "BL-102" },
    };
    const childTerminal: MockCoreTerminal = {
      address: "t2",
      name: "child-worker",
      argv: ["claude"],
      cwd: allowedDir,
      parent: "t1",
      state: "live",
      reported: true,
      status: { state: "blocked", kind: "permission", app: "claude" },
      status_ms: 2500,
      turn: 4,
      labels: { role: "worker", bl: "BL-102" },
    };
    const terminals: MockCoreTerminal[] = [leadTerminal, childTerminal];
    const mock = await startMockHerdrCoreServer({
      terminals,
      readTextByAddress: { t2: "Allow bash? [y/n]" },
    });

    const db = new Database(":memory:");
    const alerts: WatchAlertEvent[] = [];
    const noopRunner: CommandRunner = {
      exec: async () => ({ exitCode: 1, stdout: "", stderr: "unused", timedOut: false }),
    };
    const config = {
      ...baseHerdrConfig([allowedDir]),
      runtime: "herdr-core" as const,
      default_runtime: "herdr-core" as const,
      core_session: "default",
    };
    const client = new HerdrClient(config, noopRunner, { coreSocketPath: mock.socketPath });
    const watcher = new HerdrWatcher(db, client, {
      autoWatchBlocked: true,
      autoWatchDwellMs: 0,
      onAlert: (ev) => {
        alerts.push(ev);
      },
    });

    try {
      await watcher.start();
      // Child blocked while parent t1 is working: auto-watch suppresses noisy escalation.
      const suppressed = await watcher.reconcile();
      expect(suppressed).toHaveLength(0);

      // Once parent t1 leaves working (idle), auto-watch escalates child with full metadata.
      leadTerminal.status = { state: "idle", app: "pi" };
      const escalated = await watcher.reconcile();
      expect(escalated).toHaveLength(1);
      const alert = escalated[0];
      if (!alert) throw new Error("expected blocked alert");
      expect(alert.status).toBe("blocked");
      expect(alert.statusKind).toBe("permission");
      expect(alert.statusMs).toBe(2500);
      expect(alert.turn).toBe(4);
      expect(alert.parent).toBe("t1");
      expect(alert.labels).toEqual({ role: "worker", bl: "BL-102" });

      const mapped = mapHerdrWatchAlertToInboxEvent(alert, 1_700_000_000_000);
      expect(mapped.input.herdr?.status_kind).toBe("permission");
      expect(mapped.input.herdr?.status_ms).toBe(2500);
      expect(mapped.input.herdr?.turn).toBe(4);
      expect(mapped.input.herdr?.parent).toBe("t1");
      expect(mapped.input.herdr?.labels).toEqual({ role: "worker", bl: "BL-102" });

      const inboxStore = new InboxStore(db);
      const { event } = inboxStore.record(mapped.client, mapped.input);
      const xml = formatEventXml(event);
      expect(xml).toContain('herdr_status_kind="permission"');
      expect(xml).toContain('herdr_status_ms="2500"');
      expect(xml).toContain('herdr_turn="4"');
      expect(xml).toContain('herdr_parent="t1"');

      // Explicit watch still alerts even while parent t1 is working.
      leadTerminal.status = { state: "working", app: "pi" };
      childTerminal.status_ms = 3500;
      watcher.watch(["child-worker"], ["blocked"]);
      const explicitEmitted = await watcher.reconcile();
      expect(
        explicitEmitted.some((ev) => ev.name === "child-worker" && ev.status === "blocked"),
      ).toBe(true);
      expect(explicitEmitted.find((ev) => ev.status === "blocked")?.statusKind).toBe("permission");

      // When explicitly watched child resumes working, watcher emits resolved.
      childTerminal.status = { state: "working", app: "claude" };
      childTerminal.status_ms = 4500;
      const resolvedEmitted = await watcher.reconcile();
      expect(
        resolvedEmitted.some((ev) => ev.name === "child-worker" && ev.status === "resolved"),
      ).toBe(true);
    } finally {
      watcher.stop();
      db.close();
      await mock.close();
      await rm(allowedDir, { recursive: true, force: true });
    }
  });

  it("withdraws correlated open Unharness questions and pending approvals on herdr resolved and handles auth blockers notify-only", async () => {
    const db = new Database(":memory:");
    try {
      const inboxStore = new InboxStore(db);
      const questions = new QuestionStore(db);
      const policy = new PolicyGate(db, {
        approve: ["herdr_agent_prompt"],
        deny: [],
      });
      const events = new SessionEventBus(db);
      const presence = new DeskPresenceTracker({ autoScheduleTimers: false });

      const emittedBusAlerts: Array<{
        messageId: string;
        source: string;
        text: string;
        notificationTag: string;
      }> = [];
      const supersededTags: Array<{ tag: string; body?: string }> = [];
      let triageCalled = 0;
      let mainCalled = 0;

      const router = new InboxRouter({
        store: inboxStore,
        config: {
          herdr_focus_base_url: "https://inbox.example.com",
          sources: {
            "herdr:local": {
              mode: "immediate",
              min_urgency: "low",
              cooldown_seconds: 0,
              flap_debounce_seconds: 0,
              desk_dwell_seconds: 60,
              batch_window_seconds: 60,
            },
          },
          budget: {
            max_per_source_per_hour: 10,
            max_total_per_day: 50,
            fail_open_high_urgency: true,
          },
          digest: {
            enabled: false,
            schedule: "0 8 * * *",
            max_events_per_digest: 50,
            include_self_resolved: false,
          },
        },
        presence,
        triageEvent: async () => {
          triageCalled += 1;
          return { ok: true, decision: { action: "escalate_to_main", reason: "test" } };
        },
        submitAndWait: async () => {
          mainCalled += 1;
          return { text: "main reply" };
        },
        emitToEventBus: (alert) => {
          emittedBusAlerts.push({
            messageId: alert.messageId,
            source: alert.source,
            text: alert.text,
            notificationTag: alert.notificationTag,
          });
        },
        onHerdrResolved: ({ groupKey, event }) => {
          withdrawCorrelatedHerdrAttention({
            groupKey,
            questions,
            policy,
            events,
            supersedePushTag: (tag, body) => supersededTags.push({ tag, body }),
            summary: event.summary,
          });
        },
        autoScheduleTimers: false,
      });

      // 1. status_kind=auth while away -> notify-only, zero triage/main LLM wakes, focus link included.
      const { event: authEvent } = inboxStore.record("herdr:local", {
        kind: "blocked",
        urgency: "high",
        summary: 'Herdr agent "oauth-worker" is blocked',
        details: "machine: local\nstatus: blocked\nstatus_kind: auth\npane_id: t9",
        herdr: {
          machine: "local",
          agent: "oauth-worker",
          pane_id: "t9",
          status_kind: "auth",
          status_ms: 5000,
          turn: 2,
        },
      });
      const authOutcome = await router.handleEvent(authEvent);
      expect(authOutcome.action).toBe("triaged");
      expect(triageCalled).toBe(0);
      expect(mainCalled).toBe(0);
      expect(emittedBusAlerts).toHaveLength(1);
      expect(emittedBusAlerts[0]?.source).toBe("inbox:auth:herdr_local");
      expect(emittedBusAlerts[0]?.text).toContain(
        "never enter passwords, OTPs, or secrets via chat",
      );
      expect(emittedBusAlerts[0]?.text).toContain(
        "https://inbox.example.com/focus/herdr?terminal=t9",
      );
      const authGroupKey = computeHerdrGroupKey(authEvent.herdr);
      if (!authGroupKey) throw new Error("expected auth group key");
      expect(emittedBusAlerts[0]?.notificationTag).toBe(
        formatHerdrBlockedNotificationTag(authGroupKey),
      );

      // 2. Correlated open Question + pending PolicyGate approval auto-withdraw on herdr resolved.
      const targetGroupKey = "herdr:local:t7";
      const q = questions.create({
        prompt: "Pick deployment target",
        options: [{ id: "staging", label: "Staging" }],
        herdrGroupKey: targetGroupKey,
      });
      const appr = policy.requestApproval(
        "herdr_agent_prompt",
        { target: "t7", prompt: "continue" },
        'Prompt Herdr agent "t7"',
      );
      expect(appr.herdrGroupKey).toBe(targetGroupKey);

      const durableEvents: Array<{ type: string; data: Record<string, unknown> }> = [];
      events.subscribe((ev) => {
        if (ev.kind === "durable") {
          durableEvents.push({ type: ev.type, data: ev.data as Record<string, unknown> });
        }
      });

      const { event: resolvedEvent } = inboxStore.record("herdr:local", {
        kind: "resolved",
        urgency: "low",
        summary: 'Herdr agent "worker" resumed or focused',
        herdr: { machine: "local", agent: "worker", pane_id: "t7" },
      });
      await router.handleEvent(resolvedEvent);

      expect(questions.get(q.id)?.state).toBe("withdrawn");
      expect(policy.get(appr.id)?.status).toBe("withdrawn");
      expect(
        durableEvents.some(
          (e) =>
            e.type === "question.resolved" &&
            e.data.questionId === q.id &&
            e.data.status === "withdrawn",
        ),
      ).toBe(true);
      expect(
        durableEvents.some(
          (e) =>
            e.type === "approval.resolved" &&
            e.data.approvalId === appr.id &&
            e.data.decision === "withdrawn",
        ),
      ).toBe(true);
      expect(
        supersededTags.some((t) => t.tag === formatHerdrBlockedNotificationTag(targetGroupKey)),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("enforces Tier-2 guarded herdr_unblock CAS preconditions, restricted-host warnings, untrusted provenance, and post-delivery verification", async () => {
    const allowedDir = await mkdtemp(join(tmpdir(), "agent-hc-unblock-"));
    const blockedTerminal: MockCoreTerminal = {
      address: "t5",
      name: "claude-fix",
      argv: ["claude"],
      cwd: allowedDir,
      state: "live",
      reported: true,
      status: { state: "blocked", kind: "permission", app: "claude" },
      status_ms: 9000,
      turn: 3,
      labels: { bl: "BL-103" },
    };
    const authTerminal: MockCoreTerminal = {
      address: "t6",
      name: "oauth-cli",
      argv: ["codex"],
      cwd: allowedDir,
      state: "live",
      reported: true,
      status: { state: "blocked", kind: "auth", app: "codex" },
      status_ms: 9100,
      turn: 1,
      labels: {},
    };
    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const syntheticToken = `ghp_${"a".repeat(36)}`;
    const mock = await startMockHerdrCoreServer({
      terminals: [blockedTerminal, authTerminal],
      readTextByAddress: {
        t5: `Approved bash; running tests... GITHUB_TOKEN=${syntheticToken}`,
      },
      onCall: (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "terminal.keys" && params.terminal === "t5") {
          blockedTerminal.status = { state: "working", app: "claude" };
          blockedTerminal.status_ms = 9500;
          blockedTerminal.turn = 4;
          return { status: "working", turn: 4 };
        }
        if (method === "terminal.send" && params.terminal === "t5") {
          blockedTerminal.status = { state: "working", app: "claude" };
          blockedTerminal.status_ms = 9900;
          blockedTerminal.turn = 5;
          return { started: true, status: "working", turn: 5 };
        }
        return undefined;
      },
    });

    const db = new Database(":memory:");
    const noopRunner: CommandRunner = {
      exec: async () => ({ exitCode: 1, stdout: "", stderr: "unused", timedOut: false }),
    };
    const config = {
      ...baseHerdrConfig([allowedDir]),
      runtime: "herdr-core" as const,
      default_runtime: "herdr-core" as const,
      core_session: "default",
      allowed_machines: ["work-phi"],
      machine_trust_profiles: { "work-phi": "restricted" as const },
    };
    const client = new HerdrClient(config, noopRunner, { coreSocketPath: mock.socketPath });

    try {
      // 1. herdr_agent_prompt still refuses blocked targets.
      await expect(client.promptAgent({ target: "t5", prompt: "approve it" })).rejects.toThrow(
        /Refusing to prompt blocked agent/,
      );

      // 2. CAS preconditions fail closed on status_ms mismatch, turn mismatch, auth kind, invalid keys/text, and legacy pane IDs.
      await expect(
        client.unblockAgent({
          target: "t5",
          expectedStatusMs: 8888,
          expectedTurn: 3,
          keys: ["y", "enter"],
          verifyDelayMs: 0,
        }),
      ).rejects.toThrow(/status_ms changed/);

      await expect(
        client.unblockAgent({
          target: "t5",
          expectedStatusMs: 9000,
          expectedTurn: 2,
          keys: ["y", "enter"],
          verifyDelayMs: 0,
        }),
      ).rejects.toThrow(/turn changed/);

      await expect(
        client.unblockAgent({
          target: "t6",
          expectedStatusMs: 9100,
          expectedTurn: 1,
          text: "secret",
          verifyDelayMs: 0,
        }),
      ).rejects.toThrow(/interactive auth prompts/);

      await expect(
        client.unblockAgent({
          target: "t5",
          expectedStatusMs: 9000,
          expectedTurn: 3,
          keys: ["y"],
          text: "also text",
          verifyDelayMs: 0,
        }),
      ).rejects.toThrow(/exactly one of keys or text/);

      await expect(
        client.unblockAgent({
          target: "w1:p2",
          expectedStatusMs: 9000,
          expectedTurn: 3,
          keys: ["y"],
          verifyDelayMs: 0,
        }),
      ).rejects.toThrow(/requires the herdr-core runtime/);

      // No terminal.keys or terminal.send calls occurred on any rejected precondition.
      expect(
        rpcCalls.filter((c) => c.method === "terminal.keys" || c.method === "terminal.send"),
      ).toHaveLength(0);

      // 3. Valid keys unblock succeeds, verifies post-delivery transition, and redacts secrets in tail.
      const keysResult = await client.unblockAgent({
        target: "t5",
        expectedStatusMs: 9000,
        expectedTurn: 3,
        keys: ["y", "enter"],
        verifyDelayMs: 0,
      });
      expect(keysResult.method).toBe("keys");
      expect(keysResult.delivered).toBe(true);
      expect(keysResult.unblocked).toBe(true);
      expect(keysResult.currentStatus).toBe("working");
      expect(keysResult.currentTurn).toBe(4);
      expect(keysResult.tail).toContain("running tests");
      expect(keysResult.tail).not.toContain(syntheticToken);

      // 4. Subsequent unblock attempt fails closed because terminal is now working (not blocked).
      await expect(
        client.unblockAgent({
          target: "t5",
          expectedStatusMs: 9500,
          expectedTurn: 4,
          keys: ["y"],
          verifyDelayMs: 0,
        }),
      ).rejects.toThrow(/not "blocked"/);

      // 5. Valid text unblock sends force: true and if: "blocked".
      blockedTerminal.status = { state: "blocked", kind: "question", app: "claude" };
      blockedTerminal.status_ms = 9700;
      blockedTerminal.turn = 4;
      const sendResult = await client.unblockAgent({
        target: "claude-fix",
        expectedStatusMs: 9700,
        expectedTurn: 4,
        text: "Option 2",
        verifyDelayMs: 0,
      });
      expect(sendResult.method).toBe("send");
      expect(sendResult.unblocked).toBe(true);
      expect(sendResult.currentTurn).toBe(5);
      const sendCall = rpcCalls.find((c) => c.method === "terminal.send");
      expect(sendCall?.params).toMatchObject({
        terminal: "t5",
        text: "Option 2",
        force: true,
        if: "blocked",
      });

      // 6. PolicyGate Tier-2 approval binds action_hash, RESTRICTED warning, and untrusted provenance.
      expect(herdrExtension.defaultApproveTools).toContain("herdr_unblock");
      const gate = new PolicyGate(
        db,
        {
          approve: [...(herdrExtension.defaultApproveTools ?? [])],
          deny: [],
          hosts: { "work-phi": { trust_profile: "restricted" } },
        },
        { extensions: [herdrExtension] },
      );
      const args1 = {
        target: "work-phi/t7",
        expected_status_ms: 9000,
        expected_turn: 3,
        keys: ["y", "enter"],
      };
      const args2 = {
        target: "work-phi/t7",
        expected_status_ms: 9001,
        expected_turn: 3,
        keys: ["y", "enter"],
      };
      const decision = gate.evaluate("herdr_unblock", args1);
      expect(decision.tier).toBe("approve");
      if (decision.tier !== "approve") throw new Error("expected approve decision");
      const appr1 = gate.requestApproval("herdr_unblock", args1, decision.summary);
      const appr2 = gate.requestApproval("herdr_unblock", args2, decision.summary);
      expect(appr1.actionHash).not.toBe(appr2.actionHash);
      expect(appr1.hostBadge).toBe("work-phi");
      expect(appr1.warnings).toContain("RESTRICTED");
      expect(appr1.provenance?.integrity).toBe("untrusted");
      expect(appr1.provenance?.confidentiality).toBe("restricted");
      expect(appr1.herdrGroupKey).toBe("herdr:work-phi:work-phi/t7");
    } finally {
      db.close();
      await mock.close();
      await rm(allowedDir, { recursive: true, force: true });
    }
  });
});
