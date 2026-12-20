import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import type { WatchPullSourceConfig } from "./extension.ts";
import {
  buildLeaseRenewArgs,
  buildRemoteReadArgs,
  buildSshBaseArgs,
  DEFAULT_PQ_KEX_ALGORITHMS,
  runWatchPullCycle,
  type WatchPullCommandRunner,
  WatchPullScheduler,
} from "./pull.ts";
import { WatchStore } from "./store.ts";

const encoder = new TextEncoder();

function makeSource(overrides: Partial<WatchPullSourceConfig> = {}): WatchPullSourceConfig {
  return {
    host: "work-a",
    ssh: "work-a",
    path: "~/dev/watch",
    lease_ttl_seconds: 900,
    passthrough_priority: "emergency",
    ...overrides,
  };
}

function makeInboxJson(key: string, text = "hello"): string {
  const now = new Date().toISOString();
  return JSON.stringify({
    items: [
      {
        key,
        at: now,
        priority: "high",
        category: "ops",
        reason: "Action needed",
        notified: false,
        actions: [],
        signals: [
          {
            key: `sig-${key}`,
            kind: "slack",
            source: "ops",
            channel: "#ops",
            author: "alice",
            time: now,
            text,
          },
        ],
      },
    ],
  });
}

describe("Watch PQ SSH pull and periodic scheduler", () => {
  it("constructs hardened PQ SSH argv and rejects unsafe KexAlgorithms", () => {
    expect(buildSshBaseArgs()).toEqual([
      "ssh",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "ConnectTimeout=8",
      "-o",
      `KexAlgorithms=${DEFAULT_PQ_KEX_ALGORITHMS}`,
    ]);

    const customKex = "mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com";
    const readArgs = buildRemoteReadArgs("work-a", "~/dev/watch", "inbox", "standard", customKex);
    expect(readArgs.slice(0, 10)).toEqual([
      "ssh",
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=yes",
      "-o",
      "ConnectTimeout=8",
      "-o",
      `KexAlgorithms=${customKex}`,
      "--",
    ]);

    const leaseArgs = buildLeaseRenewArgs(makeSource({ kex_algorithms: customKex }));
    expect(leaseArgs?.slice(0, 10)).toEqual(readArgs.slice(0, 10));

    expect(() => buildSshBaseArgs("-oProxyCommand=evil")).toThrow();
    expect(() => buildSshBaseArgs("mlkem768x25519-sha256; id")).toThrow();
  });

  it("fails closed for restricted hosts missing relay-inbox.json without ingesting or renewing leases", async () => {
    const db = new Database(":memory:");
    try {
      const store = new WatchStore(db, {
        retentionDays: 14,
        restrictedRetentionDays: 2,
        restrictedHosts: ["work-phi"],
      });

      const observedArgvs: string[][] = [];
      const runner: WatchPullCommandRunner = async (argv) => {
        observedArgvs.push(argv);
        const host = argv[10];
        const cmd = argv[11] ?? "";
        if (host === "work-phi" && cmd.includes("relay-inbox.json")) {
          return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
        }
        if (host === "work-phi" && cmd.includes("relay-followups.json")) {
          return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
        }
        if (host === "work-a" && cmd.includes("relay-inbox.json")) {
          return { stdout: encoder.encode(makeInboxJson("std-1")), stderr: "", exitCode: 0 };
        }
        if (host === "work-a" && cmd.includes("relay-followups.json")) {
          return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
        }
        if (cmd.includes("src/lease.ts renew")) {
          return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
        }
        return { stdout: new Uint8Array(), stderr: "unexpected command", exitCode: 1 };
      };

      const errors: string[] = [];
      const result = await runWatchPullCycle({
        sources: [
          makeSource({ host: "work-phi", ssh: "work-phi", trust_profile: "restricted" }),
          makeSource({ host: "work-a", ssh: "work-a" }),
        ],
        resolveTrustProfile: (host) => (host === "work-phi" ? "restricted" : "standard"),
        deliverSnapshot: (snapshot) => {
          store.ingest(snapshot);
        },
        runner,
        onSourceError: (host, err) => errors.push(`${host}: ${err.message}`),
      });

      expect(result.succeeded).toBe(1);
      expect(result.failed).toBe(1);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain('restricted host "work-phi"');
      expect(errors[0]).toContain("fail-closed");

      // Restricted host was never ingested and its consumer lease was never renewed.
      expect(store.queryItems({ host: "work-phi", days: 14 })).toEqual([]);
      expect(
        observedArgvs.some(
          (argv) => argv[10] === "work-phi" && (argv[11] ?? "").includes("src/lease.ts renew"),
        ),
      ).toBe(false);

      // Standard host in the same cycle still succeeded and renewed its lease.
      expect(store.queryItems({ host: "work-a", days: 14 }).map((i) => i.key)).toEqual(["std-1"]);
      expect(
        observedArgvs.some(
          (argv) => argv[10] === "work-a" && (argv[11] ?? "").includes("src/lease.ts renew"),
        ),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("ingests scrubbed restricted-host snapshots, strips signal text, and renews lease", async () => {
    const db = new Database(":memory:");
    try {
      const store = new WatchStore(db, {
        retentionDays: 14,
        restrictedRetentionDays: 2,
        restrictedHosts: ["work-phi"],
      });

      const runner: WatchPullCommandRunner = async (argv) => {
        const cmd = argv[11] ?? "";
        if (cmd.includes("relay-inbox.json")) {
          return {
            stdout: encoder.encode(makeInboxJson("phi-1", "SHOULD BE STRIPPED")),
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
      };

      const result = await runWatchPullCycle({
        sources: [makeSource({ host: "work-phi", ssh: "work-phi", trust_profile: "restricted" })],
        resolveTrustProfile: () => "restricted",
        deliverSnapshot: (snapshot) => {
          store.ingest(snapshot);
        },
        runner,
      });

      expect(result.succeeded).toBe(1);
      expect(result.failed).toBe(0);
      expect(result.results[0]?.leaseRenewed).toBe(true);

      const stored = store.queryItems({ host: "work-phi", days: 14 });
      expect(stored.map((i) => i.key)).toEqual(["phi-1"]);
      expect(stored[0]?.signals[0]?.text).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("skips overlapping pulls in WatchPullScheduler and drains in-flight cycle on stop()", async () => {
    let activeCalls = 0;
    let maxConcurrentCalls = 0;
    let totalInboxCalls = 0;
    let releaseFirstPull: () => void = () => {};
    const firstPullGate = new Promise<void>((resolve) => {
      releaseFirstPull = resolve;
    });

    const runner: WatchPullCommandRunner = async (argv) => {
      const cmd = argv[11] ?? "";
      if (cmd.includes("relay-inbox.json")) {
        totalInboxCalls += 1;
        activeCalls += 1;
        maxConcurrentCalls = Math.max(maxConcurrentCalls, activeCalls);
        if (totalInboxCalls === 1) {
          await firstPullGate;
        }
        activeCalls -= 1;
        return { stdout: encoder.encode(makeInboxJson("item-1")), stderr: "", exitCode: 0 };
      }
      return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
    };

    const deliveredHosts: string[] = [];
    const scheduler = new WatchPullScheduler({
      sources: [makeSource({ lease_ttl_seconds: 0 })],
      intervalSeconds: 3600,
      runOnStart: false,
      resolveTrustProfile: () => "standard",
      deliverSnapshot: (snapshot) => {
        deliveredHosts.push(snapshot.host);
      },
      runner,
    });

    scheduler.start();
    const first = scheduler.triggerNow();
    expect(scheduler.isRunning).toBe(true);

    // Concurrent triggers while first cycle is in flight must be skipped.
    const overlap1 = await scheduler.triggerNow();
    const overlap2 = await scheduler.triggerNow();
    expect(overlap1).toBeNull();
    expect(overlap2).toBeNull();
    expect(scheduler.skippedOverlapCount).toBe(2);
    expect(maxConcurrentCalls).toBe(1);

    // stop() must wait for the in-flight pull to finish cleanly.
    let stopResolved = false;
    const stopping = scheduler.stop().then(() => {
      stopResolved = true;
    });
    await Promise.resolve();
    expect(stopResolved).toBe(false);

    releaseFirstPull();
    const firstResult = await first;
    await stopping;

    expect(stopResolved).toBe(true);
    expect(firstResult?.succeeded).toBe(1);
    expect(scheduler.completedCycleCount).toBe(1);
    expect(deliveredHosts).toEqual(["work-a"]);

    // Triggers after stop() are ignored.
    expect(await scheduler.triggerNow()).toBeNull();
    expect(totalInboxCalls).toBe(1);
  });

  it("does not start WatchPullScheduler when intervalSeconds is 0 or pull_sources is empty", async () => {
    let called = false;
    const runner: WatchPullCommandRunner = async () => {
      called = true;
      return { stdout: new Uint8Array(), stderr: "", exitCode: 0 };
    };

    const disabled = new WatchPullScheduler({
      sources: [makeSource()],
      intervalSeconds: 0,
      resolveTrustProfile: () => "standard",
      deliverSnapshot: () => {},
      runner,
    });
    disabled.start();
    await disabled.stop();
    expect(called).toBe(false);
  });

  it("exposes watch-pull subcommand in the unified agent CLI", () => {
    const agentBin = join(process.cwd(), "scripts", "agent");
    const helpRes = Bun.spawnSync([agentBin, "help"], { stdout: "pipe", stderr: "pipe" });
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout.toString()).toContain("watch-pull");

    const subHelpRes = Bun.spawnSync([agentBin, "watch-pull", "--help"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(subHelpRes.exitCode).toBe(0);
    expect(subHelpRes.stdout.toString()).toContain("Usage: agent watch-pull");
  });
});
