import type {
  CredentialStore,
  Model,
  Models,
  ModelThinkingLevel,
  Provider,
} from "@earendil-works/pi-ai";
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

export const THINKING_LEVELS: readonly ModelThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

export function isThinkingLevel(value: string): value is ModelThinkingLevel {
  return (THINKING_LEVELS as readonly string[]).includes(value);
}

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

export function resolveDeepModelSelection(
  env: Record<string, string | undefined>,
  primary: ModelSelection,
  configDeep?: { provider?: string; id?: string; thinking?: string },
): ModelSelection {
  const providerRaw = env.AGENT_DEEP_PROVIDER || configDeep?.provider || primary.model.provider;
  if (!(SUPPORTED_PROVIDERS as readonly string[]).includes(providerRaw)) {
    throw new Error(`Unsupported deep provider: ${providerRaw}`);
  }
  const provider = providerRaw as SupportedProvider;
  const modelId =
    env.AGENT_DEEP_MODEL ||
    configDeep?.id ||
    (provider === primary.model.provider
      ? primary.model.modelId
      : DEFAULT_MODEL_BY_PROVIDER[provider]);
  const defaultThinking: ModelThinkingLevel = provider === "faux" ? "off" : "high";
  const thinkingRaw = env.AGENT_DEEP_THINKING || configDeep?.thinking || defaultThinking;
  if (!isThinkingLevel(thinkingRaw)) {
    throw new Error(`Invalid deep thinking level: ${thinkingRaw}`);
  }
  return {
    model: { provider, modelId },
    thinkingLevel: thinkingRaw,
  };
}

export function resolveTriageModelSelection(
  env: Record<string, string | undefined>,
  primary: ModelSelection,
  configTriage?: { provider?: string; id?: string; thinking?: string },
): ModelSelection {
  const providerRaw = env.AGENT_TRIAGE_PROVIDER || configTriage?.provider || primary.model.provider;
  if (!(SUPPORTED_PROVIDERS as readonly string[]).includes(providerRaw)) {
    throw new Error(`Unsupported triage provider: ${providerRaw}`);
  }
  const provider = providerRaw as SupportedProvider;
  const modelId =
    env.AGENT_TRIAGE_MODEL ||
    configTriage?.id ||
    (provider === primary.model.provider
      ? primary.model.modelId
      : DEFAULT_MODEL_BY_PROVIDER[provider]);
  const thinkingRaw = env.AGENT_TRIAGE_THINKING || configTriage?.thinking || "off";
  if (!isThinkingLevel(thinkingRaw)) {
    throw new Error(`Invalid triage thinking level: ${thinkingRaw}`);
  }
  return {
    model: { provider, modelId },
    thinkingLevel: thinkingRaw,
  };
}

export function resolveCompactionModelSelection(
  env: Record<string, string | undefined>,
  primary: ModelSelection,
  configCompaction?: { provider?: string; id?: string; thinking?: string },
): ModelSelection {
  const providerRaw =
    env.AGENT_COMPACTION_PROVIDER || configCompaction?.provider || primary.model.provider;
  if (!(SUPPORTED_PROVIDERS as readonly string[]).includes(providerRaw)) {
    throw new Error(`Unsupported compaction provider: ${providerRaw}`);
  }
  const provider = providerRaw as SupportedProvider;
  const modelId =
    env.AGENT_COMPACTION_MODEL ||
    configCompaction?.id ||
    (provider === primary.model.provider
      ? primary.model.modelId
      : DEFAULT_MODEL_BY_PROVIDER[provider]);
  const thinkingRaw = env.AGENT_COMPACTION_THINKING || configCompaction?.thinking || "off";
  if (!isThinkingLevel(thinkingRaw)) {
    throw new Error(`Invalid compaction thinking level: ${thinkingRaw}`);
  }
  return {
    model: { provider, modelId },
    thinkingLevel: thinkingRaw,
  };
}

type OpenRouterApi = "openai-completions" | "anthropic-messages";

function withOpenRouterFallbackModels(
  base: Provider<OpenRouterApi>,
  modelIds: readonly string[],
): Provider<OpenRouterApi> {
  const existing = new Set(base.getModels().map((m) => m.id));
  const missing = [...new Set(modelIds.filter((id) => id && !existing.has(id)))];
  if (missing.length === 0) {
    return base;
  }
  const fallbacks: Model<"openai-completions">[] = missing.map((modelId) => ({
    type: "chat",
    id: modelId,
    name: modelId,
    api: "openai-completions",
    baseUrl: base.baseUrl ?? "https://openrouter.ai/api/v1",
    provider: "openrouter",
    reasoning: true,
    thinkingLevelMap: {
      off: null,
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
      max: null,
    },
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 400_000,
    maxTokens: 65_536,
    compat: {
      thinkingFormat: "openrouter",
      supportsStrictMode: true,
      sendSessionAffinityHeaders: true,
    },
  }));
  const getAll = base.getAllModels?.bind(base);
  return {
    ...base,
    getModels: () => [...base.getModels(), ...fallbacks],
    ...(getAll ? { getAllModels: () => [...getAll(), ...fallbacks] } : {}),
  };
}

