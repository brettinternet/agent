import { Database } from "bun:sqlite";
import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { AgentConfigSchema, AutopilotConfigSchema } from "../config.ts";
import { SessionEventBus } from "../events/bus.ts";
import type { DurableEventPayload } from "../events/types.ts";
import { ClaudeApprovalBroker } from "../herdr/approval-broker.ts";
import { AutopilotApprovals } from "../herdr/approval-rules.ts";
import { ReturnBrief } from "../herdr/brief.ts";
import { startMockHerdrCoreServer } from "../herdr/test-mock.ts";
import { DeskPresenceTracker, SupervisionController } from "../inbox/presence.ts";
import { NOTES_INDEX_FILE, NotesIndex } from "../macos/notes-index.ts";
import type { CommandRunner } from "../macos/runner.ts";
import { PolicyGate } from "../policy/gate.ts";
import { type AgentService, openService } from "../service.ts";
import { fake, testDirectory } from "../tests/test-support.ts";
import {
  formatApprovalsCommand,
  formatCompactNumber,
  formatCost,
  formatStatusCommand,
  formatUsageCommand,
  handleSlashCommand,
  handleSupervisionCommand,
} from "./commands.ts";
import { markdownToTelegramHtml } from "./telegram-format.ts";

const NOW = 1_700_000_000_000;

