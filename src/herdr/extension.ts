import type { Database } from "bun:sqlite";
import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import { resolveHostTrustProfile } from "../config.ts";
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
import { HerdrClient, parseTargetMachine } from "./client.ts";
import { createHerdrTools } from "./tools.ts";
import { HerdrWatcher, type WatchAlertHandler } from "./watcher.ts";

export type { HerdrClient, HerdrWatcher, WatchAlertHandler };

const HERDR_MACHINE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const HerdrTrustProfileSchema = z.enum(["standard", "restricted"]);

export const HerdrConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    runtime: z.enum(["herdr", "herdr-core", "both"]).default("herdr"),
    default_runtime: z.enum(["herdr", "herdr-core"]).optional(),
    session: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/)
      .default("default"),
    core_session: z
      .string()
      .min(1)
      .max(64)
      .regex(/^[a-zA-Z0-9._-]+$/)
      .default("default"),
    core_socket: z.string().min(1).max(512).optional(),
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
              .refine(
                (p) => !p.includes(".."),
                "restricted_read_roots entry must not contain '..'",
              ),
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
  })
  .superRefine((cfg, ctx) => {
    if (cfg.default_runtime && cfg.runtime !== "both" && cfg.default_runtime !== cfg.runtime) {
      ctx.addIssue({
        code: "custom",
        path: ["default_runtime"],
        message: `default_runtime "${cfg.default_runtime}" is not enabled by runtime "${cfg.runtime}"`,
      });
    }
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
    case "herdr_agent_start": {
      const wt =
        args.use_primary_checkout === true
          ? "primary checkout"
          : `worktree ${String(args.worktree_branch ?? `agent/${String(args.name ?? "?")}`)}`;
      const worktree =
        args.use_primary_checkout === true
          ? "primary checkout"
          : String(args.worktree_branch ?? `agent/${String(args.name ?? "?")}`);
      const promptPreview = args.prompt ? ` — "${String(args.prompt).slice(0, 140)}"` : "";
      return {
        summary: `Start Herdr ${String(args.kind ?? "pi")} agent "${String(args.name ?? "?")}" in ${String(args.cwd ?? "?")} (${wt})${promptPreview}`,
        title: `Start Herdr ${String(args.kind ?? "pi")} agent "${trimApprovalText(String(args.name ?? "?"), 48)}"`,
        hostBadge: machine,
        ...(warnings ? { warnings } : {}),
        previewArgs: {
          name: args.name,
          kind: args.kind ?? "pi",
          machine: machine === "local" ? undefined : machine,
          cwd: args.cwd,
          worktree,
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
    if (!ctx.herdr) {
      return defineExtension({ name: "herdr", tools: [] });
    }
    return defineExtension({
      name: "herdr",
      tools: createHerdrTools(ctx.herdr.client, ctx.herdr.watcher),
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
    const wantLegacy = config.runtime === "herdr" || config.runtime === "both";
    const wantCore = config.runtime === "herdr-core" || config.runtime === "both";
    const herdrBin = wantLegacy ? Bun.which("herdr") : null;
    const coreBin = wantCore ? (Bun.which("herdr-core") ?? Bun.which("hc")) : null;
    const restrictedMachines = config.allowed_machines.filter((m) =>
      fullConfig
        ? resolveHostTrustProfile(fullConfig, m) === "restricted"
        : config.machine_trust_profiles[m] === "restricted",
    );
    const restrictedNote =
      restrictedMachines.length > 0 ? `, restricted=${restrictedMachines.join(",")}` : "";
    const missing: string[] = [];
    if (wantLegacy && !herdrBin) missing.push("herdr");
    if (wantCore && !coreBin && !config.core_socket) missing.push("herdr-core/hc");
    if (missing.length > 0) {
      return [
        {
          name: "herdr",
          status: "fail",
          detail: `enabled (runtime=${config.runtime}) but missing on PATH: ${missing.join(", ")}`,
        },
      ];
    }
    if (config.allowed_roots.length === 0) {
      return [
        {
          name: "herdr",
          status: "warn",
          detail: `enabled (runtime=${config.runtime}) with empty allowed_roots (write/open tools fail-closed${restrictedNote})`,
        },
      ];
    }
    const sessions = [
      wantLegacy ? `session=${config.session}` : null,
      wantCore ? `core_session=${config.core_session}` : null,
    ]
      .filter(Boolean)
      .join(", ");
    return [
      {
        name: "herdr",
        status: "pass",
        detail: `ready (runtime=${config.runtime}, ${sessions}, ${config.allowed_roots.length} root(s)${restrictedNote})`,
      },
    ];
  },
  restrictedReadRoots(config) {
    return Object.values(config.restricted_read_roots).flat();
  },
  statusSummary(config) {
    return {
      enabled: config.enabled,
      runtime: config.runtime,
      defaultRuntime:
        config.runtime === "herdr-core"
          ? "herdr-core"
          : config.runtime === "herdr"
            ? "herdr"
            : (config.default_runtime ?? "herdr"),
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
