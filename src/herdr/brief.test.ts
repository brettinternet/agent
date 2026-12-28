import { Database } from "bun:sqlite";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { AutopilotConfigSchema, FleetAttentionConfigSchema } from "../config.ts";
import { DeskPresenceTracker, SupervisionController } from "../inbox/presence.ts";
import { PolicyGate } from "../policy/gate.ts";
import { ClaudeApprovalBroker } from "./approval-broker.ts";
import { AutopilotApprovals } from "./approval-rules.ts";
import {
  FleetAttention,
  type FleetAttentionEntry,
  FleetAttentionMonitor,
  type FleetAttentionNotice,
} from "./attention.ts";
import { ReturnBrief, type ReturnBriefResult } from "./brief.ts";
import { createFleet, type FleetNode, type FleetStatus, type FleetTerminal } from "./fleet.ts";

const T0 = 1_700_000_000_000;
const MIN = 60_000;

function node(name: string, status: FleetNode["status"], seconds: number, labels = {}): FleetNode {
  return {
    id: `local/${name}`,
    name,
    kind: "pi",
    status,
    status_seconds: seconds,
    children: [],
    ...labels,
  };
}

function harness(fleet: FleetStatus) {
  const clock = { now: T0 };
  const now = () => clock.now;
  const db = new Database(":memory:");
  const brief = new ReturnBrief({ db, fleet: { query: async () => fleet }, now });
  const delivered: Array<Promise<ReturnBriefResult | null>> = [];
  const presence = new DeskPresenceTracker({ now, autoScheduleTimers: false });
  presence.report("desk", { state: "active", ttl_seconds: 3_600 });
  const supervision = new SupervisionController({
    db,
    presence,
    now,
    autoScheduleTimers: false,
    events: {
      emitDurable: ((event: { from: "desk"; to: "desk" }) => {
        delivered.push(brief.handleModeChange(event.from, event.to));
      }) as never,
    },
  });
  const autopilot = new AutopilotApprovals({
    db,
    config: AutopilotConfigSchema.parse({
      rules: [
        { id: "tests", effect: "allow", tool: "Bash", command_prefix: ["bun test"] },
        { id: "no-curl", effect: "deny", command_prefix: ["curl"] },
      ],
      roots: { "work-a": ["/Users/example/dev"] },
    }),
    supervision,
    now,
  });
  const broker = new ClaudeApprovalBroker({
    db,
    policy: new PolicyGate(db, { approve: [], deny: [] }, { ttlMs: 15 * MIN }),
    presence: supervision,
    now,
    autopilot,
  });
  const submit = (id: string, command: string, extra = {}) =>
    broker.submit("work-a", {
      request_id: id,
      tool_name: "Bash",
      tool_input: { command },
      cwd: "/Users/example/dev/watch",
      machine: "work-a",
      agent: "claude-1",
      ...extra,
    });
  /** Returns to the desk at `clock.now` and resolves every brief the mode changes produced. */
  const returnToDesk = async () => {
    presence.report("desk", { state: "active", ttl_seconds: 3_600 });
    supervision.clearOverride();
    return (await Promise.all(delivered)).filter((b): b is ReturnBriefResult => b !== null);
  };
  return { clock, db, brief, supervision, broker, submit, returnToDesk };
}

const FLEET: FleetStatus = {
  hosts: [
    {
      host: "local",
      agents: [
        node("sup", "done", 5 * 60, { run: "run-a", bl: "BL-1" }),
        node("idle-all-along", "working", 3 * 3_600, { run: "run-a", bl: "BL-1" }),
        node("worker", "blocked", 60, { run: "run-a", bl: "BL-2" }),
        node("solo", "error", 30, { bl: "BL-3" }),
      ],
    },
  ],
};

let fetchSpy: ReturnType<typeof spyOn> | null = null;
afterEach(() => {
  fetchSpy?.mockRestore();
  fetchSpy = null;
});

