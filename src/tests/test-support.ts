import { mkdir, mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FauxResponseStep } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";

export async function testDirectory(): Promise<string> {
  const base = join(await realpath(tmpdir()), "agent-test-state");
  await mkdir(base, { recursive: true, mode: 0o700 });
  return mkdtemp(join(base, "run-"));
}

export function fake(responses: FauxResponseStep[] = [fauxAssistantMessage("Synthetic answer")]) {
  const provider = fauxProvider();
  provider.setResponses(responses);
  const models = createModels();
  models.setProvider(provider.provider);
  return { models, provider, model: { provider: "faux", modelId: "faux-1" } };
}
