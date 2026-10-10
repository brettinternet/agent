import { readFile } from "node:fs/promises";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  getSupportedThinkingLevels,
  type CredentialStore,
  type Models,
  type ModelThinkingLevel,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  Harness,
  section,
  type ModelRef,
} from "@earendil-works/pi-durable";
import { hostTime, readText, historyRecall } from "./tools.ts";
import { Reminder, scheduleReminder } from "./reminder.ts";
import { openStore } from "./store.ts";

export async function openService(
  directory: string,
  buildModels: (credentials: CredentialStore) => Models,
  model: ModelRef,
  thinkingLevel: ModelThinkingLevel = "off",
) {
  const soul = await readFile(new URL("../SOUL.md", import.meta.url), "utf8");
  const instructions = await readFile(
    new URL("./instructions.md", import.meta.url),
    "utf8",
  );
  const extension = defineExtension({
    name: "computer",
    tools: [hostTime, readText, historyRecall],
    tasks: [Reminder],
    sections: [
      section("identity", () => soul),
      section("safety", () => instructions),
    ],
  });
  const registry = createRegistry();
  registry.install(extension);
  const store = await openStore(directory);
  let harness: Harness;
  try {
    const models = buildModels(store.credentials);
    const selected = models.getModel(model.provider, model.modelId);
    if (
      !selected ||
      !getSupportedThinkingLevels(selected).includes(thinkingLevel)
    )
      throw new Error("Unsupported model or thinking level");
    harness = await Harness.open(
      store.storage,
      {
        models,
        registry,
        settings: {
          extensions: [extension],
          retry: { maxRetries: 0 },
          compaction: { enabled: true },
        },
      },
      context,
    );
  } catch (error) {
    await store.storage.close(context);
    await store.release();
    throw error;
  }
  try {
    const root = await harness.root(context, {
      agent: {
        model,
        thinkingLevel,
        extensions: [extension],
        tools: [hostTime, readText, historyRecall],
      },
    });
    // Reapply the selected model deliberately, never inherit personal Pi config.
    await root.configure({ model, thinkingLevel }, context);
    harness.resume();
    return {
      harness,
      root,
      async submit(
        requestId: string,
        content: string,
        whenBusy: "followUp" | "steer" = "followUp",
      ) {
        if (
          !/^[A-Za-z0-9:_-]{1,128}$/.test(requestId) ||
          requestId.startsWith("reminder:") ||
          content.length < 1 ||
          content.length > 16_384 ||
          !["followUp", "steer"].includes(whenBusy)
        )
          throw new Error("Invalid input");
        return root.submit(
          { type: "input", requestId, content, whenBusy },
          context,
        );
      },
      stop: (background = false) => root.abort(context, { background }),
      remind: (due: number, text: string) => scheduleReminder(root, due, text),
      async close() {
        // Closing preserves pending work; unlike stop, it does not cancel it.
        await harness.close(context);
        await store.release();
      },
    };
  } catch (error) {
    await harness.close(context);
    await store.release();
    throw error;
  }
}
