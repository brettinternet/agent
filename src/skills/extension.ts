import { defineExtension, section } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension } from "../extensions/types.ts";
import { createSkillTools } from "./loader.ts";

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

export const skillsExtension: AgentExtension<SkillsConfig> = {
  id: "skills",
  kind: "builtin",
  configKey: "skills",
  configSchema: SkillsConfigSchema,
  extension(ctx) {
    const catalog = ctx.skills;
    if (!catalog) {
      return defineExtension({ name: "skills", tools: [] });
    }
    return defineExtension({
      name: "skills",
      tools: createSkillTools(catalog),
      sections: [section("skills", () => catalog.renderPromptSection())],
    });
  },
  labels: {
    skill_read: { integrity: "trusted", confidentiality: "private" },
  },
};