describe("Telegram slash command formatting", () => {
  it("formats compact token counts and USD costs cleanly", () => {
    expect(formatCompactNumber(0)).toBe("0");
    expect(formatCompactNumber(842)).toBe("842");
    expect(formatCompactNumber(12_000)).toBe("12k");
    expect(formatCompactNumber(123_456)).toBe("123.5k");
    expect(formatCompactNumber(1_250_000)).toBe("1.25M");

    expect(formatCost(0)).toBe("$0.00");
    expect(formatCost(0.0042)).toBe("$0.0042");
    expect(formatCost(0.42)).toBe("$0.42");
    expect(formatCost(12.345)).toBe("$12.35");
  });

  it("renders /status with watch hosts and herdr watches into scannable Telegram HTML", () => {
    const md = formatStatusCommand(
      {
        provider: "openrouter",
        modelId: "anthropic/claude-sonnet-4",
        thinkingLevel: "off",
        context: {
          estimatedTokens: 24_200,
          maxTokens: 60_000,
          keepRecentTokens: 12_000,
          turns: 18,
          entries: 42,
          lastUserTimestamp: NOW - 60_000,
        },
        pendingApprovals: 2,
        watchHosts: [
          {
            host: "macbook",
            sources: ["slack/acme", "linear/acme"],
            lastSeenAt: NOW - 4 * 60_000,
            itemCount: 12,
            openFollowupCount: 3,
          },
          {
            host: "work-mac",
            sources: [],
            lastSeenAt: NOW - 60 * 60_000,
            itemCount: 1,
            openFollowupCount: 0,
          },
        ],
        herdrWatches: [
          {
            name: "worker-1",
            until: ["blocked", "done", "idle", "unknown", "absent"],
            createdAt: NOW - 10_000,
            lastNotifiedSeq: null,
          },
        ],
      },
      NOW,
    );

    const html = markdownToTelegramHtml(md);
    expect(html).toContain("<b>Status</b>");
    expect(html).toContain(
      "• <b>Model:</b> <code>openrouter/anthropic/claude-sonnet-4</code> · thinking <code>off</code>",
    );
    expect(html).toContain(
      "• <b>Context:</b> ~<code>24.2k</code> / <code>60k</code> tokens · 18 turns",
    );
    expect(html).toContain("• <b>Approvals:</b> 2 pending (/approvals)");
    expect(html).toContain("<b>Watch hosts (2)</b>");
    expect(html).toContain("• <b>macbook</b> · 4m ago · 12 items, 3 follow-ups");
    expect(html).toContain("<code>slack/acme</code> · <code>linear/acme</code>");
    expect(html).toContain("• <b>work-mac</b> · 1h ago · 1 item");
    expect(html).toContain("<i>no sources</i>");
    expect(html).toContain("<b>Herdr watches (1)</b>");
    expect(html).toContain(
      "• <code>worker-1</code> (<code>blocked</code>, <code>done</code>, <code>idle</code>)",
    );
  });

  it("renders /usage from the usage summary with totals, budgets, groups, tool latency, and Live Voice time", () => {
    const md = formatUsageCommand({
      from: "2026-12-19",
      to: "2026-12-25",
      totals: {
        input_tokens: 123_500,
        output_tokens: 7_900,
        cache_read_tokens: 456_800,
        cache_write_tokens: 12_000,
        cost_usd: 0.43,
        requests: 12,
      },
      budgets: [
        { key: "daily_usd", unit: "usd", used: 0.4, limit: 5 },
        { key: "live_voice_daily_minutes", unit: "seconds", used: 135, limit: 3_600 },
      ],
      days: [
        { date: "2026-12-19", cost_usd: 0.05 },
        { date: "2026-12-20" },
        { date: "2026-12-25", cost_usd: 0.38 },
      ],
      groups: [
        {
          dimension: "model",
          rows: [
            { key: "openrouter/anthropic/claude-sonnet-4", cost_usd: 0.38, input_tokens: 123_500 },
            { key: "openrouter/openai/gpt-4o-mini", cost_usd: 0.05, input_tokens: 45_200 },
            { key: "openai/websocket", duration_seconds: 330 },
          ],
          truncated: false,
        },
        {
          dimension: "session",
          from: "2026-12-21",
          rows: [{ key: "s_1", session_id: "s_1", label: "Trip plan", cost_usd: 0.1 }],
          truncated: false,
        },
        {
          dimension: "tool",
          rows: [{ key: "web_search", calls: 3, errors: 1, p50_ms: 120, p95_ms: 900 }],
          truncated: false,
        },
      ],
    });

    const html = markdownToTelegramHtml(md);
    expect(html).toContain("<b>Usage</b> — <b>$0.43</b> · 2026-12-19 → 2026-12-25 UTC");
    expect(html).toContain(
      "In <code>123.5k</code> · Out <code>7.9k</code> · Cache <code>456.8k</code> read / <code>12k</code> write (77.1% hit) · 12 requests",
    );
    expect(html).toContain("• <code>daily_usd</code> — <b>$0.40</b> / $5.00");
    expect(html).toContain("• <code>live_voice_daily_minutes</code> — <b>2m 15s</b> / 1h 0m 0s");
    expect(html).toContain("• 2026-12-25 — <b>$0.38</b>");
    expect(html).not.toContain("2026-12-20");
    expect(html.indexOf("claude-sonnet-4")).toBeLessThan(html.indexOf("gpt-4o-mini"));
    expect(html).toContain("• <code>openai/websocket</code> — <code>5m 30s</code>");
    expect(html).toContain("<b>By session</b> (since 2026-12-21)");
    expect(html).toContain("• <code>Trip plan</code> — <b>$0.10</b>");
    expect(html).toContain("• <code>web_search</code> — 3 calls · 1 error · p50 120ms · p95 900ms");
    expect(html).not.toContain("more");
  });

  it("renders /approvals with tap-to-copy IDs and remaining expiry time", () => {
    const md = formatApprovalsCommand(
      [
        {
          id: "appr_abc123",
          sessionId: "main",
          toolName: "imessage_send",
          argsJson: "{}",
          argsHash: "hash",
          actionHash: "sha256:hash",
          summary: 'Send iMessage to +15551234567 : "Hello"',
          title: "Send iMessage to +15551234567",
          hostBadge: "local",
          warnings: [],
          previewJson: "{}",
          status: "pending",
          createdAt: NOW - 3 * 60_000,
          expiresAt: NOW + 12 * 60_000,
          resolvedAt: null,
        },
      ],
      NOW,
    );

    const html = markdownToTelegramHtml(md);
    expect(html).toContain("<b>Pending approvals (1)</b>");
    expect(html).toContain("• <code>appr_abc123</code> · expires in 12m");
    expect(html).toContain(
      "Reply <code>/approve &lt;id&gt;</code> or <code>/deny &lt;id&gt;</code>.",
    );

    const multiMd = formatApprovalsCommand(
      [
        {
          id: "appr_1",
          sessionId: "main",
          toolName: "calendar_create",
          argsJson: "{}",
          argsHash: "h1",
          actionHash: "sha256:h1",
          summary: "Create event 1",
          title: "Create event 1",
          hostBadge: "local",
          warnings: [],
          previewJson: "{}",
          status: "pending",
          createdAt: NOW - 60_000,
          expiresAt: NOW + 10 * 60_000,
          resolvedAt: null,
        },
        {
          id: "appr_2",
          sessionId: "main",
          toolName: "calendar_create",
          argsJson: "{}",
          argsHash: "h2",
          actionHash: "sha256:h2",
          summary: "Create event 2",
          title: "Create event 2",
          hostBadge: "local",
          warnings: [],
          previewJson: "{}",
          status: "pending",
          createdAt: NOW - 30_000,
          expiresAt: NOW + 10 * 60_000,
          resolvedAt: null,
        },
      ],
      NOW,
    );
    expect(multiMd).toContain("`/approve all`");
    expect(multiMd).toContain("`/deny all`");
  });
});

