import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentConfigSchema } from "../config.ts";
import { SessionEventBus } from "../events/bus.ts";
import { DeskPresenceTracker } from "../inbox/presence.ts";
import {
  buildDoneHandoffActions,
  formatHerdrBlockedNotificationTag,
  InboxRouter,
} from "../inbox/router.ts";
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
  HerdrClient,
} from "./client.ts";
import { HerdrConfigSchema, herdrExtension } from "./extension.ts";
import { type MockCoreTerminal, startMockHerdrCoreServer } from "./test-mock.ts";
import { createHerdrTools } from "./tools.ts";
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
});

describe("HerdrWatcher socket supervision", () => {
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
    const mock = await startMockHerdrCoreServer({
      terminals: [
        {
          address: "home-server/t1",
          name: "worker-a",
          argv: ["pi"],
          cwd: "/srv/app",
          state: "live",
          status: { state: "blocked", app: "pi" },
          status_ms: 7000,
          turn: 7,
          reported: true,
        },
      ],
      readTextByAddress: { "home-server/t1": "Waiting on approval" },
      onCall(method) {
        if (method === "terminal.list") {
          pollAttempt += 1;
          pollTimestamps.push(Date.now());
          // First 2 polls simulate host asleep / unreachable -> must back off without alerts.
          if (pollAttempt <= 2) {
            throw new Error("ssh: connect to host timed out");
          }
        }
        return undefined;
      },
    });

    const alerts: WatchAlertEvent[] = [];
    const cfg = {
      ...baseHerdrConfig([]),
      allowed_machines: ["home-server"],
    };
    const client = new HerdrClient(cfg, undefined, { socketPath: mock.socketPath });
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
        paneId: "home-server/t1",
        tail: "Waiting on approval",
      });

      // Unwatching remote machine leaves local watch intact.
      expect(watcher.unwatch(["worker-a"], "home-server")).toBe(1);
      expect(watcher.list().map((w) => [w.machine, w.name])).toEqual([["", "worker-a"]]);
    } finally {
      watcher.stop();
      await mock.close();
      db.close();
    }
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
          paneId: "work-a/t2P",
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
          pane_id: "work-a/t2P",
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
        paneId: "work-a/t2P",
        tail: "Needs operator choice",
      });

      // Duplicate within the same second bucket deduplicates before waking InboxRouter again.
      await handler({
        machine: "work-a",
        name: "worker-a",
        status: "blocked",
        paneId: "work-a/t2P",
        tail: "Needs operator choice",
      });

      expect(submitted).toHaveLength(1);
      expect(submitted[0]?.sourceHost).toBe("work-a");
      expect(submitted[0]?.prompt).toContain('herdr_machine="work-a"');
      expect(submitted[0]?.prompt).toContain('herdr_agent="worker-a"');
      expect(submitted[0]?.prompt).toContain('herdr_pane_id="work-a/t2P"');
      expect(submitted[0]?.prompt).toContain("herdr_read");
      expect(telegramMessages).toEqual(["Checked pane and summarized blocker."]);
    } finally {
      await router.stop();
      db.close();
    }
  });

  it("offers Diff, Review, and Follow up on done-handoff cards that stay Tier-2, except on restricted hosts", async () => {
    const db = new Database(":memory:");
    const now = () => 1_700_000_000_000;
    const store = new InboxStore(db, { now });
    const cards: Array<{
      blocks: Array<{
        type: string;
        items?: Array<{ label: string; value?: string; action?: string; text?: string }>;
      }>;
    }> = [];
    const router = new InboxRouter({
      store,
      config: AgentConfigSchema.parse({}).inbox,
      autoScheduleTimers: false,
      now,
      resolveTrustProfile: (host) => (host === "vps" ? "restricted" : "standard"),
      submitAndWait: async () => ({ text: "NO_REPLY" }),
      triageEvent: async () => ({
        ok: true,
        decision: { action: "notify_now", summary: "Agent finished", reason: "done" },
      }),
      emitToEventBus: (alert) => {
        cards.push(JSON.parse(alert.card?.json ?? "{}"));
      },
    });
    const cwd = "/Users/example/dev/agent/.worktrees/bl-117-handoff";
    const labels = { bl: "BL-117", repo: "agent", branch: "bl-117-handoff", role: "worker" };
    const finish = async (machine: string) => {
      const { client, input } = mapHerdrWatchAlertToInboxEvent(
        { machine, name: "worker-a", status: "done", paneId: "t7", cwd, labels },
        now(),
      );
      const { event } = store.record(client, input);
      await router.handleEvent(event);
      const card = cards.at(-1);
      const fields = card?.blocks.find((b) => b.type === "fields")?.items ?? [];
      const actions = card?.blocks.find((b) => b.type === "actions")?.items ?? [];
      return { event, fields, actions };
    };

    try {
      const done = await finish("dev-box");
      expect(done.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ label: "Item", value: "BL-117" }),
          expect.objectContaining({ label: "Repo", value: "agent" }),
          expect.objectContaining({ label: "Branch", value: "bl-117-handoff" }),
        ]),
      );
      const handoff = buildDoneHandoffActions(done.event);
      expect(done.actions.slice(0, 3)).toEqual(
        handoff.map(({ label, text }) => ({ action: "send_message", label, text })),
      );
      expect(handoff.map((a) => a.label)).toEqual(["Diff", "Review", "Follow up"]);
      expect(handoff[0]?.text).toContain("git_inspect");
      expect(handoff[0]?.text).toContain(cwd);

      const review = handoff[1]?.proposal;
      const followUp = handoff[2]?.proposal;
      expect(review).toEqual({
        toolName: "herdr_agent_start",
        args: {
          name: "review-bl-117",
          cwd,
          workspace_label: "agent",
          tab_label: "review-bl-117",
          use_primary_checkout: true,
          labels: { bl: "BL-117", repo: "agent", branch: "bl-117-handoff", role: "reviewer" },
          prompt: expect.stringContaining("bl-117-handoff"),
          machine: "dev-box",
        },
      });
      expect(handoff[1]?.text).toContain(JSON.stringify(review?.args));
      expect(followUp).toEqual({
        toolName: "herdr_agent_prompt",
        args: { target: "t7", machine: "dev-box" },
      });

      const gate = new PolicyGate(
        db,
        { approve: [...(herdrExtension.defaultApproveTools ?? [])], deny: [], hosts: {} },
        { extensions: [herdrExtension] },
      );
      const calls = [
        { name: "herdr_agent_start", arguments: review?.args ?? {} },
        { name: "herdr_agent_prompt", arguments: { ...followUp?.args, prompt: "Rebase on main" } },
      ];
      for (const [index, call] of calls.entries()) {
        const result = await gate.checkToolCall({
          type: "toolCall",
          id: `call_${index}`,
          name: call.name,
          arguments: JSON.parse(JSON.stringify(call.arguments)),
        });
        expect(result?.block).toStartWith("Approval required");
      }
      expect(gate.listPending().map((p) => p.toolName)).toEqual([
        "herdr_agent_start",
        "herdr_agent_prompt",
      ]);

      const restricted = await finish("vps");
      expect(restricted.fields).toEqual(
        expect.arrayContaining([expect.objectContaining({ label: "Item", value: "BL-117" })]),
      );
      expect(restricted.actions.map((a) => a.label)).not.toContain("Review");
      expect(restricted.actions.filter((a) => a.action === "send_message")).toEqual([
        expect.objectContaining({ label: "Mute similar" }),
      ]);
    } finally {
      await router.stop();
      db.close();
    }
  });

  it("keeps the watch on a run terminal after done, leaves idle to the run report, relays a later blocked turn, and removes it when the terminal exits", async () => {
    const db = new Database(":memory:");
    const alerts: WatchAlertEvent[] = [];
    const mock = await startMockHerdrCoreServer({ terminals: [] });
    const client = new HerdrClient(baseHerdrConfig([]), undefined, { socketPath: mock.socketPath });
    const watcher = new HerdrWatcher(db, client, { onAlert: (ev) => void alerts.push(ev) });
    const agent = (
      name: string,
      agent_status: "done" | "working" | "idle" | "blocked",
      seq: number,
    ) => ({
      name,
      pane_id: name === "impl" ? "t1" : "t2",
      tab_id: "w1:t1",
      workspace_id: "w1",
      agent_status,
      focused: false,
      state_change_seq: seq,
      ...(name === "impl" ? { labels: { run: "run-a" } } : {}),
    });
    try {
      watcher.watch(["impl", "solo"]);
      await watcher.reconcile([agent("impl", "done", 1), agent("solo", "done", 1)]);
      expect(alerts.map((a) => `${a.name}:${a.status}`)).toEqual(["impl:done", "solo:done"]);
      // Only the run terminal stays watched after done.
      expect(watcher.list().map((w) => w.name)).toEqual(["impl"]);

      await watcher.reconcile([agent("impl", "working", 2)]);
      await watcher.reconcile([agent("impl", "idle", 3)]);
      await watcher.reconcile([agent("impl", "blocked", 4)]);
      expect(alerts.slice(2).map((a) => `${a.name}:${a.status}`)).toEqual(["impl:blocked"]);

      await watcher.reconcile([]);
      expect(alerts.slice(3).map((a) => `${a.name}:${a.status}`)).toEqual([
        "impl:resolved",
        "impl:absent",
      ]);
      expect(watcher.list()).toEqual([]);
    } finally {
      watcher.stop();
      db.close();
      await mock.close();
    }
  });

  it("autoWatchBlocked applies local dwell, cancels before dwell on focus, and emits resolved after emit", async () => {
    const db = new Database(":memory:");
    const alerts: WatchAlertEvent[] = [];
    const mock = await startMockHerdrCoreServer({
      terminals: [
        {
          address: "t2",
          name: "stuck-pane",
          argv: ["pi"],
          cwd: "/tmp",
          state: "live",
          status: { state: "blocked", app: "pi" },
          status_ms: 2000,
          turn: 2,
          reported: true,
        },
      ],
      readTextByAddress: { t2: "Waiting on user confirmation\n" },
    });

    const client = new HerdrClient(baseHerdrConfig([]), undefined, { socketPath: mock.socketPath });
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
          pane_id: "t1",
          tab_id: "t1",
          workspace_id: "local",
          agent_status: "blocked",
          focused: false,
          state_change_seq: 1,
        },
      ]);
      await Bun.sleep(10);
      await watcher.reconcile([
        {
          name: "quick-pane",
          pane_id: "t1",
          tab_id: "t1",
          workspace_id: "local",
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
          pane_id: "t2",
          tab_id: "t2",
          workspace_id: "local",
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
        paneId: "t2",
        tail: "Waiting on user confirmation",
      });

      await watcher.reconcile([
        {
          name: "stuck-pane",
          pane_id: "t2",
          tab_id: "t2",
          workspace_id: "local",
          agent_status: "working",
          focused: false,
          state_change_seq: 3,
        },
      ]);
      expect(alerts).toHaveLength(2);
      expect(alerts[1]).toMatchObject({
        name: "stuck-pane",
        status: "resolved",
        paneId: "t2",
      });
    } finally {
      watcher.stop();
      await mock.close();
      db.close();
    }
  });

  it("autoWatchDone tracks continuous working duration, filters short turns, applies unfocused dwell, and suppresses completions at Layer 0 while desk is active", async () => {
    const db = new Database(":memory:");
    const alerts: WatchAlertEvent[] = [];
    let currentTime = 1_000_000;
    const mock = await startMockHerdrCoreServer({
      terminals: [
        {
          address: "t3",
          name: "long-worker",
          argv: ["pi"],
          cwd: "/Users/example/dev/acme-app",
          state: "live",
          status: { state: "done", app: "pi" },
          status_ms: 2000,
          turn: 2,
          reported: true,
        },
      ],
      readTextByAddress: { t3: "All 42 tests passed.\n" },
    });

    const client = new HerdrClient(baseHerdrConfig([]), undefined, { socketPath: mock.socketPath });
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
          pane_id: "t3",
          tab_id: "t3",
          workspace_id: "local",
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
          pane_id: "t3",
          tab_id: "t3",
          workspace_id: "local",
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
          pane_id: "t3",
          tab_id: "t3",
          workspace_id: "local",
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
        paneId: "t3",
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
      await mock.close();
      db.close();
    }
  });
});

