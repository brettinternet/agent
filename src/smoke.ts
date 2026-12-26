import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { AssistantEntry } from "@earendil-works/pi-durable";
import { loadConfig } from "./config.ts";
import {
  buildAgentModels,
  resolveCompactionModelSelection,
  resolveDeepModelSelection,
  resolveFallbackModelRefs,
  resolveModelSelection,
} from "./models.ts";
import { openService } from "./service.ts";

async function smoke() {
  const config = loadConfig(process.cwd(), process.env);
  const primary = resolveModelSelection(process.env, config.models.primary);
  const deep = resolveDeepModelSelection(process.env, primary, config.models.deep);
  const compaction = resolveCompactionModelSelection(
    process.env,
    primary,
    config.models.compaction,
  );
  const fallbackModels = resolveFallbackModelRefs(config.models.fallbacks);
  const { model, thinkingLevel } = primary;
  if (model.provider === "faux") {
    throw new Error("Real provider must be explicitly selected for smoke check");
  }
  const service = await openService({
    directory: process.env.AGENT_STATE_DIR || ".state",
    buildModels: (credentials) =>
      buildAgentModels(credentials, model.provider, process.env, model.modelId, [
        deep.model,
        compaction.model,
        ...fallbackModels,
      ]),
    model,
    thinkingLevel,
    deepModel: deep.model,
    deepThinkingLevel: deep.thinkingLevel,
    compactionModel: compaction.model,
    compactionThinkingLevel: compaction.thinkingLevel,
    config,
  });
  try {
    const submission = await service.submit(
      `provider-smoke-${Date.now()}`,
      "This is a synthetic connectivity check. Reply with a brief greeting. Do not use any tools or retrieve personal information.",
    );
    const result = await submission.wait(context);
    if (result.status !== "done" || result.type !== "input") {
      throw new Error("Provider smoke did not complete");
    }
    const answer = await service.root.commit(
      (tx) => tx.entry(AssistantEntry, result.answer),
      context,
    );
    const message = answer?.model?.[0];
    if (
      message?.role !== "assistant" ||
      message.provider !== model.provider ||
      message.model !== model.modelId ||
      message.stopReason !== "stop" ||
      !message.content.some((block) => block.type === "text" && block.text.trim().length > 0)
    ) {
      throw new Error("No successful model answer");
    }
    process.stdout.write(
      `${JSON.stringify({
        status: "pass",
        provider: model.provider,
        model: model.modelId,
        thinkingLevel,
      })}\n`,
    );
  } finally {
    await service.close();
    cleanupSessionResources();
  }
}

smoke().catch(() => {
  process.stderr.write(
    "Provider smoke failed; check provider credentials, model, and state ownership. No response bodies logged.\n",
  );
  process.exitCode = 1;
});
