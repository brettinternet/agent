import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentConfigSchema, FleetAttentionConfigSchema } from "../config.ts";
import { DeskPresenceTracker } from "../inbox/presence.ts";
import { InboxRouter } from "../inbox/router.ts";
import { computeHerdrGroupKey, InboxStore } from "../inbox/store.ts";
import { extractToolResultText } from "../kernel/direct-tools.ts";
import type { CommandRunner } from "../macos/runner.ts";
import { McpServerConfigSchema } from "../mcp/config.ts";
import {
  FleetAttention,
  type FleetAttentionEntry,
  FleetAttentionMonitor,
  type FleetAttentionNotice,
} from "./attention.ts";
import { HerdrClient } from "./client.ts";
import { HerdrConfigSchema, herdrExtension } from "./extension.ts";
import {
  buildFleet,
  createFleet,
  type FleetNode,
  type FleetSource,
  type FleetTerminal,
  formatFleetTree,
  parseBridgedSnapshot,
  resolveFleetSources,
} from "./fleet.ts";
import { type MockCoreTerminal, startMockHerdrCoreServer } from "./test-mock.ts";
import { createHerdrTools } from "./tools.ts";
import type { HerdrWatcher } from "./watcher.ts";

const NOW = 1_700_000_100_000;

function term(address: string, extra: Partial<FleetTerminal> = {}): FleetTerminal {
  return {
    address,
    name: address,
    kind: "pi",
    status: "working",
    blockedKind: null,
    statusMs: NOW - 90_000,
    turn: 1,
    focused: false,
    parent: null,
    labels: {},
    ...extra,
  };
}

function source(host: string, restricted = false): FleetSource {
  return {
    host,
    machine: host,
    restricted,
    snapshot: async () => ({ agents: [], live: [] }),
  };
}

function flatten(nodes: readonly FleetNode[]): FleetNode[] {
  return nodes.flatMap((n) => [n, ...flatten(n.children)]);
}

function coreTerminal(
  address: string,
  name: string,
  extra: Partial<MockCoreTerminal> = {},
): MockCoreTerminal {
  return {
    address,
    name,
    argv: ["pi"],
    cwd: "/Users/example/dev/agent",
    state: "live",
    reported: true,
    status: { state: "working", app: "pi" },
    status_ms: NOW - 5_000,
    turn: 2,
    ...extra,
  };
}

function client(socketPath: string, machines: string[] = []) {
  const runner: CommandRunner = {
    exec: async () => ({ exitCode: 1, stdout: "", stderr: "unused", timedOut: false }),
  };
  return new HerdrClient(
    HerdrConfigSchema.parse({ enabled: true, allowed_machines: machines }),
    runner,
    { socketPath },
  );
}

/** A bridge that answers `herdr_snapshot` exactly as host-mcp-bridge would. */
function bridgeFor(remote: HerdrClient, host: string) {
  const snapshotTool = createHerdrTools(remote, {} as HerdrWatcher).find(
    (t) => t.name === "herdr_snapshot",
  );
  return {
    hasTool: (_server: string, tool: string) => tool === "herdr_snapshot",
    callTool: async () => {
      if (!snapshotTool) throw new Error("herdr_snapshot missing");
      const res = await snapshotTool.execute({} as never, undefined as never, undefined as never);
      return `[host=${host} server=${host}]\n${extractToolResultText(res)}`;
    },
  };
}

const bridgedServer = McpServerConfigSchema.parse({
  enabled: true,
  command: ["host-mcp-bridge"],
  allow_tools: ["herdr_snapshot"],
  auto_allow_tools: ["herdr_snapshot"],
});

