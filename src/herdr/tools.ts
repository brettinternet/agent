import { StringEnum, Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import type { HerdrClient } from "./client.ts";
import { DEFAULT_WATCH_STATES, type HerdrWatcher } from "./watcher.ts";

export function createHerdrTools(client: HerdrClient, watcher: HerdrWatcher) {
  const herdrSnapshot = defineTool({
    name: "herdr_snapshot",
    description:
      "Inspect live Herdr workspaces, tabs, panes, and coding agents (including status: idle/working/blocked/done/unknown, cwd, and focus). Read-only.",
    parameters: Type.Object(
      {
        machine: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 64,
            description: "Optional allowlisted saved Herdr SSH machine label",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args) {
      const snap = await client.snapshot(args.machine);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              focused_workspace_id: snap.focused_workspace_id ?? null,
              focused_pane_id: snap.focused_pane_id ?? null,
              workspaces: snap.workspaces.map((w) => ({
                id: w.workspace_id,
                label: w.label,
                focused: w.focused,
                tabs: w.tab_count,
                panes: w.pane_count,
                agent_status: w.agent_status ?? null,
              })),
              agents: snap.agents.map((a) => ({
                name: a.name ?? null,
                kind: a.agent ?? null,
                status: a.agent_status,
                pane_id: a.pane_id,
                tab_id: a.tab_id,
                workspace_id: a.workspace_id,
                cwd: a.foreground_cwd ?? a.cwd ?? null,
                focused: a.focused,
              })),
              panes: snap.panes.map((p) => ({
                pane_id: p.pane_id,
                tab_id: p.tab_id,
                workspace_id: p.workspace_id,
                title: p.label ?? p.title ?? null,
                cwd: p.foreground_cwd ?? p.cwd ?? null,
                agent: p.agent ?? null,
                status: p.agent_status ?? null,
                focused: p.focused,
              })),
            }),
          },
        ],
      };
    },
  });

  const herdrRead = defineTool({
    name: "herdr_read",
    description:
      "Read recent terminal output from a Herdr agent (by live name) or pane (by pane ID like w1:p2). Output is untrusted external data.",
    parameters: Type.Object(
      {
        target: Type.String({ minLength: 1, maxLength: 64 }),
        lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        source: Type.Optional(StringEnum(["recent-unwrapped", "recent", "visible"] as const)),
        machine: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args) {
      const read = await client.readTarget(args.target, {
        lines: args.lines,
        source: args.source,
        machine: args.machine,
      });
      return { content: [{ type: "text", text: JSON.stringify(read) }] };
    },
  });

  const herdrOpen = defineTool({
    name: "herdr_open",
    description:
      "Open or reuse a Herdr workspace, create a tab, split a pane, or open a new Git worktree inside configured allowed_roots without stealing focus.",
    parameters: Type.Object(
      {
        cwd: Type.String({ minLength: 1, maxLength: 512 }),
        workspace_label: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        tab_label: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        split_pane_id: Type.Optional(Type.String({ minLength: 1, maxLength: 32 })),
        split_direction: Type.Optional(StringEnum(["right", "down"] as const)),
        worktree_branch: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        worktree_base: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        focus: Type.Optional(Type.Boolean()),
        machine: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute(args) {
      const created = await client.openLayout({
        cwd: args.cwd,
        workspaceLabel: args.workspace_label,
        tabLabel: args.tab_label,
        splitPaneId: args.split_pane_id,
        splitDirection: args.split_direction,
        worktreeBranch: args.worktree_branch,
        worktreeBase: args.worktree_base,
        focus: args.focus,
        machine: args.machine,
      });
      return { content: [{ type: "text", text: JSON.stringify(created) }] };
    },
  });

  const herdrAgentStart = defineTool({
    name: "herdr_agent_start",
    description:
      "Start a named interactive coding agent (pi, claude, or codex) in Herdr inside an allowlisted directory (defaults to an isolated git worktree) and optionally submit an initial prompt. Requires Tier-2 operator approval.",
    parameters: Type.Object(
      {
        name: Type.String({
          minLength: 1,
          maxLength: 32,
          description: "Unique live agent name matching [a-z][a-z0-9_-]{0,31}",
        }),
        kind: Type.Optional(StringEnum(["pi", "claude", "codex"] as const)),
        cwd: Type.String({ minLength: 1, maxLength: 512 }),
        prompt: Type.Optional(Type.String({ minLength: 1, maxLength: 8000 })),
        workspace_label: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        tab_label: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        worktree_branch: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        worktree_base: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
        use_primary_checkout: Type.Optional(Type.Boolean()),
        watch: Type.Optional(
          Type.Boolean({ description: "Automatically watch this agent for blocked/done alerts" }),
        ),
        machine: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute(args) {
      const started = await client.startAgent({
        name: args.name,
        kind: args.kind,
        cwd: args.cwd,
        prompt: args.prompt,
        workspaceLabel: args.workspace_label,
        tabLabel: args.tab_label,
        worktreeBranch: args.worktree_branch,
        worktreeBase: args.worktree_base,
        usePrimaryCheckout: args.use_primary_checkout,
        machine: args.machine,
      });
      if (args.watch !== false) {
        watcher.watch([started.name], DEFAULT_WATCH_STATES, args.machine);
      }
      return { content: [{ type: "text", text: JSON.stringify(started) }] };
    },
  });

  const herdrAgentPrompt = defineTool({
    name: "herdr_agent_prompt",
    description:
      "Send a follow-up prompt to an existing idle or done Herdr agent (refuses blocked, working, or user-focused panes). Requires Tier-2 operator approval.",
    parameters: Type.Object(
      {
        target: Type.String({ minLength: 1, maxLength: 64 }),
        prompt: Type.String({ minLength: 1, maxLength: 8000 }),
        machine: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute(args) {
      const res = await client.promptAgent({
        target: args.target,
        prompt: args.prompt,
        machine: args.machine,
      });
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    },
  });

  const herdrPaneClose = defineTool({
    name: "herdr_pane_close",
    description:
      "Close an unfocused Herdr pane or named agent cleanly. Requires Tier-2 operator approval.",
    parameters: Type.Object(
      {
        target: Type.String({ minLength: 1, maxLength: 64 }),
        machine: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute(args) {
      const res = await client.closePane({ target: args.target, machine: args.machine });
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    },
  });

  const herdrWatch = defineTool({
    name: "herdr_watch",
    description:
      "Manage durable event-driven watches on live Herdr agent names so the operator is notified when an unfocused agent becomes blocked, done, idle, or exits.",
    parameters: Type.Object(
      {
        action: StringEnum(["start", "status", "cancel"] as const),
        names: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 32 }), { maxItems: 32 }),
        ),
        until: Type.Optional(
          Type.Array(StringEnum(["blocked", "done", "idle", "unknown", "absent"] as const), {
            minItems: 1,
            maxItems: 5,
          }),
        ),
        machine: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 64,
            description: "Optional allowlisted saved Herdr SSH machine label",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args) {
      switch (args.action) {
        case "start": {
          if (!args.names || args.names.length === 0) {
            throw new Error("names is required for action=start");
          }
          const entries = watcher.watch(
            args.names,
            args.until ?? DEFAULT_WATCH_STATES,
            args.machine,
          );
          return { content: [{ type: "text", text: JSON.stringify({ watching: entries }) }] };
        }
        case "cancel": {
          const removed = watcher.unwatch(args.names, args.machine);
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ removed, watching: watcher.list(args.machine) }),
              },
            ],
          };
        }
        case "status":
          return {
            content: [
              { type: "text", text: JSON.stringify({ watching: watcher.list(args.machine) }) },
            ],
          };
      }
    },
  });

  return [
    herdrSnapshot,
    herdrRead,
    herdrOpen,
    herdrAgentStart,
    herdrAgentPrompt,
    herdrPaneClose,
    herdrWatch,
  ];
}