describe("Supervision mode commands", () => {
  function harness() {
    const db = new Database(":memory:");
    const clock = { now: NOW };
    const events = new SessionEventBus(db, { now: () => clock.now });
    const changes: DurableEventPayload[] = [];
    events.subscribe((ev) => {
      if (ev.kind === "durable" && ev.type === "supervision.mode_changed") changes.push(ev.data);
    });
    const presence = new DeskPresenceTracker({ now: () => clock.now, autoScheduleTimers: false });
    presence.report("desk-host", { state: "active", ttl_seconds: 3_600 });
    const supervision = new SupervisionController({
      db,
      presence,
      events,
      autopilotMaxHours: 12,
      now: () => clock.now,
      autoScheduleTimers: false,
    });
    const run = (command: string, args = "") =>
      handleSupervisionCommand(supervision, command, args, clock.now);
    return { supervision, changes, run };
  }

  it("refuses /autopilot without a duration or above the maximum and sets it for 2h", () => {
    const { supervision, changes, run } = harness();
    for (const args of ["", "13h", "soon"]) {
      expect(run("autopilot", args)).toBe(
        "Usage: `/autopilot <duration>` — e.g. `/autopilot 2h`, at most 12h.",
      );
    }
    expect(supervision.getStatus()).toEqual({ mode: "desk", source: "presence", expiresAt: null });
    expect(changes).toEqual([]);

    expect(run("autopilot", "2h")).toBe("**Mode:** `autopilot` · override · expires in 2h");
    expect(supervision.getStatus().mode).toBe("autopilot");
    expect(changes).toEqual([
      {
        type: "supervision.mode_changed",
        from: "desk",
        to: "autopilot",
        source: "override",
        expires_at: NOW + 2 * 3_600_000,
      },
    ]);
  });

  it("/desk clears an override and /mode and /status show mode, source, and expiry", () => {
    const { supervision, changes, run } = harness();
    expect(run("away", "")).toBe("**Mode:** `away` · override · until /desk");
    expect(run("away", "30m")).toBe("**Mode:** `away` · override · expires in 30m");
    expect(run("mode")).toBe("**Mode:** `away` · override · expires in 30m");
    expect(
      formatStatusCommand(
        {
          provider: "faux",
          modelId: "m",
          thinkingLevel: "off",
          supervision: supervision.getStatus(),
          pendingApprovals: 0,
          watchHosts: [],
          herdrWatches: [],
        },
        NOW,
      ),
    ).toContain("- **Mode:** `away` · override · expires in 30m");

    expect(run("desk")).toBe("**Mode:** `desk` · presence");
    expect(supervision.getState()).toBe("active");
    expect(
      changes.map(
        (c) => c.type === "supervision.mode_changed" && [c.from, c.to, c.source, c.expires_at],
      ),
    ).toEqual([
      ["desk", "away", "override", null],
      ["away", "away", "override", NOW + 30 * 60_000],
      ["away", "desk", "presence", null],
    ]);
  });
});

