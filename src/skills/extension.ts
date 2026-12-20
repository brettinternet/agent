import type { Database } from "bun:sqlite";
import { defineExtension, section } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension, ApprovalFormatting, BuiltinSkill } from "../extensions/types.ts";
import { trimApprovalText } from "../integrations/helpers.ts";
import {
  createSkillTools,
  parseSkillScriptRef,
  SKILL_SCRIPT_REF_RE,
  SkillCatalog,
} from "./loader.ts";
import {
  createSkillScriptApproveTool,
  createSkillScriptTask,
  formatSkillScriptEscalationPrompt,
  listSkillScriptStatuses,
  SKILL_SCRIPT_APPROVE_TOOL_NAME,
  type SkillScriptRunOutcome,
  type SkillScriptStatusEntry,
  SkillScriptStore,
  type StartedSkillScriptRun,
  type StartSkillScriptOptions,
  startSkillScriptRun,
} from "./scripts.ts";

export {
  formatSkillScriptEscalationPrompt,
  listSkillScriptStatuses,
  type SkillScriptRunOutcome,
  type SkillScriptStatusEntry,
  type SkillScriptStore,
  type StartedSkillScriptRun,
  type StartSkillScriptOptions,
  startSkillScriptRun,
};

const SKILL_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const SkillsConfigSchema = z.object({
  dirs: z.array(z.string().min(1).max(256)).max(16).default([]),
  allow: z
    .array(
      z
        .string()
        .regex(SKILL_NAME_RE, "invalid skill name")
        .refine((name) => !name.includes(".."), "skill name must not contain '..'"),
    )
    .max(64)
    .default([]),
  max_chars: z.number().int().min(500).max(50_000).default(12_000),
});

export type SkillsConfig = z.infer<typeof SkillsConfigSchema>;

function formatSkillsApproval(
  toolName: string,
  args: Record<string, unknown>,
): ApprovalFormatting | null {
  if (toolName !== SKILL_SCRIPT_APPROVE_TOOL_NAME) return null;
  const script = trimApprovalText(String(args.script ?? "?"), 96);
  const sha256 = String(args.sha256 ?? "?");
  const shortHash = sha256.length > 16 ? `${sha256.slice(0, 16)}…` : sha256;
  return {
    summary: `Approve skill script "${script}" (sha256:${shortHash})`,
    title: `Approve script ${trimApprovalText(script, 64)}`,
    hostBadge: "local",
    previewArgs: {
      script: args.script,
      sha256: args.sha256,
    },
  };
}

export const skillsExtension: AgentExtension<SkillsConfig> = {
  id: "skills",
  kind: "builtin",
  configKey: "skills",
  configSchema: SkillsConfigSchema,
  validateCoreConfig(_config, fullConfig, addIssue) {
    const validateRunRef = (target: { run?: string }, path: (string | number)[]) => {
      if (!target.run) return;
      if (!SKILL_SCRIPT_REF_RE.test(target.run)) {
        addIssue(path, 'run must be "<skill>/<script>"');
        return;
      }
      const parsed = parseSkillScriptRef(target.run);
      if (!parsed) {
        addIssue(path, "invalid skill script reference");
        return;
      }
      target.run = parsed.ref;
    };

    for (const [client, source] of Object.entries(fullConfig.inbox.sources)) {
      validateRunRef(source, ["inbox", "sources", client, "run"]);
      for (const [index, rule] of (source.rules ?? []).entries()) {
        validateRunRef(rule, ["inbox", "sources", client, "rules", index, "run"]);
      }
    }
  },
  defaultApproveTools: [SKILL_SCRIPT_APPROVE_TOOL_NAME],
  extension(ctx) {
    const catalog = ctx.skills;
    const tools = [
      ...(catalog ? createSkillTools(catalog) : []),
      ...(catalog && ctx.skillScripts
        ? [createSkillScriptApproveTool(catalog, ctx.skillScripts.store, ctx.now)]
        : []),
    ];
    return defineExtension({
      name: "skills",
      tools,
      ...(catalog ? { sections: [section("skills", () => catalog.renderPromptSection())] } : {}),
      ...(ctx.skillScripts ? { tasks: [ctx.skillScripts.task] } : {}),
    });
  },
  labels: {
    skill_read: { integrity: "trusted", confidentiality: "private" },
    [SKILL_SCRIPT_APPROVE_TOOL_NAME]: {
      integrity: "trusted",
      confidentiality: "private",
      sink: "mutation",
    },
  },
  formatApproval: formatSkillsApproval,
};

export interface SkillsRuntime {
  readonly catalog: SkillCatalog;
  readonly store: SkillScriptStore;
  readonly task: ReturnType<typeof createSkillScriptTask>;
}

export function createSkillsRuntime(
  extensionsConfig: Record<string, unknown>,
  options: {
    readonly rootDir: string;
    readonly appDb: Database;
    readonly builtinSkills: readonly BuiltinSkill[];
    readonly taskOptions: Omit<Parameters<typeof createSkillScriptTask>[0], "catalog" | "store">;
  },
): SkillsRuntime {
  const config =
    (extensionsConfig.skills as SkillsConfig | undefined) ?? SkillsConfigSchema.parse({});
  const catalog = new SkillCatalog(options.rootDir, config, options.builtinSkills);
  const store = new SkillScriptStore(options.appDb);
  const task = createSkillScriptTask({
    ...options.taskOptions,
    catalog,
    store,
  });
  return { catalog, store, task };
}
