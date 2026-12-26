import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { FleetAttentionConfigSchema } from "../config.ts";
import type { SupervisionMode } from "../inbox/presence.ts";
import { InboxRouter } from "../inbox/router.ts";
import { InboxStore } from "../inbox/store.ts";
import { FleetAttention, FleetAttentionMonitor, type FleetAttentionNotice } from "./attention.ts";
import { ReturnBrief } from "./brief.ts";
import { createFleet, createFleetTool, type FleetSource, type FleetTerminal } from "./fleet.ts";
import {
  type RunInspector,
  type RunInspectTool,
  type RunReportDelivery,
  RunReporter,
} from "./run-report.ts";
import { RunStore } from "./runs.ts";

const T0 = 1_800_000_000_000;
const SETTLE_MS = 120_000;
const WT = "/Users/example/dev/acme/.worktrees/bl-1-feature";
const MINUTE = 60_000;
const ATTENTION = FleetAttentionConfigSchema.parse({});
const criteria = (checked: number) =>
  `Project: ~/dev/acme\nBL-1: Feature\nStatus: in-progress | Priority: high\n\n## criteria\n${[1, 2, 3].map((n) => `- [${n <= checked ? "x" : " "}] c${n}`).join("\n")}`;

function term(address: string, extra: Partial<FleetTerminal> = {}): FleetTerminal {
  return {
    address,
    name: address,
    kind: "pi",
    status: "working",
    blockedKind: null,
    statusMs: null,
    turn: 1,
    focused: false,
    parent: null,
    labels: {},
    ...extra,
  };
}

const HANDOFF: ReadonlySet<string> = new Set(["Diff", "Review", "Follow up"]);

function handoffLabels(delivery: RunReportDelivery | undefined): string[] {
  return (delivery?.card.blocks ?? [])
    .flatMap((b) => (b.type === "actions" ? b.items : []))
    .map((a) => a.label)
    .filter((label) => HANDOFF.has(label));
}

function setup(
  options: { restricted?: boolean; progressMinutes?: number; keepalive?: boolean } = {},
) {
  const clock = { now: T0 };
  const now = () => clock.now;
  const db = new Database(":memory:");
  const backlog = { checked: 2 };
  const store = new RunStore(db, { now });
  const agents: FleetTerminal[] = [
    term("t1", {
      name: "sup",
      status: "done",
      labels: { role: "supervisor", run: "run-a", bl: "BL-1" },
      cwd: WT,
    }),
    term("t2", { name: "worker", parent: "t1", status: "working", statusMs: T0, cwd: WT }),
  ];
  const host = { agents };
  const source: FleetSource = {
    host: "local",
    machine: "local",
    restricted: options.restricted ?? false,
    async snapshot() {
      return { agents: host.agents, live: host.agents.map((a) => a.address) };
    },
  };
  const attention = new FleetAttention(db, ATTENTION, { doneMinWorkingSeconds: 300, now });
  const fleet = createFleet([source], { now, attention });
  if (!fleet) throw new Error("no fleet");
  const calls: Array<{ tool: RunInspectTool; args: Record<string, unknown> }> = [];
  const inspector: RunInspector = {
    has: () => true,
    async call(_host, tool, args) {
      calls.push({ tool, args });
      return tool === "backlog_inspect"
        ? criteria(backlog.checked)
        : "## bl-1-feature...origin/bl-1-feature [ahead 2]\n M src/a.ts";
    },
  };
  const reporter = new RunReporter({
    store,
    fleet,
    inspector,
    settleSeconds: 120,
    progressMinutes: options.progressMinutes ?? 30,
    now,
  });
  store.recordStart({
    host: "local",
    restricted: options.restricted ?? false,
    args: {
      name: "sup",
      cwd: WT,
      labels: { role: "supervisor", run: "run-a", bl: "BL-1" },
      ...(options.keepalive ? { keepalive: { max_actions: 5, hours: 4 } } : {}),
    },
    result: { name: "sup", paneId: "t1", worktreePath: WT },
  });
  const delivered: RunReportDelivery[] = [];
  const observe = async (mode: SupervisionMode = "away") =>
    reporter.observe(await fleet.query(), { mode, deliver: (d) => void delivered.push(d) });
  const worker = (status: FleetTerminal["status"]) => {
    host.agents = host.agents.map((a) =>
      a.address === "t2" ? { ...a, status, statusMs: clock.now } : a,
    );
  };
  const notices: FleetAttentionNotice[] = [];
  const withdrawn: string[] = [];
  const monitor = (mode: SupervisionMode) =>
    new FleetAttentionMonitor({
      fleet,
      attention,
      mode: () => mode,
      herdrFocusBaseUrl: "https://herdr.example.com",
      stuckRun: (entry, status, m) => reporter.stuckRun(entry, status, m),
      notify: (notice) => void notices.push(notice),
      withdraw: (tag) => void withdrawn.push(tag),
    });
  return {
    clock,
    db,
    store,
    host,
    fleet,
    calls,
    backlog,
    reporter,
    delivered,
    observe,
    worker,
    notices,
    withdrawn,
    monitor,
  };
}

