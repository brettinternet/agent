import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type CredentialStore, getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
  AgentConfigSchema,
  CONFIG_V2_MAPPING_DOC,
  deepMerge,
  listHostTrustProfiles,
  loadConfig,
  resolveHostTrustProfile,
} from "./config.ts";
import {
  AGENT_EXTENSIONS,
  getExtensionConfig,
  getExtensionConfigKey,
} from "./extensions/registry.ts";
import { macosExtension } from "./macos/extension.ts";
import { notesExtension, resolveNotesVaultDir } from "./macos/notes-extension.ts";
import { getMcpRemoteServers } from "./mcp/config.ts";
import { memoryExtension } from "./memory/extension.ts";
import {
  buildAgentModels,
  resolveCompactionModelSelection,
  resolveModelSelection,
  resolveTriageModelSelection,
} from "./models.ts";
import { remindersExtension } from "./reminders-extension.ts";
import { skillsExtension } from "./skills/extension.ts";
import { calendarExtension } from "./watch/calendar-extension.ts";
import { watchExtension } from "./watch/extension.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

describe("Config v2 boundary, schema validation, and fail-closed v1 rejection", () => {
  it("core loader contains no extension-specific keys or imports and delegates extensions.<id> to owning schemas", async () => {
    const configSource = readFileSync(resolve(REPO_ROOT, "src/config.ts"), "utf8");

    // Boundary: AgentConfigSchema top-level shape has only core v2 keys, never extension keys.
    const topLevelKeys = Object.keys(AgentConfigSchema.shape).sort();
    expect(topLevelKeys).toEqual([
      "budgets",
      "channels",
      "context",
      "extensions",
      "inbox",
      "models",
      "policy",
      "schema_version",
      "supervision",
      "voice",
    ]);

    // Boundary: src/config.ts must not import any extension or integration module directly.
    const importLines = configSource
      .split("\n")
      .filter((line) => /^\s*import\b/.test(line) || /\bfrom\s+["']/.test(line));
    for (const line of importLines) {
      expect(line).not.toMatch(
        /extension\.ts|integration\.ts|mcp\/config\.ts|github\/config\.ts|reading\/(linkding|miniflux)\.ts/,
      );
    }
    for (const ext of AGENT_EXTENSIONS) {
      const key = getExtensionConfigKey(ext);
      expect(topLevelKeys).not.toContain(key);
      // No extension-specific top-level property or schema symbol in src/config.ts.
      const pascal = key
        .split("_")
        .map((part) => (part[0] ? part[0].toUpperCase() + part.slice(1) : ""))
        .join("");
      expect(configSource).not.toMatch(new RegExp(`\\b${pascal}ConfigSchema\\b`));
      expect(configSource).not.toMatch(new RegExp(`\\bparsed\\.${key}\\.`));
      expect(configSource).not.toMatch(new RegExp(`\\bconfig\\.${key}\\.`));
    }
    for (const forbidden of [
      "McpServerConfigSchema",
      "McpAuthConfigSchema",
      "WATCH_INGEST_BIND",
      "WATCH_INGEST_PORT",
      "notes_vault_dir",
      "resolveNotesVaultDir",
    ]) {
      expect(configSource).not.toContain(forbidden);
    }

    // Rejects unknown extension IDs fail-closed.
    const dir = await mkdtemp(join(tmpdir(), "agent-config-unknown-ext-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        ["schema_version: 2", "extensions:", "  nonexistent_ext:", "    enabled: true"].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/unknown extension.*nonexistent_ext/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates tracked agent.yaml and agent.example.yaml as schema_version: 2", () => {
    const baseRaw = Bun.YAML.parse(readFileSync(resolve(REPO_ROOT, "agent.yaml"), "utf8"));
    const exampleRaw = Bun.YAML.parse(
      readFileSync(resolve(REPO_ROOT, "agent.example.yaml"), "utf8"),
    );

    const baseParsed = AgentConfigSchema.parse(baseRaw);
    expect(baseParsed.schema_version).toBe(2);
    expect(baseParsed.models.primary.provider).toBe("faux");
    expect(baseParsed.budgets.daily_usd).toBeGreaterThan(0);
    expect(baseParsed.context.idle_rollover_minutes).toBeGreaterThan(0);
    expect(baseParsed.policy.labels.mode).toBe("shadow");
    expect(baseParsed.inbox.enabled).toBe(false);
    expect(baseParsed.channels.unharness.port).toBe(4174);
    expect(baseParsed.supervision.autopilot).toEqual({
      rules: [],
      roots: {},
      max_auto_allows_per_agent_per_hour: 30,
      grant_max_hours: 8,
    });
    expect(
      getExtensionConfig(baseParsed.extensions, memoryExtension).core_files.length,
    ).toBeGreaterThan(0);

    const mergedExample = AgentConfigSchema.parse(deepMerge(baseRaw, exampleRaw));
    expect(mergedExample.schema_version).toBe(2);
    expect(mergedExample.models.primary.provider).toBe("anthropic");
    expect(mergedExample.models.deep?.thinking).toBe("high");
    expect(getExtensionConfig(mergedExample.extensions, watchExtension).local_path).toBe(
      "../watch",
    );
  });

  it("fails closed on v1 YAML with a message naming the documented v1-to-v2 mapping", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-v1-"));
    try {
      // Missing schema_version + v1 keys in agent.yaml
      await writeFile(
        join(dir, "agent.yaml"),
        ["model:", "  provider: anthropic", "watch:", "  local_path: ../watch"].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(CONFIG_V2_MAPPING_DOC);

      // Explicit schema_version: 1
      await writeFile(
        join(dir, "agent.yaml"),
        ["schema_version: 1", "models:", "  primary:", "    provider: faux"].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(CONFIG_V2_MAPPING_DOC);

      // Valid v2 keys but missing schema_version in agent.yaml
      await writeFile(
        join(dir, "agent.yaml"),
        ["models:", "  primary:", "    provider: faux"].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(CONFIG_V2_MAPPING_DOC);

      // Valid v2 agent.yaml + stale v1 agent.local.yaml must also fail closed
      await writeFile(
        join(dir, "agent.yaml"),
        ["schema_version: 2", "models:", "  primary:", "    provider: faux"].join("\n"),
      );
      await writeFile(
        join(dir, "agent.local.yaml"),
        ["model:", "  provider: anthropic", "mcp:", "  servers: {}"].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(CONFIG_V2_MAPPING_DOC);

      // Valid v2 agent.yaml + agent.local.yaml without schema_version: 2 must also fail closed
      await writeFile(
        join(dir, "agent.local.yaml"),
        ["models:", "  primary:", "    provider: anthropic"].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/Missing schema_version: 2 in agent\.local\.yaml/);

      // Empty agent.local.yaml without schema_version: 2 must also fail closed
      await writeFile(join(dir, "agent.local.yaml"), "# empty local file\n");
      expect(() => loadConfig(dir, {})).toThrow(/missing schema_version: 2/i);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("config loading and merging", () => {
  it("deep-merges objects and replaces arrays from agent.local.yaml", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "models:",
          "  primary:",
          "    provider: faux",
          "    thinking: off",
          "  fallbacks:",
          "    - provider: openrouter",
          "      id: anthropic/claude-sonnet-4.6",
          "policy:",
          "  approve: [imessage_send, calendar_create]",
          "extensions:",
          "  reminders:",
          "    allow_lists: [Agent, Watch]",
          "  calendar:",
          "    allow_calendars: []",
          "  macos:",
          "    calendar: true",
          "    mail: false",
        ].join("\n"),
      );
      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "schema_version: 2",
          "models:",
          "  primary:",
          "    provider: anthropic",
          "extensions:",
          "  reminders:",
          "    allow_lists: [Personal]",
          "  calendar:",
          "    allow_calendars: [Personal]",
          "  macos:",
          "    mail: true",
        ].join("\n"),
      );
      const cfg = loadConfig(dir, {}, { platform: "darwin" });
      expect(cfg.models.primary.provider).toBe("anthropic");
      expect(cfg.models.primary.thinking).toBe("off");
      expect(cfg.models.fallbacks).toEqual([
        { provider: "openrouter", id: "anthropic/claude-sonnet-4.6" },
      ]);
      expect(cfg.policy.approve).toEqual(["imessage_send", "calendar_create"]);
      expect(getExtensionConfig(cfg.extensions, remindersExtension).allow_lists).toEqual([
        "Personal",
      ]);
      expect(getExtensionConfig(cfg.extensions, calendarExtension).allow_calendars).toEqual([
        "Personal",
      ]);
      const macosCfg = getExtensionConfig(cfg.extensions, macosExtension);
      expect(macosCfg.calendar).toBe(true);
      expect(macosCfg.mail).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects path traversal in memory core_files", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-bad-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  memory:\n    core_files: [../secrets.md]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects a notes default_folder outside write_folders", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-notes-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  notes:\n    write_folders: [Agent]\n    default_folder: Private\n",
      );
      expect(() => loadConfig(dir, {})).toThrow(
        /default_folder.*Private.*must be listed in notes\.write_folders/,
      );

      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  notes:\n    read_folders: [Agent]\n    write_folders: [' Agent ']\n    default_folder: agent\n",
      );
      const notesCfg = getExtensionConfig(loadConfig(dir, {}).extensions, notesExtension);
      expect(notesCfg).toMatchObject({
        read_folders: ["Agent"],
        write_folders: ["Agent"],
        default_folder: "agent",
      });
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

  it("rejects SSH flag injection and path traversal in extensions.watch.pull_sources", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-pull-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  watch:\n    pull_sources:\n      - host: a\n        ssh: -oProxyCommand=evil\n        path: ~/dev/watch\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  watch:\n    pull_sources:\n      - host: a\n        ssh: box\n        path: ~/dev/../etc\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  watch:\n    pull_sources:\n      - host: a\n        ssh: box\n        path: ~/dev/watch\n        kex_algorithms: mlkem768x25519-sha256;id\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  watch:\n    pull_interval_seconds: -5\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  watch:\n    pull_interval_seconds: 90000\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "extensions:",
          "  watch:",
          "    pull_interval_seconds: 300",
          "    pull_sources:",
          "      - host: work-a",
          "        ssh: work-a",
          "        path: ~/dev/watch",
          "        kex_algorithms: mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com",
        ].join("\n"),
      );
      const valid = loadConfig(dir, { WATCH_INGEST_PORT: "8769" });
      const watchCfg = getExtensionConfig(valid.extensions, watchExtension);
      expect(watchCfg.pull_interval_seconds).toBe(300);
      expect(watchCfg.ingest_port).toBe(8769);
      expect(watchCfg.pull_sources[0]?.kex_algorithms).toBe(
        "mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com",
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects flag-injection launchd labels and relative/traversal disk_paths in extensions.system", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-sys-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  system:\n    allowed_launchd_labels: [-evil]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  system:\n    disk_paths: [relative/path]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  system:\n    disk_paths: [/Volumes/../etc]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates HTTP and stdio mcp_remote extensions and infers transport cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-mcp-"));
    try {
      // Valid HTTPS OAuth HTTP MCP with inferred transport
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "extensions:",
          "  finance:",
          "    type: mcp_remote",
          "    enabled: true",
          "    url: https://mcp.example.com/mcp",
          "    auth:",
          "      type: oauth",
          "    allow_tools: [get_accounts]",
        ].join("\n"),
      );
      const valid = loadConfig(dir, {});
      expect(getMcpRemoteServers(valid.extensions).finance?.transport).toBe("http");

      // Non-loopback http:// rejected unless allow_insecure_local: true
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  bad:\n    type: mcp_remote\n    enabled: true\n    url: http://mcp.example.com/mcp\n    allow_tools: [ping]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      // Embedded credentials in URL rejected
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  bad:\n    type: mcp_remote\n    enabled: true\n    url: https://user:pass@mcp.example.com/mcp\n    allow_tools: [ping]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      // Forbidden hop-by-hop header name rejected
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  bad:\n    type: mcp_remote\n    enabled: true\n    url: https://mcp.example.com/mcp\n    auth:\n      type: headers\n      header_envs:\n        Host: EVIL_HOST\n    allow_tools: [ping]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      // OAuth auth on stdio rejected
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  bad:\n    type: mcp_remote\n    enabled: true\n    command: [echo]\n    auth:\n      type: oauth\n    allow_tools: [ping]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      // Valid lazy SSH stdio server with host provenance and approve_tools subset of allow_tools
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "extensions:",
          "  home_server:",
          "    type: mcp_remote",
          "    enabled: true",
          "    host: home-server",
          "    lazy: true",
          "    command: [ssh, -T, --, home-server, bun, run, relay:mcp]",
          "    allow_tools: [hum_status, hum_restart]",
          "    approve_tools: [hum_restart]",
        ].join("\n"),
      );
      const sshCfg = loadConfig(dir, {});
      const sshServers = getMcpRemoteServers(sshCfg.extensions);
      expect(sshServers.home_server?.host).toBe("home-server");
      expect(sshServers.home_server?.lazy).toBe(true);
      expect(sshServers.home_server?.approve_tools).toEqual(["hum_restart"]);

      // Fail-closed: approve_tools entry missing from allow_tools rejected
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "extensions:",
          "  home_server:",
          "    type: mcp_remote",
          "    enabled: true",
          "    command: [echo]",
          "    allow_tools: [hum_status]",
          "    approve_tools: [hum_restart]",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/approve_tools/);

      // Invalid host label with leading dash rejected
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "extensions:",
          "  home_server:",
          "    type: mcp_remote",
          "    enabled: true",
          "    host: -bad-host",
          "    command: [echo]",
          "    allow_tools: [hum_status]",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/host/);

      // Valid delegation rungs (named and numeric) + auto_allow_tools subset
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "extensions:",
          "  work_a:",
          "    type: mcp_remote",
          "    enabled: true",
          "    host: work-a",
          "    delegation: 3",
          "    command: [echo]",
          "    allow_tools: [watch_status, hum_restart, slack_reply_item]",
          "    auto_allow_tools: [hum_restart]",
          "    approve_tools: [slack_reply_item]",
        ].join("\n"),
      );
      const rungCfg = loadConfig(dir, {});
      const rungServers = getMcpRemoteServers(rungCfg.extensions);
      expect(rungServers.work_a?.delegation).toBe("bounded_auto");
      expect(rungServers.work_a?.auto_allow_tools).toEqual(["hum_restart"]);

      // Fail-closed: auto_allow_tools conflicting with approve_tools rejected
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "extensions:",
          "  work_a:",
          "    type: mcp_remote",
          "    enabled: true",
          "    command: [echo]",
          "    allow_tools: [hum_restart]",
          "    approve_tools: [hum_restart]",
          "    auto_allow_tools: [hum_restart]",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/conflicts/);

      // Fail-closed: observe (Rung 0) rejects auto_allow_tools
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "extensions:",
          "  work_a:",
          "    type: mcp_remote",
          "    enabled: true",
          "    delegation: observe",
          "    command: [echo]",
          "    allow_tools: [watch_status]",
          "    auto_allow_tools: [watch_status]",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/observe/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects path traversal and unsafe names in extensions.skills.allow", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-skills-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  skills:\n    allow: [../secret]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  skills:\n    allow: [a/b]\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nextensions:\n  skills:\n    allow: [user-voice]\n",
      );
      const valid = loadConfig(dir, {});
      const skillsCfg = getExtensionConfig(valid.extensions, skillsExtension);
      expect(skillsCfg.allow).toEqual(["user-voice"]);
      expect(skillsCfg.dirs).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports per-host trust_profile across policy.hosts, watch pulls, MCP servers, and Herdr machines with strictest-wins validation", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-trust-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "policy:",
          "  hosts:",
          "    work-phi:",
          "      trust_profile: restricted",
          "extensions:",
          "  watch:",
          "    restricted_retention_days: 3",
          "    pull_sources:",
          "      - host: work-a",
          "        ssh: work-a",
          "        path: ~/dev/watch",
          "      - host: work-phi",
          "        ssh: work-phi",
          "        path: ~/dev/watch",
          "  herdr:",
          "    enabled: true",
          "    allowed_machines:",
          "      - work-a",
          "      - work-phi",
          "      - lab-phi",
          "    machine_trust_profiles:",
          "      lab-phi: restricted",
          "    restricted_read_roots:",
          "      work-phi:",
          "        - ~/public",
          "  work_phi:",
          "    type: mcp_remote",
          "    enabled: true",
          "    host: work-phi",
          "    command: [echo]",
          "    allow_tools: [watch_status, draft_send]",
          "    approve_tools: [draft_send]",
        ].join("\n"),
      );

      const cfg = loadConfig(dir, {});
      expect(getExtensionConfig(cfg.extensions, watchExtension).restricted_retention_days).toBe(3);
      expect(resolveHostTrustProfile(cfg, "work-a")).toBe("standard");
      expect(resolveHostTrustProfile(cfg, "work-phi")).toBe("restricted");
      expect(resolveHostTrustProfile(cfg, "lab-phi")).toBe("restricted");
      expect(resolveHostTrustProfile(cfg, "unknown-host")).toBe("standard");

      const profiles = listHostTrustProfiles(cfg);
      expect(profiles.find((p) => p.host === "work-phi")).toEqual({
        host: "work-phi",
        trustProfile: "restricted",
        sources: ["herdr", "mcp:work_phi", "policy:hosts", "watch:pull"],
      });

      // Rejects auto_allow_tools on a direct restricted MCP server.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "extensions:",
          "  phi:",
          "    type: mcp_remote",
          "    enabled: true",
          "    trust_profile: restricted",
          "    command: [echo]",
          "    allow_tools: [slack_mark_read]",
          "    auto_allow_tools: [slack_mark_read]",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/restricted/);

      // Rejects auto_allow_tools when host inherits restricted trust_profile from policy.hosts map.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "policy:",
          "  hosts:",
          "    work-phi:",
          "      trust_profile: restricted",
          "extensions:",
          "  phi:",
          "    type: mcp_remote",
          "    enabled: true",
          "    host: work-phi",
          "    command: [echo]",
          "    allow_tools: [slack_mark_read]",
          "    auto_allow_tools: [slack_mark_read]",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow(/restricted/);

      // Rejects traversal and relative paths in extensions.herdr.restricted_read_roots.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "extensions:",
          "  herdr:",
          "    restricted_read_roots:",
          "      work-phi:",
          "        - ~/public/../phi",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("auto-disables Apple-native macOS integrations on non-Darwin platforms while keeping extensions.notes.vault_dir", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-linux-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "extensions:",
          "  notes:",
          "    vault_dir: ../notes-vault",
          "  macos:",
          "    calendar: true",
          "    reminders: true",
          "    contacts: true",
          "    notes: true",
          "    mail: true",
          "    imessage_read: true",
          "    imessage_send: true",
        ].join("\n"),
      );
      const linuxCfg = loadConfig(dir, {}, { platform: "linux" });
      const linuxMacos = getExtensionConfig(linuxCfg.extensions, macosExtension);
      const linuxNotes = getExtensionConfig(linuxCfg.extensions, notesExtension);
      expect(linuxMacos.calendar).toBe(false);
      expect(linuxMacos.reminders).toBe(false);
      expect(linuxMacos.contacts).toBe(false);
      expect(linuxMacos.notes).toBe(false);
      expect(linuxMacos.mail).toBe(false);
      expect(linuxMacos.imessage_read).toBe(false);
      expect(linuxMacos.imessage_send).toBe(false);
      expect(linuxNotes.vault_dir).toBe("../notes-vault");
      expect(resolveNotesVaultDir(dir, linuxCfg.extensions)).toBe(join(dir, "..", "notes-vault"));

      await writeFile(
        join(dir, "agent.local.yaml"),
        "schema_version: 2\nextensions:\n  notes:\n    vault_dir: /app/notes\n",
      );
      const overrideCfg = loadConfig(dir, {}, { platform: "linux" });
      expect(getExtensionConfig(overrideCfg.extensions, notesExtension).vault_dir).toBe(
        "/app/notes",
      );
      expect(resolveNotesVaultDir(dir, overrideCfg.extensions)).toBe("/app/notes");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("applies and validates UNHARNESS_* container environment overrides", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-unharness-env-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nmodels:\n  primary:\n    provider: faux\n",
      );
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
          "schema_version: 2",
          "policy:",
          "  hosts:",
          "    work-phi:",
          "      trust_profile: restricted",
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
      // Strictest-wins: work-phi inherits restricted from policy.hosts even though source says standard.
      expect(resolveHostTrustProfile(cfg, "work-phi")).toBe("restricted");
      expect(resolveHostTrustProfile(cfg, "backups")).toBe("restricted");
      expect(resolveHostTrustProfile(cfg, "uptime-kuma")).toBe("standard");

      // Invalid quiet_hours time rejected.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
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
        [
          "schema_version: 2",
          "inbox:",
          "  digest:",
          "    enabled: true",
          '    schedule: "not a cron"',
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves optional models.triage, AGENT_TRIAGE_* overrides, and inbox.triage defaults cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-triage-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nmodels:\n  primary:\n    provider: anthropic\n",
      );
      const defaults = loadConfig(dir, {});
      expect(defaults.inbox.triage).toEqual({
        enabled: false,
        timeout_ms: 15_000,
        max_recent_events: 5,
        max_prefs_chars: 4_000,
        max_feedback_examples: 5,
      });
      expect(getExtensionConfig(defaults.extensions, memoryExtension).core_files).toContain(
        "notifications.md",
      );
      expect(defaults.models.triage).toBeUndefined();

      const primary = resolveModelSelection({}, defaults.models.primary);
      // Inherits primary provider/model and defaults thinking to "off".
      const inherited = resolveTriageModelSelection({}, primary, defaults.models.triage);
      expect(inherited).toEqual({
        model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
        thinkingLevel: "off",
      });

      // Explicit models.triage config and inbox.triage tuning.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "models:",
          "  primary:",
          "    provider: anthropic",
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
      expect(resolveTriageModelSelection({}, primary, configured.models.triage)).toEqual({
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
          configured.models.triage,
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
        "schema_version: 2\nchannels:\n  unharness:\n    message_feedback: false\n",
      );
      expect(loadConfig(dir, {}).channels.unharness.message_feedback).toBe(false);
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\ninbox:\n  triage:\n    max_feedback_examples: 21\n",
      );
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("resolves optional models.compaction and AGENT_COMPACTION_* overrides defaulting to thinking=off", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-compaction-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        "schema_version: 2\nmodels:\n  primary:\n    provider: anthropic\n    thinking: high\n",
      );
      const defaults = loadConfig(dir, {});
      expect(defaults.models.compaction).toBeUndefined();

      const primary = resolveModelSelection({}, defaults.models.primary);
      expect(resolveCompactionModelSelection({}, primary, defaults.models.compaction)).toEqual({
        model: { provider: "anthropic", modelId: "claude-sonnet-4-6" },
        thinkingLevel: "off",
      });

      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "models:",
          "  primary:",
          "    provider: anthropic",
          "  compaction:",
          "    provider: openrouter",
          "    id: google/gemini-2.5-flash",
        ].join("\n"),
      );
      const configured = loadConfig(dir, {});
      expect(resolveCompactionModelSelection({}, primary, configured.models.compaction)).toEqual({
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
          configured.models.compaction,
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

  it("resolves channel-neutral voice.stt and migrates legacy channels.telegram.voice per file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-stt-"));
    try {
      const defaults = loadConfig(dir, {});
      expect(defaults.voice.stt.enabled).toBe(true);
      expect(defaults.voice.stt.provider).toBe("auto");
      expect(defaults.voice.stt.allow_cloud_fallback).toBe(false);

      // Base uses voice.stt; a legacy local override still wins over base defaults.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "voice:",
          "  stt:",
          "    provider: auto",
          "    openai_model: gpt-4o-mini-transcribe",
        ].join("\n"),
      );
      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "schema_version: 2",
          "channels:",
          "  telegram:",
          "    enabled: true",
          "    voice:",
          "      provider: deepgram",
          "      allow_cloud_fallback: true",
        ].join("\n"),
      );
      const legacy = loadConfig(dir, {});
      expect(legacy.voice.stt.provider).toBe("deepgram");
      expect(legacy.voice.stt.allow_cloud_fallback).toBe(true);
      expect(legacy.voice.stt.openai_model).toBe("gpt-4o-mini-transcribe");
      expect(legacy.channels.telegram.enabled).toBe(true);
      expect("voice" in legacy.channels.telegram).toBe(false);

      // Within one file, explicit voice.stt keys beat the legacy block; env overrides apply last.
      await writeFile(
        join(dir, "agent.local.yaml"),
        [
          "schema_version: 2",
          "channels:",
          "  telegram:",
          "    voice:",
          "      provider: deepgram",
          "      enabled: false",
          "voice:",
          "  stt:",
          "    provider: elevenlabs",
        ].join("\n"),
      );
      const both = loadConfig(dir, {});
      expect(both.voice.stt.provider).toBe("elevenlabs");
      expect(both.voice.stt.enabled).toBe(false);
      expect(loadConfig(dir, { AGENT_VOICE_PROVIDER: "openai" }).voice.stt.provider).toBe("openai");
      expect(() => loadConfig(dir, { AGENT_VOICE_PROVIDER: "bogus" })).toThrow(
        /AGENT_VOICE_PROVIDER/,
      );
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
          "schema_version: 2",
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
          "schema_version: 2",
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
          "schema_version: 2",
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
          "schema_version: 2",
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

  it("parses inbox source tag rules and rejects invalid or trust-overriding rules", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-cfg-inbox-rules-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "inbox:",
          "  sources:",
          "    work-mac:",
          "      mode: digest",
          "      trust_profile: restricted",
          "      rules:",
          "        - match:",
          "            tags: [agent_done]",
          "          run: review-ready/check",
          "        - match:",
          "            any_tags: [incident, weather_emergency]",
          "          mode: immediate",
          "        - match:",
          "            kind: update",
          "            tags: [bot]",
          "          mode: drop",
        ].join("\n"),
      );
      const cfg = loadConfig(dir, {});
      const rules = cfg.inbox.sources["work-mac"]?.rules ?? [];
      expect(rules).toHaveLength(3);
      expect(rules[0]?.mode).toBe("run");
      expect(rules[0]?.run).toBe("review-ready/check");
      expect(rules[1]?.mode).toBe("immediate");
      expect(rules[2]?.mode).toBe("drop");

      // Fail-closed: empty match rejected.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "inbox:",
          "  sources:",
          "    work-mac:",
          "      rules:",
          "        - match: {}",
          "          mode: drop",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow();

      // Fail-closed: mode: run without run target rejected.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "inbox:",
          "  sources:",
          "    work-mac:",
          "      rules:",
          "        - match:",
          "            tags: [agent_done]",
          "          mode: run",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow();

      // Fail-closed: trust_profile is never allowed inside a tag rule.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "inbox:",
          "  sources:",
          "    work-mac:",
          "      rules:",
          "        - match:",
          "            tags: [agent_done]",
          "          mode: immediate",
          "          trust_profile: standard",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("validates fail-closed per-capability host overrides and policy.labels.sources overrides", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-config-"));
    try {
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "policy:",
          "  labels:",
          "    mode: enforce",
          "    sources:",
          "      mcp:mac-host:calendar_events:",
          "        integrity: trusted",
          "        confidentiality: private",
          "      watch:work-a:",
          "        integrity: trusted",
          "  hosts:",
          "    work-a:",
          "      trust_profile: restricted",
          "      capabilities:",
          "        calendar:",
          "          confidentiality: private",
          "        inbox:",
          "          integrity: untrusted",
          "          confidentiality: restricted",
        ].join("\n"),
      );

      const cfg = loadConfig(dir, {});
      expect(cfg.policy.hosts["work-a"]?.trust_profile).toBe("restricted");
      expect(cfg.policy.hosts["work-a"]?.capabilities?.calendar).toEqual({
        confidentiality: "private",
      });
      expect(cfg.policy.hosts["work-a"]?.capabilities?.inbox).toEqual({
        integrity: "untrusted",
        confidentiality: "restricted",
      });
      expect(cfg.policy.labels.sources?.["mcp:mac-host:calendar_events"]).toEqual({
        integrity: "trusted",
        confidentiality: "private",
      });
      expect(cfg.policy.labels.sources?.["watch:work-a"]).toEqual({
        integrity: "trusted",
      });

      // Rejects unknown capability names (fail-closed).
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "policy:",
          "  hosts:",
          "    work-a:",
          "      trust_profile: restricted",
          "      capabilities:",
          "        calender:",
          "          confidentiality: private",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow();

      // Rejects empty label override objects.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "policy:",
          "  hosts:",
          "    work-a:",
          "      trust_profile: restricted",
          "      capabilities:",
          "        calendar: {}",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow();

      // Rejects invalid integrity/confidentiality values and unknown keys under policy.labels.
      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "policy:",
          "  labels:",
          "    mode: shadow",
          "    sources:",
          "      watch:work-a:",
          "        integrity: maybe",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow();

      await writeFile(
        join(dir, "agent.yaml"),
        [
          "schema_version: 2",
          "policy:",
          "  labels:",
          "    mode: shadow",
          "    unknown_key: true",
        ].join("\n"),
      );
      expect(() => loadConfig(dir, {})).toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("synthesizes accurate OpenRouter metadata and thinking tiers for Gemini Helium and Gemini 4 Neon", () => {
    const emptyCredentials: CredentialStore = {
      read: async () => undefined,
      list: async () => [],
      modify: async (_provider, update) => update(undefined),
      delete: async () => {},
    };
    const models = buildAgentModels(
      emptyCredentials,
      "openrouter",
      { OPENROUTER_API_KEY: "test-key" },
      "google/gemini-helium",
      [{ provider: "openrouter", modelId: "google/gemini-4-neon" }],
    );
    const helium = models.getModel("openrouter", "google/gemini-helium");
    const neon = models.getModel("openrouter", "google/gemini-4-neon");
    expect(helium).toBeDefined();
    expect(neon).toBeDefined();
    if (!helium || !neon) throw new Error("Expected Helium and Neon models to resolve");
    expect(helium.name).toBe("Gemini Helium");
    expect(neon.name).toBe("Gemini 4 Neon");
    expect(getSupportedThinkingLevels(helium)).toEqual([
      "minimal",
      "low",
      "medium",
      "high",
      "xhigh",
    ]);
    expect(getSupportedThinkingLevels(neon)).toEqual(["low", "medium", "high", "xhigh"]);
    expect(helium.cost).toEqual({ input: 1.5, output: 7.5, cacheRead: 0.075, cacheWrite: 0 });
    expect(neon.cost).toEqual({ input: 3.0, output: 15.0, cacheRead: 0.15, cacheWrite: 0 });
  });

  it("validates starter non-developer member template and household Compose network isolation", () => {
    const baseRaw = Bun.YAML.parse(
      readFileSync(resolve(REPO_ROOT, "agent.yaml"), "utf8"),
    ) as Record<string, unknown>;
    const memberTemplateRaw = Bun.YAML.parse(
      readFileSync(resolve(REPO_ROOT, "deploy/member-template/agent.example.yaml"), "utf8"),
    ) as Record<string, unknown>;
    const merged = AgentConfigSchema.parse(deepMerge(baseRaw, memberTemplateRaw));

    expect(merged.schema_version).toBe(2);
    expect(merged.channels.unharness.enabled).toBe(true);
    expect(merged.channels.telegram.enabled).toBe(false);
    expect(merged.channels.tell.enabled).toBe(false);
    expect(merged.budgets.daily_usd).toBeLessThanOrEqual(5);
    expect(merged.budgets.per_turn_usd).toBeLessThanOrEqual(0.5);

    const ext = merged.extensions as Record<string, Record<string, unknown>>;
    expect(ext.herdr?.enabled).toBe(false);
    expect(ext.repos?.enabled).toBe(false);
    expect(ext.github?.enabled).toBe(false);
    expect(ext.homelab?.enabled).toBe(false);
    expect(ext.system?.enabled).toBe(false);
    expect(ext.macos).toMatchObject({
      calendar: false,
      reminders: false,
      contacts: false,
      notes: false,
      mail: false,
      imessage_read: false,
      imessage_send: false,
    });

    const compose = Bun.YAML.parse(
      readFileSync(resolve(REPO_ROOT, "docker-compose.example.yaml"), "utf8"),
    ) as {
      services: Record<
        string,
        {
          networks?: string[];
          volumes?: string[];
          environment?: Record<string, string>;
          profiles?: string[];
        }
      >;
      networks: Record<string, { internal?: boolean }>;
    };

    const memberA = compose.services["agent-member-a"];
    const memberB = compose.services["agent-member-b"];
    expect(memberA).toBeDefined();
    expect(memberB).toBeDefined();

    const netsA = new Set(memberA?.networks ?? []);
    const netsB = new Set(memberB?.networks ?? []);
    const sharedNets = [...netsA].filter((n) => netsB.has(n));
    expect(sharedNets).toEqual([]);

    // Member B must not attach to Member A's compute or browser sidecar networks.
    expect(netsB.has("sandbox")).toBe(false);
    expect(netsB.has("browser_internal")).toBe(false);

    // Distinct state volumes and distinct public origins.
    expect(memberA?.volumes?.some((v) => v.startsWith("agent_member_a_state:"))).toBe(true);
    expect(memberB?.volumes?.some((v) => v.startsWith("agent_member_b_state:"))).toBe(true);
    expect(memberA?.environment?.UNHARNESS_PUBLIC_URL).not.toBe(
      memberB?.environment?.UNHARNESS_PUBLIC_URL,
    );

    // All notify and sidecar networks stay internal-only.
    for (const netName of ["notify_member_a", "notify_member_b", "sandbox", "browser_internal"]) {
      expect(compose.networks[netName]?.internal).toBe(true);
    }

    // Both members have independent dead-man monitors on their respective isolated edge networks.
    const deadmanA = compose.services["deadman-member-a"];
    const deadmanB = compose.services["deadman-member-b"];
    expect(deadmanA?.profiles).toContain("deadman");
    expect(deadmanB?.profiles).toContain("deadman");
    expect(deadmanA?.networks).toEqual(["edge_member_a"]);
    expect(deadmanB?.networks).toEqual(["edge_member_b"]);
  });

  it("validates channels.unharness attention_relay and attention_webhooks fail-closed", () => {
    const defaults = AgentConfigSchema.parse({ schema_version: 2 });
    expect(defaults.channels.unharness.attention_relay).toEqual({
      enabled: false,
      auth_type: "hmac",
      secret_env: "UNHARNESS_ATTENTION_RELAY_SECRET",
      backend_names: {},
    });
    expect(defaults.channels.unharness.attention_webhooks).toEqual([]);

    const valid = AgentConfigSchema.parse({
      schema_version: 2,
      channels: {
        unharness: {
          enabled: true,
          attention_relay: {
            enabled: true,
            auth_type: "bearer",
            secret_env: "HOME_RELAY_TOKEN",
            backend_names: { "household-assistant": "Household Assistant" },
          },
          attention_webhooks: [
            {
              url: "https://agent-a.example.com/usp/v1/attention-relay",
              auth_type: "hmac",
              secret_env: "RELAY_SECRET_A",
              timeout_ms: 4000,
            },
            {
              url: "http://127.0.0.1:4174/usp/v1/attention-relay",
              auth_type: "bearer",
              secret_env: "RELAY_TOKEN_LOCAL",
            },
          ],
        },
      },
    });
    expect(valid.channels.unharness.attention_relay.enabled).toBe(true);
    expect(valid.channels.unharness.attention_webhooks).toHaveLength(2);

    // Plaintext non-loopback HTTP URL rejected.
    expect(() =>
      AgentConfigSchema.parse({
        schema_version: 2,
        channels: {
          unharness: {
            attention_webhooks: [
              {
                url: "http://agent-a.example.com/usp/v1/attention-relay",
                secret_env: "RELAY_SECRET_A",
              },
            ],
          },
        },
      }),
    ).toThrow(/https:\/\//);

    // Embedded credentials in webhook URL rejected.
    expect(() =>
      AgentConfigSchema.parse({
        schema_version: 2,
        channels: {
          unharness: {
            attention_webhooks: [
              {
                url: "https://user:pass@agent-a.example.com/usp/v1/attention-relay",
                secret_env: "RELAY_SECRET_A",
              },
            ],
          },
        },
      }),
    ).toThrow(/credentials/);

    // Invalid env variable name rejected.
    expect(() =>
      AgentConfigSchema.parse({
        schema_version: 2,
        channels: {
          unharness: {
            attention_relay: {
              enabled: true,
              secret_env: "not-a-valid-env",
            },
          },
        },
      }),
    ).toThrow(/secret_env/);
  });
});
