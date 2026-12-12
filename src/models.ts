import type { CredentialStore, Models, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import type { ModelRef } from "@earendil-works/pi-durable";

export const SUPPORTED_PROVIDERS = [
  "faux",
  "anthropic",
  "openai",
  "openai-codex",
  "openrouter",
  "google",
] as const;

export type SupportedProvider = (typeof SUPPORTED_PROVIDERS)[number];

const THINKING_LEVELS: readonly ModelThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

const DEFAULT_MODEL_BY_PROVIDER: Record<SupportedProvider, string> = {
  faux: "faux-1",
  anthropic: "claude-sonnet-4-6",
  openai: "gpt-5.4",
  "openai-codex": "gpt-6-astra",
  openrouter: "anthropic/claude-sonnet-4.6",
  google: "gemini-2.5-pro",
};

const DEFAULT_THINKING_BY_PROVIDER: Record<SupportedProvider, ModelThinkingLevel> = {
  faux: "off",
  anthropic: "medium",
  openai: "medium",
  "openai-codex": "medium",
  openrouter: "medium",
  google: "medium",
};

export interface ModelSelection {
  model: ModelRef;
  thinkingLevel: ModelThinkingLevel;
}

export function resolveModelSelection(
  env: Record<string, string | undefined>,
  configModel?: { provider?: string; id?: string; thinking?: string },
): ModelSelection {
  const providerRaw = env.AGENT_PROVIDER || configModel?.provider || "faux";
  if (!(SUPPORTED_PROVIDERS as readonly string[]).includes(providerRaw)) {
    throw new Error(`Unsupported provider: ${providerRaw}`);
  }
  const provider = providerRaw as SupportedProvider;
  const modelId = env.AGENT_MODEL || configModel?.id || DEFAULT_MODEL_BY_PROVIDER[provider];
  const thinkingRaw =
    env.AGENT_THINKING || configModel?.thinking || DEFAULT_THINKING_BY_PROVIDER[provider];
  if (!(THINKING_LEVELS as readonly string[]).includes(thinkingRaw)) {
    throw new Error(`Invalid thinking level: ${thinkingRaw}`);
  }
  return {
    model: { provider, modelId },
    thinkingLevel: thinkingRaw as ModelThinkingLevel,
  };
}

export function buildAgentModels(
  credentials: CredentialStore,
  provider: string,
  env: Record<string, string | undefined> = process.env,
): Models {
  const models = createModels({ credentials });
  switch (provider) {
    case "faux": {
      const faux = fauxProvider();
      const response = () => {
        faux.appendResponses([response]);
        return fauxAssistantMessage("Synthetic response; no live provider was called.");
      };
      faux.setResponses([response]);
      models.setProvider(faux.provider);
      return models;
    }
    case "openai-codex":
      models.setProvider(openaiCodexProvider());
      return models;
    case "anthropic":
      if (!env.ANTHROPIC_API_KEY) throw new Error("Explicit ANTHROPIC_API_KEY required");
      models.setProvider(anthropicProvider());
      return models;
    case "openai":
      if (!env.OPENAI_API_KEY) throw new Error("Explicit OPENAI_API_KEY required");
      models.setProvider(openaiProvider());
      return models;
    case "openrouter":
      if (!env.OPENROUTER_API_KEY) throw new Error("Explicit OPENROUTER_API_KEY required");
      models.setProvider(openrouterProvider());
      return models;
    case "google":
      if (!env.GEMINI_API_KEY) throw new Error("Explicit GEMINI_API_KEY required");
      models.setProvider(googleProvider());
      return models;
    default:
      throw new Error(`Unsupported provider: ${provider}`);
  }
}
