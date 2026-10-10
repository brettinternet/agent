import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type {
  CredentialStore,
  ModelThinkingLevel,
} from "@earendil-works/pi-ai";

export function modelSettings(env: NodeJS.ProcessEnv) {
  const provider = env.COMPUTER_PROVIDER ?? "faux";
  if (!["faux", "openai", "openai-codex"].includes(provider))
    throw new Error("Unsupported provider");
  const modelId =
    env.COMPUTER_MODEL ??
    (provider === "openai-codex" ? "gpt-6-astra" : "faux-1");
  const thinking =
    env.COMPUTER_THINKING ?? (provider === "openai-codex" ? "medium" : "off");
  if (
    !["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(
      thinking,
    )
  )
    throw new Error("Invalid thinking level");
  return {
    model: { provider, modelId },
    thinkingLevel: thinking as ModelThinkingLevel,
  };
}

export function guestModels(credentials: CredentialStore, provider: string) {
  const models = createModels({ credentials });
  if (provider === "faux") {
    const faux = fauxProvider();
    const response = () => {
      faux.appendResponses([response]);
      return fauxAssistantMessage(
        "Synthetic response; no live provider or channel used.",
      );
    };
    faux.setResponses([response]);
    models.setProvider(faux.provider);
  } else if (provider === "openai-codex") {
    models.setProvider(openaiCodexProvider());
  } else if (provider === "openai" && process.env.OPENAI_API_KEY) {
    models.setProvider(openaiProvider());
  } else {
    throw new Error("Explicit provider credentials required");
  }
  return models;
}
