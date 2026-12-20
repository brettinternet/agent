import { defineExtension, section } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension, ApprovalFormatting } from "../extensions/types.ts";
import { trimApprovalText } from "../integrations/helpers.ts";
import { createSkillTools } from "./loader.ts";
import { createSkillScriptApproveTool, SKILL_SCRIPT_APPROVE_TOOL_NAME } from "./scripts.ts";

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