describe("run reports", () => {
  it("holds a run member's completion, then sends exactly one report per stop with item status, criteria, branch, and handoff actions and no model call", async () => {
    const { clock, db, store, calls, reporter, delivered, observe, worker } = setup();
    const inbox = new InboxStore(db);
    const triaged: string[] = [];
    const router = new InboxRouter({
      store: inbox,
      config: {
        sources: {},
        budget: {
          max_per_source_per_hour: 10,
          max_total_per_day: 50,
          fail_open_high_urgency: true,
        },
        digest: {
          enabled: false,
          schedule: "0 8 * * *",
          max_events_per_digest: 50,
          include_self_resolved: true,
        },
      },
      isRunCompletion: (event) => reporter.isRunCompletion(event),
      triageEvent: async (event) => {
        triaged.push(event.id);
        return { ok: true, decision: { action: "ignore", reason: "test" } };
      },
      submitAndWait: async () => {
        triaged.push("submit");
        return null;
      },
      autoScheduleTimers: false,
    });
    try {
      // The supervisor finished its turn while its worker still works: no completion card.
      const done = inbox.record("herdr:local", {
        kind: "completed",
        urgency: "normal",
        summary: 'Herdr agent "sup" is done',
        herdr: { machine: "local", agent: "sup", pane_id: "t1", labels: { run: "run-a" } },
      });
      expect(await router.handleEvent(done.event)).toEqual({
        action: "suppressed",
        reason: "run_member",
      });
      await observe();
      expect(delivered).toHaveLength(0);

      // The worker stops; nothing until the settle window passes.
      clock.now += 10_000;
      worker("done");
      await observe();
      clock.now += SETTLE_MS - 1_000;
      await observe();
      expect(delivered).toHaveLength(0);

      clock.now += 1_000;
      await observe();
      expect(delivered).toHaveLength(1);
      const [report] = delivered;
      expect(report?.urgency).toBe("normal");
      expect(report?.report).toMatchObject({
        id: "run-a",
        state: "stopped",
        items: [{ id: "BL-1", status: "in-progress", criteria_checked: 2, criteria_total: 3 }],
        checkouts: [{ cwd: WT, branch: "bl-1-feature", dirty: true }],
      });
      expect(report?.text).toContain("- BL-1 · in-progress · 2/3 criteria");
      expect(report?.text).toContain("- `bl-1-feature` · uncommitted changes");
      expect(report?.text).toContain(
        "`local/t1` (`sup`) supervisor done · `~/dev/acme/.worktrees/bl-1-feature` · 1 descendant (1 done)",
      );
      expect(handoffLabels(report)).toEqual(["Diff", "Review", "Follow up"]);
      expect(calls).toEqual([
        {
          tool: "backlog_inspect",
          args: { action: "show", repository: WT, id: "BL-1", section: "criteria" },
        },
        { tool: "git_inspect", args: { action: "status", repository: WT } },
      ]);

      // Later refreshes send nothing.
      clock.now += 600_000;
      await observe();
      expect(delivered).toHaveLength(1);

      // A member works and stops again: a second report.
      worker("working");
      await observe();
      worker("done");
      clock.now += SETTLE_MS;
      await observe();
      expect(delivered).toHaveLength(2);
      expect(triaged).toEqual([]);
      expect(store.get("run-a")?.closedAt).toBeNull();
    } finally {
      await router.stop();
      db.close();
    }
  });

  it("is normal urgency in away, low in desk, and not sent in desk while the root is focused", async () => {
    for (const [mode, focused, expected] of [
      ["away", false, "normal"],
      ["desk", false, "low"],
      ["desk", true, null],
    ] as const) {
      const { clock, db, host, delivered, observe, worker } = setup();
      host.agents = host.agents.map((a) => (a.address === "t1" ? { ...a, focused } : a));
      worker("done");
      await observe(mode);
      clock.now += SETTLE_MS;
      await observe(mode);
      expect(delivered.map((d) => d.urgency)).toEqual(expected ? [expected] : []);
      // A suppressed report stays covered once the operator looks away.
      clock.now += SETTLE_MS;
      await observe("away");
      expect(delivered).toHaveLength(expected ? 1 : 0);
      db.close();
    }
  });

  it("closes a run whose members all exited and sends its unreported report without handoff actions", async () => {
    const { clock, db, store, host, delivered, observe } = setup();
    await observe();
    clock.now += SETTLE_MS;
    host.agents = [];
    await observe();
    expect(store.get("run-a")?.closeReason).toBe("gone");
    expect(delivered).toHaveLength(1);
    expect(delivered[0]?.report.state).toBe("ended");
    expect(handoffLabels(delivered[0])).toEqual([]);
    await observe();
    expect(delivered).toHaveLength(1);
    db.close();
  });

  it("reports a run on a restricted host with only fleet_status fields, no inspection, and no handoff actions", async () => {
    const { clock, db, calls, delivered, observe, worker } = setup({ restricted: true });
    worker("done");
    await observe();
    clock.now += SETTLE_MS;
    await observe();
    expect(delivered).toHaveLength(1);
    const [report] = delivered;
    expect(report?.report).toMatchObject({ restricted: true, items: [], checkouts: [] });
    expect(report?.text).not.toContain("BL-1");
    expect(report?.text).not.toContain(WT);
    expect(JSON.stringify(report?.card)).not.toContain("BL-1");
    expect(handoffLabels(report)).toEqual([]);
    expect(calls).toEqual([]);
    db.close();
  });

  it("returns the same facts on demand and from fleet_status", async () => {
    const { db, fleet, reporter } = setup();
    const report = await reporter.report("run-a");
    expect(report).toMatchObject({ state: "running", items: [{ id: "BL-1", criteria_total: 3 }] });
    const tool = createFleetTool(fleet, (status) => reporter.reports(status));
    const result = await tool.execute({}, {} as never, {} as never);
    const [first] = result.content ?? [];
    const text = first?.type === "text" ? first.text : "";
    const { runs } = JSON.parse(text) as { runs: unknown[] };
    expect(runs).toEqual([{ ...report }]);
    await expect(reporter.report("run-zz")).rejects.toThrow("Unknown run");
    db.close();
  });
});