function registerProvider(
  models: ReturnType<typeof createModels>,
  provider: string,
  env: Record<string, string | undefined>,
  openrouterModelIds: readonly string[],
): void {
  switch (provider) {
    case "faux": {
      const faux = fauxProvider();
      const response = () => {
        faux.appendResponses([response]);
        return fauxAssistantMessage("Synthetic response; no live provider was called.");
      };
      faux.setResponses([response]);
      models.setProvider(faux.provider);
      return;
    }
    case "openai-codex":
      models.setProvider(openaiCodexProvider());
      return;
    case "anthropic":
      if (!env.ANTHROPIC_API_KEY) throw new Error("Explicit ANTHROPIC_API_KEY required");
      models.setProvider(anthropicProvider());
      return;
    case "openai":
      if (!env.OPENAI_API_KEY) throw new Error("Explicit OPENAI_API_KEY required");
      models.setProvider(openaiProvider());
      return;
    case "openrouter":
      if (!env.OPENROUTER_API_KEY) throw new Error("Explicit OPENROUTER_API_KEY required");
      models.setProvider(withOpenRouterFallbackModels(openrouterProvider(), openrouterModelIds));
      return;
    case "google":
      if (!env.GEMINI_API_KEY) throw new Error("Explicit GEMINI_API_KEY required");
      models.setProvider(googleProvider());
      return;
    default:
      throw new Error(`Unsupported provider: ${provider}`);
  }
}

export interface DeferredToolSupportInfo {
  readonly supported: boolean;
  readonly mechanism:
    | "anthropic_mid_convo_tool_changes"
    | "openai_tool_search"
    | "openai_additional_tools"
    | "none";
  readonly reason: string;
}

/**
 * Inspects whether `@earendil-works/pi-ai` exposes provider-native cache-preserving
 * deferred tool loading for `model`.
 */
export function describeDeferredToolSupport(
  model:
    | {
        readonly provider: string;
        readonly id: string;
        readonly api: string;
        readonly compat?: unknown;
      }
    | undefined,
): DeferredToolSupportInfo {
  if (!model) {
    return {
      supported: false,
      mechanism: "none",
      reason: "Model metadata unavailable in pi-ai catalog.",
    };
  }
  const compat = (model.compat ?? {}) as Record<string, unknown>;
  if (compat.supportsMidConvoToolChanges === true) {
    return {
      supported: true,
      mechanism: "anthropic_mid_convo_tool_changes",
      reason: `Supported via pi-ai Anthropic mid-conversation deferred tool changes (defer_loading) on ${model.provider}/${model.id}.`,
    };
  }
  if (compat.supportsToolSearch === true) {
    return {
      supported: true,
      mechanism: "openai_tool_search",
      reason: `Supported via pi-ai OpenAI Responses tool_search (defer_loading) on ${model.provider}/${model.id}.`,
    };
  }
  if (compat.supportsAdditionalTools === true) {
    return {
      supported: true,
      mechanism: "openai_additional_tools",
      reason: `Supported via pi-ai OpenAI Responses additional_tools on ${model.provider}/${model.id}.`,
    };
  }
  return {
    supported: false,
    mechanism: "none",
    reason: `Provider/model ${model.provider}/${model.id} (api: ${model.api}) does not expose pi-ai deferred tool loading (supportsMidConvoToolChanges / supportsToolSearch / supportsAdditionalTools).`,
  };
}

export function supportsDeferredToolLoading(
  model:
    | {
        readonly provider: string;
        readonly id: string;
        readonly api: string;
        readonly compat?: unknown;
      }
    | undefined,
): boolean {
  return describeDeferredToolSupport(model).supported;
}

export function buildAgentModels(
  credentials: CredentialStore,
  provider: string,
  env: Record<string, string | undefined> = process.env,
  modelId?: string,
  extraModels: readonly ModelRef[] = [],
): Models {
  const models = createModels({ credentials });
  const refs: Array<{ provider: string; modelId?: string }> = [
    { provider, modelId },
    ...extraModels,
  ];
  const providers = [...new Set(refs.map((ref) => ref.provider))];
  const openrouterIds = refs
    .filter((ref) => ref.provider === "openrouter" && ref.modelId)
    .map((ref) => ref.modelId as string);

  for (const name of providers) {
    registerProvider(models, name, env, openrouterIds);
  }
  return models;
}
