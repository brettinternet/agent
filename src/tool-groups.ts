import type { Database } from "bun:sqlite";
import { AGENT_EXTENSIONS, getExtensionToolGroups } from "./extensions/registry.ts";
import type { AgentExtension, ToolGroupSpec } from "./extensions/types.ts";

export type { ToolGroupSpec };

const CORE_TOOL_NAMES = new Set([
  "memory_search",
  "history_recall",
  "history_read",
  "calendar_agenda",
  "reminders_list",
  "reminders_add",
  "reminder_schedule",
  "schedule_create",
  "web_search",
  "web_fetch",
  "extract",
  "skill_read",
  "ask_user",
  "propose_plan",
  "create_draft",
  "send_visual",
  "create_handoff",
  "run_deep_task",
  "deep_task_status",
]);

function cleanMcpServerId(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]+/g, "_");
}

export interface ToolGroupSizeStat {
  readonly groupId: string;
  readonly toolCount: number;
  readonly schemaChars: number;
}

export interface ToolSchemaSizeReport {
  readonly totalTools: number;
  readonly totalSchemaChars: number;
  readonly warnThresholdChars: number;
  readonly exceedsThreshold: boolean;
  readonly groups: readonly ToolGroupSizeStat[];
}

export function measureToolSchemaChars(tool: {
  readonly name: string;
  readonly description?: string;
  readonly parameters?: unknown;
}): number {
  let paramsChars = 0;
  if (tool.parameters !== undefined) {
    try {
      paramsChars = JSON.stringify(tool.parameters).length;
    } catch {
      paramsChars = 0;
    }
  }
  return tool.name.length + (tool.description?.length ?? 0) + paramsChars;
}

export function computeToolSchemaSizeReport(
  catalog: ToolCatalog,
  tools: readonly {
    readonly name: string;
    readonly description?: string;
    readonly parameters?: unknown;
  }[],
  warnThresholdChars: number,
): ToolSchemaSizeReport {
  const charsByName = new Map<string, number>();
  for (const tool of tools) {
    charsByName.set(tool.name, measureToolSchemaChars(tool));
  }

  const groups: ToolGroupSizeStat[] = [];
  const counted = new Set<string>();

  const addGroup = (groupId: string, names: readonly string[]) => {
    let toolCount = 0;
    let schemaChars = 0;
    for (const name of names) {
      if (counted.has(name)) continue;
      counted.add(name);
      toolCount += 1;
      schemaChars += charsByName.get(name) ?? name.length;
    }
    if (toolCount > 0) {
      groups.push({ groupId, toolCount, schemaChars });
    }
  };

  addGroup("core", catalog.coreTools);
  for (const group of catalog.groups) {
    addGroup(group.id, group.tools);
  }

  let totalTools = 0;
  let totalSchemaChars = 0;
  for (const g of groups) {
    totalTools += g.toolCount;
    totalSchemaChars += g.schemaChars;
  }

  return {
    totalTools,
    totalSchemaChars,
    warnThresholdChars,
    exceedsThreshold: warnThresholdChars > 0 && totalSchemaChars > warnThresholdChars,
    groups,
  };
}

export function saveToolSchemaSnapshot(
  db: Database,
  report: ToolSchemaSizeReport,
  now = Date.now(),
): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_schema_snapshot (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      report_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  db.prepare(
    `INSERT INTO tool_schema_snapshot (id, report_json, updated_at)
     VALUES (1, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       report_json = excluded.report_json,
       updated_at = excluded.updated_at`,
  ).run(JSON.stringify(report), now);
}

export interface ToolCatalog {
  readonly allTools: readonly string[];
  readonly coreTools: readonly string[];
  readonly groups: readonly ToolGroupSpec[];
  readonly groupById: ReadonlyMap<string, ToolGroupSpec>;
  /** Resolves group IDs (or "all") into unique registered tool names. */
  resolveGroups(
    requested: readonly string[],
    options?: { exclude?: ReadonlySet<string> },
  ): { tools: string[]; unknown: string[]; matchedGroups: string[] };
  /** Renders a compact system-prompt catalog of lazy tool groups. */
  renderCatalogPrompt(): string;
}

