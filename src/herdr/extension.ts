import type { Database } from "bun:sqlite";
import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import { type FleetAttentionConfig, resolveHostTrustProfile } from "../config.ts";
import type { TrustProfile } from "../config-primitives.ts";
import type {
  AgentExtension,
  ApprovalFormatting,
  DoctorCheck,
  FormatApprovalOptions,
  MutationValidation,
} from "../extensions/types.ts";
import { redactInboxText } from "../inbox/store.ts";
import { trimApprovalText } from "../integrations/helpers.ts";
import type { CommandRunner } from "../macos/runner.ts";
import { type McpBridgeHandle, normalizeMcpToolName } from "../mcp/bridge.ts";
import { ClaudeApprovalBroker } from "./approval-broker.ts";
import { AutopilotApprovals } from "./approval-rules.ts";
import { FleetAttention } from "./attention.ts";
import { ReturnBrief } from "./brief.ts";
import { HerdrClient, parseTargetMachine } from "./client.ts";
import { createFleet, createFleetTool, type Fleet, resolveFleetSources } from "./fleet.ts";
import type { HostTool } from "./keepalive.ts";
import { RunReporter } from "./run-report.ts";
import {
  createRuns,
  formatKeepalive,
  RunStore,
  type Runs,
  type RunsOptions,
  START_TOOL,
} from "./runs.ts";
import { createHerdrTools } from "./tools.ts";
import { HerdrWatcher, type WatchAlertHandler } from "./watcher.ts";

export type { Fleet, HerdrClient, HerdrWatcher, HostTool, Runs, WatchAlertHandler };
export { AutopilotApprovals, ClaudeApprovalBroker, ReturnBrief, RunReporter, RunStore };

const HERDR_MACHINE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const HerdrTrustProfileSchema = z.enum(["standard", "restricted"]);

export const HerdrConfigSchema = z.object({
  enabled: z.boolean().default(false),
  session: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/)
    .default("default"),
  socket: z.string().min(1).max(512).optional(),
  allowed_machines: z.array(z.string().min(1).max(64)).default([]),
  machine_trust_profiles: z
    .record(
      z.string().regex(HERDR_MACHINE_RE, "invalid Herdr machine label"),
      HerdrTrustProfileSchema,
    )
    .default({}),
  restricted_read_roots: z
    .record(
      z.string().regex(HERDR_MACHINE_RE, "invalid Herdr machine label"),
      z
        .array(
          z
            .string()
            .min(1)
            .max(256)
            .regex(
              /^(?:~\/|\/)[^\0]*$/,
              "restricted_read_roots entry must be an absolute or ~/ path",
            )
            .refine((p) => !p.includes(".."), "restricted_read_roots entry must not contain '..'"),
        )
        .max(32),
    )
    .default({}),
  allowed_roots: z.array(z.string().min(1)).default([]),
  allowed_kinds: z.array(z.enum(["pi", "claude", "codex"])).default(["pi", "claude", "codex"]),
  default_kind: z.enum(["pi", "claude", "codex"]).default("pi"),
  default_worktree: z.boolean().default(true),
  ignore_focused: z.boolean().default(true),
  auto_watch_blocked: z.boolean().default(false),
  auto_watch_done: z.boolean().default(false),
  auto_watch_dwell_seconds: z.number().int().min(0).max(3_600).default(60),
  auto_watch_done_min_working_seconds: z.number().int().min(0).max(86_400).default(300),
});

export type HerdrConfig = z.infer<typeof HerdrConfigSchema>;

export interface HerdrRuntime {
  readonly client: HerdrClient;
  readonly watcher: HerdrWatcher;
}

export function createHerdrRuntime(
  extensionsConfig: Record<string, unknown>,
  options: {
    readonly appDb: Database;
    readonly runner?: CommandRunner;
    readonly hostTrustProfiles?: ReadonlyMap<string, TrustProfile>;
    readonly onAlert?: WatchAlertHandler;
  },
): HerdrRuntime | null {
  const config = (extensionsConfig.herdr as HerdrConfig | undefined) ?? HerdrConfigSchema.parse({});
  if (!config.enabled) return null;
  const client = new HerdrClient(config, options.runner, {
    hostTrustProfiles: options.hostTrustProfiles,
  });
  const watcher = new HerdrWatcher(options.appDb, client, {
    ignoreFocused: config.ignore_focused,
    autoWatchBlocked: config.auto_watch_blocked,
    autoWatchDone: config.auto_watch_done,
    autoWatchDwellMs: config.auto_watch_dwell_seconds * 1000,
    autoWatchDoneMinWorkingMs: config.auto_watch_done_min_working_seconds * 1000,
    onAlert: options.onAlert,
  });
  return { client, watcher };
}

