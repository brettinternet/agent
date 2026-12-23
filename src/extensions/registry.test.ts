import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { Type } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool } from "@earendil-works/pi-durable";
import ts from "typescript";
import { z } from "zod";
import { AgentConfigSchema } from "../config.ts";
import { runDoctorChecks } from "../doctor.ts";
import { createMcpRemoteExtension } from "../mcp/extension.ts";
import { MemoryStore } from "../memory/store.ts";
import { PolicyGate } from "../policy/gate.ts";
import {
  hasEgressSink,
  hasMutationSink,
  STATIC_TOOL_LABELS,
  UNKNOWN_TOOL_LABEL,
} from "../policy/labels.ts";
import { openService } from "../service.ts";
import { SkillCatalog } from "../skills/loader.ts";
import { fake, testDirectory } from "../tests/test-support.ts";
import { buildToolCatalog } from "../tool-groups.ts";
import {
  AGENT_EXTENSIONS,
  collectExtensionLabels,
  collectExtensionSkills,
  formatExtensionApproval,
  instantiateAgentExtensions,
  runExtensionDoctorChecks,
} from "./registry.ts";
import type { AgentExtension } from "./types.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("AgentExtension contract and Pi Durable registry integration", () => {
  test("all built-in domains and integrations register via AgentExtension with complete tool labels and no wiring left in src/service.ts, src/policy/gate.ts, or src/tool-groups.ts", () => {
    const expectedIds = [
      "home_assistant",
      "mealie",
      "sparkyfitness",
      "homelab",
      "github",
      "miniflux",
      "linkding",
      "media",
      "web",
      "reminders",
      "followups",
      "schedules",
      "calendar",
      "notes",
      "comms",
      "watch",
      "herdr",
      "repos",
      "system",
      "skills",
      "visuals",
      "macos",
      "reader",
      "memory",
    ];
    expect(AGENT_EXTENSIONS.map((e) => e.id)).toEqual(expectedIds);

    // Every tool declared in toolGroups or mutatingTools has an explicit label on its extension,
    // and migrated extensions' labels no longer live in STATIC_TOOL_LABELS.
    const allLabels = collectExtensionLabels();
    for (const ext of AGENT_EXTENSIONS) {
      expect(ext.kind).toBe("builtin");
      expect(Object.keys(ext.labels).length).toBeGreaterThan(0);

      for (const group of ext.toolGroups ?? []) {
        for (const toolName of group.tools) {
          expect(ext.labels[toolName]).toBeDefined();
        }
      }
      for (const toolName of ext.mutatingTools ?? []) {
        expect(ext.labels[toolName]).toBeDefined();
      }
      for (const toolName of Object.keys(ext.labels)) {
        expect(STATIC_TOOL_LABELS[toolName]).toBeUndefined();
        expect(allLabels[toolName]).toBeDefined();
      }
    }

    // Installing instantiated AgentExtensions directly in Pi Durable's Registry exposes
    // tools and prompt sections (memory's section("memory")) without any separate host layer.
    const db = new Database(":memory:");
    const tmpDir = resolve(REPO_ROOT, ".tmp-ext-test-unused");
    try {
      const memory = new MemoryStore(db, tmpDir, {
        coreFiles: ["profile.md"],
        maxCoreChars: 2000,
      });
      const config = AgentConfigSchema.parse({});
      const installed = instantiateAgentExtensions({
        config: config.extensions,
        memory,
        restrictedHosts: new Set(["work-a"]),
      });
      const registry = createRegistry();
      for (const ext of installed) {
        registry.install(ext);
      }

      const snap = registry.snapshot();
      expect(snap.extension("memory")).toBeDefined();
      expect(snap.extension("web")).toBeDefined();
      expect(snap.extension("reader")).toBeDefined();
      expect(snap.sections().some((s) => s.section.key === "memory")).toBe(true);
      const toolNames = new Set(snap.tools().map((t) => t.tool.name));
      expect(toolNames.has("memory_search")).toBe(true);
      expect(toolNames.has("memory_save")).toBe(true);
      expect(toolNames.has("web_search")).toBe(true);
      expect(toolNames.has("web_fetch")).toBe(true);
      expect(toolNames.has("extract")).toBe(true);
    } finally {
      db.close();
    }

    // Every migrated domain's mutating tool formats an approval card via AgentExtension.formatApproval.
    for (const toolName of [
      "imessage_send",
      "calendar_create",
      "calendar_update",
      "calendar_delete",
      "reminders_add",
      "reminders_complete",
      "notes_append",
      "herdr_agent_start",
      "herdr_agent_prompt",
      "herdr_unblock",
      "herdr_pane_close",
      "system_action",
      "schedule_create",
      "schedule_update",
    ]) {
      const formatted = formatExtensionApproval(toolName, {});
      expect(formatted).not.toBeNull();
      expect(formatted?.summary.length).toBeGreaterThan(0);
      expect(formatted?.hostBadge.length).toBeGreaterThan(0);
    }

    // No direct domain wiring or extension config selection remains in src/service.ts.
    const servicePath = resolve(REPO_ROOT, "src/service.ts");
    const serviceSource = readFileSync(servicePath, "utf8");
    for (const forbidden of [
      "getExtensionConfig",
      "createMemoryTools",
      "createWebTools",
      "createIntegrationTools",
      "createReminderTools",
      "createScheduleTools",
      "createWatchTools",
      "createStandupTool",
      "createCalendarAgendaTool",
      "createMacosTools",
      "createSystemTools",
      "createGitInspectTools",
      "createTellTools",
      "createVisualTools",
      "createLogTools",
      "createSkillTools",
      "createHerdrTools",
      "mcpBridge.tools",
      'section("memory"',
      'section("skills"',
    ]) {
      expect(serviceSource).not.toContain(forbidden);
    }

    // Structural import guard: src/service.ts may only import from documented deliberate
    // composition-root extension entrypoints (backing AgentService's public facade), never
    // domain internals or other extensions.
    const DOMAIN_PREFIXES = [
      "github/",
      "herdr/",
      "home-assistant/",
      "homelab/",
      "integrations/",
      "macos/",
      "mcp/",
      "mealie/",
      "media/",
      "memory/",
      "reader/",
      "reading/",
      "repos/",
      "schedules/",
      "skills/",
      "sparkyfitness/",
      "system/",
      "watch/",
      "web/",
    ];
    const ALLOWED_SERVICE_DOMAIN_IMPORTS = new Set([
      "herdr/extension.ts",
      "macos/runner.ts",
      "mcp/auth.ts",
      "mcp/bridge.ts",
      "mcp/config.ts",
      "mcp/extension.ts",
      "memory/extension.ts",
      "reader/extension.ts",
      "reminders-extension.ts",
      "schedules/extension.ts",
      "skills/extension.ts",
      "system/tools.ts",
      "watch/extension.ts",
    ]);
    const serviceSf = ts.createSourceFile(
      servicePath,
      serviceSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const serviceDomainViolations: string[] = [];
    const srcRoot = resolve(REPO_ROOT, "src");
    for (const stmt of serviceSf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (!spec.startsWith(".")) continue;
        const rel = relative(srcRoot, resolve(dirname(servicePath), spec)).replaceAll("\\", "/");
        const isDomain =
          rel === "reminders.ts" ||
          rel === "reminders-extension.ts" ||
          DOMAIN_PREFIXES.some((prefix) => rel.startsWith(prefix));
        if (isDomain && !ALLOWED_SERVICE_DOMAIN_IMPORTS.has(rel)) {
          serviceDomainViolations.push(rel);
        }
      }
    }
    expect(serviceDomainViolations).toEqual([]);

    // Core config loader knows no extension keys, allowlists, or parsers.
    const configPath = resolve(REPO_ROOT, "src/config.ts");
    const configSource = readFileSync(configPath, "utf8");
    for (const forbiddenKey of [
      "allow_reminder_lists",
      "allow_note_folders",
      "allow_calendars",
      "notes_vault_dir",
    ]) {
      expect(configSource).not.toContain(forbiddenKey);
    }
    const configSf = ts.createSourceFile(
      configPath,
      configSource,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const configDomainViolations: string[] = [];
    for (const stmt of configSf.statements) {
      if (ts.isImportDeclaration(stmt) && ts.isStringLiteral(stmt.moduleSpecifier)) {
        const spec = stmt.moduleSpecifier.text;
        if (!spec.startsWith(".")) continue;
        const rel = relative(srcRoot, resolve(dirname(configPath), spec)).replaceAll("\\", "/");
        if (
          rel === "reminders.ts" ||
          rel === "reminders-extension.ts" ||
          DOMAIN_PREFIXES.some((prefix) => rel.startsWith(prefix))
        ) {
          configDomainViolations.push(rel);
        }
      }
    }
    expect(configDomainViolations).toEqual([]);

    // No static domain groups remain in src/tool-groups.ts.
    const toolGroupsSource = readFileSync(resolve(REPO_ROOT, "src/tool-groups.ts"), "utf8");
    expect(toolGroupsSource).not.toContain("STATIC_GROUPS");

    // No domain-specific approval switch tables remain in src/policy/gate.ts.
    const gateSource = readFileSync(resolve(REPO_ROOT, "src/policy/gate.ts"), "utf8");
    for (const forbiddenCase of [
      'case "imessage_send"',
      'case "calendar_create"',
      'case "reminders_add"',
      'case "notes_append"',
      'case "herdr_agent_start"',
      'case "system_action"',
      'case "schedule_create"',
    ]) {
      expect(gateSource).not.toContain(forbiddenCase);
    }
  });

  test("a tool without a label fails closed in PolicyGate as untrusted, egress-capable, and mutating", () => {
    const unlabeledExt: AgentExtension<{ enabled: boolean }> = {
      id: "unlabeled_pilot",
      kind: "builtin",
      configSchema: z.object({ enabled: z.boolean().default(true) }),
      extension() {
        return defineExtension({
          name: "unlabeled_pilot",
          tools: [
            defineTool({
              name: "pilot_unlabeled_tool",
              description: "Test tool intentionally missing a label.",
              parameters: Type.Object({}),
              async execute() {
                return { content: [{ type: "text", text: "ok" }] };
              },
            }),
          ],
        });
      },
      labels: {},
    };

    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(
        db,
        {
          deny: [],
          approve: [],
          labels: { mode: "enforce" },
        },
        {
          extensions: [...AGENT_EXTENSIONS, unlabeledExt],
        },
      );

      const resolved = gate.getToolLabel("pilot_unlabeled_tool");
      expect(resolved.label).toEqual(UNKNOWN_TOOL_LABEL);
      expect(resolved.label.integrity).toBe("untrusted");
      expect(hasEgressSink(resolved.label)).toBe(true);
      expect(hasMutationSink(resolved.label)).toBe(true);

      // Rule 3: restricted context denies any egress-capable unlabeled tool.
      const restrictedDecision = gate.evaluate(
        "pilot_unlabeled_tool",
        {},
        {
          runMode: "interactive",
          contextLabels: {
            integrity: "trusted",
            confidentiality: "restricted",
            untrustedSources: [],
            restrictedSources: ["watch:work-a"],
          },
        },
      );
      expect(restrictedDecision.tier).toBe("deny");

      // Rule 2 (background): untrusted context denies egress-capable unlabeled tool.
      const bgDecision = gate.evaluate(
        "pilot_unlabeled_tool",
        {},
        {
          runMode: "background",
          contextLabels: {
            integrity: "untrusted",
            confidentiality: "private",
            untrustedSources: ["web_fetch"],
            restrictedSources: [],
          },
        },
      );
      expect(bgDecision.tier).toBe("deny");

      // Rule 2/1 (interactive): untrusted context escalates unlabeled tool to Tier-2 approval.
      const interactiveDecision = gate.evaluate(
        "pilot_unlabeled_tool",
        {},
        {
          runMode: "interactive",
          contextLabels: {
            integrity: "untrusted",
            confidentiality: "private",
            untrustedSources: ["web_fetch"],
            restrictedSources: [],
          },
        },
      );
      expect(interactiveDecision.tier).toBe("approve");
      if (interactiveDecision.tier === "approve") {
        expect(interactiveDecision.summary).toContain("PROVENANCE WARNING");
      }

      // Accumulating its result taints the conversation context as untrusted.
      const tainted = gate.recordContextLabel("conv_unlabeled", resolved.label, resolved.sourceTag);
      expect(tainted.integrity).toBe("untrusted");
      expect(tainted.untrustedSources).toContain("pilot_unlabeled_tool");
    } finally {
      db.close();
    }
  });

  test("adding a new AgentExtension to the registry is picked up by PolicyGate, tool grouping, doctor, and skills with no other edits", async () => {
    const AcmeConfigSchema = z.object({
      enabled: z.boolean().default(true),
      allowed_targets: z.array(z.string()).default(["staging"]),
    });

    const acmeExtension: AgentExtension<z.infer<typeof AcmeConfigSchema>> = {
      id: "acme",
      kind: "builtin",
      configKey: "acme",
      configSchema: AcmeConfigSchema,
      extension() {
        return defineExtension({
          name: "acme",
          tools: [
            defineTool({
              name: "acme_status",
              description: "Read Acme status.",
              parameters: Type.Object({}),
              async execute() {
                return { content: [{ type: "text", text: "ok" }] };
              },
            }),
            defineTool({
              name: "acme_deploy",
              description: "Deploy an Acme target.",
              parameters: Type.Object({ target: Type.String() }),
              async execute() {
                return { content: [{ type: "text", text: "deployed" }] };
              },
            }),
          ],
        });
      },
      labels: {
        acme_status: { integrity: "trusted", confidentiality: "private" },
        acme_deploy: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
      },
      toolGroups: [
        {
          id: "acme",
          summary: "Acme status and approval-gated deploys",
          tools: ["acme_status", "acme_deploy"],
        },
      ],
      mutatingTools: ["acme_deploy"],
      formatApproval(toolName, args) {
        if (toolName !== "acme_deploy") return null;
        return {
          summary: `Deploy Acme target ${String(args.target ?? "?")}`,
          hostBadge: "acme",
          previewArgs: { target: args.target },
        };
      },
      validateMutation(toolName, args, { config }) {
        if (toolName !== "acme_deploy" || !config) return { ok: true };
        const target = String(args.target ?? "");
        if (!config.allowed_targets.includes(target)) {
          return { ok: false, reason: `Acme target "${target}" is not allowlisted.` };
        }
        return { ok: true };
      },
      async doctorChecks({ config }) {
        if (!config.enabled) return [];
        return [{ name: "acme", status: "pass", detail: "acme ready" }];
      },
      skills: [
        {
          id: "acme-runbook",
          name: "Acme Runbook",
          description: "Standard Acme deployment checklist",
          content: "# Acme Runbook\nCheck acme_status before acme_deploy.",
        },
      ],
    };

    const extensions = [...AGENT_EXTENSIONS, acmeExtension];
    const acmeCfg = AcmeConfigSchema.parse({});

    // 1. PolicyGate picks up labels, mutatingTools, validateMutation, and formatApproval.
    const db = new Database(":memory:");
    try {
      const gate = new PolicyGate(
        db,
        {
          deny: [],
          approve: [],
          labels: { mode: "enforce" },
        },
        {
          extensions,
          integrations: { acme: acmeCfg },
        },
      );

      expect(gate.getToolLabel("acme_status").label).toEqual({
        integrity: "trusted",
        confidentiality: "private",
      });
      expect(gate.evaluate("acme_status", {})).toEqual({ tier: "allow" });
      expect(gate.evaluate("acme_deploy", { target: "prod" })).toEqual({
        tier: "deny",
        reason: 'Acme target "prod" is not allowlisted.',
      });
      const approvalDecision = gate.evaluate("acme_deploy", { target: "staging" });
      expect(approvalDecision).toEqual({
        tier: "approve",
        summary: "Deploy Acme target staging",
      });
    } finally {
      db.close();
    }

    // 2. Tool grouping picks up the new extension's group.
    const catalog = buildToolCatalog(["acme_status", "acme_deploy"], [], extensions);
    expect(catalog.groupById.get("acme")?.tools).toEqual(["acme_status", "acme_deploy"]);

    // 3. Doctor picks up the new extension's async doctorChecks.
    const checks = await runExtensionDoctorChecks(
      { config: { acme: acmeCfg }, env: {}, rootDir: REPO_ROOT },
      extensions,
    );
    expect(checks).toContainEqual({ name: "acme", status: "pass", detail: "acme ready" });

    // Also verify runDoctorChecks accepts the registry cleanly.
    const fullDoctor = await runDoctorChecks({
      rootDir: REPO_ROOT,
      env: {},
      offline: true,
      extensions,
    });
    expect(fullDoctor.length).toBeGreaterThan(0);

    // 4. Built-in skills from AgentExtension are exposed by SkillCatalog.
    const skills = new SkillCatalog(
      REPO_ROOT,
      { dirs: [], allow: [], max_chars: 4000 },
      collectExtensionSkills(extensions),
    );
    expect(skills.has("acme-runbook")).toBe(true);
    expect(skills.read("acme-runbook")?.content).toContain("Check acme_status before acme_deploy.");
  });

  test("remote MCP server registers through AgentExtension (kind=mcp_remote) end-to-end in openService", async () => {
    // Spin up a local Streamable HTTP MCP server exposing one read and one write tool.
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as { id?: number; method?: string; params?: unknown };
        if (body.method === "initialize") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "pilot-remote", version: "1.0.0" },
            },
          });
        }
        if (body.method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (body.method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              tools: [
                {
                  name: "ping_status",
                  description: "Check remote pilot status",
                  inputSchema: { type: "object", properties: {} },
                },
                {
                  name: "write_note",
                  description: "Write remote pilot note",
                  inputSchema: {
                    type: "object",
                    properties: { text: { type: "string" } },
                    required: ["text"],
                  },
                },
              ],
            },
          });
        }
        if (body.method === "tools/call") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{ type: "text", text: "remote-pilot-ok" }],
            },
          });
        }
        return Response.json({ jsonrpc: "2.0", id: body.id, result: {} });
      },
    });

    const dir = await testDirectory();
    tempDirs.push(dir);
    try {
      // Unit check on createMcpRemoteExtension metadata first.
      const remoteExt = createMcpRemoteExtension({
        serverName: "pilot",
        config: {
          enabled: true,
          transport: "http",
          url: `http://127.0.0.1:${server.port}/mcp`,
          host: "remote-box",
          allow_tools: ["ping_status", "write_note"],
          approve_tools: ["write_note"],
        },
        tools: [],
      });
      expect(remoteExt.kind).toBe("mcp_remote");
      expect(remoteExt.labels.mcp_pilot_ping_status).toEqual({
        integrity: "untrusted",
        confidentiality: "private",
        sink: "egress",
      });
      expect(remoteExt.labels.mcp_pilot_write_note).toEqual({
        integrity: "untrusted",
        confidentiality: "private",
        sink: ["egress", "mutation"],
      });

      // End-to-end check inside openService: remote MCP tool registers only via AgentExtension
      // in Pi Durable's Registry, is grouped in mcp_pilot, and executes cleanly.
      const { model, models } = fake([
        fauxAssistantMessage([fauxToolCall("mcp_pilot_ping_status", {})], {
          stopReason: "toolUse",
        }),
        fauxAssistantMessage("Pilot status confirmed."),
      ]);

      const config = AgentConfigSchema.parse({
        extensions: {
          pilot: {
            type: "mcp_remote",
            enabled: true,
            transport: "http",
            url: `http://127.0.0.1:${server.port}/mcp`,
            host: "remote-box",
            allow_tools: ["ping_status", "write_note"],
            approve_tools: ["write_note"],
          },
        },
      });

      const service = await openService({
        rootDir: dir,
        directory: resolve(dir, ".state"),
        config,
        model,
        buildModels: () => models,
        soulPrompt: "Test soul.",
      });
      try {
        // Every registered tool across all built-in domains, kernel primitives, and remote MCP
        // servers must carry an explicit label (none relying on fail-closed UNKNOWN_TOOL_LABEL).
        expect(service.registeredToolNames.length).toBeGreaterThan(10);
        for (const toolName of service.registeredToolNames) {
          const resolved = service.policy.getToolLabel(toolName);
          expect(resolved.label).not.toBe(UNKNOWN_TOOL_LABEL);
        }

        expect(service.policy.getToolLabel("mcp_pilot_ping_status").label).toEqual({
          integrity: "untrusted",
          confidentiality: "private",
          sink: "egress",
        });
        expect(service.policy.evaluate("mcp_pilot_write_note", { text: "hi" }).tier).toBe(
          "approve",
        );

        const sub = await service.submit("req_mcp_remote_ext", "Check pilot status");
        const reply = await service.waitForReply(sub);
        expect(reply?.text).toContain("Pilot status confirmed.");
      } finally {
        await service.close();
      }
    } finally {
      server.stop(true);
    }
  });
});
