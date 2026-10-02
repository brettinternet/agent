import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { resolve } from "node:path";
import { createModels } from "@earendil-works/pi-ai/models";
import {
  fauxAssistantMessage,
  fauxProvider,
} from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai";

export async function testDirectory() {
  await mkdir(".local", { recursive: true, mode: 0o700 });
  return mkdtemp(resolve(await realpath(".local"), "durable-test-"));
}
export function fake(
  responses: FauxResponseStep[] = [fauxAssistantMessage("Synthetic answer")],
) {
  const provider = fauxProvider();
  provider.setResponses(responses);
  const models = createModels();
  models.setProvider(provider.provider);
  return { models, provider, model: { provider: "faux", modelId: "faux-1" } };
}
