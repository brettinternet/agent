import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deepMerge, loadConfig } from "./config.ts";

describe("config loading and merging", () => {
  it("deep-merges objects and replaces arrays from agent.local.yaml", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "model:",
          "  provider: faux",
          "  thinking: off",
          "policy:",
          "  approve: [imessage_send, calendar_create]",
          "  allow_reminder_lists: [Agent, Watch]",
          "  allow_calendars: []",
          "macos:",
          "  calendar: true",
          "  mail: false",
        ].join("\n"),
      );
      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "model:",
          "  provider: anthropic",
          "policy:",
          "  allow_reminder_lists: [Personal]",
          "  allow_calendars: [Personal]",
          "macos:",
          "  mail: true",
        ].join("\n"),
      );
      const cfg = loadConfig(dir, {});
      expect(cfg.model.provider).toBe("anthropic");
      expect(cfg.model.thinking).toBe("off");
      expect(cfg.policy.approve).toEqual(["imessage_send", "calendar_create"]);
      expect(cfg.policy.allow_reminder_lists).toEqual(["Personal"]);
      expect(cfg.policy.allow_calendars).toEqual(["Personal"]);
      expect(cfg.macos.calendar).toBe(true);
      expect(cfg.macos.mail).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects path traversal in memory core_files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-bad-"));
    try {
      await writeFile(join(dir, "agent.yaml"), "memory:\n  core_files: [../secrets.md]\n");
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("deepMerge does not mutate inputs", () => {
    const base = { a: { x: 1, y: 2 }, list: [1, 2] };
    const over = { a: { y: 3 }, list: [9] };
    expect(deepMerge(base, over)).toEqual({ a: { x: 1, y: 3 }, list: [9] });
    expect(base.a.y).toBe(2);
  });

  it("rejects SSH flag injection and path traversal in watch.pull_sources", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-pull-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "watch:\n  pull_sources:\n    - host: a\n      ssh: -oProxyCommand=evil\n      path: ~/dev/watch\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(
        join(dir, "agent.yaml"),
        "watch:\n  pull_sources:\n    - host: a\n      ssh: box\n      path: ~/dev/../etc\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects flag-injection launchd labels and relative/traversal disk_paths in system config", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-sys-"));
    try {
      await writeFile(join(dir, "agent.yaml"), "system:\n  allowed_launchd_labels: [-evil]\n");
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(join(dir, "agent.yaml"), "system:\n  disk_paths: [relative/path]\n");
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(join(dir, "agent.yaml"), "system:\n  disk_paths: [/Volumes/../etc]\n");
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates HTTP MCP security constraints and infers transport cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-mcp-"));
    try {
      // Valid HTTPS OAuth HTTP MCP with inferred transport
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "mcp:",
          "  servers:",
          "    finance:",
          "      enabled: true",
          "      url: https://mcp.example.com/mcp",
          "      auth:",
          "        type: oauth",
          "      allow_tools: [get_accounts]",
        ].join("\n"),
      );
      const valid = loadConfig(dir, {});
      expect(valid.mcp.servers.finance?.transport).toBe("http");

      // Non-loopback http:// rejected unless allow_insecure_local: true
      await writeFile(
        join(dir, "agent.yaml"),
        "mcp:\n  servers:\n    bad:\n      enabled: true\n      url: http://mcp.example.com/mcp\n      allow_tools: [ping]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      // Embedded credentials in URL rejected
      await writeFile(
        join(dir, "agent.yaml"),
        "mcp:\n  servers:\n    bad:\n      enabled: true\n      url: https://user:pass@mcp.example.com/mcp\n      allow_tools: [ping]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      // Forbidden hop-by-hop header name rejected
      await writeFile(
        join(dir, "agent.yaml"),
        "mcp:\n  servers:\n    bad:\n      enabled: true\n      url: https://mcp.example.com/mcp\n      auth:\n        type: headers\n        header_envs:\n          Host: EVIL_HOST\n      allow_tools: [ping]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      // OAuth auth on stdio rejected
      await writeFile(
        join(dir, "agent.yaml"),
        "mcp:\n  servers:\n    bad:\n      enabled: true\n      command: [echo]\n      auth:\n        type: oauth\n      allow_tools: [ping]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      // Valid lazy SSH stdio server with host provenance and approve_tools subset of allow_tools
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "mcp:",
          "  servers:",
          "    home_server:",
          "      enabled: true",
          "      host: home-server",
          "      lazy: true",
          "      command: [ssh, -T, --, home-server, bun, run, relay:mcp]",
          "      allow_tools: [hum_status, hum_restart]",
          "      approve_tools: [hum_restart]",
        ].join("\n"),
      );
      const sshCfg = loadConfig(dir, {});
      expect(sshCfg.mcp.servers.home_server?.host).toBe("home-server");
      expect(sshCfg.mcp.servers.home_server?.lazy).toBe(true);
      expect(sshCfg.mcp.servers.home_server?.approve_tools).toEqual(["hum_restart"]);

      // Fail-closed: approve_tools entry missing from allow_tools rejected
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "mcp:",
          "  servers:",
          "    home_server:",
          "      enabled: true",
          "      command: [echo]",
          "      allow_tools: [hum_status]",
          "      approve_tools: [hum_restart]",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/approve_tools/);

      // Invalid host label with leading dash rejected
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "mcp:",
          "  servers:",
          "    home_server:",
          "      enabled: true",
          "      host: -bad-host",
          "      command: [echo]",
          "      allow_tools: [hum_status]",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/host/);

      // Valid delegation rungs (named and numeric) + auto_allow_tools subset
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "mcp:",
          "  servers:",
          "    work_a:",
          "      enabled: true",
          "      host: work-a",
          "      delegation: 3",
          "      command: [echo]",
          "      allow_tools: [watch_status, hum_restart, slack_reply_item]",
          "      auto_allow_tools: [hum_restart]",
          "      approve_tools: [slack_reply_item]",
        ].join("\n"),
      );
      const rungCfg = loadConfig(dir, {});
      expect(rungCfg.mcp.servers.work_a?.delegation).toBe("bounded_auto");
      expect(rungCfg.mcp.servers.work_a?.auto_allow_tools).toEqual(["hum_restart"]);

      // Fail-closed: auto_allow_tools conflicting with approve_tools rejected
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "mcp:",
          "  servers:",
          "    work_a:",
          "      enabled: true",
          "      command: [echo]",
          "      allow_tools: [hum_restart]",
          "      approve_tools: [hum_restart]",
          "      auto_allow_tools: [hum_restart]",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/conflicts/);

      // Fail-closed: observe (Rung 0) rejects auto_allow_tools
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "mcp:",
          "  servers:",
          "    work_a:",
          "      enabled: true",
          "      delegation: observe",
          "      command: [echo]",
          "      allow_tools: [watch_status]",
          "      auto_allow_tools: [watch_status]",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/observe/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects path traversal and unsafe names in skills.allow", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-skills-"));
    try {
      await writeFile(join(dir, "agent.yaml"), "skills:\n  allow: [../secret]\n");
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(join(dir, "agent.yaml"), "skills:\n  allow: [a/b]\n");
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(join(dir, "agent.yaml"), "skills:\n  allow: [user-voice]\n");
      const valid = loadConfig(dir, {});
      expect(valid.skills.allow).toEqual(["user-voice"]);
      expect(valid.skills.dirs).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
