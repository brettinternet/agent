import { defineExtension } from "@earendil-works/pi-durable";
import { z } from "zod";
import type { AgentExtension } from "../extensions/types.ts";
import { createWebTools } from "./tools.ts";

export const OpenRouterFetchEngineSchema = z.enum(["off", "auto", "parallel", "exa", "firecrawl"]);

export type OpenRouterFetchEngine = z.infer<typeof OpenRouterFetchEngineSchema>;

export const WebSearchProviderSchema = z.enum(["auto", "openrouter", "openai"]);

export type WebSearchProvider = z.infer<typeof WebSearchProviderSchema>;

export const WebConfigSchema = z.object({
  search_enabled: z.boolean().default(true),
  fetch_enabled: z.boolean().default(true),
  search_provider: WebSearchProviderSchema.default("auto"),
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
    const resolveOpenAIAuth = async (): Promise<string | undefined> => {
      const models = typeof ctx.models === "function" ? ctx.models() : ctx.models;
      if (models) {
        try {
          const auth = await models.getAuth("openai");
          const token = auth?.auth.apiKey?.trim();
          if (token) return token;
        } catch {
          // Fall through to explicit env key if present.
        }
      }
      return (ctx.env?.OPENAI_API_KEY ?? process.env.OPENAI_API_KEY)?.trim() || undefined;
    };
    return defineExtension({
      name: "web",
      tools: createWebTools(ctx.config, {
        ...(ctx.env ? { apiKey: ctx.env.OPENROUTER_API_KEY?.trim() ?? "" } : {}),
        resolveOpenAIAuth,
      }),
    });
  },
  labels: {
    web_search: { integrity: "untrusted", confidentiality: "public", sink: "egress" },
    web_fetch: { integrity: "untrusted", confidentiality: "public", sink: "egress" },
  },
  statusSummary(config) {
    return {
      searchEnabled: config.search_enabled,
      searchProvider: config.search_provider,
      fetchEnabled: config.fetch_enabled,
      fetchFallbackEngine: config.fetch_fallback_engine,
    };
  },
};
