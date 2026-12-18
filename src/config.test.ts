import { describe, expect, it } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  deepMerge,
  listHostTrustProfiles,
  loadConfig,
  resolveHostTrustProfile,
  resolveNotesVaultDir,
} from "./config.ts";
import {
  resolveCompactionModelSelection,
  resolveModelSelection,
  resolveTriageModelSelection,
} from "./models.ts";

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
      const cfg = loadConfig(dir, {}, { platform: "darwin" });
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

      await writeFile(
        join(dir, "agent.yaml"),
        "watch:\n  pull_sources:\n    - host: a\n      ssh: box\n      path: ~/dev/watch\n      kex_algorithms: mlkem768x25519-sha256;id\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(join(dir, "agent.yaml"), "watch:\n  pull_interval_seconds: -5\n");
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(join(dir, "agent.yaml"), "watch:\n  pull_interval_seconds: 90000\n");
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(
        join(dir, "agent.yaml"),
        [
          "watch:",
          "  pull_interval_seconds: 300",
          "  pull_sources:",
          "    - host: work-a",
          "      ssh: work-a",
          "      path: ~/dev/watch",
          "      kex_algorithms: mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com",
        ].join("\n"),
      );
      const valid = loadConfig(dir, {});
      expect(valid.watch.pull_interval_seconds).toBe(300);
      expect(valid.watch.pull_sources[0]?.kex_algorithms).toBe(
        "mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com",
      );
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

  it("supports per-host trust_profile across hosts, watch pulls, MCP servers, and Herdr machines with strictest-wins validation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-trust-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "hosts:",
          "  work-phi:",
          "    trust_profile: restricted",
          "watch:",
          "  restricted_retention_days: 3",
          "  pull_sources:",
          "    - host: work-a",
          "      ssh: work-a",
          "      path: ~/dev/watch",
          "    - host: work-phi",
          "      ssh: work-phi",
          "      path: ~/dev/watch",
          "herdr:",
          "  enabled: true",
          "  allowed_machines:",
          "    - work-a",
          "    - work-phi",
          "    - lab-phi",
          "  machine_trust_profiles:",
          "    lab-phi: restricted",
          "  restricted_read_roots:",
          "    work-phi:",
          "      - ~/public",
          "mcp:",
          "  servers:",
          "    work_phi:",
          "      enabled: true",
          "      host: work-phi",
          "      command: [echo]",
          "      allow_tools: [watch_status, draft_send]",
          "      approve_tools: [draft_send]",
        ].join("\n"),
      );

      const cfg = loadConfig(dir, {});
      expect(cfg.watch.restricted_retention_days).toBe(3);
      expect(resolveHostTrustProfile(cfg, "work-a")).toBe("standard");
      expect(resolveHostTrustProfile(cfg, "work-phi")).toBe("restricted");
      expect(resolveHostTrustProfile(cfg, "lab-phi")).toBe("restricted");
      expect(resolveHostTrustProfile(cfg, "unknown-host")).toBe("standard");

      const profiles = listHostTrustProfiles(cfg);
      expect(profiles.find((p) => p.host === "work-phi")).toEqual({
        host: "work-phi",
        trustProfile: "restricted",
        sources: ["herdr", "hosts", "mcp:work_phi", "watch:pull"],
      });

      // Rejects auto_allow_tools on a direct restricted MCP server.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "mcp:",
          "  servers:",
          "    phi:",
          "      enabled: true",
          "      trust_profile: restricted",
          "      command: [echo]",
          "      allow_tools: [slack_mark_read]",
          "      auto_allow_tools: [slack_mark_read]",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/restricted/);

      // Rejects auto_allow_tools when host inherits restricted trust_profile from hosts map.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "hosts:",
          "  work-phi:",
          "    trust_profile: restricted",
          "mcp:",
          "  servers:",
          "    phi:",
          "      enabled: true",
          "      host: work-phi",
          "      command: [echo]",
          "      allow_tools: [slack_mark_read]",
          "      auto_allow_tools: [slack_mark_read]",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/restricted/);

      // Rejects traversal and relative paths in herdr.restricted_read_roots.
      await writeFile(
        join(dir, "agent.yaml"),
        ["herdr:", "  restricted_read_roots:", "    work-phi:", "      - ~/public/../phi"].join(
          "\n",
        ),
      );
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("auto-disables Apple-native macOS integrations on non-Darwin platforms while keeping notes.vault_dir and legacy macos.notes_vault_dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-linux-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "macos:",
          "  calendar: true",
          "  reminders: true",
          "  contacts: true",
          "  notes: true",
          "  mail: true",
          "  imessage_read: true",
          "  imessage_send: true",
          "  notes_vault_dir: ../legacy-vault",
        ].join("\n"),
      );
      const legacyCfg = loadConfig(dir, {}, { platform: "linux" });
      expect(legacyCfg.macos.calendar).toBe(false);
      expect(legacyCfg.macos.reminders).toBe(false);
      expect(legacyCfg.macos.contacts).toBe(false);
      expect(legacyCfg.macos.notes).toBe(false);
      expect(legacyCfg.macos.mail).toBe(false);
      expect(legacyCfg.macos.imessage_read).toBe(false);
      expect(legacyCfg.macos.imessage_send).toBe(false);
      expect(legacyCfg.notes.vault_dir).toBe("");
      expect(legacyCfg.macos.notes_vault_dir).toBe("../legacy-vault");
      expect(resolveNotesVaultDir(dir, legacyCfg)).toBe(join(dir, "..", "legacy-vault"));

      // Platform-neutral `notes.vault_dir` takes precedence over legacy `macos.notes_vault_dir`.
      await writeFile(join(dir, "agent.local.yaml"), "notes:\n  vault_dir: /app/notes\n");
      const overrideCfg = loadConfig(dir, {}, { platform: "linux" });
      expect(overrideCfg.notes.vault_dir).toBe("/app/notes");
      expect(resolveNotesVaultDir(dir, overrideCfg)).toBe("/app/notes");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("applies and validates UNHARNESS_* container environment overrides", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-unharness-env-"));
    try {
      await writeFile(join(dir, "agent.yaml"), "model:\n  provider: faux\n");
      const cfg = loadConfig(
        dir,
        {
          UNHARNESS_ENABLED: "true",
          UNHARNESS_BIND: "0.0.0.0",
          UNHARNESS_PORT: "4175",
          UNHARNESS_PUBLIC_URL: "https://agent-a.example.com/",
          UNHARNESS_WEB_DIST_DIR: "/srv/unharness-web",
          UNHARNESS_ALLOWED_ORIGINS: "https://agent-a.example.com, https://agent-a.example.ts.net/",
        },
        { platform: "linux" },
      );
      expect(cfg.channels.unharness.enabled).toBe(true);
      expect(cfg.channels.unharness.bind).toBe("0.0.0.0");
      expect(cfg.channels.unharness.port).toBe(4175);
      expect(cfg.channels.unharness.public_origin).toBe("https://agent-a.example.com");
      expect(cfg.channels.unharness.static_dir).toBe("/srv/unharness-web");
      expect(cfg.channels.unharness.allowed_origins).toEqual([
        "https://agent-a.example.com",
        "https://agent-a.example.ts.net",
      ]);

      expect(() => loadConfig(dir, { UNHARNESS_ENABLED: "maybe" }, { platform: "linux" })).toThrow(
        /UNHARNESS_ENABLED/,
      );
      expect(() =>
        loadConfig(dir, { UNHARNESS_PUBLIC_URL: "https://user:pass@example.com" }),
      ).toThrow(/UNHARNESS_PUBLIC_URL/);
      expect(() =>
        loadConfig(dir, { UNHARNESS_PUBLIC_URL: "https://example.com/subpath" }),
      ).toThrow(/UNHARNESS_PUBLIC_URL/);
      expect(() => loadConfig(dir, { UNHARNESS_PUBLIC_URL: "ftp://example.com" })).toThrow(
        /UNHARNESS_PUBLIC_URL/,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates inbox.sources, inbox.budget, inbox.digest, and strictest-wins trust_profile inheritance", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-inbox-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "hosts:",
          "  work-phi:",
          "    trust_profile: restricted",
          "inbox:",
          "  enabled: true",
          "  adapters:",
          "    gotify: true",
          "    ntfy: true",
          "    pushover: false",
          "  allow_query_token: false",
          "  sources:",
          "    uptime-kuma:",
          "      mode: immediate",
          "      min_urgency: normal",
          "      cooldown_seconds: 300",
          "      flap_debounce_seconds: 90",
          "      quiet_hours:",
          '        start: "22:00"',
          '        end: "07:00"',
          "        timezone: America/New_York",
          "    work-phi:",
          "      mode: digest",
          "      trust_profile: standard",
          "    backups:",
          "      mode: batch",
          "      batch_window_seconds: 120",
          "      trust_profile: restricted",
          "  budget:",
          "    max_per_source_per_hour: 4",
          "    max_total_per_day: 20",
          "    fail_open_high_urgency: true",
          "  digest:",
          "    enabled: true",
          '    schedule: "every 6h"',
          "    max_events_per_digest: 40",
          "    include_self_resolved: true",
        ].join("\n"),
      );

      const cfg = loadConfig(dir, {});
      expect(cfg.inbox.adapters).toEqual({ gotify: true, ntfy: true, pushover: false });
      expect(cfg.inbox.allow_query_token).toBe(false);
      expect(cfg.inbox.sources["uptime-kuma"]?.cooldown_seconds).toBe(300);
      expect(cfg.inbox.sources["uptime-kuma"]?.flap_debounce_seconds).toBe(90);
      expect(cfg.inbox.sources["uptime-kuma"]?.quiet_hours?.start).toBe("22:00");
      expect(cfg.inbox.budget.max_per_source_per_hour).toBe(4);
      expect(cfg.inbox.budget.max_total_per_day).toBe(20);
      expect(cfg.inbox.digest.enabled).toBe(true);
      // Strictest-wins: work-phi inherits restricted from top-level hosts even though source says standard.
      expect(resolveHostTrustProfile(cfg, "work-phi")).toBe("restricted");
      expect(resolveHostTrustProfile(cfg, "backups")).toBe("restricted");
      expect(resolveHostTrustProfile(cfg, "uptime-kuma")).toBe("standard");

      // Invalid quiet_hours time rejected.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "inbox:",
          "  sources:",
          "    bad-quiet:",
          "      quiet_hours:",
          '        start: "25:99"',
          '        end: "07:00"',
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/quiet_hours/);

      // Invalid digest schedule rejected when enabled.
      await writeFile(
        join(dir, "agent.yaml"),
        ["inbox:", "  digest:", "    enabled: true", '    schedule: "not a cron"'].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves optional model.triage, AGENT_TRIAGE_* overrides, and inbox.triage defaults cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-triage-"));
    try {
      await writeFile(join(dir, "agent.yaml"), "model:\n  provider: anthropic\n");
      const defaults = loadConfig(dir, {});
      expect(defaults.inbox.triage).toEqual({
        enabled: false,
        timeout_ms: 15_000,
        max_recent_events: 5,
        max_prefs_chars: 4_000,
        max_feedback_examples: 5,
      });
      expect(defaults.memory.core_files).toContain("notifications.md");
      expect(defaults.model.triage).toBeUndefined();

      const primary = resolveModelSelection({}, defaults.model);
      // Inherits primary provider/model and defaults thinking to "off".
      const inherited = resolveTriageModelSelection({}, primary, defaults.model.triage);
      expect(inherited).toEqual({
        model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
        thinkingLevel: "off",
      });

      // Explicit model.triage config and inbox.triage tuning.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "model:",
          "  provider: anthropic",
          "  triage:",
          "    provider: openrouter",
          "    id: google/gemini-2.5-flash",
          "inbox:",
          "  triage:",
          "    enabled: true",
          "    timeout_ms: 8000",
          "    max_recent_events: 3",
          "    max_prefs_chars: 2000",
          "    max_feedback_examples: 2",
        ].join("\n"),
      );
      const configured = loadConfig(dir, {});
      expect(configured.inbox.triage).toEqual({
        enabled: true,
        timeout_ms: 8_000,
        max_recent_events: 3,
        max_prefs_chars: 2_000,
        max_feedback_examples: 2,
      });
      expect(resolveTriageModelSelection({}, primary, configured.model.triage)).toEqual({
        model: { provider: "openrouter", modelId: "google/gemini-2.5-flash" },
        thinkingLevel: "off",
      });

      // AGENT_TRIAGE_* env overrides take precedence over config.
      expect(
        resolveTriageModelSelection(
          {
            AGENT_TRIAGE_PROVIDER: "openai",
            AGENT_TRIAGE_MODEL: "gpt-4o-mini",
            AGENT_TRIAGE_THINKING: "minimal",
          },
          primary,
          configured.model.triage,
        ),
      ).toEqual({
        model: { provider: "openai", modelId: "gpt-4o-mini" },
        thinkingLevel: "minimal",
      });

      // Invalid provider / thinking fail closed.
      expect(() =>
        resolveTriageModelSelection({ AGENT_TRIAGE_PROVIDER: "invalid" }, primary),
      ).toThrow(/Unsupported triage provider/);
      expect(() =>
        resolveTriageModelSelection({ AGENT_TRIAGE_THINKING: "turbo" }, primary),
      ).toThrow(/Invalid triage thinking level/);

      // Feedback toggles: defaults, overrides, and range validation.
      expect(defaults.channels.unharness.message_feedback).toBe(true);
      await writeFile(
        join(dir, "agent.yaml"),
        "channels:\n  unharness:\n    message_feedback: false\n",
      );
      expect(loadConfig(dir, {}).channels.unharness.message_feedback).toBe(false);
      await writeFile(
        join(dir, "agent.yaml"),
        "inbox:\n  triage:\n    max_feedback_examples: 21\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves optional model.compaction and AGENT_COMPACTION_* overrides defaulting to thinking=off", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-compaction-"));
    try {
      await writeFile(join(dir, "agent.yaml"), "model:\n  provider: anthropic\n  thinking: high\n");
      const defaults = loadConfig(dir, {});
      expect(defaults.model.compaction).toBeUndefined();

      const primary = resolveModelSelection({}, defaults.model);
      expect(resolveCompactionModelSelection({}, primary, defaults.model.compaction)).toEqual({
        model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
        thinkingLevel: "off",
      });

      await writeFile(
        join(dir, "agent.yaml"),
        [
          "model:",
          "  provider: anthropic",
          "  compaction:",
          "    provider: openrouter",
          "    id: google/gemini-2.5-flash",
        ].join("\n"),
      );
      const configured = loadConfig(dir, {});
      expect(resolveCompactionModelSelection({}, primary, configured.model.compaction)).toEqual({
        model: { provider: "openrouter", modelId: "google/gemini-2.5-flash" },
        thinkingLevel: "off",
      });

      expect(
        resolveCompactionModelSelection(
          {
            AGENT_COMPACTION_PROVIDER: "openai",
            AGENT_COMPACTION_MODEL: "gpt-4o-mini",
            AGENT_COMPACTION_THINKING: "low",
          },
          primary,
          configured.model.compaction,
        ),
      ).toEqual({
        model: { provider: "openai", modelId: "gpt-4o-mini" },
        thinkingLevel: "low",
      });

      expect(() =>
        resolveCompactionModelSelection({ AGENT_COMPACTION_PROVIDER: "invalid" }, primary),
      ).toThrow(/Unsupported compaction provider/);
      expect(() =>
        resolveCompactionModelSelection({ AGENT_COMPACTION_THINKING: "turbo" }, primary),
      ).toThrow(/Invalid compaction thinking level/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates channels.unharness.live_voice defaults, WebRTC opt-in, restricted-context guard, and env overrides", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-live-voice-"));
    try {
      const defaults = loadConfig(dir, {});
      expect(defaults.channels.unharness.live_voice.enabled).toBe(false);
      expect(defaults.channels.unharness.live_voice.transports).toEqual(["websocket"]);
      expect(defaults.channels.unharness.live_voice.allow_webrtc).toBe(false);
      expect(defaults.channels.unharness.live_voice.allow_restricted_context).toBe(false);

      // WebRTC without explicit allow_webrtc: true must fail closed.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "channels:",
          "  unharness:",
          "    enabled: true",
          "    live_voice:",
          "      enabled: true",
          "      provider: openai",
          "      transports: [websocket, webrtc]",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/allow_webrtc/);

      // Third-party provider with allow_restricted_context: true must fail closed.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "channels:",
          "  unharness:",
          "    enabled: true",
          "    live_voice:",
          "      enabled: true",
          "      provider: openai",
          "      allow_restricted_context: true",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/self_hosted/);

      // Explicit allow_webrtc: true on openai succeeds.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "channels:",
          "  unharness:",
          "    enabled: true",
          "    live_voice:",
          "      enabled: true",
          "      provider: openai",
          "      transports: [websocket, webrtc]",
          "      allow_webrtc: true",
          "      idle_timeout_seconds: 120",
          "      max_call_minutes: 30",
          "      daily_budget_minutes: 45",
        ].join("\n"),
      );
      const webrtcEnabled = loadConfig(dir, {});
      expect(webrtcEnabled.channels.unharness.live_voice.transports).toEqual([
        "websocket",
        "webrtc",
      ]);
      expect(webrtcEnabled.channels.unharness.live_voice.allow_webrtc).toBe(true);
      expect(webrtcEnabled.channels.unharness.live_voice.daily_budget_minutes).toBe(45);

      // Self-hosted provider may opt into allow_restricted_context and env overrides.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "channels:",
          "  unharness:",
          "    enabled: true",
          "    live_voice:",
          "      enabled: false",
          "      provider: self_hosted",
          "      allow_restricted_context: true",
        ].join("\n"),
      );
      const selfHosted = loadConfig(dir, {
        UNHARNESS_LIVE_VOICE_ENABLED: "true",
        UNHARNESS_LIVE_VOICE_BASE_URL: "ws://127.0.0.1:8080/v1/realtime",
      });
      expect(selfHosted.channels.unharness.live_voice.enabled).toBe(true);
      expect(selfHosted.channels.unharness.live_voice.base_url).toBe(
        "ws://127.0.0.1:8080/v1/realtime",
      );
      expect(selfHosted.channels.unharness.live_voice.allow_restricted_context).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