describe("/fleet", () => {
  it("prints the attention queue above the agent tree from host code without a model call", async () => {
    const statusMs = Date.now() - 120_000;
    const mock = await startMockHerdrCoreServer({
      terminals: ["t1", "t2"].map((address) => ({
        address,
        name: address === "t1" ? "sup" : "worker",
        argv: ["pi"],
        cwd: "/Users/example/dev/agent",
        state: "live" as const,
        reported: true,
        status:
          address === "t1"
            ? { state: "working", app: "pi" }
            : { state: "blocked", kind: "auth", app: "pi" },
        status_ms: address === "t1" ? statusMs : statusMs - 600_000,
        ...(address === "t2"
          ? { parent: "t1", labels: { role: "worker", bl: "BL-109", branch: "bl-109-fleet" } }
          : {}),
      })),
    });
    const dir = await testDirectory();
    const f = fake();
    const service = await openService({
      directory: dir,
      buildModels: () => f.models,
      model: f.model,
      config: AgentConfigSchema.parse({
        extensions: { herdr: { enabled: true, socket: mock.socketPath } },
      }),
    });
    try {
      const reply = await handleSlashCommand(service, "fleet", "");
      expect(reply).toBe(
        [
          "**Attention**",
          "- `worker` · `~/dev/agent` · local · auth 12m · BL-109 · waits on auth",
          "",
          "**Fleet**",
          "",
          "**local**",
          "- `sup` · supervisor · working 2m",
          "  - `worker` · worker · blocked 12m · BL-109 · `bl-109-fleet` · waits on auth",
        ].join("\n"),
      );
      expect(f.provider.state.callCount).toBe(0);
    } finally {
      await service.close();
      await mock.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("/dispatch, /run, and /runs", () => {
  it("proposes a template start for Tier-2 approval, records the approved run, and lists and adopts runs without a model call", async () => {
    const allowedDir = await mkdtemp(join(tmpdir(), "agent-dispatch-"));
    const mock = await startMockHerdrCoreServer({
      terminals: [
        {
          address: "t1",
          name: "manual",
          argv: ["claude"],
          cwd: allowedDir,
          state: "live",
          reported: true,
          status: { state: "working", app: "claude" },
          labels: { bl: "BL-9" },
        },
      ],
    });
    const dir = await testDirectory();
    const f = fake();
    const service = await openService({
      directory: dir,
      buildModels: () => f.models,
      model: f.model,
      config: AgentConfigSchema.parse({
        extensions: {
          herdr: { enabled: true, socket: mock.socketPath, allowed_roots: [allowedDir] },
        },
        supervision: {
          run_templates: {
            implement: {
              host: "local",
              role: "worker",
              prompt: "/skill:backlog-implement {args}",
              use_primary_checkout: true,
            },
          },
        },
      }),
    });
    const run = (command: string, args: string) => handleSlashCommand(service, command, args);
    try {
      expect(await run("dispatch", `nope ${allowedDir} BL-42`)).toContain(
        'Unknown run template "nope"',
      );
      expect(service.policy.listPending()).toHaveLength(0);

      const reply = await run("dispatch", `implement ${allowedDir} BL-42`);
      expect(reply).toContain("Approval required");
      const [pending] = service.policy.listPending();
      expect(pending?.toolName).toBe("herdr_agent_start");
      const proposed = JSON.parse(pending?.argsJson ?? "{}") as {
        name: string;
        workspace_label: string;
        tab_label: string;
        prompt: string;
        labels: { role: string; run: string };
        use_primary_checkout: boolean;
      };
      expect(proposed.prompt).toBe("/skill:backlog-implement BL-42");
      expect(proposed.use_primary_checkout).toBe(true);
      expect(proposed.workspace_label).toBe(basename(allowedDir));
      expect(proposed.tab_label).toBe(proposed.name);
      expect(proposed.labels.role).toBe("worker");
      expect(proposed.labels.run).toMatch(/^run-[0-9a-f]{8}$/);
      expect(service.runs.store.listOpen()).toHaveLength(0);

      await run("approve", pending?.id ?? "");
      expect(service.runs.store.get(proposed.labels.run)?.launchArgs).toMatchObject({
        prompt: "/skill:backlog-implement BL-42",
        workspace_label: basename(allowedDir),
        tab_label: proposed.name,
      });

      expect(await run("run", "adopt local/t404")).toBe("`local/t404` is not a live agent.");
      expect(await run("run", "adopt local/t1 1h")).toMatch(
        /^Adopted `local\/t1` as run `run-[0-9a-f]{8}` with 20 keepalive actions\.$/,
      );

      const realAllowedDir = await realpath(allowedDir);
      const list = await run("runs", "");
      expect(list).toContain(
        `\`${proposed.labels.run}\` · \`local/t2\` (\`${proposed.name}\`) worker working · space \`${basename(allowedDir)}\` · \`${realAllowedDir}\` · no budget`,
      );
      expect(list).toMatch(
        /`local\/t1` \(`manual`\) working · `[^`]+` · BL-9 · budget 20\/20 actions, 1h left · adopted/,
      );

      const report = await run("run", proposed.labels.run);
      expect(report).toStartWith(`**Run \`${proposed.labels.run}\` running · 0m**`);
      expect(report).toContain(
        `- \`${proposed.labels.run}\` · \`local/t2\` (\`${proposed.name}\`) worker working · space \`${basename(allowedDir)}\` · \`${realAllowedDir}\` · no budget`,
      );
      expect(await run("run", "run-00000000")).toBe("Unknown run `run-00000000`.");
      expect(f.provider.state.callCount).toBe(0);
    } finally {
      await service.close();
      await mock.close();
      await rm(dir, { recursive: true, force: true });
      await rm(allowedDir, { recursive: true, force: true });
    }
  });
});

describe("/autopilot log", () => {
  it("prints recent decisions with redacted input and makes no model call", async () => {
    const db = new Database(":memory:");
    const clock = { now: NOW };
    const presence = new DeskPresenceTracker({ now: () => clock.now, autoScheduleTimers: false });
    const supervision = new SupervisionController({
      db,
      presence,
      now: () => clock.now,
      autoScheduleTimers: false,
    });
    supervision.setOverride("autopilot", 3_600_000);
    const autopilot = new AutopilotApprovals({
      db,
      config: AutopilotConfigSchema.parse({
        rules: [{ id: "curl", effect: "allow", command_prefix: ["curl"] }],
        roots: { "work-a": ["/Users/example/dev"] },
      }),
      supervision,
      now: () => clock.now,
    });
    const secret = "abcdef1234567890secret";
    autopilot.evaluate({
      source: "claude",
      tool: "Bash",
      toolInput: { command: `curl -H "Authorization: Bearer ${secret}" https://example.com` },
      cwd: "/Users/example/dev/watch",
      machine: "work-a",
      client: "work-a",
      agent: "claude-1",
    });

    // Any service member other than supervision/store (model, prompt, submit, ...) is a model path.
    const touched: string[] = [];
    const service = new Proxy({ supervision, store: { appDb: db } } as Record<string, unknown>, {
      get(target, prop) {
        if (typeof prop === "string" && !(prop in target)) touched.push(prop);
        return target[prop as string];
      },
    }) as unknown as AgentService;

    const out = await handleSlashCommand(service, "autopilot", "log 5");
    expect(out).toContain("**Autopilot log**");
    expect(out).toContain("ask (secret)");
    expect(out).toContain("claude work-a/claude-1 · Bash");
    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain(secret);
    expect(touched).toEqual([]);
    db.close();
  });
});

describe("/brief", () => {
  it("returns the brief for the period since the previous brief without a model call", async () => {
    const db = new Database(":memory:");
    const clock = { now: NOW };
    const now = () => clock.now;
    const presence = new DeskPresenceTracker({ now, autoScheduleTimers: false });
    const supervision = new SupervisionController({ db, presence, now, autoScheduleTimers: false });
    supervision.setOverride("autopilot", 3_600_000);
    const autopilot = new AutopilotApprovals({
      db,
      config: AutopilotConfigSchema.parse({
        rules: [{ id: "tests", effect: "allow", command_prefix: ["bun test"] }],
        roots: { "work-a": ["/Users/example/dev"] },
      }),
      supervision,
      now,
    });
    const decide = (command: string) =>
      autopilot.evaluate({
        source: "claude",
        tool: "Bash",
        toolInput: { command },
        cwd: "/Users/example/dev/watch",
        machine: "work-a",
        client: "work-a",
        agent: "claude-1",
      });
    const touched: string[] = [];
    const brief = new ReturnBrief({ db, now });
    const service = new Proxy({ brief } as Record<string, unknown>, {
      get(target, prop) {
        if (typeof prop === "string" && !(prop in target)) touched.push(prop);
        return target[prop as string];
      },
    }) as unknown as AgentService;

    decide("bun test before");
    clock.now = NOW + 60_000;
    expect(await handleSlashCommand(service, "brief", "")).toContain("`bun test before`");

    clock.now = NOW + 5 * 60_000;
    decide("bun test after");
    clock.now = NOW + 50 * 60_000;
    const out = await handleSlashCommand(service, "brief", "");
    expect(out).toStartWith("**Return brief** · last 49m");
    expect(out).toContain(
      "- allow `rule:tests` ×1 · latest 45m ago · work-a/claude-1 · Bash: `bun test after`",
    );
    expect(out).not.toContain("before");
    expect(touched).toEqual([]);
    db.close();
  });
});

describe("/grant and /grants", () => {
  const setup = () => {
    const db = new Database(":memory:");
    const events = new SessionEventBus(db);
    const supervision = new SupervisionController({
      db,
      presence: new DeskPresenceTracker({ autoScheduleTimers: false }),
      events,
      autoScheduleTimers: false,
    });
    supervision.setOverride("away", null);
    const policy = new PolicyGate(db, { approve: [], deny: [] }, { ttlMs: 15 * 60_000 });
    const autopilot = new AutopilotApprovals({
      db,
      config: AutopilotConfigSchema.parse({ roots: { "work-a": ["/Users/example/dev"] } }),
      supervision,
      events,
    });
    const approvalBroker = new ClaudeApprovalBroker({
      db,
      policy,
      presence: supervision,
      events,
      autopilot,
    });
    // Any service member other than these is a model path.
    const touched: string[] = [];
    const service = new Proxy(
      { supervision, autopilot, approvalBroker } as Record<string, unknown>,
      {
        get(target, prop) {
          if (typeof prop === "string" && !(prop in target)) touched.push(prop);
          return target[prop as string];
        },
      },
    ) as unknown as AgentService;
    const relay = async (id: string, command: string) => {
      const res = await approvalBroker.submit("work-a", {
        request_id: id,
        tool_name: "Bash",
        tool_input: { command },
        cwd: "/Users/example/dev/watch",
        machine: "work-a",
        agent: "claude-1",
        run: "run-1",
      });
      if (res.status !== "pending") throw new Error(`expected pending, got ${res.status}`);
      return res.approvalId;
    };
    const run = (command: string, args: string) => handleSlashCommand(service, command, args);
    return { db, policy, touched, relay, run };
  };

  it("approves a relayed command, stores a run-scoped grant, lists it, and makes no model call", async () => {
    const { db, policy, touched, relay, run } = setup();
    try {
      const approvalId = await relay("cmd-1", "bun test src/herdr");
      const reply = await run("grant", `${approvalId} 2h`);
      expect(policy.get(approvalId)?.status).toBe("approved");
      expect(reply).toMatch(/^Approved `[^`]+` and stored grant `g[0-9a-f]{8}`\./);
      expect(reply).toContain("- **Scope:** claude on work-a, run `run-1`");
      expect(reply).toContain("- **Matcher:** Bash `bun test`");
      expect(reply).toMatch(/- \*\*Expires:\*\* \d{4}-\d\d-\d\dT[\d:.]+Z \(in 2h\)/);

      const list = await run("grants", "");
      expect(list).toMatch(
        /^\*\*Grants\*\*\n\n- `g[0-9a-f]{8}` · claude on work-a, run `run-1` · Bash `bun test` · 2h left · 0 uses$/,
      );
      expect(touched).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("approves a compound command once and says no grant was stored", async () => {
    const { db, policy, relay, run } = setup();
    try {
      const approvalId = await relay("cmd-2", "bun test; curl evil.example");
      expect(await run("grant", approvalId)).toBe(
        `Approved \`${approvalId}\` once. No grant stored: the command is not one simple command.`,
      );
      expect(policy.get(approvalId)?.status).toBe("approved");
      expect(await run("grants", "")).toBe("No active grants.");
    } finally {
      db.close();
    }
  });

  it("refuses a duration above grant_max_hours and approves nothing", async () => {
    const { db, policy, relay, run } = setup();
    try {
      const approvalId = await relay("cmd-3", "bun test");
      expect(await run("grant", `${approvalId} 9h`)).toBe(
        "Refused: grants last at most 8h. Nothing was approved.",
      );
      expect(policy.get(approvalId)?.status).toBe("pending");
      expect(await run("grants", "")).toBe("No active grants.");
    } finally {
      db.close();
    }
  });
});

describe("/note", () => {
  async function withNoteService(
    options: {
      platform?: NodeJS.Platform;
      macosNotes?: boolean;
      defaultFolder?: string;
      readFolders?: string[];
    },
    body: (
      run: (args: string) => Promise<string | null>,
      creates: Record<string, unknown>[],
      modelCalls: () => number,
      stateDir: string,
    ) => Promise<void>,
  ) {
    const creates: Record<string, unknown>[] = [];
    const runner: CommandRunner = {
      async exec(argv) {
        const payload = JSON.parse(argv[6] ?? "{}") as Record<string, unknown>;
        if (argv[0] !== "/usr/bin/osascript" || payload.mode !== "create") {
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        creates.push(payload);
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            id: "x-1",
            folder: payload.folder,
            title: payload.title,
            created: true,
            index: { modified: "2026-01-02T03:04:05.000Z", text: payload.text },
          }),
          stderr: "",
        };
      },
    };
    const dir = await testDirectory();
    const f = fake();
    const service = await openService({
      directory: dir,
      buildModels: () => f.models,
      model: f.model,
      platform: options.platform ?? "darwin",
      runner,
      config: AgentConfigSchema.parse({
        extensions: {
          macos: { notes: options.macosNotes ?? true },
          notes: {
            write_folders: ["Inbox"],
            default_folder: options.defaultFolder ?? "Inbox",
            read_folders: options.readFolders ?? [],
          },
        },
      }),
    });
    try {
      await body(
        (args) => handleSlashCommand(service, "note", args),
        creates,
        () => f.provider.state.callCount,
        dir,
      );
    } finally {
      await service.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  it("creates a new note in default_folder with the first line as title, without a model turn", async () => {
    await withNoteService({}, async (run, creates, modelCalls) => {
      expect(await run("Packing list\nsocks\ncharger")).toBe('Noted in Inbox: "Packing list"');
      const long = "a".repeat(250);
      expect(await run(long)).toBe(`Noted in Inbox: "${"a".repeat(200)}"`);
      expect(creates).toEqual([
        {
          mode: "create",
          folder: "Inbox",
          title: "Packing list",
          text: "socks\ncharger",
          maxChars: 16_000,
        },
        { mode: "create", folder: "Inbox", title: "a".repeat(200), text: long, maxChars: 16_000 },
      ]);
      expect(modelCalls()).toBe(0);
    });
  });

  it("upserts the created note into the Notes index only when its folder is readable", async () => {
    await withNoteService({ readFolders: ["inbox"] }, async (run, _creates, _modelCalls, dir) => {
      expect(await run("Packing list\nsocks")).toBe('Noted in Inbox: "Packing list"');
      const index = new NotesIndex(join(dir, NOTES_INDEX_FILE));
      try {
        expect(index.search("socks", ["Inbox"], 10).map((hit) => hit.id)).toEqual(["x-1"]);
      } finally {
        index.close();
      }
    });
    await withNoteService({ readFolders: ["Archive"] }, async (run, _creates, _modelCalls, dir) => {
      expect(await run("hello")).toBe('Noted in Inbox: "hello"');
      expect(existsSync(join(dir, NOTES_INDEX_FILE))).toBe(false);
    });
  });

  it("returns a one-line message and creates nothing when args or config are missing", async () => {
    await withNoteService({}, async (run, creates) => {
      expect(await run("   ")).toBe("Usage: /note <text>");
      expect(creates).toHaveLength(0);
    });
    await withNoteService({ platform: "linux" }, async (run, creates) => {
      expect(await run("hello")).toBe("/note requires macOS (Apple Notes).");
      expect(creates).toHaveLength(0);
    });
    await withNoteService({ macosNotes: false }, async (run, creates) => {
      expect(await run("hello")).toBe(
        "Apple Notes is disabled: set extensions.macos.notes to true.",
      );
      expect(creates).toHaveLength(0);
    });
    await withNoteService({ defaultFolder: "" }, async (run, creates) => {
      expect(await run("hello")).toBe(
        "No default Notes folder: set extensions.notes.default_folder.",
      );
      expect(creates).toHaveLength(0);
    });
  });
});