describe("fleet_status tree", () => {
  it("nests a supervisor's workers and verifier with label roles and infers unlabelled supervisors", () => {
    const fleet = buildFleet(
      [
        {
          source: source("local"),
          snapshot: {
            agents: [
              term("t1", { name: "sup", labels: { role: "supervisor", run: "r1", bl: "BL-7" } }),
              term("t2", { name: "w1", parent: "t1", labels: { role: "worker", bl: "BL-8" } }),
              term("t3", { name: "w2", parent: "t1", labels: { role: "worker" } }),
              term("t4", { name: "ver", parent: "t1", labels: { role: "verifier" } }),
              term("t5", { name: "lead" }),
              term("t6", { name: "helper", parent: "t5" }),
            ],
            live: [],
          },
        },
      ],
      [],
      { nowMs: NOW },
    );
    const [sup, lead] = fleet.hosts[0]?.agents ?? [];
    expect(fleet.hosts[0]?.agents).toHaveLength(2);
    expect(sup).toMatchObject({ id: "local/t1", role: "supervisor", bl: "BL-7", run: "r1" });
    expect(sup?.status_seconds).toBe(90);
    expect(sup?.children.map((c) => [c.name, c.role])).toEqual([
      ["w1", "worker"],
      ["w2", "worker"],
      ["ver", "verifier"],
    ]);
    expect(lead).toMatchObject({ role: "supervisor" });
    expect(lead?.children[0]).toMatchObject({ name: "helper", role: "agent", orphaned: false });
  });

  it("reports waiting_on for broker questions, approvals, auth, and live supervisors; flags orphans", () => {
    const fleet = buildFleet(
      [
        {
          source: source("local"),
          snapshot: {
            agents: [
              term("t1", { name: "sup", status: "idle" }),
              term("t2", { name: "asker", status: "blocked", blockedKind: "question" }),
              term("t3", { name: "claude", status: "blocked", blockedKind: "permission" }),
              term("t4", { name: "gated" }),
              term("t5", { name: "login", status: "blocked", blockedKind: "auth" }),
              term("t6", { name: "child", status: "blocked", parent: "t1" }),
              term("t7", { name: "lost", status: "blocked", parent: "t99" }),
              term("t8", { name: "free" }),
            ],
            live: ["t1"],
          },
        },
      ],
      [
        {
          groupKey: computeHerdrGroupKey({ machine: "local", pane_id: "t2" }) ?? "",
          kind: "operator_question",
        },
        // Claude hook requests may report the agent name rather than the pane.
        { groupKey: "herdr:local:claude", kind: "operator_approval" },
        // PolicyGate approvals may carry the machine-prefixed alias.
        { groupKey: "herdr:local:local/t4", kind: "operator_approval" },
      ],
      { nowMs: NOW },
    );
    const byName = new Map(flatten(fleet.hosts[0]?.agents ?? []).map((n) => [n.name, n]));
    expect(byName.get("asker")?.waiting_on).toBe("operator_question");
    expect(byName.get("claude")?.waiting_on).toBe("operator_approval");
    expect(byName.get("gated")?.waiting_on).toBe("operator_approval");
    expect(byName.get("login")?.waiting_on).toBe("auth");
    expect(byName.get("child")?.waiting_on).toBe("supervisor");
    expect(byName.get("free")?.waiting_on).toBeNull();
    expect(byName.get("lost")).toMatchObject({ orphaned: true, waiting_on: null });
    expect(byName.get("child")?.orphaned).toBe(false);
  });

  it("marks an unreachable host without failing, hides restricted detail, and filters by run", async () => {
    const restrictedNode = {
      source: source("vault", true),
      snapshot: {
        agents: [
          term("vault/t1", {
            name: "secret",
            title: "Private task title",
            cwd: "/Users/example/private",
            labels: { bl: "BL-1", repo: "private", run: "r1" },
            parent: "vault/t9",
          }),
        ],
        live: [],
      },
    };
    const restricted = buildFleet([restrictedNode], [], { nowMs: NOW }).hosts[0];
    expect(restricted?.restricted).toBe(true);
    expect(restricted?.agents[0]).toEqual({
      id: "vault/t1",
      name: "secret",
      kind: "pi",
      status: "working",
      status_seconds: 90,
      children: [],
    });
    expect(JSON.stringify(restricted)).not.toMatch(/cwd|title|Private|labels|BL-1|private/);

    const down: FleetSource = {
      ...source("work-b"),
      snapshot: async () => {
        throw new Error("connection refused\nsocket");
      },
    };
    const up: FleetSource = {
      ...source("work-a"),
      snapshot: async () => ({
        agents: [term("t1", { labels: { run: "r1" } }), term("t2", { labels: { run: "r2" } })],
        live: [],
      }),
    };
    const fleet = createFleet([up, down], { now: () => NOW });
    const all = await fleet?.query();
    expect(all?.hosts.map((h) => [h.host, h.unreachable ?? false])).toEqual([
      ["work-a", false],
      ["work-b", true],
    ]);
    expect(all?.hosts[1]?.error).toBe("connection refused socket");
    expect(all?.hosts[0]?.agents).toHaveLength(2);
    const run = await fleet?.query({ run: "r2" });
    expect(run?.hosts[0]?.agents.map((a) => a.id)).toEqual(["work-a/t2"]);
    await expect(fleet?.query({ host: "nope" }) ?? Promise.resolve()).rejects.toThrow(
      /Unknown fleet host/,
    );
    expect(formatFleetTree(all ?? { hosts: [] })).toContain("**work-b** · unreachable");
  });

  it("registers fleet_status from a bridged host alone, and merges in-process and bridged hosts", async () => {
    const local = await startMockHerdrCoreServer({
      terminals: [
        coreTerminal("t1", "sup", {
          title: "Local supervisor",
          labels: { role: "supervisor", run: "r1" },
        }),
        coreTerminal("t2", "w1", { parent: "t1", labels: { role: "worker", bl: "BL-109" } }),
      ],
    });
    const remote = await startMockHerdrCoreServer({
      terminals: [
        coreTerminal("t1", "lead", { title: "Remote lead task" }),
        coreTerminal("t3", "helper", {
          parent: "t1",
          status: { state: "blocked", kind: "permission", app: "claude" },
          labels: { role: "nope", bl: "BL-2" },
        }),
      ],
    });
    try {
      const bridge = bridgeFor(client(remote.socketPath), "work-a");
      const bridgedOnly = createFleet(
        resolveFleetSources({
          herdr: null,
          servers: { work_a: bridgedServer },
          policyDeny: [],
          hostTrustProfiles: new Map(),
          mcpBridge: bridge,
        }),
        { now: () => NOW },
      );
      const extension = herdrExtension.extension({
        config: HerdrConfigSchema.parse({}),
        herdr: null,
        fleet: bridgedOnly,
      });
      const tools = extension.tools ?? [];
      expect(tools.map((t) => t.name)).toEqual(["fleet_status"]);
      const res = await tools[0]?.execute({}, undefined as never, undefined as never);
      const parsed = JSON.parse(extractToolResultText(res ?? {}));
      expect(parsed.hosts).toHaveLength(1);
      expect(parsed.hosts[0].host).toBe("work_a");
      const [lead] = parsed.hosts[0].agents;
      expect(lead).toMatchObject({
        id: "work_a/t1",
        title: "Remote lead task",
        role: "supervisor",
      });
      // Invalid contract role from the untrusted bridge is dropped, so role is inferred.
      expect(lead.children[0]).toMatchObject({
        name: "helper",
        role: "agent",
        bl: "BL-2",
        blocked_kind: "permission",
        waiting_on: "supervisor",
      });

      const merged = createFleet(
        resolveFleetSources({
          herdr: { client: client(local.socketPath), machines: [] },
          servers: { work_a: bridgedServer },
          policyDeny: [],
          hostTrustProfiles: new Map(),
          mcpBridge: bridge,
        }),
        { now: () => NOW },
      );
      const both = await merged?.query();
      expect(both?.hosts.map((h) => h.host)).toEqual(["local", "work_a"]);
      expect(both?.hosts[0]?.agents[0]).toMatchObject({
        id: "local/t1",
        title: "Local supervisor",
      });
      expect(both?.hosts[0]?.agents[0]?.children[0]).toMatchObject({
        id: "local/t2",
        role: "worker",
        bl: "BL-109",
        status_seconds: 5,
      });

      // Older bridged snapshots without agents[].title still recover the title from panes[].
      const legacy = parseBridgedSnapshot(
        JSON.stringify({
          agents: [{ pane_id: "t7", name: null, kind: "pi", status: "done" }],
          panes: [{ pane_id: "t7", title: "Legacy pane title" }],
        }),
      );
      expect(legacy.agents[0]?.title).toBe("Legacy pane title");
    } finally {
      await Promise.all([local.close(), remote.close()]);
    }
  });

  it("registers no fleet_status without any host", () => {
    expect(
      createFleet(
        resolveFleetSources({
          herdr: null,
          servers: { off: McpServerConfigSchema.parse({ ...bridgedServer, enabled: false }) },
          policyDeny: AgentConfigSchema.parse({}).policy.deny,
          hostTrustProfiles: new Map(),
          mcpBridge: { hasTool: () => true, callTool: async () => "{}" },
        }),
      ),
    ).toBeNull();
  });
});