export function buildToolCatalog(
  registeredToolNames: readonly string[],
  mcpServerNames: readonly string[] = [],
  extensions: readonly AgentExtension[] = AGENT_EXTENSIONS,
): ToolCatalog {
  const uniqueNames = [...new Set(registeredToolNames)];
  const registeredSet = new Set(uniqueNames);
  const assigned = new Set<string>();
  const groups: ToolGroupSpec[] = [];

  for (const name of uniqueNames) {
    if (CORE_TOOL_NAMES.has(name)) {
      assigned.add(name);
    }
  }

  for (const spec of getExtensionToolGroups(extensions)) {
    const present = spec.tools.filter((name) => registeredSet.has(name));
    if (present.length === 0) continue;
    for (const name of present) assigned.add(name);
    groups.push({ id: spec.id, summary: spec.summary, tools: present });
  }

  // Group MCP tools per configured server (longest cleaned prefix first to avoid ambiguity).
  const cleanedServers = [...new Set(mcpServerNames.map(cleanMcpServerId))].sort(
    (a, b) => b.length - a.length,
  );
  const mcpByGroup = new Map<string, string[]>();
  for (const name of uniqueNames) {
    if (assigned.has(name) || !name.startsWith("mcp_")) continue;
    let groupId: string | null = null;
    for (const serverId of cleanedServers) {
      if (name.startsWith(`mcp_${serverId}_`)) {
        groupId = `mcp_${serverId}`;
        break;
      }
    }
    if (!groupId) {
      const rest = name.slice(4);
      const sep = rest.indexOf("_");
      groupId = sep > 0 ? `mcp_${rest.slice(0, sep)}` : "mcp";
    }
    assigned.add(name);
    const list = mcpByGroup.get(groupId) ?? [];
    list.push(name);
    mcpByGroup.set(groupId, list);
  }

  for (const [groupId, tools] of mcpByGroup) {
    const prefix = `${groupId}_`;
    const suffixes = tools.map((t) => (t.startsWith(prefix) ? t.slice(prefix.length) : t));
    const preview =
      suffixes.length <= 6
        ? suffixes.join(", ")
        : `${suffixes.slice(0, 6).join(", ")} (+${suffixes.length - 6} more)`;
    groups.push({
      id: groupId,
      summary: `MCP server \`${groupId.replace(/^mcp_/, "")}\` tools: ${preview}`,
      tools,
    });
  }

  // Any remaining custom/unknown tool stays in core so nothing is ever silently hidden.
  const coreTools = uniqueNames.filter((name) => CORE_TOOL_NAMES.has(name) || !assigned.has(name));
  const groupById = new Map(groups.map((g) => [g.id, g]));

  return {
    allTools: uniqueNames,
    coreTools,
    groups,
    groupById,
    resolveGroups(requested, options) {
      const exclude = options?.exclude;
      const includeAll =
        requested.length === 0 || requested.some((g) => g.trim().toLowerCase() === "all");
      if (includeAll) {
        return {
          tools: uniqueNames.filter((name) => !exclude?.has(name)),
          unknown: [],
          matchedGroups: groups.map((g) => g.id),
        };
      }

      const resolved = new Set<string>();
      const unknown: string[] = [];
      const matchedGroups: string[] = [];
      for (const raw of requested) {
        const key = raw.trim().toLowerCase();
        if (!key) continue;
        if (key === "core") {
          for (const name of coreTools) {
            if (!exclude?.has(name)) resolved.add(name);
          }
          matchedGroups.push("core");
          continue;
        }
        const group = groupById.get(key);
        if (group) {
          matchedGroups.push(group.id);
          for (const name of group.tools) {
            if (!exclude?.has(name)) resolved.add(name);
          }
          continue;
        }
        // Also allow passing an exact tool name directly for ergonomics.
        if (registeredSet.has(key) && !exclude?.has(key)) {
          resolved.add(key);
          continue;
        }
        unknown.push(raw);
      }

      return {
        tools: [...resolved],
        unknown,
        matchedGroups: [...new Set(matchedGroups)],
      };
    },
    renderCatalogPrompt() {
      if (groups.length === 0) return "";
      const lines = [
        "Tool groups available for `run_deep_task` / `schedule_create` / `schedule_update` `tool_groups`:",
        ...groups.map((g) => `- \`${g.id}\`: ${g.summary}`),
      ];
      return lines.join("\n");
    },
  };
}