describe("herdr-core backend and security boundaries", () => {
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
      const client = new HerdrClient(config, noopRunner, { socketPath: mock.socketPath });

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

      // startAgent launches Codex with --no-daemon + keep + outlive_parent + herdr.space/herdr.tab.
      const started = await client.startAgent({
        name: "codex-job",
        kind: "codex",
        cwd: allowedDir,
        workspaceLabel: "sp-agent",
        tabLabel: "codex-job",
        prompt: "run tests",
        usePrimaryCheckout: true,
      });
      expect(started.prompted).toBe(true);
      expect(started.workspaceId).toBe("sp-agent");
      expect(started.tabId).toBe("codex-job");
      const runCall = mock.calls.find((c) => c.method === "terminal.run");
      expect(runCall?.params.argv).toEqual(["codex", "--no-daemon"]);
      expect(runCall?.params.keep).toBe(true);
      expect(runCall?.params.no_parent).toBe(true);
      expect(runCall?.params.outlive_parent).toBe(true);
      expect(runCall?.params.labels).toEqual({
        "herdr.space": "sp-agent",
        "herdr.tab": "codex-job",
      });

      // closePane kills and removes terminal cleanly.
      const closed = await client.closePane({ target: "t7" });
      expect(closed.paneId).toBe("t7");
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
      allowed_roots: [allowedDir],
      auto_watch_blocked: true,
      auto_watch_dwell_seconds: 0,
    });
    const noopRunner: CommandRunner = {
      async exec() {
        return { exitCode: 0, stdout: "", stderr: "" };
      },
    };
    const client = new HerdrClient(config, noopRunner, { socketPath: mock.socketPath });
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

  it("propagates herdr-core blocked metadata (status_kind, status_ms, turn, labels, parent) and defers child alerts to live supervisor parents", async () => {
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
    };
    const client = new HerdrClient(config, noopRunner, { socketPath: mock.socketPath });
    const watcher = new HerdrWatcher(db, client, {
      autoWatchBlocked: true,
      autoWatchDwellMs: 0,
      onAlert: (ev) => {
        alerts.push(ev);
      },
    });

    try {
      await watcher.start();
      // Child blocked while live supervisor parent t1 is working, idle, or done: suppress child escalation.
      for (const parentState of ["working", "idle", "done"] as const) {
        leadTerminal.status = { state: parentState, app: "pi" };
        const suppressed = await watcher.reconcile();
        expect(suppressed).toHaveLength(0);
      }

      // When supervisor parent t1 itself blocks (asking the user), ONLY parent t1 escalates — never child t2.
      leadTerminal.status = { state: "blocked", kind: "question", app: "pi" };
      const parentOnly = await watcher.reconcile();
      expect(parentOnly.map((ev) => ev.paneId)).toEqual(["t1"]);

      // Once supervisor parent t1 enters error (or disappears), auto-watch escalates orphaned child with full metadata.
      leadTerminal.status = { state: "error", app: "pi" };
      const escalated = await watcher.reconcile();
      const alert = escalated.find((ev) => ev.paneId === "t2");
      if (!alert) throw new Error("expected blocked alert for orphaned child t2");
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

  it("suppresses autoWatchDone and run-adopted autoWatchBlocked for children overseen by a live supervisor while still surfacing auth and supervisor completions", async () => {
    const allowedDir = await mkdtemp(join(tmpdir(), "agent-hc-sup-done-"));
    let nowMs = 1_700_000_000_000;
    const supTerminal: MockCoreTerminal = {
      address: "t1",
      name: "sup",
      argv: ["pi"],
      cwd: allowedDir,
      state: "live",
      reported: true,
      status: { state: "working", app: "pi" },
      status_ms: nowMs,
      turn: 1,
      labels: { role: "supervisor", run: "run-42" },
    };
    const childTerminal: MockCoreTerminal = {
      address: "t2",
      name: "worker-child",
      argv: ["pi"],
      cwd: allowedDir,
      parent: "t1",
      state: "live",
      reported: true,
      status: { state: "working", app: "pi" },
      status_ms: nowMs,
      turn: 1,
      labels: { role: "worker", run: "run-42" },
    };
    const adoptedTerminal: MockCoreTerminal = {
      address: "t3",
      name: "adopted-worker",
      argv: ["claude"],
      cwd: allowedDir,
      state: "live",
      reported: true,
      status: { state: "blocked", kind: "permission", app: "claude" },
      status_ms: nowMs,
      turn: 2,
      labels: { role: "worker", run: "run-42" },
    };
    const terminals: MockCoreTerminal[] = [supTerminal, childTerminal, adoptedTerminal];
    const mock = await startMockHerdrCoreServer({ terminals });
    const db = new Database(":memory:");
    const noopRunner: CommandRunner = {
      exec: async () => ({ exitCode: 1, stdout: "", stderr: "unused", timedOut: false }),
    };
    const client = new HerdrClient(baseHerdrConfig([allowedDir]), noopRunner, {
      socketPath: mock.socketPath,
    });
    const watcher = new HerdrWatcher(db, client, {
      autoWatchBlocked: true,
      autoWatchDone: true,
      autoWatchDwellMs: 0,
      autoWatchDoneMinWorkingMs: 60_000,
      now: () => nowMs,
    });

    try {
      await watcher.start();
      // Adopted worker blocked on permission is suppressed by live role=supervisor sharing run=run-42.
      expect(await watcher.reconcile()).toHaveLength(0);

      // Auth blocker still surfaces even under a live supervisor.
      adoptedTerminal.status = { state: "blocked", kind: "auth", app: "claude" };
      adoptedTerminal.turn = 3;
      const authEvents = await watcher.reconcile();
      expect(authEvents.map((ev) => [ev.paneId, ev.statusKind])).toEqual([["t3", "auth"]]);

      // Child finishes after working past threshold while supervisor is live -> suppressed.
      nowMs += 120_000;
      adoptedTerminal.status = { state: "working", app: "claude" };
      childTerminal.status = { state: "done", app: "pi" };
      childTerminal.turn = 2;
      const childDoneEvents = await watcher.reconcile();
      expect(childDoneEvents.filter((ev) => ev.status === "done")).toHaveLength(0);

      // Supervisor itself finishes after working past threshold -> emitted.
      supTerminal.status = { state: "done", app: "pi" };
      supTerminal.turn = 2;
      const supDoneEvents = await watcher.reconcile();
      expect(supDoneEvents.map((ev) => [ev.paneId, ev.status])).toEqual([["t1", "done"]]);

      // Once supervisor disappears, adopted worker's permission block surfaces.
      terminals.splice(0, 1);
      adoptedTerminal.status = { state: "blocked", kind: "permission", app: "claude" };
      adoptedTerminal.turn = 4;
      const orphanedEvents = await watcher.reconcile();
      expect(orphanedEvents.map((ev) => [ev.paneId, ev.status])).toEqual([["t3", "blocked"]]);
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
      allowed_machines: ["work-phi"],
      machine_trust_profiles: { "work-phi": "restricted" as const },
    };
    const client = new HerdrClient(config, noopRunner, { socketPath: mock.socketPath });
    const watcher = new HerdrWatcher(db, client);
    const tools = createHerdrTools(client, watcher);
    const snapshotTool = tools.find((tool) => tool.name === "herdr_snapshot");

    try {
      // 0. herdr_snapshot exposes status_kind, status_ms, turn, and labels needed for herdr_unblock CAS.
      if (!snapshotTool) throw new Error("expected herdr_snapshot tool");
      const snapshotRaw = await snapshotTool.execute({} as never, {} as never, {} as never);
      const snapshotText = (snapshotRaw.content ?? [])
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("");
      const parsedSnapshot = JSON.parse(snapshotText) as {
        agents: Array<Record<string, unknown>>;
        panes: Array<Record<string, unknown>>;
      };
      const t5Agent = parsedSnapshot.agents.find((a) => a.pane_id === "t5");
      expect(t5Agent).toMatchObject({
        status: "blocked",
        status_kind: "permission",
        status_ms: 9000,
        turn: 3,
        labels: { bl: "BL-103" },
      });
      const t5Pane = parsedSnapshot.panes.find((p) => p.pane_id === "t5");
      expect(t5Pane).toMatchObject({
        status: "blocked",
        status_kind: "permission",
        status_ms: 9000,
        turn: 3,
      });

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
      ).rejects.toThrow(/Invalid|not found/i);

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

  it("confirms first-prompt delivery from herdr-core state, sends at most once, and keeps undelivered launches live and watched", async () => {
    const allowedDir = await mkdtemp(join(tmpdir(), "agent-hc-first-prompt-"));
    const terminals: MockCoreTerminal[] = [];
    // Per-scenario mock behavior: how the agent reacts to the launch, the send, and polling.
    let onWait: (term: MockCoreTerminal) => void = () => {};
    let onSend: (term: MockCoreTerminal) => unknown = (term) => ({
      turn: term.turn ?? 0,
      status: "idle",
      started: false,
    });
    let onGetAfterSend: (term: MockCoreTerminal, getsAfterSend: number) => void = () => {};
    let sendSeen = false;
    let getsAfterSend = 0;
    const newest = () => {
      const term = terminals.at(-1);
      if (!term) throw new Error("no terminal launched");
      return term;
    };
    const mock = await startMockHerdrCoreServer({
      terminals,
      onCall: (method) => {
        if (method === "terminal.wait") onWait(newest());
        if (method === "terminal.send") {
          sendSeen = true;
          return onSend(newest());
        }
        if (method === "terminal.get" && sendSeen) onGetAfterSend(newest(), ++getsAfterSend);
        return undefined;
      },
    });
    const db = new Database(":memory:");
    const noopRunner: CommandRunner = {
      exec: async () => ({ exitCode: 1, stdout: "", stderr: "unused", timedOut: false }),
    };
    const client = new HerdrClient(
      { ...baseHerdrConfig([allowedDir]), allowed_kinds: ["pi", "claude", "codex"] },
      noopRunner,
      { socketPath: mock.socketPath, promptConfirmTimeoutMs: 1_200 },
    );
    const watcher = new HerdrWatcher(db, client);
    const startTool = createHerdrTools(client, watcher).find((t) => t.name === "herdr_agent_start");
    if (!startTool) throw new Error("missing herdr_agent_start");
    const start = async (name: string, kind: "pi" | "claude" | "codex" = "pi") => {
      sendSeen = false;
      getsAfterSend = 0;
      const callsBefore = mock.calls.length;
      const res = await startTool.execute(
        {
          name,
          kind,
          cwd: allowedDir,
          workspace_label: "sp-test",
          tab_label: name,
          prompt: "run tests",
          use_primary_checkout: true,
        } as never,
        {} as never,
        {} as never,
      );
      const part = res.content?.[0];
      const result = JSON.parse(part?.type === "text" ? part.text : "{}") as {
        paneId: string;
        prompted: boolean;
        status?: string;
        blockedKind?: string;
        reason?: string;
      };
      const calls = mock.calls.slice(callsBefore).map((c) => c.method);
      return { result, calls, sends: calls.filter((m) => m === "terminal.send").length };
    };

    try {
      // Accepted: prompted only after a post-send read shows `working`, for every kind.
      onGetAfterSend = (term, n) => {
        if (n === 2) term.status = { state: "working", app: term.argv[0] };
      };
      for (const kind of ["pi", "claude", "codex"] as const) {
        const { result, calls, sends } = await start(`ok-${kind}`, kind);
        expect(result).toMatchObject({ prompted: true, status: "working" });
        expect(result.reason).toBeUndefined();
        expect(sends).toBe(1);
        const sendAt = calls.indexOf("terminal.send");
        const getsAfter = calls.slice(sendAt + 1).filter((m) => m === "terminal.get");
        expect(sendAt).toBeGreaterThan(calls.indexOf("terminal.run"));
        expect(getsAfter.length).toBeGreaterThanOrEqual(2);
      }

      // A finished turn also confirms delivery.
      onGetAfterSend = (term) => {
        term.turn = 1;
      };
      expect((await start("ok-turn")).result.prompted).toBe(true);

      // Never accepted within the bounded wait: prompted false, not thrown, terminal live and watched.
      onGetAfterSend = () => {};
      const timedOut = await start("slow-agent");
      expect(timedOut.result).toMatchObject({ prompted: false, status: "idle" });
      expect(timedOut.result.reason).toContain("not confirmed");
      expect(timedOut.result.reason).toContain(`herdr_read ${timedOut.result.paneId}`);
      expect(timedOut.sends).toBe(1);
      expect(timedOut.calls).not.toContain("terminal.kill");
      expect(terminals.find((t) => t.address === timedOut.result.paneId)?.state).toBe("live");
      expect(watcher.list("").map((w) => w.name)).toContain("slow-agent");

      // A failed send is reported once and never retried.
      onSend = () => {
        throw new Error("settle timeout");
      };
      const failed = await start("send-fails");
      expect(failed.result.prompted).toBe(false);
      expect(failed.result.reason).toContain("prompt send failed");
      expect(failed.sends).toBe(1);
      expect(watcher.list("").map((w) => w.name)).toContain("send-fails");

      // Blocked at start (for example a folder trust dialog): reported with its kind, no send.
      onWait = (term) => {
        term.status = { state: "blocked", kind: "permission", app: term.argv[0] };
      };
      const blocked = await start("trust-dialog", "claude");
      expect(blocked.result).toMatchObject({
        prompted: false,
        status: "blocked",
        blockedKind: "permission",
      });
      expect(blocked.result.reason).toContain("herdr_unblock");
      expect(blocked.sends).toBe(0);
    } finally {
      watcher.stop();
      db.close();
      await mock.close();
      await rm(allowedDir, { recursive: true, force: true });
    }
  });

  it("applies the fleet label contract on agent start, snapshot filters, and untrusted terminal labels", async () => {
    const allowedDir = await mkdtemp(join(tmpdir(), "agent-hc-labels-"));
    const agentTerminal = (
      address: string,
      name: string,
      labels: Record<string, string>,
    ): MockCoreTerminal => ({
      address,
      name,
      argv: ["pi"],
      cwd: allowedDir,
      state: "live",
      reported: true,
      status: { state: "working", app: "pi" },
      status_ms: 100,
      turn: 1,
      labels,
    });
    const localWorker = agentTerminal("t1", "local-worker", {
      role: "worker",
      bl: "BL-106",
      repo: "../etc passwd",
      run: "x".repeat(65),
    });
    const mock = await startMockHerdrCoreServer({
      terminals: [
        localWorker,
        agentTerminal("t2", "local-lead", { role: "supervisor", bl: "BL-106" }),
        agentTerminal("dev-box/t3", "remote-worker", { role: "worker" }),
        agentTerminal("dev-box/t4", "remote-review", { role: "reviewer" }),
      ],
    });
    const db = new Database(":memory:");
    const noopRunner: CommandRunner = {
      exec: async () => ({ exitCode: 1, stdout: "", stderr: "unused", timedOut: false }),
    };
    const client = new HerdrClient(baseHerdrConfig([allowedDir]), noopRunner, {
      socketPath: mock.socketPath,
    });
    const watcher = new HerdrWatcher(db, client, { autoWatchBlocked: true, autoWatchDwellMs: 0 });
    const tools = createHerdrTools(client, watcher);
    const runTool = async (name: string, args: Record<string, unknown>) => {
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw new Error(`missing ${name}`);
      const res = await tool.execute(args as never, {} as never, {} as never);
      const text = (res.content ?? [])
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("");
      return JSON.parse(text) as {
        agents: Array<{ pane_id: string; labels?: Record<string, string> }>;
        panes: Array<{ pane_id: string; labels?: Record<string, string> }>;
      };
    };

    try {
      // Snapshot filter returns only agents and panes containing every pair, locally and federated.
      const local = await runTool("herdr_snapshot", { labels: { role: "worker" } });
      expect(local.agents.map((a) => a.pane_id)).toEqual(["t1"]);
      expect(local.panes.map((p) => p.pane_id)).toEqual(["t1"]);
      const localPair = await runTool("herdr_snapshot", {
        labels: { role: "supervisor", bl: "BL-106" },
      });
      expect(localPair.agents.map((a) => a.pane_id)).toEqual(["t2"]);
      const remote = await runTool("herdr_snapshot", {
        machine: "dev-box",
        labels: { role: "worker" },
      });
      expect(remote.agents.map((a) => a.pane_id)).toEqual(["dev-box/t3"]);
      expect(remote.panes.map((p) => p.pane_id)).toEqual(["dev-box/t3"]);

      // Invalid contract values from a live terminal are omitted from snapshot output...
      expect(local.agents[0]?.labels).toEqual({ role: "worker", bl: "BL-106" });
      expect(local.panes[0]?.labels).toEqual({ role: "worker", bl: "BL-106" });

      // ...and from the mapped Herdr Inbox event.
      watcher.watch(["local-worker"], ["blocked"]);
      localWorker.status = { state: "blocked", kind: "permission", app: "pi" };
      localWorker.status_ms = 200;
      const alert = (await watcher.reconcile()).find((ev) => ev.paneId === "t1");
      if (!alert) throw new Error("expected blocked alert for t1");
      expect(alert.labels).toEqual({ role: "worker", bl: "BL-106" });
      const mapped = mapHerdrWatchAlertToInboxEvent(alert, 1_700_000_000_000);
      expect(mapped.input.herdr?.labels).toEqual({ role: "worker", bl: "BL-106" });

      // Non-contract keys, herdr.* keys, and invalid values are rejected before any terminal starts.
      for (const labels of [
        { owner: "me" },
        { "herdr.space": "main" },
        { bl: "BL 106; rm" },
        { role: "lead" },
      ]) {
        await expect(
          client.startAgent({
            name: "bad-labels",
            cwd: allowedDir,
            workspaceLabel: "fleet",
            tabLabel: "bad-labels",
            labels,
          }),
        ).rejects.toThrow(/Invalid Herdr label/);
      }
      // Missing or blank workspace/tab labels are rejected before terminal.run (no hidden panes).
      await expect(
        client.openLayout({ cwd: allowedDir, workspaceLabel: "", tabLabel: "t1" }),
      ).rejects.toThrow(/workspace_label \(herdr\.space\) is required/);
      await expect(
        client.openLayout({ cwd: allowedDir, workspaceLabel: "fleet", tabLabel: "  " }),
      ).rejects.toThrow(/tab_label \(herdr\.tab\) is required/);
      await expect(
        client.startAgent({ name: "hidden", cwd: allowedDir, workspaceLabel: "", tabLabel: "t1" }),
      ).rejects.toThrow(/workspace_label \(herdr\.space\) is required/);
      await expect(
        client.startAgent({
          name: "hidden",
          cwd: allowedDir,
          workspaceLabel: "fleet",
          tabLabel: "",
        }),
      ).rejects.toThrow(/tab_label \(herdr\.tab\) is required/);
      expect(mock.calls.filter((c) => c.method === "terminal.run")).toHaveLength(0);

      // openLayout sets herdr.space, herdr.tab, and keep: true so the pane is visible in herdr-app.
      const opened = await client.openLayout({
        cwd: allowedDir,
        workspaceLabel: "sp-open",
        tabLabel: "tb-open",
      });
      expect(opened).toMatchObject({ workspaceId: "sp-open", tabId: "tb-open" });
      const openRunCall = mock.calls.find((c) => c.method === "terminal.run");
      expect(openRunCall?.params.keep).toBe(true);
      expect(openRunCall?.params.labels).toEqual({
        "herdr.space": "sp-open",
        "herdr.tab": "tb-open",
      });

      // Valid contract labels are sent beside herdr.space and herdr.tab.
      const fleetLabels = {
        bl: "BL-106",
        repo: "agent",
        branch: "bl-106/labels",
        role: "worker",
        run: "run.42",
      };
      const startArgs = {
        name: "labelled",
        cwd: allowedDir,
        workspace_label: "fleet",
        tab_label: "bl-106",
        use_primary_checkout: true,
        watch: false,
        labels: fleetLabels,
      };
      await runTool("herdr_agent_start", startArgs);
      const runCall = mock.calls.filter((c) => c.method === "terminal.run").at(-1);
      expect(runCall?.params.keep).toBe(true);
      expect(runCall?.params.labels).toEqual({
        ...fleetLabels,
        "herdr.space": "fleet",
        "herdr.tab": "bl-106",
      });

      // Snapshot derives workspaces and tabs from herdr.space / herdr.tab / where labels
      // while omitting unlabeled headless terminals from workspaces.
      const snap = await client.snapshot();
      expect(snap.workspaces).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ workspace_id: "sp-open", tab_count: 1, pane_count: 1 }),
          expect.objectContaining({ workspace_id: "fleet", tab_count: 1, pane_count: 1 }),
        ]),
      );
      expect(snap.workspaces.every((w) => w.workspace_id.length > 0)).toBe(true);

      // Approval shows the placement and labels, and they bind into the approval hash.
      const approval = herdrExtension.formatApproval?.("herdr_agent_start", startArgs);
      expect(approval?.summary).toContain("in fleet/bl-106");
      expect(approval?.summary).toContain(
        "[bl=BL-106 repo=agent branch=bl-106/labels role=worker run=run.42]",
      );
      expect(approval?.previewArgs).toMatchObject({
        workspace_label: "fleet",
        tab_label: "bl-106",
        labels: fleetLabels,
      });
      const gate = new PolicyGate(
        db,
        { approve: ["herdr_agent_start"], deny: [] },
        { extensions: [herdrExtension] },
      );
      const otherArgs = { ...startArgs, labels: { ...fleetLabels, role: "reviewer" } };
      expect(gate.requestApproval("herdr_agent_start", startArgs, "").actionHash).not.toBe(
        gate.requestApproval("herdr_agent_start", otherArgs, "").actionHash,
      );
    } finally {
      watcher.stop();
      db.close();
      await mock.close();
      await rm(allowedDir, { recursive: true, force: true });
    }
  });
});
