import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension } from "../extensions/types.ts";
import { createVisualTools } from "./visuals.ts";

export const VisualsConfigSchema = z.object({
  enabled: z.boolean().default(true),
});

export type VisualsConfig = z.infer<typeof VisualsConfigSchema>;

export const visualsExtension: AgentExtension<VisualsConfig> = {
  id: "visuals",
  kind: "builtin",
  optionalConfig: true,
  configSchema: VisualsConfigSchema,
  extension(ctx) {
    if (!ctx.config.enabled || !ctx.visuals?.enabled) {
      return defineExtension({ name: "visuals", tools: [] });
    }
    return defineExtension({
      name: "visuals",
      tools: createVisualTools(ctx.visuals.sender, {
        saveArtifact: ctx.visuals.saveArtifact,
      }),
    });
  },
  labels: {
    send_visual: { integrity: "trusted", confidentiality: "private" },
  },
};
