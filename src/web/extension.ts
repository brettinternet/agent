import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension } from "../extensions/types.ts";
import { createWebTools } from "./tools.ts";

export const OpenRouterFetchEngineSchema = z.enum(["off", "auto", "parallel", "exa", "firecrawl"]);

export type OpenRouterFetchEngine = z.infer<typeof OpenRouterFetchEngineSchema>;

export const WebConfigSchema = z.object({
  search_enabled: z.boolean().default(true),
  fetch_enabled: z.boolean().default(true),
  search_model: z.string().min(1).default("openai/gpt-4o-mini"),
  fetch_fallback_engine: OpenRouterFetchEngineSchema.default("parallel"),
});

export type WebConfig = z.infer<typeof WebConfigSchema>;

export const webExtension: AgentExtension<WebConfig> = {
  id: "web",
  kind: "builtin",
  configKey: "web",
  configSchema: WebConfigSchema,
  extension(ctx) {
    return defineExtension({
      name: "web",
      tools: createWebTools(ctx.config),
    });
  },
  labels: {
    web_search: { integrity: "untrusted", confidentiality: "public", sink: "egress" },
    web_fetch: { integrity: "untrusted", confidentiality: "public", sink: "egress" },
  },
  statusSummary(config) {
    return {
      searchEnabled: config.search_enabled,
      fetchEnabled: config.fetch_enabled,
      fetchFallbackEngine: config.fetch_fallback_engine,
    };
  },
};