describe("ReturnBrief", () => {
  test("a return to desk after 20 minutes in autopilot delivers one brief with every section", async () => {
    const h = harness(FLEET);
    h.supervision.setOverride("autopilot", 60 * MIN);
    h.clock.now = T0 + MIN;
    await h.submit("a1", "bun test src/a");
    await h.submit("a2", "bun test src/b");
    await h.submit("d1", "curl https://example.com");
    const asked = await h.submit("r1", "git status");
    if (asked.status !== "pending") throw new Error("expected a relayed request");
    h.broker.handleApprovalResolved(asked.approvalId, "approved");
    h.clock.now = T0 + 2 * MIN;
    await h.submit("r2", "git log", { expires_in_seconds: 60 });

    h.clock.now = T0 + 20 * MIN;
    const briefs = await h.returnToDesk();

    expect(briefs).toHaveLength(1);
    expect(briefs[0]?.text).toBe(
      [
        "**Return brief** · last 20m · autopilot",
        "",
        "**Decided for you**",
        "- allow `rule:tests` ×2 · latest 19m ago · work-a/claude-1 · Bash: `bun test src/b`",
        "- deny `rule:no-curl` ×1 · latest 19m ago · work-a/claude-1 · Bash: `curl https://example.com`",
        "",
        "**Decided by you**",
        "- expired · work-a/claude-1 · `Bash`",
        "- approved · work-a/claude-1 · `Bash`",
        "",
        "**Agents**",
        "- `sup` · BL-1 · finished",
        "- `worker` · BL-2 · blocked",
        "- `solo` · BL-3 · error",
      ].join("\n"),
    );
    expect(briefs[0]?.summary).toBe("3 decided for you · 2 decided by you · 3 agents changed");
    // The brief is delivered once; `/brief` afterwards covers only the time since it.
    h.clock.now = T0 + 21 * MIN;
    expect((await h.brief.onDemand()).text).not.toContain("Decided for you");
  });

  test("sends nothing after less than brief_min_away_minutes away", async () => {
    const h = harness(FLEET);
    h.supervision.setOverride("autopilot", 60 * MIN);
    h.clock.now = T0 + MIN;
    await h.submit("a1", "bun test src/a");
    h.clock.now = T0 + 10 * MIN;
    expect(await h.returnToDesk()).toEqual([]);
  });

  test("sends nothing after a period with no decisions and no agent state change", async () => {
    const quiet: FleetStatus = {
      hosts: [{ host: "local", agents: [node("steady", "working", 3 * 3_600)] }],
    };
    const h = harness(quiet);
    h.supervision.setOverride("away", null);
    h.clock.now = T0 + 30 * MIN;
    expect(await h.returnToDesk()).toEqual([]);
  });

  test("composes without a model or network call and shows a secret only redacted", async () => {
    fetchSpy = spyOn(globalThis, "fetch");
    const h = harness({ hosts: [] });
    const secret = "abcdef1234567890secret";
    h.supervision.setOverride("autopilot", 60 * MIN);
    h.clock.now = T0 + MIN;
    const res = await h.submit("d1", `curl -H "Authorization: Bearer ${secret}" https://x.example`);
    expect(res.status).toBe("resolved");
    h.clock.now = T0 + 20 * MIN;
    const [brief] = await h.returnToDesk();
    expect(brief?.text).toContain("deny `rule:no-curl` ×1");
    expect(brief?.text).toContain("[REDACTED]");
    expect(brief?.text).not.toContain(secret);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("identifies unnamed agents by title and directory, nests changed children, and omits run/bl placeholders", async () => {
    const fleet: FleetStatus = {
      hosts: [
        {
          host: "work-a",
          agents: [
            {
              id: "work-a/t1gc",
              name: null,
              title: "Backlog supervisor",
              cwd: "/Users/example/dev/acme",
              kind: "pi",
              status: "done",
              status_seconds: 120,
              run: "01a2b4da",
              children: [
                {
                  id: "work-a/t1hk",
                  name: "acme-53",
                  title: "acme-53",
                  cwd: "/Users/example/dev/acme/.worktrees/acme-53",
                  kind: "pi",
                  status: "blocked",
                  status_seconds: 60,
                  run: "01a2b4da",
                  bl: "ACME-53",
                  children: [],
                },
              ],
            },
            {
              id: "work-a/t1gf",
              name: null,
              title: null,
              cwd: "/Users/example/dev/other",
              kind: "pi",
              status: "done",
              status_seconds: 90,
              children: [],
            },
            {
              id: "work-a/t9",
              name: null,
              title: "Bearer abcdef1234567890secret\nline2",
              cwd: null,
              kind: "pi",
              status: "error",
              status_seconds: 30,
              children: [],
            },
          ],
        },
        {
          host: "vault",
          restricted: true,
          agents: [
            {
              id: "vault/t1",
              name: null,
              kind: "pi",
              status: "done",
              status_seconds: 45,
              children: [],
            },
          ],
        },
      ],
    };
    const h = harness(fleet);
    const { text } = await h.brief.onDemand();
    expect(text).toContain(
      [
        "**Agents**",
        "- Backlog supervisor · `~/dev/acme` · work-a · finished",
        "  - acme-53 · `~/dev/acme/.worktrees/acme-53` · work-a · ACME-53 · blocked",
        "- `~/dev/other` · work-a · finished",
        "- [REDACTED] line2 · work-a · error",
        "- `vault/t1` · finished",
      ].join("\n"),
    );
    expect(text).not.toContain("no run");
    expect(text).not.toContain("no bl");
    expect(text).not.toContain("t1gc");
    expect(text).not.toContain("t1gf");
    expect(text).not.toContain("abcdef1234567890secret");
  });

  test("lists fleet attention under Needs you only when fleet_status returns it", async () => {
    const entry: FleetAttentionEntry = {
      id: "local/worker",
      host: "local",
      name: "worker",
      class: "auth",
      status: "blocked",
      age_seconds: 720,
      waiting_on: "auth",
      bl: "BL-2",
      branch: null,
    };
    const unnamed: FleetAttentionEntry = {
      id: "work-a/t1gc",
      host: "work-a",
      name: null,
      title: "Backlog supervisor",
      cwd: "/Users/example/dev/acme",
      class: "done",
      status: "done",
      age_seconds: 1800,
      waiting_on: null,
      bl: null,
      branch: null,
    };
    const withAttention = harness({ attention: [entry, unnamed], hosts: FLEET.hosts });
    const withAttentionText = (await withAttention.brief.onDemand()).text;
    expect(withAttentionText).toContain(
      [
        "**Needs you**",
        "- `worker` · local · auth 12m · BL-2 · waits on auth",
        "- Backlog supervisor · `~/dev/acme` · work-a · done 30m",
      ].join("\n"),
    );
    // Agents already surfaced under Needs you are not repeated under Agents.
    expect(withAttentionText).not.toContain("- `worker` · BL-2 · blocked");
    const without = harness(FLEET);
    expect((await without.brief.onDemand()).text).not.toContain("Needs you");
  });

  test("return brief omits agents already in Needs you, adds Focus-in-Herdr links, and defers duplicate desk notices for renudge_seconds", async () => {
    const clock = { now: T0 };
    const now = () => clock.now;
    const db = new Database(":memory:");
    const attentionConfig = FleetAttentionConfigSchema.parse({});
    const attention = new FleetAttention(db, attentionConfig, {
      doneMinWorkingSeconds: 300,
      now,
    });
    const agent: FleetTerminal = {
      address: "t1n5",
      name: null,
      title: "Refactor auth flow",
      cwd: "/Users/example/dev/acme",
      kind: "pi",
      status: "working",
      blockedKind: null,
      statusMs: T0,
      turn: 1,
      parent: null,
      focused: false,
      labels: {},
    };
    let terminals: FleetTerminal[] = [agent];
    const fleet = createFleet(
      [
        {
          host: "mac_host",
          machine: "work-a",
          restricted: false,
          snapshot: async () => ({ agents: terminals, live: ["t1n5"] }),
        },
      ],
      { now, attention },
    );
    if (!fleet) throw new Error("expected fleet");
    const brief = new ReturnBrief({
      db,
      fleet,
      herdrFocusBaseUrl: "https://herdr.example.com",
      now,
    });
    const delivered: Array<Promise<ReturnBriefResult | null>> = [];
    const presence = new DeskPresenceTracker({ now, autoScheduleTimers: false });
    presence.report("desk", { state: "active", ttl_seconds: 3_600 });
    const supervision = new SupervisionController({
      db,
      presence,
      now,
      autoScheduleTimers: false,
      events: {
        emitDurable: ((event: { from: "desk"; to: "desk" }) => {
          delivered.push(brief.handleModeChange(event.from, event.to));
        }) as never,
      },
    });
    const notices: FleetAttentionNotice[] = [];
    const monitor = new FleetAttentionMonitor({
      fleet,
      attention,
      mode: () => supervision.getStatus().mode,
      herdrFocusBaseUrl: "https://herdr.example.com",
      notify: (n) => {
        notices.push(n);
      },
      withdraw: () => {},
    });

    // Observe working episode, leave desk, and let the agent finish while away.
    await monitor.refresh();
    supervision.setOverride("away", null);
    clock.now = T0 + 10 * MIN;
    terminals = [{ ...agent, status: "done", statusMs: clock.now, turn: 8 }];
    await monitor.refresh();
    clock.now = T0 + 8 * 60 * MIN;
    await monitor.refresh();
    expect(notices).toHaveLength(0);

    // Return to desk: brief includes Needs you with Focus link and no duplicate Agents section.
    presence.report("desk", { state: "active", ttl_seconds: 3_600 });
    supervision.clearOverride();
    const briefs = (await Promise.all(delivered)).filter((b): b is ReturnBriefResult => b !== null);
    expect(briefs).toHaveLength(1);
    expect(briefs[0]?.text).not.toContain("**Agents**");
    expect(briefs[0]?.text).toContain(
      "- Refactor auth flow · `~/dev/acme` · mac_host · done 7h · [Focus in Herdr](https://herdr.example.com/focus/herdr?machine=work-a&terminal=t1n5)",
    );

    // Two minutes later on the next attention poll, no duplicate desk notice is sent.
    clock.now += 2 * MIN;
    await monitor.refresh();
    expect(notices).toHaveLength(0);

    // After renudge_seconds elapses while still at desk and unreviewed, a renudge fires.
    clock.now += attentionConfig.renudge_seconds * 1000;
    presence.report("desk", { state: "active", ttl_seconds: 3_600 });
    await monitor.refresh();
    expect(notices).toHaveLength(1);
    expect(notices[0]?.entry.id).toBe("mac_host/t1n5");
    db.close();
  });
});
