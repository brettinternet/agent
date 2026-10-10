import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { cleanupSessionResources } from "@earendil-works/pi-ai";
import { AssistantEntry } from "@earendil-works/pi-durable";
import { guestModels, modelSettings } from "./models.ts";
import { openService } from "./service.ts";

async function smoke() {
  const { model, thinkingLevel } = modelSettings(process.env);
  if (model.provider === "faux")
    throw new Error("Real provider must be explicitly selected");
  const service = await openService(
    process.env.COMPUTER_STATE_DIR ?? ".local/durable",
    (credentials) => guestModels(credentials, model.provider),
    model,
    thinkingLevel,
  );
  try {
    const submission = await service.submit(
      "provider-smoke-1",
      "This is a synthetic connectivity check. Reply with a brief greeting. Do not use any tools or retrieve personal information.",
    );
    const result = await submission.wait(context);
    if (result.status !== "done" || result.type !== "input")
      throw new Error("Provider smoke did not complete");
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
      !message.content.some(
        (block) => block.type === "text" && block.text.trim().length > 0,
      )
    )
      throw new Error("No successful model answer");
    process.stdout.write(
      JSON.stringify({
        status: "pass",
        provider: model.provider,
        model: model.modelId,
        thinkingLevel,
      }) + "\n",
    );
  } finally {
    await service.close();
    cleanupSessionResources();
  }
}
smoke().catch(() => {
  process.stderr.write(
    "Provider smoke failed; check guest login, subscription access, model, and private state. No response bodies logged.\n",
  );
  process.exitCode = 1;
});
