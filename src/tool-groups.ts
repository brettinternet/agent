import { Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";

export interface ToolGroupSpec {
  readonly id: string;
  readonly summary: string;
  readonly tools: readonly string[];
}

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
  "skill_read",
  "enable_tools",
  "telegram_send_visual",
  "run_deep_task",
  "deep_task_status",
]);

const STATIC_GROUPS: ReadonlyArray<{
  readonly id: string;
  readonly summary: string;
  readonly tools: readonly string[];
}> = [
  {
    id: "memory_admin",
    summary: "Save/forget durable memories and read/edit core profile files",
    tools: ["memory_save", "memory_forget", "memory_read_core", "memory_update_core"],
  },
  {
    id: "reminders",
    summary: "List/cancel durable agent follow-ups and complete Apple Reminders",
    tools: ["reminder_list", "reminder_cancel", "reminders_complete"],
  },
  {
    id: "schedules",
    summary: "List, update, pause, resume, delete, or trigger recurring durable schedules",
    tools: [
      "schedule_list",
      "schedule_update",
      "schedule_pause",
      "schedule_resume",
      "schedule_delete",
      "schedule_run_now",
    ],
  },
  {
    id: "calendar",
    summary:
      "List calendars, search/query Apple Calendar events, find free slots, and create/edit/delete events",
    tools: [
      "calendar_list",
      "calendar_events",
      "calendar_search",
      "calendar_free_slots",
      "calendar_create",
      "calendar_update",
      "calendar_delete",
    ],
  },
  {
    id: "notes",
    summary: "Search Apple Notes, read local Markdown vault notes, append to Apple Notes",
    tools: ["notes_search", "notes_read_vault", "notes_append"],
  },
  {
    id: "comms",
    summary: "Search Contacts, read Apple Mail, read or send iMessages",
    tools: ["contacts_search", "mail_list", "mail_read", "imessage_recent", "imessage_send"],
  },
  {
    id: "watch",
    summary: "Inspect local Watch sources, inbox items, and open follow-ups",
    tools: ["watch_sources", "watch_inbox", "watch_followups"],
  },
  {
    id: "herdr",
    summary: "Inspect, open, prompt, watch, or close Herdr workspaces and coding agents",
    tools: [
      "herdr_snapshot",
      "herdr_read",
      "herdr_open",
      "herdr_agent_start",
      "herdr_agent_prompt",
      "herdr_pane_close",
      "herdr_watch",
    ],
  },
  {
    id: "repos",
    summary: "Read-only brokered Git repository inspection inside allowed roots",
    tools: ["git_inspect"],
  },
  {
    id: "home_assistant",
    summary:
      "Read-only Home Assistant state, summary, presence, and history queries (`ha_query`) and Tier-2 approval-gated allowlisted service calls (`ha_call_service`)",
    tools: ["ha_query", "ha_call_service"],
  },
  {
    id: "mealie",
    summary:
      "Search Mealie recipes, read recipe ingredients, inspect upcoming meal plans and shopping lists, and optionally add meal-plan or shopping-list items",
    tools: [
      "mealie_recipes_search",
      "mealie_recipe_get",
      "mealie_mealplans_list",
      "mealie_shopping_lists",
      "mealie_mealplan_add",
      "mealie_shopping_item_add",
    ],
  },
  {
    id: "sparkyfitness",
    summary:
      "Read SparkyFitness nutrition, workout, and goal summaries, and optionally log health entries or workouts with Tier-2 approval",
    tools: [
      "sparkyfitness_nutrition_summary",
      "sparkyfitness_workout_summary",
      "sparkyfitness_goals_summary",
      "sparkyfitness_log_entry",
      "sparkyfitness_log_workout",
    ],
  },
  {
    id: "homelab",
    summary:
      "Strictly read-only homelab infrastructure health probes (`homelab_health`: Docker socket proxy containers/restarts, Scrutiny SMART drives, Restic backup freshness, AdGuard DNS summary)",
    tools: ["homelab_health"],
  },
  {
    id: "github",
    summary:
      "Read-only personal GitHub inspection (repos, issues, PRs, CI checks/workflow runs, notifications) scoped to allowed owners/repos, plus optional Tier-2 approval-gated writes",
    tools: [
      "github_repos_list",
      "github_issues_list",
      "github_prs_list",
      "github_checks_list",
      "github_notifications_list",
      "github_comment_create",
      "github_issue_create",
      "github_issue_edit",
      "github_pr_create",
      "github_pr_edit",
      "github_labels_add",
      "github_reaction_add",
    ],
  },
  {
    id: "reading",
    summary:
      "Read-only self-hosted reading lists: Miniflux RSS feeds/entries (`miniflux_entries`, `miniflux_feeds`) and Linkding saved bookmarks/tags (`linkding_bookmarks`, `linkding_tags`)",
    tools: ["miniflux_entries", "miniflux_feeds", "linkding_bookmarks", "linkding_tags"],
  },
  {
    id: "media",
    summary:
      "Read-only Plex library search and recently added media, Tautulli playback activity/history, Seerr request status/search, and Tier-2 approval-gated Seerr media requests",
    tools: [
      "plex_library_search",
      "plex_recently_added",
      "tautulli_activity",
      "seerr_requests_list",
      "seerr_search",
      "seerr_request_create",
      "seerr_request_modify",
    ],
  },
  {
    id: "system",
    summary:
      "Host health/diagnostics (system_info), gated host controls (system_action), clock, Tell notifications, agent logs",
    tools: [
      "host_time",
      "system_info",
      "system_action",
      "tell_notify",
      "tell_cancel_alert",
      "agent_logs",
    ],
  },
];

function cleanMcpServerId(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_]+/g, "_");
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

  for (const spec of STATIC_GROUPS) {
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
        "Lazy tool groups available via `enable_tools` (or pass to `run_deep_task` `tool_groups`):",
        ...groups.map((g) => `- \`${g.id}\`: ${g.summary}`),
      ];
      return lines.join("\n");
    },
  };
}

export function createEnableToolsTool(catalog: ToolCatalog) {
  return defineTool({
    name: "enable_tools",
    description:
      "Lazy-load one or more additional tool groups into this conversation for immediate use on the next step. Pass group IDs from the lazy tool catalog (e.g. ['comms', 'notes', 'herdr', 'mcp_watch']) or ['all'].",
    parameters: Type.Object(
      {
        groups: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), {
          minItems: 1,
          maxItems: 12,
          description: "Tool group IDs to enable in this thread.",
        }),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args) {
      const { tools, unknown, matchedGroups } = catalog.resolveGroups(args.groups);
      if (tools.length === 0) {
        const available = catalog.groups.map((g) => g.id).join(", ");
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `No matching tool groups found (${unknown.join(", ")}). Available groups: ${available || "none"}.`,
            },
          ],
        };
      }
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              enabled_groups: matchedGroups,
              added_tools: tools,
              ...(unknown.length > 0 ? { unknown_groups: unknown } : {}),
            }),
          },
        ],
        control: {
          addTools: tools,
        },
      };
    },
  });
}