const ATTENTION = FleetAttentionConfigSchema.parse({});

/** A one-host fleet over a mutable terminal list, with attention tracked in `db`. */
function attentionFleet(db: Database, clock: { now: number }, agents: () => FleetTerminal[]) {
  const attention = new FleetAttention(db, ATTENTION, {
    doneMinWorkingSeconds: 300,
    now: () => clock.now,
  });
  const fleet = createFleet(
    [{ ...source("local"), snapshot: async () => ({ agents: agents(), live: [] }) }],
    { now: () => clock.now, attention },
  );
  if (!fleet) throw new Error("fleet expected");
  return { fleet, attention };
}

function deskMonitor(
  fleet: NonNullable<ReturnType<typeof createFleet>>,
  attention: FleetAttention,
  mode: () => "desk" | "away" | "autopilot" = () => "desk",
) {
  const notices: FleetAttentionNotice[] = [];
  const withdrawn: string[] = [];
  const monitor = new FleetAttentionMonitor({
    fleet,
    attention,
    mode,
    herdrFocusBaseUrl: "https://herdr.example.com",
    notify: (notice) => {
      notices.push(notice);
    },
    withdraw: (tag) => {
      withdrawn.push(tag);
    },
  });
  return { monitor, notices, withdrawn };
}

describe("fleet attention queue", () => {
  it("ranks auth and error, orphaned, blocked by age, stalled, then done at their thresholds", async () => {
    const db = new Database(":memory:");
    const A = NOW;
    const B = A + 1_000;
    const C = B + 1_800_000;
    const clock = { now: A };
    const working = (address: string, turn: number) =>
      term(address, { status: "working", statusMs: A - 100_000, turn });
    const finished = (address: string, focused: boolean) =>
      clock.now === A
        ? term(address, { status: "working", statusMs: A - 400_000 })
        : term(address, { status: "done", statusMs: B, focused: clock.now === B && focused });
    const { fleet } = attentionFleet(db, clock, () => [
      working("stuck", 3),
      working("busy", clock.now === C ? 4 : 3),
      finished("fin", false),
      finished("seen", true),
      ...(clock.now === C
        ? [
            term("sup", { status: "idle", statusMs: A }),
            term("child", { status: "blocked", statusMs: C - 900_000, parent: "sup" }),
            term("blk", { status: "blocked", statusMs: C - 700_000 }),
            term("watched", { status: "blocked", statusMs: C - 900_000, focused: true }),
            term("fresh", { status: "blocked", statusMs: C - 100_000 }),
            term("login", { status: "blocked", blockedKind: "auth", statusMs: C - 650_000 }),
            term("crash", { status: "error", statusMs: C - 5_000 }),
            term("lost", { statusMs: C - 10_000, parent: "t99" }),
          ]
        : []),
    ]);

    await fleet.query();
    clock.now = B;
    await fleet.query();
    clock.now = C;
    const { attention } = await fleet.query();
    expect(attention?.map((e: FleetAttentionEntry) => [e.name, e.class])).toEqual([
      ["login", "auth"],
      ["crash", "error"],
      ["lost", "orphaned"],
      ["child", "blocked"],
      ["blk", "blocked"],
      ["stuck", "stalled"],
      ["fin", "done"],
    ]);
    expect(attention?.find((e) => e.name === "child")?.waiting_on).toBe("supervisor");
    expect(formatFleetTree({ attention, hosts: [] })).toMatch(
      /^\*\*Attention\*\*\n- `login` · local · auth 10m[\s\S]*\n\n\*\*Fleet\*\*/,
    );
    db.close();
  });

  it("at the desk parks blocked events, sends one notice after the threshold, and withdraws it on focus or resolution; away relays as before", async () => {
    const db = new Database(":memory:");
    const clock = { now: NOW };
    const presence = new DeskPresenceTracker({ now: () => clock.now, autoScheduleTimers: false });
    const store = new InboxStore(db, { now: () => clock.now });
    let modelCalls = 0;
    const emitted: string[] = [];
    const router = new InboxRouter({
      store,
      presence,
      now: () => clock.now,
      autoScheduleTimers: false,
      deskAttention: true,
      config: {
        sources: {},
        budget: {
          max_per_source_per_hour: 10,
          max_total_per_day: 50,
          fail_open_high_urgency: true,
        },
        digest: {
          enabled: false,
          schedule: "0 8,20 * * *",
          max_events_per_digest: 50,
          include_self_resolved: true,
        },
      },
      triageEvent: async () => {
        modelCalls += 1;
        return { ok: true, decision: { action: "ignore", reason: "test" } };
      },
      submitAndWait: async () => {
        modelCalls += 1;
        return { text: "NO_REPLY" };
      },
      emitToEventBus: (alert) => {
        emitted.push(alert.messageId);
      },
    });
    const agents = new Map<string, FleetTerminal>();
    const { fleet, attention } = attentionFleet(db, clock, () => [...agents.values()]);
    const { monitor, notices, withdrawn } = deskMonitor(fleet, attention, () =>
      presence.getState() === "active" ? "desk" : "away",
    );
    const herdrEvent = (kind: "blocked" | "completed", pane: string) =>
      store.record("herdr:local", {
        kind,
        urgency: kind === "blocked" ? "high" : "normal",
        summary: `Herdr agent "${pane}" is ${kind}`,
        herdr: { machine: "local", agent: pane, pane_id: pane },
      }).event;
    try {
      presence.report("mac", { state: "active", ttl_seconds: 86_400 });
      agents.set("t1", term("t1", { status: "blocked", statusMs: NOW }));
      expect(await router.handleEvent(herdrEvent("blocked", "t1"))).toMatchObject({
        action: "debounced",
      });
      expect(await router.handleEvent(herdrEvent("completed", "t5"))).toEqual({
        action: "suppressed",
        reason: "desk_attention",
      });
      await monitor.refresh();
      clock.now = NOW + 599_000;
      await monitor.refresh();
      expect(notices).toHaveLength(0);

      clock.now = NOW + 601_000;
      await monitor.refresh();
      await monitor.refresh();
      expect(notices).toHaveLength(1);
      expect(notices[0]?.text).toContain(
        "[Focus in Herdr](https://herdr.example.com/focus/herdr?terminal=t1)",
      );
      expect(modelCalls).toBe(0);
      expect(emitted).toHaveLength(0);

      agents.set("t1", term("t1", { status: "blocked", statusMs: NOW, focused: true }));
      await monitor.refresh();
      expect(withdrawn).toEqual([notices[0]?.tag]);
      // Leaving the pane still blocked does not re-nudge before renudge_seconds.
      agents.set("t1", term("t1", { status: "blocked", statusMs: NOW }));
      await monitor.refresh();
      expect(notices).toHaveLength(1);

      agents.set("t2", term("t2", { status: "blocked", statusMs: clock.now - 700_000 }));
      await monitor.refresh();
      expect(notices.map((n) => n.entry.id)).toEqual(["local/t1", "local/t2"]);
      agents.set("t2", term("t2", { status: "working", statusMs: clock.now }));
      await monitor.refresh();
      expect(withdrawn).toEqual([notices[0]?.tag, notices[1]?.tag]);

      presence.report("mac", { state: "away", ttl_seconds: 180 });
      expect((await router.handleEvent(herdrEvent("blocked", "t3"))).action).toBe("triaged");
      expect((await router.handleEvent(herdrEvent("completed", "t4"))).action).toBe("triaged");
      expect(modelCalls).toBe(2);
      agents.set("t3", term("t3", { status: "blocked", statusMs: clock.now - 700_000 }));
      await monitor.refresh();
      expect(notices).toHaveLength(2);
    } finally {
      presence.stop();
      await router.stop();
      db.close();
    }
  });

  it("re-notifies no sooner than renudge_seconds, at most three times, and not again after a restart", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fleet-attention-"));
    const path = join(dir, "app.sqlite");
    const clock = { now: NOW };
    const agents = () => [term("t1", { status: "blocked", statusMs: NOW - 700_000 })];
    try {
      let db = new Database(path);
      let fleet = attentionFleet(db, clock, agents);
      let desk = deskMonitor(fleet.fleet, fleet.attention);
      await desk.monitor.refresh();
      expect(desk.notices).toHaveLength(1);

      db.close();
      db = new Database(path);
      fleet = attentionFleet(db, clock, agents);
      desk = deskMonitor(fleet.fleet, fleet.attention);
      await desk.monitor.refresh();
      expect(desk.notices).toHaveLength(0);

      const renudgeMs = ATTENTION.renudge_seconds * 1000;
      clock.now = NOW + renudgeMs - 1_000;
      await desk.monitor.refresh();
      expect(desk.notices).toHaveLength(0);
      for (const step of [1_000, renudgeMs, renudgeMs, renudgeMs]) {
        clock.now += step;
        await desk.monitor.refresh();
      }
      expect(desk.notices).toHaveLength(2);
      db.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("flags a bridged agent working with no turn advance as stalled on a periodic refresh", async () => {
    const db = new Database(":memory:");
    const clock = { now: NOW };
    const payload = JSON.stringify({
      agents: [
        {
          pane_id: "t1",
          name: "remote",
          kind: "pi",
          status: "working",
          status_ms: NOW - 60_000,
          turn: 2,
        },
      ],
      panes: [],
    });
    const attention = new FleetAttention(db, ATTENTION, {
      doneMinWorkingSeconds: 300,
      now: () => clock.now,
    });
    const fleet = createFleet(
      resolveFleetSources({
        herdr: null,
        servers: { work_a: bridgedServer },
        policyDeny: [],
        hostTrustProfiles: new Map(),
        mcpBridge: { hasTool: () => true, callTool: async () => payload },
      }),
      { now: () => clock.now, attention },
    );
    if (!fleet) throw new Error("fleet expected");
    const { monitor, notices } = deskMonitor(fleet, attention);
    await monitor.refresh();
    expect(notices).toHaveLength(0);
    clock.now += ATTENTION.stalled_seconds * 1000;
    await monitor.refresh();
    expect(notices.map((n) => [n.entry.id, n.entry.class])).toEqual([["work_a/t1", "stalled"]]);
    db.close();
  });

  it("at the desk suppresses notices for children overseen by a live supervisor (parent or shared run), while surfacing auth and supervisor failure", async () => {
    const db = new Database(":memory:");
    const clock = { now: NOW };
    let agents: FleetTerminal[] = [
      term("t1", {
        name: "sup",
        status: "working",
        statusMs: NOW - 10_000,
        labels: { role: "supervisor", run: "run-1" },
      }),
      term("t2", {
        name: "child-blocked",
        status: "blocked",
        statusMs: NOW - 700_000,
        parent: "t1",
        labels: { role: "worker", run: "run-1" },
      }),
      term("t3", {
        name: "child-error",
        status: "error",
        statusMs: NOW - 10_000,
        parent: "t1",
      }),
      term("t4", {
        name: "adopted-worker",
        status: "blocked",
        statusMs: NOW - 700_000,
        parent: "t99",
        labels: { role: "worker", run: "run-1" },
      }),
      term("t5", {
        name: "child-auth",
        status: "blocked",
        blockedKind: "auth",
        statusMs: NOW - 700_000,
        parent: "t1",
        labels: { role: "worker", run: "run-1" },
      }),
    ];
    const { fleet, attention } = attentionFleet(db, clock, () => agents);
    const { monitor, notices, withdrawn } = deskMonitor(fleet, attention);

    await monitor.refresh();
    // Only interactive auth surfaces while supervisor t1 is live; parent-linked and run-adopted children stay silent.
    expect(notices.map((n) => [n.entry.name, n.entry.class])).toEqual([["child-auth", "auth"]]);

    // When supervisor t1 enters error, t1 and its children all surface.
    agents = agents.map((a) => (a.address === "t1" ? { ...a, status: "error" } : a));
    await monitor.refresh();
    expect(notices.map((n) => [n.entry.name, n.entry.class])).toEqual([
      ["child-auth", "auth"],
      ["sup", "error"],
      ["child-error", "error"],
      ["adopted-worker", "orphaned"],
      ["child-blocked", "blocked"],
    ]);

    // Once supervisor t1 recovers, previously sent child notices are withdrawn.
    agents = agents.map((a) => (a.address === "t1" ? { ...a, status: "working" } : a));
    await monitor.refresh();
    expect(withdrawn).toEqual([
      "fleet:attention:local/t3",
      "fleet:attention:local/t4",
      "fleet:attention:local/t2",
      "fleet:attention:local/t1",
    ]);
    db.close();
  });
});