/** Fleet over the in-process Herdr hosts and bridged `herdr_snapshot` servers; null without hosts. */
export function createHerdrFleet(
  extensionsConfig: Record<string, unknown>,
  options: Omit<Parameters<typeof resolveFleetSources>[0], "herdr"> & {
    readonly herdr: HerdrRuntime | null;
    readonly attention?: { readonly db: Database; readonly config: FleetAttentionConfig };
  },
): Fleet | null {
  const config = (extensionsConfig.herdr as HerdrConfig | undefined) ?? HerdrConfigSchema.parse({});
  const { attention, ...sourceOptions } = options;
  return createFleet(
    resolveFleetSources({
      ...sourceOptions,
      herdr: options.herdr
        ? { client: options.herdr.client, machines: config.allowed_machines }
        : null,
    }),
    {
      attention: attention
        ? new FleetAttention(attention.db, attention.config, {
            doneMinWorkingSeconds: config.auto_watch_done_min_working_seconds,
          })
        : undefined,
    },
  );
}

export interface HostToolSources {
  readonly herdr: HerdrRuntime | null;
  readonly mcpBridge: Pick<McpBridgeHandle, "hasTool">;
  readonly servers: Readonly<Record<string, unknown>>;
}

/**
 * Resolves a fleet host's tool: an in-process Herdr tool on `local` or an allowed machine
 * (with `machine`), or the bridged server's tool. Null when the host does not expose it.
 */
export function resolveHostTool(
  extensionsConfig: Record<string, unknown>,
  sources: HostToolSources,
  host: string,
  rawTool: string,
): HostTool | null {
  const config = (extensionsConfig.herdr as HerdrConfig | undefined) ?? HerdrConfigSchema.parse({});
  const wanted = host.trim().toLowerCase();
  if (sources.herdr && rawTool.startsWith("herdr_")) {
    if (wanted === "local") return { toolName: rawTool };
    const machine = config.allowed_machines.find((m) => m.toLowerCase() === wanted);
    if (machine) return { toolName: rawTool, machine };
  }
  const server = Object.keys(sources.servers).find((s) => s.toLowerCase() === wanted);
  return server && sources.mcpBridge.hasTool(server, rawTool)
    ? { toolName: normalizeMcpToolName(server, rawTool) }
    : null;
}

/**
 * Run operations over fleet hosts. Templates resolve their host to the in-process
 * `herdr_agent_start` (`local` or an allowed machine) or a bridged server's.
 */
export function createHerdrRuns(
  extensionsConfig: Record<string, unknown>,
  options: Omit<RunsOptions, "startToolFor"> & HostToolSources,
): Runs {
  return createRuns({
    ...options,
    startToolFor: (host) => resolveHostTool(extensionsConfig, options, host, START_TOOL),
  });
}

