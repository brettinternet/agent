import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension } from "../extensions/types.ts";
import { createGitInspectTools } from "./git-inspect.ts";

export const ReposConfigSchema = z.object({
  enabled: z.boolean().default(false),
  allowed_roots: z.array(z.string().min(1).max(256)).max(32).default([]),
});

export type ReposConfig = z.infer<typeof ReposConfigSchema>;

export const reposExtension: AgentExtension<ReposConfig> = {
  id: "repos",
  kind: "builtin",
  configKey: "repos",
  configSchema: ReposConfigSchema,
  extension(ctx) {
    const allowedRoots = ctx.config.enabled
      ? ctx.config.allowed_roots.length > 0
        ? ctx.config.allowed_roots
        : (ctx.fullConfig?.herdr.allowed_roots ?? [])
      : [];
    return defineExtension({
      name: "repos",
      tools: createGitInspectTools(allowedRoots, ctx.runner),
    });
  },
  labels: {
    git_inspect: { integrity: "untrusted", confidentiality: "private" },
  },
  toolGroups: [
    {
      id: "repos",
      summary: "Read-only brokered Git repository inspection inside allowed roots",
      tools: ["git_inspect"],
    },
  ],
};
