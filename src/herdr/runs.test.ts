import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandRunner } from "../macos/runner.ts";
import { PolicyGate } from "../policy/gate.ts";
import { HerdrClient } from "./client.ts";
import { HerdrConfigSchema, herdrExtension } from "./extension.ts";
import { createFleet, type FleetSource, type FleetTerminal } from "./fleet.ts";
import { createRuns, formatRunLine, RunStore } from "./runs.ts";
import { startMockHerdrCoreServer } from "./test-mock.ts";
import { createHerdrTools } from "./tools.ts";
import { HerdrWatcher } from "./watcher.ts";

const LIMITS = { maxActions: 10, maxHours: 4 };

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

/** A fleet over mutable per-host agent lists; a host set to `null` is unreachable. */
function fakeFleet(hosts: Record<string, FleetTerminal[] | null>, restricted: string[] = []) {
  const sources: FleetSource[] = Object.keys(hosts).map((host) => ({
    host,
    machine: host,
    restricted: restricted.includes(host),
    async snapshot() {
      const agents = hosts[host];
      if (!agents) throw new Error("connection refused");
      return { agents, live: agents.map((a) => a.address) };
    },
  }));
  return createFleet(sources);
}

function runsOver(store: RunStore, fleet: ReturnType<typeof fakeFleet>) {
  return createRuns({
    store,
    fleet,
    templates: {},
    limits: LIMITS,
    startToolFor: () => null,
    propose: async () => "unused",
  });
}