function formatHerdrApproval(
  toolName: string,
  args: Record<string, unknown>,
  options?: FormatApprovalOptions,
): ApprovalFormatting | null {
  const explicitMachine =
    typeof args.machine === "string" && args.machine.trim() ? args.machine.trim() : "";
  const machine = explicitMachine || parseTargetMachine(args.target) || "local";
  const warnings =
    machine !== "local" && options?.restrictedHosts?.has(machine.toLowerCase())
      ? ["RESTRICTED"]
      : undefined;

  switch (toolName) {
    case "herdr_open": {
      const space =
        typeof args.workspace_label === "string" && args.workspace_label.trim()
          ? args.workspace_label.trim()
          : "?";
      const tab =
        typeof args.tab_label === "string" && args.tab_label.trim() ? args.tab_label.trim() : "?";
      const wt =
        typeof args.worktree_branch === "string" && args.worktree_branch.trim()
          ? ` (worktree ${args.worktree_branch.trim()})`
          : "";
      return {
        summary: `Open Herdr pane in ${String(args.cwd ?? "?")}${wt} [${space}/${tab}]`,
        title: `Open Herdr pane in ${trimApprovalText(`${space}/${tab}`, 48)}`,
        hostBadge: machine,
        ...(warnings ? { warnings } : {}),
        previewArgs: {
          machine: machine === "local" ? undefined : machine,
          cwd: args.cwd,
          workspace_label: args.workspace_label,
          tab_label: args.tab_label,
          ...(args.worktree_branch !== undefined ? { worktree_branch: args.worktree_branch } : {}),
        },
      };
    }
    case "herdr_agent_start": {
      const wt =
        args.use_primary_checkout === true
          ? "primary checkout"
          : `worktree ${String(args.worktree_branch ?? `agent/${String(args.name ?? "?")}`)}`;
      const worktree =
        args.use_primary_checkout === true
          ? "primary checkout"
          : String(args.worktree_branch ?? `agent/${String(args.name ?? "?")}`);
      const space =
        typeof args.workspace_label === "string" && args.workspace_label.trim()
          ? args.workspace_label.trim()
          : "";
      const tab =
        typeof args.tab_label === "string" && args.tab_label.trim() ? args.tab_label.trim() : "";
      const placement = space && tab ? ` in ${space}/${tab}` : "";
      const promptPreview = args.prompt ? ` — "${String(args.prompt).slice(0, 140)}"` : "";
      const labels =
        typeof args.labels === "object" && args.labels !== null
          ? Object.entries(args.labels as Record<string, unknown>)
              .map(([key, value]) => `${key}=${trimApprovalText(String(value), 64)}`)
              .join(" ")
          : "";
      const labelsPreview = labels ? ` [${labels}]` : "";
      const keepalive = formatKeepalive(args.keepalive);
      const keepalivePreview = keepalive ? ` · ${keepalive}` : "";
      return {
        summary: `Start Herdr ${String(args.kind ?? "pi")} agent "${String(args.name ?? "?")}" in ${String(args.cwd ?? "?")} (${wt})${placement}${labelsPreview}${keepalivePreview}${promptPreview}`,
        title: `Start Herdr ${String(args.kind ?? "pi")} agent "${trimApprovalText(String(args.name ?? "?"), 48)}"`,
        hostBadge: machine,
        ...(warnings ? { warnings } : {}),
        previewArgs: {
          name: args.name,
          kind: args.kind ?? "pi",
          machine: machine === "local" ? undefined : machine,
          cwd: args.cwd,
          workspace_label: args.workspace_label,
          tab_label: args.tab_label,
          worktree,
          labels: args.labels,
          ...(args.keepalive !== undefined ? { keepalive: args.keepalive } : {}),
          prompt: args.prompt,
        },
      };
    }
    case "herdr_agent_prompt":
      return {
        summary: `Prompt Herdr agent "${String(args.target ?? "?")}"${args.prompt ? `: "${String(args.prompt).slice(0, 160)}"` : ""}`,
        title: `Prompt Herdr agent "${trimApprovalText(String(args.target ?? "?"), 48)}"`,
        hostBadge: machine,
        ...(warnings ? { warnings } : {}),
        previewArgs: {
          target: args.target,
          machine: machine === "local" ? undefined : machine,
          prompt: args.prompt,
        },
      };
    case "herdr_unblock": {
      const targetStr = String(args.target ?? "?");
      const keysArr = Array.isArray(args.keys)
        ? args.keys.filter((k): k is string => typeof k === "string")
        : [];
      const rawText = typeof args.text === "string" ? args.text : "";
      const redactedText = rawText ? redactInboxText(rawText) : "";
      const responseDesc =
        keysArr.length > 0
          ? `keys [${keysArr.join(", ")}]`
          : redactedText
            ? `text "${redactedText.slice(0, 140)}"`
            : "response";
      const isRestricted = Boolean(warnings?.includes("RESTRICTED"));
      const sourceTag = `herdr:${machine}`;
      return {
        summary: `Unblock Herdr agent "${targetStr}" with ${responseDesc} (turn=${String(args.expected_turn ?? "?")}, status_ms=${String(args.expected_status_ms ?? "?")})`,
        title: `Unblock Herdr agent "${trimApprovalText(targetStr, 48)}"`,
        hostBadge: machine,
        ...(warnings ? { warnings } : {}),
        provenance: {
          integrity: "untrusted",
          confidentiality: isRestricted ? "restricted" : "private",
          sources: [sourceTag],
        },
        previewArgs: {
          target: args.target,
          machine: machine === "local" ? undefined : machine,
          expected_status_ms: args.expected_status_ms,
          expected_turn: args.expected_turn,
          ...(keysArr.length > 0 ? { keys: keysArr } : {}),
          ...(redactedText ? { text: redactedText.slice(0, 200) } : {}),
        },
      };
    }
    case "herdr_pane_close":
      return {
        summary: `Close Herdr pane/agent "${String(args.target ?? "?")}"`,
        title: `Close Herdr pane/agent "${trimApprovalText(String(args.target ?? "?"), 48)}"`,
        hostBadge: machine,
        ...(warnings ? { warnings } : {}),
        previewArgs: {
          target: args.target,
          machine: machine === "local" ? undefined : machine,
        },
      };
    default:
      return null;
  }
}

