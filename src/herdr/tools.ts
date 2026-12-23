import { StringEnum, Type } from "@earendil-works/pi-ai";
import { defineTool } from "@earendil-works/pi-durable";
import type { HerdrClient } from "./client.ts";
import { DEFAULT_WATCH_STATES, type HerdrWatcher } from "./watcher.ts";

export function createHerdrTools(client: HerdrClient, watcher: HerdrWatcher) {
  const herdrSnapshot = defineTool({
    name: "herdr_snapshot",
    description:
      "Inspect live Herdr / herdr-core workspaces, tabs, panes/terminals, and coding agents (including status: idle/working/blocked/done/error/unknown, cwd, focus, and runtime). Read-only.",
    parameters: Type.Object(
      {
        machine: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 64,
            description: "Optional allowlisted saved Herdr / herdr-core machine label",
          }),
        ),
        runtime: Type.Optional(
          StringEnum(["herdr", "herdr-core"] as const, {
            description: "Optional runtime selector when both herdr and herdr-core are enabled",
          }),
        ),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args) {
      const snap = await client.snapshot(args.machine, args.runtime);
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
                ...(w.runtime ? { runtime: w.runtime } : {}),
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
                ...(a.runtime ? { runtime: a.runtime } : {}),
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
                ...(p.runtime ? { runtime: p.runtime } : {}),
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
      "Read recent terminal output from a Herdr / herdr-core agent (by live name), pane ID (w1:p2), or herdr-core terminal address (t7 or machine/t7). Output is untrusted external data.",
    parameters: Type.Object(
      {
        target: Type.String({ minLength: 1, maxLength: 96 }),
        lines: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
        source: Type.Optional(StringEnum(["recent-unwrapped", "recent", "visible"] as const)),
        machine: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        runtime: Type.Optional(StringEnum(["herdr", "herdr-core"] as const)),
      },
      { additionalProperties: false },
    ),
    replay: "safe",
    async execute(args) {
      const read = await client.readTarget(args.target, {
        lines: args.lines,
        source: args.source,
        machine: args.machine,
        runtime: args.runtime,
      });
      return { content: [{ type: "text", text: JSON.stringify(read) }] };
    },
  });

  const herdrOpen = defineTool({
    name: "herdr_open",
    description:
      "Open or reuse a Herdr workspace/tab/pane/worktree or start a herdr-core terminal inside configured allowed_roots without stealing focus.",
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
        runtime: Type.Optional(StringEnum(["herdr", "herdr-core"] as const)),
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
        runtime: args.runtime,
      });
      return { content: [{ type: "text", text: JSON.stringify(created) }] };
    },
  });

  const herdrAgentStart = defineTool({
    name: "herdr_agent_start",
    description:
      "Start a named interactive coding agent (pi, claude, or codex) in Herdr or herdr-core inside an allowlisted directory (defaults to an isolated git worktree) and optionally submit an initial prompt. Requires Tier-2 operator approval.",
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
        runtime: Type.Optional(StringEnum(["herdr", "herdr-core"] as const)),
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
        runtime: args.runtime,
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
      "Send a follow-up prompt to an existing idle or done Herdr / herdr-core agent (refuses blocked, working, errored, or user-focused panes). Requires Tier-2 operator approval.",
    parameters: Type.Object(
      {
        target: Type.String({ minLength: 1, maxLength: 96 }),
        prompt: Type.String({ minLength: 1, maxLength: 8000 }),
        machine: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        runtime: Type.Optional(StringEnum(["herdr", "herdr-core"] as const)),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute(args) {
      const res = await client.promptAgent({
        target: args.target,
        prompt: args.prompt,
        machine: args.machine,
        runtime: args.runtime,
      });
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    },
  });

  const herdrUnblock = defineTool({
    name: "herdr_unblock",
    description:
      "Safely unblock a blocked herdr-core pi, claude, or codex terminal by sending named keys or text after verifying exact CAS preconditions (status=blocked, expected_status_ms, expected_turn, unfocused, non-auth). Always requires Tier-2 operator approval.",
    parameters: Type.Object(
      {
        target: Type.String({
          minLength: 1,
          maxLength: 96,
          description: "herdr-core terminal address (t7, machine/t7) or live agent name",
        }),
        expected_status_ms: Type.Integer({
          minimum: 0,
          description: "Exact status_ms from the blocked event/snapshot for TOCTOU CAS check",
        }),
        expected_turn: Type.Integer({
          minimum: 0,
          description: "Exact turn counter from the blocked event/snapshot for TOCTOU CAS check",
        }),
        keys: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 24 }), {
            minItems: 1,
            maxItems: 16,
            description:
              "Named keys to press (e.g. ['y', 'enter'] or ['1', 'enter']). Mutually exclusive with text.",
          }),
        ),
        text: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 4000,
            description:
              "Text to paste and submit with Enter via terminal.send(force: true). Mutually exclusive with keys.",
          }),
        ),
        machine: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        runtime: Type.Optional(StringEnum(["herdr-core"] as const)),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute(args) {
      const res = await client.unblockAgent({
        target: args.target,
        expectedStatusMs: args.expected_status_ms,
        expectedTurn: args.expected_turn,
        keys: args.keys,
        text: args.text,
        machine: args.machine,
        runtime: args.runtime,
      });
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    },
  });

  const herdrPaneClose = defineTool({
    name: "herdr_pane_close",
    description:
      "Close an unfocused Herdr pane, herdr-core terminal, or named agent cleanly. Requires Tier-2 operator approval.",
    parameters: Type.Object(
      {
        target: Type.String({ minLength: 1, maxLength: 96 }),
        machine: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
        runtime: Type.Optional(StringEnum(["herdr", "herdr-core"] as const)),
      },
      { additionalProperties: false },
    ),
    replay: "unsafe",
    async execute(args) {
      const res = await client.closePane({
        target: args.target,
        machine: args.machine,
        runtime: args.runtime,
      });
      return { content: [{ type: "text", text: JSON.stringify(res) }] };
    },
  });

  const herdrWatch = defineTool({
    name: "herdr_watch",
    description:
      "Manage durable event-driven watches on live Herdr agent names or herdr-core terminal addresses so the operator is notified when an unfocused agent becomes blocked, done, idle, error, or exits.",
    parameters: Type.Object(
      {
        action: StringEnum(["start", "status", "cancel"] as const),
        names: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: 96 }), { maxItems: 32 }),
        ),
        until: Type.Optional(
          Type.Array(
            StringEnum(["blocked", "done", "idle", "error", "unknown", "absent"] as const),
            {
              minItems: 1,
              maxItems: 6,
            },
          ),
        ),
        machine: Type.Optional(
          Type.String({
            minLength: 1,
            maxLength: 64,
            description: "Optional allowlisted saved Herdr / herdr-core machine label",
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
    herdrUnblock,
    herdrPaneClose,
    herdrWatch,
  ];
}