describe("run progress and stuck members while away", () => {
  it("sends a low-urgency, self-replacing update for a working run only after its facts change and progress_minutes pass", async () => {
    const { clock, db, calls, backlog, delivered, observe } = setup();
    await observe();
    clock.now += 29 * MINUTE;
    await observe();
    expect(delivered).toHaveLength(0);

    clock.now += MINUTE;
    await observe();
    expect(delivered).toHaveLength(1);
    const [first] = delivered;
    expect(first).toMatchObject({ kind: "progress", urgency: "low", tag: "fleet:run:run-a" });
    expect(first?.report).toMatchObject({
      state: "running",
      elapsed_seconds: 30 * 60,
      items: [{ id: "BL-1", status: "in-progress", criteria_checked: 2, criteria_total: 3 }],
      checkouts: [],
    });
    expect(first?.text).toContain(
      "`local/t1` (`sup`) supervisor done · `~/dev/acme/.worktrees/bl-1-feature` · 1 descendant (1 working)",
    );
    expect(first?.text).toContain("- BL-1 · in-progress · 2/3 criteria");
    expect(calls.map((c) => c.tool)).toEqual(["backlog_inspect"]);

    // Changed facts wait for progress_minutes since the last update.
    backlog.checked = 3;
    clock.now += 29 * MINUTE;
    await observe();
    expect(delivered).toHaveLength(1);
    clock.now += MINUTE;
    await observe();
    expect(delivered).toHaveLength(2);
    expect(delivered[1]?.tag).toBe("fleet:run:run-a");
    expect(delivered[1]?.text).toContain("- BL-1 · in-progress · 3/3 criteria");

    // Unchanged facts send nothing, however long the run works.
    clock.now += 90 * MINUTE;
    await observe();
    expect(delivered).toHaveLength(2);
    db.close();
  });

  it("sends no progress update in desk, with progress_minutes 0, or for a restricted host", async () => {
    for (const [options, mode] of [
      [{}, "desk"],
      [{ progressMinutes: 0 }, "away"],
      [{ progressMinutes: 0 }, "autopilot"],
      [{ restricted: true }, "away"],
    ] as const) {
      const { clock, db, delivered, observe } = setup(options);
      for (const step of [0, 30, 30, 30]) {
        clock.now += step * MINUTE;
        await observe(mode);
      }
      expect(delivered).toEqual([]);
      db.close();
    }
  });

  it("in away notices a stalled, orphaned, or supervisor-blocked run member once and withdraws it on resolution, but not an agent outside any run", async () => {
    const stalledMs = ATTENTION.stalled_seconds * 1000;
    const blockedMs = ATTENTION.blocked_stale_seconds * 1000;
    for (const stuck of ["stalled", "orphaned", "blocked"] as const) {
      const { clock, db, host, notices, withdrawn, monitor } = setup();
      const away = monitor("away");
      host.agents = [
        ...host.agents.map((a) =>
          a.address === "t2" && stuck === "blocked"
            ? { ...a, status: "blocked" as const, statusMs: T0 }
            : a,
        ),
        // Working with no turn advance, but not a member of any run.
        term("t5", { name: "solo", statusMs: T0 }),
        ...(stuck === "orphaned"
          ? [term("t3", { name: "lost", parent: "t99", labels: { run: "run-a" }, statusMs: T0 })]
          : []),
      ];
      await away.refresh();
      clock.now += stuck === "blocked" ? blockedMs : stuck === "stalled" ? stalledMs : 0;
      await away.refresh();
      await away.refresh();
      const member = stuck === "orphaned" ? "local/t3" : "local/t2";
      expect(notices.map((n) => [n.entry.id, n.entry.class, n.urgency, n.run])).toEqual([
        [member, stuck, "normal", "run-a"],
      ]);
      expect(notices[0]?.text).toContain("Run `run-a`");
      expect(notices[0]?.text).toContain("[Focus in Herdr](https://herdr.example.com/focus/");
      if (stuck === "blocked") expect(notices[0]?.entry.waiting_on).toBe("supervisor");

      // Resolution withdraws the notice.
      host.agents =
        stuck === "orphaned"
          ? host.agents.filter((a) => a.address !== "t3")
          : host.agents.map((a) =>
              a.address === "t2" ? { ...a, status: "working", statusMs: clock.now, turn: 2 } : a,
            );
      await away.refresh();
      expect(withdrawn).toEqual([notices[0]?.tag]);
      expect(notices).toHaveLength(1);
      db.close();
    }
  });

  it("in autopilot leaves a stalled member to keepalive while its run has an active budget", async () => {
    for (const keepalive of [true, false]) {
      const { clock, db, notices, monitor } = setup({ keepalive });
      const autopilot = monitor("autopilot");
      await autopilot.refresh();
      clock.now += ATTENTION.stalled_seconds * 1000;
      await autopilot.refresh();
      expect(notices.map((n) => n.entry.class)).toEqual(keepalive ? [] : ["stalled"]);
      db.close();
    }
  });

  it("sends no stuck notice for a run on a restricted host", async () => {
    const { clock, db, notices, monitor } = setup({ restricted: true });
    const away = monitor("away");
    await away.refresh();
    clock.now += ATTENTION.stalled_seconds * 1000;
    await away.refresh();
    expect(notices).toEqual([]);
    db.close();
  });

  it("lists runs that started, stopped, or closed in the brief period with item status and criteria now", async () => {
    const { clock, db, store, fleet, reporter, observe, worker } = setup();
    const brief = new ReturnBrief({ db, fleet, runs: reporter, now: () => clock.now });
    clock.now += 60 * MINUTE;
    const since = clock.now;
    store.adopt({
      id: "run-b",
      host: "local",
      root: "t9",
      rootName: null,
      kind: "pi",
      role: null,
      budget: null,
    });
    store.close("run-b", "operator");
    worker("done");
    await observe();
    clock.now += SETTLE_MS;
    await observe();

    const { text, eventful, summary } = await brief.compose(since, clock.now + 1);
    expect(eventful).toBe(true);
    expect(summary).toContain("2 runs changed");
    expect(text).toContain(
      "**Runs**\n- `run-a` · `local/t1` (`sup`) · `~/dev/acme/.worktrees/bl-1-feature` · stopped · now stopped · BL-1 in-progress 2/3 criteria\n- `run-b` · `local/t9` · started, closed · now ended",
    );
    // A period in which no run changed lists none.
    const later = await brief.compose(clock.now + 2, clock.now + 3);
    expect(later.text).not.toContain("**Runs**");
    db.close();
  });
});