export const herdrExtension: AgentExtension<HerdrConfig> = {
  id: "herdr",
  kind: "builtin",
  configKey: "herdr",
  configSchema: HerdrConfigSchema,
  defaultApproveTools: [
    "herdr_agent_start",
    "herdr_agent_prompt",
    "herdr_unblock",
    "herdr_pane_close",
  ],
  hostTrustEntries(config) {
    const entries = [];
    for (const machine of config.allowed_machines) {
      entries.push({
        host: machine,
        trustProfile: config.machine_trust_profiles[machine],
        source: "herdr",
      });
    }
    for (const [machine, profile] of Object.entries(config.machine_trust_profiles)) {
      entries.push({
        host: machine,
        trustProfile: profile,
        source: "herdr",
      });
    }
    return entries;
  },
  extension(ctx) {
    return defineExtension({
      name: "herdr",
      tools: [
        ...(ctx.herdr
          ? createHerdrTools(ctx.herdr.client, ctx.herdr.watcher, ctx.runs ?? undefined)
          : []),
        ...(ctx.fleet
          ? [createFleetTool(ctx.fleet, ctx.runReporter?.reports.bind(ctx.runReporter))]
          : []),
      ],
    });
  },
  labels: {
    herdr_snapshot: { integrity: "untrusted", confidentiality: "private" },
    herdr_read: { integrity: "untrusted", confidentiality: "private" },
    herdr_open: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    herdr_agent_start: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    herdr_agent_prompt: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    herdr_unblock: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    herdr_pane_close: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    herdr_watch: { integrity: "trusted", confidentiality: "private", sink: "mutation" },
    fleet_status: { integrity: "untrusted", confidentiality: "private" },
  },
  toolGroups: [
    {
      id: "herdr",
      summary: "Inspect, open, prompt, watch, or close Herdr workspaces and coding agents",
      tools: [
        "herdr_snapshot",
        "herdr_read",
        "herdr_open",
        "herdr_agent_start",
        "herdr_agent_prompt",
        "herdr_unblock",
        "herdr_pane_close",
        "herdr_watch",
        "fleet_status",
      ],
    },
  ],
  formatApproval: formatHerdrApproval,
  validateMutation(toolName, args, ctx): MutationValidation {
    if (toolName !== "herdr_read") return { ok: true };
    const explicitMachine = typeof args.machine === "string" ? args.machine.trim() : "";
    const machine = explicitMachine || parseTargetMachine(args.target) || "";
    if (!machine || !ctx.restrictedHosts?.has(machine.toLowerCase())) {
      return { ok: true };
    }
    const readRoots = ctx.config?.restricted_read_roots ?? {};
    const lowerMachine = machine.toLowerCase();
    let roots: readonly string[] = [];
    for (const [key, value] of Object.entries(readRoots)) {
      if (key.trim().toLowerCase() === lowerMachine) {
        roots = value;
        break;
      }
    }
    if (roots.length === 0) {
      return {
        ok: false,
        reason: `herdr_read is hard-denied on restricted machine "${machine}" (no herdr.restricted_read_roots allowlist configured).`,
      };
    }
    return { ok: true };
  },
  doctorChecks({ config, fullConfig }): DoctorCheck[] {
    if (!config.enabled) return [];
    const coreBin = Bun.which("herdr-core") ?? Bun.which("hc");
    const restrictedMachines = config.allowed_machines.filter((m) =>
      fullConfig
        ? resolveHostTrustProfile(fullConfig, m) === "restricted"
        : config.machine_trust_profiles[m] === "restricted",
    );
    const restrictedNote =
      restrictedMachines.length > 0 ? `, restricted=${restrictedMachines.join(",")}` : "";
    if (!coreBin && !config.socket) {
      return [
        {
          name: "herdr",
          status: "fail",
          detail: "enabled but missing herdr-core/hc on PATH",
        },
      ];
    }
    if (config.allowed_roots.length === 0) {
      return [
        {
          name: "herdr",
          status: "warn",
          detail: `enabled with empty allowed_roots (write/open tools fail-closed${restrictedNote})`,
        },
      ];
    }
    return [
      {
        name: "herdr",
        status: "pass",
        detail: `ready (session=${config.session}, ${config.allowed_roots.length} root(s)${restrictedNote})`,
      },
    ];
  },
  restrictedReadRoots(config) {
    return Object.values(config.restricted_read_roots).flat();
  },
  statusSummary(config) {
    return {
      enabled: config.enabled,
      defaultKind: config.default_kind,
      defaultWorktree: config.default_worktree,
      ignoreFocused: config.ignore_focused,
      allowedKinds: config.allowed_kinds,
      allowedMachineCount: config.allowed_machines.length,
      restrictedReadRootCount: Object.values(config.restricted_read_roots).reduce(
        (sum, roots) => sum + roots.length,
        0,
      ),
    };
  },
};