describe("run records", () => {
  it("records an approved in-process herdr_agent_start with its keepalive budget, refuses budgets above the maximums before approval, and drops the budget on a restricted host", async () => {
    const allowedDir = await mkdtemp(join(tmpdir(), "agent-runs-"));
    const mock = await startMockHerdrCoreServer({ terminals: [] });
    const db = new Database(":memory:");
    const runner: CommandRunner = {
      exec: async () => ({ exitCode: 1, stdout: "", stderr: "unused", timedOut: false }),
    };
    const client = new HerdrClient(
      HerdrConfigSchema.parse({
        enabled: true,
        allowed_roots: [allowedDir],
        allowed_machines: ["dev-box"],
        machine_trust_profiles: { "dev-box": "restricted" },
      }),
      runner,
      { socketPath: mock.socketPath },
    );
    const watcher = new HerdrWatcher(db, client, {});
    const store = new RunStore(db, { now: () => 1_000 });
    const start = createHerdrTools(client, watcher, store).find(
      (t) => t.name === "herdr_agent_start",
    );
    if (!start) throw new Error("missing herdr_agent_start");
    const gate = new PolicyGate(
      db,
      { approve: ["herdr_agent_start"], deny: [] },
      { extensions: [herdrExtension], keepaliveLimits: LIMITS },
    );
    const args = {
      name: "implement-1",
      cwd: allowedDir,
      workspace_label: "sp-runs",
      tab_label: "implement-1",
      prompt: "Implement BL-42",
      use_primary_checkout: true,
      watch: false,
      labels: { role: "worker" as const, run: "run-a" },
      keepalive: { max_actions: 5, hours: 2 },
    };
    try {
      const decision = gate.evaluate("herdr_agent_start", args);
      expect(decision.tier).toBe("approve");
      expect(decision.tier === "approve" && decision.summary).toContain("keepalive 5 actions/2h");

      // Above supervision.keepalive maximums: refused, and no approval is requested.
      const tooBig = { ...args, keepalive: { max_actions: 11, hours: 2 } };
      expect(gate.evaluate("herdr_agent_start", tooBig).tier).toBe("deny");
      const blocked = await gate.checkToolCall({
        type: "toolCall",
        id: "c1",
        name: "herdr_agent_start",
        arguments: { ...args, keepalive: { max_actions: 5, hours: 5 } },
      });
      expect(blocked?.block).toContain("exceeds supervision.keepalive maximums");
      expect(gate.listPending()).toHaveLength(0);

      await start.execute(args as never, {} as never, {} as never);
      const run = store.get("run-a");
      expect(run).toMatchObject({
        host: "local",
        root: "t1",
        rootName: "implement-1",
        role: "worker",
        cwd: allowedDir,
        launchArgs: args,
        budget: { maxActions: 5, actionsUsed: 0, expiresAt: 1_000 + 2 * 3_600_000 },
      });

      await start.execute(
        { ...args, name: "remote-1", machine: "dev-box", labels: { run: "run-b" } } as never,
        {} as never,
        {} as never,
      );
      expect(store.get("run-b")).toMatchObject({ host: "dev-box", root: "t2", budget: null });
    } finally {
      watcher.stop();
      db.close();
      await mock.close();
      await rm(allowedDir, { recursive: true, force: true });
    }
  });

  it("assigns a run ID to an unlabelled herdr_agent_start before approval, so the approved start records a run and labels its terminal, in process and through a host bridge", async () => {
    const allowedDir = await mkdtemp(join(tmpdir(), "agent-runs-assign-"));
    const mock = await startMockHerdrCoreServer({ terminals: [] });
    const db = new Database(":memory:");
    const runner: CommandRunner = {
      exec: async () => ({ exitCode: 1, stdout: "", stderr: "unused", timedOut: false }),
    };
    const client = new HerdrClient(
      HerdrConfigSchema.parse({ enabled: true, allowed_roots: [allowedDir] }),
      runner,
      { socketPath: mock.socketPath },
    );
    const watcher = new HerdrWatcher(db, client, {});
    const store = new RunStore(db, { now: () => 1_000 });
    const start = createHerdrTools(client, watcher, store).find(
      (t) => t.name === "herdr_agent_start",
    );
    if (!start) throw new Error("missing herdr_agent_start");
    const gate = new PolicyGate(
      db,
      { approve: ["herdr_agent_start"], deny: [] },
      {
        extensions: [herdrExtension],
        keepaliveLimits: LIMITS,
        mcpServers: {
          far: {
            enabled: true,
            command: ["unused"],
            allow_tools: ["herdr_agent_start"],
            require_approval: ["herdr_agent_start"],
            timeout_ms: 5000,
          },
        },
      },
    );
    const args = {
      name: "impl-1",
      cwd: allowedDir,
      workspace_label: "sp-runs",
      tab_label: "impl-1",
      prompt: "Implement BL-42",
      use_primary_checkout: true,
      watch: false,
      labels: { bl: "BL-42" },
      keepalive: { max_actions: 2, hours: 1 },
    };
    const approvedArgs = async (name: string) => {
      const blocked = await gate.checkToolCall({
        type: "toolCall",
        id: name,
        name,
        arguments: args,
      });
      const pending = gate.listPending().find((p) => p.toolName === name);
      if (!pending) throw new Error(`no approval for ${name}`);
      const proposed = JSON.parse(pending.argsJson) as typeof args & {
        labels: { bl: string; run: string };
      };
      expect(proposed.labels).toEqual({
        bl: "BL-42",
        run: expect.stringMatching(/^run-[0-9a-f]{8}$/),
      });
      expect(pending.summary).toContain(proposed.labels.run);
      expect(blocked?.block).toContain(proposed.labels.run);
      return proposed;
    };
    try {
      const local = await approvedArgs("herdr_agent_start");
      await start.execute(local as never, {} as never, {} as never);
      expect(store.get(local.labels.run)).toMatchObject({
        host: "local",
        root: "t1",
        budget: { maxActions: 2 },
      });
      expect(mock.calls.find((c) => c.method === "terminal.run")?.params.labels).toMatchObject({
        run: local.labels.run,
      });

      const bridged = await approvedArgs("mcp_far_herdr_agent_start");
      expect(bridged.labels.run).not.toBe(local.labels.run);
      store.recordToolResult({
        serverName: "far",
        rawToolName: "herdr_agent_start",
        restricted: false,
        args: bridged,
        text: JSON.stringify({ name: "impl-1", paneId: "t5", prompted: true }),
      });
      expect(store.get(bridged.labels.run)).toMatchObject({ host: "far", root: "t5" });
    } finally {
      watcher.stop();
      db.close();
      await mock.close();
      await rm(allowedDir, { recursive: true, force: true });
    }
  });

  it("adopts only live agents, drops the budget on restricted hosts, closes gone and operator-closed runs, and keeps open runs across a reopen", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-runs-db-"));
    const path = join(dir, "app.sqlite");
    let db = new Database(path);
    const hosts: Record<string, FleetTerminal[] | null> = {
      local: [
        term("t1", {
          name: "sup",
          space: "agent",
          cwd: "/Users/example/dev/agent",
          labels: { role: "supervisor", run: "run-x", bl: "BL-1" },
        }),
        term("t2", { parent: "t1", status: "blocked", labels: { bl: "BL-2" } }),
        term("t3", { labels: { run: "run-x" }, status: "idle" }),
        term("t4", { name: "solo" }),
      ],
      dev: [term("t9", { space: "private", cwd: "/Users/example/private" })],
      far: null,
    };
    const fleet = fakeFleet(hosts, ["dev"]);
    try {
      let runs = runsOver(new RunStore(db), fleet);
      await expect(runs.adopt("local/t8", null)).rejects.toThrow("not a live agent");
      await expect(runs.adopt("far/t1", null)).rejects.toThrow("unreachable");

      const adopted = await runs.adopt("local/t1", 2 * 3_600_000);
      expect(adopted).toMatchObject({
        id: "run-x",
        root: "t1",
        space: "agent",
        cwd: "/Users/example/dev/agent",
        launchArgs: null,
      });
      expect(adopted.budget?.maxActions).toBe(LIMITS.maxActions);
      await expect(runs.adopt("local/sup", null)).rejects.toThrow("already run");
      const restricted = await runs.adopt("dev/t9", 3_600_000);
      expect(restricted.budget).toBeNull();
      expect(restricted.space).toBeNull();
      expect(restricted.cwd).toBeNull();
      const solo = await runs.adopt("local/solo", null);
      expect(solo.budget).toBeNull();

      const views = await runs.list();
      expect(views.find((v) => v.run.id === "run-x")).toMatchObject({
        rootState: "working",
        rootName: "sup",
        space: "agent",
        cwd: "/Users/example/dev/agent",
        descendants: { blocked: 1, idle: 1 },
        bl: ["BL-1", "BL-2"],
      });

      // Unreachable host preserves stored name, space, and shortened cwd in /runs output.
      const savedLocal = hosts.local;
      hosts.local = null;
      const unreachableViews = await runs.list();
      const unknownView = unreachableViews.find((v) => v.run.id === "run-x");
      expect(unknownView && formatRunLine(unknownView)).toContain(
        "`run-x` · `local/t1` (`sup`) supervisor unknown · space `agent` · `~/dev/agent`",
      );
      hosts.local = savedLocal;

      // Open runs survive reopening the store.
      db.close();
      db = new Database(path);
      runs = runsOver(new RunStore(db), fleet);
      expect(runs.store.listOpen().map((r) => r.id)).toEqual(
        expect.arrayContaining(["run-x", restricted.id, solo.id]),
      );

      // Root gone but a descendant is live: still open.
      hosts.local = hosts.local?.filter((t) => t.address !== "t1") ?? [];
      await runs.list();
      expect(runs.store.get("run-x")?.closedAt).toBeNull();
      // Root and every descendant gone: closed.
      hosts.local = hosts.local.filter((t) => t.address === "t4");
      await runs.list();
      expect(runs.store.get("run-x")?.closeReason).toBe("gone");
      // An unreachable host never closes its runs.
      hosts.dev = null;
      await runs.list();
      expect(runs.store.get(restricted.id)?.closedAt).toBeNull();

      expect(runs.close(solo.id).closeReason).toBe("operator");
      expect(() => runs.close(solo.id)).toThrow("already closed");
      expect(runs.store.listOpen().map((r) => r.id)).toEqual([restricted.id]);
    } finally {
      db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
