import { describe, expect, it } from "bun:test";
import { AgentConfigSchema } from "../config.ts";
import { computeHerdrGroupKey } from "../inbox/store.ts";
import { extractToolResultText } from "../kernel/direct-tools.ts";
import type { CommandRunner } from "../macos/runner.ts";
import { McpServerConfigSchema } from "../mcp/config.ts";
import { HerdrClient } from "./client.ts";
import { HerdrConfigSchema, herdrExtension } from "./extension.ts";
import {
  buildFleet,
  createFleet,
  type FleetNode,
  type FleetSource,
  type FleetTerminal,
  formatFleetTree,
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
    expect(JSON.stringify(restricted)).not.toMatch(/cwd|labels|BL-1|private/);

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
        coreTerminal("t1", "sup", { labels: { role: "supervisor", run: "r1" } }),
        coreTerminal("t2", "w1", { parent: "t1", labels: { role: "worker", bl: "BL-109" } }),
      ],
    });
    const remote = await startMockHerdrCoreServer({
      terminals: [
        coreTerminal("t1", "lead"),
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
      expect(lead).toMatchObject({ id: "work_a/t1", role: "supervisor" });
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
      expect(both?.hosts[0]?.agents[0]?.children[0]).toMatchObject({
        id: "local/t2",
        role: "worker",
        bl: "BL-109",
        status_seconds: 5,
      });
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
