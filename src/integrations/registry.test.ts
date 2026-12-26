import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AgentConfigSchema } from "../config.ts";
import { PolicyGate } from "../policy/gate.ts";
import { buildToolCatalog } from "../tool-groups.ts";
import {
  createIntegrationTools,
  formatIntegrationApproval,
  getIntegrationMutatingToolNames,
  getIntegrationStatusSummary,
  getIntegrationToolGroups,
  INTEGRATIONS,
  runIntegrationDoctorChecks,
} from "./registry.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");

function parseYamlFile(path: string): Record<string, unknown> {
  return Bun.YAML.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

describe("declarative integrations registry parity", () => {
  test("every registered integration has unique id/configKey and appears in agent.yaml, agent.example.yaml, and AgentConfigSchema", () => {
    const agentYaml = parseYamlFile(resolve(REPO_ROOT, "agent.yaml"));
    const exampleYaml = parseYamlFile(resolve(REPO_ROOT, "agent.example.yaml"));
    const parsedConfig = AgentConfigSchema.parse(agentYaml);

    const ids = new Set<string>();
    const configKeys = new Set<string>();

    expect(INTEGRATIONS.length).toBeGreaterThanOrEqual(8);

    const agentExtensions = (agentYaml.extensions ?? {}) as Record<string, unknown>;
    const exampleExtensions = (exampleYaml.extensions ?? {}) as Record<string, unknown>;

    for (const mod of INTEGRATIONS) {
      const key = mod.configKey ?? mod.id;
      expect(ids.has(mod.id)).toBe(false);
      ids.add(mod.id);

      expect(configKeys.has(key)).toBe(false);
      configKeys.add(key);

      expect(Object.hasOwn(agentExtensions, key)).toBe(true);
      expect(Object.hasOwn(exampleExtensions, key)).toBe(true);
      expect(Object.hasOwn(parsedConfig.extensions, key)).toBe(true);
      expect(() => mod.configSchema.parse(exampleExtensions[key])).not.toThrow();

      // Default config parses fail-closed (disabled) with zero tools registered.
      const defaultCfg = mod.configSchema.parse({});
      expect((defaultCfg as { enabled?: boolean }).enabled).toBe(false);
      expect(mod.extension({ config: defaultCfg }).tools ?? []).toEqual([]);
    }
  });

  test("every declared mutatingTool is covered by policy.approve in agent.yaml, formats an approval card, and enforces Tier-2 in PolicyGate", () => {
    const agentYaml = parseYamlFile(resolve(REPO_ROOT, "agent.yaml"));
    const policyApprove = new Set(
      ((agentYaml.policy as { approve?: string[] } | undefined)?.approve ?? []).map(String),
    );
    const defaultParsed = AgentConfigSchema.parse({});
    const defaultApprove = new Set(defaultParsed.policy.approve);

    const mutatingTools = getIntegrationMutatingToolNames();
    expect(mutatingTools.length).toBeGreaterThan(0);

    const db = new Database(":memory:");
    try {
      // Even with policy.approve intentionally empty, PolicyGate must enforce Tier-2 (or deny if unconfigured).
      const gate = new PolicyGate(
        db,
        {
          deny: [],
          approve: [],
        },
        {
          integrations: {
            home_assistant: defaultParsed.extensions.home_assistant,
          },
        },
      );

      for (const toolName of mutatingTools) {
        expect(policyApprove.has(toolName)).toBe(true);
        expect(defaultApprove.has(toolName)).toBe(true);

        const formatted = formatIntegrationApproval(toolName, {});
        expect(formatted).not.toBeNull();
        expect(formatted?.summary.length).toBeGreaterThan(0);
        expect(formatted?.hostBadge.length).toBeGreaterThan(0);

        const decision = gate.evaluate(toolName, {});
        expect(decision.tier).not.toBe("allow");
      }
    } finally {
      db.close();
    }
  });

  test("merges miniflux and linkding into a single reading tool group while keeping separate integration modules", () => {
    const groups = getIntegrationToolGroups();
    const readingGroups = groups.filter((g) => g.id === "reading");
    expect(readingGroups).toHaveLength(1);
    expect(readingGroups[0]?.tools).toEqual([
      "miniflux_entries",
      "miniflux_entry_get",
      "miniflux_feeds",
      "miniflux_entries_status",
      "miniflux_entry_bookmark",
      "miniflux_feed_subscribe",
      "miniflux_feed_manage",
      "linkding_bookmarks",
      "linkding_tags",
      "linkding_bookmark_get",
      "linkding_bookmark_create",
      "linkding_bookmark_update",
      "linkding_bookmark_archive",
      "linkding_bookmark_delete",
      "linkding_bookmarks_batch_update",
    ]);

    const catalog = buildToolCatalog([
      "memory_search",
      "miniflux_entries",
      "miniflux_feeds",
      "linkding_bookmarks",
      "linkding_tags",
      "linkding_bookmark_get",
      "linkding_bookmark_create",
      "linkding_bookmark_update",
      "linkding_bookmark_archive",
      "linkding_bookmarks_batch_update",
    ]);
    expect(catalog.groupById.get("reading")?.tools).toEqual([
      "miniflux_entries",
      "miniflux_feeds",
      "linkding_bookmarks",
      "linkding_tags",
      "linkding_bookmark_get",
      "linkding_bookmark_create",
      "linkding_bookmark_update",
      "linkding_bookmark_archive",
      "linkding_bookmarks_batch_update",
    ]);
  });

  test("registry helpers produce disabled defaults cleanly for tools, doctor checks, and status summaries", async () => {
    const config = AgentConfigSchema.parse({});
    expect(createIntegrationTools({ config: config.extensions })).toEqual([]);
    expect(
      await runIntegrationDoctorChecks({ config: config.extensions, env: {}, rootDir: REPO_ROOT }),
    ).toEqual([]);

    const status = getIntegrationStatusSummary(config.extensions);
    expect(Object.keys(status).sort()).toEqual([
      "github",
      "homeAssistant",
      "homelab",
      "linkding",
      "mealie",
      "media",
      "miniflux",
      "sparkyfitness",
    ]);
  });
});
